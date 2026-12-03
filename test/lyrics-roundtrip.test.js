'use strict';
// Tests for the embedded ↔ sidecar lyrics round-trip (C07) and the
// sync-drift check (Q10). XDG_CONFIG_HOME is redirected so settings/
// caches never touch real config.
const { describe, it, before } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.XDG_CONFIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-rt-'));
const b = require('../src/backend');
const lyrics = b.lyrics;

let dir;
before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-lyr-')); });
function fresh(name) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00]));
  return p;
}
const SYNCED = '[00:01.00]hello\n[00:02.00]world\n[01:02.50]end';

describe('maxLrcTimestampMs / overrunMs (Q10)', () => {
  it('finds the highest timestamp incl. fractions', () => {
    assert.strictEqual(lyrics.maxLrcTimestampMs(SYNCED), 62500);
    assert.strictEqual(lyrics.maxLrcTimestampMs('[00:30]only'), 30000);
    assert.strictEqual(lyrics.maxLrcTimestampMs('plain text'), null);
  });
  it('compares against the track duration', () => {
    // 62.5s of timestamps vs a 60s track → 2.5s overrun (no drift)
    assert.strictEqual(lyrics.overrunMs(SYNCED, 60), 2500);
    assert.strictEqual(lyrics.overrunMs(SYNCED, 40), 22500);
    assert.strictEqual(lyrics.overrunMs('plain', 60), null);
    assert.strictEqual(lyrics.overrunMs(SYNCED, null), null);
  });
});

describe('embedded → .lrc export (C07)', () => {
  it('refuses files without embedded lyrics', async () => {
    const p = fresh('empty.mp3');
    await b.tags.writeTags(p, { title: 'None' });
    const plan = await lyrics.planEmbeddedExport(p);
    assert.strictEqual(plan.blocked, 'no embedded lyrics');
    const r = await lyrics.exportEmbeddedToLrc(p);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.wrote, false);
  });

  it('exports synced embedded lyrics to the derived sidecar', async () => {
    const p = fresh('a.mp3');
    await b.tags.writeTags(p, { title: 'A', artist: 'X', album: 'AL' });
    const [ok, reason] = await b.tags.writeLyrics(p, SYNCED, null);
    assert.strictEqual(ok, true, reason);
    const plan = await lyrics.planEmbeddedExport(p);
    assert.strictEqual(plan.ok, true);
    assert.strictEqual(plan.synced, true);
    assert.strictEqual(plan.blocked, null);
    assert.strictEqual(plan.needsOverwrite, false);
    assert.strictEqual(plan.sidecarExists, false);
    assert.strictEqual(plan.lrcPath, path.join(dir, 'a.lrc'));
    const r = await lyrics.exportEmbeddedToLrc(p);
    assert.strictEqual(r.ok, true, r.reason);
    assert.strictEqual(r.wrote, true);
    assert.strictEqual(fs.readFileSync(plan.lrcPath, 'utf8'), SYNCED + '\n');
    // the scanner now sees the sidecar as synced
    const found = b.library.findLrc(p);
    assert.strictEqual(found.lrcPath, plan.lrcPath);
    assert.strictEqual(found.lrcSynced, true);
  });

  it('requires overwrite confirmation for a differing sidecar', async () => {
    const p = fresh('b.mp3');
    await b.tags.writeTags(p, { title: 'B' });
    await b.tags.writeLyrics(p, SYNCED, null);
    fs.writeFileSync(path.join(dir, 'b.lrc'), '[00:05.00]different');
    const plan = await lyrics.planEmbeddedExport(p);
    assert.strictEqual(plan.sidecarExists, true);
    assert.strictEqual(plan.needsOverwrite, true);
    assert.strictEqual(plan.blocked, null);
    const refused = await lyrics.exportEmbeddedToLrc(p);
    assert.strictEqual(refused.ok, false);
    assert.match(refused.reason, /overwrite/);
    const r = await lyrics.exportEmbeddedToLrc(p, { overwrite: true });
    assert.strictEqual(r.ok, true, r.reason);
    assert.strictEqual(fs.readFileSync(plan.lrcPath, 'utf8'), SYNCED + '\n');
  });

  it('refuses to downgrade a synced sidecar to plain embedded text', async () => {
    const p = fresh('c.mp3');
    await b.tags.writeTags(p, { title: 'C' });
    // synced sidecar already on disk
    fs.writeFileSync(path.join(dir, 'c.lrc'), '[00:01.00]kept');
    // plain embedded lyrics
    const [ok] = await b.tags.writeLyrics(p, 'plain words', false);
    assert.strictEqual(ok, true);
    const plan = await lyrics.planEmbeddedExport(p);
    assert.strictEqual(plan.sidecarExists, true);
    assert.strictEqual(plan.sidecarSynced, true);
    assert.strictEqual(plan.synced, false);
    assert.match(plan.blocked, /downgrade/);
    assert.strictEqual((await lyrics.exportEmbeddedToLrc(p, { overwrite: true })).ok, false);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'c.lrc'), 'utf8'), '[00:01.00]kept');
  });

  it('reports identical sidecars as nothing to do', async () => {
    const p = fresh('d.mp3');
    await b.tags.writeTags(p, { title: 'D' });
    await b.tags.writeLyrics(p, SYNCED, null);
    fs.writeFileSync(path.join(dir, 'd.lrc'), SYNCED);
    const plan = await lyrics.planEmbeddedExport(p);
    assert.strictEqual(plan.identical, true);
    assert.strictEqual(plan.blocked, 'sidecar already matches the embedded lyrics');
  });
});
