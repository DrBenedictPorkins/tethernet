import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'activity.js'), 'utf8');

function load() {
  const session = {};
  const sent = [];
  const badge = { text: '', color: null };
  const timers = [];
  const ctx = {
    console, URL, Date, Object, Array, Set, Map, Math, Promise, Error, Number, String,
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {},
    chrome: {
      storage: { session: {
        get: async (k) => Object.fromEntries([].concat(k).filter(x => x in session).map(x => [x, JSON.parse(JSON.stringify(session[x]))])),
        set: async (o) => { for (const [k, v] of Object.entries(o)) session[k] = JSON.parse(JSON.stringify(v)); },
      } },
      runtime: { sendMessage: (m) => { sent.push(m); return Promise.resolve(); } },
      action: {
        setBadgeText: ({ text }) => { badge.text = text; return Promise.resolve(); },
        setBadgeBackgroundColor: ({ color }) => { badge.color = color; return Promise.resolve(); },
      },
    },
  };
  ctx.self = ctx;
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  return { act: ctx.TethernetActivity, session, sent, badge, timers };
}

test('counts commands, errors and keeps the log newest first', async () => {
  const { act } = load();
  for (const name of ['a', 'b', 'c', 'd', 'e']) {
    const id = await act.begin(name, 'https://www.example.com/x');
    act.end(id, name === 'c' ? 'boom' : null);
  }
  const s = await act.get();
  assert.equal(s.commands, 5);
  assert.equal(s.errors, 1);
  assert.deepEqual([...s.log.map(e => e.action)], ['e', 'd', 'c', 'b', 'a']);
  assert.equal(s.log[2].error, 'boom');
  assert.equal(s.site, 'example.com');
  assert.equal(s.phase, 'idle');
});

test('phase is executing while a command is in flight, and events are broadcast', async () => {
  const { act, sent } = load();
  const id = await act.begin('navigate', 'https://a.com/');
  assert.equal((await act.get()).phase, 'executing');
  assert.equal((await act.get()).current.action, 'navigate');
  act.end(id, null);
  assert.deepEqual(sent.filter(m => m.type === 'activity').map(m => m.event), ['begin', 'end']);
});

test('internal actions are not tracked', async () => {
  const { act } = load();
  assert.equal(await act.begin('note_site_info', null), null);
  assert.equal((await act.get()).commands, 0);
});

test('badge: busy after the delay, ERR after a failure, cleared by a success, REC while recording', async () => {
  const { act, badge, timers } = load();
  let rec = false;
  act.setRecordingProbe(() => rec);
  const id = await act.begin('execute_script', 'https://a.com/');
  timers.shift()();
  assert.equal(badge.text, '•••');
  act.end(id, 'failed');
  assert.equal(badge.text, 'ERR');
  const id2 = await act.begin('get_page_text', 'https://a.com/');
  act.end(id2, null);
  assert.equal(badge.text, '');
  rec = true;
  act.refreshBadge();
  assert.equal(badge.text, 'REC');
});

test('a new server PID resets the counts; the same PID keeps them', async () => {
  const { act } = load();
  await act.onSession(100);
  act.end(await act.begin('a', null), null);
  await act.onSession(100);
  assert.equal((await act.get()).commands, 1);
  await act.onSession(200);
  assert.equal((await act.get()).commands, 0);
});

test('site info is kept per domain and shown for the current site', async () => {
  const { act } = load();
  act.end(await act.begin('navigate', 'https://www.nytimes.com/'), null);
  await act.noteSiteInfo({ domain: 'nytimes.com', specs: 2, scripts: 1 });
  assert.deepEqual({ ...(await act.get()).siteInfo }, { specs: 2, scripts: 1 });
});

test('state survives a worker restart through storage.session', async () => {
  const first = load();
  first.act.end(await first.act.begin('a', 'https://a.com/'), null);
  const vm2 = load();
  Object.assign(vm2.session, first.session);
  assert.equal((await vm2.act.get()).commands, 1);
});

test('records the tab a command acts on, and a tab create_tab made', async () => {
  const { act } = load();
  const id = await act.begin('get_page_text', 'https://a.com/', 12);
  let s = await act.get();
  assert.equal(s.current.tabId, 12);
  assert.equal(s.running[0].tabId, 12);
  act.end(id, null);
  act.end(await act.begin('create_tab', 'https://b.com/', undefined), null, { tabId: 40 });
  s = await act.get();
  assert.deepEqual([...s.log.map(e => e.tabId)], [40, 12]);
});

test('site counts broadcast only when they change', async () => {
  const { act, sent } = load();
  await act.noteSiteInfo({ domain: 'a.com', specs: 1, scripts: 2 });
  const n = sent.length;
  assert.equal((await act.noteSiteInfo({ domain: 'www.a.com', specs: 1, scripts: 2 })).changed, false);
  assert.equal(sent.length, n);
  await act.noteSiteInfo({ domain: 'a.com', specs: 1, scripts: 3 });
  assert.equal(sent.length, n + 1);
  assert.equal((await act.get()).sites['a.com'].scripts, 3);
});

test('keeps params and result per entry for the log page, trimmed', async () => {
  const { act } = load();
  const big = 'x'.repeat(5000);
  const shot = 'data:image/png;base64,' + 'A'.repeat(4000);
  const id = await act.begin('execute_script', 'https://a.com/', 7, { tabId: 7, code: 'return 1' });
  act.end(id, null, { result: { value: big, image: shot, list: Array.from({ length: 250 }, (_, i) => i) } });
  const log = await act.getLog();
  assert.equal(log.entries.length, 1);
  const e = log.entries[0];
  assert.ok(e.id);
  assert.equal(e.params.code, 'return 1');
  assert.ok(e.result.value.startsWith('x'.repeat(4000)));
  assert.match(e.result.value, /1000 more characters/);
  assert.match(e.result.image, /^\[image\/png data URL, \d+ KB, not kept\]$/);
  assert.equal(e.result.list.length, 201);
  assert.match(e.result.list[200], /50 more items/);
});

test('records the error, keeps details only for entries still in the log, and clears on a new session', async () => {
  const { act, session } = load();
  const id = await act.begin('click_element', 'https://a.com/', 1, { selector: '#x' });
  act.end(id, 'not found', {});
  let log = await act.getLog();
  assert.equal(log.entries[0].error, 'not found');
  assert.equal(log.entries[0].ok, false);
  for (let i = 0; i < 55; i++) { const n = await act.begin('t' + i, null, null, { i }); act.end(n, null, { result: i }); }
  log = await act.getLog();
  assert.equal(log.entries.length, 50);
  assert.equal(Object.keys(session.tethernetActivityDetail).length, 50);
  assert.ok(log.entries.every(e => 'params' in e));
  await act.onSession(4242);
  log = await act.getLog();
  assert.equal(log.entries.length, 0);
  assert.deepEqual(session.tethernetActivityDetail, {});
});

test('a result too large as JSON is kept as truncated text', async () => {
  const { act } = load();
  const id = await act.begin('get_page_text', null, null, {});
  act.end(id, null, { result: Array.from({ length: 150 }, () => 'y'.repeat(3000)) });
  const r = (await act.getLog()).entries[0].result;
  assert.equal(r.truncated, true);
  assert.equal(r.text.length, 32000);
  assert.ok(r.size > 32000);
});
