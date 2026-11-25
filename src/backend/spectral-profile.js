'use strict';
// Persisted spectral profile — the thresholds learned by the calibration
// UI (BACKEND.md §9). Kept free of flaccheck imports so flaccheck can
// require it at module load without a cycle. A missing or invalid profile
// means "use the shipped defaults"; the base system always runs as-is.
const fs = require('fs');
const path = require('path');
const { appdataBase } = require('./util');

// Bounds guard the runtime against a corrupt or hand-edited profile:
// values outside these ranges are ignored and the defaults are used.
const BOUNDS = { wallDb: [-40, -3], edgeLimit: [15000, 23000] };

function profilePath() { return path.join(appdataBase(), 'spectral-profile.json'); }

function validProfile(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  const out = {};
  for (const k of Object.keys(BOUNDS)) {
    const v = Number(p[k]);
    if (!Number.isFinite(v) || v < BOUNDS[k][0] || v > BOUNDS[k][1]) return null;
    out[k] = v;
  }
  return out;
}

function loadProfile() {
  try {
    if (!fs.existsSync(profilePath())) return null;
    return validProfile(JSON.parse(fs.readFileSync(profilePath(), 'utf8')));
  } catch { return null; }
}

function saveProfile(p) {
  const clean = validProfile(p);
  if (!clean) throw new Error('profile values out of range');
  const full = { version: 1, ...clean, trained_at: new Date().toISOString() };
  const tmp = profilePath() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(full, null, 2), 'utf8');
  fs.renameSync(tmp, profilePath());
  return full;
}

function resetProfile() {
  try { fs.unlinkSync(profilePath()); } catch (e) { if (e.code !== 'ENOENT') throw e; }
}

module.exports = { profilePath, loadProfile, saveProfile, resetProfile, validProfile, BOUNDS };
