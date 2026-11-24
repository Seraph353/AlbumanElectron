'use strict';
// Regression tests for the remediation commit (B1 metadata preservation,
// cache signature round-trip, bare-session restore). XDG_CONFIG_HOME is
// redirected to a temp dir so cache/backup writes never touch real config.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

process.env.XDG_CONFIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-test-'));
const b = require('../src/backend');

const haveFfmpeg = (() => {
  const r = spawnSync('ffmpeg', ['-version'], { timeout: 5000 });
  return !r.error && r.status === 0;
})();
const maybeIt = haveFfmpeg ? it : it.skip;

function makeFlac(dir, name, extraMeta) {
  const f = path.join(dir, name);
  const args = ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
    '-c:a', 'flac', '-metadata', 'title=OldTitle', '-metadata', 'artist=A', '-metadata', 'album=Al'];
  for (const m of extraMeta) args.push('-metadata', m);
  args.push(f);
  const r = spawnSync('ffmpeg', args, { timeout: 30000 });
  assert.strictEqual(r.status, 0, `ffmpeg setup failed: ${r.stderr}`);
  return f;
}
function rawTags(f) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format_tags', '-of', 'json', f],
    { encoding: 'utf8', timeout: 30000 });
  assert.strictEqual(r.status, 0, `ffprobe failed: ${r.stderr}`);
  return (JSON.parse(r.stdout).format || {}).tags || {};
}

describe('writeTags preserves non-canonical metadata (B1)', () => {
  maybeIt('keeps REPLAYGAIN/custom/LYRICS comments when setting and deleting fields', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-b1-'));
    const f = makeFlac(dir, 't.flac',
      ['REPLAYGAIN_TRACK_GAIN=-3.00 dB', 'MOOD=happy', 'LYRICS=la la la']);
    const ok = await b.tags.writeTags(f, { genre: 'Rock', artist: null });
    assert.strictEqual(ok, true, 'writeTags should succeed');
    const tags = rawTags(f);
    assert.strictEqual(tags.title, 'OldTitle', 'untouched canonical field survives');
    assert.strictEqual(tags.album, 'Al', 'untouched canonical field survives');
    assert.strictEqual(tags.genre, 'Rock', 'new value written');
    assert.strictEqual(tags.REPLAYGAIN_TRACK_GAIN, '-3.00 dB', 'REPLAYGAIN must survive');
    assert.strictEqual(tags.MOOD, 'happy', 'custom comment must survive');
    assert.strictEqual(tags.LYRICS, 'la la la', 'embedded-lyrics comment must survive');
    const after = await b.tags.readInfo(f);
    assert.strictEqual((after.values.artist || [])[0] || '', '', 'deleted field reads back empty');
  });
});

describe('library cache signature (B7 round-trip)', () => {
  it('saves and loads a 3-part signature, and detects renames', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-cache-'));
    fs.mkdirSync(path.join(root, 'Artist', 'Album'), { recursive: true });
    const f = path.join(root, 'Artist', 'Album', '01.mp3');
    fs.writeFileSync(f, 'x');
    const sig = b.library.folderSignature(root);
    assert.strictEqual(sig.length, 3, 'signature must be [count, newest, names]');
    await b.library.saveLibraryCache(root, [], sig);
    const loaded = b.library.loadLibraryCache(root);
    assert.notStrictEqual(loaded, null, 'freshly saved cache must load (length check regression)');
    // rename: same count, same mtime — only the names component differs
    fs.renameSync(f, path.join(root, 'Artist', 'Album', '02.mp3'));
    const stale = b.library.loadLibraryCache(root);
    assert.strictEqual(stale, null, 'rename must invalidate the cache via the names component');
  });
});

describe('restore accepts bare session names (B2)', () => {
  it('restores from a session listed by backupSessions()', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-restore-'));
    fs.mkdirSync(path.join(root, 'Artist', 'Album'), { recursive: true });
    const f = path.join(root, 'Artist', 'Album', '01.mp3');
    fs.writeFileSync(f, 'original');
    const sess = b.tags.backupFiles([f], root);
    assert.ok(sess, 'backupFiles should create a session');
    const bare = b.tags.backupSessions()[0];
    assert.ok(bare, 'backupSessions should list the session');
    assert.ok(!path.isAbsolute(bare), 'backupSessions lists bare names');
    fs.writeFileSync(f, 'modified');
    const [n, errors] = b.tags.restoreFiles([f], root, bare);
    assert.strictEqual(n, 1, `restore via bare name should work, errors: ${JSON.stringify(errors)}`);
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(fs.readFileSync(f, 'utf8'), 'original', 'file content restored');
  });
});
