'use strict';
// Tag→filename rename (C01) — port of MusicMan/musicman/operations.py
// (plan_renames/apply_plans/write_undo_log/undo_from_log). Plans a batch
// rename from tag values, previews every old→new path, applies
// sequentially with a per-item result, and records a JSON undo log that
// can reverse a batch after validating it against the current tree.
// Never writes tags — tags.js is read-only here.
const fs = require('fs');
const path = require('path');
const { appdataBase, log } = require('./util');
const paths = require('./paths');
const tags = require('./tags');
const library = require('./library');

const DEFAULT_TEMPLATE = '{track} - {title}';

function undoLogPath() { return path.join(appdataBase(), 'rename_log.json'); }
function readUndoLog() {
  try {
    const d = JSON.parse(fs.readFileSync(undoLogPath(), 'utf8'));
    if (d && Array.isArray(d.sessions)) return d;
  } catch {}
  return { sessions: [] };
}
function writeUndoLog(logData) {
  const tmp = undoLogPath() + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(logData), 'utf8');
    fs.renameSync(tmp, undoLogPath());
  } catch (e) { log('Albuman.Rename', 'warn', `undo log write failed: ${e.message}`); }
}
const UNDO_SESSIONS_KEPT = 20;

// Track number padded to 2 digits: tag first, then filename, else 00.
function trackNoFor(p, info) {
  const tag = paths.coerceInt(tags.tagText(info, 'tracknumber'));
  const n = tag != null ? tag : library.parseTrackNumber(p);
  return n != null ? String(n).padStart(2, '0') : '00';
}
// Template tokens: {track} {title} {artist} {albumartist} {album} {year}
function buildName(template, p, info, cv) {
  const year = paths.parseYear(tags.tagText(info, 'date')) || '';
  const map = {
    track: trackNoFor(p, info),
    title: tags.tagText(info, 'title') || cv.title,
    artist: tags.tagText(info, 'artist') || cv.artist,
    albumartist: tags.tagText(info, 'albumartist') || cv.artist,
    album: tags.tagText(info, 'album') || cv.album,
    year,
  };
  let name = String(template == null || !template.trim() ? DEFAULT_TEMPLATE : template);
  for (const [k, v] of Object.entries(map)) {
    name = name.split(`{${k}}`).join(String(v || '').trim());
  }
  // strip tokens the template never referenced
  name = name.replace(/\{[a-z]+\}/g, '').trim();
  name = paths.sanitizeFilename(name);
  return `${name}${path.extname(String(p))}`;
}

// Plan a rename batch for audio paths (same album folder is typical but
// not required). Collisions within a directory are resolved with the
// shared uniqueName helper so two tracks never target one name.
async function planRenames(pathsIn, template = DEFAULT_TEMPLATE) {
  const plans = [], errors = [];
  const claimed = new Set(); // normcase(dir + sep + name) pairs claimed this batch
  const existsOnDisk = (dir, name) => { try { return fs.existsSync(path.join(dir, name)); } catch { return false; }; };
  for (const p of pathsIn) {
    try {
      const info = await tags.readInfo(p);
      const cv = library.coreValues(p, info.values);
      const raw = buildName(template, p, info, cv);
      const dir = path.dirname(String(p));
      const base = path.basename(String(p));
      if (raw === base) { continue; } // no change
      const key = paths.normcase(path.join(dir, raw));
      const diskTaken = existsOnDisk(dir, raw) && !(paths.normcase(path.join(dir, base)) === key);
      const finalName = (!diskTaken && !claimed.has(key))
        ? raw
        : paths.uniqueName(dir, raw, (d, n) => {
            if (paths.normcase(path.join(d, n)) === paths.normcase(path.join(d, base))) return false;
            return existsOnDisk(d, n) || claimed.has(paths.normcase(path.join(d, n)));
          });
      claimed.add(paths.normcase(path.join(dir, finalName)));
      plans.push({ from: String(p), to: path.join(dir, finalName), name: finalName });
    } catch (e) {
      errors.push({ path: String(p), error: String((e && e.message) || e) });
    }
  }
  return { plans, errors, template };
}

// Apply a planned batch. Every target must differ from its source and
// must not already exist (the plan guarantees both — re-verified here).
// Returns {ok, renamed, errors, sessionTs}; a failure is per-item and
// the batch continues.
function applyRenames(plansIn, root) {
  const rootAbs = path.resolve(String(root));
  const renamed = [], errors = [];
  for (const p of (plansIn || [])) {
    try {
      const from = path.resolve(String(p.from));
      const to = path.resolve(String(p.to));
      if (!from.startsWith(rootAbs) || !to.startsWith(rootAbs)) {
        errors.push({ path: p.from, error: 'path outside the library root' });
        continue;
      }
      if (from === to) continue;
      if (paths.normcase(to) !== paths.normcase(from) && fs.existsSync(to)) {
        errors.push({ path: p.from, error: `target already exists: ${path.basename(to)}` });
        continue;
      }
      fs.renameSync(from, to);
      renamed.push({ from: String(p.from), to: String(p.to) });
    } catch (e) {
      errors.push({ path: String(p.from), error: String((e && e.message) || e) });
    }
  }
  let sessionTs = null;
  if (renamed.length) {
    sessionTs = Date.now();
    const data = readUndoLog();
    data.sessions.push({ ts: sessionTs, root: String(root), renames: renamed });
    while (data.sessions.length > UNDO_SESSIONS_KEPT) data.sessions.shift();
    writeUndoLog(data);
    log('Albuman.Rename', 'info', `renamed ${renamed.length} file(s) (session ${sessionTs})`);
  }
  return { ok: errors.length === 0, renamed, errors, sessionTs };
}

function findSession(ts) {
  const data = readUndoLog();
  return data.sessions.find((s) => String(s.ts) === String(ts)) || null;
}
function undoSessions() {
  return readUndoLog().sessions.map((s) => ({ ts: s.ts, root: s.root, count: (s.renames || []).length }));
}

// Reverse a batch. Validated against the current tree: only files that
// still exist under their renamed name and whose original name is free
// are restored; everything else is reported. The used session is then
// dropped from the log.
function undoRenames(ts, root) {
  const session = findSession(ts);
  if (!session) return { ok: false, restored: 0, errors: ['no such rename session'] };
  const rootAbs = path.resolve(String(root));
  const restored = [], errors = [];
  for (const r of (session.renames || [])) {
    try {
      const from = path.resolve(r.from), to = path.resolve(r.to);
      if (!to.startsWith(rootAbs) || !from.startsWith(rootAbs)) {
        errors.push({ path: r.to, error: 'path outside the library root' });
        continue;
      }
      if (!fs.existsSync(to)) { errors.push({ path: r.to, error: 'renamed file is gone' }); continue; }
      if (fs.existsSync(from)) { errors.push({ path: r.from, error: 'original name is taken' }); continue; }
      fs.renameSync(to, from);
      restored.push({ from: r.from, to: r.to });
    } catch (e) {
      errors.push({ path: r.to, error: String((e && e.message) || e) });
    }
  }
  const data = readUndoLog();
  data.sessions = data.sessions.filter((s) => String(s.ts) !== String(ts));
  writeUndoLog(data);
  log('Albuman.Rename', 'info', `undo session ${ts}: restored ${restored.length}, errors ${errors.length}`);
  return { ok: errors.length === 0, restored, errors };
}

module.exports = {
  DEFAULT_TEMPLATE, planRenames, applyRenames,
  undoSessions, findSession, undoRenames, readUndoLog, buildName, trackNoFor,
};
