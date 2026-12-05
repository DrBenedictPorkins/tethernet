/**
 * "Allow User Scripts" banner, shared by the popup and the side panel.
 *
 * While Chrome's user scripts permission is off, auto scripts do not run and execute_script
 * fails on strict-CSP sites. The banner says so and links to the extension's settings.
 * The reader can collapse it to one line; it never goes away while the setting is off.
 * The collapsed choice is kept in localStorage, which both pages share.
 *
 * There is no change event for the setting, so the page calls refresh() when it
 * might have changed (the popup on every open; the side panel on focus and on a timer).
 */
(function () {
  'use strict';

  const COLLAPSED_KEY = 'tethernetUserScriptsBannerCollapsed';

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  // What to say for a given state, or null when there is nothing to say.
  function copy(res) {
    if (!res || !res.state || res.state === 'on') return null;
    const settingsUrl = `chrome://extensions/?id=${res.extensionId}`;
    if (res.state === 'old') {
      return {
        title: 'Chrome is too old for some scripts',
        short: 'Chrome update needed',
        body: 'Scripts fail on sites with a strict Content Security Policy. Chrome 135 or later fixes this.',
        how: null, button: null, url: null,
      };
    }
    if (res.state !== 'off') return null;
    const devMode = res.chromeMajor != null && res.chromeMajor < 138;
    return {
      title: devMode ? 'Developer mode is off' : 'Allow User Scripts is off',
      short: devMode ? 'Developer mode is off' : 'User Scripts are off',
      body: 'Auto scripts won\'t run, and scripts fail on sites with a strict Content Security Policy.',
      how: devMode
        ? 'Turn on Developer mode at the top right of the extensions page.'
        : 'Turn on "Allow User Scripts" on Tethernet\'s details page.',
      button: devMode ? 'Open extensions page' : 'Open extension settings',
      url: devMode ? 'chrome://extensions/' : settingsUrl,
    };
  }

  function isCollapsed() {
    try { return localStorage.getItem(COLLAPSED_KEY) === '1'; } catch (_) { return false; }
  }
  function setCollapsed(v) {
    try { if (v) localStorage.setItem(COLLAPSED_KEY, '1'); else localStorage.removeItem(COLLAPSED_KEY); } catch (_) {}
  }

  function openButton(c, cls, label) {
    if (!c.url) return null;
    const b = el('button', cls, label);
    b.type = 'button';
    b.addEventListener('click', () => {
      chrome.tabs.create({ url: c.url }).catch(() => {
        // Chrome refused to open the page; show the address to paste instead.
        b.replaceWith(el('span', 'usb-url', c.url));
      });
    });
    return b;
  }

  function render(box, res) {
    const c = copy(res);
    if (!c) { box.hidden = true; box.replaceChildren(); return; }
    box.hidden = false;
    const collapsed = isCollapsed();
    box.classList.toggle('collapsed', collapsed);

    const toggle = el('button', 'usb-toggle', collapsed ? 'Show' : 'Hide');
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', String(!collapsed));
    toggle.title = collapsed ? 'Show the full warning' : 'Shrink to one line';
    toggle.addEventListener('click', () => { setCollapsed(!collapsed); render(box, res); });

    if (collapsed) {
      box.replaceChildren(el('span', 'usb-mark', '!'), el('span', 'usb-short', c.short),
        openButton(c, 'usb-link', 'Settings') || '', toggle);
      return;
    }
    const text = el('div', 'usb-text');
    text.append(el('div', 'usb-title', c.title), el('div', 'usb-body', c.body));
    if (c.how) text.append(el('div', 'usb-how', c.how));
    const btn = openButton(c, 'usb-btn', c.button);
    if (btn) text.append(btn);
    box.replaceChildren(el('span', 'usb-mark', '!'), text, toggle);
  }

  // Fills `box` and returns a refresh function that re-reads the state.
  function mount(box) {
    let last = null;
    async function refresh() {
      const res = await chrome.runtime.sendMessage({ type: 'get_user_scripts_state' }).catch(() => null);
      last = res;
      render(box, res);
      return res;
    }
    refresh();
    return { refresh, state: () => (last && last.state) || null };
  }

  self.TethernetUserScriptsBanner = { mount, _copy: copy };
})();
