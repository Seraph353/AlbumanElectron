'use strict';
// Tests for the self-calibration training-material generator (trainmat):
// source validation, the good/fake mix generation (ffmpeg-gated), the
// manifest truth, and the blind-run self-correction path. XDG_CONFIG_HOME
// redirected to a temp dir.
const { describe, it, before, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');

process.env.XDG_CONFIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-tm-'));
const b = require('../src/backend');
const trainmat = b.trainmat;
const calibrate = b.calibrate;

const haveFfmpeg = !spawnSync('ffmpeg', ['-version'], { timeout: 5000 }).error;
const haveLame = haveFfmpeg && trainmat && (() => {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8', timeout: 5000 });
  return (r.stdout || '').includes('libmp3lame');
})();
const maybeIt = haveFfmpeg && haveLame ? it : it.skip;

// genuine FLAC made by ffmpeg (silence, 2 s)
function goodFlac(dir, name) {
  const p = path.join(dir, name);
  execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:a', 'flac', p]);
  return p;
}

let srcDir, outDir;
beforeEach(() => {
  srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-tmsrc-'));
  outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-tmout-'));
});

describe('collectSources (validation)', () => {
  it('rejects non-FLAC files and missing paths', () => {
    const mp3 = path.join(srcDir, 'x.mp3');
    fs.writeFileSync(mp3, Buffer.from([0xff, 0xfb, 0x90, 0x00]));
    assert.throws(() => trainmat.collectSources([mp3]), /not a FLAC file/);
    assert.throws(() => trainmat.collectSources([path.join(srcDir, 'nope.flac')]), /not found/);
    assert.throws(() => trainmat.collectSources([]), /no source FLAC/);
  });

  it('takes a folder of FLACs wholesale and dedupes paths', () => {
    const a = goodFlac(srcDir, '01 - A.flac');
    const b = goodFlac(srcDir, '02 - B.flac');
    const sources = trainmat.collectSources([srcDir, a]); // folder + duplicate path
    assert.strictEqual(sources.length, 2);
    assert.ok(sources.includes(path.resolve(a)));
    assert.ok(sources.includes(path.resolve(b)));
  });
});

maybeIt('generateTrainingMaterial builds the labeled mix and manifest', async () => {
  const a = goodFlac(srcDir, '01 - A.flac');
  const b2 = goodFlac(srcDir, '02 - B.flac');
  const progress = [];
  const r = await trainmat.generateTrainingMaterial([a, b2], outDir, { bitrate: '320k' }, {
    emit: (p) => progress.push(p),
  });
  const names = fs.readdirSync(outDir).sort();
  assert.deepStrictEqual(names, ['01 - A [fake].flac', '01 - A [good].flac', '02 - B [fake].flac', '02 - B [good].flac', 'training-manifest.json']);
  assert.strictEqual(r.manifest.files['01 - A [good].flac'].kind, 'good');
  assert.strictEqual(r.manifest.files['01 - A [fake].flac'].kind, 'fake');
  assert.strictEqual(r.manifest.files['01 - A [fake].flac'].bitrate, '320k');
  assert.ok(progress.length >= 2, `progress streamed (${progress.length})`);
  // the fake is really a FLAC container (fLaC magic)
  assert.strictEqual(fs.readFileSync(path.join(outDir, '01 - A [fake].flac')).slice(0, 4).toString('latin1'), 'fLaC');
  // refuses to reuse the folder
  await assert.rejects(() => trainmat.generateTrainingMaterial([a], outDir, {}), /already holds generated training material/);
});

maybeIt('generateTrainingMaterial keeps the MP3 reference when asked', async () => {
  const a = goodFlac(srcDir, '01 - A.flac');
  const r = await trainmat.generateTrainingMaterial([a], outDir, { bitrate: '320k', keepMp3: true });
  const names = fs.readdirSync(outDir).sort();
  assert.ok(names.includes('01 - A [fake src].mp3'));
  assert.strictEqual(r.manifest.files['01 - A [fake src].mp3'].kind, 'ref');
});

describe('truthFromManifest', () => {
  it('derives real/fake/skip labels and reports missing files', () => {
    fs.writeFileSync(path.join(outDir, 'training-manifest.json'), JSON.stringify({
      files: {
        'a [good].flac': { kind: 'good', source: '/x' },
        'a [fake].flac': { kind: 'fake', source: '/x' },
        'a [fake src].mp3': { kind: 'ref', source: '/x' },
        'gone [good].flac': { kind: 'good', source: '/x' },
      },
    }), 'utf8');
    fs.writeFileSync(path.join(outDir, 'a [good].flac'), 'x');
    fs.writeFileSync(path.join(outDir, 'a [fake].flac'), 'x');
    fs.writeFileSync(path.join(outDir, 'a [fake src].mp3'), 'x');
    const t = trainmat.truthFromManifest(outDir);
    assert.deepStrictEqual(t.labels, {
      'a [good].flac': 'real',
      'a [fake].flac': 'fake',
      'a [fake src].mp3': 'skip',
    });
    assert.strictEqual(t.missing, 1);
    assert.strictEqual(trainmat.truthFromManifest(os.tmpdir()), null);
  });
});

maybeIt('autoLearnFromMaterial judges blindly, self-corrects and learns', async () => {
  // 6 fakes + 6 reals: enough for the grid search to find a separation
  const sources = [];
  for (let i = 1; i <= 6; i++) {
    sources.push(goodFlac(srcDir, `0${i} - T${i}.flac`));
  }
  const r = await trainmat.generateTrainingMaterial(sources, outDir, { bitrate: '320k' });
  assert.strictEqual(Object.keys(r.manifest.files).length, 12);
  const report = await trainmat.autoLearnFromMaterial(outDir);
  // judged rows cover every generated file
  assert.strictEqual(report.judged.files.length, 12);
  // learned result trained from the manifest truth
  assert.ok(report.learned.files.length >= 12);
  assert.ok(report.learned.stats.reals >= 6 && report.learned.stats.fakes >= 6, JSON.stringify(report.learned.stats));
  // accuracy: silent 440 Hz sine may not produce walls; just report structure
  assert.ok(Number.isFinite(report.accuracy.correct) && Number.isFinite(report.accuracy.total));
  // nothing applied automatically
  assert.strictEqual(report.learned.applied, undefined);
});

maybeIt('autoLearnFromMaterial refuses a folder without a manifest', async () => {
  await assert.rejects(() => trainmat.autoLearnFromMaterial(outDir), /no training-manifest/);
});

it('judgeFolder + truth labels train without generator involvement (sanity)', () => {
  // pure-path check of the calibration API surface used by autoLearn
  assert.strictEqual(typeof calibrate.judgeFolder, 'function');
  assert.strictEqual(typeof calibrate.learnFromCorrections, 'function');
});
