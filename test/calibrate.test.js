'use strict';
// Calibration tests for src/backend/calibrate.js.
// - The pure threshold search runs everywhere (synthetic evidence, no
//   ffmpeg needed) and must never suggest thresholds that flag a real.
// - Profile persistence and the shipped-defaults fallback run everywhere.
// - The end-to-end corpus calibration is gated on ffmpeg (maybeIt
//   convention): white-noise FLACs are genuine, MP3 transcodes of them
//   are fakes, and the learned thresholds must separate the two.
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
process.env.XDG_CONFIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-calibrate-'));
const cal = require('../src/backend/calibrate');
const fc = require('../src/backend/flaccheck');
const profile = require('../src/backend/spectral-profile');

const haveFfmpeg = (() => {
  const r = spawnSync('ffmpeg', ['-version'], { timeout: 5000 });
  return !r.error && r.status === 0;
})();
const maybeIt = haveFfmpeg ? it : it.skip;

// evidence shorthand: a fake with a wall at 20 kHz / -20 dB, a real with
// energy to 21.9 kHz and no wall.
const fakeAt = (hz, db) => ({ rolloff0: false, wall_hz: hz, wall_db: db });
const realNoWall = () => ({ rolloff0: false, wall_hz: null, wall_db: null });

describe('threshold search (pure)', () => {
  it('finds thresholds that fire every fake and pass every real', () => {
    const fakes = [fakeAt(20000, -20), fakeAt(19900, -18), fakeAt(20500, -25)];
    const reals = [realNoWall(), realNoWall(), fakeAt(21000, -8)]; // shallow wall far up
    const res = cal.calibrateFromFacts(fakes, reals);
    assert.ok(res.feasible, 'a separable corpus must be feasible');
    assert.ok(res.suggestion, 'a suggestion must exist');
    for (const f of fakes) assert.ok(cal.fires(f, res.suggestion.wallDb, res.suggestion.edgeLimit), 'every fake must fire');
    for (const r of reals) assert.ok(!cal.fires(r, res.suggestion.wallDb, res.suggestion.edgeLimit), 'no real may fire');
    assert.ok(res.stats.looFakes, 'leave-one-out must run with 3 fakes');
  });

  it('reports infeasible instead of forcing a bad suggestion', () => {
    // a real that fires under any thresholds makes zero false positives
    // impossible — the search must say so, not pretend.
    const fakes = [fakeAt(20000, -20)];
    const reals = [{ rolloff0: true, wall_hz: null, wall_db: null }];
    const res = cal.calibrateFromFacts(fakes, reals);
    assert.ok(!res.feasible);
    assert.ok(res.reason, 'an infeasible corpus must come with a reason');
  });

  it('prefers the widest genuine safety margin among feasible candidates', () => {
    const fakes = [fakeAt(19000, -30)];
    const reals = [realNoWall(), fakeAt(21000, -10)];
    const res = cal.calibrateFromFacts(fakes, reals);
    assert.ok(res.feasible);
    // the real at -10 dB / 21 kHz sets the boundary: the learned wall must
    // sit below -10 dB and the edge below 21 kHz, with margin to spare.
    assert.ok(res.suggestion.wallDb < -10, 'learned wall must be deeper than the shallowest real wall');
    assert.ok(res.suggestion.edgeLimit < 21000, 'learned edge must sit below the highest real wall');
  });

  it('counts reference MP3s for sensitivity without scoring them', () => {
    const res = cal.calibrateFromFacts([fakeAt(20000, -20)], [realNoWall()], [fakeAt(20100, -22)]);
    assert.strictEqual(res.stats.refs, 1);
    assert.strictEqual(res.stats.refsFired, 1, 'a lossy reference should fire under sane thresholds');
  });
});

describe('profile persistence and fallback', () => {
  beforeEach(() => { profile.resetProfile(); fc.applySpectralProfile(); });

  it('runs as shipped when no profile exists', () => {
    assert.strictEqual(profile.loadProfile(), null, 'no profile in a fresh config dir');
    const active = fc.activeSpectralProfile();
    assert.deepStrictEqual(active.active, null);
    assert.deepStrictEqual(active.effective, active.builtin, 'effective thresholds must equal the shipped defaults');
  });

  it('applies a saved profile and reverts on reset', () => {
    cal.saveLearned({ wallDb: -12.5, edgeLimit: 20000 });
    assert.strictEqual(fc.SPEC.wallDb, -12.5);
    assert.strictEqual(fc.SPEC.edgeLimit, 20000);
    const active = fc.activeSpectralProfile();
    assert.strictEqual(active.active.wallDb, -12.5, 'the learned profile must be reported as active');
    assert.deepStrictEqual(active.builtin, { wallDb: -15.5, edgeLimit: 20700 }, 'builtin defaults must never change');

    cal.resetLearned();
    assert.strictEqual(fc.SPEC.wallDb, -15.5, 'reset must restore the shipped wall threshold');
    assert.strictEqual(fc.SPEC.edgeLimit, 20700, 'reset must restore the shipped edge threshold');
    assert.strictEqual(profile.loadProfile(), null, 'reset must remove the profile file');
  });

  it('rejects out-of-range profiles and keeps the defaults', () => {
    assert.throws(() => profile.saveProfile({ wallDb: 5, edgeLimit: 20000 }), 'nonsense values must not be savable');
    assert.strictEqual(profile.loadProfile(), null);
    fs.writeFileSync(profile.profilePath(), JSON.stringify({ wallDb: 999, edgeLimit: 20000 }));
    assert.strictEqual(profile.loadProfile(), null, 'a corrupt profile file must be ignored');
    fc.applySpectralProfile();
    assert.strictEqual(fc.SPEC.wallDb, -15.5, 'a corrupt profile must leave the defaults active');
  });
});

describe('guess & correct (interactive labeling)', () => {
  it('refuses to learn from a folder that was never judged', () => {
    assert.throws(() => cal.learnFromCorrections(path.join(os.tmpdir(), 'albuman-never-judged'), {}),
      /guess first/);
  });

  maybeIt('guesses an unlabeled folder and learns from corrections', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-cal-label-'));
    const run = (args) => {
      const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args], { timeout: 60000 });
      assert.strictEqual(r.status, 0, `ffmpeg failed: ${r.stderr}`);
    };
    const DUR = 30;
    run(['-f', 'lavfi', '-i', `anoisesrc=d=${DUR}:c=white:r=44100`, path.join(dir, 'genuine.flac')]);
    const mp3 = path.join(dir, 'bad.mp3');
    run(['-f', 'lavfi', '-i', `anoisesrc=d=${DUR}:c=pink:r=44100`, '-c:a', 'libmp3lame', '-b:a', '128k', mp3]);
    run(['-i', mp3, path.join(dir, 'bad.flac')]);

    // the detector guesses without being told the labels; the measurement
    // streams one progress event per file (rel name as the note)
    const seen = [];
    const judged = await cal.judgeFolder(dir, (done, total, note) => seen.push({ done, total, note }));
    const byRel = new Map(judged.files.map(f => [f.rel, f]));
    assert.strictEqual(byRel.get('genuine.flac').guess, false, 'full-band noise must be guessed genuine');
    assert.strictEqual(byRel.get('bad.flac').guess, true, 'the MP3 transcode must be guessed FAKE');
    assert.strictEqual(byRel.get('bad.mp3').guess, true, 'the bare MP3 must be guessed FAKE');
    assert.deepStrictEqual(seen.map(s => s.done), [1, 2, 3], 'one progress event per file, in order');
    assert.ok(seen.every(s => s.total === 3), 'the total must cover the whole folder');
    assert.deepStrictEqual(seen.map(s => s.note).sort(), ['bad.flac', 'bad.mp3', 'genuine.flac']);

    // uncorrected rows keep their guess as the label
    const asGuessed = cal.learnFromCorrections(dir, {});
    assert.ok(asGuessed.feasible, 'guess-derived labels must separate');
    assert.strictEqual(asGuessed.corrections, 0);
    assert.ok(asGuessed.suggestion);

    // explicit labels override the guesses — inverting them must make
    // the corpus infeasible (a no-wall "fake" can never fire)
    const inverted = cal.learnFromCorrections(dir, { 'genuine.flac': 'fake', 'bad.flac': 'real' });
    assert.ok(!inverted.feasible, 'user labels must override the system guesses');

    // corrections and skips reshape the corpus
    const corrected = cal.learnFromCorrections(dir, { 'bad.mp3': 'skip', 'genuine.flac': 'real' });
    assert.ok(corrected.feasible);
    assert.strictEqual(corrected.corrections, 1, 'the skip on bad.mp3 is a correction');
    assert.strictEqual(corrected.stats.fakes, 1, 'the skipped MP3 must not train');
    assert.strictEqual(corrected.stats.reals, 1);
    for (const f of corrected.files) {
      if (f.label === 'fake') assert.strictEqual(f.fresh, true, `${f.rel} must fire under the learned thresholds`);
      if (f.label === 'real') assert.strictEqual(f.fresh, false, `${f.rel} must pass under the learned thresholds`);
    }

    // a one-sided label set is refused rather than silently learned
    assert.throws(() => cal.learnFromCorrections(dir, { 'genuine.flac': 'real', 'bad.flac': 'real', 'bad.mp3': 'real' }),
      /at least one fake and one genuine/);
  });
});

describe('end-to-end corpus calibration', () => {
  maybeIt('learns thresholds from a synthetic corpus', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-cal-e2e-'));
    const fakesDir = path.join(dir, 'fakes'); const realsDir = path.join(dir, 'reals'); const refDir = path.join(dir, 'ref');
    fs.mkdirSync(fakesDir); fs.mkdirSync(realsDir); fs.mkdirSync(refDir);
    const run = (args) => {
      const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args], { timeout: 60000 });
      assert.strictEqual(r.status, 0, `ffmpeg failed: ${r.stderr}`);
    };
    const DUR = 30;
    // genuine: full-band white noise, straight to FLAC
    run(['-f', 'lavfi', '-i', `anoisesrc=d=${DUR}:c=white:r=44100`, path.join(realsDir, 'r1.flac')]);
    run(['-f', 'lavfi', '-i', `anoisesrc=d=${DUR}:c=white:r=44100`, path.join(realsDir, 'r2.flac')]);
    // fakes: pink noise squeezed through 128 kbps MP3, then FLAC — the
    // codec cutoff is a genuine cliff against pink noise's falling spectrum
    // (white noise hides it; same recipe as flaccheck-spectral.test.js)
    const mp3 = path.join(refDir, 'f1.mp3');
    run(['-f', 'lavfi', '-i', `anoisesrc=d=${DUR}:c=pink:r=44100`, '-c:a', 'libmp3lame', '-b:a', '128k', mp3]);
    run(['-i', mp3, path.join(fakesDir, 'f1.flac')]);
    const mp3b = path.join(refDir, 'f2.mp3');
    run(['-f', 'lavfi', '-i', `anoisesrc=d=${DUR}:c=pink:r=44100`, '-c:a', 'libmp3lame', '-b:a', '128k', mp3b]);
    run(['-i', mp3b, path.join(fakesDir, 'f2.flac')]);

    // the measurement streams one progress event per file across all
    // three corpora, fakes first, with a shared running total
    const seen = [];
    const res = await cal.calibrate({ fakes: fakesDir, reals: realsDir, ref: refDir },
      (done, total, note) => seen.push({ done, total, note }));
    assert.ok(res.feasible, `synthetic corpus must be separable (${res.reason})`);
    assert.ok(res.suggestion);
    for (const f of res.files.filter(x => x.cat === 'fake')) {
      assert.strictEqual(f.fresh, true, `${f.rel} must fire under the learned thresholds`);
    }
    for (const f of res.files.filter(x => x.cat === 'real')) {
      assert.strictEqual(f.fresh, false, `${f.rel} must pass under the learned thresholds`);
    }
    assert.strictEqual(res.stats.refsFired, res.stats.refs, 'the reference MP3s must fire (sensitivity)');
    assert.deepStrictEqual(seen.map(s => s.done), [1, 2, 3, 4, 5, 6]);
    assert.ok(seen.every(s => s.total === 6), 'the total must cover fakes + reals + refs');
    assert.ok(seen[0].note.startsWith('fake: '), 'fakes are measured first');
    assert.ok(seen[2].note.startsWith('real: '), 'reals follow the fakes');
    assert.ok(seen[4].note.startsWith('ref: '), 'reference MP3s are measured last');
  });
});
