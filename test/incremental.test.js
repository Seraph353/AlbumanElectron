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
  it('reuses cached albums whose signature is unchanged', async () => {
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

  it('rescans albums that gained a file', async () => {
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
