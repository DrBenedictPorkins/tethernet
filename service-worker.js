/**
 * Tethernet Service Worker
 * Thin router: delegates WebSocket to the offscreen document,
 * handles all extension commands directly.
 */

importScripts('observer.js', 'watcher.js', 'activity.js', 'autoscript.js', 'pairing-lib.js');

let SERVER_URL = null;
let connectionState = 'disconnected';
let connectedAt = null;
let sessionInfo = null;
// Pairing (docs/plans/pairing.qmd). pairing is the stored { serverKey, projectName, token };
// pendingPair is a Pair click in flight, { port, serverKey, code, projectName }.
let pairing = null;
let pendingPair = null;
let lastProjectName = null;     // project of the last session, named when the connection is lost
let lastConnectError = null;    // { code, reason } from the last refused or stopped connection
let consentGranted = false;

// MV3 terminates this worker after ~30s idle and revives it on the next message.
// The consent flag is restored from storage asynchronously, so a command that wakes
// the worker can reach the gate before that read resolves and be refused with
// "not enabled" even though consent was granted. The gate awaits this promise
// instead of reading the `false` the flag was initialised with. It resolves to the
// stored value and never defaults to granted.
const consentReady = chrome.storage.local.get('tethernetConsent')
  .then(({ tethernetConsent }) => { consentGranted = !!tethernetConsent; })
  .catch(() => { consentGranted = false; });

const contentScriptTabs = new Set();

// --- Offscreen document management ---

async function hasOffscreenDocument() {
  const clients = await self.clients.matchAll();
  return clients.some(c => c.url.includes('offscreen/offscreen.html'));
}

async function ensureOffscreenDocument() {
  const offscreenUrl = chrome.runtime.getURL('offscreen/offscreen.html');

  // Check via runtime.getContexts (available Chrome 116+)
  try {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [offscreenUrl],
    });
    if (contexts.length > 0) return;
  } catch (e) {
    // getContexts not available — fall through to createDocument
  }

  try {
    await chrome.offscreen.createDocument({
      url: offscreenUrl,
      reasons: [chrome.offscreen.Reason.BLOBS],
      justification: 'Maintain persistent WebSocket connection to MCP server',
    });
  } catch (e) {
    if (!e.message?.includes('Only a single offscreen')) throw e;
  }
}

// --- Connection management ---

let instanceIdPromise = null;

// This Chrome's id in pairing hellos: 8 hex, created once and kept.
function getInstanceId() {
  if (!instanceIdPromise) {
    instanceIdPromise = chrome.storage.local.get('tethernetInstanceId').then(async ({ tethernetInstanceId }) => {
      if (tethernetInstanceId) return tethernetInstanceId;
      const id = self.TethernetPairing.newInstanceId();
      await chrome.storage.local.set({ tethernetInstanceId: id });
      return id;
    });
  }
  return instanceIdPromise;
}

// A connection the server ended for good (4001, 4003, 4004) or a failed Pair click stays
// stopped until the person acts. Kept in session storage because MV3 restarts this worker
// after ~30s idle, and the startup restore would otherwise reconnect and take the session
// back from the Chrome that took it over.
function setStopped(stopped) {
  if (stopped) chrome.storage.session.set({ tethernetStopped: true, tethernetLastConnectError: lastConnectError }).catch(() => {});
  else chrome.storage.session.remove(['tethernetStopped', 'tethernetLastConnectError']).catch(() => {});
}

async function connect() {
  let target;
  if (pendingPair) {
    const { port, serverKey, code } = pendingPair;
    target = { mode: 'pair', port, serverKey, code, instanceId: await getInstanceId() };
  } else if (pairing) {
    target = { mode: 'paired', serverKey: pairing.serverKey, token: pairing.token, instanceId: await getInstanceId() };
  } else if (SERVER_URL) {
    target = { url: SERVER_URL };
  } else {
    return;
  }

  connectionState = 'connecting';
  updateIcon();

  // createDocument resolves after the document is loaded and scripts have run,
  // so the ws_connect message will always find a ready listener.
  await ensureOffscreenDocument();
  // Offscreen documents cannot call chrome.userScripts, so the state rides along
  // for the hello handshake.
  const userScripts = await userScriptsState();
  chrome.runtime.sendMessage({ type: 'ws_connect', target, userScripts }).catch(() => {});
}

// What the popup and side panel see. The token never leaves the worker.
function connectionSnapshot() {
  return {
    connectionState,
    connectedAt,
    sessionInfo,
    lostName: (pairing && pairing.projectName) || lastProjectName,
    lastConnectError,
    pairing: pairing ? { serverKey: pairing.serverKey, projectName: pairing.projectName } : null,
    pairingWith: pendingPair ? { serverKey: pendingPair.serverKey, projectName: pendingPair.projectName || null } : null,
  };
}

async function forgetPairing() {
  pairing = null;
  await chrome.storage.local.remove('tethernetPairing');
}

function stopConnection() {
  chrome.runtime.sendMessage({ type: 'ws_disconnect' }).catch(() => {});
  connectionState = 'disconnected';
  connectedAt = null;
  sessionInfo = null;
  failPanelRequests();
}

function sendToServer(data) {
  chrome.runtime.sendMessage({ type: 'ws_send', data }).catch(() => {});
}

// --- Side panel requests ---
// The side panel asks the server for a site's specs and scripts and runs scripts through
// it. Requests go out as panel_request events; the server answers each with a
// panel_response command carrying the same id.
const PANEL_TIMEOUT_MS = 180000;
const panelPending = new Map();   // id -> { respond, timer }
let panelSeq = 0;

function startPanelRequest(op, params, respond) {
  if (connectionState !== 'connected') { respond({ error: 'not_connected' }); return; }
  const id = `p${Date.now().toString(36)}${(panelSeq++).toString(36)}`;
  const timer = setTimeout(() => {
    panelPending.delete(id);
    respond({ error: 'No answer from the Tethernet server.' });
  }, PANEL_TIMEOUT_MS);
  panelPending.set(id, { respond, timer });
  sendToServer({ type: 'panel_request', id, op, params });
}

function settlePanelRequest(params) {
  const entry = panelPending.get(params && params.id);
  if (!entry) return { ok: false };
  panelPending.delete(params.id);
  clearTimeout(entry.timer);
  entry.respond(params.error ? { error: params.error } : { result: params.result });
  return { ok: true };
}

// The connection dropped: nothing in flight will be answered.
function failPanelRequests() {
  for (const [id, entry] of panelPending) {
    clearTimeout(entry.timer);
    entry.respond({ error: 'not_connected' });
    panelPending.delete(id);
  }
}

// --- Icon management (uses OffscreenCanvas — works in service workers) ---

const ICON_SIZES = [16, 32, 48, 96];
let recordingIconCache = null;

function arrayBufferToBase64(buffer) {
  let binary = '';
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

async function generateRecordingIconImageData(size) {
  const iconUrl = chrome.runtime.getURL(`icons/icon-connected-${size}.png`);
  const response = await fetch(iconUrl);
  const blob = await response.blob();
  const bitmap = await createImageBitmap(blob);

  const canvas = new OffscreenCanvas(size, size);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0, size, size);

  const dotRadius = Math.max(3, size * 0.28);
  const dotX = size - dotRadius - Math.max(1, size * 0.05);
  const dotY = dotRadius + Math.max(1, size * 0.05);

  ctx.beginPath();
  ctx.arc(dotX, dotY, dotRadius + Math.max(1, size * 0.05), 0, Math.PI * 2);
  ctx.fillStyle = '#ffffff';
  ctx.fill();

  ctx.beginPath();
  ctx.arc(dotX, dotY, dotRadius, 0, Math.PI * 2);
  ctx.fillStyle = '#dc3545';
  ctx.fill();

  return ctx.getImageData(0, 0, size, size);
}

async function buildRecordingIconCache() {
  try {
    const entries = await Promise.all(
      ICON_SIZES.map(async (size) => [size, await generateRecordingIconImageData(size)])
    );
    recordingIconCache = Object.fromEntries(entries);
  } catch (e) {
    console.error('[Tethernet] Failed to generate recording icons:', e);
    recordingIconCache = null;
  }
}

function setBaseIcon() {
  const iconPath = connectionState === 'connected'
    ? 'icons/icon-connected-'
    : 'icons/icon-';

  chrome.action.setIcon({
    path: {
      16: iconPath + '16.png',
      32: iconPath + '32.png',
      48: iconPath + '48.png',
      96: iconPath + '96.png'
    }
  }).catch(() => {});
}

function updateIcon() {
  if (networkCapture.active && recordingIconCache) {
    chrome.action.setIcon({ imageData: recordingIconCache }).catch(() => {});
  } else {
    setBaseIcon();
  }

  chrome.runtime.sendMessage({ type: 'state_changed', ...connectionSnapshot() }).catch(() => {});
}

function updateRecordingIndicator() {
  // The badge is shared with the activity display, which decides what it shows.
  self.TethernetActivity.refreshBadge();
  if (networkCapture.active) {
    if (recordingIconCache) {
      chrome.action.setIcon({ imageData: recordingIconCache }).catch(() => {});
    }
  } else {
    setBaseIcon();
  }
}

function updateTabBadge(tabId) {
  if (contentScriptTabs.has(tabId)) {
    chrome.action.setBadgeText({ text: '', tabId }).catch(() => {});
  } else {
    chrome.action.setBadgeText({ text: '!', tabId }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: '#ffc107', tabId }).catch(() => {});
  }
}

async function checkContentScript(tabId) {
  try {
    const response = await chrome.tabs.sendMessage(tabId, { action: 'ping' }, { frameId: 0 });
    if (response && response.pong) {
      contentScriptTabs.add(tabId);
      updateTabBadge(tabId);
      return true;
    }
  } catch (e) {
    contentScriptTabs.delete(tabId);
    updateTabBadge(tabId);
  }
  return false;
}

async function sendTabList() {
  try {
    const tabs = await chrome.tabs.query({});
    const tabList = tabs.map(tab => ({
      id: tab.id,
      url: tab.url,
      title: tab.title,
      active: tab.active,
      windowId: tab.windowId
    }));
    sendToServer({ type: 'tab_list', data: { tabs: tabList } });
  } catch (error) {
    console.error('[Tethernet] Failed to get tab list:', error);
  }
}

// --- Note hints ---
// Site specs are only written when someone remembers to write them, and an
// instruction to remember is not a mechanism. These detectors fire on facts the
// extension can observe directly, queue a hint, and ride it out on the next
// response that the MCP layer passes through untouched.
//
// Hints are earned, never periodic: each one names what happened and what is
// unrecorded. A hint that fires when nothing happened teaches the reader to skip
// hints, which costs more than it saves.

const HINT_MAX = 5;
const INTERACTION_FAIL_TTL_MS = 120000;
let pendingHints = [];

// One switch, decided at install. Site spec reminders mean the extension is feeding
// observations to an AI session, and that is a yes/no the user makes once —
// not a prompt that interrupts them later.
// Default on: the onboarding checkbox is checked by default, so an absent key has to
// read the same way or the UI is claiming something the worker does not do. Only an
// explicit 'off' disables it.
let hintsEnabled = true;

chrome.storage.local.get('tethernetHintsMode')
  .then(({ tethernetHintsMode }) => { hintsEnabled = tethernetHintsMode !== 'off'; })
  .catch(() => { hintsEnabled = true; });

function setHintsEnabled(on) {
  hintsEnabled = !!on;
  chrome.storage.local.set({ tethernetHintsMode: hintsEnabled ? 'on' : 'off' });
  if (!hintsEnabled) pendingHints = [];
  chrome.runtime.sendMessage({
    type: 'hints_state_changed',
    enabled: hintsEnabled,
  }).catch(() => {});
}

const INTERACTION_ACTIONS = new Set([
  'click_element', 'type_text', 'press_key', 'hover_element', 'focus_element',
  'select_option', 'set_checkbox', 'scroll_to_element', 'get_ref',
]);

const recentFailures = new Map();   // `${tabId}|${selector}` -> { action, t }

function queueHint(text) {
  if (!hintsEnabled) return;
  if (pendingHints.includes(text)) return;
  pendingHints.push(text);
  if (pendingHints.length > HINT_MAX) pendingHints.shift();
}

function domainOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch (_) { return null; }
}

// Detector 1 — an interaction failed on a selector and a later one succeeded on the
// same selector. That difference is the workaround, and it is the thing worth writing
// down: it can only be learned by failing first.
function noteInteractionOutcome(action, params, result) {
  if (!INTERACTION_ACTIONS.has(action)) return;
  const selector = params && params.selector;
  if (!selector) return;
  const key = `${params.tabId}|${selector}`;
  const failed = result && typeof result === 'object' && typeof result.error === 'string';

  if (failed) {
    recentFailures.set(key, { action, t: Date.now() });
    return;
  }

  const prior = recentFailures.get(key);
  if (!prior) return;
  recentFailures.delete(key);
  if (Date.now() - prior.t > INTERACTION_FAIL_TTL_MS) return;

  const how = prior.action === action
    ? `${action} failed on ${selector}, then succeeded on retry`
    : `${prior.action} failed on ${selector}, ${action} succeeded`;
  queueHint(`${how} — that is a site workaround. Save it with save_site_spec (type dom) if it holds.`);
}

// Detector 3 — a capture produced distinct endpoints and none of it was written down.
async function noteCaptureYield() {
  const entries = networkCapture.entries || [];
  if (entries.length === 0) return;
  const hosts = new Set();
  const endpoints = new Set();
  for (const e of entries) {
    try {
      const u = new URL(e.url);
      if (/\.(js|css|png|jpe?g|webp|svg|woff2?|ico|gif|mp4)$/.test(u.pathname)) continue;
      hosts.add(u.hostname);
      endpoints.add(u.origin + u.pathname);
    } catch (_) { /* skip */ }
  }
  if (endpoints.size < 5) return;
  // The site is the captured tab's, not whichever request happened to come first: that
  // is often a third-party script or a partner host.
  let domain = null;
  try { domain = domainOf((await chrome.tabs.get(networkCapture.tabId)).url); } catch (_) { /* tab closed */ }
  if (!domain) {
    const doc = entries.find(e => e.type === 'Document' || e.type === 'main_frame');
    domain = (doc && domainOf(doc.url)) || 'this site';
  }
  queueHint(
    `Capture yielded ${endpoints.size} distinct endpoints across ${hosts.size} host(s). ` +
    `Save the first-party ones you verified with save_site_spec (type api) for ${domain}.`
  );
}

// The MCP layer strips these off whatever the extension returns and appends them to
// the outgoing tool result, so any action can carry them — it no longer matters that
// most tools reshape their payload and would otherwise discard the wrapper.
function attachHints(action, result) {
  if (!hintsEnabled) return result;
  if (result === null || typeof result !== 'object' || Array.isArray(result)) return result;
  if (!pendingHints.length) return result;
  return { ...result, _tethernetHints: pendingHints.splice(0) };
}

// --- Command handlers ---

async function handleServerCommand(action, params) {
  // The URL is read before the command runs, so a navigate is credited to the site it
  // left rather than the one it lands on.
  let tabUrl = null;
  if (params && params.tabId != null) {
    try { tabUrl = (await chrome.tabs.get(Number(params.tabId))).url; } catch (_) {}
    if (tabUrl) await self.TethernetObserver.noteCommandDomain(tabUrl);
  }
  // For the activity display, a navigate is shown on the site it is going to.
  const shownUrl = (action === 'navigate' || action === 'create_tab') && params && params.url ? params.url : tabUrl;
  // The server tags its own bookkeeping calls (_internal) and calls made on behalf of
  // another tool (_activityAs). Strip both so no handler ever sees them.
  let internal = false, shownAs = null;
  if (params && typeof params === 'object') {
    internal = params._internal === true;
    shownAs = typeof params._activityAs === 'string' ? params._activityAs : null;
    delete params._internal;
    delete params._activityAs;
  }
  const activityId = internal ? null : await self.TethernetActivity.begin(shownAs || action, shownUrl, params && params.tabId, params);
  let result;
  try {
    result = await routeServerCommand(action, params);
  } catch (err) {
    self.TethernetActivity.end(activityId, err.message || String(err));
    if (tabUrl) self.TethernetObserver.observeCommand(action, params, { error: err.message }, tabUrl);
    throw err;
  }
  // Content-script handlers report failure as { error } rather than throwing.
  const softError = result && typeof result === 'object' && !Array.isArray(result) && typeof result.error === 'string'
    ? result.error : null;
  const createdTab = action === 'create_tab' && result && typeof result === 'object' ? result.tabId : null;
  self.TethernetActivity.end(activityId, softError, { tabId: createdTab, result });
  if (tabUrl) self.TethernetObserver.observeCommand(action, params, result, tabUrl);
  return attachHints(action, result);
}

async function routeServerCommand(action, params) {
  switch (action) {
    case 'note_site_info':
      return self.TethernetActivity.noteSiteInfo(params);

    case 'sync_auto_scripts':
      return self.TethernetAutoScript.sync(params);

    case 'panel_response':
      return settlePanelRequest(params);

    case 'watch_element':
      return self.TethernetWatcher.watchElement(params);

    case 'get_watch_status':
      return self.TethernetWatcher.getWatchStatus(params);

    case 'cancel_watch':
      return self.TethernetWatcher.cancelWatch(params);

    case 'notify':
      return self.TethernetWatcher.notify(params);

    case 'get_site_observations':
      return self.TethernetObserver.handleGetSiteObservations(params);

    case 'clear_site_observations':
      return self.TethernetObserver.handleClearSiteObservations(params);

    case 'list_tabs':
      return handleListTabs();

    case 'create_tab':
      return handleCreateTab(params);

    case 'close_tab':
      return handleCloseTab(params);

    case 'focus_tab':
      return handleFocusTab(params);

    case 'navigate':
      return handleNavigate(params);

    case 'reload_tab':
      return handleReloadTab(params);

    case 'go_back':
      return handleGoBack(params);

    case 'go_forward':
      return handleGoForward(params);

    case 'list_frames':
      return handleListFrames(params);

    case 'take_screenshot':
      return handleTakeScreenshot(params);

    case 'get_cookies':
      return handleGetCookies(params);

    case 'set_cookie':
      return handleSetCookie(params);

    case 'execute_script':
      return handleExecuteScriptViaAPI(params);

    case 'get_outer_html': {
      const target = { tabId: params.tabId };
      if (params.frameId) target.frameIds = [params.frameId];
      const results = await chrome.scripting.executeScript({
        target,
        func: () => document.documentElement.outerHTML,
        world: 'ISOLATED',
      });
      return { result: results?.[0]?.result ?? null };
    }

    case 'capture_network':
      return handleCaptureNetwork(params);

    case 'start_network_capture':
      return startCapture(params);

    case 'stop_network_capture': {
      // The full capture can run to megabytes. Return the summary; get_capture,
      // find_in_capture and get_capture({ entries }) fetch the detail.
      const r = await stopCapture('manual');
      return { stopped: r.stopped, summary: networkCapture.startedAt == null ? null : summarizeCapture() };
    }

    case 'get_capture':
      return { capture: getCurrentCapture(params || {}) };

    case 'find_in_capture':
      return findInCapture(params || {});

    case 'clear_capture':
      return clearCapture();

    case 'get_passive_log': {
      const { limit, type: typeFilter } = params || {};
      let entries = passiveLog;
      if (typeFilter === 'net') entries = entries.filter(e => !e.kind);
      else if (typeFilter === 'interaction') entries = entries.filter(e => e.kind === 'interaction');
      if (limit) entries = entries.slice(-limit);
      return { enabled: passiveMode, count: passiveLog.length, entries };
    }

    case 'clear_passive_log':
      passiveLog = [];
      passivePending.clear();
      chrome.runtime.sendMessage({ type: 'passive_count_changed', count: 0 }).catch(() => {});
      return { cleared: true };

    case 'summarize_passive_log':
      return buildPassiveSummary();

    case 'find_beacons': {
      const BEACON_VENDORS = [
        { vendor: 'Video Analytics', pattern: '/va/api/' },
        { vendor: 'Streaming Beacon', pattern: '/streamer/' },
        { vendor: 'Conviva', pattern: 'cws.conviva.com' },
        { vendor: 'Nielsen DCR', pattern: 'imrworldwide.com' },
        { vendor: 'Comscore', pattern: 'scorecardresearch.com' },
        { vendor: 'New Relic', pattern: 'nr-data.net' },
        { vendor: 'Google Analytics', pattern: 'google-analytics.com' },
        { vendor: 'Google Analytics 4', pattern: 'analytics.google.com' },
        { vendor: 'Segment', pattern: 'segment.io' },
        { vendor: 'Segment', pattern: 'segment.com' },
        { vendor: 'Amplitude', pattern: 'amplitude.com' },
        { vendor: 'Mixpanel', pattern: 'mixpanel.com' },
        { vendor: 'Heap', pattern: 'heapanalytics.com' },
        { vendor: 'FullStory', pattern: 'fullstory.com' },
        { vendor: 'Hotjar', pattern: 'hotjar.com' },
        { vendor: 'Google Ads', pattern: 'doubleclick.net' },
        { vendor: 'Google Ads', pattern: 'googlesyndication.com' },
        { vendor: 'Facebook Pixel', pattern: 'facebook.com/tr' },
        { vendor: 'Microsoft UET', pattern: 'bat.bing.com' },
        { vendor: 'LinkedIn', pattern: 'snap.licdn.com' },
        { vendor: 'LinkedIn', pattern: 'linkedin.com/px' },
        { vendor: 'Twitter/X Ads', pattern: 'ads-twitter.com' },
        { vendor: 'Twitter/X Ads', pattern: 'twitter.com/i/adsct' },
        { vendor: 'TikTok Pixel', pattern: 'tiktok.com' },
        { vendor: 'Adobe Analytics', pattern: 'omtrdc.net' },
        { vendor: 'Adobe Analytics', pattern: '2o7.net' },
        { vendor: 'Adobe Launch', pattern: 'adobedtm.com' },
        { vendor: 'Chartbeat', pattern: 'chartbeat.com' },
        { vendor: 'Quantcast', pattern: 'quantserve.com' },
        { vendor: 'Taboola', pattern: 'taboola.com' },
        { vendor: 'Outbrain', pattern: 'outbrain.com' },
        { vendor: 'Criteo', pattern: 'criteo.com' },
        { vendor: 'Sentry', pattern: 'sentry.io' },
        { vendor: 'Datadog', pattern: 'datadoghq.com' },
        { vendor: 'FreeWheel', pattern: 'fwmrm.net' },
        { vendor: 'FreeWheel', pattern: 'freewheel.tv' },
        { vendor: 'SpotX', pattern: 'spotx.tv' },
      ];
      const BEACON_SAMPLE_URLS = 3;
      const BEACON_URL_MAX = 200;
      const netEvents = passiveLog.filter(e => !e.kind);
      const vendorMap = {};
      for (const e of netEvents) {
        for (const { vendor, pattern } of BEACON_VENDORS) {
          if (e.url && e.url.includes(pattern)) {
            const key = vendor;
            if (!vendorMap[key]) vendorMap[key] = { vendor, count: 0, hosts: [], uniqueUrls: 0, sampleUrls: [], lastTs: 0, _seen: new Set() };
            const v = vendorMap[key];
            v.count++;
            v.lastTs = Math.max(v.lastTs, e.t || 0);
            if (!v._seen.has(e.url)) {
              v._seen.add(e.url);
              v.uniqueUrls++;
              // Tracker URLs run to tens of KB each; a short sample is enough to identify them.
              if (v.sampleUrls.length < BEACON_SAMPLE_URLS) {
                v.sampleUrls.push(e.url.length > BEACON_URL_MAX ? e.url.slice(0, BEACON_URL_MAX) + '...[truncated]' : e.url);
              }
            }
            try { const h = new URL(e.url).host; if (!v.hosts.includes(h)) v.hosts.push(h); } catch (_) {}
            break;
          }
        }
      }
      const beacons = Object.values(vendorMap)
        .map(({ _seen, ...v }) => v)
        .sort((a, b) => b.count - a.count);
      return { total: netEvents.length, beaconsFound: beacons.length, beacons };
    }

    case 'click_element':
    case 'type_text':
    case 'press_key':
    case 'scroll':
    case 'scroll_to_element':
    case 'hover_element':
    case 'focus_element':
    case 'select_option':
    case 'set_checkbox':
    case 'get_element_bounds':
    case 'get_ref':
    case 'get_accessibility_tree':
    case 'find_elements':
      return forwardToContentScript(params.tabId, action, params);

    case 'storage_get': {
      const result = await chrome.storage.local.get(params.key);
      return { key: params.key, value: result[params.key] ?? null };
    }

    case 'storage_set':
      await chrome.storage.local.set({ [params.key]: params.value });
      return { key: params.key, saved: true };

    case 'storage_list': {
      const all = await chrome.storage.local.get(null);
      const prefix = params.prefix || '';
      const keys = Object.keys(all).filter(k => k.startsWith(prefix));
      if (params.valuesIncluded) return { items: Object.fromEntries(keys.map(k => [k, all[k]])) };
      return { keys };
    }

    case 'storage_delete':
      await chrome.storage.local.remove(params.key);
      return { key: params.key, deleted: true };

    case 'get_window_bounds':
      return handleGetWindowBounds(params);

    case 'wait_for_download':
      return handleWaitForDownload(params);

    case 'fetch_with_session':
      return handleFetchWithSession(params);

    case 'handle_dialog':
      return handleDialog(params);

    case 'upload_file':
      return handleUploadFile(params);

    case 'run_lighthouse':
      return handleRunLighthouse(params);

    default:
      throw new Error(`Unknown action: ${action}`);
  }
}

async function handleListTabs() {
  const tabs = await chrome.tabs.query({});
  await Promise.all(tabs.map(tab => checkContentScript(tab.id)));
  // Every window has an active tab, so "active" alone does not say which one the user is
  // looking at. The last-focused normal window does, even while focus is in another app.
  let focusedWindowId = null;
  try { focusedWindowId = (await chrome.windows.getLastFocused({ windowTypes: ['normal'] })).id; } catch (_) {}
  return tabs.map(tab => ({
    id: tab.id,
    url: tab.url,
    title: tab.title,
    active: tab.active,
    windowId: tab.windowId,
    focusedWindow: tab.windowId === focusedWindowId,
    status: tab.status,
    contentScriptReady: contentScriptTabs.has(tab.id)
  }));
}

async function handleCreateTab(params) {
  const { url, active } = params;
  const tab = await chrome.tabs.create({ url, active });
  return { tabId: tab.id };
}

async function handleCloseTab(params) {
  const { tabId } = params;
  await chrome.tabs.remove(tabId);
  return { success: true };
}

async function handleFocusTab(params) {
  const { tabId } = params;
  await chrome.tabs.update(tabId, { active: true });
  const tab = await chrome.tabs.get(tabId);
  await chrome.windows.update(tab.windowId, { focused: true });
  return { success: true };
}

const NAVIGATE_DEFAULT_TIMEOUT_MS = 30000;
const NAVIGATE_MAX_TIMEOUT_MS = 50000; // stays under the server's 60s request timeout

// Resolves once the tab's top frame has finished loading the new document (after any
// redirects), so the next command reads the new page rather than the old one or a frame
// that is about to be replaced. A same-document change (hash or history API) counts as
// done. On timeout it still resolves, with loaded: false.
function waitForTopFrameLoad(tabId, timeoutMs) {
  return new Promise((resolve) => {
    let timer = null;
    const finish = (loaded, how) => {
      clearTimeout(timer);
      chrome.webNavigation.onCompleted.removeListener(onCompleted);
      chrome.webNavigation.onErrorOccurred.removeListener(onError);
      chrome.webNavigation.onReferenceFragmentUpdated.removeListener(onSameDoc);
      chrome.webNavigation.onHistoryStateUpdated.removeListener(onSameDoc);
      resolve({ loaded, how });
    };
    const mine = (d) => d.tabId === tabId && d.frameId === 0;
    const onCompleted = (d) => { if (mine(d)) finish(true, 'load'); };
    const onSameDoc = (d) => { if (mine(d)) finish(true, 'same_document'); };
    const onError = (d) => {
      // An aborted navigation is usually a redirect or a new navigation taking over;
      // keep waiting for the one that completes.
      if (mine(d) && d.error !== 'net::ERR_ABORTED') finish(false, d.error);
    };
    chrome.webNavigation.onCompleted.addListener(onCompleted);
    chrome.webNavigation.onErrorOccurred.addListener(onError);
    chrome.webNavigation.onReferenceFragmentUpdated.addListener(onSameDoc);
    chrome.webNavigation.onHistoryStateUpdated.addListener(onSameDoc);
    timer = setTimeout(() => finish(false, 'timeout'), timeoutMs);
  });
}

async function handleNavigate(params) {
  const { tabId, url } = params;
  const timeoutMs = Math.min(Math.max(Number(params.timeout) || NAVIGATE_DEFAULT_TIMEOUT_MS, 1000), NAVIGATE_MAX_TIMEOUT_MS);
  // Listen before starting, so a fast load cannot complete unseen.
  const waiting = waitForTopFrameLoad(tabId, timeoutMs);
  await chrome.tabs.update(tabId, { url });
  const { loaded, how } = await waiting;
  let finalUrl = url, title = '';
  try { const t = await chrome.tabs.get(tabId); finalUrl = t.url || t.pendingUrl || url; title = t.title || ''; } catch (_) {}
  const out = { success: true, loaded, url: finalUrl, title };
  if (!loaded) out.note = how === 'timeout'
    ? `Page still loading after ${timeoutMs}ms. Wait with wait_for_element or wait_for_text before reading it.`
    : `Navigation failed: ${how}`;
  return out;
}

async function handleReloadTab(params) {
  const { tabId, bypassCache } = params;
  await chrome.tabs.reload(tabId, { bypassCache: bypassCache || false });
  return { success: true };
}

async function handleGoBack(params) {
  const { tabId } = params;
  await chrome.tabs.goBack(tabId);
  return { success: true };
}

async function handleGoForward(params) {
  const { tabId } = params;
  await chrome.tabs.goForward(tabId);
  return { success: true };
}

async function handleGetWindowBounds(params) {
  const { tabId } = params;
  const tab = await chrome.tabs.get(tabId);
  const win = await chrome.windows.get(tab.windowId);
  // win.left/top/width/height = outer window in logical CSS px (screen coords)
  // tab.width/height = content area (innerWidth/innerHeight equivalent)
  // chromeHeight = tab bar + address bar only — exact, no estimation needed
  const chromeHeight = win.height - (tab.height || 0);
  const chromeWidth  = win.width  - (tab.width  || 0);
  return {
    windowLeft:   win.left,
    windowTop:    win.top,
    windowWidth:  win.width,
    windowHeight: win.height,
    tabWidth:     tab.width,
    tabHeight:    tab.height,
    chromeHeight,
    chromeWidth,
  };
}

async function handleListFrames(params) {
  const { tabId } = params;
  try {
    const frames = await chrome.webNavigation.getAllFrames({ tabId });
    return {
      frames: frames.map(frame => ({
        frameId: frame.frameId,
        parentFrameId: frame.parentFrameId,
        url: frame.url,
        isTopFrame: frame.frameId === 0,
        errorOccurred: frame.errorOccurred || false
      }))
    };
  } catch (error) {
    // Throw rather than return {error} — a returned error field travels in the
    // envelope's `result` slot, so the MCP layer reports the call as a success.
    throw new Error(`Failed to list frames: ${error.message}`);
  }
}

async function cropDataUrl(dataUrl, cssRect, dpr, format, quality, scale) {
  const blob = await fetch(dataUrl).then(r => r.blob());
  const img = await createImageBitmap(blob);

  const x = Math.max(0, Math.round(cssRect.x * dpr));
  const y = Math.max(0, Math.round(cssRect.y * dpr));
  const w = Math.min(Math.round(cssRect.width * dpr), img.width - x);
  const h = Math.min(Math.round(cssRect.height * dpr), img.height - y);
  const outW = scale ? Math.round(w * scale) : w;
  const outH = scale ? Math.round(h * scale) : h;

  const canvas = new OffscreenCanvas(outW, outH);
  canvas.getContext('2d').drawImage(img, x, y, w, h, 0, 0, outW, outH);

  const mimeType = format === 'jpeg' ? 'image/jpeg' : 'image/png';
  const qualityArg = format === 'jpeg' ? quality / 100 : undefined;
  const outputBlob = await canvas.convertToBlob({ type: mimeType, quality: qualityArg });
  const buffer = await outputBlob.arrayBuffer();
  return `data:${mimeType};base64,${arrayBufferToBase64(buffer)}`;
}

async function scaleDataUrl(dataUrl, scale, format, quality) {
  const blob = await fetch(dataUrl).then(r => r.blob());
  const img = await createImageBitmap(blob);
  const outW = Math.round(img.width * scale);
  const outH = Math.round(img.height * scale);

  const canvas = new OffscreenCanvas(outW, outH);
  canvas.getContext('2d').drawImage(img, 0, 0, outW, outH);

  const mimeType = format === 'jpeg' ? 'image/jpeg' : 'image/png';
  const qualityArg = format === 'jpeg' ? quality / 100 : undefined;
  const outputBlob = await canvas.convertToBlob({ type: mimeType, quality: qualityArg });
  const buffer = await outputBlob.arrayBuffer();
  return `data:${mimeType};base64,${arrayBufferToBase64(buffer)}`;
}

// Full-page capture: captureVisibleTab only ever returns the viewport, so a full-page
// shot means scrolling in viewport-sized steps and stitching the slices together.
//
// Two constraints shape this:
//   - captureVisibleTab is quota-limited (roughly 2 calls/sec); exceeding it throws.
//   - OffscreenCanvas tops out around 16384px per side, so very long pages are
//     truncated rather than silently producing a blank canvas.
//
// Elements with position:fixed/sticky are hidden after the first slice, otherwise a
// sticky header repeats in every slice down the stitched image.
const MAX_FULLPAGE_PX = 16384;
const CAPTURE_INTERVAL_MS = 600;

async function captureFullPage(tabId, windowId, options, format, quality, scale) {
  const runInPage = (func, args = []) =>
    chrome.scripting.executeScript({ target: { tabId }, func, args, world: 'ISOLATED' })
      .then(r => r?.[0]?.result);

  const m = await runInPage(() => ({
    scrollHeight: Math.max(
      document.documentElement.scrollHeight,
      document.body ? document.body.scrollHeight : 0
    ),
    innerHeight: window.innerHeight,
    innerWidth: window.innerWidth,
    dpr: window.devicePixelRatio || 1,
    scrollX: window.scrollX,
    scrollY: window.scrollY,
  }));
  if (!m || !m.innerHeight) throw new Error('fullPage: could not read page metrics');

  const maxCssHeight = Math.floor(MAX_FULLPAGE_PX / m.dpr);
  const totalHeight = Math.min(m.scrollHeight, maxCssHeight);
  const truncated = m.scrollHeight > totalHeight;
  const sliceCount = Math.max(1, Math.ceil(totalHeight / m.innerHeight));

  // Single viewport — nothing to stitch.
  if (sliceCount === 1 && !truncated) {
    const dataUrl = await chrome.tabs.captureVisibleTab(windowId, options);
    return scale && scale < 1 ? scaleDataUrl(dataUrl, scale, format, quality) : dataUrl;
  }

  const canvas = new OffscreenCanvas(
    Math.round(m.innerWidth * m.dpr),
    Math.round(totalHeight * m.dpr)
  );
  const ctx = canvas.getContext('2d');

  try {
    for (let i = 0; i < sliceCount; i++) {
      // Clamp the final slice so it aligns flush with the bottom instead of
      // scrolling past it (which would duplicate a band of the previous slice).
      const targetY = Math.min(i * m.innerHeight, Math.max(0, totalHeight - m.innerHeight));

      // Read back the real scroll position — pages with scroll-snap or overflow
      // containers do not always land where they were told to.
      const actualY = await runInPage((y, hideFixed) => {
        window.scrollTo(0, y);
        if (hideFixed) {
          document.querySelectorAll('*').forEach(el => {
            const pos = getComputedStyle(el).position;
            if (pos === 'fixed' || pos === 'sticky') {
              if (!el.hasAttribute('data-tethernet-fixed')) {
                el.setAttribute('data-tethernet-fixed', el.style.visibility || '');
                el.style.visibility = 'hidden';
              }
            }
          });
        }
        return window.scrollY;
      }, [targetY, i > 0]);

      if (i > 0) await new Promise(r => setTimeout(r, CAPTURE_INTERVAL_MS));
      await new Promise(r => setTimeout(r, 100)); // let the paint settle

      let sliceUrl;
      try {
        sliceUrl = await chrome.tabs.captureVisibleTab(windowId, options);
      } catch (e) {
        if (!/quota/i.test(e.message)) throw e;
        await new Promise(r => setTimeout(r, 1200));
        sliceUrl = await chrome.tabs.captureVisibleTab(windowId, options);
      }
      const bitmap = await createImageBitmap(await fetch(sliceUrl).then(r => r.blob()));
      ctx.drawImage(bitmap, 0, Math.round(actualY * m.dpr));
      bitmap.close();
    }
  } finally {
    // Always restore visibility and scroll, even if a capture threw mid-loop.
    await runInPage((x, y) => {
      document.querySelectorAll('[data-tethernet-fixed]').forEach(el => {
        el.style.visibility = el.getAttribute('data-tethernet-fixed');
        el.removeAttribute('data-tethernet-fixed');
      });
      window.scrollTo(x, y);
    }, [m.scrollX, m.scrollY]).catch(() => {});
  }

  const outW = scale ? Math.round(canvas.width * scale) : canvas.width;
  const outH = scale ? Math.round(canvas.height * scale) : canvas.height;
  let out = canvas;
  if (scale && scale < 1) {
    out = new OffscreenCanvas(outW, outH);
    out.getContext('2d').drawImage(canvas, 0, 0, outW, outH);
  }

  const mimeType = format === 'jpeg' ? 'image/jpeg' : 'image/png';
  const blob = await out.convertToBlob({
    type: mimeType,
    quality: format === 'jpeg' ? quality / 100 : undefined,
  });
  const dataUrl = `data:${mimeType};base64,${arrayBufferToBase64(await blob.arrayBuffer())}`;
  return { dataUrl, truncated, capturedHeight: totalHeight, pageHeight: m.scrollHeight };
}

async function handleTakeScreenshot(params) {
  const { tabId, format, quality, cropTo, selector, scale, fullPage } = params;
  const captureFormat = format || 'jpeg';
  const captureQuality = quality || 80;
  const options = { format: captureFormat };
  if (captureFormat === 'jpeg') options.quality = captureQuality;

  const tab = await chrome.tabs.get(tabId);

  const restricted = /^(chrome|chrome-extension|chrome-untrusted|devtools|about|data):/.test(tab.url)
    || tab.url.startsWith('https://chromewebstore.google.com')
    || tab.url.startsWith('https://chrome.google.com/webstore');
  if (restricted) throw new Error(`Cannot screenshot restricted URL: ${tab.url}`);

  await chrome.tabs.update(tabId, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
  await new Promise(r => setTimeout(r, 150));

  if (fullPage) {
    // cropTo/selector are viewport-relative; they have no meaning against a stitched
    // full-page image. Reject rather than silently ignoring one of them.
    if (cropTo || selector) {
      throw new Error('take_screenshot: fullPage cannot be combined with cropTo or selector — those crop the viewport.');
    }
    const result = await captureFullPage(tabId, tab.windowId, options, captureFormat, captureQuality, scale);
    return typeof result === 'string' ? { dataUrl: result } : result;
  }

  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, options);

  if (cropTo || selector) {
    let rect = cropTo;

    if (selector) {
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: (sel) => {
          const el = document.querySelector(sel);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { x: r.left, y: r.top, width: r.width, height: r.height };
        },
        args: [selector],
        world: 'ISOLATED'
      });
      rect = results?.[0]?.result;
    }

    if (rect && rect.width > 0 && rect.height > 0) {
      const dprResults = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => window.devicePixelRatio || 1,
        world: 'ISOLATED'
      });
      const dpr = dprResults?.[0]?.result || 1;
      return { dataUrl: await cropDataUrl(dataUrl, rect, dpr, captureFormat, captureQuality, scale) };
    }
  }

  if (scale && scale < 1) {
    return { dataUrl: await scaleDataUrl(dataUrl, scale, captureFormat, captureQuality) };
  }

  return { dataUrl };
}

async function handleGetCookies(params) {
  const { url } = params;
  // Note: Chrome does not expose HttpOnly cookies — platform limitation
  const cookies = await chrome.cookies.getAll({ url });
  return { cookies };
}

async function handleSetCookie(params) {
  const { cookie } = params;
  await chrome.cookies.set(cookie);
  return { success: true };
}

// 'on' when chrome.userScripts.execute is usable, 'old' when Chrome predates it (120-134),
// 'off' when the permission or the user's "Allow User Scripts" toggle is not active.
// Checked per call: the user can flip the toggle at any time and no event reports it.
async function userScriptsState() {
  // Before Chrome 138, merely reading chrome.userScripts throws when Developer mode is off.
  try {
    if (typeof chrome.userScripts === 'undefined') return 'off';
    if (typeof chrome.userScripts.execute !== 'function') return 'old';
    await chrome.userScripts.getScripts();
    return 'on';
  } catch { return 'off'; }
}

// Default world for userScripts.execute. MAIN keeps page globals visible to existing scripts.
// Pending live test T3 in docs/plans/userscripts-execute.md (is MAIN exempt from page CSP).
const DEFAULT_USER_SCRIPT_WORLD = 'MAIN';

// Execute developer-provided code strings. Code originates exclusively from the user's own
// local Claude Code session (localhost only). When the user has enabled "Allow User Scripts"
// the code runs through chrome.userScripts.execute, so strict-CSP pages (no 'unsafe-eval')
// work. Otherwise it runs via chrome.scripting.executeScript in MAIN world with eval(), which
// is subject to the page's CSP: strict sites return an error, as in the DevTools console.
async function handleExecuteScriptViaAPI(params) {
  const { tabId, script, frameId, preview, force, world } = params;
  const PAYLOAD_LIMIT = 50000;

  if (world !== undefined && world !== 'USER_SCRIPT' && world !== 'MAIN') {
    throw new Error(`Invalid world "${world}". Allowed values: "USER_SCRIPT", "MAIN".`);
  }

  let state = null;
  try {
    const target = { tabId };
    if (frameId) target.frameIds = [frameId];

    state = await userScriptsState();
    let rawResult;

    if (state === 'on') {
      // The try block keeps let/const/class local, so a second call declaring the same name
      // does not throw "already declared", and its completion value is the result.
      // userScripts.execute reports a thrown error as a null result rather than in
      // InjectionResult.error (live test T7), so the catch turns it into a value the
      // check below can see.
      const results = await chrome.userScripts.execute({
        target,
        js: [{ code: 'try {\n' + script + '\n} catch (e) { ({ __tethernet_error: (e && e.message) || String(e) }) }' }],
        world: world || DEFAULT_USER_SCRIPT_WORLD,
      });
      const r = results?.[0];
      if (r?.error) throw new Error(r.error);
      rawResult = r?.result;
    } else {
      const results = await chrome.scripting.executeScript({
        target,
        func: (code) => {
          try { return eval(code); }
          catch (e) { return { __tethernet_error: e.message }; }
        },
        args: [script],
        world: 'MAIN'
      });

      rawResult = results?.[0]?.result;
    }

    if (rawResult && typeof rawResult === 'object' && '__tethernet_error' in rawResult) {
      // The page's JS threw. Returning it as a value put the message in the envelope's
      // `result` slot, so the MCP layer reported the failed script as a success.
      throw new Error(rawResult.__tethernet_error);
    }

    let serialized;
    try {
      serialized = JSON.stringify(rawResult);
    } catch (e) {
      serialized = String(rawResult);
    }

    const payloadSize = serialized.length;

    if (payloadSize > PAYLOAD_LIMIT && !preview && !force) {
      // Blocked, so it is a failure — but the guidance has to survive, since it is
      // the only thing telling the caller how to retry.
      throw new Error(
        `payload_too_large: result exceeds ${(PAYLOAD_LIMIT / 1024).toFixed(0)}KB ` +
        `(actual: ${(payloadSize / 1024).toFixed(1)}KB). Options: 1) Rewrite JS to filter/limit results, ` +
        `2) Use preview:true for first ${(PAYLOAD_LIMIT / 1024).toFixed(0)}KB sample, ` +
        `3) Use force:true to get full payload.`
      );
    }

    if (preview && payloadSize > PAYLOAD_LIMIT) {
      return {
        preview: true,
        sample: serialized.slice(0, PAYLOAD_LIMIT),
        truncatedAt: PAYLOAD_LIMIT,
        totalSize: payloadSize,
        totalSizeFormatted: (payloadSize / 1024).toFixed(1) + 'KB',
        message: `Showing first ${(PAYLOAD_LIMIT / 1024).toFixed(0)}KB of ${(payloadSize / 1024).toFixed(1)}KB. Use force:true for full payload or rewrite JS for targeted extraction.`
      };
    }

    return { result: rawResult };
  } catch (error) {
    // Rethrow so injection failures — and rejected promises from wait_for_element /
    // wait_for_text — reach the MCP layer as errors instead of as green results.
    const err = error instanceof Error ? error : new Error(String(error));
    if (err.message.includes('unsafe-eval') && state !== 'on') {
      if (state === 'off') {
        const major = parseInt(/Chrome\/(\d+)/.exec(navigator.userAgent)?.[1], 10);
        const toggle = major < 138
          ? 'Turn on Developer mode at chrome://extensions'
          : `Turn on "Allow User Scripts" for Tethernet at chrome://extensions/?id=${chrome.runtime.id}`;
        err.message += ` This page blocks eval. ${toggle}, then retry.`;
      } else if (state === 'old') {
        err.message += ' This page blocks eval. Running it needs Chrome 135 or later with "Allow User Scripts" turned on.';
      }
    }
    throw err;
  }
}

// --- Network Capture ---
// webRequest handles headers/timing/request-bodies (always-on listeners).
// chrome.debugger handles response bodies (attached only during active capture).

const DL_SESSION_KEY = '__tethernet_dl_tracker__';
const DL_SESSION_TTL = 30000;

const HARD_CEILING_MS = 5 * 60 * 1000;
const HEADER_VALUE_LIMIT = 1024;
const MAX_ENTRIES_HARD_CAP = 500;
const DEFAULT_MAX_ENTRIES = 100;

self.TethernetActivity.setRecordingProbe(() => networkCapture.active);

const networkCapture = {
  active: false,
  startedAt: null,
  endedAt: null,
  endReason: null,
  tabId: null,
  urlFilter: '',
  methodFilter: '',
  maxEntries: DEFAULT_MAX_ENTRIES,
  budgetUsed: 0,
  maxBodySize: 4000,
  entries: [],
  ceilingTimer: null,
  debuggerAttached: false,
};

// --- Passive mode ---
const PASSIVE_MAX = 500;
let passiveMode = false;
let passiveLog = [];
const passivePending = new Map();

function passiveBeforeRequest(details) {
  if (details.tabId < 0) return;
  passivePending.set(details.requestId, {
    url: details.url,
    method: details.method,
    tabId: details.tabId,
    t: details.timeStamp,
  });
}

function passiveOnCompleted(details) {
  const p = passivePending.get(details.requestId);
  if (!p) return;
  passivePending.delete(details.requestId);
  passiveLog.push({
    t: details.timeStamp,
    method: p.method,
    url: p.url,
    status: details.statusCode,
    type: details.type,
    ms: Math.round(details.timeStamp - p.t),
    tabId: p.tabId,
  });
  if (passiveLog.length > PASSIVE_MAX) passiveLog.shift();
  chrome.runtime.sendMessage({ type: 'passive_count_changed', count: passiveLog.length }).catch(() => {});
}

function passiveOnError(details) {
  passivePending.delete(details.requestId);
}

function buildPassiveSummary() {
  if (!passiveLog.length) return { enabled: passiveMode, count: 0, summary: null };
  const netEvents = passiveLog.filter(e => !e.kind);
  const interactions = passiveLog.filter(e => e.kind === 'interaction');
  const times = passiveLog.map(e => e.t);
  const fromMs = Math.min(...times);
  const toMs = Math.max(...times);
  const domainMap = {};
  for (const e of netEvents) {
    let domain;
    try { domain = new URL(e.url).hostname; } catch (_) { domain = 'unknown'; }
    if (!domainMap[domain]) domainMap[domain] = { domain, count: 0, totalMs: 0, methods: {}, statuses: {}, slowest: null };
    const d = domainMap[domain];
    d.count++;
    d.totalMs += e.ms || 0;
    d.methods[e.method] = (d.methods[e.method] || 0) + 1;
    d.statuses[e.status] = (d.statuses[e.status] || 0) + 1;
    if (!d.slowest || e.ms > d.slowest.ms) d.slowest = { url: e.url, ms: e.ms };
  }
  const domains = Object.values(domainMap)
    .map(d => ({ ...d, avgMs: Math.round(d.totalMs / d.count) }))
    .sort((a, b) => b.count - a.count);
  const slowest = [...netEvents].filter(e => e.ms > 0).sort((a, b) => b.ms - a.ms).slice(0, 10)
    .map(e => ({ url: e.url, ms: e.ms, method: e.method, status: e.status }));
  const statusCodes = {};
  for (const e of netEvents) statusCodes[e.status] = (statusCodes[e.status] || 0) + 1;
  const errors = netEvents.filter(e => e.status >= 400)
    .map(e => ({ url: e.url, status: e.status, method: e.method, ms: e.ms }));
  return { enabled: passiveMode, count: passiveLog.length, netCount: netEvents.length,
    interactionCount: interactions.length,
    timespan: { fromMs, toMs, durationSec: Math.round((toMs - fromMs) / 1000) },
    domains, slowest, statusCodes, errors, interactions };
}

function setPassiveMode(enabled) {
  passiveMode = enabled;
  chrome.storage.local.set({ tethernetPassiveMode: enabled });
  if (enabled) {
    chrome.webRequest.onBeforeRequest.addListener(passiveBeforeRequest, { urls: ['<all_urls>'] });
    chrome.webRequest.onCompleted.addListener(passiveOnCompleted, { urls: ['<all_urls>'] }, ['responseHeaders']);
    chrome.webRequest.onErrorOccurred.addListener(passiveOnError, { urls: ['<all_urls>'] });
    chrome.tabs.query({}, (tabs) => {
      tabs.forEach(tab => {
        chrome.tabs.sendMessage(tab.id, { type: 'passive_enable' }).catch(() => {});
      });
    });
  } else {
    try { chrome.webRequest.onBeforeRequest.removeListener(passiveBeforeRequest); } catch (_) {}
    try { chrome.webRequest.onCompleted.removeListener(passiveOnCompleted); } catch (_) {}
    try { chrome.webRequest.onErrorOccurred.removeListener(passiveOnError); } catch (_) {}
    passivePending.clear();
    passiveLog = [];
    chrome.tabs.query({}, (tabs) => {
      tabs.forEach(tab => {
        chrome.tabs.sendMessage(tab.id, { type: 'passive_disable' }).catch(() => {});
      });
    });
    chrome.runtime.sendMessage({ type: 'passive_count_changed', count: 0 }).catch(() => {});
  }
}

// CDP request tracking: CDP requestId → partially-built entry.
// Keyed by requestId, not URL. Keying bodies by URL collapsed every request to a
// repeated endpoint (a GraphQL gateway, a polling API) onto one body, and the
// URL-match merge then handed that body to all of them.
const debuggerState = {
  inflight: new Map(),
};

function truncateHeaderList(headers) {
  if (!Array.isArray(headers)) return headers;
  return headers.map(h => {
    if (h && typeof h.value === 'string' && h.value.length > HEADER_VALUE_LIMIT) {
      return { ...h, value: h.value.slice(0, HEADER_VALUE_LIMIT) + '...[truncated]' };
    }
    return h;
  });
}

function broadcastCaptureState() {
  chrome.runtime.sendMessage({
    type: 'capture_state_changed',
    state: getCaptureState(),
  }).catch(() => {});
}

function getCaptureState() {
  return {
    active: networkCapture.active,
    startedAt: networkCapture.startedAt,
    endedAt: networkCapture.endedAt,
    endReason: networkCapture.endReason,
    tabId: networkCapture.tabId,
    urlFilter: networkCapture.urlFilter,
    methodFilter: networkCapture.methodFilter,
    maxEntries: networkCapture.maxEntries,
    count: networkCapture.entries.length,
    countedTowardMax: networkCapture.budgetUsed,
    debuggerUsed: networkCapture.debuggerAttached || networkCapture.debuggerWasUsed || false,
  };
}

function truncateBody(s) {
  if (!s) return null;
  return s.length > networkCapture.maxBodySize
    ? s.slice(0, networkCapture.maxBodySize) + '...[truncated]'
    : s;
}

function matchesCaptureFilters(url, method, tabId) {
  if (!networkCapture.active) return false;
  if (networkCapture.tabId && tabId !== networkCapture.tabId) return false;
  if (networkCapture.urlFilter && !url.includes(networkCapture.urlFilter)) return false;
  if (networkCapture.methodFilter && method.toUpperCase() !== networkCapture.methodFilter.toUpperCase()) return false;
  return true;
}

// Capture is CDP-only. webRequest and CDP assign different ids to the same request,
// so the two streams could only be joined on URL — which is not unique. Building
// entries from CDP events keeps one requestId across the whole lifecycle, so the
// body is fetched with the same id that identified the request.
// Passive mode deliberately stays on webRequest: it is always-on and browser-wide,
// and the debugger cannot stay attached to every tab.

function cdpHeadersToList(headers) {
  if (!headers || typeof headers !== 'object') return null;
  return truncateHeaderList(Object.entries(headers).map(([name, value]) => ({ name, value: String(value) })));
}

// CDP hands us a resource type per request, which is far more reliable than sniffing the
// URL. Static assets still get captured — they are real traffic — but they no longer eat
// the entry budget, which is what made a small capture useless: 25 entries on a retail
// homepage came back as 25 stylesheets, fonts and scripts with not one API call in them.
const ASSET_TYPES = new Set(['Stylesheet', 'Image', 'Media', 'Font', 'Script', 'TextTrack']);
const ASSET_PATH_RE = /\.(css|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|eot|mp4|webm|m4s|ts)(\?|$)/i;

function isStaticAsset(entry) {
  if (entry.type && ASSET_TYPES.has(entry.type)) return true;
  if (!entry.type) {
    try { return ASSET_PATH_RE.test(new URL(entry.url).pathname); } catch (_) { return false; }
  }
  return false;
}

function countsTowardBudget(entry) {
  return !isStaticAsset(entry);
}

function finalizeEntry(entry) {
  if (!entry || entry.__done) return;
  entry.__done = true;
  delete entry.__done;
  networkCapture.entries.push(entry);
  if (countsTowardBudget(entry)) networkCapture.budgetUsed++;
  broadcastCaptureState();
  if (!networkCapture.active) return;
  // Stop on the budget of non-asset entries, or on a hard cap so an asset-heavy page
  // cannot grow the buffer without bound.
  if (networkCapture.budgetUsed >= networkCapture.maxEntries
      || networkCapture.entries.length >= MAX_ENTRIES_HARD_CAP) {
    stopCapture('threshold');
  }
}

chrome.debugger.onEvent.addListener(async (source, method, params) => {
  if (!networkCapture.debuggerAttached) return;
  if (source.tabId !== networkCapture.tabId) return;

  if (method === 'Network.requestWillBeSent') {
    // A redirect reuses the same requestId: close out the hop before starting the next.
    if (params.redirectResponse) {
      const prev = debuggerState.inflight.get(params.requestId);
      if (prev) {
        prev.status = params.redirectResponse.status;
        prev.responseHeaders = cdpHeadersToList(params.redirectResponse.headers);
        prev.duration = Math.round((params.timestamp - prev.__t0) * 1000);
        delete prev.__t0;
        debuggerState.inflight.delete(params.requestId);
        finalizeEntry(prev);
      }
    }

    const url = params.request.url;
    const method_ = params.request.method || 'GET';
    if (!matchesCaptureFilters(url, method_, source.tabId)) return;

    debuggerState.inflight.set(params.requestId, {
      url,
      method: method_,
      status: null,
      type: params.type || null,
      duration: null,
      requestHeaders: cdpHeadersToList(params.request.headers),
      requestBody: truncateBody(params.request.postData || null),
      responseHeaders: null,
      responseBody: null,
      timestamp: params.wallTime ? params.wallTime * 1000 : Date.now(),
      __t0: params.timestamp,
    });
    return;
  }

  const entry = debuggerState.inflight.get(params.requestId);
  if (!entry) return;

  if (method === 'Network.responseReceived') {
    entry.status = params.response.status;
    entry.responseHeaders = cdpHeadersToList(params.response.headers);
    if (params.type) entry.type = params.type;
    return;
  }

  if (method === 'Network.loadingFinished') {
    debuggerState.inflight.delete(params.requestId);
    try {
      const res = await chrome.debugger.sendCommand(
        { tabId: source.tabId },
        'Network.getResponseBody',
        { requestId: params.requestId }
      );
      if (res) {
        entry.responseBody = truncateBody(res.base64Encoded ? atob(res.body) : res.body);
      }
    } catch (e) {
      // Body evicted from the CDP buffer. Leave it null — an empty body is a fact,
      // a neighbour's body is a lie.
    }
    entry.duration = Math.round((params.timestamp - entry.__t0) * 1000);
    delete entry.__t0;
    finalizeEntry(entry);
    return;
  }

  if (method === 'Network.loadingFailed') {
    debuggerState.inflight.delete(params.requestId);
    entry.error = params.errorText || 'failed';
    entry.duration = Math.round((params.timestamp - entry.__t0) * 1000);
    delete entry.__t0;
    finalizeEntry(entry);
  }
});

chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId === networkCapture.tabId) {
    networkCapture.debuggerAttached = false;
  }
});

async function startDebuggerCapture(tabId) {
  debuggerState.inflight.clear();
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
    await chrome.debugger.sendCommand({ tabId }, 'Network.enable');
    return true;
  } catch (e) {
    console.log('[Tethernet] Debugger attach failed (DevTools may be open):', e.message);
    return false;
  }
}

async function stopDebuggerCapture(tabId) {
  try {
    await chrome.debugger.detach({ tabId });
  } catch (e) { /* tab closed or already detached */ }
}

async function startCapture(params = {}) {
  if (networkCapture.active) {
    throw new Error('A network capture is already in progress — call stop_network_capture first.');
  }

  const requestedMax = Number(params.maxEntries || DEFAULT_MAX_ENTRIES);
  const maxEntries = Math.max(1, Math.min(requestedMax, MAX_ENTRIES_HARD_CAP));

  networkCapture.active = true;
  networkCapture.startedAt = Date.now();
  networkCapture.endedAt = null;
  networkCapture.endReason = null;
  networkCapture.tabId = params.tabId != null ? Number(params.tabId) : null;
  if (networkCapture.tabId == null) {
    networkCapture.active = false;
    throw new Error('Network capture requires a tabId — CDP attaches per tab.');
  }
  networkCapture.urlFilter = params.urlFilter || '';
  networkCapture.methodFilter = params.methodFilter || '';
  networkCapture.maxEntries = maxEntries;
  networkCapture.budgetUsed = 0;
  networkCapture.maxBodySize = params.maxBodySize || 4000;
  networkCapture.entries = [];
  networkCapture.debuggerAttached = false;
  networkCapture.debuggerWasUsed = false;

  // CDP is the only source of entries now, so a failed attach is a failed capture
  // rather than a silent downgrade to metadata-only.
  networkCapture.debuggerAttached = await startDebuggerCapture(networkCapture.tabId);
  if (!networkCapture.debuggerAttached) {
    networkCapture.active = false;
    updateRecordingIndicator();
    throw new Error(
      'Could not attach the debugger to this tab, so no traffic can be captured. ' +
      'Close DevTools on the target tab and retry.'
    );
  }

  if (networkCapture.ceilingTimer) clearTimeout(networkCapture.ceilingTimer);
  networkCapture.ceilingTimer = setTimeout(() => {
    if (networkCapture.active) stopCapture('ceiling');
  }, HARD_CEILING_MS);

  // Keep SW alive during capture via offscreen doc pings every 20s
  chrome.runtime.sendMessage({ type: 'capture_keepalive_start' }).catch(() => {});

  updateRecordingIndicator();
  broadcastCaptureState();

  return { started: true, state: getCaptureState() };
}

async function stopCapture(reason = 'manual') {
  if (!networkCapture.active) {
    return { stopped: false, capture: getCurrentCapture() };
  }

  networkCapture.debuggerWasUsed = networkCapture.debuggerAttached;
  networkCapture.active = false;
  networkCapture.endedAt = Date.now();
  networkCapture.endReason = reason;

  if (networkCapture.ceilingTimer) {
    clearTimeout(networkCapture.ceilingTimer);
    networkCapture.ceilingTimer = null;
  }

  // Bodies are attached to their own entry as each request finishes, so there is
  // nothing to reconcile here.
  if (networkCapture.debuggerAttached && networkCapture.tabId) {
    await stopDebuggerCapture(networkCapture.tabId);
    networkCapture.debuggerAttached = false;
  }
  debuggerState.inflight.clear();

  chrome.runtime.sendMessage({ type: 'capture_keepalive_stop' }).catch(() => {});

  await noteCaptureYield();
  updateRecordingIndicator();
  broadcastCaptureState();

  return { stopped: true, capture: getCurrentCapture() };
}

function captureMetadata() {
  return {
    active: networkCapture.active,
    startedAt: networkCapture.startedAt,
    endedAt: networkCapture.endedAt,
    endReason: networkCapture.endReason,
    tabId: networkCapture.tabId,
    urlFilter: networkCapture.urlFilter,
    methodFilter: networkCapture.methodFilter,
    maxEntries: networkCapture.maxEntries,
    count: networkCapture.entries.length,
    countedTowardMax: networkCapture.budgetUsed,
    staticAssets: networkCapture.entries.length - networkCapture.budgetUsed,
    debuggerUsed: networkCapture.debuggerAttached || networkCapture.debuggerWasUsed || false,
  };
}

function slimEntry(entry, index) {
  return {
    index,
    url: entry.url,
    method: entry.method,
    status: entry.status,
    type: entry.type,
    duration: entry.duration,
    timestamp: entry.timestamp,
    error: entry.error,
  };
}

function summarizeCapture() {
  const meta = captureMetadata();
  const statusDistribution = {};
  const methodDistribution = {};
  const hostCounts = {};
  let totalBodyBytes = 0;
  let entriesWithError = 0;
  for (const entry of networkCapture.entries) {
    const status = entry.status != null ? String(entry.status) : (entry.error ? 'error' : 'unknown');
    statusDistribution[status] = (statusDistribution[status] || 0) + 1;
    const method = entry.method || 'UNKNOWN';
    methodDistribution[method] = (methodDistribution[method] || 0) + 1;
    if (entry.error) entriesWithError++;
    try {
      const host = new URL(entry.url).host;
      hostCounts[host] = (hostCounts[host] || 0) + 1;
    } catch (e) { /* skip */ }
    if (entry.responseBody) totalBodyBytes += entry.responseBody.length;
    if (entry.requestBody) totalBodyBytes += entry.requestBody.length;
  }
  const topHosts = Object.entries(hostCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([host, count]) => ({ host, count }));
  return { ...meta, statusDistribution, methodDistribution, topHosts, totalBodyBytes, entriesWithError };
}

function getCurrentCapture(opts = {}) {
  if (networkCapture.startedAt == null) return null;

  if (Array.isArray(opts.entries) && opts.entries.length > 0) {
    const requested = opts.entries
      .map(n => Number(n))
      .filter(n => Number.isInteger(n) && n >= 0 && n < networkCapture.entries.length);
    return {
      ...captureMetadata(),
      entries: requested.map(i => ({ ...networkCapture.entries[i], index: i })),
      requestedIndexes: requested,
    };
  }

  const mode = opts.mode || 'full';
  if (mode === 'summary') return summarizeCapture();
  if (mode === 'slim') {
    return { ...captureMetadata(), entries: networkCapture.entries.map((e, i) => slimEntry(e, i)) };
  }
  return { ...captureMetadata(), entries: networkCapture.entries.map((e, i) => ({ ...e, index: i })) };
}

function findInCapture(opts = {}) {
  if (networkCapture.startedAt == null || networkCapture.entries.length === 0) {
    return { matches: [], totalSearched: 0, matchCount: 0 };
  }

  const query = opts.query;
  if (!query || typeof query !== 'string') throw new Error('find_in_capture: query is required (string)');

  const scope = opts.scope || 'all';
  const useRegex = !!opts.regex;
  const maxResults = Math.max(1, Math.min(Number(opts.maxResults) || 20, 100));
  const snippetRadius = 100;

  let matcher;
  if (useRegex) {
    try { matcher = new RegExp(query); }
    catch (e) { throw new Error(`find_in_capture: invalid regex: ${e.message}`); }
  }

  function matchAndSnippet(text) {
    if (!text || typeof text !== 'string') return null;
    let idx;
    if (useRegex) {
      const m = text.match(matcher);
      if (!m) return null;
      idx = m.index;
    } else {
      idx = text.indexOf(query);
      if (idx < 0) return null;
    }
    const start = Math.max(0, idx - snippetRadius);
    const end = Math.min(text.length, idx + query.length + snippetRadius);
    let snippet = text.slice(start, end);
    if (start > 0) snippet = '...' + snippet;
    if (end < text.length) snippet = snippet + '...';
    return { snippet, position: idx };
  }

  function searchEntry(entry) {
    const scopes = scope === 'all'
      ? ['url', 'response_body', 'request_body', 'headers']
      : [scope];
    for (const s of scopes) {
      let result = null;
      if (s === 'url') result = matchAndSnippet(entry.url);
      else if (s === 'response_body') result = matchAndSnippet(entry.responseBody);
      else if (s === 'request_body') result = matchAndSnippet(entry.requestBody);
      else if (s === 'headers') {
        const hdrText = JSON.stringify({
          request: entry.requestHeaders || [],
          response: entry.responseHeaders || [],
        });
        result = matchAndSnippet(hdrText);
      }
      if (result) return { matchedScope: s, ...result };
    }
    return null;
  }

  const matches = [];
  for (let i = 0; i < networkCapture.entries.length; i++) {
    const hit = searchEntry(networkCapture.entries[i]);
    if (hit) {
      const entry = networkCapture.entries[i];
      matches.push({ index: i, url: entry.url, method: entry.method, status: entry.status,
        scope: hit.matchedScope, snippet: hit.snippet, position: hit.position });
      if (matches.length >= maxResults) break;
    }
  }

  return { matches, totalSearched: networkCapture.entries.length, matchCount: matches.length,
    truncated: matches.length >= maxResults, query, scope, regex: useRegex };
}

function clearCapture() {
  if (networkCapture.active) stopCapture('manual');
  networkCapture.startedAt = null;
  networkCapture.endedAt = null;
  networkCapture.endReason = null;
  networkCapture.entries = [];
  broadcastCaptureState();
  return { cleared: true };
}

async function handleCaptureNetwork(params) {
  const { duration = 5000, urlFilter = '', methodFilter = '', tabId, maxBodySize = 4000 } = params;
  const cappedDuration = Math.min(duration, 30000);

  if (networkCapture.active) throw new Error('A network capture is already in progress');

  await startCapture({ tabId, urlFilter, methodFilter, maxBodySize, maxEntries: MAX_ENTRIES_HARD_CAP });
  await new Promise((resolve) => setTimeout(resolve, cappedDuration));

  const stopResult = await stopCapture('manual');
  const capture = stopResult.capture || getCurrentCapture() || { entries: [] };

  return {
    entries: capture.entries,
    count: capture.entries.length,
    duration: cappedDuration,
    bodiesCaptured: capture.entries.filter(e => e.responseBody).length,
    debuggerUsed: capture.debuggerUsed,
  };
}

async function handleWaitForDownload(params) {
  const { timeout = 30000, urlPattern = '' } = params;

  // Grace window: check the persistent download tracker in chrome.storage.session first.
  // The top-level chrome.downloads.onCreated/onChanged listeners (registered at SW startup)
  // record every download into session storage, surviving SW restarts within a browser session.
  // This handles fast downloads that complete before wait_for_download is called.
  const graceMs = 15000;
  const graceCutoff = Date.now() - graceMs;

  const sessionData = await new Promise(resolve => chrome.storage.session.get(DL_SESSION_KEY, resolve));
  const trackedEntries = (sessionData[DL_SESSION_KEY] || [])
    .filter(e => e.recordedAt >= graceCutoff)
    .filter(e => !urlPattern || e.url.includes(urlPattern));

  const alreadyDone = trackedEntries.find(e => e.state === 'complete' || e.state === 'interrupted');
  if (alreadyDone) {
    return {
      id: alreadyDone.id,
      filename: alreadyDone.filename,
      url: alreadyDone.url,
      finalUrl: alreadyDone.finalUrl || alreadyDone.url,
      state: alreadyDone.state,
      fileSize: alreadyDone.fileSize || 0,
      totalBytes: alreadyDone.totalBytes || 0,
      mime: alreadyDone.mime || null,
      startTime: alreadyDone.startTime || null,
      endTime: alreadyDone.endTime || null,
      error: alreadyDone.error || null,
      fromGraceWindow: true,
    };
  }

  // Also check for in-progress downloads tracked in the session store
  const inProgressTracked = trackedEntries.filter(e => e.state === 'in_progress').map(e => e.id);

  // Fallback: also query chrome.downloads directly for any in-progress downloads
  const liveInProgress = await new Promise(resolve => chrome.downloads.search({ state: 'in_progress' }, resolve));
  const liveFiltered = liveInProgress.filter(d => !urlPattern || d.url.includes(urlPattern));

  const pendingIds = new Set([
    ...inProgressTracked,
    ...liveFiltered.map(d => d.id),
  ]);

  return new Promise((resolve, reject) => {
    const deadline = setTimeout(() => {
      chrome.downloads.onCreated.removeListener(onCreated);
      chrome.downloads.onChanged.removeListener(onChanged);
      reject(new Error(`Timeout: no download completed within ${timeout}ms`));
    }, timeout);

    function format(item) {
      return {
        id: item.id,
        filename: item.filename,
        url: item.url,
        finalUrl: item.finalUrl || item.url,
        state: item.state,
        fileSize: item.fileSize || item.bytesReceived || 0,
        totalBytes: item.totalBytes || 0,
        mime: item.mime || null,
        startTime: item.startTime || null,
        endTime: item.endTime || null,
        error: item.error || null,
      };
    }

    function finish(id) {
      clearTimeout(deadline);
      chrome.downloads.onCreated.removeListener(onCreated);
      chrome.downloads.onChanged.removeListener(onChanged);
      chrome.downloads.search({ id }, (items) => {
        if (items.length > 0) resolve(format(items[0]));
        else reject(new Error(`Download ${id} not found after completion`));
      });
    }

    function onCreated(item) {
      if (urlPattern && !item.url.includes(urlPattern)) return;
      if (item.state === 'complete') { finish(item.id); return; }
      pendingIds.add(item.id);
    }

    function onChanged(delta) {
      if (!pendingIds.has(delta.id)) return;
      if (!delta.state) return;
      if (delta.state.current === 'complete') {
        pendingIds.delete(delta.id);
        finish(delta.id);
      } else if (delta.state.current === 'interrupted') {
        pendingIds.delete(delta.id);
        clearTimeout(deadline);
        chrome.downloads.onCreated.removeListener(onCreated);
        chrome.downloads.onChanged.removeListener(onChanged);
        resolve({ id: delta.id, state: 'interrupted', error: delta.error?.current || 'UNKNOWN' });
      }
    }

    chrome.downloads.onCreated.addListener(onCreated);
    chrome.downloads.onChanged.addListener(onChanged);
  });
}

async function handleFetchWithSession(params) {
  const { tabId, url, method = 'GET', headers = {}, body = null, timeout = 30000, maxBodySize = 50000 } = params;
  const BODY_LIMIT = Math.min(maxBodySize, 200000);

  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: async (fetchUrl, fetchMethod, fetchHeaders, fetchBody, fetchTimeout, bodyLimit) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), fetchTimeout);
      try {
        const init = { method: fetchMethod, headers: fetchHeaders, credentials: 'include', signal: controller.signal };
        if (fetchBody !== null && fetchMethod !== 'GET' && fetchMethod !== 'HEAD') {
          init.body = typeof fetchBody === 'string' ? fetchBody : JSON.stringify(fetchBody);
        }
        const resp = await fetch(fetchUrl, init);
        clearTimeout(timer);
        const responseHeaders = {};
        resp.headers.forEach((v, k) => { responseHeaders[k] = v; });
        const contentType = resp.headers.get('content-type') || '';
        let responseBody, bodyType = 'text';
        const text = await resp.text();
        const truncated = text.length > bodyLimit;
        const sample = truncated ? text.slice(0, bodyLimit) : text;
        if (contentType.includes('application/json')) {
          try { responseBody = JSON.parse(sample); bodyType = 'json'; }
          catch { responseBody = sample; }
        } else {
          responseBody = sample;
        }
        return {
          status: resp.status,
          statusText: resp.statusText,
          ok: resp.ok,
          url: resp.url,
          headers: responseHeaders,
          body: responseBody,
          bodyType,
          truncated,
          totalBodySize: text.length,
        };
      } catch (e) {
        clearTimeout(timer);
        return { error: e.name === 'AbortError' ? `Request timed out after ${fetchTimeout}ms` : e.message };
      }
    },
    args: [url, method, headers, body, timeout, BODY_LIMIT],
    world: 'MAIN',
  });

  const result = results?.[0]?.result;
  if (!result) throw new Error('fetch_with_session: script returned no result (tab may not have a loaded page)');
  // Transport-level failures (abort/timeout/DNS/CORS) are failures of the call, not
  // response data — surface them as errors rather than as a successful fetch.
  if (result.error) throw new Error(result.error);
  return result;
}

async function handleDialog(params) {
  const { tabId, accept = true, promptText = '', drain = false } = params;

  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: (acceptVal, promptTextVal, drainOnly) => {
      window.__tethernetDialogLog = window.__tethernetDialogLog || [];

      if (drainOnly) {
        const logged = window.__tethernetDialogLog.splice(0);
        return { drained: true, dialogs: logged };
      }

      // Save originals once so we can always restore
      if (!window.__tethernetDialogOriginals) {
        window.__tethernetDialogOriginals = {
          alert: window.alert,
          confirm: window.confirm,
          prompt: window.prompt,
        };
      }

      window.alert = function(msg) {
        window.__tethernetDialogLog.push({ type: 'alert', message: String(msg ?? ''), at: Date.now() });
      };
      window.confirm = function(msg) {
        const result = acceptVal;
        window.__tethernetDialogLog.push({ type: 'confirm', message: String(msg ?? ''), result, at: Date.now() });
        return result;
      };
      window.prompt = function(msg, defaultValue) {
        const result = acceptVal ? (promptTextVal || defaultValue || '') : null;
        window.__tethernetDialogLog.push({ type: 'prompt', message: String(msg ?? ''), defaultValue, result, at: Date.now() });
        return result;
      };

      const pending = window.__tethernetDialogLog.splice(0);
      return { installed: true, accept: acceptVal, promptText: promptTextVal, pendingDialogs: pending };
    },
    args: [accept, promptText, drain],
    world: 'MAIN',
  });

  const result = results?.[0]?.result;
  if (!result) throw new Error('handle_dialog: script returned no result (tab may not have a loaded page)');
  if (result.error) throw new Error(result.error);
  return result;
}

async function handleUploadFile(params) {
  const { tabId, frameId, selector, filename, content, mimeType = '', encoding = 'text' } = params;

  const target = { tabId };
  if (frameId != null) target.frameIds = [frameId];

  const results = await chrome.scripting.executeScript({
    target,
    func: (sel, fname, fileContent, fileMime, enc) => {
      const el = document.querySelector(sel);
      if (!el) return { error: `No element found: ${sel}` };
      if (el.tagName !== 'INPUT' || el.type !== 'file') {
        return { error: `Element is not a file input (got <${el.tagName.toLowerCase()} type="${el.type}">): ${sel}` };
      }

      let bytes;
      try {
        if (enc === 'base64') {
          const binary = atob(fileContent);
          bytes = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        } else {
          bytes = new TextEncoder().encode(fileContent);
        }
      } catch (e) {
        return { error: `Failed to decode content: ${e.message}` };
      }

      const file = new File([bytes], fname, { type: fileMime || '' });
      const dt = new DataTransfer();
      dt.items.add(file);

      try {
        el.files = dt.files;
      } catch (e) {
        return { error: `Could not set files on input: ${e.message}` };
      }

      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new Event('input', { bubbles: true }));

      return { uploaded: true, filename: file.name, size: file.size, type: file.type };
    },
    args: [selector, filename, content, mimeType, encoding],
    world: 'MAIN',
  });

  const result = results?.[0]?.result;
  if (!result) throw new Error('upload_file: script returned no result (tab may not have a loaded page)');
  // The injected function reports selector/decoding failures as {error}; surfacing
  // that as a resolved value made a failed upload read as a successful tool call.
  if (result.error) throw new Error(result.error);
  return result;
}

async function handleRunLighthouse(params) {
  const { tabId, categories = ['performance', 'accessibility', 'seo', 'best-practices'] } = params;

  if (networkCapture.debuggerAttached && networkCapture.tabId === tabId) {
    throw new Error('Network capture is active on this tab — call stop_network_capture first.');
  }

  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch (e) {
    throw new Error(`Tab ${tabId} not found`);
  }

  let debuggerAttached = false;
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
    debuggerAttached = true;
  } catch (e) {
    throw new Error(`Could not attach debugger: ${e.message}. Close DevTools on this tab and try again.`);
  }

  const audit = { url: tab.url, categories: {} };

  try {
    // ── PERFORMANCE ──────────────────────────────────────────────
    if (categories.includes('performance')) {
      await chrome.debugger.sendCommand({ tabId }, 'Performance.enable');
      const { metrics } = await chrome.debugger.sendCommand({ tabId }, 'Performance.getMetrics');
      const cdp = Object.fromEntries(metrics.map(m => [m.name, m.value]));

      const cwvResult = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => {
          const nav = performance.getEntriesByType('navigation')[0] || {};
          const fcp = performance.getEntriesByType('paint').find(e => e.name === 'first-contentful-paint')?.startTime ?? null;

          let lcp = null;
          try {
            const obs = new PerformanceObserver(() => {});
            obs.observe({ type: 'largest-contentful-paint', buffered: true });
            const entries = obs.takeRecords();
            lcp = entries.length ? entries[entries.length - 1].startTime : null;
            obs.disconnect();
          } catch (_) {}

          let cls = 0;
          try {
            const obs = new PerformanceObserver(() => {});
            obs.observe({ type: 'layout-shift', buffered: true });
            for (const e of obs.takeRecords()) { if (!e.hadRecentInput) cls += e.value; }
            obs.disconnect();
          } catch (_) {}

          return {
            fcp: fcp != null ? Math.round(fcp) : null,
            lcp: lcp != null ? Math.round(lcp) : null,
            cls: Math.round(cls * 1000) / 1000,
            ttfb: nav.responseStart ? Math.round(nav.responseStart - nav.requestStart) : null,
            domContentLoaded: nav.domContentLoadedEventEnd ? Math.round(nav.domContentLoadedEventEnd) : null,
            loadTime: nav.loadEventEnd ? Math.round(nav.loadEventEnd) : null,
          };
        },
        world: 'MAIN',
      });
      const cwv = cwvResult?.[0]?.result ?? {};

      function scoreMetric(v, good, poor) {
        if (v == null) return null;
        if (v <= good) return 100;
        if (v >= poor) return 0;
        return Math.round(100 * (1 - (v - good) / (poor - good)));
      }
      function rating(s) { return s == null ? null : s >= 90 ? 'good' : s >= 50 ? 'needs-improvement' : 'poor'; }

      const scores = {
        fcp: scoreMetric(cwv.fcp, 1800, 3000),
        lcp: scoreMetric(cwv.lcp, 2500, 4000),
        cls: scoreMetric(cwv.cls, 0.1, 0.25),
        ttfb: scoreMetric(cwv.ttfb, 800, 1800),
      };
      const validScores = Object.values(scores).filter(s => s != null);

      audit.categories.performance = {
        score: validScores.length ? Math.round(validScores.reduce((a, b) => a + b, 0) / validScores.length) : null,
        metrics: {
          fcp:  { value: cwv.fcp,  unit: 'ms', score: scores.fcp,  rating: rating(scores.fcp) },
          lcp:  { value: cwv.lcp,  unit: 'ms', score: scores.lcp,  rating: rating(scores.lcp) },
          cls:  { value: cwv.cls,  unit: '',   score: scores.cls,  rating: rating(scores.cls) },
          ttfb: { value: cwv.ttfb, unit: 'ms', score: scores.ttfb, rating: rating(scores.ttfb) },
          domContentLoaded: { value: cwv.domContentLoaded, unit: 'ms' },
          loadTime:         { value: cwv.loadTime,         unit: 'ms' },
        },
        cdpMetrics: {
          scriptDuration: cdp.ScriptDuration != null ? Math.round(cdp.ScriptDuration * 1000) : null,
          taskDuration:   cdp.TaskDuration   != null ? Math.round(cdp.TaskDuration   * 1000) : null,
          jsHeapUsedKB:   cdp.JSHeapUsedSize != null ? Math.round(cdp.JSHeapUsedSize / 1024) : null,
          domNodes:       cdp.Nodes          != null ? cdp.Nodes      : null,
          layoutCount:    cdp.LayoutCount    != null ? cdp.LayoutCount : null,
        },
      };
    }

    // ── ACCESSIBILITY ─────────────────────────────────────────────
    if (categories.includes('accessibility')) {
      const result = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => {
          const issues = [];

          const imgsNoAlt = document.querySelectorAll('img:not([alt])').length;
          if (imgsNoAlt) issues.push({ id: 'image-alt', impact: 'critical', count: imgsNoAlt, description: `${imgsNoAlt} image(s) missing alt attribute` });

          const inputs = Array.from(document.querySelectorAll(
            'input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=reset]):not([type=image]), select, textarea'
          ));
          const unlabeled = inputs.filter(el =>
            !el.getAttribute('aria-label') &&
            !el.getAttribute('aria-labelledby') &&
            !(el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`)) &&
            !el.closest('label') &&
            !el.getAttribute('title')
          ).length;
          if (unlabeled) issues.push({ id: 'label', impact: 'critical', count: unlabeled, description: `${unlabeled} form input(s) without accessible labels` });

          const btns = Array.from(document.querySelectorAll('button, [role=button], input[type=button], input[type=submit]'));
          const unnamedBtns = btns.filter(el =>
            !(el.textContent || '').trim() &&
            !el.getAttribute('aria-label') &&
            !el.getAttribute('aria-labelledby') &&
            !el.getAttribute('title') &&
            !el.querySelector('img[alt]')
          ).length;
          if (unnamedBtns) issues.push({ id: 'button-name', impact: 'critical', count: unnamedBtns, description: `${unnamedBtns} button(s) without accessible names` });

          if (!document.documentElement.getAttribute('lang'))
            issues.push({ id: 'html-has-lang', impact: 'serious', count: 1, description: 'Document missing lang attribute on <html>' });

          const h1Count = document.querySelectorAll('h1').length;
          if (h1Count > 1) issues.push({ id: 'multiple-h1', impact: 'moderate', count: h1Count, description: `${h1Count} <h1> elements — should have exactly one` });
          if (h1Count === 0) issues.push({ id: 'missing-h1', impact: 'moderate', count: 1, description: 'No <h1> found on page' });

          const emptyLinks = Array.from(document.querySelectorAll('a[href]')).filter(a =>
            !(a.textContent || '').trim() && !a.getAttribute('aria-label') && !a.querySelector('img[alt]')
          ).length;
          if (emptyLinks) issues.push({ id: 'link-name', impact: 'serious', count: emptyLinks, description: `${emptyLinks} link(s) without accessible names` });

          const weights = { critical: 10, serious: 5, moderate: 2, minor: 1 };
          const deduction = issues.reduce((sum, i) => sum + (weights[i.impact] || 2) * Math.min(i.count, 5), 0);

          return {
            score: Math.max(0, 100 - deduction),
            issues,
            totals: {
              images: document.querySelectorAll('img').length,
              inputs: inputs.length,
              buttons: btns.length,
              links: document.querySelectorAll('a[href]').length,
            },
          };
        },
        world: 'MAIN',
      });
      audit.categories.accessibility = result?.[0]?.result ?? { error: 'Script failed' };
    }

    // ── SEO ───────────────────────────────────────────────────────
    if (categories.includes('seo')) {
      const result = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => {
          const getMeta = name =>
            document.querySelector(`meta[name="${name}"]`)?.content ??
            document.querySelector(`meta[property="${name}"]`)?.content ?? null;

          const checks = [];

          const title = document.title;
          const titleLen = title?.length ?? 0;
          checks.push({ id: 'document-title', pass: titleLen >= 10 && titleLen <= 60, score: !title ? 0 : (titleLen >= 10 && titleLen <= 60) ? 100 : 50, description: !title ? 'Missing <title>' : `Title: "${title}" (${titleLen} chars${titleLen < 10 || titleLen > 60 ? ' — optimal: 10-60' : ''})` });

          const desc = getMeta('description');
          const descLen = desc?.length ?? 0;
          checks.push({ id: 'meta-description', pass: descLen >= 50 && descLen <= 160, score: !desc ? 0 : (descLen >= 50 && descLen <= 160) ? 100 : 50, description: !desc ? 'Missing meta description' : `Meta description: ${descLen} chars${descLen < 50 || descLen > 160 ? ' — optimal: 50-160' : ''}` });

          const h1s = Array.from(document.querySelectorAll('h1')).map(h => h.textContent.trim().slice(0, 80));
          checks.push({ id: 'single-h1', pass: h1s.length === 1, score: h1s.length === 1 ? 100 : 0, description: h1s.length === 0 ? 'No <h1> found' : h1s.length > 1 ? `${h1s.length} <h1> elements` : `H1: "${h1s[0]}"` });

          const viewport = document.querySelector('meta[name="viewport"]');
          checks.push({ id: 'viewport', pass: !!viewport, score: viewport ? 100 : 0, description: viewport ? `Viewport: ${viewport.content}` : 'Missing viewport meta tag' });

          const canonical = document.querySelector('link[rel="canonical"]')?.href;
          checks.push({ id: 'canonical', pass: !!canonical, score: canonical ? 100 : 50, description: canonical ? `Canonical: ${canonical}` : 'No canonical URL set' });

          const robots = getMeta('robots');
          const blocking = robots && (robots.includes('noindex') || robots.includes('none'));
          checks.push({ id: 'robots-txt', pass: !blocking, score: blocking ? 0 : 100, description: blocking ? `Robots meta blocks indexing: "${robots}"` : robots ? `Robots: "${robots}"` : 'No robots meta (defaults to index, follow)' });

          const imgsNoAlt = document.querySelectorAll('img:not([alt])').length;
          checks.push({ id: 'image-alt', pass: imgsNoAlt === 0, score: Math.max(0, 100 - imgsNoAlt * 10), description: imgsNoAlt === 0 ? 'All images have alt attributes' : `${imgsNoAlt} image(s) missing alt` });

          const jsonLd = Array.from(document.querySelectorAll('script[type="application/ld+json"]'))
            .map(s => { try { return JSON.parse(s.textContent); } catch (_) { return null; } })
            .filter(Boolean);
          checks.push({ id: 'structured-data', pass: jsonLd.length > 0, score: jsonLd.length > 0 ? 100 : 50, description: jsonLd.length ? `Structured data: ${jsonLd.map(d => d['@type']).filter(Boolean).join(', ')}` : 'No JSON-LD structured data' });

          return {
            score: Math.round(checks.reduce((s, c) => s + c.score, 0) / checks.length),
            passed: checks.filter(c => c.pass).length,
            total: checks.length,
            checks,
          };
        },
        world: 'MAIN',
      });
      audit.categories.seo = result?.[0]?.result ?? { error: 'Script failed' };
    }

    // ── BEST PRACTICES ────────────────────────────────────────────
    if (categories.includes('best-practices')) {
      const result = await chrome.scripting.executeScript({
        target: { tabId },
        func: (url) => {
          const checks = [];

          checks.push({ id: 'https', pass: url.startsWith('https://'), description: url.startsWith('https://') ? 'Served over HTTPS' : 'Not served over HTTPS' });

          checks.push({ id: 'doctype', pass: document.doctype?.name === 'html', description: document.doctype?.name === 'html' ? 'Valid HTML5 doctype' : 'Missing or invalid doctype' });

          const charset = (document.characterSet || '').toLowerCase();
          checks.push({ id: 'charset', pass: charset === 'utf-8', description: charset === 'utf-8' ? 'UTF-8 charset' : `Charset: ${charset || 'not declared'}` });

          const unsized = Array.from(document.querySelectorAll('img'))
            .filter(img => !img.getAttribute('width') || !img.getAttribute('height')).length;
          checks.push({ id: 'image-dimensions', pass: unsized === 0, description: unsized === 0 ? 'All images have explicit dimensions' : `${unsized} image(s) missing explicit width/height (layout shift risk)` });

          const passwordInputs = document.querySelectorAll('input[type=password]').length;
          if (passwordInputs > 0) {
            const insecure = !url.startsWith('https://');
            checks.push({ id: 'password-over-https', pass: !insecure, description: insecure ? 'Password input on non-HTTPS page — credentials at risk' : 'Password input served over HTTPS' });
          }

          const externalScripts = Array.from(document.querySelectorAll('script[src]'))
            .filter(s => { try { return new URL(s.src).origin !== location.origin; } catch(_) { return false; } }).length;
          checks.push({ id: 'external-scripts', pass: true, description: `${externalScripts} external script(s) loaded` });

          const passed = checks.filter(c => c.pass).length;
          return { score: Math.round(100 * passed / checks.length), passed, total: checks.length, checks };
        },
        args: [tab.url],
        world: 'MAIN',
      });
      audit.categories['best-practices'] = result?.[0]?.result ?? { error: 'Script failed' };
    }

  } finally {
    if (debuggerAttached) {
      try { await chrome.debugger.detach({ tabId }); } catch (_) {}
    }
  }

  const scores = Object.values(audit.categories).map(c => c.score).filter(s => typeof s === 'number');
  audit.overallScore = scores.length ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : null;
  return audit;
}

async function forwardToContentScript(tabId, action, params) {
  try {
    const frameId = params.frameId ?? 0;
    const response = await chrome.tabs.sendMessage(tabId, { action, params }, { frameId });
    noteInteractionOutcome(action, params, response);
    return response;
  } catch (error) {
    throw new Error(`Failed to communicate with content script: ${error.message}`);
  }
}

// --- Message listener (from popup, offscreen doc, content scripts) ---

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'capture_keepalive_ping') return false;

  // Messages from offscreen document
  if (message.type === 'ws_open') {
    connectionState = 'connected';
    connectedAt = Date.now();
    lastConnectError = null;
    updateIcon();
    sendTabList();
    return false;
  }

  if (message.type === 'ws_closed') {
    connectionState = 'disconnected';
    failPanelRequests();
    connectedAt = null;
    sessionInfo = null;
    if ((message.code >= 4000 && message.code <= 4999) || message.final) {
      lastConnectError = { code: message.code ?? null, reason: message.reason || 'Connection refused', lost: !!message.lost };
    }
    if (message.final) {
      pendingPair = null;
      setStopped(true);
      if (message.forget) forgetPairing().catch(() => {});
    }
    updateIcon();
    return false;
  }

  if (message.type === 'ws_paired') {
    pairing = { serverKey: message.serverKey, projectName: message.projectName || '', token: message.token };
    pendingPair = null;
    SERVER_URL = null;
    chrome.storage.local.set({ tethernetPairing: pairing }).catch(() => {});
    chrome.storage.local.remove('tethernetServerUrl').catch(() => {});
    updateIcon();
    return false;
  }

  if (message.type === 'session_info') {
    sessionInfo = message.data;
    if (sessionInfo && sessionInfo.projectName) lastProjectName = sessionInfo.projectName;
    if (sessionInfo) self.TethernetActivity.onSession(sessionInfo.pid);
    console.log('[Tethernet] Session info received:', sessionInfo.projectName, 'PID:', sessionInfo.pid);
    chrome.runtime.sendMessage({ type: 'session_info_updated', sessionInfo }).catch(() => {});
    return false;
  }

  if (message.type === 'server_command') {
    const { action, params, requestId } = message.command;

    consentReady.then(() => {
      if (!consentGranted) {
        sendResponse({
          requestId,
          result: null,
          error: 'Tethernet is not enabled. The user must grant consent via the extension popup or onboarding page before commands can be executed.',
        });
        return;
      }

      return handleServerCommand(action, params)
        .then(result => sendResponse({ requestId, result, error: null }))
        .catch(error => {
          console.error(`[Tethernet] Command ${action} failed:`, error);
          sendResponse({ requestId, result: null, error: error.message });
        });
    });
    return true; // every path answers asynchronously now
  }

  // Messages from content scripts
  if (message.type === 'content_script_ready') {
    const tabId = sender.tab?.id;
    if (tabId) {
      contentScriptTabs.add(tabId);
      updateTabBadge(tabId);
      console.log(`[Tethernet] Content script ready in tab ${tabId}`);
    }
    return false;
  }

  // Messages from popup
  if (message.type === 'get_state') {
    chrome.tabs.query({ active: true, currentWindow: true }).then(async tabs => {
      const currentTab = tabs[0];
      let contentScriptReady = false;
      if (currentTab) {
        contentScriptReady = await checkContentScript(currentTab.id);
      }
      sendResponse({
        ...connectionSnapshot(),
        serverUrl: SERVER_URL,
        currentTab: currentTab ? {
          id: currentTab.id,
          url: currentTab.url,
          title: currentTab.title,
          contentScriptReady
        } : null
      });
    });
    return true;
  }

  if (message.type === 'popup_get_auto_scripts') {
    self.TethernetAutoScript.forUrl(message.url || '').then(sendResponse).catch(() => sendResponse(null));
    return true;
  }

  if (message.type === 'popup_set_auto_scripts_enabled') {
    self.TethernetAutoScript.setSiteEnabled(String(message.domain || ''), !!message.enabled)
      .then(sendResponse).catch((e) => sendResponse({ error: e.message }));
    return true;
  }

  // The popup opened on a site: ask the server for fresh spec and script counts. The
  // answer arrives as note_site_info and reaches the popup as an activity 'site' event.
  if (message.type === 'popup_site_info') {
    const domain = String(message.domain || '').replace(/^www\./, '');
    if (domain && connectionState === 'connected') sendToServer({ type: 'site_info_request', domain });
    sendResponse({ ok: true });
    return false;
  }

  // A spec or script count clicked in the popup: the server builds the overview page
  // and opens it at that site's section.
  if (message.type === 'popup_open_overview') {
    const domain = String(message.domain || '').replace(/^www\./, '');
    const section = message.section === 'scripts' ? 'scripts' : 'specs';
    // No domain (the side panel on a non-web tab) opens the page at the top.
    if (connectionState === 'connected') sendToServer({ type: 'open_overview', domain, section });
    sendResponse({ ok: connectionState === 'connected' });
    return false;
  }

  if (message.type === 'panel_request') {
    startPanelRequest(String(message.op || ''), message.params || {}, sendResponse);
    return true;
  }

  if (message.type === 'get_activity_log') {
    self.TethernetActivity.getLog().then(sendResponse).catch(() => sendResponse(null));
    return true;
  }

  if (message.type === 'get_activity') {
    self.TethernetActivity.get().then(sendResponse).catch(() => sendResponse(null));
    return true;
  }

  if (message.type === 'get_user_scripts_state') {
    userScriptsState().then(state => {
      const major = parseInt(/Chrome\/(\d+)/.exec(navigator.userAgent)?.[1], 10);
      sendResponse({
        state,
        chromeMajor: Number.isNaN(major) ? null : major,
        extensionId: chrome.runtime.id,
      });
    });
    return true;
  }

  if (message.type === 'reconnect') {
    SERVER_URL = message.serverUrl;
    pendingPair = null;
    lastConnectError = null;
    setStopped(false);
    chrome.storage.local.set({ tethernetServerUrl: SERVER_URL });
    chrome.runtime.sendMessage({ type: 'ws_disconnect' }).catch(() => {});
    forgetPairing().catch(() => {}).then(() => connect());
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === 'disconnect') {
    stopConnection();
    SERVER_URL = null;
    pendingPair = null;
    lastConnectError = null;
    setStopped(false);
    chrome.storage.local.remove('tethernetServerUrl');
    forgetPairing().catch(() => {});
    updateIcon();
    sendResponse({ ok: true });
    return false;
  }

  // Popup: the Tethernet servers listening on the pairing port range.
  if (message.type === 'scan_servers') {
    self.TethernetPairing.scan(fetch.bind(self))
      .then(servers => sendResponse({ servers, pairedServerKey: pairing ? pairing.serverKey : null }))
      .catch(e => sendResponse({ servers: [], pairedServerKey: pairing ? pairing.serverKey : null, error: e.message }));
    return true;
  }

  // Popup: Pair (or Reconnect) clicked on a discovered server.
  if (message.type === 'pair') {
    const port = Number(message.port);
    if (!Number.isInteger(port) || !message.serverKey || message.code == null) {
      sendResponse({ ok: false, error: 'bad_request' });
      return false;
    }
    pendingPair = { port, serverKey: String(message.serverKey), code: String(message.code), projectName: message.projectName || null };
    SERVER_URL = null;
    lastConnectError = null;
    setStopped(false);
    chrome.storage.local.remove('tethernetServerUrl');
    connect();
    sendResponse({ ok: true });
    return false;
  }

  // Popup: Reconnect on the paired session. One attempt; no automatic retries.
  if (message.type === 'reconnect_pairing') {
    if (!pairing) { sendResponse({ ok: false, error: 'not_paired' }); return false; }
    pendingPair = null;
    SERVER_URL = null;
    lastConnectError = null;
    setStopped(false);
    connect();
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === 'forget_pairing') {
    // A manual-port connection does not depend on the pairing and stays up.
    if (!SERVER_URL) stopConnection();
    pendingPair = null;
    lastConnectError = null;
    setStopped(false);
    forgetPairing().catch(() => {}).then(() => { updateIcon(); sendResponse({ ok: true }); });
    return true;
  }

  if (message.type === 'popup_set_passive_mode') {
    setPassiveMode(!!message.enabled);
    sendResponse({ ok: true, enabled: passiveMode });
    return false;
  }

  if (message.type === 'popup_get_hints_mode') {
    sendResponse({ enabled: hintsEnabled });
    return false;
  }

  if (message.type === 'popup_set_hints_mode') {
    setHintsEnabled(message.mode === 'on');
    sendResponse({ ok: true, enabled: hintsEnabled });
    return false;
  }

  if (message.type === 'popup_get_passive_mode') {
    sendResponse({ enabled: passiveMode, count: passiveLog.length });
    return false;
  }

  if (message.type === 'popup_summarize_passive_log') {
    sendResponse(buildPassiveSummary());
    return false;
  }

  if (message.type === 'passive_interaction') {
    if (passiveMode && message.data) {
      passiveLog.push({ kind: 'interaction', ...message.data });
      if (passiveLog.length > PASSIVE_MAX) passiveLog.shift();
      chrome.runtime.sendMessage({ type: 'passive_count_changed', count: passiveLog.length }).catch(() => {});
    }
    return false;
  }
});

// --- Tab lifecycle ---

chrome.tabs.onRemoved.addListener((tabId) => {
  contentScriptTabs.delete(tabId);

  if (networkCapture.active && networkCapture.tabId === tabId) {
    stopCapture('tab_closed');
  }
});

chrome.tabs.onActivated.addListener((activeInfo) => {
  checkContentScript(activeInfo.tabId);
});

// --- Persistent download tracker ---
// Top-level listeners wake the SW on every download event and record entries in
// chrome.storage.session so wait_for_download can read them across SW restarts.
// chrome.storage.session is cleared when the browser profile session ends.

function pruneDownloadTracker(entries) {
  const cutoff = Date.now() - DL_SESSION_TTL;
  return entries.filter(e => e.recordedAt >= cutoff);
}

chrome.downloads.onCreated.addListener((item) => {
  console.log('[Tethernet] download created:', item.id, item.url, item.state);
  chrome.storage.session.get(DL_SESSION_KEY, (result) => {
    const entries = pruneDownloadTracker(result[DL_SESSION_KEY] || []);
    entries.push({ id: item.id, url: item.url, finalUrl: item.finalUrl || item.url, state: item.state, mime: item.mime || null, startTime: item.startTime, endTime: item.endTime || null, filename: item.filename || '', totalBytes: item.totalBytes || 0, fileSize: item.fileSize || item.bytesReceived || 0, error: item.error || null, recordedAt: Date.now() });
    chrome.storage.session.set({ [DL_SESSION_KEY]: entries });
  });
});

chrome.downloads.onChanged.addListener((delta) => {
  if (!delta.state) return;
  chrome.storage.session.get(DL_SESSION_KEY, (result) => {
    const entries = result[DL_SESSION_KEY] || [];
    const idx = entries.findIndex(e => e.id === delta.id);
    if (idx === -1) {
      // Not yet tracked — fetch the full item and add it
      chrome.downloads.search({ id: delta.id }, (items) => {
        if (!items || !items.length) return;
        const item = items[0];
        const pruned = pruneDownloadTracker(entries);
        pruned.push({ id: item.id, url: item.url, finalUrl: item.finalUrl || item.url, state: item.state, mime: item.mime || null, startTime: item.startTime, endTime: item.endTime || null, filename: item.filename || '', totalBytes: item.totalBytes || 0, fileSize: item.fileSize || item.bytesReceived || 0, error: item.error || null, recordedAt: Date.now() });
        chrome.storage.session.set({ [DL_SESSION_KEY]: pruned });
      });
      return;
    }
    if (delta.state) entries[idx].state = delta.state.current;
    if (delta.endTime) entries[idx].endTime = delta.endTime.current;
    if (delta.error) entries[idx].error = delta.error.current;
    if (delta.filename) entries[idx].filename = delta.filename.current;
    if (delta.fileSize) entries[idx].fileSize = delta.fileSize.current;
    if (delta.totalBytes) entries[idx].totalBytes = delta.totalBytes.current;
    entries[idx].recordedAt = Date.now();
    chrome.storage.session.set({ [DL_SESSION_KEY]: pruneDownloadTracker(entries) });
  });
});

// --- Init ---

connectionState = 'disconnected';
updateIcon();
updateRecordingIndicator();
buildRecordingIconCache();

consentReady.then(() => {
  console.log(`[Tethernet] Consent: ${consentGranted ? 'granted' : 'not granted'}`);
});

Promise.all([
  chrome.storage.local.get(['tethernetPassiveMode', 'tethernetServerUrl', 'tethernetPairing']),
  chrome.storage.session.get(['tethernetStopped', 'tethernetLastConnectError']).catch(() => ({})),
]).then(([{ tethernetPassiveMode, tethernetServerUrl, tethernetPairing }, { tethernetStopped, tethernetLastConnectError }]) => {
  if (tethernetPassiveMode) {
    setPassiveMode(true);
    console.log('[Tethernet] Passive mode restored from storage');
  }
  // A pairing wins over a manual port; pairing removes the stored port anyway.
  if (tethernetPairing && tethernetPairing.serverKey && tethernetPairing.token) {
    pairing = tethernetPairing;
  } else if (tethernetServerUrl) {
    SERVER_URL = tethernetServerUrl;
  }
  // Nothing connects on its own. A restarted worker (MV3 stops it after ~30s idle) asks the
  // offscreen document, which may still hold a live connection, to announce it again.
  if (tethernetStopped) lastConnectError = tethernetLastConnectError || null;
  updateIcon();
  chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })
    .then((contexts) => { if (contexts.length) chrome.runtime.sendMessage({ type: 'ws_announce' }).catch(() => {}); })
    .catch(() => {});
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.tethernetConsent) {
    consentGranted = !!changes.tethernetConsent.newValue;
    console.log(`[Tethernet] Consent ${consentGranted ? 'granted' : 'revoked'}`);
  }
});

chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install') {
    chrome.tabs.create({ url: chrome.runtime.getURL('onboarding/onboarding.html') });
  }
});


console.log('[Tethernet] Service worker initialized');

// Chrome keeps registered user scripts across restarts, but re-applying the stored list
// on install, update and browser start costs little and repairs any registration that
// was dropped (for example after the user toggled "Allow User Scripts" off and on).
chrome.runtime.onInstalled.addListener(() => { self.TethernetAutoScript.apply().catch(() => {}); });
chrome.runtime.onStartup.addListener(() => { self.TethernetAutoScript.apply().catch(() => {}); });
