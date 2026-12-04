'use strict';
/* Ambient colour extraction (report-styling §5, Stage 2): derives the
   tricolor that drives the art-reactive background from the playing
   track's album art.

   Pure core — takes an ImageData-like {data,width,height} (RGBA bytes)
   so unit tests feed synthetic pixels without a canvas; the runtime
   half (decode → getImageData → extract, cache, inject) lives in
   player-ui.js / renderer.js next to applyAccent.

   Pipeline: histogram-quantize (4 bits/channel) → merge near-duplicate
   buckets → score by pixel count × saturation boost → greedy-pick the
   top-N with a minimum hue distance (no three shades of one colour) →
   clamp each pick into the resolved theme's readability band (§5.3:
   dark themes stay dark, light themes stay pale — owner decision).

   Grayscale art keeps its neutrality: low-saturation picks are not
   forced up to the band's minimum saturation, only their lightness is
   clamped. Padding: fewer distinct picks than the requested count pads
   with desaturated variants of the first pick, so the set stays
   coherent. No usable pixels → null (the theme fallback shows). */

const AlbumanAmbient = (() => {
  // Per-theme bands (report-styling §5.3): the two radial picks keep
  // the art's character (visible colour — the first pass crushed them
  // into the base band and the effect disappeared); the base pick
  // carries the strict readability band so --fg stays readable over
  // it. Radial alphas mirror each theme's fallback intensity.
  const BANDS = {
    dark: { r: { s: [30, 85], l: [20, 38] }, base: { s: [25, 70], l: [6, 12] }, r1: 0.45, r2: 0.35, endDL: -2.5 },
    light: { r: { s: [30, 70], l: [62, 82] }, base: { s: [20, 50], l: [93, 97] }, r1: 0.30, r2: 0.25, endDL: -1.5 },
    paper: { r: { s: [30, 75], l: [58, 78] }, base: { s: [25, 60], l: [88, 95] }, r1: 0.30, r2: 0.25, endDL: -3 },
    'paper-dark': { r: { s: [30, 80], l: [22, 38] }, base: { s: [25, 65], l: [8, 14] }, r1: 0.45, r2: 0.35, endDL: -4 },
  };

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  function rgbToHsl([r, g, b]) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    const l = (max + min) / 2;
    let h = 0, s = 0;
    if (max !== min) {
      const d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h *= 60;
    }
    return { h, s: s * 100, l: l * 100 };
  }

  function hslToRgb(h, s, l) {
    h = ((h % 360) + 360) % 360; s = clamp(s, 0, 100) / 100; l = clamp(l, 0, 100) / 100;
    const c = (1 - Math.abs(2 * l - 1)) * s;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = l - c / 2;
    let [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x]
      : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
    return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
  }

  const hex = (rgb) => '#' + rgb.map(v => clamp(v, 0, 255).toString(16).padStart(2, '0')).join('');
  const hueDist = (a, b) => {
    const d = Math.abs(a - b) % 360;
    return d > 180 ? 360 - d : d;
  };

  // → [{h, s, l, weight}] merged buckets, best first
  function buckets(image, want) {
    const { data, width, height } = image;
    const map = new Map();
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        if (data[i + 3] < 200) continue;
        const key = ((data[i] >> 4) << 8) | ((data[i + 1] >> 4) << 4) | (data[i + 2] >> 4);
        const e = map.get(key);
        if (e) { e.r += data[i]; e.g += data[i + 1]; e.b += data[i + 2]; e.n++; }
        else map.set(key, { r: data[i], g: data[i + 1], b: data[i + 2], n: 1 });
      }
    }
    const out = [];
    for (const e of map.values()) {
      const { h, s, l } = rgbToHsl([e.r / e.n, e.g / e.n, e.b / e.n]);
      out.push({ h, s, l, weight: e.n * (0.3 + (s / 100)) });
    }
    out.sort((a, b) => b.weight - a.weight);
    return out;
  }

  // Clamp one HSL pick into a band (grayscale stays gray)
  function bandClamp(pick, band) {
    const gray = pick.s < 12;
    return {
      h: pick.h,
      s: gray ? pick.s : clamp(pick.s, band.s[0], band.s[1]),
      l: clamp(pick.l, band.l[0], band.l[1]),
      gray,
    };
  }

  // → exactly 3 family-INDEPENDENT picks [radial1, radial2, base], or
  // null. Clamping happens later, per active theme (clampPicks) — the
  // cache stores these raw picks so a theme switch re-clamps correctly
  // instead of re-injecting the previous family's values (the bug that
  // broke light themes while a dynamic theme was active).
  function extractRaw(image, count) {
    const n = clamp(Math.round(Number(count) || 3), 1, 3);
    if (!image || !image.data || !image.width || !image.height) return null;
    const cand = buckets(image);
    if (!cand.length) return null;
    const picks = [];
    for (const c of cand) {
      if (picks.length >= 3) break;
      // normalise lightness toward the band mid so the hue distance
      // compares hues, not dark/light variants of the same hue
      const probe = { h: c.h, s: Math.max(c.s, 1), l: 50 };
      if (picks.some(p => hueDist(p.h, probe.h) < 30)) continue;
      picks.push({ h: c.h, s: c.s, l: c.l, gray: c.s < 12 });
    }
    if (!picks.length) picks.push({ h: cand[0].h, s: cand[0].s, l: cand[0].l, gray: cand[0].s < 12 });
    while (picks.length < 3) {
      // pad with a desaturated variant of the first pick
      const f = picks[0];
      picks.push({ h: f.h, s: f.gray ? f.s : Math.max(8, f.s * 0.45), l: f.l, gray: f.gray });
    }
    return picks;
  }

  // Raw picks → theme-clamped hex colours [radial1, radial2, base]
  function clampPicks(picks, family) {
    if (!picks || picks.length < 3) return null;
    const b = BANDS[family] || BANDS.dark;
    const c0 = bandClamp(picks[0], b.r), c1 = bandClamp(picks[1], b.r), c2 = bandClamp(picks[2], b.base);
    return [hex(hslToRgb(c0.h, c0.s, c0.l)), hex(hslToRgb(c1.h, c1.s, c1.l)), hex(hslToRgb(c2.h, c2.s, c2.l))];
  }

  // Compat wrapper: extract + clamp in one call for one family
  function extract(image, count, family) {
    const picks = extractRaw(image, count);
    if (!picks) return null;
    const clamped = clampPicks(picks, family);
    // honour a count below 3 by truncating after clamping (tokens()
    // decides slot usage; this wrapper is for callers wanting colours)
    const n = clamp(Math.round(Number(count) || 3), 1, 3);
    return clamped.slice(0, Math.min(n, 3));
  }

  // Token values for injection from raw picks: clamps per active
  // family, then count controls which slots go inline (count=1 → only
  // the first radial; count=3 → all four, --ambient-4 being a
  // lightness-shifted shade of the base pick).
  function tokens(picks, family, count) {
    const colors = clampPicks(picks, family);
    if (!colors) return null;
    const band = BANDS[family] || BANDS.dark;
    const n = clamp(Math.round(Number(count) || 3), 1, 3);
    const out = {};
    const rgb = (hx) => hexToRgb(hx);
    if (n >= 1) out['--ambient-1'] = `rgba(${rgb(colors[0]).join(',')},${band.r1})`;
    if (n >= 2 && colors[1]) out['--ambient-2'] = `rgba(${rgb(colors[1]).join(',')},${band.r2})`;
    if (n >= 3 && colors[2]) {
      const { h, s, l } = rgbToHsl(rgb(colors[2]));
      out['--ambient-3'] = colors[2];
      out['--ambient-4'] = hex(hslToRgb(h, s, clamp(l + band.endDL, 0, 100)));
    }
    return out;
  }

  function hexToRgb(hx) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(hx || '').trim());
    if (!m) return [0, 0, 0];
    const v = parseInt(m[1], 16);
    return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
  }

  return { extractRaw, clampPicks, extract, tokens, BANDS, PROPS: ['--ambient-1', '--ambient-2', '--ambient-3', '--ambient-4'], rgbToHsl, hslToRgb, hueDist, hexToRgb };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { AlbumanAmbient };
} else {
  globalThis.AlbumanAmbient = AlbumanAmbient;
}
