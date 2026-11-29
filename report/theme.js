/**
 * Light/dark switch for report pages. Loaded in <head> so the saved choice applies before
 * paint (extension CSP forbids inline scripts). Dark is the default; the choice is kept
 * in localStorage under 'tethernet-theme'.
 */
(function () {
  const KEY = 'tethernet-theme';
  let theme = 'dark';
  try { if (localStorage.getItem(KEY) === 'light') theme = 'light'; } catch (_) {}
  document.documentElement.dataset.theme = theme;

  document.addEventListener('DOMContentLoaded', () => {
    const btn = document.getElementById('theme-toggle');
    if (!btn) return;
    const label = () => { btn.textContent = document.documentElement.dataset.theme === 'dark' ? 'Light' : 'Dark'; };
    label();
    btn.addEventListener('click', () => {
      const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      try { localStorage.setItem(KEY, next); } catch (_) {}
      label();
    });
  });
})();
