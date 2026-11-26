'use strict';
// Self-training calibration for the spectral heuristic (BACKEND.md §9).
// The user presents labeled folders — fakes (FLAC/WAV), genuine FLACs and
// reference MP3s — and this module learns the two decision thresholds
// (wallDb, edgeLimit) that best separate them. The shipped SPEC remains
// the fallback: nothing changes until a learned profile is saved.
//
// This is threshold calibration, not a neural net: with small corpora a
// two-parameter grid search with a no-false-positive bias and leave-one-out
// validation is the honest way to "learn". The measured facts (rolloff,
// wall position/depth) are independent of the decision thresholds, so each
// file is decoded exactly once and the whole sweep is free.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const fc = require('./flaccheck');
const profile = require('./spectral-profile');
const { log } = require('./util');

// 1 dB of wall depth per 100 Hz of edge slack when combining margins.
const HZ_PER_DB = 100;
const GRID = {
  wallDb: { lo: -24, hi: -6, step: 0.5 },
  edgeLimit: { lo: 18000, hi: 21600, step: 200 },
};

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

function durationOf(file) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file],
    { encoding: 'utf8', timeout: 60000 });
  const d = parseFloat((r.stdout || '').trim());
  return Number.isFinite(d) ? d : 0;
}

// The verdict rule, parameterised: identical to the one inside
// spectralFacts/judgeSpectral so calibration optimises the real decision.
function fires(e, wallDb, edgeLimit) {
  if (e.rolloff0) return true;
  return e.wall_hz != null && e.wall_hz <= edgeLimit && e.wall_db != null && e.wall_db <= wallDb;
}

// How far a genuine file is from firing (safety margin, dB-equivalent).
function realSlack(e, wallDb, edgeLimit) {
  if (e.rolloff0) return -Infinity; // fires under any thresholds
  if (e.wall_hz == null || e.wall_db == null) return Infinity; // can never fire
  return Math.min(e.wall_db - wallDb, (e.wall_hz - edgeLimit) / HZ_PER_DB);
}

// How deep a fake is inside firing territory (confidence margin).
function fakeSlack(e, wallDb, edgeLimit) {
  if (e.rolloff0) return Infinity;
  if (e.wall_hz == null || e.wall_db == null) return -Infinity; // can never fire
  return Math.min(wallDb - e.wall_db, (edgeLimit - e.wall_hz) / HZ_PER_DB);
}

function candidates() {
  const out = [];
  for (let w = GRID.wallDb.lo; w <= GRID.wallDb.hi + 1e-9; w += GRID.wallDb.step)
    for (let e = GRID.edgeLimit.lo; e <= GRID.edgeLimit.hi + 1e-9; e += GRID.edgeLimit.step)
      out.push({ wallDb: Math.round(w * 2) / 2, edgeLimit: Math.round(e) });
  return out;
}

// Pick the best thresholds for the given evidence. Feasible (all fakes
// fire, no real does) beats infeasible; then widest real margin, then
// widest fake margin, then closest to the shipped defaults for stability.
function bestCandidate(fakes, reals, builtin) {
  let best = null, bestKey = null;
  for (const c of candidates()) {
    const fakesFired = fakes.filter(e => fires(e, c.wallDb, c.edgeLimit)).length;
    const realsFired = reals.filter(e => fires(e, c.wallDb, c.edgeLimit)).length;
    const feasible = fakes.length > 0 && fakesFired === fakes.length && realsFired === 0;
    const minReal = reals.length ? Math.min(...reals.map(e => realSlack(e, c.wallDb, c.edgeLimit))) : Infinity;
    const minFake = fakes.length ? Math.min(...fakes.map(e => fakeSlack(e, c.wallDb, c.edgeLimit))) : -Infinity;
    const drift = Math.abs(c.wallDb - builtin.wallDb) + Math.abs(c.edgeLimit - builtin.edgeLimit) / HZ_PER_DB;
    const key = [
      feasible ? 1 : 0,
      fakesFired - realsFired * 2, // infeasible fallback: net detections
      minReal === Infinity ? 1e9 : minReal,
      minFake === -Infinity ? -1e9 : minFake,
      -drift,
    ];
    if (!bestKey || key > bestKey) { bestKey = key; best = { ...c, fakesFired, realsFired, feasible, minReal, minFake }; }
  }
  return best;
}

// Leave-one-out: would thresholds learned without a file still judge it
// correctly? Guards against a tiny corpus overfitting one lucky file.
function loo(fakes, reals, builtin) {
  const looFakes = { ok: 0, total: 0 };
  for (let i = 0; i < fakes.length; i++) {
    if (fakes.length < 2) break;
    looFakes.total++;
    const rest = fakes.filter((_, j) => j !== i);
    const c = bestCandidate(rest, reals, builtin);
    if (c && fires(fakes[i], c.wallDb, c.edgeLimit)) looFakes.ok++;
  }
  const looReals = { ok: 0, total: 0 };
  for (let i = 0; i < reals.length; i++) {
    if (reals.length < 2) break;
    looReals.total++;
    const rest = reals.filter((_, j) => j !== i);
    const c = bestCandidate(fakes, rest, builtin);
    if (c && !fires(reals[i], c.wallDb, c.edgeLimit)) looReals.ok++;
  }
  return { looFakes, looReals };
}

// Pure search over already-measured evidence — unit-testable without
// ffmpeg. Files are { rolloff0, wall_hz, wall_db } records.
function calibrateFromFacts(fakes, reals, refs = [], builtin = fc.activeSpectralProfile().builtin) {
  const pick = bestCandidate(fakes, reals, builtin);
  if (!pick) return { suggestion: null, feasible: false, reason: 'no candidate thresholds found' };
  const refsFired = refs.filter(e => fires(e, pick.wallDb, pick.edgeLimit)).length;
  const { looFakes, looReals } = loo(fakes, reals, builtin);
  const reason = pick.feasible ? null :
    `no thresholds flag every fake without flagging a real (best: ${pick.fakesFired}/${fakes.length} fakes, ${reals.length - pick.realsFired}/${reals.length} reals clean)`;
  return {
    suggestion: { wallDb: pick.wallDb, edgeLimit: pick.edgeLimit },
    feasible: pick.feasible,
    reason,
    stats: {
      fakes: fakes.length, fakesFired: pick.fakesFired,
      reals: reals.length, realsClean: reals.length - pick.realsFired,
      refs: refs.length, refsFired,
      minRealSlack: pick.minReal === Infinity ? null : pick.minReal,
      minFakeSlack: pick.minFake === -Infinity ? null : pick.minFake,
      looFakes: looFakes.total ? `${looFakes.ok}/${looFakes.total}` : null,
      looRealsClean: looReals.total ? `${looReals.ok}/${looReals.total}` : null,
    },
  };
}

async function measure(files, cat, root, current, onFile) {
  const out = [];
  for (const full of files.sort()) {
    const facts = await fc.spectralFacts(full, durationOf(full), 16);
    const base = { cat, path: full, rel: path.relative(root, full), measurable: !!facts };
    if (!facts) { out.push({ ...base, rolloff_hz: null, wall_hz: null, wall_db: null, old: null, fresh: null }); }
    else {
      const e = { rolloff0: facts.rolloff_hz === 0, wall_hz: facts.wall_hz, wall_db: facts.wall_db };
      out.push({
        ...base, ...e,
        rolloff_hz: facts.rolloff_hz, wall_hz: facts.wall_hz, wall_db: facts.wall_db,
        old: fires(e, current.wallDb, current.edgeLimit),
      });
    }
    if (onFile) { try { onFile(full); } catch {} }
  }
  return out;
}

// Orchestration for the calibration UI. dirs: { fakes, reals, ref? } —
// folder paths already validated by the IPC trust boundary. progress, if
// given, is called once per measured file as (done, total, note) so the
// GUI can show live state and keep the run when its window closes.
async function calibrate(dirs, progress) {
  if (!fc.haveFfmpeg() || !fc.haveFfprobe()) throw new Error('ffmpeg and ffprobe are required for calibration');
  const { fakes: fakesDir, reals: realsDir, ref: refDir } = dirs || {};
  if (!fakesDir || !realsDir) throw new Error('fakes and reals folders are both required');
  const byExt = (dir, exts) => walk(dir).filter(f => exts.some(x => f.toLowerCase().endsWith(x)));
  const fakeFiles = byExt(fakesDir, ['.flac', '.wav']);
  const realFiles = byExt(realsDir, ['.flac']);
  const refFiles = refDir ? byExt(refDir, ['.mp3']) : [];
  if (!fakeFiles.length) throw new Error(`no FLAC/WAV found under ${fakesDir}`);
  if (!realFiles.length) throw new Error(`no FLAC found under ${realsDir}`);

  const active = fc.activeSpectralProfile();
  const total = fakeFiles.length + realFiles.length + refFiles.length;
  let done = 0;
  const tick = (cat, root) => (full) => {
    done++;
    if (progress) { try { progress(done, total, `${cat}: ${path.relative(root, full)}`); } catch {} }
  };
  const [fakes, reals, refs] = [
    await measure(fakeFiles, 'fake', fakesDir, active.effective, tick('fake', fakesDir)),
    await measure(realFiles, 'real', realsDir, active.effective, tick('real', realsDir)),
    await measure(refFiles, 'ref', refDir || realsDir, active.effective, tick('ref', refDir || realsDir)),
  ];
  const usable = (list) => list.filter(f => f.measurable);
  const result = calibrateFromFacts(usable(fakes), usable(reals), usable(refs), active.builtin);
  const unmeasurable = [...fakes, ...reals, ...refs].filter(f => !f.measurable).map(f => f.rel);
  for (const f of usable(fakes).concat(usable(reals), usable(refs))) {
    f.fresh = result.suggestion ? fires(f, result.suggestion.wallDb, result.suggestion.edgeLimit) : null;
  }
  log('Albuman.Calibrate', 'info',
    `corpus ${usable(fakes).length}f/${usable(reals).length}r -> ${result.suggestion ? `wall ${result.suggestion.wallDb}dB edge ${result.suggestion.edgeLimit}Hz` : 'no feasible thresholds'}${result.feasible ? '' : ' (infeasible)'}`);
  return {
    builtin: active.builtin,
    active: active.effective,
    files: [...fakes, ...reals, ...refs],
    unmeasurable,
    ...result,
  };
}

function saveLearned(suggestion, stats) {
  const saved = profile.saveProfile(suggestion);
  fc.applySpectralProfile(); // take effect in this process immediately
  return saved;
}

function resetLearned() {
  profile.resetProfile();
  fc.applySpectralProfile();
  return fc.activeSpectralProfile();
}

// ---- guess & correct (interactive labeling) ----
// The user points the detector at an unlabeled folder of known goods
// (and optionally known or artificial bads); it guesses every file with
// the currently active thresholds, the user corrects the wrong rows, and
// the corrections train the thresholds. Evidence measured during the
// judge pass is cached, so learning from labels never re-decodes.
const judged = new Map(); // abs path -> { e, guess } from the last judgeFolder

function underDir(p, dir) {
  try {
    const rel = path.relative(path.resolve(dir), path.resolve(p));
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  } catch { return false; }
}

async function judgeFolder(dir, progress) {
  if (!fc.haveFfmpeg() || !fc.haveFfprobe()) throw new Error('ffmpeg and ffprobe are required for calibration');
  const files = walk(dir).filter(f => fc.AUDIO_EXTENSIONS.includes(path.extname(f).toLowerCase()));
  if (!files.length) throw new Error(`no audio files found under ${dir}`);
  const active = fc.activeSpectralProfile();
  judged.clear();
  const out = [];
  const total = files.length;
  let done = 0;
  for (const full of files.sort()) {
    const rel = path.relative(dir, full);
    const facts = await fc.spectralFacts(full, durationOf(full), 16);
    if (!facts) {
      out.push({ path: full, rel, measurable: false, guess: null, wall_db: null, wall_hz: null, rolloff_hz: null });
    } else {
      const e = { rolloff0: facts.rolloff_hz === 0, wall_hz: facts.wall_hz, wall_db: facts.wall_db };
      const guess = fires(e, active.effective.wallDb, active.effective.edgeLimit);
      judged.set(full, { e, guess });
      out.push({
        path: full, rel, measurable: true, guess,
        wall_db: facts.wall_db, wall_hz: facts.wall_hz, rolloff_hz: facts.rolloff_hz,
      });
    }
    done++;
    if (progress) { try { progress(done, total, rel); } catch {} }
  }
  log('Albuman.Calibrate', 'info', `judged ${out.length} file(s) under ${dir}`);
  return { dir, active: active.effective, files: out };
}

// labels: { <rel>: 'fake' | 'real' | 'skip' } — a rel absent from the
// map (or '') keeps the system's guess as its label.
function learnFromCorrections(dir, labels) {
  const lab = (labels && typeof labels === 'object' && !Array.isArray(labels)) ? labels : {};
  const fakes = [], reals = [], rows = [];
  let corrections = 0;
  for (const [full, rec] of judged) {
    if (!underDir(full, dir)) continue;
    const rel = path.relative(dir, full);
    const derived = rec.guess ? 'fake' : 'real';
    let label = lab[rel];
    if (label === undefined || label === '') label = derived;
    if (label === 'skip') { corrections++; continue; } // excluded by the user, not mislabeled
    if (label !== 'fake' && label !== 'real') continue;
    if (label !== derived) corrections++;
    (label === 'fake' ? fakes : reals).push(rec.e);
    rows.push({ rel, label, guess: rec.guess, e: rec.e });
  }
  if (!rows.length) throw new Error(`nothing judged under ${dir} yet — run a guess first`);
  if (!fakes.length || !reals.length) {
    throw new Error(`labels must include at least one fake and one genuine file (got ${fakes.length} fake, ${reals.length} genuine)`);
  }
  const result = calibrateFromFacts(fakes, reals);
  for (const r of rows) {
    r.fresh = result.suggestion ? fires(r.e, result.suggestion.wallDb, result.suggestion.edgeLimit) : null;
    delete r.e; // evidence never crosses the IPC boundary
  }
  log('Albuman.Calibrate', 'info',
    `labels ${fakes.length}f/${reals.length}r (${corrections} correction(s)) -> ${result.suggestion ? `wall ${result.suggestion.wallDb}dB edge ${result.suggestion.edgeLimit}Hz` : 'no feasible thresholds'}${result.feasible ? '' : ' (infeasible)'}`);
  return { corrections, files: rows, ...result };
}

module.exports = {
  calibrate, calibrateFromFacts, fires, realSlack, fakeSlack,
  saveLearned, resetLearned, loadProfile: profile.loadProfile,
  judgeFolder, learnFromCorrections,
};
