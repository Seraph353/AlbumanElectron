'use strict';
// Tests for the embedded cover health scan/fix (C08). ffmpeg-gated for
// the resize/fix paths; the scan verdicts are pure. XDG_CONFIG_HOME is
// redirected to a temp dir.
const { describe, it, before, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

process.env.XDG_CONFIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-cov-'));
const b = require('../src/backend');
const coverfix = b.coverfix;

const haveFfmpeg = (() => {
  const r = require('child_process').spawnSync('ffmpeg', ['-version'], { timeout: 5000 });
  return !r.error && r.status === 0;
})();
const maybeIt = haveFfmpeg ? it : it.skip;

// 1x1 PNG (valid, tiny)
const PNG1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
// 2000x1500 solid red PNG (oversized) via ffmpeg
function bigPng() {
  const p = path.join(os.tmpdir(), `albuman-big-${Date.now()}.png`);
  execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'color=red:s=2000x1500:d=1', '-frames:v', '1', p]);
  const buf = fs.readFileSync(p);
  fs.unlinkSync(p);
  return buf;
}

let dir;
function mkMp3(name) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00]));
  return p;
}
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-covdir-')); });

describe('verdictForPicture (C08)', () => {
  it('accepts a small JPEG/PNG and flags oversized ones', () => {
    assert.strictEqual(coverfix.verdictForPicture(PNG1).status, 'ok');
    const big = coverfix.verdictForPicture(bigPng());
    assert.strictEqual(big.status, 'oversized');
    assert.match(big.why, /2000×1500/);
  });
});

describe('scanEmbeds (C08)', () => {
  it('reports missing covers and oversized embeds', async () => {
    const bare = mkMp3('bare.mp3');
    await b.tags.writeTags(bare, { title: 'Bare' });
    const big = mkMp3('big.mp3');
    await b.tags.writeTags(big, { title: 'Big' });
    await b.art.embedArt(big, bigPng(), 3);
    const results = await coverfix.scanEmbeds([bare, big]);
    const byName = Object.fromEntries(results.map(r => [path.basename(r.path), r]));
    assert.strictEqual(byName['bare.mp3'].status, 'missing');
    assert.strictEqual(byName['big.mp3'].status, 'oversized');
  });
});

maybeIt('fixEmbeds downscales the folder art to the front cover', async () => {
  const p = mkMp3('fix.mp3');
  await b.tags.writeTags(p, { title: 'Fix' });
  await b.art.embedArt(p, bigPng(), 3);
  fs.writeFileSync(path.join(dir, 'folder.jpg'), bigPng()); // oversized folder art
  const results = await coverfix.fixEmbeds([{ path: p, source: 'folder' }], dir);
  assert.strictEqual(results[0].ok, true, results[0].reason);
  // now healthy: JPEG front cover ≤800px
  const scan = await coverfix.scanEmbeds([p]);
  assert.strictEqual(scan[0].status, 'ok', scan[0].why);
  const ex = await b.art.extractEmbeddedArt(p);
  assert.strictEqual(ex.mime, 'image/jpeg');
  const dims = coverfix.sniffDims(ex.data);
  assert.ok(Math.max(dims.width, dims.height) <= 800, `${dims.width}×${dims.height}`);
});
