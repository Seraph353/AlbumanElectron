'use strict';
// Tests for multi-disc inference (C04 / B12): CD1/CD2/Disc 2 subfolders
// get an inferred discnumber, per-disc track numbering is preserved,
// non-disc subfolders stay disc=null, and the cache round-trips the
// disc field (CACHE_VERSION 5).
const { describe, it, before, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.XDG_CONFIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-md-'));
const b = require('../src/backend');
const library = b.library;

let root;
function mkTrack(...segs) {
  const p = path.join(root, ...segs);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00]));
  return p;
}
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-mdlib-')); });

describe('collectAlbumFiles (C04/B12)', () => {
  it('infers disc numbers from CD/Disc subfolders', () => {
    mkTrack('Artist', 'Album', '01 - Top.mp3');
    mkTrack('Artist', 'Album', 'CD1', '01 - First.mp3');
    mkTrack('Artist', 'Album', 'CD2', '01 - Second.mp3');
    mkTrack('Artist', 'Album', 'Disc 2', '02 - Alt.mp3');
    mkTrack('Artist', 'Album', 'Bonus', '01 - Not a disc.mp3');
    const files = library.collectAlbumFiles(path.join(root, 'Artist', 'Album'));
    const byName = Object.fromEntries(files.map(f => [path.basename(f.path), f.disc]));
    assert.strictEqual(byName['01 - Top.mp3'], null);
    assert.strictEqual(byName['01 - First.mp3'], 1);
    assert.strictEqual(byName['01 - Second.mp3'], 2);
    assert.strictEqual(byName['02 - Alt.mp3'], 2, 'Disc 2 also matches');
    assert.strictEqual(byName['01 - Not a disc.mp3'], null, 'unrecognised subfolder is not a disc');
  });
});

describe('scanLibrary with discs', () => {
  it('keeps per-disc numbering and orders by disc then track', async () => {
    mkTrack('A', 'Live', 'CD1', '02 - B2.mp3');
    mkTrack('A', 'Live', 'CD1', '01 - B1.mp3');
    mkTrack('A', 'Live', 'CD2', '01 - C1.mp3');
    mkTrack('A', 'Live', '00 - Studio.mp3');
    const artists = await library.scanLibrary(root);
    const album = artists[0].albums[0];
    const order = album.tracks.map(t => `${t.disc == null ? '-' : t.disc}:${t.index_num}:${t.title}`);
    assert.deepStrictEqual(order, [
      '-:0:Studio', // unnamed → title from filename sans number
      '1:1:B1',
      '1:2:B2',
      '2:1:C1',
    ]);
    const c1 = album.tracks.find(t => t.title.includes('C1'));
    assert.strictEqual(c1.disc, 2);
  });

  it('caches and reloads the disc field (version 5)', async () => {
    mkTrack('A', 'Live', 'CD2', '03 - Late.mp3');
    const artists = await library.scanLibrary(root);
    const sig = library.folderSignature(root);
    await library.saveLibraryCache(root, artists, sig);
    const loaded = library.loadLibraryCache(root);
    assert.ok(loaded, 'cache loads');
    const t = loaded[0].albums[0].tracks[0];
    assert.strictEqual(t.disc, 2);
    assert.strictEqual(t.index_num, 3);
    const raw = JSON.parse(fs.readFileSync(library.cachePath(root), 'utf8'));
    assert.strictEqual(raw.cache_version, 5);
  });

  it('reloadTrackTags re-derives the disc for a moved file', async () => {
    const p = mkTrack('A', 'Live', 'CD1', '05 - Move.mp3');
    const t = await library.reloadTrackTags(p);
    assert.strictEqual(t.disc, 1);
    assert.strictEqual(t.index_num, 5);
  });
});
