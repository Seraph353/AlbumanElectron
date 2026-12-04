'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { AlbumanAmbient: A } = require('../renderer/ambient.js');

// Synthetic ImageData builder: fills w×h with the given [r,g,b] stripes
// (one vertical stripe per colour, equal width)
function img(width, height, stripes) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const c = stripes[Math.min(stripes.length - 1, Math.floor((x / width) * stripes.length))];
      data[i] = c[0]; data[i + 1] = c[1]; data[i + 2] = c[2]; data[i + 3] = 255;
    }
  }
  return { data, width, height };
}

test('extract rejects junk input', () => {
  assert.equal(A.extract(null, 3, 'dark'), null);
  assert.equal(A.extract({ data: null, width: 4, height: 4 }, 3, 'dark'), null);
  assert.equal(A.extract({ data: new Uint8ClampedArray(0), width: 0, height: 0 }, 3, 'dark'), null);
  // junk count falls back to the default of 3 (still valid output)
  assert.equal(A.extract(img(2, 2, [[255, 0, 0]]), 'x', 'dark').length, 3);
});

test('a single-colour image yields that hue, padded to the count', () => {
  const out = A.extract(img(16, 16, [[220, 60, 30]]), 3, 'dark'); // orange-red
  assert.equal(out.length, 3);
  // base pick is band-clamped, hue kept
  const { h, s, l } = A.rgbToHsl(A.hexToRgb(out[0]));
  assert.ok(A.hueDist(h, 11) < 30, `hue kept, got ${h}`);
  assert.ok(s >= 25 && s <= 71.5, `dark band s, got ${s}`);
  assert.ok(l >= 6 && l <= 13.5, `dark band l, got ${l}`);
  // pads: 2nd is a desaturated variant of the same hue
  const { s: s2 } = A.rgbToHsl(A.hexToRgb(out[1]));
  assert.ok(s2 < s, 'padded pick is desaturated');
});

test('distinct hues are picked with a minimum hue distance', () => {
  // red, orange, blue, green stripes — orange is within 30° of red
  const out = A.extract(img(32, 8, [[255, 40, 40], [255, 140, 40], [40, 80, 255], [40, 200, 80]]), 3, 'dark');
  assert.equal(out.length, 3);
  const hs = out.map(hx => {
    const m = hx.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
    return A.rgbToHsl([parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)]).h;
  });
  for (let i = 1; i < hs.length; i++) {
    assert.ok(A.hueDist(hs[i], hs[i - 1]) >= 30, `hue distance ${hs[i - 1]}→${hs[i]}`);
  }
  // blue and green (distinct from red/orange family) must be present
  const hasBlue = hs.some(h => A.hueDist(h, 225) < 40);
  const hasGreen = hs.some(h => A.hueDist(h, 140) < 40);
  assert.ok(hasBlue && hasGreen, `blue+green picked, got ${JSON.stringify(hs)}`);
});

test('bands clamp per family (dark stays dark, light stays pale)', () => {
  const bright = img(8, 8, [[120, 220, 255]]); // very light cyan
  const dark = A.extract(bright, 1, 'dark')[0];
  const m1 = dark.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
  const { l: ld } = A.rgbToHsl([parseInt(m1[1], 16), parseInt(m1[2], 16), parseInt(m1[3], 16)]);
  assert.ok(ld >= 6 && ld <= 13.5, `dark band l, got ${ld}`);
  const light = A.extract(bright, 1, 'light')[0];
  const m2 = light.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
  const { l: ll, s: sl } = A.rgbToHsl([parseInt(m2[1], 16), parseInt(m2[2], 16), parseInt(m2[3], 16)]);
  assert.ok(ll >= 91.5 && ll <= 97, `light band l, got ${ll}`);
  assert.ok(sl >= 20 && sl <= 51.5, `light band s, got ${sl}`);
});

test('grayscale art keeps its neutrality (no forced saturation)', () => {
  const out = A.extract(img(8, 8, [[128, 128, 128]]), 1, 'dark')[0];
  const m = out.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
  const { s } = A.rgbToHsl([parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)]);
  assert.ok(s < 12, `gray stays gray, got s=${s}`);
});

test('tokens: count controls which slots go inline', () => {
  const colors = ['#101c14', '#1c1014', '#141410'];
  assert.deepEqual(Object.keys(A.tokens(colors, 'dark', 1)), ['--ambient-1']);
  assert.deepEqual(Object.keys(A.tokens(colors, 'dark', 2)), ['--ambient-1', '--ambient-2']);
  const three = Object.keys(A.tokens(colors, 'dark', 3));
  assert.deepEqual(three, ['--ambient-1', '--ambient-2', '--ambient-3', '--ambient-4']);
  assert.equal(A.tokens(null, 'dark', 3), null);
  // radial alpha comes from the family
  const t = A.tokens(['#1db954', '#1db954', '#1db954'], 'dark', 2);
  assert.equal(t['--ambient-1'], 'rgba(29,185,84,0.13)');
  const p = A.tokens(['#1db954', '#1db954', '#1db954'], 'paper', 2);
  assert.equal(p['--ambient-2'], 'rgba(29,185,84,0.2)');
});

test('ambient-4 is a lightness-shifted shade of ambient-3', () => {
  const t = A.tokens(['#1db954', '#1db954', '#1a1a1a'], 'dark', 3);
  const a3 = A.rgbToHsl(A.hexToRgb(t['--ambient-3']));
  const a4 = A.rgbToHsl(A.hexToRgb(t['--ambient-4']));
  assert.ok(a4.l < a3.l, `end darker than start (${a4.l} < ${a3.l})`);
  assert.ok(Math.abs(a4.h - a3.h) < 2, 'same hue');
});
