'use strict';
// Self-calibration training-material generator: the user provides
// known-good FLAC files and the program builds a labeled mix — a copy of
// each source (genuine), an MP3 transcode (the lossy step), and a FLAC
// re-encode of that MP3 (the fake, exactly the corpus recipe). The truth
// is recorded in training-manifest.json and mirrored in the file names
// ([good] / [fake] / [fake src]), so the user always knows which is
// which. `autoLearnFromMaterial` then runs the detector blindly on the
// folder and self-corrects against the manifest before learning — user
// corrections on top remain possible through the existing guess &
// correct flow. Nothing here touches tags or the library model.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { log } = require('./util');
const calibrate = require('./calibrate');
const jobs = require('./jobs');
const pathsUtil = require('./paths');

const MARK_GOOD = ' [good]';
const MARK_FAKE = ' [fake]';
const MARK_REF = ' [fake src]';
const MANIFEST_NAME = 'training-manifest.json';
const DEFAULT_BITRATE = '320k';

function haveLame() {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8', timeout: 15000 });
  return !r.error && typeof r.stdout === 'string' && r.stdout.includes('libmp3lame');
}

// The user's known-good inputs: explicit FLAC paths or one folder whose
// FLACs are taken wholesale (non-recursive, sorted).
function collectSources(pathsIn) {
  const out = [];
  for (const p of (pathsIn || [])) {
    const s = String(p);
    try {
      const st = fs.statSync(s);
      if (st.isDirectory()) {
        const flacs = fs.readdirSync(s)
          .filter(n => n.toLowerCase().endsWith('.flac'))
          .sort((a, b) => a.toLowerCase() < b.toLowerCase() ? -1 : 1)
          .map(n => path.join(s, n));
        if (!flacs.length) throw new Error(`no FLAC files under ${path.basename(s)}`);
        out.push(...flacs);
      } else if (st.isFile()) {
        if (!s.toLowerCase().endsWith('.flac')) throw new Error(`${path.basename(s)} is not a FLAC file`);
        out.push(s);
      }
    } catch (e) {
      if (e.code === 'ENOENT') throw new Error(`source not found: ${path.basename(s)}`);
      throw e;
    }
  }
  if (!out.length) throw new Error('no source FLAC files given');
  // A genuine-FLAC header check: the user vouches for provenance, but a
  // non-FLAC file would poison the mix silently.
  for (const f of out) {
    const fd = fs.openSync(f, 'r');
    const head = Buffer.alloc(4);
    try { fs.readSync(fd, head, 0, 4, 0); } finally { fs.closeSync(fd); }
    if (head.toString('latin1') !== 'fLaC') throw new Error(`${path.basename(f)} is not a native FLAC file`);
  }
  return [...new Set(out.map(f => path.resolve(f)))];
}

function outName(dir, sourcePath, mark, ext) {
  const base = path.basename(String(sourcePath));
  const stem = base.slice(0, base.length - path.extname(base).length);
  const name = pathsUtil.ensureMaxLength(stem, 118) + mark + ext;
  return pathsUtil.uniqueName(dir, name, (d, n) => { try { return fs.existsSync(path.join(d, n)); } catch { return false; } });
}

function ffmpeg(args, timeoutMs = 300000) {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-nostdin', '-y', ...args], { timeout: timeoutMs });
  if (r.error) throw new Error(r.error.message === 'ETIMEDOUT' ? 'ffmpeg timed out' : `ffmpeg failed: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`ffmpeg failed (exit ${r.status})`);
}

// Build the labeled mix. opts: { bitrate: '320k', keepMp3: false }.
// Progress streams (done, total, note); cancel stops after the current
// source and leaves the folder without a manifest (autoLearn refuses a
// manifest-less folder).
async function generateTrainingMaterial(pathsIn, outDir, opts = {}, ctx = {}) {
  if (!outDir) throw new Error('an output folder is required');
  outDir = path.resolve(String(outDir));
  const bitrate = /^\d{3}k$/i.test(String(opts.bitrate || '')) ? String(opts.bitrate).toLowerCase() : DEFAULT_BITRATE;
  const vbr = Number.isFinite(opts.vbr) ? Math.min(9, Math.max(0, Math.floor(opts.vbr))) : null;
  const keepMp3 = !!opts.keepMp3;
  if (!haveLame()) throw new Error('ffmpeg has no libmp3lame encoder — the MP3 transcode step is unavailable');
  const sources = collectSources(pathsIn);
  try { fs.mkdirSync(outDir, { recursive: true }); } catch (e) { throw new Error(`cannot create the output folder: ${e.message}`); }
  if (fs.existsSync(path.join(outDir, MANIFEST_NAME))) {
    throw new Error('that folder already holds generated training material — choose an empty folder');
  }
  const job = ctx.job || jobs.createJob(null);
  const results = [];
  const files = {}; // rel -> { kind, source }
  await jobs.runItems(sources, async (src) => {
    try {
      // good: byte-identical copy of the known-good source
      const goodName = outName(outDir, src, MARK_GOOD, '.flac');
      fs.copyFileSync(src, path.join(outDir, goodName));
      files[goodName] = { kind: 'good', source: src };
      // lossy step: decode to MP3 (temp), then re-encode into FLAC
      const tmpMp3 = path.join(outDir, `.tmp-${process.pid}-${Math.random().toString(36).slice(2)}.mp3`);
      try {
        ffmpeg(['-i', src, ...(vbr != null ? ['-q:a', String(vbr)] : ['-b:a', bitrate]), '-codec:a', 'libmp3lame', tmpMp3]);
        const fakeName = outName(outDir, src, MARK_FAKE, '.flac');
        ffmpeg(['-i', tmpMp3, '-c:a', 'flac', path.join(outDir, fakeName)]);
        files[fakeName] = { kind: 'fake', source: src, bitrate: vbr != null ? `V${vbr}` : bitrate };
        if (keepMp3) {
          const refName = outName(outDir, src, MARK_REF, '.mp3');
          fs.renameSync(tmpMp3, path.join(outDir, refName));
          files[refName] = { kind: 'ref', source: src, bitrate: vbr != null ? `V${vbr}` : bitrate };
        }
      } finally {
        try { if (fs.existsSync(tmpMp3)) fs.unlinkSync(tmpMp3); } catch {}
      }
      results.push({ source: src, ok: true });
    } catch (e) {
      results.push({ source: src, ok: false, reason: String((e && e.message) || e) });
      log('Albuman.TrainMat', 'warn', `generation failed for ${src}: ${e.message}`);
    }
  }, { job, emit: ctx.emit, onItem: (src) => path.basename(src) });

  if (!Object.keys(files).length) {
    throw new Error('nothing could be generated — see the per-file errors');
  }
  const manifest = {
    generated_at: Date.now(),
    opts: { bitrate: vbr != null ? `V${vbr}` : bitrate, keep_mp3: keepMp3 },
    files,
  };
  const tmp = path.join(outDir, MANIFEST_NAME + '.tmp');
  fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2), 'utf8');
  fs.renameSync(tmp, path.join(outDir, MANIFEST_NAME));
  log('Albuman.TrainMat', 'info', `generated ${Object.keys(files).length} file(s) in ${outDir}`);
  return { outDir, manifest, results };
}

function readTrainingManifest(dir) {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(String(dir), MANIFEST_NAME), 'utf8'));
    if (d && d.files && typeof d.files === 'object') return d;
  } catch {}
  return null;
}

// The truth labels implied by the manifest: good → real, fake → fake,
// ref MP3 → skip (reference only, never trained on). Keys are the rel
// paths learnFromCorrections expects.
function truthFromManifest(dir) {
  const manifest = readTrainingManifest(dir);
  if (!manifest) return null;
  const labels = {};
  let missing = 0;
  for (const [rel, info] of Object.entries(manifest.files)) {
    if (!fs.existsSync(path.join(String(dir), rel))) { missing++; continue; }
    labels[rel] = info.kind === 'good' ? 'real' : info.kind === 'fake' ? 'fake' : 'skip';
  }
  return { labels, missing };
}

// Blind run + self-correction (the "program corrects itself" path): the
// detector judges the generated folder without knowing anything, then
// the manifest's truth becomes the labels and the thresholds are learned
// from them. Both payloads are returned so the renderer can drop the
// folder straight into the existing guess & correct window — the user's
// corrections on top are just the normal flow from there.
async function autoLearnFromMaterial(dir, progress) {
  const truth = truthFromManifest(dir);
  if (!truth) throw new Error('no training-manifest.json in that folder — nothing to self-correct against');
  const judged = await calibrate.judgeFolder(dir, progress);
  // pre-training accuracy: how often the active thresholds already
  // matched the manifest truth
  const truthByRel = truth.labels;
  const scored = judged.files.filter(f => f.measurable && (truthByRel[f.rel] === 'fake' || truthByRel[f.rel] === 'real'));
  const correct = scored.filter(r => (r.guess === true && truthByRel[r.rel] === 'fake') || (r.guess === false && truthByRel[r.rel] === 'real')).length;
  const learned = calibrate.learnFromCorrections(dir, truth.labels);
  log('Albuman.TrainMat', 'info', `auto-learn: ${correct}/${scored.length} guessed correctly before training; ${learned.corrections} self-correction(s) applied`);
  return {
    dir: String(dir),
    judged,
    learned,
    selfCorrected: scored.length - correct,
    accuracy: { correct, total: scored.length },
    missing_from_disk: truth.missing,
  };
}

module.exports = {
  DEFAULT_BITRATE, MANIFEST_NAME,
  collectSources, generateTrainingMaterial, readTrainingManifest,
  truthFromManifest, autoLearnFromMaterial,
};
