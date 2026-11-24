'use strict';
// Change-log drafter — port of albuman/changes.py (BACKEND.md §11).
const fs = require('fs');
const path = require('path');
const os = require('os');

const DATE_RE = /^\s*(?:Change\s+)?(\d{1,2})\/(\d{1,2})\/(\d{2})\s*$/i;
const AUDIO_EXTS = new Set(['.aac', '.ape', '.flac', '.m4a', '.mka', '.mp3', '.ogg', '.opus', '.wav', '.wma', '.wv']);

function defaultDbPath() {
  // repo-adjacent state file; in Electron keep beside config for portability
  const xdg = process.env.XDG_CONFIG_HOME;
  const base = (xdg && xdg.length) ? path.join(xdg, 'albuman') : path.join(os.homedir(), '.config', 'albuman');
  return path.join(base, '.albuman_change_state.json');
}
function loadDb(dbPath) {
  const p = dbPath || defaultDbPath();
  try {
    const d = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (d && typeof d === 'object' && d.libraries && typeof d.libraries === 'object') {
      return { data: d, path: p };
    }
  } catch {}
  return { data: { version: 1, libraries: {} }, path: p };
}
function saveDb(dbPath, data) {
  try {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const tmp = dbPath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, dbPath);
  } catch {}
}
function librarySnapshot(root) {
  const out = {};
  const stack = [String(root)];
  const files = [];
  while (stack.length) {
    const d = stack.pop();
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const full = path.join(d, e.name);
      try {
        if (e.isDirectory()) stack.push(full);
        else if (e.isFile()) files.push(full);
      } catch {}
    }
  }
  files.sort((a, b) => a.toLowerCase() < b.toLowerCase() ? -1 : 1);
  for (const f of files) {
    if (!AUDIO_EXTS.has(path.extname(f).toLowerCase())) continue;
    const rel = path.relative(String(root), f).split(path.sep).join('/');
    const parts = rel.split('/');
    if (parts.length < 3) continue;
    const artist = parts[parts.length - 3], album = parts[parts.length - 2];
    const albumKey = `${parts[parts.length - 3]}/${parts[parts.length - 2]}`;
    let st;
    try { st = fs.statSync(f); } catch { continue; }
    if (!out[albumKey]) out[albumKey] = { artist, album, files: {} };
    out[albumKey].files[rel] = { mtime_ns: Math.round(st.mtimeMs * 1e6), size: st.size };
  }
  return out;
}
function snapshotChanges(prev, cur) {
  const additions = [], removals = [], changedAlbums = [], changedFiles = [];
  const prevFiles = new Set(), curFiles = new Set();
  for (const [albumKey, a] of Object.entries(prev)) for (const f of Object.keys(a.files || {})) prevFiles.add(f);
  for (const [albumKey, a] of Object.entries(cur)) for (const f of Object.keys(a.files || {})) curFiles.add(f);
  const cf = (s) => String(s).toLowerCase();
  const sortedKeys = (o) => Object.keys(o).sort((a, b) => cf(a) < cf(b) ? -1 : 1);
  for (const k of sortedKeys(cur)) {
    if (!prev[k]) {
      additions.push({ artist: cur[k].artist, album: cur[k].album });
    }
  }
  for (const k of sortedKeys(prev)) {
    if (!cur[k]) removals.push(`${prev[k].artist} - '${prev[k].album}'`);
  }
  for (const k of sortedKeys(cur)) {
    if (!prev[k]) continue;
    const a = prev[k].files || {}, b = cur[k].files || {};
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    let n = 0;
    for (const f of keys) {
      const x = a[f], y = b[f];
      if (!x || !y || x.mtime_ns !== y.mtime_ns || x.size !== y.size) { n++; changedFiles.push(f); }
    }
    if (n) changedAlbums.push({ artist: cur[k].artist, album: cur[k].album, files: n });
  }
  changedFiles.sort((a, b) => cf(a) < cf(b) ? -1 : 1);
  return { additions, changedAlbums, changedFiles, removals };
}
function lastLogEntry(logPath) {
  try {
    const text = fs.readFileSync(String(logPath), 'utf8');
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const m = DATE_RE.exec(lines[i]);
      if (m) {
        const dd = parseInt(m[1], 10), mm = parseInt(m[2], 10), yy = parseInt(m[3], 10);
        return new Date(2000 + yy, mm - 1, dd);
      }
    }
  } catch {}
  return null;
}
function headerFor(date) {
  const p = (n) => String(n).padStart(2, '0');
  return `Change ${p(date.getDate())}/${p(date.getMonth() + 1)}/${String(date.getFullYear()).slice(2)}`;
}
function draftChanges(logPath, libraryRoot, now = null, databasePath = null) {
  const dbP = databasePath || defaultDbPath();
  const { data: db } = loadDb(dbP);
  const rootKey = path.resolve(String(libraryRoot)).split(path.sep).join('/');
  const current = librarySnapshot(String(libraryRoot));
  const prevEntry = (db.libraries[rootKey] && db.libraries[rootKey].albums) || null;
  const lastEntry = lastLogEntry(logPath);
  const observed = now || new Date();
  const header = headerFor(observed);
  if (!prevEntry) {
    const n = Object.keys(current).length;
    const text = `${header}\nInitialized change tracking for this library.\nRecorded ${n} album(s) as the starting state.\nNo changes drafted until the next scan.`;
    return {
      last_entry: lastEntry ? lastEntry.toISOString().slice(0, 10) : null,
      changed_albums: [], changed_files: [], additions: [], removals: [],
      initialized: true, text, _snapshot: current, _library_root: rootKey, _database_path: dbP,
    };
  }
  const { additions, changedAlbums, changedFiles, removals } = snapshotChanges(prevEntry, current);
  const lines = [header];
  const byArtist = new Map();
  for (const a of additions) {
    if (!byArtist.has(a.artist)) byArtist.set(a.artist, []);
    byArtist.get(a.artist).push(a.album);
  }
  if (additions.length) {
    lines.push('Added:');
    for (const artist of [...byArtist.keys()].sort((a, b) => a.toLowerCase() < b.toLowerCase() ? -1 : 1)) {
      lines.push(`Added ${artist} - ${byArtist.get(artist).map(a => `'${a}'`).join(', ')}`);
    }
  }
  if (changedAlbums.length) {
    lines.push('Updated:');
    for (const c of changedAlbums.sort((a, b) => (a.artist.toLowerCase() < b.artist.toLowerCase() ? -1 : 1))) {
      lines.push(`Updated audio file(s) for ${c.artist} - '${c.album}'`);
    }
  }
  if (removals.length) {
    lines.push('Removal:');
    for (const r of removals) lines.push(`Removed ${r}`);
  }
  if (!additions.length && !changedAlbums.length && !removals.length) lines.push('No library changes detected.');
  return {
    last_entry: lastEntry ? lastEntry.toISOString().slice(0, 10) : null,
    changed_albums: changedAlbums, changed_files: changedFiles, additions, removals,
    initialized: false, text: lines.join('\n'),
    _snapshot: current, _library_root: rootKey, _database_path: dbP,
  };
}
function toPayload(draft) {
  return {
    last_entry: draft.last_entry, changed_albums: draft.changed_albums,
    changed_files: draft.changed_files, additions: draft.additions,
    removals: draft.removals, initialized: draft.initialized, text: draft.text,
  };
}
function appendDraft(logPath, draft) {
  const text = `\n\n${String(draft.text || '').replace(/\s+$/, '')}\n`;
  fs.appendFileSync(String(logPath), text, 'utf8');
  if (draft._library_root && draft._snapshot) {
    const { data } = loadDb(draft._database_path || defaultDbPath());
    data.libraries[draft._library_root] = { albums: draft._snapshot };
    data.version = 1;
    saveDb(draft._database_path || defaultDbPath(), data);
  }
  return true;
}

module.exports = { librarySnapshot, snapshotChanges, draftChanges, toPayload, appendDraft, defaultDbPath };
