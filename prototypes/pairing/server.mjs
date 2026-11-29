// Pairing prototype server. Stands in for one tethernet-mcp process.
//
//   node server.mjs [name]
//
// Binds the first free port in 17320-17329 on 127.0.0.1, prints a pairing
// code, and accepts one paired Chrome instance at a time. Pairings persist in
// ~/.tethernet/pairing-prototype.json, keyed by name + cwd, so a restart in the
// same project resumes without re-pairing.
//
// stdin commands: whoami, unpair, code, quit
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { randomBytes, randomInt, createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const require = createRequire(path.join(os.homedir(), 'dev/mcp/tethernet-mcp/package.json'));
const { WebSocketServer } = require('ws');

const RANGE = [17320, 17329];
const MAX_BAD_CODES = 5;
const cwd = process.cwd();
const name = process.argv[2] || path.basename(cwd);
const serverKey = createHash('sha256').update(`${name}\0${cwd}`).digest('hex').slice(0, 12);
const STORE = process.env.TETHERNET_PAIRING_STORE || path.join(os.homedir(), '.tethernet', 'pairing-prototype.json');

let port = 0;
let code = newCode();
let badCodes = 0;
let client = null; // { ws, instanceId }

function newCode() { return String(randomInt(0, 10000)).padStart(4, '0'); }
function log(...a) { console.log(`[${name}:${port}]`, ...a); }

function loadAll() { try { return JSON.parse(fs.readFileSync(STORE, 'utf8')); } catch { return {}; } }
function saved() { return loadAll()[serverKey] || null; }
function save(entry) {
  const all = loadAll();
  if (entry) all[serverKey] = entry; else delete all[serverKey];
  fs.mkdirSync(path.dirname(STORE), { recursive: true });
  fs.writeFileSync(STORE, JSON.stringify(all, null, 2), { mode: 0o600 });
}

// Web pages can reach 127.0.0.1 too. Only the extension may talk to us, and
// only under our own host name (blocks DNS rebinding).
function hostOk(req) { return req.headers.host === `127.0.0.1:${port}` || req.headers.host === `localhost:${port}`; }
function originOk(req) { return String(req.headers.origin || '').startsWith('chrome-extension://'); }

const http = createServer((req, res) => {
  if (!hostOk(req) || !originOk(req)) { res.writeHead(403).end(); return; }
  if (req.method === 'GET' && req.url === '/tethernet/hello') {
    const s = saved();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      tethernet: 1, proto: 1, serverKey, name, cwd, pid: process.pid, port,
      code: client ? null : code,
      pairedWith: s ? s.instanceId : null,
      connectedTo: client ? client.instanceId : null,
    }));
    return;
  }
  res.writeHead(404).end();
});

const wss = new WebSocketServer({ noServer: true });
http.on('upgrade', (req, sock, head) => {
  if (!hostOk(req) || !originOk(req) || req.url !== '/tethernet') { sock.destroy(); return; }
  wss.handleUpgrade(req, sock, head, onSocket);
});

function send(ws, m) { ws.send(JSON.stringify(m)); }
function refuse(ws, reason) { ws.close(4000, reason); }

function onSocket(ws) {
  let authed = false;
  const timer = setTimeout(() => { if (!authed) refuse(ws, 'No pair or resume message'); }, 5000);

  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }

    if (!authed) {
      if (client) return refuse(ws, `Connected to another Chrome (${client.instanceId})`);
      const s = saved();
      if (m.type === 'resume') {
        if (!s || m.token !== s.token || m.instanceId !== s.instanceId) return refuse(ws, 'Pairing not recognised; pair again');
      } else if (m.type === 'pair') {
        if (m.code !== code) {
          if (++badCodes >= MAX_BAD_CODES) { code = newCode(); badCodes = 0; log(`too many wrong codes; new code ${code}`); }
          return refuse(ws, 'Wrong code');
        }
        const token = randomBytes(24).toString('hex');
        save({ token, instanceId: m.instanceId, pairedAt: new Date().toISOString() });
        if (s && s.instanceId !== m.instanceId) log(`replaced pairing with ${s.instanceId}`);
        code = newCode();
        badCodes = 0;
        send(ws, { type: 'paired', token, serverKey, name });
      } else {
        return refuse(ws, 'Expected pair or resume');
      }
      authed = true;
      clearTimeout(timer);
      client = { ws, instanceId: m.instanceId };
      send(ws, { type: 'welcome', serverKey, name, pid: process.pid, port });
      log(`${m.type === 'pair' ? 'paired with' : 'resumed'} Chrome ${m.instanceId}`);
      send(ws, { type: 'whoami', id: 1 });
      return;
    }

    if (m.type === 'whoami_result') log(`Chrome ${m.instanceId}: ${m.tabs} tabs, ${m.browser}`);
  });

  ws.on('close', () => {
    clearTimeout(timer);
    if (client && client.ws === ws) { log(`Chrome ${client.instanceId} disconnected`); client = null; }
  });
}

// Keeps the MV3 service worker alive (WebSocket traffic resets its idle timer).
setInterval(() => { if (client) send(client.ws, { type: 'ping' }); }, 20000);

function listenOn(p) {
  return new Promise((resolve, reject) => {
    const onErr = (e) => { http.off('listening', onOk); reject(e); };
    const onOk = () => { http.off('error', onErr); resolve(); };
    http.once('error', onErr);
    http.once('listening', onOk);
    http.listen(p, '127.0.0.1');
  });
}

const taken = [];
for (let p = RANGE[0]; p <= RANGE[1]; p++) {
  try { await listenOn(p); port = p; break; } catch (e) {
    if (e.code !== 'EADDRINUSE') throw e;
    taken.push(p);
  }
}
if (!port) { console.error(`All ports ${RANGE[0]}-${RANGE[1]} are taken`); process.exit(1); }

const s = saved();
console.log(`Tethernet pairing prototype
  name   ${name}
  port   ${port}${taken.length ? ` (taken: ${taken.join(', ')})` : ''}
  code   ${code}
  paired ${s ? `Chrome ${s.instanceId}, waiting for it to resume` : 'no'}`);

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const cmd = line.trim();
  if (cmd === 'whoami') { if (client) send(client.ws, { type: 'whoami', id: Date.now() }); else log('no Chrome connected'); }
  else if (cmd === 'unpair') { save(null); if (client) client.ws.close(4001, 'Unpaired by server'); log('pairing removed'); }
  else if (cmd === 'code') log(`code ${client ? '(connected, not pairable)' : code}`);
  else if (cmd === 'quit') process.exit(0);
  else if (cmd) log('commands: whoami, unpair, code, quit');
});
