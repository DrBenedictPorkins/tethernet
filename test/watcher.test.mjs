import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, '..', 'watcher.js'), 'utf8');

function listener() { return { addListener() {}, removeListener() {} }; }

function load(extra = {}) {
  const sent = [];
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    URL,
    Promise,
    chrome: {
      alarms: { onAlarm: listener(), clear: async () => {}, create: async () => {}, get: async () => null },
      notifications: { onClicked: listener(), onClosed: listener(), create: async () => {}, clear: async () => {} },
      tabs: { onRemoved: listener(), onUpdated: listener(), get: async () => null },
      runtime: {
        onMessage: listener(),
        onStartup: listener(),
        getURL: p => p,
        sendMessage: async m => { sent.push(m); }
      },
      storage: { local: { get: async () => ({}), set: async () => {} } },
      scripting: { executeScript: async () => [] },
      windows: { update: async () => {} }
    },
    ...extra
  };
  sandbox.self = sandbox;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  return { W: sandbox.self.TethernetWatcher, sandbox, sent };
}

const { W } = load();
const I = W._internals;
const r = (text, present = true) => ({ text, present });

test('public surface is exposed', () => {
  for (const k of ['watchElement', 'getWatchStatus', 'cancelWatch', 'notify']) {
    assert.equal(typeof W[k], 'function', k);
  }
});

test('firstNumber: plain, commas, currency, negatives, none', () => {
  assert.equal(I.firstNumber('42'), 42);
  assert.equal(I.firstNumber('$1,249.00'), 1249);
  assert.equal(I.firstNumber('USD 12,345,678.5 total'), 12345678.5);
  assert.equal(I.firstNumber('3 left in stock'), 3);
  assert.equal(I.firstNumber('Was 99 now 49'), 99);
  assert.equal(I.firstNumber('-5.25 change'), -5.25);
  assert.equal(I.firstNumber('0.99'), 0.99);
  assert.equal(I.firstNumber('Sold out'), null);
  assert.equal(I.firstNumber(''), null);
  assert.equal(I.firstNumber(null), null);
});

test('changes: fires when text differs from baseline only', () => {
  const w = { mode: 'changes', baseline: 'In stock' };
  assert.equal(I.decide(w, r('In stock')).fire, false);
  assert.equal(I.decide(w, r('Sold out')).fire, true);
});

test('appears / disappears', () => {
  const a = { mode: 'appears', wasMet: false };
  assert.equal(I.decide(a, r('', false)).fire, false);
  assert.equal(I.decide(a, r('Buy', true)).fire, true);
  const d = { mode: 'disappears', wasMet: false };
  assert.equal(I.decide(d, r('x', true)).fire, false);
  assert.equal(I.decide(d, r('', false)).fire, true);
});

test('contains is case-insensitive', () => {
  const w = { mode: 'contains', value: 'in stock', wasMet: false };
  assert.equal(I.decide(w, r('Out of stock')).fire, false);
  assert.equal(I.decide(w, r('Now IN STOCK!')).fire, true);
});

test('above / below compare the first number', () => {
  const above = { mode: 'above', value: '100', wasMet: false };
  assert.equal(I.decide(above, r('$99.99')).fire, false);
  assert.equal(I.decide(above, r('$100.00')).fire, false);
  assert.equal(I.decide(above, r('$1,249.00')).fire, true);
  assert.equal(I.decide(above, r('Sold out')).fire, false);
  const below = { mode: 'below', value: '40', wasMet: false };
  assert.equal(I.decide(below, r('$41')).fire, false);
  assert.equal(I.decide(below, r('$39.50')).fire, true);
  assert.equal(I.decide(below, r('n/a')).fire, false);
});

test('non-changes modes fire on the transition, not while the condition stays met', () => {
  const w = { mode: 'below', value: '40', wasMet: true };
  const d = I.decide(w, r('$30'));
  assert.equal(d.met, true);
  assert.equal(d.fire, false);
  assert.equal(I.decide({ ...w, wasMet: false }, r('$30')).fire, true);
});

test('fireText names what was seen', () => {
  assert.match(I.fireText({ mode: 'below', value: '40' }, r('$39')), /below 40: \$39/);
  assert.match(I.fireText({ mode: 'disappears' }, r('', false)), /gone/);
  assert.match(I.fireText({ mode: 'changes' }, r('a   b')), /changed: a b/);
});

test('clampInterval', () => {
  assert.equal(I.clampInterval(0), 0);
  assert.equal(I.clampInterval(undefined), 0);
  assert.equal(I.clampInterval(5), 30);
  assert.equal(I.clampInterval(90), 90);
  assert.equal(I.clampInterval(10 ** 9), 6 * 3600);
});

test('validateParams', () => {
  const ok = I.validateParams({ tabId: 3, selector: '.p', mode: 'below', value: 40, intervalSec: 60 });
  assert.equal(ok.value, '40');
  assert.equal(ok.repeat, false);
  assert.equal(ok.reload, true);
  assert.equal(ok.stopAfter, 200);
  assert.throws(() => I.validateParams({ selector: '.p', mode: 'changes' }), /tabId/);
  assert.throws(() => I.validateParams({ tabId: 1, mode: 'changes' }), /selector/);
  assert.throws(() => I.validateParams({ tabId: 1, selector: 'a', mode: 'nope' }), /mode/);
  assert.throws(() => I.validateParams({ tabId: 1, selector: 'a', mode: 'contains' }), /value/);
  assert.throws(() => I.validateParams({ tabId: 1, selector: 'a', mode: 'above', value: 'abc' }), /number/);
});

// The in-page copy of the decision logic, driven with a stub DOM.
function pageHarness(texts) {
  const state = { texts, cb: null, disconnected: false };
  class MO {
    constructor(cb) { state.cb = cb; }
    observe() {}
    disconnect() { state.disconnected = true; }
  }
  const document = {
    documentElement: {},
    querySelectorAll: () => state.texts.map(t => ({ innerText: t }))
  };
  const { W, sent } = load({ document, MutationObserver: MO });
  return { W, sent, state };
}
const tick = () => new Promise(res => setTimeout(res, 320));

test('in-page observer fires for below and reports the text', async () => {
  const h = pageHarness(['$50']);
  h.W._internals.pageWatchStart({ selector: '.p', mode: 'below', value: '40', baseline: '$50', wasMet: false });
  h.state.cb();
  await tick();
  assert.equal(h.sent.length, 0);
  h.state.texts = ['$1,039'];
  h.state.cb();
  await tick();
  assert.equal(h.sent.length, 0, '$1,039 is not below 40');
  h.state.texts = ['$35'];
  h.state.cb();
  await tick();
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].type, 'TETHERNET_WATCH_FIRED');
  assert.equal(h.sent[0].text, '$35');
  assert.equal(h.state.disconnected, true);
});

test('in-page observer: changes fires on differing text, ignores identical', async () => {
  const h = pageHarness(['A']);
  h.W._internals.pageWatchStart({ selector: '.p', mode: 'changes', baseline: 'A', wasMet: false });
  h.state.cb();
  await tick();
  assert.equal(h.sent.length, 0);
  h.state.texts = ['B'];
  h.state.cb();
  await tick();
  assert.equal(h.sent.length, 1);
});

test('in-page observer: an already-met condition does not fire until it clears', async () => {
  const h = pageHarness(['$30']);
  h.W._internals.pageWatchStart({ selector: '.p', mode: 'below', value: '40', baseline: '$30', wasMet: true });
  h.state.cb();
  await tick();
  assert.equal(h.sent.length, 0);
  h.state.texts = ['$60'];
  h.state.cb();
  await tick();
  h.state.texts = ['$20'];
  h.state.cb();
  await tick();
  assert.equal(h.sent.length, 1);
});
