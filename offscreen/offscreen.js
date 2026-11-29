/**
 * Tethernet Offscreen Document
 * Hosts the persistent WebSocket connection to the MCP server.
 * Service workers die after ~30s of inactivity; offscreen documents don't.
 */

const Pairing = self.TethernetPairing;

let ws = null;
// What to connect to: { url } (manual port, legacy), { mode: 'pair', port, serverKey, code,
// instanceId } or { mode: 'paired', serverKey, token, instanceId }. null when stopped.
let target = null;
let lastSessionInfo = null;
let keepAliveTimer = null;
// Bumped on every new target and on disconnect, so a scan that finishes late is dropped.
let attempt = 0;
// Whether ws_open has been sent for the current socket. Legacy sockets are live at open;
// pair and paired sockets only once the server accepts the hello and sends session_info.
let announced = false;
// 'on' | 'off' | 'old', computed by the service worker (offscreen documents cannot call
// chrome.userScripts) and delivered with ws_connect. Stays null until one arrives.
let userScriptsState = null;

// No automatic reconnecting. Every connect is one attempt the person started (Pair,
// Reconnect, or a typed port); a failure or a dropped connection stops and is reported.
const LOST = 'Connection lost';
const NOT_FOUND = 'Session not found. Run /tethernet:pair in Claude Code.';

function tell(message) {
  chrome.runtime.sendMessage(message).catch(() => {});
}

function targetKey(t) {
  if (!t) return '';
  if (t.mode === 'pair') return `pair:${t.port}:${t.serverKey}:${t.code}`;
  if (t.mode === 'paired') return `paired:${t.serverKey}:${t.token}`;
  return `url:${t.url}`;
}

function announce() {
  announced = true;
  tell({ type: 'ws_open' });
}

function dropSocket() {
  if (!ws) return;
  ws.onopen = null;
  ws.onmessage = null;
  ws.onclose = null;
  ws.onerror = null;
  try { ws.close(); } catch (_) {}
  ws = null;
}

function stop() {
  attempt++;
  target = null;
  lastSessionInfo = null;
  announced = false;
  dropSocket();
}

// Ends the attempt or the connection and tells the worker why. forget drops the pairing.
function fail(code, reason, forget = false, lost = false) {
  console.log('[Tethernet/offscreen] Stopped:', code, reason);
  tell({ type: 'ws_closed', code, reason, final: true, forget, lost });
  stop();
}

function connect(next, userScripts) {
  if (userScripts) userScriptsState = userScripts;
  if (!next) return;

  if (targetKey(next) === targetKey(target)) {
    if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) {
      // The socket is already live on this target. The service worker asking again means
      // it restarted underneath us — MV3 kills it after ~30s idle — and came back
      // believing it was still connecting. Returning silently left it stuck on
      // "CONNECTING" with no session, while commands kept flowing over this socket.
      // Re-announce the state it missed.
      if (ws.readyState === WebSocket.OPEN && announced) {
        tell({ type: 'ws_open' });
        if (lastSessionInfo) tell({ type: 'session_info', data: lastSessionInfo });
      }
      return;
    }
  }

  stop();
  target = next;
  open();
}

async function open() {
  const my = ++attempt;
  const t = target;
  if (!t) return;

  let url;
  if (t.mode === 'paired') {
    // The session may be listening on any port in the range; find it by its key.
    let found = null;
    try { found = Pairing.findServer(await Pairing.scan(fetch.bind(self)), t.serverKey); } catch (_) { found = null; }
    if (my !== attempt || target !== t) return;
    if (!found) { fail(0, NOT_FOUND); return; }
    url = Pairing.wsUrl(found.port);
  } else if (t.mode === 'pair') {
    url = Pairing.wsUrl(t.port);
  } else {
    url = t.url;
  }

  let s;
  try {
    s = new WebSocket(url);
  } catch (error) {
    console.log('[Tethernet/offscreen] Failed to create WebSocket:', error && error.message);
    fail(0, NOT_FOUND);
    return;
  }
  ws = s;
  announced = false;

  s.onopen = () => {
    console.log('[Tethernet/offscreen] WebSocket connected');
    s.send(JSON.stringify(Pairing.helloFor(target, { browser: 'chrome', userScripts: userScriptsState })));
    // Legacy servers treat the socket as live once open, as before.
    if (!target || !target.mode) announce();
  };

  s.onmessage = (event) => {
    try {
      const message = JSON.parse(event.data);

      if (message.type === 'paired') {
        // From here on Reconnect resumes this pairing with the token.
        const result = Pairing.onPaired(target, message);
        if (!result) {
          console.error('[Tethernet/offscreen] Ignoring malformed paired message');
          return;
        }
        target = result.target;
        tell({ type: 'ws_paired', ...result.pairing });
        return;
      }

      if (message.type === 'session_info') {
        // Cached so a restarted worker can be told who it is talking to; the server
        // only sends this once, at handshake.
        lastSessionInfo = message.data;
        if (!announced) announce();
        tell({ type: 'session_info', data: message.data });
        return;
      }

      // Forward server command to service worker, send response back via WS
      chrome.runtime.sendMessage({ type: 'server_command', command: message }, (response) => {
        if (chrome.runtime.lastError) return;
        if (response && ws === s && s.readyState === WebSocket.OPEN) {
          s.send(JSON.stringify(response));
        }
      });
    } catch (error) {
      console.error('[Tethernet/offscreen] Failed to parse message:', error);
    }
  };

  s.onerror = (error) => {
    // A refused connect fires here before onclose, which reports it. console.error would
    // put it on the extension's Errors page.
    console.log('[Tethernet/offscreen] WebSocket error:', error.type);
  };

  s.onclose = (event) => {
    if (ws !== s) return;
    const wasLive = announced;
    ws = null;
    // Server refusals (4001-4004) carry their own reason. Otherwise: a live connection
    // dropped, or the attempt never got through.
    const action = Pairing.closeAction(event.code);
    if (event.code >= 4000 && event.code <= 4999) fail(event.code, event.reason || LOST, action.forget, false);
    else if (wasLive) fail(event.code, LOST, false, true);
    else fail(event.code, NOT_FOUND);
  };
}

function disconnect() {
  stop();
}

chrome.runtime.onMessage.addListener((message) => {
  if (message.type === 'ws_connect') {
    connect(message.target || (message.serverUrl ? { url: message.serverUrl } : null), message.userScripts);
  } else if (message.type === 'ws_announce') {
    // The service worker restarted and lost its state; repeat it if the connection is live.
    if (ws && ws.readyState === WebSocket.OPEN && announced) {
      tell({ type: 'ws_open' });
      if (lastSessionInfo) tell({ type: 'session_info', data: lastSessionInfo });
    }
  } else if (message.type === 'ws_disconnect') {
    disconnect();
  } else if (message.type === 'ws_send') {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(message.data));
    }
  } else if (message.type === 'capture_keepalive_start') {
    if (keepAliveTimer) clearInterval(keepAliveTimer);
    keepAliveTimer = setInterval(() => {
      chrome.runtime.sendMessage({ type: 'capture_keepalive_ping' }).catch(() => {
        clearInterval(keepAliveTimer);
        keepAliveTimer = null;
      });
    }, 20000);
  } else if (message.type === 'capture_keepalive_stop') {
    if (keepAliveTimer) { clearInterval(keepAliveTimer); keepAliveTimer = null; }
  }
});

console.log('[Tethernet/offscreen] Offscreen document initialized');
