/**
 * Pairing helpers: discovery of Tethernet servers on the fixed port range, and the
 * handshake rules shared by the service worker and the offscreen document. No DOM or
 * chrome.* use, so they can be tested in Node. Spec: docs/plans/pairing.qmd.
 *
 *   probe(port, fetchImpl)      -> { port, kind: 'tethernet'|'other'|'closed', ...hello }
 *   scan(fetchImpl)             -> one probe result per port in PORT_RANGE
 *   findServer(list, serverKey) -> the Tethernet entry with that serverKey, or null
 *   helloFor(target, base)      -> the first WebSocket message for a connect target
 *   onPaired(target, message)   -> { target, pairing } for a 'paired' message, or null
 *   closeAction(code)           -> { final, forget } for a WebSocket close code
 *
 * Exposes self.TethernetPairing.
 */
(function () {
  'use strict';

  const PORT_RANGE = [17320, 17329];
  const PROBE_MS = 800;
  const HOST = '127.0.0.1';

  function helloUrl(port) { return `http://${HOST}:${port}/tethernet/hello`; }
  function wsUrl(port) { return `ws://${HOST}:${port}/extension`; }

  // Refused means nothing listens there. A timeout, an error status, or an answer that is
  // not Tethernet's means another program holds the port.
  async function probe(port, fetchImpl, timeoutMs = PROBE_MS) {
    const ctl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, timeoutMs);
    try {
      const res = await fetchImpl(helloUrl(port), { signal: ctl.signal, cache: 'no-store' });
      if (!res || !res.ok) return { port, kind: 'other' };
      let body = null;
      try { body = await res.json(); } catch (_) { body = null; }
      if (!body || typeof body !== 'object' || body.tethernet !== 1 || typeof body.serverKey !== 'string') {
        return { port, kind: 'other' };
      }
      return { ...body, port, kind: 'tethernet' };
    } catch (_) {
      return { port, kind: timedOut ? 'other' : 'closed' };
    } finally {
      clearTimeout(timer);
    }
  }

  function ports() {
    const out = [];
    for (let p = PORT_RANGE[0]; p <= PORT_RANGE[1]; p++) out.push(p);
    return out;
  }

  function scan(fetchImpl, timeoutMs = PROBE_MS) {
    return Promise.all(ports().map((p) => probe(p, fetchImpl, timeoutMs)));
  }

  function findServer(list, serverKey) {
    if (!Array.isArray(list) || !serverKey) return null;
    return list.find((s) => s && s.kind === 'tethernet' && s.serverKey === serverKey) || null;
  }

  // base carries the fields every hello has: browser, and userScripts when known.
  function helloFor(target, base) {
    const hello = { type: 'hello', browser: (base && base.browser) || 'chrome' };
    if (base && base.userScripts) hello.userScripts = base.userScripts;
    if (target && target.mode === 'paired') {
      hello.instanceId = target.instanceId;
      hello.serverKey = target.serverKey;
      hello.token = target.token;
    } else if (target && target.mode === 'pair') {
      hello.instanceId = target.instanceId;
      hello.serverKey = target.serverKey;
      hello.code = String(target.code);
    }
    return hello;
  }

  // A 'paired' message switches the connection to resume mode: the new target carries the
  // token and keeps the instanceId; pairing is what the worker stores as tethernetPairing.
  // Anything that is not a well-formed paired message returns null.
  function onPaired(target, message) {
    if (!message || message.type !== 'paired') return null;
    if (typeof message.serverKey !== 'string' || !message.serverKey) return null;
    if (typeof message.token !== 'string' || !message.token) return null;
    const projectName = typeof message.projectName === 'string' ? message.projectName : null;
    return {
      target: {
        mode: 'paired',
        serverKey: message.serverKey,
        token: message.token,
        instanceId: target ? target.instanceId : undefined,
      },
      pairing: { serverKey: message.serverKey, projectName, token: message.token },
    };
  }

  // 4001: the pairing is gone; stop and forget it. 4003 (wrong code) and 4004 (another
  // Chrome took over): keep it. Every close stops; nothing reconnects on its own.
  function closeAction(code) {
    if (code === 4001) return { final: true, forget: true };
    if (code === 4003 || code === 4004) return { final: true, forget: false };
    return { final: false, forget: false };
  }

  function newInstanceId(randomValues) {
    const bytes = new Uint8Array(4);
    (randomValues || ((a) => crypto.getRandomValues(a)))(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  self.TethernetPairing = {
    PORT_RANGE, PROBE_MS, helloUrl, wsUrl, probe, scan, findServer, helloFor, onPaired, closeAction, newInstanceId,
  };
})();
