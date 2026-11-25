'use strict';
// Dump the smoothed median dB spectrum around a file's cliff region so a
// boundary file can be judged by eye. Usage:
//   node dev/spectral-validation/dump.js <file> [loHz] [hiHz]
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');
const { SPEC, hann, fftMagnitudeSpectrum, decodeWindow } = require('../../src/backend/flaccheck');

const file = process.argv[2];
const loHz = parseFloat(process.argv[3] || '18000');
const hiHz = parseFloat(process.argv[4] || '21500');
if (!file || !fs.existsSync(file)) { console.error('usage: dump.js <file> [loHz] [hiHz]'); process.exit(2); }

function durationOf(f) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f], { encoding: 'utf8' });
  const d = parseFloat((r.stdout || '').trim());
  return Number.isFinite(d) ? d : 0;
}

const dur = durationOf(file);
const binHz = SPEC.rate / SPEC.fft;
const H = hann(SPEC.fft);
const refLo = Math.floor(1000 / binHz), refHi = Math.ceil(4000 / binHz);
const perWindowDb = [], refs = [];
for (let i = 0; i < 16; i++) {
  const start = Math.max(0, dur * (i + 0.5) / 16 - (SPEC.fft / SPEC.rate) / 2);
  const pcm = decodeWindow(file, start, SPEC.fft / SPEC.rate + 0.05);
  if (!pcm || pcm.length < SPEC.fft / 2) continue;
  let peak = 0;
  for (const v of pcm) { const a = Math.abs(v); if (a > peak) peak = a; }
  if (peak < 1e-4) continue;
  const seg = pcm.slice(0, SPEC.fft);
  for (let k = 0; k < seg.length; k++) seg[k] *= H[k];
  const mag = fftMagnitudeSpectrum(seg);
  let ref = 0;
  for (let k = refLo; k <= refHi && k < mag.length; k++) if (mag[k] > ref) ref = mag[k];
  if (ref <= 1e-9) continue;
  refs.push(ref);
  const db = new Float64Array(mag.length);
  for (let k = 0; k < mag.length; k++) db[k] = 20 * Math.log10(Math.max(mag[k], 1e-12) / ref);
  perWindowDb.push(db);
}
const loud = Math.max(...refs);
const keepIdx = [];
perWindowDb.forEach((_, i) => { if (refs[i] >= loud * Math.pow(10, -SPEC.dropDb / 20)) keepIdx.push(i); });
const keep = keepIdx.map(i => perWindowDb[i]);
const nbins = keep[0].length;
const median = new Float64Array(nbins);
for (let k = 0; k < nbins; k++) {
  const col = keep.map(d => d[k]).sort((a, b) => a - b);
  median[k] = col[Math.floor(col.length / 2)];
}
const rad = Math.max(1, Math.round(SPEC.smooth / binHz));
const sm = new Float64Array(nbins);
for (let k = 0; k < nbins; k++) {
  let m = -Infinity;
  for (let j = Math.max(0, k - rad); j <= Math.min(nbins - 1, k + rad); j++) if (median[j] > m) m = median[j];
  sm[k] = m;
}
console.log(`# ${path.basename(file)}  dur=${dur.toFixed(1)}s windows=${keep.length}/${perWindowDb.length}`);
console.log('# Hz    median-dB  smoothed-dB');
for (let k = Math.floor(loHz / binHz); k <= Math.ceil(hiHz / binHz); k++) {
  console.log(`${(k * binHz).toFixed(0).padStart(6)}  ${median[k].toFixed(1).padStart(7)}  ${sm[k].toFixed(1).padStart(7)}`);
}
