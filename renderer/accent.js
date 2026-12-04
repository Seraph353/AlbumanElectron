'use strict';
/* Accent-colour derivation (report-styling §3.6): a user-picked accent
   overrides a palette's --accent, and the rest of the accent family is
   derived per palette family so light/paper themes stay readable.

   Each palette expresses its accent through 8 tokens (styles.css):
   --accent, -hover, -ink, -tip, -soft, -line, -glow, -focus. The alpha
   tokens (soft/line/glow/focus) reuse the palette's own alphas with the
   picked hue; hover/tip shift lightness along the palette's direction
   (dark themes go lighter, light themes darker); ink is auto black-or-
   white by relative luminance so text on accent fills stays readable.

   Derivation is pure — unit-testable under plain node (CJS export),
   classic-script global for the renderer windows. The runtime half
   (applyAccent reading settings + injecting custom properties) lives
   next to applyTheme in renderer.js / queue-popout.js. */

const AlbumanAccent = (() => {
  function hexToRgb(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
    if (!m) return null;
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  function srgbToLin(c) {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  }

  // WCAG relative luminance — decides the ink (text-on-accent) side
  function luminance([r, g, b]) {
    return 0.2126 * srgbToLin(r) + 0.7152 * srgbToLin(g) + 0.0722 * srgbToLin(b);
  }

  function rgbToHsl([r, g, b]) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    const l = (max + min) / 2;
    let h = 0, s = 0;
    if (max !== min) {
      const d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      if (max === r) h = ((g - b) / d + (g < b ? 6 : 0));
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h *= 60;
    }
    return { h, s: s * 100, l: l * 100 };
  }

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  function hslToRgb(h, s, l) {
    h = ((h % 360) + 360) % 360; s = clamp(s, 0, 100) / 100; l = clamp(l, 0, 100) / 100;
    const c = (1 - Math.abs(2 * l - 1)) * s;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = l - c / 2;
    let [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x]
      : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
    return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
  }

  const hex = (rgb) => '#' + rgb.map(v => v.toString(16).padStart(2, '0')).join('');
  const rgba = (rgb, a) => `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${a})`;

  // Per-palette family: hover direction + the palette's own alpha set
  // (mirrors the values in styles.css's four [data-theme] blocks).
  const FAMILIES = {
    dark: { dir: 'lighter', soft: 0.14, line: 0.5, glow: 0.4, focus: 0.25 },
    light: { dir: 'darker', soft: 0.12, line: 0.5, glow: 0.35, focus: 0.25 },
    paper: { dir: 'darker', soft: 0.08, line: 0.5, glow: 0.35, focus: 0.3 },
    'paper-dark': { dir: 'lighter', soft: 0.14, line: 0.5, glow: 0.35, focus: 0.3 },
  };

  // → the eight token values, keyed by suffix ('' is --accent itself)
  function derive(color, family) {
    const fam = FAMILIES[family] || FAMILIES.dark;
    const rgb0 = hexToRgb(color);
    if (!rgb0) return null;
    const { h, s, l } = rgbToHsl(rgb0);
    const shift = (d) => hslToRgb(h, s, clamp(l + d, 6, 94));
    const hover = fam.dir === 'lighter' ? shift(8) : shift(-10);
    const tip = hslToRgb(h, Math.max(0, s - 10), clamp(l + 20, 20, 92));
    const ink = luminance(rgb0) > 0.35
      ? hslToRgb(h, Math.round(s * 0.3), 8)
      : hslToRgb(h, 25, 97);
    return {
      '': hex(rgb0),
      hover: hex(hover),
      ink: hex(ink),
      tip: hex(tip),
      soft: rgba(rgb0, fam.soft),
      line: rgba(rgb0, fam.line),
      glow: rgba(rgb0, fam.glow),
      focus: rgba(rgb0, fam.focus),
    };
  }

  // Token suffixes in injection order (applyAccent in the renderers
  // sets/removes these custom properties on <html>).
  const PROPS = ['', 'hover', 'ink', 'tip', 'soft', 'line', 'glow', 'focus']
    .map(k => (k ? `--accent-${k}` : '--accent'));

  return { derive, FAMILIES, PROPS, hexToRgb, rgbToHsl, hslToRgb, luminance };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { AlbumanAccent };
} else {
  globalThis.AlbumanAccent = AlbumanAccent;
}
