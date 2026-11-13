import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'pagefix.js'), 'utf8');

function load({ userScriptsOn = true, preRegistered = [] } = {}) {
  const store = {};
  let registered = [...preRegistered];
  const ctx = {
    console, URL, Object, Array, Set, Map, Promise, Error, JSON, String,
    chrome: {
      storage: { local: {
        get: async (keys) => Object.fromEntries([].concat(keys).filter(k => k in store).map(k => [k, JSON.parse(JSON.stringify(store[k]))])),
        set: async (o) => { Object.assign(store, JSON.parse(JSON.stringify(o))); },
      } },
      userScripts: {
        getScripts: async () => { if (!userScriptsOn) throw new Error('off'); return registered.map(s => ({ ...s })); },
        unregister: async ({ ids }) => { registered = registered.filter(s => !ids.includes(s.id)); },
        register: async (list) => { for (const s of list) { if (registered.some(r => r.id === s.id)) throw new Error('dup'); registered.push(s); } },
      },
    },
  };
  ctx.self = ctx;
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  return { pf: ctx.TethernetPageFix, store, reg: () => registered };
}

const fix = (o = {}) => ({ id: 'nytimes.com/hide-wall', domain: 'nytimes.com', name: 'hide-wall', description: 'd', path: '/*',
  matches: ['*://nytimes.com/*', '*://*.nytimes.com/*'], runAt: 'start', watch: true, world: 'USER_SCRIPT', enabled: true, code: '1', ...o });

test('sync registers enabled fixes and replaces earlier page-fix registrations, leaving others alone', async () => {
  const { pf, reg } = load({ preRegistered: [{ id: 'pagefix:old' }, { id: 'someone-else' }] });
  const r = await pf.sync({ fixes: [fix(), fix({ id: 'a.com/off', domain: 'a.com', enabled: false })] });
  assert.equal(r.registered, 1);
  assert.equal(r.total, 2);
  const ids = reg().map(s => s.id).sort();
  assert.deepEqual(ids, ['pagefix:nytimes.com:hide-wall', 'someone-else']);
  const s = reg().find(x => x.id.startsWith('pagefix:'));
  assert.equal(s.runAt, 'document_start');
  assert.equal(s.world, 'USER_SCRIPT');
  assert.deepEqual([...s.matches], ['*://nytimes.com/*', '*://*.nytimes.com/*']);
});

test('syncing twice does not fail on duplicate ids', async () => {
  const { pf } = load();
  await pf.sync({ fixes: [fix()] });
  const r = await pf.sync({ fixes: [fix()] });
  assert.equal(r.registered, 1);
  assert.equal(r.errors, undefined);
});

test('switching a site off in the popup unregisters its fixes and is remembered', async () => {
  const { pf, reg } = load();
  await pf.sync({ fixes: [fix()] });
  await pf.setSiteEnabled('nytimes.com', false);
  assert.equal(reg().length, 0);
  await pf.sync({ fixes: [fix()] });
  assert.equal(reg().length, 0);
  const info = await pf.forUrl('https://www.nytimes.com/2026/11/12/x.html');
  assert.equal(info.enabled, false);
  assert.equal(info.fixes.length, 1);
  await pf.setSiteEnabled('nytimes.com', true);
  assert.equal(reg().length, 1);
});

test('forUrl matches subdomains only, and ignores non-web URLs', async () => {
  const { pf } = load();
  await pf.sync({ fixes: [fix()] });
  assert.equal((await pf.forUrl('https://cooking.nytimes.com/')).fixes.length, 1);
  assert.equal((await pf.forUrl('https://notnytimes.com/')).fixes.length, 0);
  assert.equal((await pf.forUrl('chrome://extensions')).domain, null);
});

test('with User Scripts off it stores the list and reports why nothing was registered', async () => {
  const { pf, store } = load({ userScriptsOn: false });
  const r = await pf.sync({ fixes: [fix()] });
  assert.equal(r.userScripts, 'off');
  assert.equal(r.registered, 0);
  assert.equal(store.tethernetPageFixes.length, 1);
});
