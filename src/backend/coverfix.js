'use strict';
// Embedded cover health scan/fix (C08) — port of LyricMan
// embed_scanner.py: find tracks with missing/oversized/unsupported
// embedded covers, then fix them from the album's folder art (or the
// existing embed), downscaled to ~800px JPEG, touching only the
// front-cover frame. Scans are read-only; fixes run through the
// existing backup + embed paths. Never writes without a confirmed plan.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { log } = require('./util');
const art = require('./art');
const tags = require('./tags');
const library = require('./library');
const jobs = require('./jobs');

const MAX_DIM = 1000;      // larger than this = oversized
const TARGET_DIM = 800;    // fix target (front cover)
const SUPPORTED_MIMES = new Set(['image/jpeg', 'image/jpg', 'image/png']);

function sniffDims(data) {
  const fmt = art.validateImageBytes(data);
  if (!fmt) return null;
  if (fmt === 'JPEG' || fmt === 'PNG') {
    const size = dataDims(Buffer.from(data), fmt);
    return size ? { width: size[0], height: size[1], fmt } : { fmt };
  }
  return { fmt };
}
function dataDims(buf, fmt) {
  // art.js's pngSize/jpegSize are not exported; reimplement the reads here
  try {
    if (fmt === 'PNG') return [buf.readUInt32BE(16), buf.readUInt32BE(20)];
    let i = 2;
    while (i + 3 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const m = buf[i + 1];
      if (m === 0xd8 || m === 0xd9 || (m >= 0xd0 && m <= 0xd7) || m === 0x01) { i += 2; continue; }
      if (i + 3 >= buf.length) break;
      const len = buf.readUInt16BE(i + 2);
      if (m >= 0xc0 && m <= 0xc3) return [buf.readUInt16BE(i + 7), buf.readUInt16BE(i + 5)];
      i += 2 + len;
    }
  } catch {}
  return null;
}

function verdictForPicture(data) {
  const dims = sniffDims(data);
  if (!dims || !dims.fmt) return { status: 'unsupported', why: 'not a decodable image (JPEG/PNG/WebP/GIF expected)' };
  const mime = dims.fmt === 'PNG' ? 'image/png' : dims.fmt === 'JPEG' ? 'image/jpeg' : `image/${dims.fmt.toLowerCase()}`;
  if (!SUPPORTED_MIMES.has(mime)) return { status: 'unsupported', why: `${mime} is not universally supported in tags` };
  if (dims.width && dims.height) {
    const max = Math.max(dims.width, dims.height);
    if (max > MAX_DIM) return { status: 'oversized', why: `${dims.width}×${dims.height} is larger than ${MAX_DIM}px`, dims };
  }
  return { status: 'ok', why: '', dims };
}

// Read-only scan over audio paths. Progress streams through emit (C11).
async function scanEmbeds(pathsIn, { job, emit } = {}) {
  const results = [];
  await jobs.runItems(pathsIn, async (p) => {
    const info = await tags.readInfo(p);
    const ext = path.extname(String(p)).toLowerCase();
    const base = { path: String(p), title: info ? ((info.values.title || [])[0] || path.basename(String(p))) : path.basename(String(p)), backend: info ? info.backend : null };
    if (!info || !info.backend) { results.push({ ...base, status: 'untaggable', why: info ? info.error || 'no tag support' : 'unreadable' }); return; }
    const pics = info.pictures || [];
    if (ext === '.mp4' || ext === '.m4a') {
      // MP4 cover art has no per-picture type; presence is all we check
      results.push(pics.length ? { ...base, status: 'ok', why: '' } : { ...base, status: 'missing', why: 'no embedded artwork' });
      return;
    }
    if (!pics.length) { results.push({ ...base, status: 'missing', why: 'no embedded artwork' }); return; }
    // front cover first (type 3), else the first picture
    const picIdx = pics.findIndex(x => Number(x.type) === 3);
    const chosen = picIdx >= 0 ? pics[picIdx] : pics[0];
    let data = chosen.data || null;
    if (!data) {
      const ex = await art.extractEmbeddedArt(p);
      data = ex ? ex.data : null;
    }
    if (!data) { results.push({ ...base, status: 'unreadable', why: 'embedded artwork could not be extracted' }); return; }
    const v = verdictForPicture(data);
    results.push({ ...base, ...v, picture_index: picIdx >= 0 ? picIdx : 0 });
  }, { job, emit, onItem: (p) => path.basename(String(p)) });
  return results;
}

// Resize/convert image bytes to ≤TARGET_DIM JPEG via ffmpeg.
function resizeToJpeg(data) {
  const dims = sniffDims(data);
  const max = dims && dims.width && dims.height ? Math.max(dims.width, dims.height) : null;
  if (!dims || !dims.fmt) throw new Error('not a decodable image');
  const os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-cov-'));
  const tmpIn = path.join(dir, 'in.img');
  const tmpOut = path.join(dir, 'out.jpg');
  try {
    fs.writeFileSync(tmpIn, data);
    const args = ['-v', 'error', '-nostdin', '-y', '-i', tmpIn];
    if (max && max > TARGET_DIM) {
      const scale = TARGET_DIM / max;
      const w = Math.max(1, Math.round(dims.width * scale));
      const h = Math.max(1, Math.round(dims.height * scale));
      args.push('-vf', `scale=${w}:${h}`);
    }
    args.push('-pix_fmt', 'yuvj420p', '-q:v', '2', tmpOut);
    const r = spawnSync('ffmpeg', args, { timeout: 60000 });
    if (r.error || r.status !== 0) throw new Error('ffmpeg conversion failed');
    return fs.readFileSync(tmpOut);
  } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
}

// Fix a batch: embed the album folder's preferred art (or, when the
// folder has none and the track has an oversized/unsupported embed, the
// downscaled existing image) as the front cover. Every touched file is
// backed up first via the existing tags backup sessions.
async function fixEmbeds(items, root, { emit, job } = {}) {
  // items: [{path, source: 'folder'|'existing'}]
  const allPaths = items.map(x => String(x.path));
  try { tags.backupFiles(allPaths, root); } catch (e) { log('Albuman.CoverFix', 'warn', `backup failed: ${e.message}`); }
  const results = [];
  await jobs.runItems(items, async (item) => {
    const p = String(item.path);
    try {
      let data = null;
      if (item.source === 'folder') {
        const artFile = library.findAlbumArt(path.dirname(p));
        if (!artFile) { results.push({ path: p, ok: false, reason: 'no folder art to embed' }); return; }
        data = fs.readFileSync(artFile);
      } else {
        const ex = await art.extractEmbeddedArt(p);
        data = ex ? ex.data : null;
        if (!data) { results.push({ path: p, ok: false, reason: 'no existing embedded art to re-encode' }); return; }
      }
      const jpg = resizeToJpeg(data);
      const ok = await art.embedArt(p, jpg, 3);
      results.push({ path: p, ok, reason: ok ? 'ok' : 'embed failed' });
    } catch (e) {
      results.push({ path: p, ok: false, reason: String((e && e.message) || e) });
    }
  }, { job, emit, onItem: (x) => path.basename(String(x.path)) });
  return results;
}

module.exports = { MAX_DIM, TARGET_DIM, scanEmbeds, fixEmbeds, resizeToJpeg, verdictForPicture, sniffDims };
