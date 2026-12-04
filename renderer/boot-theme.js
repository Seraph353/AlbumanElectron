'use strict';
/* Boot theme (owner report: light-mode starts flashed the dark
   palette's fallback tricolor, fading to light once the async settings
   IPC applied the real theme). Main passes the resolved palette id as
   a query parameter; this script runs before the stylesheet paints and
   pins [data-theme] synchronously. The renderer's applyTheme stays
   authoritative afterwards — it re-sets the same id, so no transition
   fires at startup. */
(function () {
  try {
    var t = new URLSearchParams(window.location.search).get('theme');
    if (t && /^(dark|light|paper|paper-dark)$/.test(t)) {
      window.__bootTheme = t;
      if (t !== 'dark') document.documentElement.setAttribute('data-theme', t);
    }
  } catch {}
})();
