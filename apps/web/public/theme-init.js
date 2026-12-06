// Sets data-theme on <html> before React loads, so there is no flash of the wrong theme.
// The preference lives in the settings table; this copy in localStorage is only a cache.
(function () {
  try {
    var pref = localStorage.getItem('harness.theme') || 'system';
    var dark = pref === 'dark' || (pref !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  } catch {
    document.documentElement.dataset.theme = 'dark';
  }
})();
