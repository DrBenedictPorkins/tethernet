// Pairing prototype: discovery over a fixed port range, numeric-comparison
// pairing, silent resume by token.
const RANGE = [17320, 17329];
const PROBE_MS = 800;

let ws = null;
let status = { state: 'idle' };
let resuming = false;

function setStatus(s) { status = s; chrome.runtime.sendMessage({ type: 'status', status }).catch(() => {}); }

async function instanceId() {
  let { instanceId } = await chrome.storage.local.get('instanceId');
  if (!instanceId) { instanceId = crypto.randomUUID().slice(0, 8); await chrome.storage.local.set({ instanceId }); }
  return instanceId;
}

async function probe(port) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), PROBE_MS);
  try {
    const r = await fetch(`http://127.0.0.1:${port}/tethernet/hello`, { signal: ctl.signal, cache: 'no-store' });
    const j = await r.json().catch(() => null);
    return j && j.tethernet === 1 ? { ...j, port, kind: 'tethernet' } : { port, kind: 'other' };
  } catch {
    // Refused = nothing listening. A timeout means something holds the port but is not us.
    return { port, kind: ctl.signal.aborted ? 'other' : 'closed' };
  } finally { clearTimeout(t); }
}

async function scan() {
  const ports = [];
  for (let p = RANGE[0]; p <= RANGE[1]; p++) ports.push(p);
  return Promise.all(ports.map(probe));
}

function open(port, first) {
  return new Promise((resolve, reject) => {
    const s = new WebSocket(`ws://127.0.0.1:${port}/tethernet`);
    let ok = false;
    s.onopen = () => s.send(JSON.stringify(first));
    s.onmessage = async (e) => {
      const m = JSON.parse(e.data);
      if (m.type === 'paired') {
        await chrome.storage.local.set({ pairing: { serverKey: m.serverKey, name: m.name, token: m.token } });
      } else if (m.type === 'welcome') {
        ok = true;
        if (ws && ws !== s) ws.close();
        ws = s;
        setStatus({ state: 'connected', port, name: m.name, pid: m.pid });
        resolve(m);
      } else if (m.type === 'whoami') {
        const tabs = await chrome.tabs.query({});
        s.send(JSON.stringify({ type: 'whoami_result', id: m.id, instanceId: await instanceId(), tabs: tabs.length, browser: navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0] || 'Chrome' }));
      }
    };
    s.onclose = (e) => {
      if (!ok) { reject(new Error(e.reason || 'Connection closed')); return; }
      if (ws === s) {
        ws = null;
        if (e.code === 4001) chrome.storage.local.remove('pairing');
        setStatus({ state: 'disconnected', reason: e.reason || 'Server went away' });
        setTimeout(resume, 2000);
      }
    };
  });
}

// Find the paired server wherever it now listens and reconnect with the token.
async function resume() {
  if (ws || resuming) return;
  const { pairing } = await chrome.storage.local.get('pairing');
  if (!pairing) return;
  resuming = true;
  try {
    const found = (await scan()).find((x) => x.kind === 'tethernet' && x.serverKey === pairing.serverKey);
    if (!found) { setStatus({ state: 'searching', name: pairing.name }); return; }
    await open(found.port, { type: 'resume', token: pairing.token, instanceId: await instanceId() });
  } catch (e) {
    setStatus({ state: 'error', message: e.message, name: pairing.name });
    if (/not recognised/.test(e.message)) await chrome.storage.local.remove('pairing');
  } finally { resuming = false; }
}

chrome.runtime.onInstalled.addListener(() => chrome.alarms.create('resume', { periodInMinutes: 0.5 }));
chrome.runtime.onStartup.addListener(resume);
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'resume') resume(); });
resume();

chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
  (async () => {
    if (msg.type === 'scan') {
      const [servers, { pairing }] = await Promise.all([scan(), chrome.storage.local.get('pairing')]);
      respond({ servers, status, pairing: pairing ? { serverKey: pairing.serverKey, name: pairing.name } : null, instanceId: await instanceId() });
    } else if (msg.type === 'pair') {
      try {
        if (ws) { ws.close(); ws = null; }
        await open(msg.port, { type: 'pair', code: msg.code, instanceId: await instanceId() });
        respond({ ok: true });
      } catch (e) { respond({ ok: false, error: e.message }); }
    } else if (msg.type === 'forget') {
      await chrome.storage.local.remove('pairing');
      if (ws) { const s = ws; ws = null; s.close(); }
      setStatus({ state: 'idle' });
      respond({ ok: true });
    }
  })();
  return true;
});
