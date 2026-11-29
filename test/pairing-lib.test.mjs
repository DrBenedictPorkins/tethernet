import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'pairing-lib.js'), 'utf8');
const ctx = { Object, Array, Number, String, JSON, Promise, Uint8Array, AbortController, setTimeout, clearTimeout, crypto: globalThis.crypto };
ctx.self = ctx;
vm.runInNewContext(src, ctx);
const P = ctx.TethernetPairing;
const plain = (x) => JSON.parse(JSON.stringify(x));

const HELLO = {
  tethernet: 1, proto: 1, serverKey: 'a1b2c3d4e5f6', projectName: 'tethernet', cwd: '/x/tethernet',
  pid: 4242, port: 17321, clientType: 'Claude Code', code: '4821', connectedTo: null,
};

const json = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

// Builds a fetch that answers per port: a function (url, opts) => Promise, keyed by port.
function fakeFetch(byPort, calls = []) {
  return (url, opts) => {
    calls.push({ url, opts });
    const port = Number(new URL(url).port);
    const h = byPort[port];
    if (!h) return Promise.reject(new TypeError('Failed to fetch'));   // connection refused
    return h(url, opts);
  };
}

// Never resolves on its own; rejects with AbortError when the probe's signal fires.
const hang = (_url, opts) => new Promise((_, reject) => {
  opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
});

test('port range is 17320-17329', () => {
  assert.deepEqual(plain(P.PORT_RANGE), [17320, 17329]);
  assert.equal(P.PROBE_MS, 800);
});

test('probe hits /tethernet/hello on 127.0.0.1 with no-store', async () => {
  const calls = [];
  await P.probe(17321, fakeFetch({ 17321: async () => json(HELLO) }, calls));
  assert.equal(calls[0].url, 'http://127.0.0.1:17321/tethernet/hello');
  assert.equal(calls[0].opts.cache, 'no-store');
  assert.ok(calls[0].opts.signal);
});

test('probe: a Tethernet hello is kind tethernet with its fields', async () => {
  const r = plain(await P.probe(17321, fakeFetch({ 17321: async () => json(HELLO) })));
  assert.equal(r.kind, 'tethernet');
  assert.equal(r.port, 17321);
  assert.equal(r.serverKey, 'a1b2c3d4e5f6');
  assert.equal(r.code, '4821');
  assert.equal(r.projectName, 'tethernet');
  assert.equal(r.pid, 4242);
});

test('probe: refused is closed', async () => {
  const r = await P.probe(17320, fakeFetch({}));
  assert.deepEqual(plain(r), { port: 17320, kind: 'closed' });
});

test('probe: timeout is other', async () => {
  const t0 = Date.now();
  const r = await P.probe(17320, fakeFetch({ 17320: hang }), 50);
  assert.deepEqual(plain(r), { port: 17320, kind: 'other' });
  assert.ok(Date.now() - t0 < 1000);
});

test('probe: a non-Tethernet answer is other', async () => {
  const f = fakeFetch({
    17320: async () => json({ hello: 'world' }),
    17321: async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('not json'); } }),
    17322: async () => json(HELLO, 403),
    17323: async () => json({ tethernet: 2, serverKey: 'x' }),
    17324: async () => json(null),
  });
  for (const port of [17320, 17321, 17322, 17323, 17324]) {
    assert.deepEqual(plain(await P.probe(port, f)), { port, kind: 'other' }, `port ${port}`);
  }
});

test('probe: the port it was reached on wins over the one in the body', async () => {
  const r = await P.probe(17325, fakeFetch({ 17325: async () => json({ ...HELLO, port: 1 }) }));
  assert.equal(r.port, 17325);
});

test('scan probes every port in the range once, in order', async () => {
  const calls = [];
  const list = plain(await P.scan(fakeFetch({
    17320: async () => json({ ...HELLO, serverKey: 'aaaaaaaaaaaa' }),
    17323: async () => json({ ...HELLO, serverKey: 'bbbbbbbbbbbb' }),
    17327: hang,
  }, calls), 50));
  assert.equal(calls.length, 10);
  assert.deepEqual(list.map(x => x.port), [17320, 17321, 17322, 17323, 17324, 17325, 17326, 17327, 17328, 17329]);
  assert.deepEqual(list.map(x => x.kind), ['tethernet', 'closed', 'closed', 'tethernet', 'closed', 'closed', 'closed', 'other', 'closed', 'closed']);
});

test('findServer matches serverKey among Tethernet entries only', async () => {
  const list = [
    { port: 17320, kind: 'closed' },
    { port: 17321, kind: 'other', serverKey: 'a1b2c3d4e5f6' },
    { ...HELLO, port: 17324, kind: 'tethernet' },
  ];
  assert.equal(P.findServer(list, 'a1b2c3d4e5f6').port, 17324);
  assert.equal(P.findServer(list, 'ffffffffffff'), null);
  assert.equal(P.findServer(list, ''), null);
  assert.equal(P.findServer(null, 'a1b2c3d4e5f6'), null);
});

test('scan then findServer: a paired server that moved port is found', async () => {
  const list = await P.scan(fakeFetch({ 17328: async () => json({ ...HELLO, port: 17328 }) }));
  assert.equal(P.findServer(list, HELLO.serverKey).port, 17328);
});

test('wsUrl uses the /extension path on 127.0.0.1', () => {
  assert.equal(P.wsUrl(17320), 'ws://127.0.0.1:17320/extension');
});

test('helloFor: legacy, pair and resume variants', () => {
  assert.deepEqual(plain(P.helloFor({ url: 'ws://localhost:5000/extension' }, { browser: 'chrome', userScripts: 'on' })),
    { type: 'hello', browser: 'chrome', userScripts: 'on' });
  assert.deepEqual(plain(P.helloFor({ url: 'x' }, { browser: 'chrome', userScripts: null })),
    { type: 'hello', browser: 'chrome' });
  assert.deepEqual(plain(P.helloFor({ mode: 'pair', port: 17320, serverKey: 'a1b2c3d4e5f6', code: 4821, instanceId: 'deadbeef' }, { browser: 'chrome' })),
    { type: 'hello', browser: 'chrome', instanceId: 'deadbeef', serverKey: 'a1b2c3d4e5f6', code: '4821' });
  const resume = plain(P.helloFor({ mode: 'paired', serverKey: 'a1b2c3d4e5f6', token: 't'.repeat(48), instanceId: 'deadbeef' }, { browser: 'chrome', userScripts: 'off' }));
  assert.deepEqual(resume, { type: 'hello', browser: 'chrome', userScripts: 'off', instanceId: 'deadbeef', serverKey: 'a1b2c3d4e5f6', token: 't'.repeat(48) });
  assert.equal('code' in resume, false);
});

test('closeAction follows the close-code table', () => {
  assert.deepEqual(plain(P.closeAction(4001)), { final: true, forget: true });
  assert.deepEqual(plain(P.closeAction(4003)), { final: true, forget: false });
  assert.deepEqual(plain(P.closeAction(4004)), { final: true, forget: false });
  for (const code of [4000, 4002, 1000, 1001, 1006, 4999, undefined]) {
    assert.deepEqual(plain(P.closeAction(code)), { final: false, forget: false }, `code ${code}`);
  }
});

test('newInstanceId is 8 hex', () => {
  assert.match(P.newInstanceId(), /^[0-9a-f]{8}$/);
  assert.equal(P.newInstanceId((a) => { a.set([0, 1, 0xab, 0xff]); return a; }), '0001abff');
});

test('onPaired switches the target to resume mode and keeps instanceId', () => {
  const pairTarget = { mode: 'pair', port: 17320, serverKey: 'a1b2c3d4e5f6', code: '4821', instanceId: 'deadbeef' };
  const msg = { type: 'paired', token: 't'.repeat(48), serverKey: 'a1b2c3d4e5f6', projectName: 'tethernet' };
  assert.deepEqual(plain(P.onPaired(pairTarget, msg)), {
    target: { mode: 'paired', serverKey: 'a1b2c3d4e5f6', token: 't'.repeat(48), instanceId: 'deadbeef' },
    pairing: { serverKey: 'a1b2c3d4e5f6', projectName: 'tethernet', token: 't'.repeat(48) },
  });
  const next = P.onPaired(pairTarget, msg).target;
  assert.equal('code' in P.helloFor(next, { browser: 'chrome' }), false);
  assert.equal(P.helloFor(next, { browser: 'chrome' }).token, 't'.repeat(48));
});

test('onPaired rejects other or malformed messages', () => {
  const t = { mode: 'pair', instanceId: 'deadbeef' };
  assert.equal(P.onPaired(t, { type: 'session_info' }), null);
  assert.equal(P.onPaired(t, { type: 'paired', serverKey: 'a1b2c3d4e5f6' }), null);
  assert.equal(P.onPaired(t, { type: 'paired', token: 'x' }), null);
  assert.equal(P.onPaired(t, null), null);
  assert.equal(P.onPaired(t, { type: 'paired', token: 'x', serverKey: 'k' }).pairing.projectName, null);
});

