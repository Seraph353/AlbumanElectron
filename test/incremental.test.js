'use strict';
// Regression tests for Q2 (single-decode spectrogram) and Q3 (incremental
// rescan). XDG_CONFIG_HOME is redirected so cache writes stay in temp.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

process.env.XDG_CONFIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-q23-'));
const b = require('../src/backend');

const haveFfmpeg = (() => {
  const r = spawnSync('ffmpeg', ['-version'], { timeout: 5000 });
  return !r.error && r.status === 0;
})();
const maybeIt = haveFfmpeg ? it : it.skip;

function makeAudio(f, title) {
  const ext = path.extname(f);
  const codec = ext === '.flac' ? 'flac' : 'libmp3lame';
  const args = ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', codec];
  if (title) args.push('-metadata', `title=${title}`);
  args.push(f);
  const r = spawnSync('ffmpeg', args, { timeout: 30000 });
  assert.strictEqual(r.status, 0, `ffmpeg setup failed: ${r.stderr}`);
  return f;
}

describe('spectrogram (Q2)', () => {
  maybeIt('renders a valid PNG from a single decode', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-spec-'));
    const f = makeAudio(path.join(dir, 't.flac'), null);
    const png = await b.flaccheck.renderSpectrogram(f, 1, 720, 360, 0);
    assert.ok(png && png.length > 1000, 'spectrogram should produce image data');
    assert.ok(png[0] === 0x89 && png[1] === 0x50 && png[2] === 0x4e && png[3] === 0x47,
      'output must be a PNG');
  });
});

describe('incremental rescan (Q3)', () => {
  maybeIt('reuses cached albums whose signature is unchanged', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-incr-lib-'));
    fs.mkdirSync(path.join(root, 'A1', 'AlbA'), { recursive: true });
    fs.mkdirSync(path.join(root, 'A2', 'AlbB'), { recursive: true });
    makeAudio(path.join(root, 'A1', 'AlbA', '01.mp3'), 'TrackA');
    makeAudio(path.join(root, 'A2', 'AlbB', '01.mp3'), 'TrackB');
    const artists = await b.library.scanLibrary(root);
    await b.library.saveLibraryCache(root, artists, b.library.folderSignature(root));

    // count tag reads during a rescan after touching only AlbA
    const tags = require('../src/backend/tags');
    const orig = tags.readInfo;
    const reads = [];
    tags.readInfo = async (p) => { reads.push(p); return orig(p); };
    try {
      const now = new Date();
      fs.utimesSync(path.join(root, 'A1', 'AlbA', '01.mp3'), now, now);
      const fresh = await b.library.scanLibrary(root);
      assert.ok(reads.some(p => p.includes('AlbA')), 'changed album must be rescanned');
      assert.ok(!reads.some(p => p.includes('AlbB')), 'unchanged album must come from the cache');
      const albB = fresh.find(a => a.name === 'A2').albums[0];
      assert.strictEqual(albB.tracks[0].title, 'TrackB', 'cached track data intact');
      assert.strictEqual(albB.tracks[0].tags.backend, 'id3', 'cached tag payload intact');
    } finally { tags.readInfo = orig; }
  });

  maybeIt('rescans albums that gained a file', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-incr-lib2-'));
    fs.mkdirSync(path.join(root, 'A1', 'AlbA'), { recursive: true });
    makeAudio(path.join(root, 'A1', 'AlbA', '01.mp3'), 'TrackA');
    const artists = await b.library.scanLibrary(root);
    await b.library.saveLibraryCache(root, artists, b.library.folderSignature(root));

    makeAudio(path.join(root, 'A1', 'AlbA', '02.mp3'), 'TrackA2');
    const fresh = await b.library.scanLibrary(root);
    const albA = fresh[0].albums[0];
    assert.strictEqual(albA.tracks.length, 2, 'new file must appear');
    assert.strictEqual(albA.tracks[1].title, 'TrackA2');
  });
});

describe('per-root cache retention (Q8)', () => {
  // Junk files are enough: the cache stores the model, and titles fall
  // back to the filename — no ffmpeg needed for these.
  function junkLibrary(root, artist, album, track) {
    fs.mkdirSync(path.join(root, artist, album), { recursive: true });
    fs.writeFileSync(path.join(root, artist, album, track), 'not audio');
  }
  function legacyFile() {
    return path.join(process.env.XDG_CONFIG_HOME, 'albuman', 'library_cache.json');
  }

  it('keeps a separate cache per library root (restart-fast for each)', async () => {
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-q8-a-'));
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-q8-b-'));
    junkLibrary(rootA, 'A1', 'AlbA', '01 - TrackA.mp3');
    junkLibrary(rootB, 'A2', 'AlbB', '01 - TrackB.mp3');
    const artistsA = await b.library.scanLibrary(rootA);
    await b.library.saveLibraryCache(rootA, artistsA, b.library.folderSignature(rootA));
    const artistsB = await b.library.scanLibrary(rootB);
    await b.library.saveLibraryCache(rootB, artistsB, b.library.folderSignature(rootB));

    // B's save must not have discarded A's cache (the old single-file
    // behaviour) — both roots reload instantly, also across restarts:
    // loadLibraryCache is a pure disk read, no in-memory state involved.
    const loadedA = b.library.loadLibraryCache(rootA);
    assert.ok(loadedA, 'root A cache must survive root B being cached');
    assert.strictEqual(loadedA[0].name, 'A1');
    assert.strictEqual(loadedA[0].albums[0].tracks[0].title, 'TrackA');
    const loadedB = b.library.loadLibraryCache(rootB);
    assert.ok(loadedB, 'root B cache must load');
    assert.strictEqual(loadedB[0].albums[0].tracks[0].title, 'TrackB');
    // and the incremental rescan of A still reuses A's own cache
    const freshA = await b.library.scanLibrary(rootA);
    assert.strictEqual(freshA[0].albums[0].tracks[0].title, 'TrackA');
  });

  it('reads a legacy single-file cache and migrates it away on save', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-q8-leg-'));
    junkLibrary(root, 'A1', 'AlbA', '01 - TrackA.mp3');
    const artists = await b.library.scanLibrary(root);
    await b.library.saveLibraryCache(root, artists, b.library.folderSignature(root));
    // simulate the pre-per-root state: only the legacy file exists
    fs.renameSync(b.library.cachePath(root), legacyFile());

    const loaded = b.library.loadLibraryCache(root);
    assert.ok(loaded, 'legacy cache for this root must still be honoured');
    assert.strictEqual(loaded[0].albums[0].tracks[0].title, 'TrackA');

    await b.library.saveLibraryCache(root, artists, b.library.folderSignature(root));
    assert.ok(fs.existsSync(b.library.cachePath(root)), 'per-root file written');
    assert.ok(!fs.existsSync(legacyFile()), 'legacy file for this root must be cleaned up');
    assert.strictEqual(b.library.loadLibraryCache(root)[0].name, 'A1');
  });

  it('never migrates away a legacy cache that belongs to another root', async () => {
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-q8-mix-a-'));
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-q8-mix-b-'));
    junkLibrary(rootA, 'A1', 'AlbA', '01 - TrackA.mp3');
    junkLibrary(rootB, 'A2', 'AlbB', '01 - TrackB.mp3');
    const artistsA = await b.library.scanLibrary(rootA);
    await b.library.saveLibraryCache(rootA, artistsA, b.library.folderSignature(rootA));
    fs.renameSync(b.library.cachePath(rootA), legacyFile()); // legacy holds root A

    const artistsB = await b.library.scanLibrary(rootB);
    await b.library.saveLibraryCache(rootB, artistsB, b.library.folderSignature(rootB));
    assert.ok(fs.existsSync(legacyFile()), "B's save must not delete A's legacy cache");
    assert.strictEqual(b.library.loadLibraryCache(rootA)[0].name, 'A1',
      'root A still loads from the untouched legacy file');
  });
});
