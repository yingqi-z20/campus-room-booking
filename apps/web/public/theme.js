// Applies the light or dark look before the first paint, so a dark page does not flash white.
// Not inline because the page's Content-Security-Policy allows same-origin scripts only. The
// app takes over once loaded (src/lib/theme.ts: same storage key, rules and toolbar colours;
// test/theme.test.ts checks that the two agree).
(function () {
  var choice = null;
  try {
    choice = localStorage.getItem('rooms.theme');
  } catch {
    // Storage may be unavailable (private mode): follow the system.
  }
  var dark =
    choice === 'dark' ||
    (choice !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
  var bar = document.querySelector('meta[name="theme-color"]');
  if (bar) bar.setAttribute('content', dark ? '#1b151c' : '#660874');
})();
