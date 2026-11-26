'use strict';
// End-to-end tests for the backend worker bridge (src/backend-worker.js):
// the same message protocol main.js uses, exercised without Electron.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const { Worker } = require('worker_threads');
const { spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

process.env.XDG_CONFIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-worker-test-'));

// The calibration bridge test decodes real audio, so it needs ffmpeg.
const haveFfmpeg = (() => {
  const r = spawnSync('ffmpeg', ['-version'], { timeout: 5000 });
  return !r.error && r.status === 0;
})();
const maybeIt = haveFfmpeg ? it : it.skip;

let worker;
let seq = 0;
function call(channel, ...args) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const onMessage = (msg) => {
      if (msg.id !== id || msg.progress) return; // progress updates are not the reply
      worker.off('message', onMessage);
      if (msg.ok) resolve(msg.result);
      else reject(new Error(msg.error));
    };
    worker.on('message', onMessage);
    worker.postMessage({ id, channel, args });
  });
}

before(async () => {
  worker = new Worker(path.join(__dirname, '..', 'src', 'backend-worker.js'));
  worker.on('error', (e) => { throw e; });
});
after(async () => { await worker.terminate(); });

describe('backend worker bridge', () => {
  it('answers pure calls', async () => {
    const { changes, errors } = await call('tags:parsePaste', 'title = Hi\nx = 1');
    assert.deepStrictEqual(errors, ["line 2: unknown field 'x'"]);
    assert.strictEqual(changes.title, 'Hi');
  });

  it('rejects unknown channels', async () => {
    await assert.rejects(() => call('nope:nope'), /unknown channel/);
  });

  it('propagates handler errors as rejections', async () => {
    await assert.rejects(
      () => call('changes:append', '/nonexistent-parent-dir/changes.txt', { text: 'x' }),
      /ENOENT|no such file/i);
  });

  it('scans a library without crashing on junk files', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-wlib-'));
    fs.mkdirSync(path.join(root, 'Artist', 'Album'), { recursive: true });
    fs.writeFileSync(path.join(root, 'Artist', 'Album', '01.mp3'), 'not audio');
    const artists = await call('library:scan', root);
    assert.strictEqual(artists.length, 1);
    assert.strictEqual(artists[0].name, 'Artist');
    const track = artists[0].albums[0].tracks[0];
    assert.ok(track.path.endsWith('01.mp3'));
    assert.ok(track.tags, 'worker must answer even when a file is unreadable junk');
  });

  it('streams repair scan progress and returns the read-only draft', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-wrep-'));
    fs.mkdirSync(path.join(root, 'Artist', 'Album'), { recursive: true });
    const files = ['01.mp3', '02.mp3'].map(n => {
      const p = path.join(root, 'Artist', 'Album', n);
      fs.writeFileSync(p, Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00]));
      return p;
    });
    const id = ++seq;
    const progress = [];
    const result = await new Promise((resolve, reject) => {
      const onMessage = (msg) => {
        if (msg.id !== id) return;
        if (msg.progress) { progress.push(msg.progress); return; }
        worker.off('message', onMessage);
        if (msg.ok) resolve(msg.result);
        else reject(new Error(msg.error));
      };
      worker.on('message', onMessage);
      worker.postMessage({ id, channel: 'repair:scanPaths', args: [files] });
    });
    assert.strictEqual(result.summary.scanned, 2);
    assert.strictEqual(result.summary.files_with_issues, 0);
    assert.strictEqual(result.records.length, 2);
    assert.ok(result.records.every(r => !r.error), 'untagged MP3s must draft clean, not fail');
    assert.deepStrictEqual(progress, [{ done: 1, total: 2 }, { done: 2, total: 2 }]);
  });

  it('handles concurrent calls without crossing responses', async () => {
    const [a, b, c] = await Promise.all([
      call('tags:parsePaste', 'artist = A'),
      call('tags:parsePaste', 'artist = B'),
      call('lyrics:isSynced', '[00:12.00]hello'),
    ]);
    assert.strictEqual(a.changes.artist, 'A');
    assert.strictEqual(b.changes.artist, 'B');
    assert.strictEqual(c, true);
  });

  it('streams checkPaths progress ahead of the final reply', async () => {    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-wflac-'));
    fs.mkdirSync(path.join(root, 'Artist', 'Album'), { recursive: true });
    fs.writeFileSync(path.join(root, 'Artist', 'Album', '01.flac'), 'junk');
    fs.writeFileSync(path.join(root, 'Artist', 'Album', '02.flac'), 'junk');
    const id = ++seq;
    const progress = [];
    const reply = new Promise((resolve, reject) => {
      const onMessage = (msg) => {
        if (msg.id !== id) return;
        if (msg.progress) { progress.push(msg.progress); return; }
        worker.off('message', onMessage);
        if (msg.ok) resolve(msg.result);
        else reject(new Error(msg.error));
      };
      worker.on('message', onMessage);
    });
    worker.postMessage({ id, channel: 'flaccheck:checkPaths', args: [[root], {}] });
    const sum = await reply;
    assert.strictEqual(sum.scanned, 2);
    assert.strictEqual(progress.length, 2, 'one progress event per file');
    assert.strictEqual(progress[0].done, 1);
    assert.strictEqual(progress[0].total, 2);
    assert.ok(progress[0].path.endsWith('01.flac'));
    assert.ok('is_lossy' in progress[0] && 'needs_remux' in progress[0], 'flags for the results filters');
  });

  maybeIt('streams calibrate judge progress ahead of the final reply', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-wcal-'));
    const gen = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'anoisesrc=d=2:c=white:r=44100',
      path.join(dir, '01.flac')], { timeout: 60000 });
    assert.strictEqual(gen.status, 0, `ffmpeg failed: ${gen.stderr}`);
    const id = ++seq;
    const progress = [];
    const reply = new Promise((resolve, reject) => {
      const onMessage = (msg) => {
        if (msg.id !== id) return;
        if (msg.progress) { progress.push(msg.progress); return; }
        worker.off('message', onMessage);
        if (msg.ok) resolve(msg.result);
        else reject(new Error(msg.error));
      };
      worker.on('message', onMessage);
    });
    worker.postMessage({ id, channel: 'calibrate:judge', args: [dir] });
    const res = await reply;
    assert.strictEqual(res.files.length, 1);
    assert.strictEqual(res.files[0].measurable, true, 'white noise must be measurable');
    assert.strictEqual(progress.length, 1, 'one progress event per measured file');
    assert.strictEqual(progress[0].done, 1);
    assert.strictEqual(progress[0].total, 1);
    assert.ok(String(progress[0].note).endsWith('01.flac'), 'the note names the file being measured');
  });

  it('discards a declined remux copy through the bridge', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-wdiscard-'));
    const orig = path.join(dir, 'orig.flac');
    const cand = path.join(dir, 'orig.remuxed.flac');
    fs.writeFileSync(orig, 'x');
    fs.writeFileSync(cand, 'y');
    const res = await call('remux:discard', orig, cand);
    assert.strictEqual(res.ok, true);
    assert.ok(!fs.existsSync(cand), 'the copy must be gone');
    assert.ok(fs.existsSync(orig), 'the original must survive');
    const refused = await call('remux:discard', orig, orig);
    assert.strictEqual(refused.ok, false, 'the bridge must refuse to discard the original');
  });
});
