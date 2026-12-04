'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { AlbumanAccent: A } = require('../renderer/accent.js');

test('derive rejects junk colours', () => {
  assert.equal(A.derive('nope', 'dark'), null);
  assert.equal(A.derive('', 'dark'), null);
  assert.equal(A.derive('#12345', 'dark'), null); // 5 digits
  assert.deepEqual(A.derive('#1db954', 'nonsense-family'), A.derive('#1db954', 'dark')); // unknown → dark factors
});

test('derive returns all eight tokens for every family', () => {
  for (const fam of Object.keys(A.FAMILIES)) {
    const d = A.derive('#d1421a', fam);
    assert.deepEqual(Object.keys(d).sort(), ['', 'focus', 'glow', 'hover', 'ink', 'line', 'soft', 'tip'].sort(), fam);
    assert.match(d[''], /^#[0-9a-f]{6}$/);
    assert.match(d.hover, /^#[0-9a-f]{6}$/);
    assert.match(d.tip, /^#[0-9a-f]{6}$/);
    assert.match(d.ink, /^#[0-9a-f]{6}$/);
    for (const k of ['soft', 'line', 'glow', 'focus']) assert.match(d[k], /^rgba\(\d+,\d+,\d+,\d?\.?\d*\)$/, `${fam}.${k}`);
  }
});

test('base token echoes the picked colour', () => {
  assert.equal(A.derive('#d1421a', 'dark')[''], '#d1421a');
  assert.equal(A.derive('#1DB954', 'light')[''], '#1db954'); // case-normalised
});

test('hover follows the family direction (dark themes lighter, light darker)', () => {
  const lum = (hx) => A.luminance(A.hexToRgb(hx));
  const dark = A.derive('#1db954', 'dark');
  const light = A.derive('#1db954', 'light');
  assert.ok(lum(dark.hover) > lum('#1db954'), 'dark family hover is lighter');
  assert.ok(lum(light.hover) < lum('#1db954'), 'light family hover is darker');
  const pd = A.derive('#e0562b', 'paper-dark');
  assert.ok(lum(pd.hover) > lum('#e0562b'), 'paper-dark hover is lighter');
  const p = A.derive('#e0562b', 'paper');
  assert.ok(lum(p.hover) < lum('#e0562b'), 'paper hover is darker');
});

test('tip is always a lighter tint than the accent', () => {
  for (const fam of Object.keys(A.FAMILIES)) {
    const d = A.derive('#d1421a', fam);
    assert.ok(A.luminance(A.hexToRgb(d.tip)) > A.luminance(A.hexToRgb('#d1421a')), fam);
  }
});

test('ink picks dark text on bright accents, light text on dark ones', () => {
  const darkInk = A.derive('#f7f7f7', 'dark').ink; // near-white accent → dark ink
  assert.ok(A.luminance(A.hexToRgb(darkInk)) < 0.05);
  const lightInk = A.derive('#101010', 'dark').ink; // near-black accent → light ink
  assert.ok(A.luminance(A.hexToRgb(lightInk)) > 0.9);
  // the stock palette accents: dark theme ink is dark, light theme ink is white-ish
  assert.ok(A.luminance(A.hexToRgb(A.derive('#1db954', 'dark').ink)) < 0.1);
  assert.ok(A.luminance(A.hexToRgb(A.derive('#169c46', 'light').ink)) > 0.9);
});

test('alpha tokens keep the picked hue at the family alphas', () => {
  const d = A.derive('#d1421a', 'paper');
  const [r, g, b] = A.hexToRgb('#d1421a');
  assert.equal(d.soft, `rgba(${r},${g},${b},0.08)`);
  assert.equal(d.line, `rgba(${r},${g},${b},0.5)`);
  const dark = A.derive('#1db954', 'dark');
  const [r2, g2, b2] = A.hexToRgb('#1db954');
  assert.equal(dark.soft, `rgba(${r2},${g2},${b2},0.14)`);
  assert.equal(dark.focus, `rgba(${r2},${g2},${b2},0.25)`);
});

test('hue survives the round-trip (rgbToHsl/hslToRgb)', () => {
  for (const hx of ['#1db954', '#d1421a', '#e0562b', '#169c46', '#f7f3e8']) {
    const { h, s, l } = A.rgbToHsl(A.hexToRgb(hx));
    const back = A.hslToRgb(h, s, l);
    const orig = A.hexToRgb(hx);
    assert.ok(Math.abs(back[0] - orig[0]) <= 2 && Math.abs(back[1] - orig[1]) <= 2 && Math.abs(back[2] - orig[2]) <= 2,
      `${hx} → ${back} vs ${orig}`);
  }
});
