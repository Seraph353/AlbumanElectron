'use strict';
// Spectral heuristic tests for src/backend/flaccheck.js.
//
// - FFT/maths invariants and album-context rules run everywhere.
// - Synthetic-audio field tests are gated on ffmpeg (maybeIt convention,
//   same as incremental/remediation suites).
// - The corpus smoke test additionally requires the context/ ground-truth
//   folders; the full 27-file corpus run lives in
//   dev/spectral-validation/verify.js.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
// XDG_CONFIG_HOME is redirected so a trained spectral profile on this
// machine can never change the default-threshold verdicts asserted here.
process.env.XDG_CONFIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-spectral-'));
const fc = require('../src/backend/flaccheck');

const haveFfmpeg = (() => {
  const r = spawnSync('ffmpeg', ['-version'], { timeout: 5000 });
  return !r.error && r.status === 0;
})();
const maybeIt = haveFfmpeg ? it : it.skip;

function runFfmpeg(args) {
  const r = spawnSync('ffmpeg', args, { timeout: 60000 });
  assert.strictEqual(r.status, 0, `ffmpeg setup failed: ${r.stderr}`);
}

function durationOf(f) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f],
    { encoding: 'utf8', timeout: 60000 });
  const d = parseFloat((r.stdout || '').trim());
  return Number.isFinite(d) ? d : 0;
}

describe('fft magnitude spectrum (pure maths)', () => {
  const n = 4096, rate = 44100, binHz = rate / n;
  const H = fc.hann(n);

  it('hann window starts at zero and peaks at one', () => {
    assert.ok(Math.abs(H[0]) < 1e-12);
    assert.ok(Math.abs(H[n / 2] - 1) < 1e-12);
  });

  it('reads an exact-bin sine at A/4 under the Hann window', () => {
    const k0 = 200, A = 0.8; // 2153.3 Hz
    const s = new Float64Array(n);
    for (let i = 0; i < n; i++) s[i] = A * Math.sin(2 * Math.PI * k0 * i / n) * H[i];
    const m = fc.fftMagnitudeSpectrum(s);
    assert.ok(Math.abs(m[k0] - A / 4) < 1e-6, `bin ${k0} read ${m[k0]}, expected ${A / 4}`);
  });

  it('leaks nothing away from a single tone', () => {
    const k0 = 200, A = 0.8;
    const s = new Float64Array(n);
    for (let i = 0; i < n; i++) s[i] = A * Math.sin(2 * Math.PI * k0 * i / n) * H[i];
    const m = fc.fftMagnitudeSpectrum(s);
    for (const hz of [9000, 16000, 21000]) {
      assert.ok(m[Math.round(hz / binHz)] < 1e-9, `leakage at ${hz} Hz too high`);
    }
  });

  it('reads DC at the windowed mean', () => {
    const s = new Float64Array(n);
    for (let i = 0; i < n; i++) s[i] = 0.5 * H[i];
    const m = fc.fftMagnitudeSpectrum(s);
    assert.ok(Math.abs(m[0] - 0.25) < 1e-9);
  });
});

describe('album-context corroboration (pure rules)', () => {
  const mkRep = (spectral, fired) => ({
    spectral,
    findings: fired ? [{ code: 'band_limited', severity: 'warning', message: 'the band ends at 20.0 kHz', fix: '' }] : [],
    notes: [],
  });
  const fired = (rolloff = 20100) => mkRep({ rolloff_hz: rolloff, likely_lossy: true }, true);
  const fullBand = () => mkRep({ rolloff_hz: 21910, likely_lossy: false }, false);

  it('strengthens a warning when album-mates share the shape', () => {
    const reps = [fired(), fired()];
    fc.annotateAlbumContext(reps);
    assert.ok(reps[0].findings[0].message.includes('2 of 2 tracks in this folder show the same shape'),
      reps[0].findings[0].message);
  });

  it('marks a lone cliff among full-band mates as possibly a master filter', () => {
    const reps = [fired(), fullBand(), fullBand()];
    fc.annotateAlbumContext(reps);
    assert.ok(reps[0].findings[0].message.includes('the only cliff in this folder'),
      reps[0].findings[0].message);
    assert.ok(reps[0].findings[0].message.includes('master-side filter'));
    // the full-band mates must stay untouched
    assert.strictEqual(reps[1].notes.length, 0);
    assert.strictEqual(reps[2].notes.length, 0);
  });

  it('notes a borderline non-firing track among firing mates', () => {
    const reps = [fired(), mkRep({ rolloff_hz: 20100, likely_lossy: false }, false)];
    fc.annotateAlbumContext(reps);
    assert.ok(reps[1].notes.some(n => n.includes('without a verdict while 1 album-mate(s) were flagged')),
      JSON.stringify(reps[1].notes));
  });

  it('notes an unmeasurable track among firing mates', () => {
    const reps = [fired(), mkRep(null, false)];
    fc.annotateAlbumContext(reps);
    assert.ok(reps[1].notes.some(n => n.includes('not measurable while 1 album-mate(s) were flagged')),
      JSON.stringify(reps[1].notes));
  });

  it('does nothing for single-file folders', () => {
    const reps = [fired()];
    fc.annotateAlbumContext(reps);
    assert.strictEqual(reps[0].findings[0].message, 'the band ends at 20.0 kHz');
    assert.strictEqual(reps[0].notes.length, 0);
  });

  it('leaves a clean album untouched', () => {
    const reps = [fullBand(), fullBand(), fullBand()];
    fc.annotateAlbumContext(reps);
    for (const r of reps) {
      assert.strictEqual(r.notes.length, 0);
      assert.strictEqual(r.findings.length, 0);
    }
  });
});

describe('check_paths concurrency (order-preserving parallel probe)', () => {
  it('emits reports in sorted order and summarises identically at any concurrency', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-conc-'));
    const files = [];
    for (const d of ['A', 'B']) {
      fs.mkdirSync(path.join(root, d), { recursive: true });
      for (let i = 0; i < 4; i++) {
        const p = path.join(root, d, `t${i}.flac`);
        fs.writeFileSync(p, Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00]));
        files.push(p);
      }
    }
    const run = async (concurrency) => {
      const order = [];
      const sum = await fc.checkPaths([root], { concurrency, onReport: (_s, rep) => order.push(rep.path) });
      return { order, sum };
    };
    const seq = await run(1);
    const par = await run(4);
    const sorted = [...files].sort((a, b) => a.toLowerCase() < b.toLowerCase() ? -1 : 1);
    assert.deepStrictEqual(seq.order, sorted, 'sequential emission must stay sorted');
    assert.deepStrictEqual(par.order, sorted, 'concurrent emission must preserve the sorted order');
    assert.strictEqual(par.sum.scanned, files.length);
    assert.strictEqual(par.sum.reports.length, files.length);
    assert.deepStrictEqual(par.sum, seq.sum, 'concurrency must not change the summary or reports');
  });
});

describe('spectral heuristic (synthetic audio)', () => {
  const DUR = 30;
  const make = (dir, name, extraOut = [], extraIn = []) => {
    const out = path.join(dir, name);
    runFfmpeg(['-v', 'error', '-y', '-f', 'lavfi',
      '-i', `anoisesrc=d=${DUR}:c=${extraIn.includes('pink') ? 'pink' : 'white'}:r=44100`,
      ...extraIn.filter(a => a !== 'pink'), ...extraOut, out]);
    return out;
  };

  maybeIt('full-band noise never fires', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-spec-'));
    const f = make(dir, 'full.flac', ['-c:a', 'flac']);
    const facts = await fc.spectralFacts(f, DUR, 16);
    assert.ok(facts, 'full-band noise must be measurable');
    assert.strictEqual(facts.likely_lossy, false);
    assert.ok(facts.rolloff_hz > 20900, `rolloff ${facts.rolloff_hz} should be near the ceiling`);
  });

  maybeIt('a gentle lowpass slope does not fire', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-spec-'));
    const f = make(dir, 'slope.flac', ['-af', 'lowpass=f=20000', '-c:a', 'flac']);
    const facts = await fc.spectralFacts(f, DUR, 16);
    assert.ok(facts, 'sloped noise must be measurable');
    assert.strictEqual(facts.likely_lossy, false, 'a gradual rolloff is a master, not a codec');
  });

  maybeIt('a 128 kbps MP3 transcode fires with a negative wall', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-spec-'));
    const mp3 = make(dir, 'p128.mp3', ['-c:a', 'libmp3lame', '-b:a', '128k'], ['pink']);
    runFfmpeg(['-v', 'error', '-y', '-i', mp3, '-c:a', 'flac', path.join(dir, 'p128.flac')]);
    const facts = await fc.spectralFacts(path.join(dir, 'p128.flac'), DUR, 16);
    assert.ok(facts, 'transcode must be measurable');
    assert.strictEqual(facts.likely_lossy, true, 'MP3->FLAC transcode must be flagged');
    // wall_db uses the negative-is-a-cliff convention (BACKEND.md 9.4);
    // a positive wall here is the port's historical sign bug regressing.
    assert.ok(facts.wall_db == null || facts.wall_db < 0, `wall_db ${facts.wall_db} must be negative for a cliff`);
    assert.ok(facts.wall_hz != null && facts.wall_hz <= 20700, `edge ${facts.wall_hz} must sit under the location gate`);
    assert.ok(facts.matching_windows <= facts.windows, 'matching_windows must not exceed kept windows');
  });

  maybeIt('a 320 kbps MP3 transcode fires', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-spec-'));
    const mp3 = make(dir, 'p320.mp3', ['-c:a', 'libmp3lame', '-b:a', '320k'], ['pink']);
    runFfmpeg(['-v', 'error', '-y', '-i', mp3, '-c:a', 'flac', path.join(dir, 'p320.flac')]);
    const facts = await fc.spectralFacts(path.join(dir, 'p320.flac'), DUR, 16);
    assert.ok(facts, 'transcode must be measurable');
    assert.strictEqual(facts.likely_lossy, true, '320 kbps MP3->FLAC transcode must be flagged');
  });
});

describe('spectral heuristic (context corpus smoke)', () => {
  const ctx = path.join(__dirname, '..', 'context');
  const fakeDir = path.join(ctx, 'fraud', 'acloudyskye', 'False Files', 'FLAC');
  const realDir = path.join(ctx, 'real', 'acloudyskye', 'Real FLAC');
  const corpusIt = (haveFfmpeg && fs.existsSync(fakeDir) && fs.existsSync(realDir)) ? it : it.skip;

  corpusIt('flags a known MP3->FLAC fake and passes its genuine twin', async () => {
    const fake = path.join(fakeDir, '01 - Shoots.flac');
    const real = path.join(realDir, '01 - Shoots.flac');
    const fakeFacts = await fc.spectralFacts(fake, durationOf(fake), 16);
    const realFacts = await fc.spectralFacts(real, durationOf(real), 16);
    assert.ok(fakeFacts && realFacts, 'both corpus files must be measurable');
    assert.strictEqual(fakeFacts.likely_lossy, true, 'the known fake must fire');
    assert.ok(fakeFacts.wall_db == null || fakeFacts.wall_db < 0, 'cliff wall must be negative');
    assert.ok(fakeFacts.matching_windows <= fakeFacts.windows, 'matching_windows must not exceed kept windows');
    assert.strictEqual(realFacts.likely_lossy, false, 'the genuine file must pass');
  });

  corpusIt('corroborates an album-wide lossy source via checkPaths', async () => {
    // deep-scan the whole fake folder: every track fires, so each warning
    // must gain the "N of N tracks in this folder show the same shape" clause.
    const summary = await fc.checkPaths([fakeDir], { deep: true });
    const bandFindings = summary.reports.filter(r => r.findings.some(f => f.code === 'band_limited'));
    assert.strictEqual(bandFindings.length, 9, 'all nine fakes must carry the band_limited warning');
    for (const rep of bandFindings) {
      const f = rep.findings.find(x => x.code === 'band_limited');
      assert.ok(f.message.includes('tracks in this folder show the same shape'),
        `missing album corroboration: ${f.message}`);
    }
  });
});

describe('flac-in-mp4 probing (synthetic files)', () => {
  const DUR = 10;
  // ffmpeg writes the standard layout these tests guard: an empty `free`
  // box before an end-of-file `moov`, and the FLAC config in a `dfLa` box.
  const makeFlacInMp4 = (dir, name) => {
    const src = path.join(dir, 'src.flac');
    runFfmpeg(['-v', 'error', '-y', '-f', 'lavfi',
      '-i', `anoisesrc=d=${DUR}:c=white:r=44100`, '-c:a', 'flac', src]);
    const out = path.join(dir, name);
    runFfmpeg(['-v', 'error', '-y', '-i', src, '-c', 'copy', '-f', 'mp4', out]);
    return out;
  };

  maybeIt('reads STREAMINFO from the dfLa box of an MP4-wrapped FLAC', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-fmp4-'));
    const r = await fc.probe(makeFlacInMp4(dir, 'wrapped.mp4'));
    assert.strictEqual(r.container, 'isobmff');
    assert.strictEqual(r.codec, 'flac');
    assert.ok(r.metadata.streaminfo_sane, 'the dfLa STREAMINFO must parse');
    assert.ok(!r.findings.some(x => x.code === 'header_invalid'),
      'a valid dfLa layout must not be reported as damaged');
    assert.strictEqual(r.audio.sample_rate, 44100, 'the 16.16 rate must decode unsigned');
    assert.strictEqual(r.needs_remux, true);
    assert.ok(r.findings.some(x => x.code === 'flac_in_other_container' && x.severity === 'info'),
      'an honest extension gets the informational remux note');
  });

  maybeIt('flags an MP4-wrapped FLAC that lies with a .flac extension', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-fmp4-'));
    const lying = path.join(dir, 'lying.flac');
    fs.copyFileSync(makeFlacInMp4(dir, 'wrapped.mp4'), lying);
    const r = await fc.probe(lying);
    assert.strictEqual(r.status, 'error');
    const f = r.findings.find(x => x.code === 'flac_not_native');
    assert.ok(f, 'needs_remux must exist when the verdict chain runs');
    assert.strictEqual(f.severity, 'error');
    assert.ok(f.fix.includes('remux'), 'the advice must be to remux, not rename');
    assert.ok(!r.findings.some(x => x.code === 'extension_mismatch'),
      'the misleading "rename it to .flac" advice must not appear');
    assert.strictEqual(r.audio.sample_rate, 44100);
  });

  maybeIt('reads positive sample rates from plain AAC m4a files', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-fmp4-'));
    const f = path.join(dir, 'plain.m4a');
    runFfmpeg(['-v', 'error', '-y', '-f', 'lavfi',
      '-i', `anoisesrc=d=${DUR}:c=white:r=44100`, '-c:a', 'aac', f]);
    const r = await fc.probe(f);
    assert.strictEqual(r.audio.sample_rate, 44100,
      '44100 << 16 overflows int32; the shift must be unsigned');
  });
});

