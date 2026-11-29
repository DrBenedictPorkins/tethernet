/**
 * Tethernet Popup Script
 */

const $ = (id) => document.getElementById(id);

const consentRequired = $('consent-required');
const mainUI = $('main-ui');

function showConsentRequired() {
  consentRequired.classList.remove('hidden');
  mainUI.classList.add('hidden');
}

function showMainUI() {
  consentRequired.classList.add('hidden');
  mainUI.classList.remove('hidden');
}

chrome.storage.local.get('tethernetConsent').then(({ tethernetConsent }) => {
  if (tethernetConsent) {
    showMainUI();
    initMainUI();
  } else {
    showConsentRequired();
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.tethernetConsent) {
    if (changes.tethernetConsent.newValue) {
      showMainUI();
      initMainUI();
    } else {
      showConsentRequired();
    }
  }
});

$('open-onboarding').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('onboarding/onboarding.html') });
  window.close();
});

$('revoke-consent-btn').addEventListener('click', async () => {
  await chrome.storage.local.remove('tethernetConsent');
  chrome.runtime.sendMessage({ type: 'disconnect' }).catch(() => {});
  showConsentRequired();
});

let mainUIInitialized = false;

function initMainUI() {
  if (mainUIInitialized) return;
  mainUIInitialized = true;

  $('version').textContent = 'v' + chrome.runtime.getManifest().version;

  const RECEIVE_MS = 350;   // how long "received" shows before "executing"
  const RETURN_MS = 700;    // how long "returning" shows before "idle"

  let connectionState = 'disconnected';
  let connectedAt = null;
  let currentTabId = null;
  let tabSite = null;      // hostname of the tab the popup opened on, when it is a website
  let activity = null;
  let phase = 'idle';
  let phaseTimer = null;
  // Pairing (docs/plans/pairing.qmd)
  let lostName = null;            // project of the session whose connection was lost
  let lastConnectError = null;    // { code, reason }
  let pairing = null;             // { serverKey, projectName } of the stored pairing
  let pairingWith = null;         // { serverKey, projectName } while a Pair click is in flight
  let servers = null;             // Tethernet servers from the last scan; null before the first
  let pairedServerKey = null;
  let manualOpen = false;         // "Enter a port instead" clicked
  let scanning = false;

  const PROTECTED_URL_PATTERNS = [
    /^about:/,
    /^chrome:/,
    /^chrome-extension:/,
    // Both Web Store domains: the current one, and the legacy chrome.google.com/webstore
    // path that Chrome still blocks content scripts on. Missing the legacy form made the
    // popup say "Reload Needed" on a page no reload could ever fix.
    /^https?:\/\/chromewebstore\.google\.com/,
    /^https?:\/\/chrome\.google\.com\/webstore/,
    /^file:\/\//,
    /^data:/,
    /^view-source:/
  ];

  function formatDuration(ms) {
    const s = Math.floor(ms / 1000);
    const m = Math.floor(s / 60);
    const h = Math.floor(m / 60);
    if (h > 0) return `${h}h ${m % 60}m`;
    if (m > 0) return `${m}m`;
    return `${s}s`;
  }

  function formatMs(ms) {
    if (ms == null) return '';
    return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
  }

  function shortDomain(d) {
    if (!d) return '—';
    const parts = d.split('.');
    return parts.length > 2 ? parts.slice(-2).join('.') : d;
  }

  // --- connection ---

  function renderConnection() {
    const conn = $('conn');
    conn.className = 'conn ' + (connectionState === 'connected' ? '' : connectionState === 'connecting' ? 'connecting' : 'off');
    $('conn-text').textContent = connectionState === 'connected'
      ? `Connected${connectedAt ? ' · ' + formatDuration(Date.now() - connectedAt) : ''}`
      : connectionState === 'connecting' ? 'Connecting' : lastConnectError && lastConnectError.lost ? 'Connection lost' : 'Disconnected';
    $('disconnect-btn').classList.toggle('hidden', connectionState !== 'connected');
    const form = $('connect-form');
    const wasHidden = form.classList.contains('hidden');
    form.classList.toggle('hidden', !(manualOpen && connectionState !== 'connected'));
    // Ready for a paste the moment the port form is revealed.
    if (wasHidden && !form.classList.contains('hidden')) $('server-hostport').focus();
    $('connect-btn').textContent = connectionState === 'connecting' && !pairingWith ? 'Connecting…' : 'Connect';
    renderServers();
    // Without a session the site and stats are history, not live state.
    const live = connectionState === 'connected';
    $('site-sec').classList.toggle('stale', !live);
    $('stats-sec').classList.toggle('stale', !live);
    renderSiteLabel();
    $('stats-label').textContent = live ? 'This session' : 'Last session';
    renderPipe();
  }

  function renderSession(session) {
    const who = $('who');
    if (!session || connectionState !== 'connected') { who.classList.add('hidden'); return; }
    const b = document.createElement('b');
    b.textContent = session.clientType || 'Claude Code';
    const mono = document.createElement('span');
    mono.className = 'mono';
    mono.textContent = `port ${session.port} · pid ${session.pid}`;
    who.replaceChildren('Talking to ', b, ` · ${session.projectName || ''}`, mono);
    who.title = session.cwd || '';
    who.classList.remove('hidden');
  }

  // Accepts what people paste: 64226, localhost:64226, or ws://localhost:64226/extension.
  function parseHostport(raw) {
    const v = raw.trim().replace(/^wss?:\/\//, '').replace(/\/.*$/, '');
    if (/^\d{2,5}$/.test(v)) return `localhost:${v}`;
    const m = /^([a-z0-9.-]+|\[[0-9a-f:]+\]):(\d{2,5})$/i.exec(v);
    return m ? `${m[1]}:${m[2]}` : null;
  }

  function applyState(st) {
    connectionState = st.connectionState;
    connectedAt = st.connectedAt;
    lostName = st.lostName || null;
    lastConnectError = st.lastConnectError || null;
    pairing = st.pairing || null;
    pairingWith = st.pairingWith || null;
    if (pairing) pairedServerKey = pairing.serverKey;
    if (connectionState === 'disconnected') scan();
  }

  // --- pairing: discovered sessions ---

  function serverKeyOf(list) {
    return JSON.stringify((list || []).map(x => [x.serverKey, x.port, x.pid, x.code, x.projectName]));
  }

  function serverRow(srv) {
    const row = document.createElement('div');
    row.className = 'srv';
    row.title = srv.cwd || '';
    const nm = document.createElement('div');
    nm.className = 'nm';
    const b = document.createElement('b');
    b.textContent = srv.projectName || srv.clientType || 'Claude Code';
    const sub = document.createElement('span');
    sub.className = 'mono';
    sub.textContent = `pid ${srv.pid} · port ${srv.port}`;
    nm.append(b, sub);
    const code = document.createElement('span');
    code.className = 'code';
    code.textContent = srv.code || '';
    code.title = 'Pairing code. It should match the one Claude shows.';
    const btn = document.createElement('button');
    btn.className = 'primary small';
    btn.textContent = pairedServerKey && srv.serverKey === pairedServerKey ? 'Reconnect' : 'Pair';
    btn.disabled = connectionState === 'connecting';
    btn.addEventListener('click', () => {
      const resume = pairedServerKey && srv.serverKey === pairedServerKey;
      pairingWith = { serverKey: srv.serverKey, projectName: srv.projectName || null };
      lastConnectError = null;
      connectionState = 'connecting';
      // Reconnect resumes the saved pairing with its token; Pair uses the code.
      chrome.runtime.sendMessage(resume ? { type: 'reconnect_pairing' } : {
        type: 'pair', port: srv.port, serverKey: srv.serverKey, code: srv.code, projectName: srv.projectName || null,
      }).catch(() => {});
      renderConnection();
    });
    row.append(nm, code, btn);
    return row;
  }

  let renderedServers = null;

  function renderServers() {
    const box = $('servers');
    const off = connectionState !== 'connected';
    box.classList.toggle('hidden', !off);
    if (!off) return;
    // Waiting for the paired session: the list is not needed, the offscreen document
    // finds the session by itself when it starts.
    const list = servers || [];
    const key = serverKeyOf(list) + (connectionState === 'connecting') + pairedServerKey;
    if (key !== renderedServers) {
      renderedServers = key;
      $('server-list').replaceChildren(...list.map(serverRow));
    }
    const err = $('conn-error');
    err.textContent = lastConnectError ? lastConnectError.reason : '';
    err.classList.toggle('hidden', !lastConnectError || lastConnectError.lost || connectionState === 'connecting');
    $('forget-btn').classList.toggle('hidden', !pairing);
    $('manual-link').classList.toggle('hidden', manualOpen);
  }

  async function scan() {
    if (scanning) return;
    scanning = true;
    try {
      const r = await chrome.runtime.sendMessage({ type: 'scan_servers' });
      if (r) {
        servers = (r.servers || []).filter(x => x.kind === 'tethernet');
        pairedServerKey = r.pairedServerKey || null;
      }
    } catch (_) {
      // The worker answers on its next wake; the 3 s timer asks again.
    } finally {
      scanning = false;
    }
    renderConnection();
  }

  // Scan on open (from get_state) and every 3 s while open and disconnected.
  setInterval(() => {
    if (connectionState === 'disconnected') scan();
  }, 3000);

  $('manual-link').addEventListener('click', () => {
    manualOpen = true;
    renderConnection();
  });

  $('forget-btn').addEventListener('click', () => {
    pairing = null;
    pairedServerKey = null;
    chrome.runtime.sendMessage({ type: 'forget_pairing' }).catch(() => {});
    renderConnection();
    scan();
  });

  function doConnect() {
    const input = $('server-hostport');
    const hostport = parseHostport(input.value);
    if (!hostport) {
      if (input.value.trim()) input.classList.add('bad');
      return;
    }
    input.classList.remove('bad');
    const serverUrl = `ws://${hostport}/extension`;
    chrome.storage.local.set({ tethernetServerUrl: serverUrl });
    chrome.runtime.sendMessage({ type: 'reconnect', serverUrl }).catch(() => {});
    connectionState = 'connecting';
    renderConnection();
  }

  $('connect-btn').addEventListener('click', doConnect);
  $('server-hostport').addEventListener('keydown', (e) => { if (e.key === 'Enter') doConnect(); });
  $('disconnect-btn').addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'disconnect' }).catch(() => {});
  });

  // --- pipeline ---

  function setPhase(p) {
    phase = p;
    renderPipe();
  }

  function renderPipe() {
    const pipe = $('pipe');
    const off = connectionState !== 'connected';
    const a = activity;
    const cur = a && a.current;
    const last = a && a.log && a.log[0];
    let st, what = '', where = '', t = '';
    let state = off ? 'off' : phase;

    if (off) {
      if (connectionState === 'connecting' && pairingWith) {
        st = 'Pairing';
        what = `Pairing with ${pairingWith.projectName || 'Claude Code'}`;
      } else if (connectionState === 'connecting') {
        st = 'Connecting';
        what = 'Reaching Claude Code';
      } else if (lastConnectError && lastConnectError.lost) {
        st = 'Connection lost';
        what = `Lost ${lostName || 'Claude Code'}`;
        where = servers && servers.some(x => x.serverKey === pairedServerKey)
          ? 'Click Reconnect' : 'Run /tethernet:pair in Claude Code, then Reconnect';
      } else if (servers && servers.length) {
        st = 'Not connected';
        what = 'Pair with a Claude Code session';
        where = 'Its code should match the one Claude shows';
      } else if (servers) {
        st = 'Not connected';
        what = 'No Claude Code session found';
        where = 'Run /tethernet:pair in Claude Code';
      } else {
        st = 'Not connected';
        what = 'Looking for Claude Code sessions';
      }
    } else if ((phase === 'receiving' || phase === 'executing') && cur) {
      st = phase === 'receiving' ? 'Received' : 'Executing';
      what = cur.action;
      where = phase === 'receiving' ? 'from Claude' : (cur.domain ? `on ${cur.domain}` : '');
      t = formatMs(Date.now() - cur.startedAt);
      if (a.inflight > 1) where += ` · ${a.inflight} running`;
    } else if (phase === 'returning' && last) {
      st = 'Returning';
      what = last.action;
      where = 'result to Claude';
      t = formatMs(last.ms);
    } else if (phase === 'error' && last && !last.ok) {
      st = 'Failed';
      what = last.action;
      where = last.error || '';
      t = formatMs(last.ms);
    } else {
      state = 'idle';
      st = 'Idle';
      if (last) {
        what = `last: ${last.action}`;
        where = `finished ${formatDuration(Date.now() - (a.lastEndAt || Date.now()))} ago · ${last.ok ? 'ok' : 'failed'}`;
      } else {
        what = 'Waiting for commands';
      }
    }
    pipe.dataset.state = state;
    $('st').textContent = st;
    $('what').textContent = what;
    $('where').textContent = where;
    $('where').title = where;
    $('elapsed').textContent = t;
  }

  // --- site and stats ---

  // The tab's site when the popup opened on one; otherwise the last site Claude worked on.
  function shownSite() {
    return tabSite || (activity && activity.site) || null;
  }

  function renderSiteLabel() {
    $('site-label').textContent = tabSite ? 'This site'
      : connectionState === 'connected' ? 'Working on' : 'Last worked on';
  }

  function renderActivity(prev) {
    const a = activity;
    if (!a) return;

    const siteSec = $('site-sec');
    const site = shownSite();
    renderSiteLabel();
    if (site) {
      const info = (a.sites && a.sites[site]) || (site === a.site ? a.siteInfo : null);
      $('site-name').textContent = site;
      $('site-tile').textContent = site[0] || '?';
      const chips = [];
      if (info) {
        chips.push({ n: info.specs, text: `${info.specs} spec${info.specs === 1 ? '' : 's'}`, section: 'specs' });
        chips.push({ n: info.scripts, text: `${info.scripts} script${info.scripts === 1 ? '' : 's'}`, section: 'scripts' });
      }
      // A non-zero count opens the overview page at this site's specs or scripts.
      const clickable = connectionState === 'connected';
      $('site-chips').replaceChildren(...chips.map(({ n, text, section }) => {
        if (!n || !clickable) {
          const c = document.createElement('span'); c.className = 'chip'; c.textContent = text; return c;
        }
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'chip link-chip';
        b.textContent = text;
        b.title = `Show ${site} ${section} on the overview page`;
        b.addEventListener('click', () => {
          chrome.runtime.sendMessage({ type: 'popup_open_overview', domain: site, section })
            .then(() => window.close()).catch(() => {});
        });
        return b;
      }));
      siteSec.classList.remove('hidden');
    } else {
      siteSec.classList.add('hidden');
    }

    $('stats-sec').classList.toggle('hidden', !a.commands && connectionState !== 'connected');
    $('n-cmds').textContent = a.commands;
    $('n-errs').textContent = a.errors;
    $('err-stat').classList.toggle('bad', a.errors > 0);
    const avg = $('n-avg');
    if (a.avgMs == null) avg.textContent = '—';
    else if (a.avgMs < 1000) { avg.textContent = a.avgMs; const s = document.createElement('small'); s.textContent = 'ms'; avg.append(s); }
    else { avg.textContent = (a.avgMs / 1000).toFixed(1); const s = document.createElement('small'); s.textContent = 's'; avg.append(s); }

    const log = $('log');
    if (!a.log.length) {
      const li = document.createElement('li');
      const span = document.createElement('span'); span.className = 'empty'; span.textContent = 'No commands yet this session';
      li.append(span);
      log.replaceChildren(li);
    } else {
      const newestBefore = prev && prev.log && prev.log[0] ? prev.log[0].t : null;
      log.replaceChildren(...a.log.slice(0, 4).map((e, i) => {
        const li = document.createElement('li');
        if (i === 0 && newestBefore != null && e.t !== newestBefore) li.className = 'new';
        const mark = document.createElement('span'); mark.className = e.ok ? 'ok' : 'no'; mark.textContent = e.ok ? '✓' : '✗';
        const act = document.createElement('span'); act.textContent = e.action;
        const dom = document.createElement('span'); dom.className = 'd'; dom.textContent = shortDomain(e.domain);
        const ms = document.createElement('span'); ms.className = 'ms'; ms.textContent = e.ok ? formatMs(e.ms) : 'error';
        li.title = (!e.ok && e.error ? e.error + '\n' : '') + 'Click to see what was sent and received.';
        li.className = (li.className ? li.className + ' ' : '') + 'open';
        // Opens the side panel at this command. sidePanel.open must run inside the click;
        // the id waits in session storage for the panel to pick up.
        li.addEventListener('click', () => {
          if (!e.id || windowId == null || !chrome.sidePanel) return;
          chrome.storage.session.set({ tethernetPanelEntry: { id: e.id, windowId } }).catch(() => {});
          chrome.sidePanel.open({ windowId }).then(() => window.close()).catch(() => {});
        });
        li.append(mark, act, dom, ms);
        return li;
      }));
    }
  }

  function onActivity(event, next) {
    const prev = activity;
    activity = next;
    renderActivity(prev);
    clearTimeout(phaseTimer);
    if (event === 'begin') {
      setPhase('receiving');
      phaseTimer = setTimeout(() => setPhase(activity && activity.current ? 'executing' : 'idle'), RECEIVE_MS);
    } else if (event === 'end') {
      if (next.current) { setPhase('executing'); return; }
      setPhase('returning');
      phaseTimer = setTimeout(() => setPhase('idle'), RETURN_MS);
    } else if (event === 'error') {
      setPhase(next.current ? 'executing' : 'error');
    } else {
      setPhase(next.current ? 'executing' : phase === 'error' ? 'error' : 'idle');
    }
  }

  chrome.runtime.sendMessage({ type: 'get_activity' })
    .then(a => {
      if (!a) return;
      activity = a;
      renderActivity(null);
      setPhase(a.current ? 'executing' : a.lastError ? 'error' : 'idle');
    })
    .catch(() => {});

  // Elapsed time and "ago" labels keep moving while the popup is open.
  setInterval(() => {
    if (connectionState === 'connected') renderConnection();
    else renderPipe();
  }, 250);

  // --- tab ---

  function siteOfUrl(url) {
    try {
      const u = new URL(url);
      return /^https?:$/.test(u.protocol) ? u.hostname.replace(/^www\./, '') : null;
    } catch (_) { return null; }
  }

  function isProtectedUrl(url) {
    if (!url) return true;
    return PROTECTED_URL_PATTERNS.some(pattern => pattern.test(url));
  }

  function renderTab(tab) {
    const show = !!tab && !isProtectedUrl(tab.url) && !tab.contentScriptReady;
    $('reload-notice').classList.toggle('hidden', !show);
  }

  $('reload-btn').addEventListener('click', () => {
    if (currentTabId) chrome.tabs.reload(currentTabId).then(() => window.close()).catch(() => {});
  });

  // --- auto scripts ---

  let autoDomain = null;

  function renderAutoScripts(info) {
    const row = $('auto-row');
    if (!info || !info.scripts || !info.scripts.length) { row.classList.add('hidden'); return; }
    autoDomain = info.domain;
    const n = info.scripts.length;
    $('auto-label').textContent = `${n} auto script${n === 1 ? "" : "s"} on ${info.domain}`;
    row.title = info.scripts.map(f => `${f.name}${f.description ? ': ' + f.description : ''}${f.enabled ? '' : ' (off)'}`).join('\n');
    $('auto-toggle').checked = !!info.enabled;
    row.classList.remove('hidden');
  }

  function loadAutoScripts(url) {
    chrome.runtime.sendMessage({ type: 'popup_get_auto_scripts', url }).then(renderAutoScripts).catch(() => {});
  }

  $('auto-toggle').addEventListener('change', () => {
    if (!autoDomain) return;
    chrome.runtime.sendMessage({ type: 'popup_set_auto_scripts_enabled', domain: autoDomain, enabled: $('auto-toggle').checked }).catch(() => {});
  });

  // --- toggles ---

  function updatePassiveCount(count) {
    $('passive-count').textContent = count > 0 ? String(count) : '';
    $('passive-count').classList.toggle('hidden', !(count > 0));
    $('passive-report-btn').classList.toggle('hidden', !(count > 0));
  }

  $('passive-report-btn').addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('report/report.html') });
  });

  chrome.runtime.sendMessage({ type: 'popup_get_passive_mode' })
    .then(res => { if (res) { $('passive-toggle').checked = res.enabled; updatePassiveCount(res.count); } })
    .catch(() => {});

  $('passive-toggle').addEventListener('change', () => {
    const on = $('passive-toggle').checked;
    chrome.runtime.sendMessage({ type: 'popup_set_passive_mode', enabled: on }).catch(() => {});
    if (!on) updatePassiveCount(0);
  });

  // One switch. The choice is made at install; this only reverses it.
  function renderHints(state) {
    if (state) $('hints-toggle').checked = !!state.enabled;
  }

  $('hints-toggle').addEventListener('change', () => {
    chrome.runtime.sendMessage({
      type: 'popup_set_hints_mode',
      mode: $('hints-toggle').checked ? 'on' : 'off',
    }).catch(() => {});
  });

  chrome.runtime.sendMessage({ type: 'popup_get_hints_mode' }).then(renderHints).catch(() => {});

  // User Scripts state: shown only when not 'on'. Re-read on every popup open; there is
  // no change event for the toggle. A failed or empty response shows nothing.
  function renderUserScripts(res) {
    const notice = $('userscripts-notice');
    const text = $('userscripts-text');
    const btn = $('userscripts-btn');
    const url = $('userscripts-url');
    if (!res || !res.state || res.state === 'on') { notice.classList.add('hidden'); return; }
    const major = res.chromeMajor;
    const settingsUrl = `chrome://extensions/?id=${res.extensionId}`;
    url.classList.add('hidden');
    url.textContent = '';
    if (res.state === 'old') {
      text.textContent = 'Strict-CSP sites need Chrome 135 or later.';
      btn.classList.add('hidden');
    } else if (res.state === 'off') {
      text.textContent = (major != null && major < 138)
        ? 'Strict-CSP sites need Developer mode.'
        : 'Strict-CSP sites need "Allow User Scripts".';
      btn.classList.remove('hidden');
      btn.onclick = () => {
        chrome.tabs.create({ url: settingsUrl }).catch(() => {
          btn.classList.add('hidden');
          url.textContent = settingsUrl;
          url.classList.remove('hidden');
        });
      };
    } else {
      notice.classList.add('hidden');
      return;
    }
    notice.classList.remove('hidden');
  }

  chrome.runtime.sendMessage({ type: 'get_user_scripts_state' })
    .then(renderUserScripts)
    .catch(() => renderUserScripts(null));

  // --- initial state and live updates ---

  let lastSession = null;

  chrome.runtime.sendMessage({ type: 'get_state' })
    .then(response => {
      if (!response) return;
      applyState(response);
      lastSession = response.sessionInfo;
      renderConnection();
      renderSession(lastSession);
      if (response.currentTab) {
        currentTabId = response.currentTab.id;
        tabSite = siteOfUrl(response.currentTab.url);
        if (tabSite) chrome.runtime.sendMessage({ type: 'popup_site_info', domain: tabSite }).catch(() => {});
        renderActivity(null);
        renderTab(response.currentTab);
        loadAutoScripts(response.currentTab.url);
      }
    })
    .catch(() => { connectionState = 'disconnected'; renderConnection(); });

  // sidePanel.open must run inside the click, so the window id is looked up beforehand.
  let windowId = null;
  chrome.windows.getCurrent().then(w => { windowId = w.id; }).catch(() => {});
  $('sidepanel-btn').addEventListener('click', () => {
    if (windowId == null || !chrome.sidePanel) return;
    chrome.sidePanel.open({ windowId }).then(() => window.close()).catch(() => {});
  });

  chrome.runtime.onMessage.addListener((message) => {
    if (message.type === 'state_changed') {
      applyState(message);
      lastSession = message.sessionInfo;
      renderConnection();
      renderSession(lastSession);
    }
    if (message.type === 'session_info_updated') {
      lastSession = message.sessionInfo;
      renderSession(lastSession);
    }
    if (message.type === 'passive_count_changed') updatePassiveCount(message.count);
    if (message.type === 'hints_state_changed') renderHints(message);
    if (message.type === 'activity') onActivity(message.event, message.activity);
  });

  renderConnection();
}
