'use strict';
// Tests for the duplicates planner (C02): grouping keys, quality
// ranking, completeness classification, and the read-only scan over a
// synthetic library with a pre-seeded FLAC check cache.
const { describe, it, before, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.XDG_CONFIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-dup-'));
const b = require('../src/backend');
const duplicates = b.duplicates;
const flaccache = b.flaccache;

let root;
function mk(name, size = 100) {
  const p = path.join(root, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, Buffer.alloc(size, 1));
  return p;
}
function track(path, title, artist, album, duration, mbid) {
  const values = mbid ? { title: [title], artist: [artist], musicbrainz_trackid: [mbid] } : { title: [title], artist: [artist] };
  return {
    path, title, artist, album, duration, index_num: null,
    lrc_path: null, lrc_synced: null, instrumental: false,
    tags: b.tags.makeTagInfo(path, path.endsWith('.flac') ? 'vorbis' : 'id3', values, [], null, false, duration, null),
  };
}
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-duplib-'));
});

describe('qualityScore / betterQuality (C02)', () => {
  it('prefers lossless formats and larger sizes', () => {
    const flac = duplicates.qualityScore({ path: mk('a.flac', 3000) }, null);
    const mp3 = duplicates.qualityScore({ path: mk('a.mp3', 1000) }, null);
    assert.ok(flac.format > mp3.format);
    const big = duplicates.qualityScore({ path: mk('b.flac', 5000) }, null);
    const small = duplicates.qualityScore({ path: mk('c.flac', 500) }, null);
    assert.strictEqual(duplicates.betterQuality(big, small), big);
  });
});

describe('scanDuplicates (C02, report-only)', () => {
  it('groups same MBIDs across albums and marks the best quality', async () => {
    const p1 = mk('A1/AL1/01.mp3', 4000);
    const p2 = mk('A2/AL2/01.mp3', 800); // smaller = lower quality
    const artists = [
      { name: 'A1', folder: path.join(root, 'A1'), albums: [{ name: 'AL1', folder: path.join(root, 'A1', 'AL1'), tracks: [track(p1, 'Same Song', 'X', 'AL1', 200, 'mb-1')] }] },
      { name: 'A2', folder: path.join(root, 'A2'), albums: [{ name: 'AL2', folder: path.join(root, 'A2', 'AL2'), tracks: [track(p2, 'Same Song', 'X', 'AL2', 200, 'mb-1')] }] },
    ];
    const r = await duplicates.scanDuplicates(artists, root);
    assert.strictEqual(r.groups.length, 1);
    assert.strictEqual(r.groups[0].kind, 'same-mbid');
    assert.strictEqual(r.groups[0].tracks.length, 2);
    assert.strictEqual(r.groups[0].tracks[0].path, p1, 'bigger file ranks first');
    assert.strictEqual(r.groups[0].tracks[0].best, true);
  });

  it('uses the cached FLAC STREAMINFO md5 without probing', async () => {
    const p1 = mk('A/AL/01.flac');
    const p2 = mk('A/AL2/01.flac');
    const cache = flaccache.loadCheckCache(root);
    const fakeReport = (md5) => ({ status: 'ok', metadata: { md5, has_md5: true }, audio: { sample_rate: 44100, channels: 2, bit_depth: 16 } });
    let st = fs.statSync(p1);
    cache.files[p1] = { size: st.size, mtime_ms: st.mtimeMs, verify: false, deep: false, report: fakeReport('a'.repeat(32)) };
    st = fs.statSync(p2);
    cache.files[p2] = { size: st.size, mtime_ms: st.mtimeMs, verify: false, deep: false, report: fakeReport('a'.repeat(32)) };
    flaccache.saveCheckCache(cache, root);
    const artists = [
      { name: 'A', folder: path.join(root, 'A'), albums: [
        { name: 'AL', folder: path.join(root, 'A', 'AL'), tracks: [track(p1, 'Rip', 'X', 'AL', 200)] },
        { name: 'AL2', folder: path.join(root, 'A', 'AL2'), tracks: [track(p2, 'Rip', 'X', 'AL2', 200)] },
      ] },
    ];
    const r = await duplicates.scanDuplicates(artists, root);
    assert.strictEqual(r.groups.length, 1);
    assert.strictEqual(r.groups[0].kind, 'same-audio');
  });

  it('weak hints group similar title+duration across albums', async () => {
    const p1 = mk('A/AL/01.mp3');
    const p2 = mk('A/AL2/01.mp3');
    const artists = [
      { name: 'A', folder: path.join(root, 'A'), albums: [
        { name: 'AL', folder: path.join(root, 'A', 'AL'), tracks: [track(p1, 'Song (remaster)', 'X', 'AL', 200)] },
        { name: 'AL2', folder: path.join(root, 'A', 'AL2'), tracks: [track(p2, 'Song', 'X', 'AL2', 201)] },
      ] },
    ];
    const r = await duplicates.scanDuplicates(artists, root);
    assert.strictEqual(r.groups.length, 1);
    assert.strictEqual(r.groups[0].kind, 'possible-duplicate');
  });

  it('does not report copies inside a single album', async () => {
    const p1 = mk('A/AL/01.mp3');
    const p2 = mk('A/AL/02.mp3');
    const artists = [{ name: 'A', folder: path.join(root, 'A'), albums: [
      { name: 'AL', folder: path.join(root, 'A', 'AL'), tracks: [track(p1, 'S', 'X', 'AL', 200, 'mb-2'), track(p2, 'S', 'X', 'AL', 200, 'mb-2')] },
    ] }];
    const r = await duplicates.scanDuplicates(artists, root);
    assert.strictEqual(r.groups.length, 0);
  });

  it('classifies album completeness (continuous 1..N)', async () => {
    const mkTr = (n, tagged) => {
      const p = mk(`A/AL/${String(n).padStart(2, '0')}.mp3`);
      const values = tagged
        ? { title: ['T'], artist: ['X'], tracknumber: [String(n)], album: ['AL'], albumartist: ['X'], date: ['2001'] }
        : {};
      return { path: p, title: 'T', artist: 'X', album: 'AL', duration: 100, index_num: n, lrc_path: null, lrc_synced: null, instrumental: false, tags: b.tags.makeTagInfo(p, 'id3', values, [], null, false, 100, null) };
    };
    const artists = [{ name: 'A', folder: path.join(root, 'A'), albums: [
      { name: 'AL', folder: path.join(root, 'A', 'AL'), tracks: [mkTr(1, true), mkTr(3, true), mkTr(4, true)] },
    ] }];
    const r = await duplicates.scanDuplicates(artists, root);
    const a = r.albums[0];
    assert.strictEqual(a.complete, false, 'track 2 is missing → gappy');
    assert.deepStrictEqual(a.gaps, [2]);
    assert.strictEqual(a.incomplete_tags, 0, 'all three tracks carry complete tag sets');
  });
});
