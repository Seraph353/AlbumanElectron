'use strict';
// Remux — port of albuman/remux.py (BACKEND.md §10). Stream copy only, never re-encode.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const flaccheck = require('./flaccheck');
const { log } = require('./util');
const mm = require('./mm');

const BACKUP_SUFFIX = '.container-backup';
const CONTAINER_ONLY_KEYS = ['major_brand', 'minor_version', 'compatible_brands'];
const SRC_PIC_BACKEND = {
  flac: 'vorbis', isobmff: 'mp4', id3: 'id3', ogg: 'vorbis', asf: 'asf',
  aiff: 'id3', ape: 'id3', musepack: 'id3', wavpack: 'id3', tta: 'id3', mpegts: 'id3',
};

function defaultTarget(source) {
  if (path.extname(String(source)).toLowerCase() === '.flac') {
    const dir = path.dirname(String(source));
    const stem = path.basename(String(source), path.extname(String(source)));
    return path.join(dir, `${stem}.remuxed.flac`);
  }
  return String(source).replace(/\.[^.]*$/, '.flac');
}
async function planRemux(source, opts = {}) {
  const { target = null, report = null, overwrite = false, replace = false } = opts || {};
  const rep = report || await flaccheck.probe(String(source));
  if (rep.error) return { source: String(source), target: target || defaultTarget(source), report: rep, ok: false, reason: rep.error };
  if (rep.codec !== 'flac') {
    const label = rep.codec_label || rep.container_label;
    return { source: String(source), target: target || defaultTarget(source), report: rep, ok: false, reason: `the audio is ${label}, not FLAC: putting it in a FLAC stream would hide a lossy source` };
  }
  if (rep.lossless !== true) {
    return { source: String(source), target: target || defaultTarget(source), report: rep, ok: false, reason: 'the FLAC stream is not intact; fix the file before remuxing' };
  }
  if (rep.native_flac) {
    return { source: String(source), target: target || defaultTarget(source), report: rep, ok: false, reason: 'already a native FLAC file; there is nothing to remux' };
  }
  const tgt = target || defaultTarget(source);
  if (path.resolve(tgt) === path.resolve(String(source))) {
    return { source: String(source), target: tgt, report: rep, ok: false, reason: 'the target is the source itself' };
  }
  try {
    if (fs.statSync(tgt).isFile() && !overwrite && !replace) {
      return { source: String(source), target: tgt, report: rep, ok: false, reason: `${path.basename(tgt)} already exists` };
    }
  } catch {}
  return { source: String(source), target: tgt, report: rep, ok: true, reason: '' };
}
function describePlan(plan) {
  const a = (plan.report && plan.report.audio) || {};
  const bits = a.bit_depth || '?', rate = a.sample_rate || '?', ch = a.channels || '?';
  return `${path.basename(plan.source)} -> ${path.basename(plan.target)}: ${bits}-bit ${rate} Hz ${ch} ch, copy stream`;
}
function haveFfmpeg() {
  const r = spawnSync('ffmpeg', ['-version'], { timeout: 5000 });
  return !r.error && r.status === 0;
}
async function runRemux(plan, opts = {}) {
  const { replace = false, keepBackup = true, overwrite = false, progress = null } = opts || {};
  if (!plan || !plan.ok) return { ok: false, message: (plan && plan.reason) || 'remux not allowed', target_size: 0, backup: null, replaced: false };
  if (!haveFfmpeg()) return { ok: false, message: 'ffmpeg is required to remux but was not found', target_size: 0, backup: null, replaced: false };
  const src = plan.source;
  let srcSize = 0;
  try { srcSize = fs.statSync(src).size; } catch {}
  const tgt = replace ? src : plan.target;
  const outDir = path.dirname(replace ? plan.source : plan.target);
  try { fs.mkdirSync(outDir, { recursive: true }); } catch {}
  const tmpName = `.${path.basename(replace ? plan.source : plan.target)}.partial`;
  const tmp = path.join(path.dirname(replace ? plan.source : plan.target), tmpName);
  try { if (progress) progress(`remuxing ${path.basename(src)}`); } catch {}
  const hasCover = !!(plan.report && (plan.report.has_cover_atom || plan.report.has_cover_track));
  const attempt = (withPic) => {
    const args = withPic
      ? ['-v', 'error', '-nostdin', '-y', '-i', src, '-map_metadata', '0', '-map', '0:a:0', '-map', '0:v:0', '-c', 'copy', '-disposition:v:0', 'attached_pic', '-f', 'flac', tmp]
      : ['-v', 'error', '-nostdin', '-y', '-i', src, '-map_metadata', '0', '-map', '0:a:0', '-c:a', 'copy', '-f', 'flac', tmp];
    return spawnSync('ffmpeg', args, { encoding: 'utf8', timeout: 3600000 });
  };
  let r = hasCover ? attempt(true) : attempt(false);
  if ((r.error || r.status !== 0) && hasCover) r = attempt(false);
  if (r.error) { try { fs.unlinkSync(tmp); } catch {} return { ok: false, message: `ffmpeg could not be run: ${r.error.message}`, target_size: 0, backup: null, replaced: false }; }
  if (r.status !== 0) {
    const detail = `${(r.stderr || '').trim().split('\n').filter(Boolean).pop() || ''}${(r.stdout || '').trim().split('\n').filter(Boolean).pop() || ''}`.trim() || `ffmpeg exited ${r.status}`;
    try { fs.unlinkSync(tmp); } catch {}
    return { ok: false, message: detail, target_size: 0, backup: null, replaced: false };
  }
  // verify
  const ver = verifyResult(src, tmp, plan.report);
  if (!ver.ok) { try { fs.unlinkSync(tmp); } catch {} return { ok: false, message: ver.message, target_size: 0, backup: null, replaced: false }; }
  await copyMetadata(plan.report, tmp);
  copyMode(src, tmp);
  let size = 0;
  try { size = fs.statSync(tmp).size; } catch {}
  if (replace) {
    let backup = null;
    try {
      if (keepBackup) {
        backup = src + BACKUP_SUFFIX;
        fs.renameSync(src, backup);
      }
      fs.renameSync(tmp, src);
      if (keepBackup) {
        try {
          const bst = fs.statSync(backup);
          fs.chmodSync(src, bst.mode & 0o7777);
        } catch {}
        return { ok: true, message: `${path.basename(src)} is now a native FLAC file (original kept as ${path.basename(backup)})`, target_size: size, backup, replaced: true, verified: ver.method, verify_message: ver.message, source_size: srcSize };
      }
      return { ok: true, message: `${path.basename(src)} is now a native FLAC file`, target_size: size, backup: null, replaced: true };
    } catch (e) {
      try {
        if (keepBackup && backup && !fs.existsSync(src) && fs.existsSync(backup)) fs.renameSync(backup, src);
      } catch {}
      try { fs.unlinkSync(tmp); } catch {}
      return { ok: false, message: `could not replace ${path.basename(src)}: ${e.message}`, target_size: 0, backup: null, replaced: false };
    }
  }
  try {
    if (fs.existsSync(tgt) && !overwrite) {
      try { fs.unlinkSync(tmp); } catch {}
      return { ok: false, message: `${path.basename(tgt)} appeared while remuxing; left it alone`, target_size: 0, backup: null, replaced: false };
    }
    fs.renameSync(tmp, tgt);
    return { ok: true, message: `wrote ${path.basename(tgt)} — ${ver.message}`, target_size: size, backup: null, replaced: false, verified: ver.method, verify_message: ver.message, source_size: srcSize };
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    return { ok: false, message: `could not write ${path.basename(tgt)}: ${e.message}`, target_size: 0, backup: null, replaced: false };
  }
}
function verifyResult(source, candidate, report) {
  // flac -t on candidate must pass
  const v = flaccheck.verifyWithFlac(candidate);
  if (v.ok === false) return { ok: false, message: `the remuxed file does not decode: ${v.detail}`, method: '' };
  const depth = report && report.audio && report.audio.bit_depth;
  if (depth && flaccheck.decodedMd5) {
    try {
      const a = flaccheck.decodedMd5(source, depth);
      const b = flaccheck.decodedMd5(candidate, depth);
      if (a && b) {
        if (a !== b) return { ok: false, message: `the remuxed audio is not identical to the source (${b} != ${a}); nothing was changed`, method: 'decoded-md5' };
        return { ok: true, message: 'the decoded audio is bit-identical to the source', method: 'decoded-md5' };
      }
      if (!a && !b) return { ok: false, message: 'could not verify that the audio is unchanged; nothing was changed', method: '' };
    } catch {}
  }
  return { ok: true, message: 'the remuxed file decodes cleanly (decoded-MD5 comparison unavailable)', method: 'decode-only' };
}
async function copyMetadata(report, candidate) {
  // delete container-only keys via ffmpeg metadata strip is already handled by -map_metadata 0 at encode;
  // here: copy source pictures if candidate has none.
  try {
    const md = await mm.parseFile(candidate);
    const pics = (md && md.common && md.common.picture) || [];
    if (pics.length || !report) return;
    const art = require('./art');
    const emb = await art.extractEmbeddedArt(report.path);
    if (emb && emb.data) {
      try { await art.embedArt(candidate, emb.data); } catch (e) { log('albuman.remux', 'warn', `picture copy failed: ${e.message}`); }
    }
  } catch (e) { log('albuman.remux', 'warn', `copyMetadata failed: ${e.message}`); }
}
function copyMode(source, candidate) {
  try {
    const st = fs.statSync(source);
    fs.chmodSync(candidate, st.mode & 0o7777);
  } catch (e) { log('albuman.remux', 'debug', `chmod failed: ${e.message}`); }
}
async function remuxPath(source, opts = {}) {
  const plan = await planRemux(source, opts);
  if (!plan.ok) return { plan, result: { ok: false, message: plan.reason } };
  const result = await runRemux(plan, opts);
  return { plan, result };
}

// Review-and-adopt: swap an already-remuxed (and remux-time-verified) copy
// into the original's name. The original is always staged as a backup first
// so the swap stays reversible; nothing is re-encoded.
function adoptRemux(source, candidate, opts = {}) {
  const { keepBackup = true } = opts || {};
  source = String(source);
  candidate = String(candidate);
  if (path.resolve(candidate) === path.resolve(source)) {
    return { ok: false, message: 'the remux is the source itself; nothing to adopt', backup: null, replaced: false };
  }
  try { if (!fs.statSync(candidate).isFile()) throw new Error('gone'); } catch {
    return { ok: false, message: `${path.basename(candidate)} no longer exists; nothing was changed`, backup: null, replaced: false };
  }
  const v = flaccheck.verifyWithFlac(candidate);
  if (v.ok === false) {
    return { ok: false, message: `the remuxed file does not decode: ${v.detail}; nothing was changed`, backup: null, replaced: false };
  }
  const backup = source + BACKUP_SUFFIX;
  try {
    fs.renameSync(source, backup); // staging: keeps the swap reversible
    try {
      fs.renameSync(candidate, source);
    } catch (e) {
      try { fs.renameSync(backup, source); } catch {} // roll back
      throw e;
    }
    try { fs.chmodSync(source, fs.statSync(backup).mode & 0o7777); } catch {}
    if (!keepBackup) { try { fs.unlinkSync(backup); } catch {} }
    return keepBackup
      ? { ok: true, message: `${path.basename(source)} is now the remuxed native FLAC (original kept as ${path.basename(backup)})`, backup, replaced: true }
      : { ok: true, message: `${path.basename(source)} is now the remuxed native FLAC`, backup: null, replaced: true };
  } catch (e) {
    return { ok: false, message: `could not replace ${path.basename(source)}: ${e.message}`, backup: null, replaced: false };
  }
}
// Remove a remux copy the user declined to adopt. Never touches the original.
function discardRemux(source, candidate) {
  source = String(source);
  candidate = String(candidate);
  if (path.resolve(candidate) === path.resolve(source)) {
    return { ok: false, message: 'refusing to discard the original file' };
  }
  try {
    if (!fs.statSync(candidate).isFile()) return { ok: false, message: `${path.basename(candidate)} no longer exists` };
    fs.unlinkSync(candidate);
    return { ok: true, message: `removed ${path.basename(candidate)}` };
  } catch (e) {
    return { ok: false, message: `could not remove ${path.basename(candidate)}: ${e.message}` };
  }
}

module.exports = { BACKUP_SUFFIX, defaultTarget, planRemux, describePlan, runRemux, remuxPath, adoptRemux, discardRemux };
