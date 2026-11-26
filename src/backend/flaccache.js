'use strict';
// FLAC check result cache — one JSON file per scanned root, mirroring the
// library cache pattern (Q8): sha1(root) filename, version-gated load,
// atomic tmp+rename save. Each entry stores the raw probe report (before
// album-context annotation, which is recomputed per scan) plus the options
// that produced it. A hit requires the file's size+mtime to match and the
// cached options to be at least as strong as requested — verify/deep are
// strict supersets of the weaker scan, so one full deep+verify pass makes
// every weaker later pass instant too. Tag writes and remuxes change
// mtimes, so edited files fall out of the cache exactly like the library
// cache's incremental rescan.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { appdataBase } = require('./util');

const CACHE_VERSION = 1;

function cachePath(root) {
  const h = crypto.createHash('sha1').update(path.resolve(String(root))).digest('hex').slice(0, 16);
  return path.join(appdataBase(), `flaccheck_cache-${h}.json`);
}
function loadCheckCache(root) {
  try {
    const d = JSON.parse(fs.readFileSync(cachePath(root), 'utf8'));
    if (d && typeof d === 'object' && !Array.isArray(d)
      && d.cache_version === CACHE_VERSION && d.files && typeof d.files === 'object') {
      return { root: path.resolve(String(root)), files: d.files };
    }
  } catch {}
  return { root: path.resolve(String(root)), files: {} };
}
// Hit = same size + same mtime + cached options at least as strong as the
// requested ones. Returns a deep clone: album-context annotation mutates
// reports, and the stored entry must stay pristine for the next scan.
function cacheHit(cache, filePath, verify, deep) {
  const e = cache.files[String(filePath)];
  if (!e || typeof e !== 'object') return null;
  if (verify && e.verify !== true) return null;
  if (deep && e.deep !== true) return null;
  let st;
  try { st = fs.statSync(String(filePath)); } catch { return null; }
  if (st.size !== e.size || st.mtimeMs !== e.mtime_ms) return null;
  try { return JSON.parse(JSON.stringify(e.report)); } catch { return null; }
}
function cacheStore(cache, filePath, report, verify, deep) {
  let st;
  try { st = fs.statSync(String(filePath)); } catch { return; }
  try {
    cache.files[String(filePath)] = {
      size: st.size, mtime_ms: st.mtimeMs,
      verify: !!verify, deep: !!deep,
      report: JSON.parse(JSON.stringify(report)),
    };
  } catch {}
}
// Atomic save; entries for files that no longer exist are pruned so the
// cache tracks the scanned tree. Errors are swallowed (a read-only config
// dir must never fail a check).
function saveCheckCache(cache, root) {
  const files = {};
  for (const [p, e] of Object.entries(cache.files || {})) {
    try { fs.statSync(p); files[p] = e; } catch {}
  }
  try {
    const target = cachePath(root);
    const tmp = target + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ cache_version: CACHE_VERSION, root: cache.root, files }), 'utf8');
    fs.renameSync(tmp, target);
  } catch { try { fs.unlinkSync(cachePath(root) + '.tmp'); } catch {} }
}
// Settings "reset": drop every root's cached results. Returns how many
// cache files were removed.
function resetCheckCaches() {
  let n = 0;
  try {
    const base = appdataBase();
    for (const f of fs.readdirSync(base)) {
      if (f.startsWith('flaccheck_cache-') && f.endsWith('.json')) {
        try { fs.unlinkSync(path.join(base, f)); n++; } catch {}
      }
    }
  } catch {}
  return n;
}

module.exports = {
  CACHE_VERSION, cachePath, loadCheckCache, cacheHit, cacheStore,
  saveCheckCache, resetCheckCaches,
};
