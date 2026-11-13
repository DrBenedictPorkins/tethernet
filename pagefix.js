/**
 * Tethernet page fixes.
 *
 * Scripts the user asked to run on every load of a site (for example removing an
 * overlay). The MCP server owns the list: the files live in ~/.tethernet/scripts with an
 * @autorun header, and the server sends the full list here on every connect and after
 * every change. This module registers them with chrome.userScripts.register, so Chrome
 * runs them on matching page loads with or without a Claude session, and keeps them
 * across browser restarts.
 *
 * The popup can switch fixes off per site. That choice is local to this browser and is
 * kept in chrome.storage.local, separately from the list the server sends.
 *
 * Loaded with importScripts('pagefix.js'). Exposes self.TethernetPageFix.
 */
(function () {
  'use strict';

  const LIST_KEY = 'tethernetPageFixes';
  const DISABLED_KEY = 'tethernetPageFixesDisabledDomains';
  const ID_PREFIX = 'pagefix:';
  const RUN_AT = { start: 'document_start', end: 'document_end', idle: 'document_idle' };

  async function stored() {
    const got = await chrome.storage.local.get([LIST_KEY, DISABLED_KEY]);
    return { list: got[LIST_KEY] || [], disabled: new Set(got[DISABLED_KEY] || []) };
  }

  async function available() {
    if (typeof chrome.userScripts === 'undefined' || typeof chrome.userScripts.register !== 'function') return false;
    try { await chrome.userScripts.getScripts(); return true; } catch (_) { return false; }
  }

  function regId(fix) {
    return ID_PREFIX + fix.id.replace(/[^A-Za-z0-9_.:-]/g, ':');
  }

  // Makes Chrome's registrations match the stored list: drops every page fix this module
  // registered, then registers the enabled ones whose site is not switched off.
  async function apply() {
    const { list, disabled } = await stored();
    if (!(await available())) {
      return { registered: 0, total: list.length, userScripts: 'off' };
    }
    const existing = await chrome.userScripts.getScripts();
    const ours = existing.filter(s => s.id.startsWith(ID_PREFIX)).map(s => s.id);
    if (ours.length) await chrome.userScripts.unregister({ ids: ours });
    const wanted = list.filter(f => f.enabled !== false && !disabled.has(f.domain));
    const errors = [];
    for (const f of wanted) {
      try {
        await chrome.userScripts.register([{
          id: regId(f),
          matches: f.matches,
          js: [{ code: f.code }],
          runAt: RUN_AT[f.runAt] || 'document_idle',
          world: f.world === 'MAIN' ? 'MAIN' : 'USER_SCRIPT',
          allFrames: false,
        }]);
      } catch (e) {
        errors.push({ id: f.id, error: e.message });
      }
    }
    return {
      registered: wanted.length - errors.length,
      total: list.length,
      disabledDomains: [...disabled],
      userScripts: 'on',
      ...(errors.length ? { errors } : {}),
    };
  }

  async function sync(params) {
    const list = Array.isArray(params && params.fixes) ? params.fixes : [];
    await chrome.storage.local.set({ [LIST_KEY]: list });
    return apply();
  }

  function siteOf(url) {
    try {
      const u = new URL(url);
      return /^https?:$/.test(u.protocol) ? u.hostname : null;
    } catch (_) { return null; }
  }

  function covers(domain, host) {
    return host === domain || host.endsWith('.' + domain);
  }

  // Fixes whose site covers this URL's host, for the popup. Path patterns are not
  // evaluated here: "applies to this site" is what the popup reports.
  async function forUrl(url) {
    const host = siteOf(url);
    if (!host) return { domain: null, fixes: [], enabled: true };
    const { list, disabled } = await stored();
    const fixes = list.filter(f => covers(f.domain, host));
    const domain = fixes.length ? fixes[0].domain : host.replace(/^www\./, '');
    return {
      domain,
      enabled: !disabled.has(domain),
      fixes: fixes.map(f => ({ name: f.name, description: f.description, path: f.path, enabled: f.enabled !== false })),
    };
  }

  async function setSiteEnabled(domain, on) {
    const { disabled } = await stored();
    if (on) disabled.delete(domain); else disabled.add(domain);
    await chrome.storage.local.set({ [DISABLED_KEY]: [...disabled] });
    return apply();
  }

  self.TethernetPageFix = { sync, apply, forUrl, setSiteEnabled, _internals: { regId, covers, RUN_AT } };
})();
