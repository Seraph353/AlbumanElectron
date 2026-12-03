'use strict';
// Library scan + cache — port of albuman/library.py (BACKEND.md §3).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { appdataBase, log } = require('./util');
const tags = require('./tags');
const lyrics = require('./lyrics');

const CACHE_VERSION = 5;
// Multi-disc (B12/C04): `CD1/`, `Disc 2/`, `disc_3` subfolders inside an
// album folder become discs — files inside get an inferred discnumber.
const DISC_DIR_RE = /^(?:cd|disc)[\s._-]*(\d{1,2})$/i;
const SCANNER_EXTS = new Set(['.mp3', '.flac', '.m4a', '.aac', '.wma', '.ogg', '.opus', '.wav']);
const ALBUM_ART_NAMES = [
  'folder.jpg', 'folder.png', 'folder.jpeg', 'cover.jpg', 'cover.png',
  'cover.jpeg', 'front.jpg', 'front.png', 'front cover.jpg', 'albumart.jpg',
  'albumart.png', 'albumartsmall.jpg',
];
const ARTIST_ART_NAMES = ['artist.jpg', 'artist.png', 'artist.jpeg'];

function sortByLower(arr) { return arr.sort((a, b) => a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0); }

function findArt(folder, names) {
  try {
    const entries = fs.readdirSync(folder, { withFileTypes: true });
    const map = new Map();
    for (const e of entries) {
      try { if (e.isFile()) map.set(e.name.toLowerCase(), path.join(folder, e.name)); } catch {}
    }
    for (const n of names) {
      const hit = map.get(n.toLowerCase());
      if (hit) return hit;
    }
  } catch {}
  return null;
}
const findAlbumArt = (folder) => findArt(folder, ALBUM_ART_NAMES);
const findArtistArt = (folder) => findArt(folder, ARTIST_ART_NAMES);

const TRACK_NUM_RE = /^\s*(\d{1,3})(?:\s*[-._]\s*|\s+)/;
function parseTrackNumber(filename) {
  const m = TRACK_NUM_RE.exec(path.basename(String(filename)));
  if (!m) return null;
  const n = parseInt(m[1], 10);
  return Number.isFinite(n) ? n : null;
}
function parseTitleFromFilename(filename) {
  const base = path.basename(String(filename));
  const stem = base.includes('.') ? base.slice(0, base.lastIndexOf('.')) : base;
  let s = stem;
  const m = TRACK_NUM_RE.exec(s);
  if (m) s = s.slice(m[0].length);
  return s.replace(/[\s\t\n\r]+/g, ' ').trim();
}
function firstOf(values) {
  if (!Array.isArray(values) || !values.length) return null;
  try {
    const s = String(values[0]).replace(/^\0+|\0+$/g, '').trim();
    return s.length ? s : null;
  } catch { return null; }
}
function coreValues(filePath, values) {
  const v = values || {};
  const title = firstOf(v.title) || parseTitleFromFilename(filePath);
  let artist = firstOf(v.artist);
  if (!artist) {
    const parent = path.dirname(String(filePath));
    const pp = path.basename(path.dirname(parent));
    artist = pp || path.basename(parent);
  }
  const album = firstOf(v.album) || path.basename(path.dirname(String(filePath)));
  return { title, artist, album };
}

const LRC_SYNC_RE = /^\s*(?:\[\d{1,2}:\d{2}(?:[.,]\d{1,3})?\])+/;
function lrcSynced(text) {
  for (const line of String(text || '').split('\n')) {
    if (!LRC_SYNC_RE.test(line)) continue;
    const body = line.replace(/^\s*(?:\[\d{1,2}:\d{2}(?:[.,]\d{1,3})?\])+/g, '').trim();
    if (body) return true;
  }
  return false;
}
function findLrc(audioPath) {
  const dir = path.dirname(String(audioPath));
  const base = path.basename(String(audioPath));
  const stem = base.includes('.') ? base.slice(0, base.lastIndexOf('.')) : base;
  const cands = [path.join(dir, stem + '.lrc')];
  // candidate 1: suffix replaced (same as stem+'.lrc' for normal names); check twice per spec
  const alt = String(audioPath).replace(/\.[^.]*$/, '.lrc');
  if (!cands.includes(alt)) cands.unshift(alt);
  for (const c of cands) {
    try {
      if (fs.statSync(c).isFile()) {
        let synced = null;
        try {
          const text = fs.readFileSync(c, 'utf8');
          synced = lrcSynced(text);
        } catch { synced = null; }
        return { lrcPath: c, lrcSynced: synced };
      }
    } catch {}
  }
  return { lrcPath: null, lrcSynced: null };
}
// Canonical .lrc companion path for an audio file: the sidecar findLrc()
// would pick, or the derived default when none exists yet. The renderer
// asks for this instead of re-deriving the path itself (B10).
function lrcPathFor(audioPath) {
  const found = findLrc(audioPath).lrcPath;
  if (found) return found;
  const base = path.basename(String(audioPath));
  const stem = base.includes('.') ? base.slice(0, base.lastIndexOf('.')) : base;
  return path.join(path.dirname(String(audioPath)), stem + '.lrc');
}

// Disc-aware file collection for an album folder (C04/B12): top-level
// audio files are disc=null; files inside recognized `CD1`/`Disc 2/`
// subfolders get that disc number. Other subdirectories keep the old
// one-level flatten (disc=null) — non-disc grouping is left alone.
function collectAlbumFiles(folder) {
  const out = [];
  let entries;
  try { entries = fs.readdirSync(folder, { withFileTypes: true }); }
  catch { return out; }
  const names = sortByLower(entries.map(e => e.name));
  const byName = new Map(entries.map(e => [e.name, e]));
  for (const name of names) {
    const e = byName.get(name);
    const full = path.join(folder, name);
    try {
      if (e.isFile()) {
        if (SCANNER_EXTS.has(path.extname(name).toLowerCase())) out.push({ path: full, disc: null });
      } else if (e.isDirectory()) {
        const discMatch = DISC_DIR_RE.exec(name);
        const discNum = discMatch ? Number(discMatch[1]) : null;
        let sub;
        try { sub = fs.readdirSync(full, { withFileTypes: true }); } catch { continue; }
        if (sub.some(s => { try { return s.isDirectory(); } catch { return false; } })) continue;
        const subNames = sortByLower(sub.filter(s => { try { return s.isFile(); } catch { return false; } }).map(s => s.name));
        for (const sn of subNames) {
          if (SCANNER_EXTS.has(path.extname(sn).toLowerCase())) out.push({ path: path.join(full, sn), disc: discNum });
        }
      }
    } catch {}
  }
  return out;
}

function audioFilesIn(folder) {
  let out = [];
  let entries;
  try { entries = fs.readdirSync(folder, { withFileTypes: true }); }
  catch { return out; }
  const names = sortByLower(entries.map(e => e.name));
  const byName = new Map(entries.map(e => [e.name, e]));
  for (const name of names) {
    const e = byName.get(name);
    const full = path.join(folder, name);
    try {
      if (e.isFile()) {
        if (SCANNER_EXTS.has(path.extname(name).toLowerCase())) out.push(full);
      } else if (e.isDirectory()) {
        let sub;
        try { sub = fs.readdirSync(full, { withFileTypes: true }); } catch { continue; }
        if (sub.some(s => { try { return s.isDirectory(); } catch { return false; } })) continue;
        const subNames = sortByLower(sub.filter(s => { try { return s.isFile(); } catch { return false; } }).map(s => s.name));
        for (const sn of subNames) {
          if (SCANNER_EXTS.has(path.extname(sn).toLowerCase())) out.push(path.join(full, sn));
        }
      }
    } catch {}
  }
  return out;
}

async function scanLibrary(root) {
  if (!root) return [];
  try { if (!fs.statSync(String(root)).isDirectory()) return []; } catch { return []; }
  let instrSet = new Set();
  try { instrSet = lyrics.instrumentalSet(); } catch { instrSet = new Set(); }
  let artistEntries;
  try {
    artistEntries = fs.readdirSync(String(root), { withFileTypes: true })
      .filter(e => { try { return e.isDirectory(); } catch { return false; } });
  } catch { return []; }
  const artistNames = sortByLower(artistEntries.map(e => e.name));
  // Incremental rescan: reuse the cached album (tracks + tag payloads) when
  // the album folder's signature is unchanged, instead of re-reading every
  // file's tags. Only new/changed albums pay the full scan cost.
  const cached = readCachePayload(root);
  const cachedAlbums = new Map();
  if (cached && String(cached.root) === String(root) && cached.cache_version === CACHE_VERSION) {
    for (const a of (cached.artists || [])) {
      for (const b of (a.albums || [])) {
        if (b && b.folder) cachedAlbums.set(b.folder, b);
      }
    }
  }
  const artists = [];
  for (const aname of artistNames) {
    const afolder = path.join(String(root), aname);
    const artFile = findArtistArt(afolder);
    let albumEntries;
    try {
      albumEntries = fs.readdirSync(afolder, { withFileTypes: true })
        .filter(e => { try { return e.isDirectory(); } catch { return false; } });
    } catch { continue; }
    const albumNames = sortByLower(albumEntries.map(e => e.name));
    const albums = [];
    for (const bname of albumNames) {
      const bfolder = path.join(afolder, bname);
      const files = collectAlbumFiles(bfolder);
      if (!files.length) continue;
      const art = findAlbumArt(bfolder);
      const cachedB = cachedAlbums.get(bfolder);
      if (cachedB && signatureMatches(cachedB.sig, folderSignature(bfolder))) {
        albums.push({
          name: bname, folder: bfolder, artist: aname, art_file: art,
          tracks: (cachedB.tracks || []).map(t => trackFromPayload(t, instrSet)),
        });
        continue;
      }
      const tracks = [];
      for (const f of files) {
        let info = null;
        try { info = await tags.readInfo(f.path); } catch (e) { info = tags.makeTagInfo(f.path, null, {}, [], null, false, null, String(e.message)); }
        const cv = coreValues(f.path, info ? info.values : {});
        const { lrcPath, lrcSynced: synced } = findLrc(f.path);
        const key = lyrics.instrumentalKey(cv.title, cv.artist);
        tracks.push({
          index_num: parseTrackNumber(f.path),
          disc: f.disc,
          title: cv.title, artist: cv.artist, album: cv.album,
          duration: info ? info.duration : null,
          path: String(f.path), lrc_path: lrcPath, lrc_synced: synced,
          instrumental: !!(key && instrSet.has(key)),
          pending_lyrics: null, pending_source: null, pending_url: null,
          tags: info,
        });
      }
      tracks.sort((a, b) => {
        const ad = a.disc == null ? 0 : a.disc, bd = b.disc == null ? 0 : b.disc;
        if (ad !== bd) return ad - bd;
        const ai = a.index_num == null ? 1000000 : a.index_num;
        const bi = b.index_num == null ? 1000000 : b.index_num;
        if (ai !== bi) return ai - bi;
        const af = path.basename(a.path).toLowerCase(), bf = path.basename(b.path).toLowerCase();
        return af < bf ? -1 : af > bf ? 1 : 0;
      });
      albums.push({ name: bname, folder: bfolder, artist: aname, art_file: art, tracks });
    }
    if (!albums.length) continue;
    artists.push({ name: aname, folder: afolder, art_file: artFile, albums });
  }
  return artists;
}

// ---- album/artist derived counts ----
function albumStats(album) {
  const tracks = (album && album.tracks) || [];
  let lyricsCount = 0, instrCount = 0, missingLyrics = 0, incomplete = 0, untaggable = 0;
  for (const t of tracks) {
    try { if (t.lrc_path && fs.statSync(t.lrc_path).isFile()) lyricsCount++; } catch {}
    if (t.instrumental) instrCount++;
    else if (!t.lrc_path) missingLyrics++;
    const info = t.tags;
    if (!info || !info.backend) untaggable++;
    else if (tags.tagMissing(info).length) incomplete++;
  }
  return { lyrics_count: lyricsCount, instrumental_count: instrCount, missing_lyrics_count: missingLyrics, incomplete_tags_count: incomplete, untaggable_count: untaggable };
}
function consensus(album, key) {
  const seen = [];
  for (const t of ((album && album.tracks) || [])) {
    const info = t.tags;
    if (!info || !info.backend) continue;
    const v = tags.tagText(info, key);
    if (!seen.includes(v)) seen.push(v);
  }
  return seen.length === 1 ? seen[0] : '';
}
function agreesOn(album, key) {
  const set = new Set();
  for (const t of ((album && album.tracks) || [])) {
    const info = t.tags;
    if (!info || !info.backend) continue;
    set.add(tags.tagText(info, key));
  }
  return set.size <= 1;
}

// ---- cache ----
// One cache file per library root (Q8): switching roots no longer
// discards the other root's cache — each root reloads instantly on the
// next start. The payload itself (and CACHE_VERSION) is unchanged.
function legacyCachePath() { return path.join(appdataBase(), 'library_cache.json'); }
function cachePath(root) {
  const h = crypto.createHash('sha1').update(String(root)).digest('hex').slice(0, 16);
  return path.join(appdataBase(), `library_cache-${h}.json`);
}
function readJsonCache(file) {
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (d && typeof d === 'object' && !Array.isArray(d)) return d;
  } catch {}
  return null;
}
// Raw cache JSON for a root regardless of staleness — the per-root file
// first, then the pre-per-root single file (migration source). Input for
// incremental rescans and the loadLibraryCache fast path.
function readCachePayload(root) {
  const perRoot = readJsonCache(cachePath(root));
  if (perRoot) return perRoot;
  const legacy = readJsonCache(legacyCachePath());
  if (legacy && String(legacy.root) === String(root)) return legacy;
  return null;
}
function signatureMatches(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === 3 && b.length === 3
    && a[0] === b[0] && Math.abs(a[1] - b[1]) <= 1e-6 && a[2] === b[2];
}
// Cached track payload -> runtime track (shared by loadLibraryCache and the
// incremental rescan path in scanLibrary).
function trackFromPayload(t, instrSet) {
  let info = t.tags ? tags.fromPayload(t.path, t.tags) : null;
  if (info && info.backend == null && info.error == null) {
    info = tags.makeTagInfo(t.path, null, info.values, info.pictures, info.lyrics, info.lyrics_synced, info.duration, 'not scanned yet');
  }
  const key = lyrics.instrumentalKey(t.title, t.artist);
  return {
    index_num: t.index_num, disc: t.disc != null ? t.disc : null,
    title: t.title, artist: t.artist, album: t.album,
    duration: t.duration, path: t.path, lrc_path: t.lrc_path, lrc_synced: t.lrc_synced,
    instrumental: !!(key && instrSet.has(key)),
    pending_lyrics: null, pending_source: null, pending_url: null,
    tags: info,
  };
}
function folderSignature(root) {
  const artNames = new Set([...ALBUM_ART_NAMES, ...ARTIST_ART_NAMES].map(s => s.toLowerCase()));
  let count = 0, newest = 0.0;
  const names = [];
  const stack = [String(root)];
  while (stack.length) {
    const d = stack.pop();
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const full = path.join(d, e.name);
      try {
        if (e.isDirectory()) { stack.push(full); continue; }
        if (!e.isFile()) continue;
        const ext = path.extname(e.name).toLowerCase();
        const counted = SCANNER_EXTS.has(ext) || ext === '.lrc' || artNames.has(e.name.toLowerCase());
        if (!counted) continue;
        count++;
        names.push(e.name);
        try {
          const mt = fs.statSync(full).mtimeMs / 1000;
          if (mt > newest) newest = mt;
        } catch {}
      } catch {}
    }
  }
  names.sort();
  return [count, newest, names.join('\u0001')];
}
async function saveLibraryCache(root, artists, signature) {
  const sig = signature || folderSignature(root);
  const payload = {
    root: String(root),
    cache_version: CACHE_VERSION,
    signature: sig,
    artists: (artists || []).map(a => ({
      name: a.name, folder: a.folder, art_file: a.art_file,
      albums: (a.albums || []).map(b => ({
        name: b.name, folder: b.folder, artist: b.artist, art_file: b.art_file,
        sig: folderSignature(b.folder),
        tracks: (b.tracks || []).map(t => ({
          index_num: t.index_num, disc: t.disc != null ? t.disc : null,
          title: t.title, artist: t.artist, album: t.album,
          duration: t.duration, path: t.path, lrc_path: t.lrc_path, lrc_synced: t.lrc_synced,
          tags: t.tags ? tags.toPayload(t.tags) : null,
        })),
      })),
    })),
  };
  try { fs.writeFileSync(cachePath(root), JSON.stringify(payload), 'utf8'); } catch (e) {
    log('Albuman.Library', 'warn', `cache save failed: ${e.message}`);
  }
  // Migration: once the per-root file is written, the old single-file
  // cache for this root is redundant — remove it so it can never shadow
  // a different root's legacy cache.
  try {
    if (fs.existsSync(legacyCachePath())) {
      const legacy = readJsonCache(legacyCachePath());
      if (legacy && String(legacy.root) === String(root)) fs.unlinkSync(legacyCachePath());
    }
  } catch {}
  return true;
}
function loadLibraryCache(root) {
  try {
    const data = readCachePayload(root);
    if (!data) return null;
    if (String(data.root) !== String(root)) return null;
    if (data.cache_version !== CACHE_VERSION) return null;
    if (!Array.isArray(data.signature) || data.signature.length !== 3) return null;
    if (!signatureMatches(folderSignature(root), data.signature)) return null;
    let instrSet = new Set();
    try { instrSet = lyrics.instrumentalSet(); } catch {}
    const artists = (data.artists || []).map(a => ({
      name: a.name, folder: a.folder, art_file: a.art_file || null,
      albums: (a.albums || []).map(b => ({
        name: b.name, folder: b.folder, artist: b.artist, art_file: b.art_file || null,
        tracks: (b.tracks || []).map(t => trackFromPayload(t, instrSet)),
      })),
    }));
    return artists;
  } catch { return null; }
}
async function reloadTrackTags(trackPath) {
  const info = await tags.readInfo(trackPath);
  const cv = coreValues(trackPath, info ? info.values : {});
  const { lrcPath, lrcSynced: synced } = findLrc(trackPath);
  let instr = false;
  try {
    const key = lyrics.instrumentalKey(cv.title, cv.artist);
    instr = !!(key && lyrics.instrumentalSet().has(key));
  } catch {}
  // disc number is inferred from the file's position inside a CD/Disc
  // subfolder of its album (B12/C04) — re-derived on reload
  let disc = null;
  try {
    const dirName = path.dirname(String(trackPath));
    // when the file sits directly in a CD/Disc folder, the album folder
    // is one level up
    const albumDir = DISC_DIR_RE.test(path.basename(dirName)) ? path.dirname(dirName) : dirName;
    const files = collectAlbumFiles(albumDir);
    const hit = files.find(f => String(f.path) === String(trackPath));
    if (hit) disc = hit.disc;
  } catch {}
  return {
    index_num: parseTrackNumber(trackPath),
    disc,
    title: cv.title, artist: cv.artist, album: cv.album,
    duration: info ? info.duration : null,
    path: String(trackPath), lrc_path: lrcPath, lrc_synced: synced,
    instrumental: instr, pending_lyrics: null, pending_source: null, pending_url: null,
    tags: info,
  };
}

module.exports = {
  SCANNER_EXTS: [...SCANNER_EXTS], ALBUM_ART_NAMES, ARTIST_ART_NAMES,
  findAlbumArt, findArtistArt,
  parseTrackNumber, parseTitleFromFilename, coreValues, lrcSynced, findLrc, lrcPathFor,
  audioFilesIn, collectAlbumFiles, scanLibrary, albumStats, consensus, agreesOn,
  folderSignature, saveLibraryCache, loadLibraryCache, reloadTrackTags, cachePath,
};
