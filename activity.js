/**
 * Tethernet activity tracker.
 *
 * Records what the extension is doing for the connected session, so the popup and the
 * toolbar icon can show it: which command is running and on which site, the last few
 * commands with their outcome and duration, and per-session counts.
 *
 * State lives in memory and is mirrored to chrome.storage.session, which survives the
 * MV3 worker being killed when idle but clears on extension reload. Counts reset when a
 * different MCP server process (a new PID) connects.
 *
 * Loaded with importScripts('activity.js'). Exposes self.TethernetActivity.
 */
(function () {
  'use strict';

  const KEY = 'tethernetActivity';
  const LOG_MAX = 4;
  const BUSY_BADGE_DELAY_MS = 250;   // a 20ms command should not flicker the icon
  // Plumbing between server and extension, not work the user would recognise.
  const INTERNAL = new Set(['note_site_info', 'sync_page_fixes']);

  const BADGE = {
    busy: { text: '•••', color: '#ff6b35' },
    rec: { text: 'REC', color: '#dc3545' },
    error: { text: 'ERR', color: '#dc3545' },
  };

  let state = fresh(null);
  let loaded = null;
  const inflight = new Map();         // id -> { action, domain, startedAt }
  let nextId = 1;
  let busyTimer = null;
  let busyBadge = false;
  let isRecording = () => false;

  function fresh(pid) {
    return {
      pid,
      commands: 0,
      errors: 0,
      totalMs: 0,
      log: [],                // newest first: { action, domain, ok, ms, error, t }
      site: null,             // last domain a command targeted
      lastError: false,       // last finished command failed
      lastEndAt: null,
      siteInfo: {},           // domain -> { specs, scripts }
    };
  }

  function load() {
    if (!loaded) {
      loaded = chrome.storage.session.get(KEY)
        .then(got => { if (got && got[KEY]) state = { ...fresh(null), ...got[KEY] }; })
        .catch(() => {});
    }
    return loaded;
  }

  function persist() {
    chrome.storage.session.set({ [KEY]: state }).catch(() => {});
  }

  function domainOf(url) {
    try {
      const u = new URL(url);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      return u.hostname.replace(/^www\./, '');
    } catch (_) { return null; }
  }

  function snapshot() {
    const running = [...inflight.values()];
    const current = running.length ? running[running.length - 1] : null;
    return {
      phase: current ? 'executing' : 'idle',
      current: current ? { action: current.action, domain: current.domain, startedAt: current.startedAt } : null,
      inflight: running.length,
      commands: state.commands,
      errors: state.errors,
      avgMs: state.commands ? Math.round(state.totalMs / state.commands) : null,
      log: state.log,
      site: state.site,
      siteInfo: state.site ? state.siteInfo[state.site] || null : null,
      sites: state.siteInfo,
      lastError: state.lastError,
      lastEndAt: state.lastEndAt,
      now: Date.now(),
    };
  }

  function broadcast(event) {
    chrome.runtime.sendMessage({ type: 'activity', event, activity: snapshot() }).catch(() => {});
  }

  // Priority: a running command, then a running capture, then the last command failing.
  function refreshBadge() {
    let b = null;
    if (busyBadge && inflight.size) b = BADGE.busy;
    else if (isRecording()) b = BADGE.rec;
    else if (state.lastError) b = BADGE.error;
    chrome.action.setBadgeText({ text: b ? b.text : '' }).catch(() => {});
    if (b) chrome.action.setBadgeBackgroundColor({ color: b.color }).catch(() => {});
  }

  async function begin(action, tabUrl) {
    if (INTERNAL.has(action)) return null;
    await load();
    const id = nextId++;
    const domain = tabUrl ? domainOf(tabUrl) : null;
    if (domain) state.site = domain;
    inflight.set(id, { action, domain, startedAt: Date.now() });
    if (!busyTimer) {
      busyTimer = setTimeout(() => { busyTimer = null; busyBadge = true; refreshBadge(); }, BUSY_BADGE_DELAY_MS);
    }
    broadcast('begin');
    return id;
  }

  function end(id, error) {
    if (id == null) return;
    const run = inflight.get(id);
    if (!run) return;
    inflight.delete(id);
    const ms = Date.now() - run.startedAt;
    const ok = !error;
    state.commands++;
    state.totalMs += ms;
    if (!ok) state.errors++;
    state.lastError = !ok;
    state.lastEndAt = Date.now();
    state.log.unshift({ action: run.action, domain: run.domain, ok, ms, error: ok ? null : String(error).slice(0, 120), t: state.lastEndAt });
    state.log.length = Math.min(state.log.length, LOG_MAX);
    if (!inflight.size) {
      clearTimeout(busyTimer);
      busyTimer = null;
      busyBadge = false;
    }
    refreshBadge();
    persist();
    broadcast(ok ? 'end' : 'error');
  }

  async function onSession(pid) {
    await load();
    if (pid == null || state.pid === pid) return;
    state = fresh(pid);
    persist();
    refreshBadge();
    broadcast('reset');
  }

  async function noteSiteInfo(params) {
    await load();
    const domain = String((params && params.domain) || '').replace(/^www\./, '');
    if (!domain) return { ok: false };
    state.siteInfo[domain] = {
      specs: Number(params.specs) || 0,
      scripts: Number(params.scripts) || 0,
    };
    persist();
    broadcast('site');
    return { ok: true };
  }

  async function get() {
    await load();
    return snapshot();
  }

  function setRecordingProbe(fn) { isRecording = fn; }

  self.TethernetActivity = {
    begin, end, onSession, noteSiteInfo, get, refreshBadge, setRecordingProbe,
    _internals: { domainOf, BADGE, INTERNAL, LOG_MAX },
  };
})();
