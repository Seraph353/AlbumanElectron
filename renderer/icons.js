'use strict';
/* Icon registry (report-styling §3.2): inline SVGs instead of font
   glyphs, so the main window, the popout and the fullscreen pane render
   transport/chrome icons identically regardless of system fonts.

   Path data: Lucide v0.469.0 (https://lucide.dev — ISC licence), 24×24
   stroke-based; stroke attributes live on the shared wrapper in svg(),
   so entries here carry inner markup only.

   To re-skin the icon set later: swap entries in ICON_PATHS (or add
   new names) — every consumer goes through AlbumanIcons.svg(name);
   static HTML uses data-icon="name" markers hydrated by hydrate(). */

const AlbumanIcons = (() => {
  const ICON_PATHS = {
    play: '<polygon points="6 3 20 12 6 21 6 3"/>',
    pause: '<rect x="14" y="4" width="4" height="16" rx="1"/><rect x="6" y="4" width="4" height="16" rx="1"/>',
    prev: '<polygon points="19 20 9 12 19 4 19 20"/><line x1="5" x2="5" y1="19" y2="5"/>',
    next: '<polygon points="5 4 15 12 5 20 5 4"/><line x1="19" x2="19" y1="5" y2="19"/>',
    shuffle: '<path d="m18 14 4 4-4 4"/><path d="m18 2 4 4-4 4"/><path d="M2 18h1.973a4 4 0 0 0 3.3-1.7l5.454-8.6a4 4 0 0 1 3.3-1.7H22"/><path d="M2 6h1.972a4 4 0 0 1 3.6 2.2"/><path d="M22 18h-6.041a4 4 0 0 1-3.3-1.8l-.359-.45"/>',
    repeat: '<path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/>',
    repeatOne: '<path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/><path d="M11 10h1v4"/>',
    volume: '<path d="M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z"/><path d="M16 9a5 5 0 0 1 0 6"/><path d="M19.364 18.364a9 9 0 0 0 0-12.728"/>',
    mute: '<path d="M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z"/><line x1="22" x2="16" y1="9" y2="15"/><line x1="16" x2="22" y1="9" y2="15"/>',
    close: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
    popout: '<path d="M21 9V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v10c0 1.1.9 2 2 2h4"/><rect width="10" height="7" x="12" y="13" rx="2"/>',
    reattach: '<path d="M2 10h6V4"/><path d="m2 4 6 6"/><path d="M21 10V7a2 2 0 0 0-2-2h-7"/><path d="M3 14v2a2 2 0 0 0 2 2h3"/><rect x="12" y="14" width="10" height="7" rx="1"/>',
    rescan: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
    chevrons: '<path d="m6 17 5-5-5-5"/><path d="m13 17 5-5-5-5"/>',
  };

  function svg(name, cls) {
    const body = ICON_PATHS[name];
    if (!body) return '';
    const c = cls ? ` ${cls}` : '';
    return `<svg class="icon${c}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
  }

  // Static HTML declares <el data-icon="name"> (optionally with label
  // text); hydrate() injects the svg before the text. Idempotent: an
  // element that already carries an svg.icon is left alone.
  function hydrate(root) {
    (root || document).querySelectorAll('[data-icon]').forEach((el) => {
      if (el.querySelector('svg.icon')) return;
      const name = el.dataset.icon;
      if (name && ICON_PATHS[name]) el.insertAdjacentHTML('afterbegin', svg(name, el.dataset.iconClass));
    });
  }

  return { svg, hydrate, names: () => Object.keys(ICON_PATHS), ICON_PATHS };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { AlbumanIcons };
} else {
  globalThis.AlbumanIcons = AlbumanIcons;
  // hydrate the page's data-icon markers once the DOM is parsed
  if (typeof document !== 'undefined') {
    const run = () => AlbumanIcons.hydrate(document);
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run);
    else run();
  }
}
