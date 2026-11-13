/**
 * Tethernet side panel: the active tab's site, its saved scripts (with a form and a Run
 * button), its site specs and its page fixes.
 *
 * Scripts and specs live on disk, so they come from the MCP server through the service
 * worker (panel_request). Scripts run on the server, which sends them to this tab as
 * run_script does. Page fixes are read from the extension's own copy and work offline.
 */
(function () {
  'use strict';

  const { parseArgs, collectArgs, tableOf } = self.TethernetPanelLib;
  const $ = (id) => document.getElementById(id);
  const MAX_ROWS = 200;
  const MAX_PRE = 20000;

  let windowId = null;
  let tab = null;            // { id, url }
  let domain = null;
  let connected = false;
  let site = null;           // server answer for domain: { specs, scripts, outputDir }
  let loadSeq = 0;
  const results = new Map(); // `${domain}/${name}` -> result element, kept across re-renders
  const running = new Set(); // `${domain}/${name}` while a run is in flight

  // --- helpers ---

  function el(tag, attrs, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') n.className = v;
      else if (k === 'text') n.textContent = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v === true ? '' : v);
    }
    for (const k of kids.flat()) if (k != null) n.append(k);
    return n;
  }

  function siteOf(url) {
    try {
      const u = new URL(url);
      return /^https?:$/.test(u.protocol) ? u.hostname.replace(/^www\./, '') : null;
    } catch (_) { return null; }
  }

  function request(op, params) {
    return chrome.runtime.sendMessage({ type: 'panel_request', op, params })
      .then(r => r || { error: 'No answer from the extension.' })
      .catch(e => ({ error: e.message }));
  }

  function formatMs(ms) {
    return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
  }

  function formatBytes(n) {
    return n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`;
  }

  function cell(v) {
    if (v == null) return '';
    const s = String(v);
    return s.length > 200 ? s.slice(0, 200) + '…' : s;
  }

  // --- tabs ---

  document.querySelectorAll('.tabsbar button').forEach(b => {
    b.addEventListener('click', () => {
      document.querySelectorAll('.tabsbar button').forEach(x => {
        x.classList.toggle('on', x === b);
        x.setAttribute('aria-selected', String(x === b));
      });
      document.querySelectorAll('.pane').forEach(p => { p.hidden = p.dataset.pane !== b.dataset.tab; });
    });
  });

  // --- connection ---

  function renderConn() {
    $('conn').className = 'conn' + (connected ? '' : ' off');
    $('conn-text').textContent = connected ? 'Connected' : 'Disconnected';
  }

  // --- loading the site ---

  async function load() {
    const seq = ++loadSeq;
    const d = tab ? siteOf(tab.url) : null;
    const changed = d !== domain;
    domain = d;
    if (changed) {
      // Another site: its phase starts from what is running there now.
      clearTimeout(phaseTimer);
      phase = activity && (activity.running || []).some(mine) ? 'executing' : 'idle';
    }
    renderPipe();
    renderLog(null);
    $('site-name').textContent = domain || 'No website';
    $('site-tile').textContent = domain ? domain[0] : '?';
    loadFixes();
    if (!domain) { site = null; renderScripts(); renderSpecs(); return; }
    if (!connected) { site = null; renderScripts(); renderSpecs(); return; }
    if (changed) { site = null; renderScripts(true); renderSpecs(true); }
    const r = await request('site', { domain });
    if (seq !== loadSeq) return;
    // Unchanged data: leave the panel alone so typed arguments are not lost.
    if (!changed && !r.error && site && JSON.stringify(r.result) === JSON.stringify(site)) return;
    site = r.result || null;
    renderScripts(false, r.error);
    renderSpecs(false, r.error);
  }

  function notConnectedNote(what) {
    return el('p', { class: 'empty' },
      `Connect Tethernet to see this site's ${what}. Ask Claude to `, el('b', { text: 'connect Tethernet' }), ', then paste the port in the popup.');
  }

  // --- scripts ---

  function renderScripts(loading, error) {
    const pane = $('pane-scripts');
    const n = site ? site.scripts.length : null;
    $('n-scripts').textContent = n == null ? '' : String(n);
    if (!domain) return pane.replaceChildren(el('p', { class: 'empty', text: 'Open a website to see its scripts.' }));
    if (!connected) return pane.replaceChildren(notConnectedNote('scripts'));
    if (loading) return pane.replaceChildren(el('p', { class: 'empty', text: 'Loading…' }));
    if (error) return pane.replaceChildren(el('p', { class: 'err', text: error === 'not_connected' ? 'Not connected.' : error }));
    if (!site || !site.scripts.length) {
      return pane.replaceChildren(el('p', { class: 'empty', text: `No saved scripts for ${domain}. Ask Claude to write one.` }));
    }
    const open = new Set([...pane.querySelectorAll('details[open]')].map(d => d.dataset.name));
    pane.replaceChildren(...site.scripts.map(s => scriptCard(s, open.has(s.name) || site.scripts.length === 1)));
  }

  function scriptCard(s, open) {
    const key = `${domain}/${s.name}`;
    const fields = parseArgs(s.args);
    const inputs = {};
    const form = el('div', { class: 'form' });

    if (fields === null) {
      const id = `a-${s.name}-json`;
      const ta = el('textarea', { id, spellcheck: 'false', placeholder: '{ }' });
      inputs.__json = ta;
      form.append(el('div', { class: 'field' },
        el('label', { for: id }, 'args ', el('em', { text: s.args })), ta));
    } else {
      for (const f of fields) {
        const id = `a-${s.name}-${f.name}`;
        if (f.type === 'boolean') {
          const cb = el('input', { type: 'checkbox', id, checked: f.def === 'true' });
          inputs[f.name] = cb;
          form.append(el('div', { class: 'field check' }, cb, el('label', { for: id, text: f.name })));
          continue;
        }
        const inp = el('input', { type: 'text', id, spellcheck: 'false', autocomplete: 'off',
          placeholder: f.def !== undefined ? f.def : f.rawType });
        inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') run(); });
        inputs[f.name] = inp;
        const note = f.optional ? `optional${f.def !== undefined ? ' · default ' + f.def : ''}` : f.rawType;
        form.append(el('div', { class: 'field' }, el('label', { for: id }, f.name + ' ', el('em', { text: note })), inp));
      }
    }

    const btn = el('button', { class: 'run', type: 'button', text: 'Run' });
    const status = el('span', { class: 't', text: s.output === 'file' ? 'saves a file' : '' });
    const err = el('p', { class: 'err', hidden: true });
    form.append(el('div', { class: 'row' }, btn, status), err);
    btn.addEventListener('click', () => run());
    if (running.has(key)) { btn.disabled = true; status.textContent = 'Running…'; }

    const card = el('details', { class: 'card', 'data-name': s.name, open },
      el('summary', {},
        el('span', { class: 'nm', text: s.name }),
        el('span', { class: 'badge' + (s.output === 'file' ? ' file' : ''), text: s.output === 'file' ? 'file' : 'inline' }),
        s.description ? el('span', { class: 'ds', text: s.description }) : null),
      form);
    if (results.has(key)) card.append(results.get(key));
    return card;

    async function run() {
      if (running.has(key)) return;
      err.hidden = true;
      let args;
      if (fields === null) {
        const text = inputs.__json.value.trim();
        try { args = text ? JSON.parse(text) : {}; } catch (_) { err.textContent = 'args must be JSON.'; err.hidden = false; return; }
      } else {
        const values = {};
        for (const f of fields) values[f.name] = f.type === 'boolean' ? inputs[f.name].checked : inputs[f.name].value;
        const c = collectArgs(fields, values);
        if (c.error) { err.textContent = c.error; err.hidden = false; return; }
        args = c.args;
      }
      // The tab may have moved on since the panel rendered.
      const [now] = await chrome.tabs.query({ active: true, windowId });
      if (!now || siteOf(now.url) !== domain) {
        err.textContent = `The active tab is no longer on ${domain}.`; err.hidden = false; return;
      }
      running.add(key);
      btn.disabled = true;
      const started = Date.now();
      const tick = setInterval(() => { status.textContent = `Running… ${formatMs(Date.now() - started)}`; }, 200);
      const r = await request('run', { tabId: now.id, name: s.name, args });
      clearInterval(tick);
      running.delete(key);
      btn.disabled = false;
      status.textContent = s.output === 'file' ? 'saves a file' : '';
      const node = resultNode(s.name, r);
      results.set(key, node);
      card.querySelector('.result')?.remove();
      card.append(node);
    }
  }

  function resultNode(name, r) {
    if (r.error) {
      const msg = r.error === 'not_connected' ? 'Tethernet disconnected before the script finished.' : r.error;
      return el('div', { class: 'result' },
        el('div', { class: 'rh' }, el('span', { class: 'bad', text: `✗ ${name}` })),
        el('div', { class: 'msg', text: msg }));
    }
    const res = r.result || {};
    const took = res.ms != null ? formatMs(res.ms) : '';

    if (res.file) {
      const f = res.file;
      return el('div', { class: 'result' },
        el('div', { class: 'rh' },
          el('span', { class: 'ok', text: `✓ ${name}` }),
          el('span', { class: 'meta', text: [f.bytes != null ? formatBytes(f.bytes) : '', took].filter(Boolean).join(' · ') }),
          el('button', { class: 'ghost', type: 'button', text: 'Show in Finder',
            onclick: () => request('reveal', { path: f.outFile }) })),
        el('div', { class: 'path', text: f.outFile }));
    }

    const value = res.value;
    const json = JSON.stringify(value, null, 2) ?? 'undefined';
    const copy = el('button', { class: 'ghost', type: 'button', text: 'Copy JSON' });
    copy.addEventListener('click', () => {
      navigator.clipboard.writeText(json).then(() => { copy.textContent = 'Copied'; setTimeout(() => { copy.textContent = 'Copy JSON'; }, 1200); })
        .catch(() => { copy.textContent = 'Copy failed'; });
    });

    const t = tableOf(value);
    const meta = [];
    if (t) {
      meta.push(`${t.rows.length} ${t.path || 'row'}${t.path ? '' : (t.rows.length === 1 ? '' : 's')}`);
      for (const [k, v] of t.summary) meta.push(`${k} ${v}`);
    }
    if (took) meta.push(took);
    const head = el('div', { class: 'rh' },
      el('span', { class: 'ok', text: `✓ ${name}` }), el('span', { class: 'meta', text: meta.join(' · ') }), copy);

    if (t && t.columns.length) {
      const shown = t.rows.slice(0, MAX_ROWS);
      const table = el('table', {},
        el('thead', {}, el('tr', {}, t.columns.map(c => el('th', { text: c })))),
        el('tbody', {}, shown.map(row => el('tr', {}, t.columns.map(c => el('td', { text: cell(row[c]), title: row[c] == null ? null : String(row[c]) }))))));
      const more = t.rows.length > MAX_ROWS ? el('p', { class: 'empty', text: `First ${MAX_ROWS} of ${t.rows.length} shown. Copy JSON for all.` }) : null;
      return el('div', { class: 'result' }, head, el('div', { class: 'tablewrap' }, table), more);
    }
    const text = json.length > MAX_PRE ? json.slice(0, MAX_PRE) + `\n… ${json.length - MAX_PRE} more characters. Copy JSON for all.` : json;
    return el('div', { class: 'result' }, head, el('pre', { text }));
  }

  // --- specs ---

  function renderSpecs(loading, error) {
    const pane = $('pane-specs');
    $('n-specs').textContent = site ? String(site.specs.length) : '';
    if (!domain) return pane.replaceChildren(el('p', { class: 'empty', text: 'Open a website to see its specs.' }));
    if (!connected) return pane.replaceChildren(notConnectedNote('specs'));
    if (loading) return pane.replaceChildren(el('p', { class: 'empty', text: 'Loading…' }));
    if (error) return pane.replaceChildren(el('p', { class: 'err', text: error === 'not_connected' ? 'Not connected.' : error }));
    if (!site || !site.specs.length) {
      return pane.replaceChildren(el('p', { class: 'empty', text: `No site specs for ${domain} yet. Claude saves them as it works on the site.` }));
    }
    const order = ['profile', 'api', 'dom', 'storage', 'workflow'];
    const specs = [...site.specs].sort((a, b) => order.indexOf(a.type) - order.indexOf(b.type) || a.title.localeCompare(b.title));
    pane.replaceChildren(...specs.map(s => el('details', { class: 'card' },
      el('summary', {},
        el('span', { class: 'title', text: s.title }),
        el('span', { class: 'badge file', text: s.type }),
        el('span', { class: 'ds', text: s.age })),
      el('pre', { text: s.content }))),
      el('p', { class: 'empty', text: 'Read-only. Ask Claude to add or change specs.' }));
  }

  // --- page fixes (local, works offline) ---

  function loadFixes() {
    const pane = $('pane-fixes');
    if (!tab || !domain) {
      $('n-fixes').textContent = '';
      pane.replaceChildren(el('p', { class: 'empty', text: 'Open a website to see its page fixes.' }));
      return;
    }
    chrome.runtime.sendMessage({ type: 'popup_get_page_fixes', url: tab.url }).then(info => {
      const fixes = (info && info.fixes) || [];
      $('n-fixes').textContent = String(fixes.length);
      if (!fixes.length) {
        pane.replaceChildren(el('p', { class: 'empty', text: `No page fixes on ${domain}. Ask Claude to save one when a change should survive reloads.` }));
        return;
      }
      const toggle = el('input', { type: 'checkbox', id: 'fix-site-toggle', checked: !!info.enabled });
      toggle.addEventListener('change', () => {
        chrome.runtime.sendMessage({ type: 'popup_set_page_fixes_enabled', domain: info.domain, enabled: toggle.checked }).catch(() => {});
      });
      pane.replaceChildren(
        el('div', { class: 'sitefix' },
          el('label', { for: 'fix-site-toggle', text: `Page fixes on ${info.domain}` }),
          el('span'),
          el('label', { class: 'toggle' }, toggle, el('span', { class: 'slider' }))),
        ...fixes.map(f => el('div', { class: 'fix' },
          el('div', {},
            el('div', { class: 'nm', text: f.name + (f.enabled ? '' : ' (off)') }),
            f.description ? el('div', { class: 'ds', text: f.description }) : null,
            el('div', { class: 'ds', text: `runs on ${info.domain}${f.path || '/*'}` })))),
        el('p', { class: 'empty', text: 'The switch applies after the next page load.' }));
    }).catch(() => {});
  }

  // --- activity: what Claude is doing, scoped to this site ---
  //
  // The extension serves one Claude session at a time and records the tab each command
  // acts on. The pipeline animates only for commands on this panel's site; work on another
  // site shows dimmed with that site's name.

  const RECEIVE_MS = 350;
  const RETURN_MS = 700;
  const LOG_ROWS = 8;
  let activity = null;
  let phase = 'idle';          // receiving | executing | returning | error | idle, for this site
  let phaseTimer = null;
  let scope = 'tab';
  try { if (localStorage.getItem('tethernetPanelScope') === 'all') scope = 'all'; } catch (_) {}

  function formatAgo(ms) {
    const s = Math.round(ms / 1000);
    if (s < 60) return `${s}s`;
    const m = Math.round(s / 60);
    return m < 60 ? `${m}m` : `${Math.round(m / 60)}h`;
  }

  // "This site": any tab on the same site as the panel's tab, so two tabs of one site
  // count together.
  const mine = (e) => !!(e && domain && e.domain === domain);

  function renderPipe() {
    const pipe = $('pipe');
    const a = activity;
    let state, st, what = '', where = '', t = '';
    const running = (a && a.running) || [];
    const here = running.filter(mine);
    const other = running.filter(r => !mine(r));
    const lastHere = a && a.log ? a.log.find(mine) : null;

    if (!connected) {
      state = 'off'; st = 'Not connected';
      what = 'Ask Claude to connect Tethernet';
      where = 'Then paste the port in the popup';
    } else if (here.length && (phase === 'receiving' || phase === 'executing')) {
      const cur = here[here.length - 1];
      state = phase; st = phase === 'receiving' ? 'Received' : 'Executing';
      what = cur.action;
      where = phase === 'receiving' ? 'from Claude' : 'on this site';
      t = formatMs(Date.now() - cur.startedAt);
    } else if (phase === 'returning' && lastHere) {
      state = 'returning'; st = 'Returning'; what = lastHere.action; where = 'result to Claude'; t = formatMs(lastHere.ms);
    } else if (phase === 'error' && lastHere && !lastHere.ok) {
      state = 'error'; st = 'Failed'; what = lastHere.action; where = lastHere.error || ''; t = formatMs(lastHere.ms);
    } else if (other.length) {
      const cur = other[other.length - 1];
      state = 'elsewhere'; st = 'Elsewhere'; what = cur.action;
      where = cur.domain ? `on another site · ${cur.domain}` : 'not on a site';
      t = formatMs(Date.now() - cur.startedAt);
    } else {
      state = 'idle'; st = 'Idle';
      if (lastHere) {
        what = `last: ${lastHere.action}`;
        where = `on this site ${formatAgo(Date.now() - lastHere.t)} ago · ${lastHere.ok ? 'ok' : 'failed'}`;
      } else {
        what = 'Waiting for commands';
        where = 'none on this site yet';
      }
    }
    pipe.dataset.state = state;
    $('st').textContent = st;
    $('what').textContent = what;
    $('where').textContent = where;
    $('where').title = where;
    $('elapsed').textContent = t;
  }

  function renderLog(prev) {
    const a = activity;
    const ul = $('log');
    const stats = $('act-stats');
    if (!a) { ul.replaceChildren(); stats.textContent = ''; return; }
    const entries = scope === 'tab' ? a.log.filter(mine) : a.log;

    // Stats: the session's totals, or this site's from the recent log.
    let n, errs, avg;
    if (scope === 'all') { n = a.commands; errs = a.errors; avg = a.avgMs; }
    else {
      n = entries.length; errs = entries.filter(e => !e.ok).length;
      avg = n ? Math.round(entries.reduce((s, e) => s + e.ms, 0) / n) : null;
    }
    stats.replaceChildren(`${n} cmd${n === 1 ? '' : 's'} · `,
      el('span', { class: errs ? 'bad' : null, text: `${errs} err` }),
      avg == null ? '' : ` · avg ${formatMs(avg)}`);

    if (!entries.length) {
      ul.replaceChildren(el('li', {}, el('span', { class: 'empty',
        text: !connected ? 'Not connected.' : scope === 'tab' ? 'No commands on this site yet.' : 'No commands yet this session.' })));
      return;
    }
    const newestBefore = prev && prev.log && prev.log[0] ? prev.log[0].t : null;
    ul.replaceChildren(...entries.slice(0, LOG_ROWS).map((e, i) => el('li',
      { class: i === 0 && newestBefore != null && e.t !== newestBefore ? 'new' : null, title: !e.ok && e.error ? e.error : null },
      el('span', { class: e.ok ? 'ok' : 'no', text: e.ok ? '✓' : '✗' }),
      el('span', { text: e.action }),
      el('span', { class: 'd', text: scope === 'all' ? (e.domain || '—') : formatAgo(Date.now() - e.t) + ' ago' }),
      el('span', { class: 'ms', text: e.ok ? formatMs(e.ms) : 'error' }))));
  }

  function setPhase(p) { phase = p; renderPipe(); }

  function onActivity(event, next) {
    const prev = activity;
    activity = next;
    renderLog(prev);
    clearTimeout(phaseTimer);
    if (event === 'begin' && next.current && mine(next.current)) {
      setPhase('receiving');
      phaseTimer = setTimeout(() => setPhase('executing'), RECEIVE_MS);
    } else if ((event === 'end' || event === 'error') && mine(next.log[0])) {
      if ((next.running || []).some(mine)) { setPhase('executing'); return; }
      if (event === 'error') { setPhase('error'); return; }
      setPhase('returning');
      phaseTimer = setTimeout(() => setPhase('idle'), RETURN_MS);
    } else {
      setPhase((next.running || []).some(mine) ? 'executing' : phase === 'error' ? 'error' : 'idle');
    }
  }

  function setScope(next) {
    scope = next;
    try { localStorage.setItem('tethernetPanelScope', scope); } catch (_) {}
    $('scope-tab').classList.toggle('on', scope === 'tab');
    $('scope-all').classList.toggle('on', scope === 'all');
    $('scope-tab').setAttribute('aria-pressed', String(scope === 'tab'));
    $('scope-all').setAttribute('aria-pressed', String(scope === 'all'));
    renderLog(null);
  }
  $('scope-tab').addEventListener('click', () => setScope('tab'));
  $('scope-all').addEventListener('click', () => setScope('all'));

  // Elapsed times and "ago" labels keep moving.
  setInterval(() => { renderPipe(); }, 250);
  setInterval(() => { renderLog(null); }, 5000);

  // --- following the active tab ---

  async function refreshTab() {
    const [t] = await chrome.tabs.query({ active: true, windowId });
    tab = t ? { id: t.id, url: t.url || '' } : null;
    load();
  }

  chrome.tabs.onActivated.addListener((info) => { if (info.windowId === windowId) refreshTab(); });
  chrome.tabs.onUpdated.addListener((tabId, change) => {
    if (tab && tabId === tab.id && change.url) { tab.url = change.url; if (siteOf(change.url) !== domain) load(); }
  });

  chrome.runtime.onMessage.addListener((message) => {
    if (message.type === 'state_changed') {
      const was = connected;
      connected = message.connectionState === 'connected';
      renderConn();
      renderPipe();
      renderLog(null);
      if (was !== connected) { site = null; load(); }
    }
    if (message.type === 'activity') {
      onActivity(message.event, message.activity);
      // Specs or scripts changed on the server (a save from Claude).
      if (message.event === 'site' && connected && domain) load();
    }
  });

  (async function init() {
    const w = await chrome.windows.getCurrent();
    windowId = w.id;
    const state = await chrome.runtime.sendMessage({ type: 'get_state' }).catch(() => null);
    connected = !!state && state.connectionState === 'connected';
    renderConn();
    activity = await chrome.runtime.sendMessage({ type: 'get_activity' }).catch(() => null);
    setScope(scope);
    refreshTab();
  })();
})();
