/**
 * Element watches: "tell me when this changes", with no model in the loop.
 *
 * Loaded into the service worker with importScripts('watcher.js').
 * Exposes self.TethernetWatcher = { watchElement, getWatchStatus, cancelWatch, notify }.
 *
 * Two ways to see a change, because pages reveal change two ways:
 *
 *   passive (no intervalSec): a MutationObserver injected into the page (isolated
 *     world). Free, but only sees what the page does to itself.
 *   timer (intervalSec >= 30): a chrome.alarm re-reads the element, reloading the
 *     tab first unless reload is false. The only way to see a change that lives
 *     on the server (stock, availability, a posted transaction).
 *
 * The element is read with chrome.scripting.executeScript({ func }) in the
 * ISOLATED world. A func is serialised by reference, not evaluated from a
 * string, so neither the page CSP nor the extension CSP is in the path.
 *
 * One watch per tab. Watches live in chrome.storage.local so they survive
 * service worker restarts. Tab ids do not survive a browser restart, so on
 * startup each watch is checked against the live tabs and the dead ones are
 * ended with a recorded reason.
 */
(function () {
  const WATCH_KEY = 'tethernet_watches';
  const HISTORY_KEY = 'tethernet_watch_history';
  const NOTIF_KEY = 'tethernet_notification_tabs';
  const ALARM_PREFIX = 'tethernet-watch-';
  const MSG_FIRED = 'TETHERNET_WATCH_FIRED';

  const MODES = ['changes', 'appears', 'disappears', 'contains', 'above', 'below'];
  const NUMERIC_MODES = ['above', 'below'];
  const MIN_INTERVAL_SEC = 30; // Chrome's alarm floor is 0.5 min
  const MAX_INTERVAL_SEC = 6 * 60 * 60;
  const DEFAULT_STOP_AFTER = 200;
  const HISTORY_MAX = 20;
  const NOTIF_MAP_MAX = 100;

  // ---------------------------------------------------------------------------
  // Pure decision logic

  /**
   * The first number in the text, read the way a price or a count is written:
   * "$1,249.00" is 1249, "3 left" is 3, "Sold out" is null. Thousands separators
   * are dropped; a leading minus is kept. Mirrored inside pageWatchStart.
   */
  function firstNumber(text) {
    const m = /-?\d[\d,]*(?:\.\d+)?/.exec(String(text || ''));
    if (!m) return null;
    const n = parseFloat(m[0].replace(/,/g, ''));
    return Number.isFinite(n) ? n : null;
  }

  /** Does the reading satisfy the mode's condition? `changes` compares to baseline. */
  function conditionMet(watch, reading) {
    switch (watch.mode) {
      case 'appears': return !!reading.present;
      case 'disappears': return !reading.present;
      case 'contains':
        return reading.text.toLowerCase().includes(String(watch.value == null ? '' : watch.value).toLowerCase());
      case 'above': { const n = firstNumber(reading.text); return n !== null && n > Number(watch.value); }
      case 'below': { const n = firstNumber(reading.text); return n !== null && n < Number(watch.value); }
      case 'changes': return reading.text !== watch.baseline;
      default: return false;
    }
  }

  /**
   * Should this reading fire? `changes` fires whenever the text differs from the
   * baseline. Every other mode fires on the transition from not-met to met, so a
   * repeating watch whose condition stays true does not fire on every check.
   */
  function decide(watch, reading) {
    const met = conditionMet(watch, reading);
    if (watch.mode === 'changes') return { fire: met, met };
    return { fire: met && !watch.wasMet, met };
  }

  function squash(text, n) {
    return String(text || '').replace(/\s+/g, ' ').trim().slice(0, n);
  }

  /** What the notification says: what the watch saw, not just that it fired. */
  function fireText(watch, reading) {
    const seen = squash(reading.text, 120);
    switch (watch.mode) {
      case 'appears': return `appeared: ${seen}`;
      case 'disappears': return 'is gone';
      case 'contains': return `now contains "${watch.value}": ${seen}`;
      case 'above': return `is above ${watch.value}: ${seen}`;
      case 'below': return `is below ${watch.value}: ${seen}`;
      default: return `changed: ${seen}`;
    }
  }

  function clampInterval(intervalSec) {
    const n = Number(intervalSec);
    if (!n || n <= 0) return 0;
    return Math.min(MAX_INTERVAL_SEC, Math.max(MIN_INTERVAL_SEC, Math.round(n)));
  }

  /** Throws on bad params; returns the normalised ones. */
  function validateParams(params) {
    const p = params || {};
    const tabId = Number(p.tabId);
    if (!Number.isInteger(tabId)) throw new Error('watch_element needs a tabId.');
    if (typeof p.selector !== 'string' || !p.selector) throw new Error('watch_element needs a selector.');
    if (!MODES.includes(p.mode)) throw new Error(`mode must be one of: ${MODES.join(', ')}.`);
    if (p.mode === 'contains' && (p.value == null || p.value === '')) {
      throw new Error('mode "contains" needs the text to look for in `value`.');
    }
    if (NUMERIC_MODES.includes(p.mode) &&
        (p.value == null || p.value === '' || !Number.isFinite(Number(p.value)))) {
      throw new Error(`mode "${p.mode}" needs a number in \`value\` to compare against.`);
    }
    return {
      tabId,
      selector: p.selector,
      mode: p.mode,
      value: p.value == null || p.value === '' ? null : String(p.value),
      intervalSec: clampInterval(p.intervalSec),
      reload: p.reload !== false,
      repeat: p.repeat === true,
      stopAfter: Math.max(1, Math.floor(Number(p.stopAfter)) || DEFAULT_STOP_AFTER),
      label: typeof p.label === 'string' && p.label ? p.label : null
    };
  }

  // ---------------------------------------------------------------------------
  // Storage. Mutations are serialised: alarm ticks, page messages and tool calls
  // can all arrive together, and a read-modify-write of one map must not interleave.

  let chain = Promise.resolve();
  function locked(fn) {
    const run = chain.then(() => fn());
    chain = run.catch(() => {});
    return run;
  }

  async function readAll() {
    const data = await chrome.storage.local.get(WATCH_KEY);
    return data[WATCH_KEY] || {};
  }

  async function getWatch(tabId) {
    return (await readAll())[tabId] || null;
  }

  /** Apply `fn(all)` to the stored map and write it back. */
  function mutate(fn) {
    return locked(async () => {
      const all = await readAll();
      const out = fn(all);
      await chrome.storage.local.set({ [WATCH_KEY]: all });
      return out;
    });
  }

  /** Patch a watch only if it still exists, so a cancelled watch is not resurrected. */
  function updateWatch(tabId, patcher) {
    return mutate(all => {
      const w = all[tabId];
      if (!w) return null;
      patcher(w);
      return w;
    });
  }

  function recordHistory(entry) {
    return locked(async () => {
      const data = await chrome.storage.local.get(HISTORY_KEY);
      const list = data[HISTORY_KEY] || [];
      list.unshift(entry);
      await chrome.storage.local.set({ [HISTORY_KEY]: list.slice(0, HISTORY_MAX) });
    });
  }

  async function readHistory() {
    const data = await chrome.storage.local.get(HISTORY_KEY);
    return data[HISTORY_KEY] || [];
  }

  function alarmName(tabId) { return ALARM_PREFIX + tabId; }

  /** End a watch for a stated reason: drop it, clear its alarm and page observer, keep a record. */
  async function endWatch(tabId, reason) {
    const removed = await mutate(all => {
      const w = all[tabId] || null;
      delete all[tabId];
      return w;
    });
    await chrome.alarms.clear(alarmName(tabId)).catch(() => {});
    await pageStop(tabId);
    if (removed) {
      await recordHistory({
        tabId,
        selector: removed.selector,
        mode: removed.mode,
        label: removed.label,
        reason,
        checks: removed.checks,
        fired: removed.fired || 0,
        endedAt: new Date().toISOString()
      });
    }
    return removed;
  }

  // ---------------------------------------------------------------------------
  // In-page functions. These are serialised into the page by executeScript, so
  // they must not reference anything outside their own body.

  function pageRead(selector) {
    try {
      const els = Array.from(document.querySelectorAll(selector));
      return {
        present: els.length > 0,
        text: els.map(el => (el.innerText || el.textContent || '').trim()).filter(Boolean).join('\n').trim()
      };
    } catch (e) {
      return { error: String(e && e.message || e) };
    }
  }

  function pageWatchStart(a) {
    const KEY = '__tethernetWatch';
    try {
      if (window[KEY] && window[KEY].observer) window[KEY].observer.disconnect();
    } catch (_) { /* nothing to disconnect */ }

    function read() {
      const els = Array.from(document.querySelectorAll(a.selector));
      return {
        present: els.length > 0,
        text: els.map(el => (el.innerText || el.textContent || '').trim()).filter(Boolean).join('\n').trim()
      };
    }
    // Mirrors firstNumber() in watcher.js.
    function num(text) {
      const m = /-?\d[\d,]*(?:\.\d+)?/.exec(String(text || ''));
      if (!m) return null;
      const n = parseFloat(m[0].replace(/,/g, ''));
      return Number.isFinite(n) ? n : null;
    }
    function met(r) {
      switch (a.mode) {
        case 'appears': return r.present;
        case 'disappears': return !r.present;
        case 'contains': return r.text.toLowerCase().includes(String(a.value == null ? '' : a.value).toLowerCase());
        case 'above': { const n = num(r.text); return n !== null && n > Number(a.value); }
        case 'below': { const n = num(r.text); return n !== null && n < Number(a.value); }
        default: return r.text !== a.baseline;
      }
    }

    const st = { observer: null, timer: null, wasMet: !!a.wasMet };
    window[KEY] = st;

    // Coalesced: one render can produce hundreds of mutation records and the
    // answer to all of them is one read.
    function check() {
      st.timer = null;
      if (window[KEY] !== st) return;
      const r = read();
      const m = met(r);
      const was = st.wasMet;
      st.wasMet = m;
      if (!m || (a.mode !== 'changes' && was)) return;
      st.observer.disconnect();
      window[KEY] = null;
      try {
        const p = chrome.runtime.sendMessage({ type: 'TETHERNET_WATCH_FIRED', text: r.text, present: r.present });
        if (p && p.catch) p.catch(() => {});
      } catch (_) { /* extension reloaded */ }
    }

    st.observer = new MutationObserver(() => {
      if (st.timer === null) st.timer = setTimeout(check, 250);
    });
    st.observer.observe(document.documentElement, {
      childList: true, subtree: true, characterData: true, attributes: true
    });
    return { armed: true };
  }

  function pageWatchStop() {
    const KEY = '__tethernetWatch';
    try {
      if (window[KEY] && window[KEY].observer) window[KEY].observer.disconnect();
      window[KEY] = null;
    } catch (_) { /* nothing armed */ }
    return { stopped: true };
  }

  // ---------------------------------------------------------------------------
  // Talking to the page

  async function readElement(tabId, selector) {
    const res = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'ISOLATED',
      func: pageRead,
      args: [selector]
    });
    const out = res && res[0] && res[0].result;
    if (!out) throw new Error('The page returned no reading.');
    if (out.error) throw new Error(`Invalid selector "${selector}": ${out.error}`);
    return { present: !!out.present, text: String(out.text || '').trim() };
  }

  async function pageArm(watch) {
    await chrome.scripting.executeScript({
      target: { tabId: watch.tabId },
      world: 'ISOLATED',
      func: pageWatchStart,
      args: [{
        selector: watch.selector,
        mode: watch.mode,
        value: watch.value,
        baseline: watch.baseline,
        wasMet: !!watch.wasMet
      }]
    });
  }

  async function pageStop(tabId) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        world: 'ISOLATED',
        func: pageWatchStop
      });
    } catch (_) { /* tab gone or page not scriptable */ }
  }

  // ---------------------------------------------------------------------------
  // Notifications

  async function rememberNotificationTab(id, tabId) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    const area = chrome.storage.session || chrome.storage.local;
    const data = await area.get(NOTIF_KEY);
    const map = data[NOTIF_KEY] || {};
    map[id] = { tabId, windowId: tab ? tab.windowId : null };
    const keys = Object.keys(map);
    for (const k of keys.slice(0, Math.max(0, keys.length - NOTIF_MAP_MAX))) delete map[k];
    await area.set({ [NOTIF_KEY]: map });
  }

  async function takeNotificationTab(id) {
    const area = chrome.storage.session || chrome.storage.local;
    const data = await area.get(NOTIF_KEY);
    const map = data[NOTIF_KEY] || {};
    const entry = map[id] || null;
    if (entry) {
      delete map[id];
      await area.set({ [NOTIF_KEY]: map });
    }
    return entry;
  }

  async function raise({ title, message, tabId }) {
    const id = 'tethernet-notif-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    try {
      await chrome.notifications.create(id, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
        title: String(title || 'Tethernet').slice(0, 100),
        message: String(message || '').slice(0, 250),
        priority: 2,
        requireInteraction: true
      });
      if (Number.isInteger(tabId)) await rememberNotificationTab(id, tabId);
      return { shown: true };
    } catch (err) {
      return { shown: false, reason: err && err.message };
    }
  }

  async function onNotificationClicked(id) {
    const entry = await takeNotificationTab(id);
    if (entry) {
      const tab = await chrome.tabs.get(entry.tabId).catch(() => null);
      if (tab) {
        await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
        await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      }
    }
    await chrome.notifications.clear(id).catch(() => {});
  }

  // ---------------------------------------------------------------------------
  // Handling a reading

  /**
   * Apply one reading to a watch: count it, decide, notify, and either end the
   * watch (one-shot, stopAfter) or carry on (repeat).
   */
  async function handleReading(tabId, reading, source) {
    const before = await getWatch(tabId);
    if (!before) return;
    const d = decide(before, reading);
    const checks = (before.checks || 0) + 1;
    const exhausted = checks >= before.stopAfter;
    const ends = d.fire && !before.repeat;

    const after = await updateWatch(tabId, w => {
      w.checks = checks;
      w.lastSeen = squash(reading.text, 200);
      w.lastCheckAt = Date.now();
      w.lastError = null;
      w.wasMet = d.met;
      if (d.fire) {
        w.fired = (w.fired || 0) + 1;
        w.lastFiredAt = Date.now();
        if (w.mode === 'changes') w.baseline = reading.text;
      }
    });
    if (!after) return;

    if (d.fire) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (ends) await endWatch(tabId, 'fired');
      await raise({
        title: after.label || after.selector,
        message: `${after.label ? after.selector + ' ' : ''}${fireText(after, reading)}`,
        tabId: tab ? tabId : undefined
      });
      if (ends) return;
      // Repeating: a passive observer disarms itself on firing; re-arm it from the new state.
      if (!after.intervalSec) await pageArm(after).catch(() => {});
    }
    if (exhausted) await endWatch(tabId, `stopAfter reached (${before.stopAfter} checks)`);
    void source;
  }

  function waitForLoad(tabId, ms) {
    return new Promise(resolve => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        chrome.tabs.onUpdated.removeListener(onUpdated);
        resolve();
      };
      function onUpdated(id, info) {
        if (id === tabId && info.status === 'complete') finish();
      }
      chrome.tabs.onUpdated.addListener(onUpdated);
      setTimeout(finish, ms || 15000);
    });
  }

  async function runCheck(tabId) {
    const watch = await getWatch(tabId);
    if (!watch || !watch.intervalSec) return;

    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) { await endWatch(tabId, 'tab closed'); return; }

    if (watch.reload) {
      await chrome.tabs.reload(tabId).catch(() => {});
      await waitForLoad(tabId);
    }

    let reading;
    try {
      reading = await readElement(tabId, watch.selector);
    } catch (err) {
      // A slow or briefly broken page is not worth a notification. Count it,
      // record it, and let stopAfter end the watch if it never recovers.
      const checks = (watch.checks || 0) + 1;
      await updateWatch(tabId, w => { w.checks = checks; w.lastError = err.message; w.lastCheckAt = Date.now(); });
      if (checks >= watch.stopAfter) await endWatch(tabId, `stopAfter reached (${watch.stopAfter} checks); last error: ${err.message}`);
      return;
    }
    await handleReading(tabId, reading, 'timer');
  }

  async function createAlarm(watch) {
    const minutes = watch.intervalSec / 60;
    await chrome.alarms.create(alarmName(watch.tabId), { periodInMinutes: minutes, delayInMinutes: minutes });
  }

  // ---------------------------------------------------------------------------
  // Public entry points

  async function watchElement(params) {
    const p = validateParams(params);
    const tab = await chrome.tabs.get(p.tabId).catch(() => null);
    if (!tab) throw new Error(`Tab ${p.tabId} does not exist.`);

    const existing = await getWatch(p.tabId);
    if (existing) {
      throw new Error(
        `Tab ${p.tabId} is already watching ${existing.selector}. Cancel it with cancel_watch first; one watch per tab.`
      );
    }

    // Read once now. It proves the selector matches on the page the user sees,
    // and it is the baseline `changes` compares against.
    const reading = await readElement(p.tabId, p.selector);
    if (!reading.present && p.mode !== 'appears') {
      throw new Error(`"${p.selector}" matches nothing on this page right now. Verify the selector, or use mode "appears".`);
    }
    if (NUMERIC_MODES.includes(p.mode) && firstNumber(reading.text) === null) {
      throw new Error(
        `"${p.selector}" has no number in it right now (reads: ${squash(reading.text, 120)}). ` +
        'A numeric watch needs a selector whose text contains the figure.'
      );
    }
    // Already true: arming would fire on the next unrelated change and read as a
    // correct answer. Refuse and report what it reads now.
    if (p.mode !== 'changes' && conditionMet({ mode: p.mode, value: p.value }, reading)) {
      throw new Error(`That is already true on this page; no watch needed. "${p.selector}" currently reads: ${squash(reading.text, 200)}`);
    }

    const watch = {
      tabId: p.tabId,
      selector: p.selector,
      mode: p.mode,
      value: p.value,
      label: p.label,
      intervalSec: p.intervalSec,
      reload: p.intervalSec ? p.reload : false,
      repeat: p.repeat,
      stopAfter: p.stopAfter,
      baseline: reading.text,
      wasMet: false,
      checks: 0,
      fired: 0,
      lastSeen: squash(reading.text, 200),
      lastError: null,
      url: tab.url || null,
      navigatedAway: false,
      currentUrl: tab.url || null,
      startedAt: Date.now()
    };

    // Insert only if the tab is still free; a concurrent call may have taken it.
    const taken = await mutate(all => {
      if (all[watch.tabId]) return true;
      all[watch.tabId] = watch;
      return false;
    });
    if (taken) throw new Error(`Tab ${p.tabId} is already being watched. Cancel it with cancel_watch first.`);

    try {
      if (watch.intervalSec) await createAlarm(watch);
      else await pageArm(watch);
    } catch (err) {
      await endWatch(watch.tabId, `could not arm: ${err.message}`);
      throw new Error(`Could not arm the watch on tab ${p.tabId}: ${err.message}`);
    }

    return {
      watching: watch.selector,
      tabId: watch.tabId,
      mode: watch.mode,
      value: watch.value,
      method: watch.intervalSec
        ? `timer every ${watch.intervalSec}s${watch.reload ? ', reloading the tab each check' : ', no reload'}`
        : 'passive MutationObserver, sees only changes the page makes to itself',
      intervalSec: watch.intervalSec,
      repeat: watch.repeat,
      stopAfter: watch.stopAfter,
      reading: watch.lastSeen,
      notifies: 'OS notification; clicking it focuses the tab',
      stops: watch.repeat
        ? 'after stopAfter checks, when the tab closes, or on cancel_watch'
        : 'on the first fire, after stopAfter checks, when the tab closes, or on cancel_watch'
    };
  }

  function describe(w) {
    return {
      tabId: w.tabId,
      selector: w.selector,
      mode: w.mode,
      value: w.value,
      label: w.label,
      intervalSec: w.intervalSec,
      reload: w.reload,
      repeat: w.repeat,
      checks: w.checks,
      fired: w.fired || 0,
      stopAfter: w.stopAfter,
      lastSeen: w.lastSeen,
      lastError: w.lastError || null,
      lastCheckAt: w.lastCheckAt ? new Date(w.lastCheckAt).toISOString() : null,
      lastFiredAt: w.lastFiredAt ? new Date(w.lastFiredAt).toISOString() : null,
      armedUrl: w.url,
      currentUrl: w.currentUrl,
      navigatedAway: !!w.navigatedAway,
      startedAt: new Date(w.startedAt).toISOString()
    };
  }

  async function getWatchStatus(params) {
    const p = params || {};
    const all = await readAll();
    const history = await readHistory();
    if (p.all) {
      const out = [];
      for (const w of Object.values(all)) {
        const tab = await chrome.tabs.get(w.tabId).catch(() => null);
        out.push({ ...describe(w), url: tab ? tab.url : null, title: tab ? tab.title : null });
      }
      return { count: out.length, watches: out, recentlyEnded: history };
    }
    const tabId = Number(p.tabId);
    if (!Number.isInteger(tabId)) throw new Error('get_watch_status needs a tabId, or all: true.');
    const w = all[tabId];
    if (w) return { active: true, ...describe(w) };
    return { active: false, lastEnded: history.find(h => h.tabId === tabId) || null };
  }

  async function cancelWatch(params) {
    const tabId = Number((params || {}).tabId);
    if (!Number.isInteger(tabId)) throw new Error('cancel_watch needs a tabId.');
    const removed = await endWatch(tabId, 'cancelled');
    if (!removed) return { cancelled: false, reason: `nothing was watching tab ${tabId}` };
    return { cancelled: true, tabId, selector: removed.selector, checks: removed.checks, fired: removed.fired || 0 };
  }

  async function notify(params) {
    const p = params || {};
    if (typeof p.message !== 'string' || !p.message) throw new Error('notify needs a message.');
    const tabId = Number.isInteger(Number(p.tabId)) && p.tabId != null ? Number(p.tabId) : undefined;
    return raise({ title: p.title || 'Tethernet', message: p.message, tabId });
  }

  // ---------------------------------------------------------------------------
  // Recovery: alarms are cleared by a browser restart and tab ids do not survive
  // it, so reconcile the stored watches with what actually exists.

  async function reconcile(restart) {
    const all = await readAll();
    for (const w of Object.values(all)) {
      const tab = await chrome.tabs.get(w.tabId).catch(() => null);
      if (!tab) { await endWatch(w.tabId, 'tab closed'); continue; }
      if (w.intervalSec) {
        const existing = await chrome.alarms.get(alarmName(w.tabId));
        if (!existing) await createAlarm(w);
      } else if (restart) {
        await pageArm(w).catch(() => {});
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Listeners, registered synchronously at load so an event that wakes the
  // worker is delivered.

  chrome.alarms.onAlarm.addListener(alarm => {
    const m = /^tethernet-watch-(\d+)$/.exec((alarm && alarm.name) || '');
    if (m) runCheck(Number(m[1])).catch(err => console.warn('[Watch] check failed:', err && err.message));
  });

  chrome.tabs.onRemoved.addListener(tabId => {
    getWatch(tabId).then(w => { if (w) return endWatch(tabId, 'tab closed'); }).catch(() => {});
  });

  // Navigation: the page observer dies with the document, so a passive watch is
  // re-armed after each load. Moving to another page is recorded on the watch
  // and the watch keeps going, as Porthole does.
  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.status !== 'complete' && !changeInfo.url) return;
    getWatch(tabId).then(async w => {
      if (!w) return;
      const url = (tab && tab.url) || changeInfo.url || w.currentUrl;
      let away = w.navigatedAway;
      try {
        const a = new URL(w.url), b = new URL(url);
        away = a.origin !== b.origin || a.pathname !== b.pathname;
      } catch (_) { /* unparsable url: leave as is */ }
      if (url !== w.currentUrl || away !== w.navigatedAway) {
        await updateWatch(tabId, x => { x.currentUrl = url; x.navigatedAway = away; });
      }
      if (changeInfo.status === 'complete' && !w.intervalSec) {
        await pageArm({ ...w, currentUrl: url }).catch(() => {});
      }
    }).catch(() => {});
  });

  // A passive hit is reported by the page; the decision to fire stays here.
  chrome.runtime.onMessage.addListener((message, sender) => {
    if (!message || message.type !== MSG_FIRED) return;
    const tabId = sender && sender.tab && sender.tab.id;
    if (typeof tabId !== 'number') return;
    getWatch(tabId).then(w => {
      if (!w || w.intervalSec) return;
      return handleReading(tabId, { present: !!message.present, text: String(message.text || '') }, 'passive');
    }).catch(err => console.warn('[Watch] passive handling failed:', err && err.message));
  });

  chrome.notifications.onClicked.addListener(id => { onNotificationClicked(id).catch(() => {}); });
  chrome.notifications.onClosed.addListener(id => { takeNotificationTab(id).catch(() => {}); });

  if (chrome.runtime.onStartup) chrome.runtime.onStartup.addListener(() => { reconcile(true).catch(() => {}); });
  reconcile(false).catch(() => {});

  self.TethernetWatcher = {
    watchElement,
    getWatchStatus,
    cancelWatch,
    notify,
    _internals: {
      firstNumber,
      conditionMet,
      decide,
      fireText,
      clampInterval,
      validateParams,
      pageWatchStart,
      MODES,
      MIN_INTERVAL_SEC,
      DEFAULT_STOP_AFTER
    }
  };
})();
