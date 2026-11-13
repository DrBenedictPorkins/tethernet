/**
 * Tethernet site observers (passive).
 *
 * Learns, per domain Tethernet has worked on:
 *   - api:       endpoints the page's own XHR/fetch traffic hit (method, origin, normalized path)
 *   - selectors: selectors that worked (or failed) in tool calls
 *
 * Privacy: nothing is recorded for a domain until a server command has targeted a tab on it
 * (noteCommandDomain). Data stays in chrome.storage.local. Never records tref_N handles,
 * query strings, headers, bodies or response content.
 *
 * Loaded with importScripts('observer.js'). Exposes self.TethernetObserver.
 * The service worker can die at any time, so state is loaded lazily from storage and
 * flushed on a short debounce; only the last few seconds can be lost.
 */
(function () {
  'use strict';

  const CONFIG = {
    maxApiPerDomain: 100,
    maxSelectorsPerDomain: 200,
    persistDebounceMs: 5000,
    minApiHits: 2,
    maxApiReturned: 30,
    maxSelectorsReturned: 40,
    maxSelectorLength: 200,
    tabCacheMs: 5000,
    obsKey: 'tethernetObservations',
    domainsKey: 'tethernetObservedDomains',
  };

  // ---------------------------------------------------------------------------
  // Noise filters
  // ---------------------------------------------------------------------------

  const TRACKING_DOMAINS = [
    'google-analytics.com', 'googletagmanager.com', 'doubleclick.net', 'facebook.com',
    'connect.facebook.net', 'segment.io', 'api.segment.io', 'cdn.segment.com', 'mixpanel.com',
    'api.mixpanel.com', 'hotjar.com', 'static.hotjar.com', 'sentry.io', 'newrelic.com',
    'bam.nr-data.net', 'bugsnag.com', 'notify.bugsnag.com', 'browser-intake-datadoghq.com',
    'amplitude.com', 'api.amplitude.com', 'fullstory.com', 'rs.fullstory.com', 'logrocket.com',
    'r.lr-ingest.io', 'clarity.ms', 'googlesyndication.com', 'adservice.google.com',
    'pagead2.googlesyndication.com',
    // Feature flags, experiments and RUM beacons: high volume, never the site's own API.
    'statsig.com', 'statsigapi.net', 'featuregates.org', 'launchdarkly.com', 'optimizely.com',
    'bmtrcs.com', 'chartbeat.com', 'chartbeat.net', 'scorecardresearch.com', 'imrworldwide.com',
    'criteo.com', 'criteo.net', 'taboola.com', 'outbrain.com', 'amazon-adsystem.com',
    'adnxs.com', 'rubiconproject.com', 'pubmatic.com', 'casalemedia.com', 'krxd.net',
  ];

  const NOISY_PATH_RE = /\/statsig\/|\/rgstr$|abra-config|^\/(?:favicon\.ico|robots\.txt|sw\.js)|^\/_next\/static\/|^\/static\/(?:js|css)\/|^\/assets\/|^\/fonts\/|^\/sockjs-node\/|\.hot-update\./;
  const HASHED_SEGMENT_RE = /[a-f0-9]{20,}\./;

  function isTrackingHost(hostname) {
    for (const t of TRACKING_DOMAINS) {
      if (hostname === t || hostname.endsWith('.' + t)) return true;
    }
    return false;
  }

  /** True if the request is a real API call worth recording. */
  function shouldObserveRequest(details) {
    if (!details || details.type !== 'xmlhttprequest') return false;
    if (!details.statusCode) return false;
    // CORS preflights duplicate the real request and carry no information of their own.
    if (details.method === 'OPTIONS') return false;
    let url;
    try { url = new URL(details.url); } catch (_) { return false; }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    if (isTrackingHost(url.hostname)) return false;
    if (NOISY_PATH_RE.test(url.pathname)) return false;
    for (const seg of url.pathname.split('/')) {
      if (HASHED_SEGMENT_RE.test(seg)) return false;
    }
    return true;
  }

  // ---------------------------------------------------------------------------
  // Path normalization
  // ---------------------------------------------------------------------------

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const NUMERIC_RE = /^\d+$/;
  const LONG_HEX_RE = /^[0-9a-f]{16,}$/i;
  const LONG_TOKEN_RE = /^[A-Za-z0-9_-]{20,}$/;
  const KEBAB_WORDS_RE = /^[a-z]+-[a-z]+(-[a-z]+)*$/;

  function normalizeSegment(seg) {
    if (!seg) return seg;
    if (NUMERIC_RE.test(seg) || UUID_RE.test(seg) || LONG_HEX_RE.test(seg)) return ':id';
    if (LONG_TOKEN_RE.test(seg) && !KEBAB_WORDS_RE.test(seg)) return ':id';
    return seg;
  }

  function normalizePath(pathname) {
    return pathname.split('/').map(normalizeSegment).join('/') || '/';
  }

  function statusClass(code) {
    return Math.floor(code / 100) + 'xx';
  }

  function normalizeDomain(d) {
    if (typeof d !== 'string') return null;
    const s = d.trim().toLowerCase().replace(/^www\./, '');
    return s || null;
  }

  function domainOfUrl(url) {
    try {
      const u = new URL(url);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      return normalizeDomain(u.hostname);
    } catch (_) { return null; }
  }

  // ---------------------------------------------------------------------------
  // Selector tools
  // ---------------------------------------------------------------------------

  const SELECTOR_ACTIONS = new Map([
    ['click_element', 'click'],
    ['type_text', 'type'],
    ['hover_element', 'hover'],
    ['focus_element', 'focus'],
    ['select_option', 'select'],
    ['set_checkbox', 'checkbox'],
    ['scroll_to', 'scroll'],
    ['get_element', 'get'],
    ['get_ref', 'ref'],
    ['wait_for_element', 'wait'],
    ['native_click', 'native_click'],
    ['upload_file', 'upload'],
  ]);
  const FIELDS_ACTIONS = new Map([['fill_form', 'fill']]);

  function isEphemeral(sel) {
    return /^tref_\d+$/.test(sel.trim());
  }

  function cleanSelector(sel) {
    if (typeof sel !== 'string') return null;
    const s = sel.trim();
    if (!s || isEphemeral(s)) return null;
    return s.length > CONFIG.maxSelectorLength ? s.slice(0, CONFIG.maxSelectorLength) : s;
  }

  // ---------------------------------------------------------------------------
  // State (lazy load, debounced persist)
  // ---------------------------------------------------------------------------

  let observations = null;      // { [domain]: { api: {}, selectors: {} } }
  let observedDomains = null;   // Set<string>
  let loadPromise = null;
  let persistTimer = null;

  function ensureLoaded() {
    if (!loadPromise) {
      loadPromise = (async () => {
        try {
          const r = await chrome.storage.local.get([CONFIG.obsKey, CONFIG.domainsKey]);
          const o = r && r[CONFIG.obsKey];
          const d = r && r[CONFIG.domainsKey];
          observations = o && typeof o === 'object' ? o : {};
          observedDomains = new Set(Array.isArray(d) ? d : []);
        } catch (e) {
          observations = {};
          observedDomains = new Set();
          console.warn('[Tethernet observer] load failed:', e);
        }
      })();
    }
    return loadPromise;
  }

  function schedulePersist() {
    if (persistTimer) return;
    persistTimer = setTimeout(() => { persistTimer = null; persistNow(); }, CONFIG.persistDebounceMs);
  }

  async function persistNow() {
    if (!observations) return;
    try {
      await chrome.storage.local.set({
        [CONFIG.obsKey]: observations,
        [CONFIG.domainsKey]: Array.from(observedDomains),
      });
    } catch (e) {
      console.warn('[Tethernet observer] persist failed:', e);
    }
  }

  function bucket(domain) {
    if (!observations[domain]) observations[domain] = { api: {}, selectors: {} };
    const b = observations[domain];
    if (!b.api) b.api = {};
    if (!b.selectors) b.selectors = {};
    return b;
  }

  function evictOldest(map, cap) {
    const keys = Object.keys(map);
    while (keys.length > cap) {
      let oldestIdx = 0;
      for (let i = 1; i < keys.length; i++) {
        if ((map[keys[i]].lastSeen || 0) < (map[keys[oldestIdx]].lastSeen || 0)) oldestIdx = i;
      }
      delete map[keys[oldestIdx]];
      keys.splice(oldestIdx, 1);
    }
  }

  // ---------------------------------------------------------------------------
  // Domain gate
  // ---------------------------------------------------------------------------

  /** Mark a domain as one Tethernet has worked on. Called once per command with a tab. */
  async function noteCommandDomain(tabUrl) {
    const domain = domainOfUrl(tabUrl);
    if (!domain) return;
    await ensureLoaded();
    if (observedDomains.has(domain)) return;
    observedDomains.add(domain);
    persistNow();
  }

  // ---------------------------------------------------------------------------
  // API observer
  // ---------------------------------------------------------------------------

  function recordApi(domain, details, now) {
    let url;
    try { url = new URL(details.url); } catch (_) { return; }
    const method = (details.method || 'GET').toUpperCase();
    const path = normalizePath(url.pathname);
    const key = `${method} ${url.origin}${path}`;
    const api = bucket(domain).api;
    const sc = statusClass(details.statusCode);
    let e = api[key];
    if (!e) {
      e = api[key] = { method, origin: url.origin, path, statuses: {}, hits: 0, firstSeen: now, lastSeen: now };
    }
    e.hits++;
    e.lastSeen = now;
    e.statuses[sc] = (e.statuses[sc] || 0) + 1;
    evictOldest(api, CONFIG.maxApiPerDomain);
    schedulePersist();
  }

  const tabDomainCache = new Map(); // tabId -> { domain, t }

  async function domainForTab(tabId) {
    const hit = tabDomainCache.get(tabId);
    const now = Date.now();
    if (hit && now - hit.t < CONFIG.tabCacheMs) return hit.domain;
    let domain = null;
    try {
      const tab = await chrome.tabs.get(tabId);
      domain = domainOfUrl(tab && tab.url);
    } catch (_) { /* tab gone */ }
    tabDomainCache.set(tabId, { domain, t: now });
    if (tabDomainCache.size > 200) tabDomainCache.delete(tabDomainCache.keys().next().value);
    return domain;
  }

  async function onRequestCompleted(details) {
    try {
      if (!details || details.tabId == null || details.tabId < 0) return;
      if (!shouldObserveRequest(details)) return;
      const domain = await domainForTab(details.tabId);
      if (!domain) return;
      await ensureLoaded();
      if (!observedDomains.has(domain)) return;
      recordApi(domain, details, Date.now());
    } catch (_) { /* never break request handling */ }
  }

  // ---------------------------------------------------------------------------
  // Interaction observer
  // ---------------------------------------------------------------------------

  function extractSelectors(action, params) {
    if (!params || typeof params !== 'object') return null;
    if (SELECTOR_ACTIONS.has(action)) {
      const s = cleanSelector(params.selector);
      return s ? { kind: SELECTOR_ACTIONS.get(action), selectors: [s] } : null;
    }
    if (FIELDS_ACTIONS.has(action)) {
      const f = params.fields;
      let keys = [];
      if (Array.isArray(f)) keys = f.map(x => x && x.selector);
      else if (f && typeof f === 'object') keys = Object.keys(f);
      const sels = keys.map(cleanSelector).filter(Boolean);
      return sels.length ? { kind: FIELDS_ACTIONS.get(action), selectors: sels } : null;
    }
    return null;
  }

  function didFail(result) {
    return !!(result && typeof result === 'object' && result.error);
  }

  /**
   * Record the outcome of a completed command. result is the handler's return value,
   * or { error: message } if it threw.
   */
  async function observeCommand(action, params, result, tabUrl) {
    try {
      const ex = extractSelectors(action, params);
      if (!ex) return;
      const domain = domainOfUrl(tabUrl);
      if (!domain) return;
      await ensureLoaded();
      if (!observedDomains.has(domain)) return;
      const failed = didFail(result);
      const now = Date.now();
      const sels = bucket(domain).selectors;
      for (const selector of ex.selectors) {
        let e = sels[selector];
        if (!e) e = sels[selector] = { selector, actions: [], successes: 0, failures: 0, firstSeen: now, lastSeen: now };
        if (!e.actions.includes(ex.kind)) e.actions.push(ex.kind);
        if (failed) e.failures++; else e.successes++;
        e.lastSeen = now;
      }
      evictOldest(sels, CONFIG.maxSelectorsPerDomain);
      schedulePersist();
    } catch (_) { /* observer must never affect a command */ }
  }

  // ---------------------------------------------------------------------------
  // Queries
  // ---------------------------------------------------------------------------

  function rankApi(apiMap) {
    return Object.values(apiMap || {})
      .filter(e => e.hits >= CONFIG.minApiHits)
      .sort((a, b) => b.hits - a.hits || b.lastSeen - a.lastSeen)
      .slice(0, CONFIG.maxApiReturned);
  }

  function rankSelectors(selMap) {
    return Object.values(selMap || {})
      .filter(e => e.failures <= e.successes && e.successes > 0)
      .sort((a, b) => b.successes - a.successes || b.lastSeen - a.lastSeen)
      .slice(0, CONFIG.maxSelectorsReturned);
  }

  async function getObservations(domain) {
    const d = normalizeDomain(domain);
    if (!d) return { domain: null, api: [], selectors: [] };
    await ensureLoaded();
    const b = observations[d];
    return {
      domain: d,
      observed: observedDomains.has(d),
      api: b ? rankApi(b.api) : [],
      selectors: b ? rankSelectors(b.selectors) : [],
    };
  }

  async function clearObservations(domain) {
    const d = normalizeDomain(domain);
    if (!d) return { cleared: false };
    await ensureLoaded();
    delete observations[d];
    observedDomains.delete(d);
    await persistNow();
    return { cleared: true, domain: d };
  }

  // ---------------------------------------------------------------------------
  // Extension action handlers
  // ---------------------------------------------------------------------------

  async function handleGetSiteObservations(params) {
    let domain = normalizeDomain(params && params.domain);
    if (!domain && params && params.tabId != null) {
      const tab = await chrome.tabs.get(Number(params.tabId));
      domain = domainOfUrl(tab && tab.url);
    }
    if (!domain) throw new Error('Provide tabId (on an http/https page) or domain.');
    return getObservations(domain);
  }

  async function handleClearSiteObservations(params) {
    const domain = normalizeDomain(params && params.domain);
    if (!domain) throw new Error('domain is required.');
    return clearObservations(domain);
  }

  // ---------------------------------------------------------------------------
  // Init
  // ---------------------------------------------------------------------------

  try {
    chrome.webRequest.onCompleted.addListener(
      onRequestCompleted,
      { urls: ['<all_urls>'], types: ['xmlhttprequest'] }
    );
  } catch (e) {
    console.warn('[Tethernet observer] webRequest listener not registered:', e);
  }

  self.TethernetObserver = {
    noteCommandDomain,
    observeCommand,
    getObservations,
    clearObservations,
    handleGetSiteObservations,
    handleClearSiteObservations,
    _internals: {
      CONFIG, shouldObserveRequest, normalizeSegment, normalizePath, isTrackingHost,
      cleanSelector, extractSelectors, rankApi, rankSelectors, recordApi, evictOldest,
      onRequestCompleted, ensureLoaded,
      _state: () => ({ observations, observedDomains }),
    },
  };
})();
