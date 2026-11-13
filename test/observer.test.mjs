import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'observer.js'), 'utf8');

function load(initial = {}, tabs = {}) {
  const store = { ...initial };
  const listeners = [];
  const ctx = {
    console, URL, Date, Object, Array, Set, Map, Math, Promise, Error,
    setTimeout: () => 1, // debounce never fires in tests
    chrome: {
      storage: { local: {
        get: async (keys) => Object.fromEntries([].concat(keys).map(k => [k, store[k]]).filter(([, v]) => v !== undefined)),
        set: async (o) => { Object.assign(store, JSON.parse(JSON.stringify(o))); },
      } },
      tabs: { get: async (id) => { if (!(id in tabs)) throw new Error('no tab'); return { id, url: tabs[id] }; } },
      webRequest: { onCompleted: { addListener: (fn, filter) => listeners.push({ fn, filter }) } },
    },
  };
  ctx.self = ctx;
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  return { obs: ctx.TethernetObserver, store, listeners };
}

test('segment normalization', () => {
  const { obs } = load();
  const n = obs._internals.normalizePath;
  assert.equal(n('/api/users/123/posts'), '/api/users/:id/posts');
  assert.equal(n('/v1/x/3f2504e0-4f89-11d3-9a0c-0305e82c3301'), '/v1/x/:id');
  assert.equal(n('/o/0123456789abcdef0123'), '/o/:id');
  assert.equal(n('/s/AbCdEf_GhIjKlMnOpQrStUv'), '/s/:id');
  assert.equal(n('/api/get-current-user-profile-data'), '/api/get-current-user-profile-data');
  assert.equal(n('/'), '/');
});

test('noise filter', () => {
  const { obs } = load();
  const f = obs._internals.shouldObserveRequest;
  const ok = { type: 'xmlhttprequest', statusCode: 200, url: 'https://api.site.com/v1/items' };
  assert.equal(f(ok), true);
  assert.equal(f({ ...ok, type: 'script' }), false);
  assert.equal(f({ ...ok, statusCode: 0 }), false);
  assert.equal(f({ ...ok, url: 'https://api.segment.io/v1/t' }), false);
  assert.equal(f({ ...ok, url: 'https://x.sentry.io/api' }), false);
  assert.equal(f({ ...ok, url: 'https://site.com/_next/static/a.js' }), false);
  assert.equal(f({ ...ok, url: 'https://site.com/app.0123456789abcdef0123.js' }), false);
  assert.equal(f({ ...ok, url: 'chrome-extension://x/y' }), false);
});

test('selectors: tref dropped, fill_form keys, caps', () => {
  const { obs } = load();
  const x = obs._internals.extractSelectors;
  assert.equal(x('click_element', { selector: 'tref_4' }), null);
  assert.deepEqual(Array.from(x('click_element', { selector: '#go' }).selectors), ['#go']);
  assert.deepEqual(Array.from(x('fill_form', { fields: { '#a': 1, tref_2: 2 } }).selectors), ['#a']);
  assert.equal(x('navigate', { selector: '#go' }), null);
});

test('API gating by observed domain, attribution to tab domain, hits/ranking', async () => {
  const { obs, listeners } = load({}, { 1: 'https://www.site.com/page', 2: 'https://other.com/' });
  assert.equal(listeners.length, 1);
  assert.deepEqual(Array.from(listeners[0].filter.types), ['xmlhttprequest']);
  const fire = listeners[0].fn;
  const req = (tabId, url, method = 'GET', statusCode = 200) => fire({ tabId, url, method, statusCode, type: 'xmlhttprequest' });

  await req(1, 'https://thirdparty-api.com/items/5'); // not observed yet
  assert.equal((await obs.getObservations('site.com')).api.length, 0);

  await obs.noteCommandDomain('https://www.site.com/page');
  await req(1, 'https://thirdparty-api.com/items/5');
  await req(1, 'https://thirdparty-api.com/items/6?q=1', 'GET', 404);
  await req(1, 'https://site.com/once');
  await req(2, 'https://other.com/items/1'); // other domain not observed
  const r = await obs.getObservations('www.site.com');
  assert.equal(r.domain, 'site.com');
  assert.equal(r.api.length, 1);
  assert.equal(r.api[0].path, '/items/:id');
  assert.equal(r.api[0].origin, 'https://thirdparty-api.com');
  assert.equal(r.api[0].hits, 2);
  assert.deepEqual({ ...r.api[0].statuses }, { '2xx': 1, '4xx': 1 });
  assert.equal((await obs.getObservations('other.com')).api.length, 0);
});

test('API cap evicts least recent', () => {
  const { obs } = load();
  const { recordApi, evictOldest, CONFIG } = obs._internals;
  // use evictOldest directly on a map
  const m = {};
  for (let i = 0; i < CONFIG.maxApiPerDomain + 5; i++) m['k' + i] = { lastSeen: i };
  evictOldest(m, CONFIG.maxApiPerDomain);
  assert.equal(Object.keys(m).length, 100);
  assert.ok(!('k0' in m) && 'k104' in m);
  assert.equal(typeof recordApi, 'function');
});

test('selector observation, ranking, exclusion, cap, persistence', async () => {
  const { obs, store } = load();
  await obs.observeCommand('click_element', { selector: '#a' }, {}, 'https://site.com/');
  assert.equal((await obs.getObservations('site.com')).selectors.length, 0); // not observed
  await obs.noteCommandDomain('https://site.com/');
  assert.deepEqual(Array.from(store.tethernetObservedDomains), ['site.com']);

  for (let i = 0; i < 3; i++) await obs.observeCommand('click_element', { selector: '#a' }, { ok: 1 }, 'https://site.com/');
  await obs.observeCommand('type_text', { selector: '#b' }, { ok: 1 }, 'https://site.com/');
  await obs.observeCommand('click_element', { selector: '#c' }, { error: 'x' }, 'https://site.com/');
  await obs.observeCommand('click_element', { selector: '#d' }, {}, 'https://site.com/');
  await obs.observeCommand('click_element', { selector: '#d' }, { error: 'x' }, 'https://site.com/');
  await obs.observeCommand('click_element', { selector: '#d' }, { error: 'x' }, 'https://site.com/');
  await obs.observeCommand('click_element', { selector: 'tref_1' }, {}, 'https://site.com/');
  const r = await obs.getObservations('site.com');
  assert.deepEqual(Array.from(r.selectors.map(s => s.selector)), ['#a', '#b']);
  assert.equal(r.selectors[0].successes, 3);

  const { CONFIG } = obs._internals;
  for (let i = 0; i < CONFIG.maxSelectorsPerDomain + 10; i++) {
    await obs.observeCommand('click_element', { selector: '#s' + i }, {}, 'https://site.com/');
  }
  const st = obs._internals._state();
  assert.equal(Object.keys(st.observations['site.com'].selectors).length, 200);
});

test('persist and reload; clear', async () => {
  const a = load();
  await a.obs.noteCommandDomain('https://site.com/');
  await a.obs.observeCommand('click_element', { selector: '#a' }, {}, 'https://site.com/');
  const cleared = await a.obs.clearObservations('site.com');
  assert.equal(cleared.cleared, true);
  assert.equal(a.store.tethernetObservations['site.com'], undefined);
  assert.deepEqual(Array.from(a.store.tethernetObservedDomains), []);

  const b = load({ tethernetObservedDomains: ['x.com'], tethernetObservations: { 'x.com': { api: {}, selectors: { '#q': { selector: '#q', actions: ['click'], successes: 2, failures: 0, lastSeen: 1 } } } } });
  const r = await b.obs.getObservations('x.com');
  assert.equal(r.selectors[0].selector, '#q');
});

test('handlers resolve tabId and validate input', async () => {
  const { obs } = load({}, { 7: 'https://www.site.com/x' });
  const r = await obs.handleGetSiteObservations({ tabId: 7 });
  assert.equal(r.domain, 'site.com');
  await assert.rejects(() => obs.handleGetSiteObservations({}));
  await assert.rejects(() => obs.handleClearSiteObservations({}));
});

test('noise filter: preflights, flag services and RUM beacons', () => {
  const { obs } = load();
  const f = obs._internals.shouldObserveRequest;
  const ok = { type: 'xmlhttprequest', statusCode: 200, method: 'POST', url: 'https://samizdat-graphql.nytimes.com/graphql/v2' };
  assert.equal(f(ok), true);
  assert.equal(f({ ...ok, method: 'OPTIONS' }), false);
  assert.equal(f({ ...ok, url: 'https://www.nytimes.com/statsig/initialize' }), false);
  assert.equal(f({ ...ok, url: 'https://events.statsigapi.net/v1/rgstr' }), false);
  assert.equal(f({ ...ok, url: 'https://cooking.nytimes.com/rgstr' }), false);
  assert.equal(f({ ...ok, url: 'https://phx.bmtrcs.com/c' }), false);
  assert.equal(f({ ...ok, url: 'https://a.nytimes.com/svc/nyt/abra-config' }), false);
  assert.equal(f({ ...ok, url: 'https://gum.criteo.com/sync' }), false);
});
