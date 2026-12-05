import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'shared', 'usbanner.js'), 'utf8');

function load() {
  const ctx = { console, String };
  ctx.self = ctx;
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  return ctx.TethernetUserScriptsBanner._copy;
}

test('nothing to say when the setting is on, or the state is unknown', () => {
  const copy = load();
  assert.equal(copy({ state: 'on', chromeMajor: 140, extensionId: 'x' }), null);
  assert.equal(copy(null), null);
  assert.equal(copy({}), null);
  assert.equal(copy({ state: 'weird' }), null);
});

test('Chrome 138+: Allow User Scripts on the details page', () => {
  const c = load()({ state: 'off', chromeMajor: 140, extensionId: 'abc' });
  assert.equal(c.title, 'Allow User Scripts is off');
  assert.match(c.body, /Auto scripts won't run/);
  assert.match(c.how, /Allow User Scripts/);
  assert.equal(c.url, 'chrome://extensions/?id=abc');
});

test('Chrome 135-137: Developer mode on the extensions page', () => {
  const c = load()({ state: 'off', chromeMajor: 136, extensionId: 'abc' });
  assert.equal(c.title, 'Developer mode is off');
  assert.match(c.how, /Developer mode/);
  assert.equal(c.url, 'chrome://extensions/');
});

test('Chrome too old: no settings button', () => {
  const c = load()({ state: 'old', chromeMajor: 130, extensionId: 'abc' });
  assert.match(c.title, /too old/);
  assert.equal(c.url, null);
  assert.equal(c.button, null);
});
