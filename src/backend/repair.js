'use strict';
// Repair — port of albuman/repair.py (BACKEND.md §8). MP3/ID3 only, in-place, no backups here.
// Implemented on the tags.js frame splicer: only offending frames are
// touched, every other byte of the tag (and all audio) survives.
const fs = require('fs');
const path = require('path');
const { log } = require('./util');
const { backendForPath, id3bin } = require('./tags');

const DUPLICATE_TABLE = { encoder: 'TSSE', disc: 'TPOS' };

function sniffImageMime(bytes) {
  if (!bytes || bytes.length < 3) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  return null;
}
function validImage(bytes) {
  try {
    const art = require('./art');
    const f = art.validateImageBytes(bytes);
    return f === 'JPEG' || f === 'PNG';
  } catch { return !!sniffImageMime(bytes); }
}

function scanFile(filePath) {
  const rec = { path: String(filePath), tag_keys: [], covers: [], repaired: false, error: '' };
  if (backendForPath(filePath) !== 'id3') return rec;
  let tag = null;
  try {
    tag = id3bin.loadId3Frames(filePath);
  } catch (e) { rec.error = String(e.message); return rec; }
  if (!tag) {
    // No tag at all, or an exotic/unreadable one — nothing repairable here.
    try {
      const fd = fs.openSync(String(filePath), 'r');
      try {
        const head = Buffer.alloc(3);
        if (fs.readSync(fd, head, 0, 3, 0) === 3 && head.toString('latin1') === 'ID3') {
          rec.error = 'unreadable ID3 tag';
        }
      } finally { fs.closeSync(fd); }
    } catch (e) { rec.error = String(e.message); }
    return rec;
  }
  const ids = new Set(tag.frames.map(f => f.id));
  const seen = new Set();
  for (const f of tag.frames) {
    if (f.id !== 'TXXX') continue;
    const desc = (id3bin.parseTxxxDesc(f.data) || '').trim();
    if (!desc || seen.has(desc)) continue;
    const std = DUPLICATE_TABLE[desc.toLowerCase()];
    if (std && ids.has(std)) { seen.add(desc); rec.tag_keys.push(desc); }
  }
  const apics = tag.frames.filter(f => f.id === 'APIC');
  apics.forEach((f, idx) => {
    const p = id3bin.parseApic(f.data);
    if (!p) return;
    if (String(p.mime || '').trim()) return;
    const img = f.data.slice(p.imgStart);
    if (!img.length) return;
    if (sniffImageMime(img) && validImage(img)) rec.covers.push(idx);
  });
  return rec;
}
function summaryOf(rec) {
  if (rec.error) return rec.error;
  const parts = [];
  if (rec.tag_keys.length) parts.push(`tags ${rec.tag_keys.join(', ')}`);
  if (rec.covers.length) parts.push(`${rec.covers.length} cover MIME(s)`);
  return parts.length ? parts.join('; ') : 'clean';
}

function repairFile(filePath) {
  const rec = scanFile(filePath);
  if (rec.error || (rec.tag_keys.length === 0 && rec.covers.length === 0)) return rec;
  try {
    const tag = id3bin.loadId3Frames(filePath);
    if (!tag) { rec.error = 'unreadable ID3 tag'; return rec; }
    const drop = new Set(rec.tag_keys);
    const coverSet = new Set(rec.covers);
    let apicIdx = -1;
    const frames = [];
    for (const f of tag.frames) {
      if (f.id === 'TXXX') {
        const desc = (id3bin.parseTxxxDesc(f.data) || '').trim();
        if (drop.has(desc)) continue; // delete the shadowing frame
        frames.push(f);
        continue;
      }
      if (f.id === 'APIC') {
        apicIdx++;
        if (coverSet.has(apicIdx)) {
          const p = id3bin.parseApic(f.data);
          const img = f.data.slice(p.imgStart);
          const sniffed = sniffImageMime(img);
          if (p && sniffed && !String(p.mime || '').trim()) {
            // Rebuild with a proper MIME; keep type, description bytes, image.
            const enc = f.data[0];
            const descBytes = f.data.slice(p.descStart, p.imgStart - ((enc === 1 || enc === 2) ? 2 : 1));
            const fixed = Buffer.concat([
              Buffer.from([enc]),
              Buffer.from(sniffed, 'latin1'), Buffer.from([0]),
              Buffer.from([p.type & 0xff]),
              descBytes,
              (enc === 1 || enc === 2) ? Buffer.from([0, 0]) : Buffer.from([0]),
              img,
            ]);
            frames.push({ id: 'APIC', data: fixed });
            continue;
          }
        }
        frames.push(f);
        continue;
      }
      frames.push(f);
    }
    tag.frames = frames;
    id3bin.storeId3Frames(filePath, tag);
    rec.repaired = true;
    log('Albuman.Repair', 'info', `repaired ${filePath}`);
  } catch (e) { rec.error = String(e.message); log('Albuman.Repair', 'warn', `repair failed ${filePath}: ${e.message}`); }
  return rec;
}

function scanPaths(paths, progress = null) {
  const acc = { scanned: 0, files_with_issues: 0, files_repaired: 0, tag_keys: 0, covers: 0, fixed_paths: [], failures: [] };
  const recs = [];
  const total = (paths || []).length;
  let done = 0;
  for (const p of (paths || [])) {
    const r = scanFile(p);
    acc.scanned++;
    recs.push(r);
    if (r.error) acc.failures.push(`${path.basename(String(p))}: ${r.error}`);
    else if (r.tag_keys.length || r.covers.length) {
      acc.files_with_issues++;
      acc.tag_keys += r.tag_keys.length;
      acc.covers += r.covers.length;
    }
    done++;
    try { if (progress) progress(done, total); } catch {}
  }
  return { summary: acc, records: recs };
}
function repairPaths(paths, progress = null) {
  const acc = { scanned: 0, files_with_issues: 0, files_repaired: 0, tag_keys: 0, covers: 0, fixed_paths: [], failures: [] };
  const total = (paths || []).length;
  let done = 0;
  for (const p of (paths || [])) {
    let r;
    try { r = repairFile(p); }
    catch (e) { r = { path: String(p), tag_keys: [], covers: [], repaired: false, error: String(e.message) }; }
    acc.scanned++;
    if (r.error) acc.failures.push(`${path.basename(String(p))}: ${r.error}`);
    else if (r.tag_keys.length || r.covers.length) {
      acc.files_with_issues++;
      acc.tag_keys += r.tag_keys.length;
      acc.covers += r.covers.length;
      if (r.repaired) { acc.files_repaired++; acc.fixed_paths.push(String(p)); }
    }
    done++;
    try { if (progress) progress(done, total); } catch {}
  }
  log('Albuman.Repair', 'info', `repair done: ${JSON.stringify(acc)}`);
  return acc;
}
function formatSummary(s) {
  if (!s.files_with_issues && !(s.failures || []).length) return `Checked ${s.scanned} file(s); no problems found.`;
  const parts = [`Checked ${s.scanned} file(s)`];
  if (s.files_repaired) parts.push(`repaired ${s.files_repaired} file(s)`);
  if (s.tag_keys) parts.push(`removed ${s.tag_keys} duplicate tag key(s)`);
  if (s.covers) parts.push(`fixed ${s.covers} cover MIME field(s)`);
  if ((s.failures || []).length) parts.push(`${s.failures.length} failed`);
  return parts.join('; ') + '.';
}

module.exports = { DUPLICATE_TABLE, scanFile, repairFile, scanPaths, repairPaths, formatSummary, summaryOf };
