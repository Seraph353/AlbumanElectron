'use strict';
// Remux review-flow tests (src/backend/remux.js): sidecar remux with content
// verification, adopt (replace under the original name, backup kept) and
// discard. Synthetic-audio tests are gated on ffmpeg+flac (maybeIt
// convention, same as the spectral suite); the discard rules are pure fs.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
// XDG_CONFIG_HOME is redirected so a trained spectral profile on this
// machine can never change the verdicts asserted here.
process.env.XDG_CONFIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-remux-'));
const remux = require('../src/backend/remux');
const fc = require('../src/backend/flaccheck');

const haveTool = (name) => {
  const r = spawnSync(name, ['-version'], { timeout: 5000 });
  return !r.error && r.status === 0;
};
const maybeIt = (haveTool('ffmpeg') && haveTool('flac')) ? it : it.skip;

function runFfmpeg(args) {
  const r = spawnSync('ffmpeg', args, { timeout: 60000 });
  assert.strictEqual(r.status, 0, `ffmpeg setup failed: ${r.stderr}`);
}

describe('remux review flow (synthetic files)', () => {
  const DUR = 5;
  const makeWrapped = (dir) => {
    const src = path.join(dir, 'src.flac');
    runFfmpeg(['-v', 'error', '-y', '-f', 'lavfi',
      '-i', `anoisesrc=d=${DUR}:c=white:r=44100`, '-c:a', 'flac', src]);
    const wrapped = path.join(dir, 'lying.flac');
    runFfmpeg(['-v', 'error', '-y', '-i', src, '-c', 'copy', '-f', 'mp4', wrapped]);
    return wrapped;
  };

  maybeIt('remuxes to a verified sidecar without touching the original', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-rmx-'));
    const wrapped = makeWrapped(dir);
    const plan = await remux.planRemux(wrapped, {});
    assert.strictEqual(plan.ok, true, plan.reason);
    const res = await remux.runRemux(plan, {});
    assert.strictEqual(res.ok, true, res.message);
    assert.strictEqual(res.verified, 'decoded-md5', 'both sides must be MD5-compared');
    assert.ok(res.source_size > 0 && res.target_size > 0, 'sizes must be reported');
    assert.ok(fs.existsSync(plan.target), 'the sidecar copy must exist');
    const rep = await fc.probe(wrapped);
    assert.strictEqual(rep.needs_remux, true, 'the original must be untouched');
  });

  maybeIt('adopts a verified remux under the original name, keeping a backup', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-rmx-'));
    const wrapped = makeWrapped(dir);
    const plan = await remux.planRemux(wrapped, {});
    assert.strictEqual((await remux.runRemux(plan, {})).ok, true);
    const backup = wrapped + remux.BACKUP_SUFFIX;
    const r = remux.adoptRemux(wrapped, plan.target, {});
    assert.strictEqual(r.ok, true, r.message);
    assert.strictEqual(r.replaced, true);
    assert.ok(fs.existsSync(wrapped), 'the original name must now hold the remux');
    assert.ok(fs.existsSync(backup), 'the original must be preserved as a backup');
    assert.ok(!fs.existsSync(plan.target), 'the sidecar must be gone');
    const rep = await fc.probe(wrapped);
    assert.strictEqual(rep.native_flac, true, 'the adopted file is a native FLAC');
    const a = fc.decodedMd5(wrapped, rep.audio.bit_depth);
    const b = fc.decodedMd5(backup, rep.audio.bit_depth);
    assert.strictEqual(a, b, 'the adopted audio must be bit-identical to the original');
  });

  maybeIt('adopts without keeping a backup when keepBackup is false', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-rmx-'));
    const wrapped = makeWrapped(dir);
    const plan = await remux.planRemux(wrapped, {});
    assert.strictEqual((await remux.runRemux(plan, {})).ok, true);
    const backup = wrapped + remux.BACKUP_SUFFIX;
    const r = remux.adoptRemux(wrapped, plan.target, { keepBackup: false });
    assert.strictEqual(r.ok, true, r.message);
    assert.strictEqual(r.replaced, true);
    assert.strictEqual(r.backup, null, 'no backup may be reported');
    assert.ok(fs.existsSync(wrapped), 'the original name must now hold the remux');
    assert.ok(!fs.existsSync(backup), 'no backup file may be left behind');
    assert.ok(!fs.existsSync(plan.target), 'the sidecar must be gone');
    const rep = await fc.probe(wrapped);
    assert.strictEqual(rep.native_flac, true, 'the adopted file is a native FLAC');
  });

  maybeIt('refuses to adopt a missing, undecodable or self candidate', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-rmx-'));
    const wrapped = makeWrapped(dir);
    const missing = remux.adoptRemux(wrapped, path.join(dir, 'gone.flac'), {});
    assert.strictEqual(missing.ok, false);
    const junk = path.join(dir, 'junk.flac');
    fs.writeFileSync(junk, 'not a flac');
    const bad = remux.adoptRemux(wrapped, junk, {});
    assert.strictEqual(bad.ok, false, 'an undecodable candidate must be refused');
    const self = remux.adoptRemux(wrapped, wrapped, {});
    assert.strictEqual(self.ok, false, 'adopting the source itself must be refused');
    assert.ok(fs.existsSync(wrapped), 'nothing may change on refusal');
  });

  it('discards a declined copy and refuses the original', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-rmx-'));
    const orig = path.join(dir, 'orig.flac');
    const cand = path.join(dir, 'orig.remuxed.flac');
    fs.writeFileSync(orig, 'x');
    fs.writeFileSync(cand, 'y');
    assert.strictEqual(remux.discardRemux(orig, cand).ok, true);
    assert.ok(!fs.existsSync(cand));
    assert.ok(fs.existsSync(orig), 'the original must never be discarded');
    assert.strictEqual(remux.discardRemux(orig, orig).ok, false, 'must refuse the original itself');
    assert.strictEqual(remux.discardRemux(orig, path.join(dir, 'nope.flac')).ok, false);
  });
});
