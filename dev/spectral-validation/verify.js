'use strict';
// End-to-end verification of the spectral heuristic over the context corpus.
//
//   node dev/spectral-validation/verify.js
//
// The corpus is discovered generically: artist and folder names are
// free-form. Every *.flac and *.wav anywhere under context/fraud must
// fire; every *.flac under context/real must pass; real MP3s are a
// sensitivity reference (reported, never scored). All four categories
// are required — an empty one fails the run.
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');
const { spectralFacts, haveFfmpeg } = require('../../src/backend/flaccheck');

const ROOT = path.resolve(__dirname, '..', '..');
const CTX = path.join(ROOT, 'context');
// Borderline files excused from the must-fire expectation. Specific to
// the owner's corpus (see SPECTRAL_RESEARCH.md §11); other corpora
// simply never match these names.
const KNOWN_BORDERLINE = new Set(['05 - Basin.wav']);

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

const fraudFiles = walk(path.join(CTX, 'fraud'));
const realFiles = walk(path.join(CTX, 'real'));
const GROUPS = [
  ['FAKE flac (must fire)', 'fire', fraudFiles.filter(f => /\.flac$/i.test(f))],
  ['FAKE wav (must fire)', 'fire', fraudFiles.filter(f => /\.wav$/i.test(f))],
  ['REAL flac (must pass)', 'pass', realFiles.filter(f => /\.flac$/i.test(f))],
  ['REAL mp3 (sensitivity ref)', 'ref', realFiles.filter(f => /\.mp3$/i.test(f))],
];

function durationOf(file) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file],
    { encoding: 'utf8', timeout: 60000 });
  const d = parseFloat((r.stdout || '').trim());
  return Number.isFinite(d) ? d : 0;
}

(async () => {
  if (!haveFfmpeg()) { console.error('ffmpeg is required'); process.exit(2); }
  if (!fs.existsSync(CTX)) {
    console.error(`no corpus found at ${CTX} — see README.md for the expected layout`);
    process.exit(2);
  }
  let failures = 0;
  for (const [label, expect, files] of GROUPS) {
    console.log(`\n== ${label} ==`);
    if (files.length === 0) {
      console.log('  MISSING: no files in this category — it is required');
      failures++;
      continue;
    }
    let hit = 0, scored = 0;
    for (const full of files.sort()) {
      const f = path.relative(CTX, full);
      const dur = durationOf(full);
      const t0 = Date.now();
      const facts = await spectralFacts(full, dur, 16);
      const ms = Date.now() - t0;
      if (!facts) {
        console.log(`  ${f}: NOT MEASURABLE (${ms}ms)`);
        if (expect !== 'ref') failures++;
        continue;
      }
      const fire = facts.likely_lossy;
      if (expect === 'fire' && fire) hit++;
      if (expect === 'pass' && !fire) hit++;
      if (expect !== 'ref') scored++;
      if (expect === 'ref' && fire) hit++; // count but do not fail the run
      const w = facts.wall_hz != null ? `${(facts.wall_hz / 1000).toFixed(2)}k` : 'none';
      const wd = facts.wall_db != null ? facts.wall_db.toFixed(1) : '-';
      console.log(`  ${f}: ${fire ? 'FIRE ' : 'pass '} rolloff=${facts.rolloff_hz || 0} edge=${w} wall=${wd}dB ` +
        `win=${facts.windows} match=${facts.matching_windows} (${ms}ms)`);
      if (expect === 'fire' && !fire) {
        if (KNOWN_BORDERLINE.has(path.basename(f))) console.log(`  .. ${f}: known borderline (see SPECTRAL_RESEARCH.md §11)`);
        else failures++;
      }
      if (expect === 'pass' && fire) failures++;
    }
    const denom = expect === 'ref' ? files.length : scored;
    console.log(`  -> ${hit}/${denom}`);
  }
  console.log(failures ? `\nFAIL: ${failures} expectation(s) missed` : '\nOK: all expectations met');
  process.exit(failures ? 1 : 0);
})();
