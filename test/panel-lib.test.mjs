import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'sidepanel', 'panel-lib.js'), 'utf8');
const ctx = { Object, Array, Number, String, JSON };
ctx.self = ctx;
vm.runInNewContext(src, ctx);
const { parseArgs, collectArgs, tableOf } = ctx.TethernetPanelLib;
const plain = (x) => JSON.parse(JSON.stringify(x));

test('parses the chatgpt find header', () => {
  const f = plain(parseArgs("{ pattern: string, flags?: string = 'i', max?: number = 1000 }"));
  assert.deepEqual(f.map(x => [x.name, x.optional, x.type, x.def ?? null]), [
    ['pattern', false, 'string', null],
    ['flags', true, 'string', 'i'],
    ['max', true, 'number', '1000'],
  ]);
});

test('no @args means no fields; an odd shape means raw JSON', () => {
  assert.deepEqual(plain(parseArgs('')), []);
  assert.equal(parseArgs('string'), null);
  assert.equal(parseArgs('{ 1bad: string }'), null);
});

test('object types become JSON fields and commas inside them do not split', () => {
  const f = plain(parseArgs('{ opts?: { a: number, b: string }, id: string }'));
  assert.deepEqual(f.map(x => [x.name, x.type]), [['opts', 'json'], ['id', 'string']]);
});

test('collects values, converting numbers and skipping empty optionals', () => {
  const fields = parseArgs("{ pattern: string, flags?: string = 'i', max?: number = 1000 }");
  assert.deepEqual(plain(collectArgs(fields, { pattern: 'HVAC', flags: '', max: '50' })), { args: { pattern: 'HVAC', max: 50 } });
  assert.deepEqual(plain(collectArgs(fields, { pattern: ' ' })), { error: 'pattern is required.' });
  assert.deepEqual(plain(collectArgs(fields, { pattern: 'x', max: 'lots' })), { error: 'max must be a number.' });
});

test('finds the list to tabulate and keeps the rest as a summary', () => {
  const t = plain(tableOf({ scanned: 824, hits: [{ id: 'a', title: 'T', n: 1, extra: { x: 1 } }] }));
  assert.equal(t.path, 'hits');
  assert.deepEqual(t.columns, ['id', 'title', 'n']);
  assert.deepEqual(t.summary, [['scanned', 824]]);
  assert.equal(tableOf({ a: 1 }), null);
  assert.equal(tableOf('text'), null);
  assert.equal(plain(tableOf([{ a: 1 }])).rows.length, 1);
});
