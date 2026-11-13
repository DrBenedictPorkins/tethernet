/**
 * Side panel helpers with no DOM or chrome.* use, so they can be tested in Node.
 *
 *   parseArgs('{ pattern: string, flags?: string = \'i\', max?: number = 1000 }')
 *     -> [{ name, optional, type, def }]   or null when the header is not in that shape
 *   collectArgs(fields, values)  -> { args } or { error }
 *   tableOf(value)               -> { rows, columns, path, summary } or null
 *
 * Exposes self.TethernetPanelLib.
 */
(function () {
  'use strict';

  // Splits on commas that are not inside brackets, braces, parens or quotes.
  function splitTop(s) {
    const parts = [];
    let depth = 0, quote = null, cur = '';
    for (const ch of s) {
      if (quote) { cur += ch; if (ch === quote) quote = null; continue; }
      if (ch === '"' || ch === "'" || ch === '`') { quote = ch; cur += ch; continue; }
      if ('[{('.includes(ch)) depth++;
      if (']})'.includes(ch)) depth--;
      if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; continue; }
      cur += ch;
    }
    if (cur.trim()) parts.push(cur);
    return parts;
  }

  function unquote(v) {
    const m = /^(['"`])([\s\S]*)\1$/.exec(v);
    return m ? m[2] : v;
  }

  // The @args header: "{ name: type, other?: type = default }". Returns null for anything
  // else, and the panel then offers a raw JSON box.
  function parseArgs(spec) {
    const s = String(spec || '').trim();
    if (!s) return [];
    const m = /^\{([\s\S]*)\}$/.exec(s);
    if (!m) return null;
    const fields = [];
    for (const part of splitTop(m[1])) {
      const f = /^\s*([A-Za-z_$][\w$]*)\s*(\?)?\s*:\s*([^=]+?)\s*(?:=\s*([\s\S]+?))?\s*$/.exec(part);
      if (!f) return null;
      const type = f[3].trim();
      const def = f[4] !== undefined ? unquote(f[4].trim()) : undefined;
      fields.push({
        name: f[1],
        optional: !!f[2] || def !== undefined,
        type: type === 'number' ? 'number' : type === 'boolean' ? 'boolean' : type === 'string' ? 'string' : 'json',
        rawType: type,
        def,
      });
    }
    return fields;
  }

  // values: { name: string from the input, or boolean for a checkbox }.
  function collectArgs(fields, values) {
    const args = {};
    for (const f of fields) {
      const v = values[f.name];
      if (f.type === 'boolean') {
        if (v !== undefined && v !== null) args[f.name] = !!v;
        continue;
      }
      const text = v == null ? '' : String(v).trim();
      if (!text) {
        if (!f.optional) return { error: `${f.name} is required.` };
        continue;
      }
      if (f.type === 'number') {
        const n = Number(text);
        if (!Number.isFinite(n)) return { error: `${f.name} must be a number.` };
        args[f.name] = n;
      } else if (f.type === 'json') {
        try { args[f.name] = JSON.parse(text); } catch (_) { return { error: `${f.name} must be JSON (${f.rawType}).` }; }
      } else {
        args[f.name] = text;
      }
    }
    return { args };
  }

  function isRow(x) { return x && typeof x === 'object' && !Array.isArray(x); }
  function isPrimitive(x) { return x === null || ['string', 'number', 'boolean'].includes(typeof x); }

  // A list of objects to show as a table: the value itself, or its first property that is
  // one. Other primitive properties become the summary line ("scanned 824").
  function tableOf(value) {
    let rows = null, path = '', summary = [];
    if (Array.isArray(value) && value.length && value.every(isRow)) {
      rows = value;
    } else if (isRow(value)) {
      for (const [k, v] of Object.entries(value)) {
        if (!rows && Array.isArray(v) && v.every(isRow)) { rows = v; path = k; }
        else if (isPrimitive(v)) summary.push([k, v]);
      }
    }
    if (!rows) return null;
    const columns = [];
    for (const r of rows.slice(0, 20)) {
      for (const [k, v] of Object.entries(r)) {
        if (!columns.includes(k) && isPrimitive(v)) columns.push(k);
      }
    }
    return { rows, columns, path, summary };
  }

  self.TethernetPanelLib = { parseArgs, collectArgs, tableOf, _internals: { splitTop } };
})();
