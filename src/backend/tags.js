'use strict';
// Tag abstraction — port of albuman/tags.py (BACKEND.md §4).
// Read via music-metadata; MP3 write via node-id3; other formats via ffmpeg stream-copy.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { appdataBase, log } = require('./util');
const mm = require('./mm');

const LIST_SEP = '; ';
const NUMBERED_KEYS = new Set(['tracknumber', 'discnumber']);
const REQUIRED_KEYS = new Set(['title', 'artist', 'tracknumber', 'album', 'albumartist', 'date']);

// 22 fields in display order: [key, label, scope, kind, required, hint]
const FIELDS = [
  { key: 'title', label: 'Title', scope: 'track', kind: 'text', required: true, hint: '' },
  { key: 'artist', label: 'Artist', scope: 'track', kind: 'text', required: true, hint: '' },
  { key: 'tracknumber', label: 'Track No', scope: 'track', kind: 'text', required: true, hint: 'N or N/total' },
  { key: 'discnumber', label: 'Disc No', scope: 'track', kind: 'text', required: false, hint: 'N or N/total' },
  { key: 'album', label: 'Album', scope: 'album', kind: 'text', required: true, hint: '' },
  { key: 'albumartist', label: 'Album Artist', scope: 'album', kind: 'text', required: true, hint: '' },
  { key: 'date', label: 'Year / Date', scope: 'album', kind: 'text', required: true, hint: '1997 or 1997-05-03' },
  { key: 'genre', label: 'Genre', scope: 'album', kind: 'list', required: false, hint: 'multiple allowed' },
  { key: 'label', label: 'Publisher / Label', scope: 'album', kind: 'text', required: false, hint: '' },
  { key: 'copyright', label: 'Copyright', scope: 'album', kind: 'text', required: false, hint: '' },
  { key: 'artistsort', label: 'Artist Sort', scope: 'album', kind: 'text', required: false, hint: '' },
  { key: 'albumsort', label: 'Album Sort', scope: 'album', kind: 'text', required: false, hint: '' },
  { key: 'albumartistsort', label: 'Album Artist Sort', scope: 'album', kind: 'text', required: false, hint: '' },
  { key: 'musicbrainz_albumid', label: 'MusicBrainz Album Id', scope: 'album', kind: 'text', required: false, hint: '' },
  { key: 'musicbrainz_artistid', label: 'MusicBrainz Artist Id', scope: 'album', kind: 'text', required: false, hint: '' },
  { key: 'musicbrainz_albumartistid', label: 'MusicBrainz Album Artist Id', scope: 'album', kind: 'text', required: false, hint: '' },
  { key: 'composer', label: 'Composer', scope: 'track', kind: 'text', required: false, hint: '' },
  { key: 'bpm', label: 'BPM', scope: 'track', kind: 'int', required: false, hint: 'integer' },
  { key: 'comment', label: 'Comment', scope: 'track', kind: 'text', required: false, hint: '' },
  { key: 'isrc', label: 'ISRC', scope: 'track', kind: 'text', required: false, hint: '' },
  { key: 'titlesort', label: 'Title Sort', scope: 'track', kind: 'text', required: false, hint: '' },
  { key: 'musicbrainz_trackid', label: 'MusicBrainz Track Id', scope: 'track', kind: 'text', required: false, hint: '' },
];
const FIELD_BY_KEY = Object.fromEntries(FIELDS.map(f => [f.key, f]));
const ALBUM_FIELDS = FIELDS.filter(f => f.scope === 'album');
const TRACK_FIELDS = FIELDS.filter(f => f.scope === 'track');

// Per-format storage maps (membership = support test)
const ID3_MAP = {
  title: 'TIT2', artist: 'TPE1', album: 'TALB', albumartist: 'TPE2',
  tracknumber: 'TRCK', discnumber: 'TPOS', date: 'TDRC', genre: 'TCON',
  label: 'TPUB', copyright: 'TCOP', composer: 'TCOM', bpm: 'TBPM',
  comment: 'COMM', isrc: 'TSRC', titlesort: 'TSOT', artistsort: 'TSOP',
  albumsort: 'TSOA', albumartistsort: 'TSO2',
  musicbrainz_trackid: 'UFID',
  musicbrainz_albumid: 'TXXX:MusicBrainz Album Id',
  musicbrainz_artistid: 'TXXX:MusicBrainz Artist Id',
  musicbrainz_albumartistid: 'TXXX:MusicBrainz Album Artist Id',
};
const VORBIS_MAP = Object.fromEntries(FIELDS.map(f => [f.key, f.key]));
const MP4_MAP = {
  title: '\u00a9nam', artist: '\u00a9ART', album: '\u00a9alb', albumartist: 'aART',
  tracknumber: 'trkn', discnumber: 'disk', date: '\u00a9day', genre: '\u00a9gen',
  label: '----:com.apple.iTunes:Label', copyright: 'cprt', composer: '\u00a9wrt',
  bpm: 'tmpo', comment: '\u00a9cmt', isrc: '----:com.apple.iTunes:ISRC',
  titlesort: '----:com.apple.iTunes:TITLESORT', artistsort: '----:com.apple.iTunes:ARTISTSORT',
  albumsort: '----:com.apple.iTunes:ALBUMSORT', albumartistsort: '----:com.apple.iTunes:ALBUMARTISTSORT',
  musicbrainz_trackid: '----:com.apple.iTunes:MusicBrainz Release Track Id',
  musicbrainz_albumid: '----:com.apple.iTunes:MusicBrainz Album Id',
  musicbrainz_artistid: '----:com.apple.iTunes:MusicBrainz Artist Id',
  musicbrainz_albumartistid: '----:com.apple.iTunes:MusicBrainz Album Artist Id',
};
const ASF_MAP = {
  title: 'Title', artist: 'Author', album: 'WM/AlbumTitle', albumartist: 'WM/AlbumArtist',
  tracknumber: 'WM/TrackNumber', discnumber: 'WM/PartOfSet', date: 'WM/Year',
  genre: 'WM/Genre', label: 'WM/Publisher', copyright: 'Copyright',
  composer: 'WM/Composer', bpm: 'WM/BeatsPerMinute', comment: 'Description',
  isrc: 'WM/ISRC', titlesort: 'WM/TitleSortOrder', artistsort: 'WM/ArtistSortOrder',
  albumsort: 'WM/AlbumSortOrder', albumartistsort: 'WM/AlbumArtistSortOrder',
  musicbrainz_trackid: 'MusicBrainz/Track Id', musicbrainz_albumid: 'MusicBrainz/Album Id',
  musicbrainz_artistid: 'MusicBrainz/Artist Id', musicbrainz_albumartistid: 'MusicBrainz/Album Artist Id',
};
const MAPS = { id3: ID3_MAP, vorbis: VORBIS_MAP, mp4: MP4_MAP, asf: ASF_MAP };

const FORMAT_BY_EXT = {
  '.mp3': 'id3',
  '.flac': 'vorbis', '.ogg': 'vorbis', '.opus': 'vorbis', '.oga': 'vorbis',
  '.m4a': 'mp4', '.mp4': 'mp4', '.m4b': 'mp4',
  '.wma': 'asf',
};

function backendForPath(p) {
  const ext = path.extname(String(p)).toLowerCase();
  return FORMAT_BY_EXT[ext] || null;
}
function noBackendError(p) {
  const ext = path.extname(String(p)).toLowerCase();
  return `mutagen cannot tag ${ext || 'this file'} files`;
}

// ---- key resolution ----
const ALIASES = {
  'album artist': 'albumartist', 'album_artist': 'albumartist', 'band': 'albumartist', 'bandname': 'albumartist',
  'albumartistsort': 'albumartistsort', 'album artistsort': 'albumartistsort',
  'title': 'title', 'song': 'title', 'name': 'title',
  'track': 'tracknumber', 'trackno': 'tracknumber', 'track num': 'tracknumber', 'track number': 'tracknumber', 'tracknumber': 'tracknumber',
  'disc': 'discnumber', 'discno': 'discnumber', 'disc num': 'discnumber', 'disc number': 'discnumber', 'discnumber': 'discnumber',
  'year': 'date', 'genre': 'genre', 'genres': 'genre', 'publisher': 'label', 'label': 'label',
  'copyright': 'copyright', 'composer': 'composer', 'bpm': 'bpm', 'tempo': 'bpm',
  'comment': 'comment', 'description': 'comment', 'isrc': 'isrc',
  'musicbrainz track id': 'musicbrainz_trackid', 'musicbrainz_trackid': 'musicbrainz_trackid', 'mb_track_id': 'musicbrainz_trackid',
  'musicbrainz album id': 'musicbrainz_albumid', 'musicbrainz_albumid': 'musicbrainz_albumid', 'mb_album_id': 'musicbrainz_albumid',
  'musicbrainz artist id': 'musicbrainz_artistid', 'musicbrainz_artistid': 'musicbrainz_artistid', 'mb_artist_id': 'musicbrainz_artistid',
  'musicbrainz album artist id': 'musicbrainz_albumartistid', 'musicbrainz_albumartistid': 'musicbrainz_albumartistid', 'mb_albumartist_id': 'musicbrainz_albumartistid',
  'titlesort': 'titlesort', 'title sort': 'titlesort', 'albumsort': 'albumsort', 'album sort': 'albumsort',
  'artistsort': 'artistsort', 'artist sort': 'artistsort',
};
function resolveKey(typed) {
  if (typed == null) return null;
  let s = String(typed).trim().replace(/^"+|"+$/g, '').toLowerCase().replace(/-/g, '_');
  if (FIELD_BY_KEY[s]) return s;
  if (ALIASES[s]) return ALIASES[s];
  s = s.replace(/[\s_]+/g, ' ').trim();
  return ALIASES[s] || null;
}

// ---- cleaning ----
function cleanValue(v) {
  if (v == null) return null;
  let s = String(v).replace(/^\0+|\0+$/g, '').trim();
  return s.length ? s : null;
}
function cleanList(arr) {
  const out = [];
  for (const v of (arr || [])) { const c = cleanValue(v); if (c != null) out.push(c); }
  return out;
}
function splitList(values) {
  const out = [];
  for (const v of (values || [])) {
    for (const part of String(v).split(/\0|; /)) {
      const t = part.trim();
      if (t) out.push(t);
    }
  }
  return out;
}
function splitNumber(s) {
  const t = String(s == null ? '' : s).trim();
  if (!t) return null;
  const idx = t.indexOf('/');
  const left = (idx >= 0 ? t.slice(0, idx) : t).trim();
  const right = idx >= 0 ? t.slice(idx + 1).trim() : '';
  let num;
  try {
    num = Math.trunc(parseFloat(left));
    if (!Number.isFinite(num)) return null;
  } catch { return null; }
  if (String(left) === '' || Number.isNaN(Number(left)) && Number.isNaN(parseFloat(left))) {
    // parseFloat('abc') -> NaN -> trunc NaN -> check
    if (!Number.isFinite(num)) return null;
  }
  let total = 0;
  if (right !== '') {
    try {
      total = Math.trunc(parseFloat(right));
      if (!Number.isFinite(total)) total = 0;
    } catch { total = 0; }
  }
  return [num, total];
}
function joinNumber(num, total) {
  return total ? `${num}/${total}` : `${num}`;
}
function normaliseValue(v) {
  if (v == null) return null;
  if (Array.isArray(v)) {
    const out = v.map(x => String(x).trim()).filter(s => s.length);
    return out.length ? out : null;
  }
  const s = String(v).trim();
  return s.length ? [s] : null;
}

function validateField(key, values) {
  const spec = FIELD_BY_KEY[key];
  if (!spec) return `unknown field '${key}'`;
  if (spec.kind !== 'int') return null;
  const arr = Array.isArray(values) ? values : (values == null ? [] : [values]);
  for (const v of arr) {
    const s = String(v).trim();
    if (!s) continue;
    if (!/^[+-]?\d+$/.test(s)) return `${spec.label}: '${v}' is not a number`;
  }
  return null;
}

// ---- TagInfo ----
function makeTagInfo(p, backend, values, pictures, lyrics, lyricsSynced, duration, error) {
  return {
    path: String(p), backend: backend || null, values: values || {},
    pictures: pictures || [], lyrics: lyrics || null,
    lyrics_synced: !!lyricsSynced, duration: duration == null ? null : duration,
    error: error || null,
  };
}
function tagText(info, key) {
  const a = (info && info.values && info.values[key]) || [];
  return a.length ? a[0] : '';
}
function tagItems(info, key) { return [...((info && info.values && info.values[key]) || [])]; }
function tagMissing(info) {
  if (!info || !info.backend) return [];
  return [...REQUIRED_KEYS].filter(k => !tagText(info, k).trim());
}
function taggable(info) { return !!(info && info.backend); }
function toPayload(info) {
  if (!info) return null;
  const values = {};
  for (const [k, arr] of Object.entries(info.values || {})) {
    if (Array.isArray(arr) && arr.length) values[k] = [...arr];
  }
  return {
    backend: info.backend, values,
    pictures: (info.pictures || []).map(p => ({ type: p.type, mime: p.mime, label: p.label })),
    lyrics: info.lyrics, lyrics_synced: info.lyrics_synced,
    duration: info.duration, error: info.error,
  };
}
function fromPayload(p, payload) {
  if (!payload) return null;
  const values = {};
  for (const [k, v] of Object.entries(payload.values || {})) {
    const arr = Array.isArray(v) ? v : [v];
    const cleaned = arr.map(x => String(x)).filter(s => s.length);
    if (cleaned.length) values[k] = cleaned;
  }
  let duration = payload.duration;
  if (typeof duration !== 'number') duration = null;
  const pictures = (payload.pictures || []).map(p => ({
    type: p.type, mime: p.mime, label: p.label || pictureTypeLabel(p.type), data: null,
  }));
  return makeTagInfo(p, payload.backend || null, values, pictures, payload.lyrics || null, !!payload.lyrics_synced, duration, payload.error || null);
}

// ---- pictures ----
const PICTURE_LABELS = {
  0: 'Other', 1: "32x32 pixels 'file icon'", 2: 'Other file icon', 3: 'Front cover',
  4: 'Back cover', 5: 'Leaflet page', 6: 'Media', 7: 'Lead artist / lead performer / soloist',
  8: 'Artist / performer', 9: 'Conductor', 10: 'Band / orchestra', 11: 'Composer',
  12: 'Lyricist / text writer', 13: 'Recording location', 14: 'During recording',
  15: 'During performance', 16: 'Movie / screen capture', 17: 'A bright coloured fish',
  18: 'Illustration', 19: 'Band / artist logotype', 20: 'Publisher / studio logotype',
  21: 'Front cover (label defined)',
};
function pictureTypeLabel(n) {
  const i = typeof n === 'number' ? n : parseInt(n, 10);
  if (!Number.isFinite(i)) return 'Unknown';
  return PICTURE_LABELS[i] !== undefined ? PICTURE_LABELS[i] : `Unknown (${i})`;
}

// ASF WM/Picture wire format
function parseAsfPicture(buf) {
  try {
    if (!buf || buf.length < 5) return null;
    const type = buf[0];
    const len = buf.readUInt32LE(1);
    let off = 5;
    const readUtf16Nul = () => {
      const chars = [];
      while (off + 1 < buf.length) {
        const code = buf.readUInt16LE(off);
        off += 2;
        if (code === 0) break;
        chars.push(code);
      }
      return String.fromCharCode(...chars);
    };
    const mime = readUtf16Nul();
    const desc = readUtf16Nul();
    const data = buf.slice(off, off + len);
    if (!data.length) return null;
    return { type, mime: mime || 'image/jpeg', desc, data };
  } catch { return null; }
}
function buildAsfPicture(type, mime, desc, data) {
  const m = Buffer.from((mime || 'image/jpeg') + '\0', 'utf16le');
  const d = Buffer.from((desc || '') + '\0', 'utf16le');
  const head = Buffer.alloc(5);
  head[0] = type & 0xff;
  head.writeUInt32LE(data.length, 1);
  return Buffer.concat([head, m, d, data]);
}

// ---- minimal ID3v2.3/v2.4 frame splicer (MP3 writes) ----
// Rationale: node-id3 0.2.x cannot delete single frames, has no TPE2/disc/
// sort-frame keys, and throws on SYLT — so MP3 writes go through this
// splicer, which rewrites only the frames it owns and preserves every other
// byte of the tag (unknown frames, pictures, foreign COMM/TXXX/UFID…).
const MB_OWNER = 'http://musicbrainz.org';

function syncsafeToInt(buf, off) {
  return ((buf[off] & 0x7f) << 21) | ((buf[off + 1] & 0x7f) << 14) |
    ((buf[off + 2] & 0x7f) << 7) | (buf[off + 3] & 0x7f);
}
function intToSyncsafe(n) {
  const b = Buffer.alloc(4);
  b[0] = (n >> 21) & 0x7f; b[1] = (n >> 14) & 0x7f;
  b[2] = (n >> 7) & 0x7f; b[3] = n & 0x7f;
  return b;
}
function hasId3Magic(buf) {
  return !!(buf && buf.length >= 10 && buf.toString('latin1', 0, 3) === 'ID3');
}
// -> {ver, flags, frames:[{id, data}], audioOffset, full} or null when the
// tag is absent/corrupt/exotic (caller falls back or reports failure).
function parseId3Tag(buf) {
  if (!hasId3Magic(buf)) return null;
  const ver = buf[3];
  if (ver !== 3 && ver !== 4) return null;
  const flags = buf[5];
  if (flags & 0x40) return null; // extended header
  if (flags & 0x80) return null; // unsynchronisation
  if (flags & 0x10) return null; // v2.4 footer
  const tagSize = syncsafeToInt(buf, 6);
  const end = 10 + tagSize;
  if (end > buf.length) return null;
  const frames = [];
  let off = 10;
  while (off + 10 <= end) {
    const id = buf.toString('latin1', off, off + 4);
    if (id === '\0\0\0\0') break; // padding: normal end of frames
    if (!/^[A-Z0-9]{4}$/.test(id)) return null; // garbage mid-tag: refuse
    const size = (ver === 4) ? syncsafeToInt(buf, off + 4) : buf.readUInt32BE(off + 4);
    const ff = buf.readUInt16BE(off + 8);
    if (ver === 3 ? (ff & 0x00c0) : (ff & 0x0004)) return null; // compressed/encrypted
    if (off + 10 + size > end) return null; // corrupt tail: refuse (no data loss)
    frames.push({ id, data: buf.slice(off + 10, off + 10 + size) });
    off += 10 + size;
  }
  return { ver, flags, frames, audioOffset: end, full: buf };
}
function loadId3Frames(filePath) {
  // Slice-based: only the tag bytes (KBs) are ever read, never the audio.
  // Returns {ver, flags, frames, audioOffset} or null (no tag / exotic).
  const fd = fs.openSync(String(filePath), 'r');
  try {
    const head = Buffer.alloc(10);
    if (fs.readSync(fd, head, 0, 10, 0) < 10) return null;
    if (head.toString('latin1', 0, 3) !== 'ID3') return null;
    const ver = head[3];
    if (ver !== 3 && ver !== 4) return null;
    const size = syncsafeToInt(head, 6);
    if (size < 0 || size > 64 * 1024 * 1024) return null; // absurd: exotic
    const buf = Buffer.alloc(10 + size);
    head.copy(buf, 0);
    let got = 10;
    while (got < buf.length) {
      const r = fs.readSync(fd, buf, got, buf.length - got, got);
      if (r <= 0) break;
      got += r;
    }
    if (got < buf.length) return null; // truncated
    return parseId3Tag(buf);
  } finally { fs.closeSync(fd); }
}
function storeId3Frames(filePath, tag) {
  // Streams the audio straight from disk to a temp file: memory stays flat
  // no matter how large the audio is. Atomic publish via rename.
  const parts = [];
  for (const f of tag.frames) {
    const h = Buffer.alloc(10);
    h.write(f.id, 0, 4, 'latin1');
    if (tag.ver === 4) intToSyncsafe(f.data.length).copy(h, 4);
    else h.writeUInt32BE(f.data.length, 4);
    h.writeUInt16BE(0, 8);
    parts.push(h, f.data);
  }
  const bodyLen = parts.reduce((n, b) => n + b.length, 0);
  const head = Buffer.alloc(10);
  head.write('ID3', 0, 3, 'latin1');
  head[3] = tag.ver; head[4] = 0; head[5] = tag.flags;
  intToSyncsafe(bodyLen).copy(head, 6);
  const st = fs.statSync(String(filePath));
  const tmp = String(filePath) + '.albuman-id3tmp';
  const out = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(out, head);
    for (const p of parts) fs.writeSync(out, p);
    const src = fs.openSync(String(filePath), 'r');
    try {
      const chunk = Buffer.alloc(1 << 20);
      let pos = tag.audioOffset || 0;
      for (;;) {
        const r = fs.readSync(src, chunk, 0, chunk.length, pos);
        if (r <= 0) break;
        fs.writeSync(out, chunk, 0, r);
        pos += r;
      }
    } finally { fs.closeSync(src); }
  } catch (e) {
    try { fs.closeSync(out); } catch {}
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
  fs.closeSync(out);
  try { fs.chmodSync(tmp, st.mode & 0o7777); } catch {}
  fs.renameSync(tmp, String(filePath));
  return true;
}
function encByteFor(ver) { return ver === 4 ? 3 : 1; }
function encBytes(str, enc) {
  if (enc === 3) return Buffer.from(str, 'utf8');
  if (enc === 0) return Buffer.from(str, 'latin1');
  if (enc === 2) { const b = Buffer.from(str, 'utf16le'); b.swap16(); return b; }
  return Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(str, 'utf16le')]);
}
function encTerm(enc) { return (enc === 1 || enc === 2) ? Buffer.from([0, 0]) : Buffer.from([0]); }
function splitTerm(data, off, enc) {
  if (enc === 1 || enc === 2) {
    for (let i = off; i + 1 <= data.length; i += 2) {
      if (data[i] === 0 && data[i + 1] === 0) return [i, i + 2];
    }
    return [data.length, data.length];
  }
  const i = data.indexOf(0, off);
  return i < 0 ? [data.length, data.length] : [i, i + 1];
}
function decodeId3Str(bytes, enc) {
  if (!bytes || !bytes.length) return '';
  if (enc === 1) {
    if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) return bytes.slice(2).toString('utf16le');
    if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) {
      const b = Buffer.from(bytes.slice(2)); b.swap16(); return b.toString('utf16le');
    }
    return bytes.toString('utf16le');
  }
  if (enc === 2) { const b = Buffer.from(bytes); b.swap16(); return b.toString('utf16le'); }
  if (enc === 3) return bytes.toString('utf8');
  return bytes.toString('latin1');
}
function textFrameData(str, ver) {
  const enc = encByteFor(ver);
  return Buffer.concat([Buffer.from([enc]), encBytes(str, enc)]);
}
function txxxFrameData(desc, value, ver) {
  const enc = encByteFor(ver);
  return Buffer.concat([Buffer.from([enc]), encBytes(desc, enc), encTerm(enc), encBytes(value, enc)]);
}
function commFrameData(lang, desc, text, ver) {
  const enc = encByteFor(ver);
  return Buffer.concat([Buffer.from([enc]), Buffer.from((lang || 'eng').slice(0, 3).padEnd(3, ' '), 'ascii'),
    encBytes(desc || '', enc), encTerm(enc), encBytes(text, enc)]);
}
function ufidFrameData(owner, identifier) {
  return Buffer.concat([Buffer.from(owner || '', 'latin1'), Buffer.from([0]), Buffer.from(identifier)]);
}
function apicFrameData(mime, type, desc, img, ver) {
  const enc = encByteFor(ver);
  return Buffer.concat([Buffer.from([enc]), Buffer.from(mime || '', 'latin1'), Buffer.from([0]),
    Buffer.from([type & 0xff]), encBytes(desc || '', enc), encTerm(enc), Buffer.from(img)]);
}
function syltFrameData(lang, pairs, ver) {
  // SYLT entry layout is text (terminated) THEN the 4-byte BE timestamp.
  const enc = encByteFor(ver);
  const parts = [Buffer.from([enc]), Buffer.from((lang || 'eng').slice(0, 3).padEnd(3, ' '), 'ascii'),
    Buffer.from([2, 1]), encBytes('', enc), encTerm(enc)];
  for (const [text, ms] of (pairs || [])) {
    const t = Buffer.alloc(4);
    t.writeUInt32BE(Math.max(0, Math.round(ms)) >>> 0);
    parts.push(encBytes(text, enc), encTerm(enc), t);
  }
  return Buffer.concat(parts);
}
function asciiBytes(str) {
  return Buffer.from(String(str).replace(/[^\x00-\x7F]/g, '?'), 'ascii');
}
function parseTxxxDesc(data) {
  if (!data || !data.length) return null;
  const enc = data[0];
  const [e] = splitTerm(data, 1, enc);
  return decodeId3Str(data.slice(1, e), enc);
}
function parseCommSlot(data) {
  // -> {lang, desc} or null
  if (!data || data.length < 4) return null;
  const enc = data[0];
  const [e] = splitTerm(data, 4, enc);
  return { lang: data.toString('ascii', 1, 4), desc: decodeId3Str(data.slice(4, e), enc).trim() };
}
function parseUfidOwner(data) {
  if (!data || !data.length) return null;
  const i = data.indexOf(0);
  if (i < 0) return '';
  return data.slice(0, i).toString('latin1');
}
function parseSyltSlot(data) {
  // SYLT = enc(1) lang(3) format(1) type(1) desc(term) entries…; USLT shares
  // the lang+desc layout with COMM, SYLT has two extra bytes first.
  if (!data || data.length < 6) return null;
  const enc = data[0];
  const [e] = splitTerm(data, 6, enc);
  return { lang: data.toString('ascii', 1, 4), desc: decodeId3Str(data.slice(6, e), enc).trim() };
}
function parseApic(data) {
  // -> {mime, type, descStart, imgStart} or null
  if (!data || data.length < 4) return null;
  const enc = data[0];
  const z = data.indexOf(0, 1);
  if (z < 0 || z + 2 >= data.length) return null;
  const [e, n] = splitTerm(data, z + 2, enc);
  if (n > data.length) return null;
  return { mime: data.slice(1, z).toString('latin1'), type: data[z + 1], descStart: z + 2, imgStart: n };
}
// Canonical key -> ID3 frame id (date depends on tag version).
function id3FrameFor(key, ver) {
  const m = {
    title: 'TIT2', artist: 'TPE1', album: 'TALB', albumartist: 'TPE2',
    tracknumber: 'TRCK', discnumber: 'TPOS', date: ver === 4 ? 'TDRC' : 'TYER',
    genre: 'TCON', label: 'TPUB', copyright: 'TCOP', composer: 'TCOM', bpm: 'TBPM',
    isrc: 'TSRC', titlesort: 'TSOT', artistsort: 'TSOP', albumsort: 'TSOA',
    albumartistsort: 'TSO2',
  };
  return m[key] || null;
}
const ID3_MB_TXXX = {
  musicbrainz_albumid: 'MusicBrainz Album Id',
  musicbrainz_artistid: 'MusicBrainz Artist Id',
  musicbrainz_albumartistid: 'MusicBrainz Album Artist Id',
};
// ---- embedded lyrics helpers ----
const LRC_STAMP_RE = /\[(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?\]/g;
function parseLrcTimes(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const stamps = [...line.matchAll(LRC_STAMP_RE)];
    if (!stamps.length) continue;
    const body = line.replace(LRC_STAMP_RE, '').trim();
    if (!body) continue;
    for (const m of stamps) {
      const min = parseInt(m[1], 10), sec = parseInt(m[2], 10);
      const frac = (m[3] || '').padEnd(3, '0');
      out.push([body, min * 60000 + sec * 1000 + parseInt(frac, 10)]);
    }
  }
  return out;
}
function lrcFromTimes(pairs) {
  return (pairs || []).map(([text, ms]) => {
    const mm = String(Math.floor(ms / 60000)).padStart(2, '0');
    const ss = String(Math.floor((ms % 60000) / 1000)).padStart(2, '0');
    const cc = String(Math.floor((ms % 1000) / 10)).padStart(2, '0');
    return `[${mm}:${ss}.${cc}]${text}`;
  }).join('\n');
}
function hasTimestamp(text) {
  return /\[(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?\]/.test(String(text || ''));
}

// ---- read ----
async function readInfo(filePath) {
  const backend = backendForPath(filePath);
  if (!backend) return makeTagInfo(filePath, null, {}, [], null, false, null, noBackendError(filePath));
  let md;
  try {
    md = await mm.parseFile(String(filePath), { duration: true });
  } catch (e) {
    log('Albuman.Tags', 'warn', `read failed for ${filePath}: ${e.message}`);
    return makeTagInfo(filePath, null, {}, [], null, false, null, `cannot open ${path.extname(String(filePath)).toLowerCase() || 'this file'} file as audio: ${e.message}`);
  }
  let duration = null;
  try {
    const s = md.format && md.format.duration;
    if (typeof s === 'number' && Number.isFinite(s)) duration = Math.round(s);
  } catch {}
  const c = (md.common) || {};
  const first = (v) => {
    if (v == null) return [];
    const arr = Array.isArray(v) ? v : [v];
    return cleanList(arr.map(x => (x && typeof x === 'object' && 'text' in x) ? x.text : x));
  };
  const values = {};
  const put = (key, arr) => {
    let v = arr || [];
    if (key === 'genre') v = splitList(v);
    v = cleanList(v);
    if (v.length) values[key] = v;
  };
  try {
    put('title', first(c.title));
    put('artist', first(c.artist || (c.artists && c.artists[0])));
    put('album', first(c.album));
    put('albumartist', first(c.albumartist));
    if (c.track && typeof c.track === 'object') {
      const no = c.track.no, of = c.track.of;
      put('tracknumber', (no != null) ? [of ? `${no}/${of}` : `${no}`] : []);
    } else put('tracknumber', first(c.track));
    if (c.disk && typeof c.disk === 'object') {
      const no = c.disk.no, of = c.disk.of;
      put('discnumber', (no != null) ? [of ? `${no}/${of}` : `${no}`] : []);
    } else put('discnumber', first(c.disk));
    put('date', first(c.date || c.year));
    put('genre', first(c.genre));
    put('label', first(c.label || c.publisher));
    put('copyright', first(c.copyright));
    put('composer', first(c.composer));
    put('bpm', first(c.bpm));
    put('comment', first(c.comment));
    put('isrc', first(c.isrc));
    put('artistsort', first(c.artistsort));
    put('albumsort', first(c.albumsort));
    put('albumartistsort', first(c.albumartistsort));
    put('titlesort', first(c.titlesort));
    const mb = c.musicbrainz_trackid || c.musicbrainz_recordingid;
    put('musicbrainz_trackid', first(mb));
    put('musicbrainz_albumid', first(c.musicbrainz_albumid));
    put('musicbrainz_artistid', first(c.musicbrainz_artistid));
    put('musicbrainz_albumartistid', first(c.musicbrainz_albumartistid));
  } catch (e) { log('Albuman.Tags', 'warn', `value read failed for ${filePath}: ${e.message}`); }
  let pictures = [];
  try {
    for (const p of (c.picture || [])) {
      pictures.push({
        type: (typeof p.type === 'number') ? p.type : 3,
        label: pictureTypeLabel(typeof p.type === 'number' ? p.type : 3),
        mime: p.format || 'image/jpeg',
        data: p.data ? Buffer.from(p.data) : null,
      });
    }
  } catch {}
  let lyrics = null, lyricsSynced = false;
  try {
    const raw = c.lyrics;
    if (Array.isArray(raw) && raw.length) {
      const texts = raw.map(x => (typeof x === 'string') ? x : (x && x.text) || '').filter(s => s && s.trim());
      if (texts.length) { lyrics = texts.join('\n'); lyricsSynced = hasTimestamp(lyrics); }
    } else if (typeof raw === 'string' && raw.trim()) {
      lyrics = raw; lyricsSynced = hasTimestamp(raw);
    }
  } catch {}
  return makeTagInfo(filePath, backend, values, pictures, lyrics, lyricsSynced, duration, null);
}

// ---- write ----
function haveFfmpeg() {
  const r = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8', timeout: 5000 });
  return !r.error && r.status === 0;
}

// ffmpeg generic metadata key per canonical key (best-effort; ffmpeg translates to native frames)
const FFMPEG_KEY = {
  title: 'title', artist: 'artist', album: 'album', albumartist: 'album_artist',
  tracknumber: 'track', discnumber: 'disc', date: 'date', genre: 'genre',
  label: 'publisher', copyright: 'copyright', composer: 'composer', bpm: 'TBPM',
  comment: 'comment', isrc: 'ISRC', titlesort: 'titlesort', artistsort: 'artistsort',
  albumsort: 'albumsort', albumartistsort: 'albumartistsort',
  musicbrainz_trackid: 'MUSICBRAINZ_TRACKID', musicbrainz_albumid: 'MUSICBRAINZ_ALBUMID',
  musicbrainz_artistid: 'MUSICBRAINZ_ARTISTID', musicbrainz_albumartistid: 'MUSICBRAINZ_ALBUMARTISTID',
};

async function writeTags(filePath, changes) {
  const backend = backendForPath(filePath);
  if (!backend) return false;
  const map = MAPS[backend];
  const kept = {};
  const dropped = [];
  for (const [k, v] of Object.entries(changes || {})) {
    if (!map[k]) { dropped.push(k); continue; }
    if (k === 'bpm') {
      const err = validateField(k, v == null ? [] : (Array.isArray(v) ? v : [v]));
      if (err) { log('Albuman.Tags', 'warn', `write ${filePath}: dropping bad bpm`); continue; }
      const norm = normaliseValue(v);
      if (!norm) { kept[k] = null; continue; }
      const n = Math.round(parseFloat(norm[0]));
      if (!Number.isFinite(n)) { log('Albuman.Tags', 'warn', `write ${filePath}: bad bpm value`); continue; }
      kept[k] = [String(n)];
      continue;
    }
    const norm = normaliseValue(v);
    kept[k] = norm; // null = delete
  }
  if (dropped.length) log('Albuman.Tags', 'info', `write ${filePath}: unsupported keys dropped: ${dropped.join(',')}`);
  if (Object.keys(kept).length === 0) return false;

  if (backend === 'id3') {
    // Primary: frame splicer (exact, preserves foreign frames). Fallback:
    // raw-object edit for exotic tags the splicer refuses.
    try {
      if (id3WriteTagsSplice(filePath, kept)) return true;
    } catch (e) { log('Albuman.Tags', 'warn', `id3 splice failed ${filePath}: ${e.message}`); }
    try {
      if (hasId3Magic(peekHead(filePath))) return id3WriteTagsFallback(filePath, kept);
    } catch (e) { log('Albuman.Tags', 'warn', `id3 fallback failed ${filePath}: ${e.message}`); }
    return false;
  }
  // Non-MP3: ffmpeg stream-copy rewrite. Preserve all existing metadata
  // (-map_metadata 0) and apply only the requested overrides, so non-canonical
  // fields (REPLAYGAIN_*, custom comments, embedded lyrics, foreign atoms)
  // survive. ffmpeg has no per-key delete, so a null value is written as an
  // empty value rather than removed.
  if (!haveFfmpeg()) { log('Albuman.Tags', 'warn', `no ffmpeg to write ${filePath}`); return false; }
  const args = ['-v', 'error', '-nostdin', '-y', '-i', String(filePath),
    '-map', '0', '-c', 'copy', '-map_metadata', '0'];
  for (const [k, v] of Object.entries(kept)) {
    const fkey = FFMPEG_KEY[k] || k;
    if (v == null) {
      args.push('-metadata', `${fkey}=`);
      continue;
    }
    const arr = Array.isArray(v) ? v : [v];
    if (FIELD_BY_KEY[k] && FIELD_BY_KEY[k].kind === 'list') {
      for (const val of arr) args.push('-metadata', `${fkey}=${val}`);
    } else if (NUMBERED_KEYS.has(k)) {
      args.push('-metadata', `${fkey}=${arr[0]}`);
    } else {
      args.push('-metadata', `${fkey}=${arr[0]}`);
    }
  }
  const tmp = String(filePath) + '.albuman-tagtmp' + path.extname(String(filePath));
  args.push(tmp);
  const r = spawnSync('ffmpeg', args, { encoding: 'utf8', timeout: 120000 });
  if (r.error || r.status !== 0) {
    try { fs.unlinkSync(tmp); } catch {}
    log('Albuman.Tags', 'warn', `ffmpeg write failed ${filePath}: ${(r.stderr || r.error || '').toString().slice(0, 300)}`);
    return false;
  }
  try {
    const st = fs.statSync(String(filePath));
    fs.chmodSync(tmp, st.mode & 0o7777);
  } catch {}
  try { fs.renameSync(tmp, String(filePath)); } catch { try { fs.unlinkSync(tmp); } catch {} return false; }
  return true;
}

function peekHead(filePath) {
  const fd = fs.openSync(String(filePath), 'r');
  try {
    const b = Buffer.alloc(10);
    fs.readSync(fd, b, 0, 10, 0);
    return b;
  } finally { fs.closeSync(fd); }
}
// kept: canonical key -> string array or null (= delete). Returns true when
// the file was rewritten.
function id3WriteTagsSplice(filePath, kept) {
  let tag = loadId3Frames(filePath);
  if (!tag) {
    if (hasId3Magic(peekHead(filePath))) return false; // exotic/corrupt: fallback
    try { fs.statSync(String(filePath)); } catch { return false; }
    tag = { ver: 3, flags: 0, frames: [], audioOffset: 0 };
  }
  const ver = tag.ver;
  let frames = [...tag.frames];
  const dropId = (id) => { frames = frames.filter(f => f.id !== id); };
  for (const [key, values] of Object.entries(kept)) {
    if (key === 'comment') {
      // keep foreign-language COMM frames (non-empty description); ours is desc="".
      let lang = 'eng';
      const rest = [];
      for (const f of frames) {
        if (f.id !== 'COMM') { rest.push(f); continue; }
        const c = parseCommSlot(f.data);
        if (c && c.desc) rest.push(f);
      }
      const firstEmpty = frames.map(f => f.id === 'COMM' ? parseCommSlot(f.data) : null)
        .find(c => c && !c.desc);
      if (firstEmpty) lang = firstEmpty.lang || lang;
      frames = rest;
      if (values) frames.push({ id: 'COMM', data: commFrameData(lang, '', values.join('\n'), ver) });
      continue;
    }
    if (key === 'genre') {
      dropId('TCON');
      if (values) frames.push({ id: 'TCON', data: textFrameData(values.join(LIST_SEP), ver) });
      continue;
    }
    if (ID3_MB_TXXX[key]) {
      const desc = ID3_MB_TXXX[key];
      frames = frames.filter(f => !(f.id === 'TXXX' && parseTxxxDesc(f.data) === desc));
      if (values) for (const v of values) frames.push({ id: 'TXXX', data: txxxFrameData(desc, v, ver) });
      continue;
    }
    if (key === 'musicbrainz_trackid') {
      frames = frames.filter(f => !(f.id === 'UFID' && parseUfidOwner(f.data) === MB_OWNER));
      if (values) frames.push({ id: 'UFID', data: ufidFrameData(MB_OWNER, asciiBytes(values[0])) });
      continue;
    }
    if (key === 'date') {
      dropId('TYER'); dropId('TDRC');
      if (values) frames.push({ id: ver === 4 ? 'TDRC' : 'TYER', data: textFrameData(values[0], ver) });
      continue;
    }
    const fid = id3FrameFor(key, ver);
    if (!fid) continue;
    dropId(fid);
    if (values) frames.push({ id: fid, data: textFrameData(values[0], ver) });
  }
  tag.frames = frames;
  return storeId3Frames(filePath, tag);
}
// Best-effort fallback for tags the splicer refuses (extended header,
// unsynchronisation, compression, v2.2…): raw-object edit through node-id3.
function id3WriteTagsFallback(filePath, kept) {
  const NodeID3 = require('node-id3');
  const cur = NodeID3.read(String(filePath)) || {};
  const raw = { ...(cur.raw || {}) };
  const setRawText = (fid, value) => {
    if (value == null) delete raw[fid];
    else raw[fid] = value;
  };
  // v3 key names (node-id3 update/write only understand these)
  const map = {
    title: 'TIT2', artist: 'TPE1', album: 'TALB', albumartist: 'TPE2',
    tracknumber: 'TRCK', discnumber: 'TPOS', date: 'TYER', genre: 'TCON',
    label: 'TPUB', copyright: 'TCOP', composer: 'TCOM', bpm: 'TBPM',
    isrc: 'TSRC', titlesort: 'TSOT', artistsort: 'TSOP', albumsort: 'TSOA',
    albumartistsort: 'TSO2',
  };
  for (const [key, values] of Object.entries(kept)) {
    if (key === 'comment') {
      if (values == null) delete raw.COMM;
      else {
        const lang = (raw.COMM && raw.COMM.language) || 'eng';
        raw.COMM = { language: lang, shortText: '', text: values.join('\n') };
      }
      continue;
    }
    if (key === 'genre') { setRawText('TCON', values ? values.join(LIST_SEP) : null); continue; }
    if (ID3_MB_TXXX[key]) {
      const desc = ID3_MB_TXXX[key];
      const arr = Array.isArray(raw.TXXX) ? raw.TXXX.filter(u => (u && u.description) !== desc) : [];
      if (values) for (const v of values) arr.push({ description: desc, value: v });
      if (arr.length) raw.TXXX = arr; else delete raw.TXXX;
      continue;
    }
    if (key === 'musicbrainz_trackid') {
      if (values) raw.uniqueFileIdentifier = { owner: MB_OWNER, identifier: asciiBytes(values[0]) };
      continue;
    }
    const fid = map[key];
    if (!fid) continue;
    if (key === 'date') { delete raw.TYER; delete raw.TDRC; }
    setRawText(fid, values ? values[0] : null);
  }
  const ok = NodeID3.write(raw, String(filePath));
  return ok === true;
}


async function writeLyrics(filePath, text, synced = null) {
  const backend = backendForPath(filePath);
  if (!backend) return [false, `${backend} does not support embedded lyrics`];
  const body = String(text == null ? '' : text);
  const trimmed = body.trim();
  const wantSynced = (synced == null) ? hasTimestamp(body) : !!synced;
  if (backend === 'id3') {
    // Splicer: replace the desc="" USLT/SYLT slots, keep foreign ones.
    // Never creates a tag container.
    try {
      const tag = loadId3Frames(filePath);
      if (!tag) return [false, 'no tags to write'];
      let frames = [];
      let usltLang = 'eng', syltLang = 'eng';
      for (const f of tag.frames) {
        if (f.id === 'USLT') {
          const c = parseCommSlot(f.data); // USLT shares the lang+desc layout
          if (c && c.desc) { frames.push(f); continue; }
          if (c) usltLang = c.lang || usltLang;
          continue;
        }
        if (f.id === 'SYLT') {
          const c = parseSyltSlot(f.data);
          if (c && c.desc) { frames.push(f); continue; }
          if (c) syltLang = c.lang || syltLang;
          continue;
        }
        frames.push(f);
      }
      if (trimmed) {
        frames.push({ id: 'USLT', data: commFrameData(usltLang, '', trimmed, tag.ver) });
        if (wantSynced) {
          const pairs = parseLrcTimes(trimmed);
          if (pairs.length) frames.push({ id: 'SYLT', data: syltFrameData(syltLang, pairs, tag.ver) });
        }
      }
      tag.frames = frames;
      storeId3Frames(filePath, tag);
      return [true, 'ok'];
    } catch (e) {
      // Fallback: USLT-only through node-id3 (its SYLT builder throws).
      try {
        const NodeID3 = require('node-id3');
        const cur = NodeID3.read(String(filePath)) || {};
        const raw = { ...(cur.raw || {}) };
        delete raw.SYLT;
        if (!trimmed) delete raw.USLT;
        else {
          const lang = (raw.USLT && raw.USLT.language) || 'eng';
          raw.USLT = { language: lang, shortText: '', text: trimmed };
        }
        const ok = NodeID3.write(raw, String(filePath));
        return ok === true ? [true, 'ok'] : [false, String(ok && ok.message ? ok.message : 'write failed')];
      } catch (e2) { return [false, String(e2.message || e.message)]; }
    }
  }
  // Other formats: store as generic lyric tag via ffmpeg rewrite
  if (!trimmed) {
    const cur = await readInfo(filePath);
    if (!cur.backend) return [false, 'no tags to write'];
    return writeTags(filePath, {}) ? [true, 'ok'] : [false, 'no tags to write'];
  }
  if (!haveFfmpeg()) return [false, 'ffmpeg required for embedded lyrics'];
  const key = backend === 'vorbis' ? 'LYRICS' : (backend === 'mp4' ? 'lyrics' : 'WM/Lyrics');
  const tmp = String(filePath) + '.albuman-lyrtmp' + path.extname(String(filePath));
  const r = spawnSync('ffmpeg', ['-v', 'error', '-nostdin', '-y', '-i', String(filePath),
    '-map', '0', '-c', 'copy', '-map_metadata', '0', '-metadata', `${key}=${trimmed}`, tmp],
    { encoding: 'utf8', timeout: 120000 });
  if (r.error || r.status !== 0) { try { fs.unlinkSync(tmp); } catch {} return [false, 'write failed']; }
  try { fs.renameSync(tmp, String(filePath)); return [true, 'ok']; }
  catch (e) { try { fs.unlinkSync(tmp); } catch {} return [false, String(e.message)]; }
}

async function setPictureType(filePath, picType, index = 0) {
  const backend = backendForPath(filePath);
  if (!backend) return [false, noBackendError(filePath)];
  if (backend === 'mp4') return [false, 'MP4 cover art has no picture type'];
  // MP3: flip the APIC type byte in place — no frame is added or removed.
  if (backend === 'id3') {
    try {
      const tag = loadId3Frames(filePath);
      if (!tag) return [false, 'no tags to read'];
      const apics = tag.frames.filter(f => f.id === 'APIC');
      if (!apics.length) return [false, 'no embedded artwork'];
      if (index < 0 || index >= apics.length) return [false, `only ${apics.length} embedded image(s)`];
      const target = apics[index];
      const parsed = parseApic(target.data);
      if (!parsed) return [false, 'unreadable embedded artwork'];
      const z = target.data.indexOf(0, 1);
      const next = Buffer.from(target.data);
      next[z + 1] = picType & 0xff;
      target.data = next;
      storeId3Frames(filePath, tag);
      return [true, 'ok'];
    } catch (e) { return [false, String(e.message)]; }
  }
  // Other taggable backends have no per-picture type under our control here.
  try {
    const NodeID3 = require('node-id3');
    const tags = NodeID3.read(String(filePath));
    if (!tags) return [false, 'no tags to read'];
    const imgs = tags.image;
    const arr = !imgs ? [] : (Array.isArray(imgs) ? imgs : [imgs]);
    if (!arr.length) return [false, 'no embedded artwork'];
    if (index < 0 || index >= arr.length) return [false, `only ${arr.length} embedded image(s)`];
    return [false, `${backend} picture types are not editable`];
  } catch (e) { return [false, String(e.message)]; }
}

// ---- diff / paste / backups ----
function renderSide(infoOrMap, key) {
  const spec = FIELD_BY_KEY[key];
  let arr;
  if (infoOrMap && infoOrMap.values) arr = infoOrMap.values[key] || [];
  else if (infoOrMap && typeof infoOrMap === 'object') {
    const v = infoOrMap[key];
    arr = v == null ? [] : (Array.isArray(v) ? v : [v]);
    arr = cleanList(arr.map(String));
  } else arr = [];
  if (spec && spec.kind === 'list') {
    const norm = normaliseValue(arr);
    return norm ? norm.join(', ') : '';
  }
  return arr.length ? arr[0] : '';
}
function planChanges(targets, changes) {
  // targets: array of [trackLike, infoOrMap]; trackLike = {path,title,filename} or path string
  const out = [];
  for (const [target, info] of (targets || [])) {
    const p = typeof target === 'string' ? target : (target.path || target.filename || '');
    const label = typeof target === 'string' ? path.basename(p)
      : (target.title || path.basename(String(p)));
    for (const [key, newVal] of Object.entries(changes || {})) {
      const norm = normaliseValue(newVal);
      const spec = FIELD_BY_KEY[key];
      let renderedNew;
      if (!norm) renderedNew = '';
      else renderedNew = (spec && spec.kind === 'list') ? norm.join(', ') : norm[0];
      const old = renderSide(info, key);
      if (old !== renderedNew) out.push({ path: String(p), label, key, old, new: renderedNew });
    }
  }
  return out;
}
function formatDiff(changes, limit = 40) {
  if (!changes || !changes.length) return 'No differences.';
  const groups = new Map();
  for (const c of changes) {
    if (!groups.has(c.key)) groups.set(c.key, []);
    groups.get(c.key).push(c);
  }
  const lines = [];
  for (const [key, rows] of groups) {
    const label = (FIELD_BY_KEY[key] && FIELD_BY_KEY[key].label) || key;
    lines.push(`${label} (${rows.length} track${rows.length === 1 ? '' : 's'})`);
    for (const r of rows.slice(0, 3)) {
      const o = r.old ? r.old : '(empty)';
      const n = r.new ? r.new : '(removed)';
      lines.push(`    ${r.label}: ${o}  ->  ${n}`);
    }
    if (rows.length > 3) lines.push(`    ... and ${rows.length - 3} more`);
  }
  if (changes.length > limit) lines.push('', `(${changes.length} field changes in total)`);
  return lines.join('\n');
}
function parsePasteBlock(text) {
  const changes = {};
  const errors = [];
  const lines = String(text || '').split('\n');
  lines.forEach((raw, idx) => {
    const n = idx + 1;
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) return;
    let sep = line.indexOf('=');
    if (sep < 0) sep = line.indexOf(':');
    if (sep < 0) { errors.push(`line ${n}: expected 'field = value'`); return; }
    const name = line.slice(0, sep).trim();
    const value = line.slice(sep + 1).trim();
    const key = resolveKey(name);
    if (!key) { errors.push(`line ${n}: unknown field '${name}'`); return; }
    if (value === '-' || value === '(remove)') { changes[key] = null; return; }
    const spec = FIELD_BY_KEY[key];
    if (spec && spec.kind === 'list') {
      changes[key] = value.split(/[;,]/).map(s => s.trim()).filter(s => s.length);
    } else changes[key] = value;
  });
  return { changes, errors };
}

function backupDir() { return path.join(appdataBase(), 'backups'); }
function sessionName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
function backupFiles(paths, libraryRoot) {
  const files = (paths || []).filter(p => { try { return fs.statSync(String(p)).isFile(); } catch { return false; } });
  if (!files.length) return null;
  const dir = backupDir();
  let name = sessionName();
  let session = path.join(dir, name);
  let n = 2;
  while (fs.existsSync(session)) { session = path.join(dir, `${name}-${n++}`); }
  const manifest = {};
  let copied = 0;
  for (const p of files) {
    let rel;
    try {
      rel = path.relative(String(libraryRoot || ''), String(p));
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) rel = path.basename(String(p));
    } catch { rel = path.basename(String(p)); }
    const dest = path.join(session, rel);
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(String(p), dest);
      manifest[rel] = path.resolve(String(p));
      copied++;
    } catch (e) { log('Albuman.Tags', 'warn', `backup copy failed ${p}: ${e.message}`); }
  }
  if (!copied) return null;
  try { fs.writeFileSync(path.join(session, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8'); } catch {}
  pruneBackups(5);
  return session;
}
function readManifest(session) {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(String(session), 'manifest.json'), 'utf8'));
    return (d && typeof d === 'object') ? d : {};
  } catch { return {}; }
}
function sessionFileCount(session) {
  let count = 0;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === 'manifest.json') continue;
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else if (e.isFile()) count++;
    }
  };
  try { walk(String(session)); } catch {}
  return count;
}
function backupSessions() {
  try {
    const dir = backupDir();
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter(n => {
      try { return fs.statSync(path.join(dir, n)).isDirectory(); } catch { return false; }
    }).sort().reverse();
  } catch { return []; }
}
function latestBackup() {
  const s = backupSessions();
  return s.length ? path.join(backupDir(), s[0]) : null;
}
function findBackedUp(source, root, session) {
  let rel;
  try {
    rel = path.relative(String(root || ''), String(source));
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) rel = path.basename(String(source));
  } catch { rel = path.basename(String(source)); }
  const direct = path.join(String(session), rel);
  try { if (fs.statSync(direct).isFile()) return direct; } catch {}
  const base = path.basename(String(source));
  const hits = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else if (e.isFile() && e.name === base) hits.push(f);
    }
  };
  try { walk(String(session)); } catch {}
  hits.sort();
  return hits.length ? hits[0] : null;
}
function resolveSession(session) {
  // backupSessions() lists bare directory names; callers may pass either a
  // bare name or a full path (latestBackup()). Accept both.
  if (!session) return latestBackup();
  const s = String(session);
  if (path.isAbsolute(s)) return s;
  return path.join(backupDir(), s);
}
function restoreFiles(paths, root, session = null) {
  const sess = resolveSession(session);
  if (!sess) return [0, ['no backups found']];
  let restored = 0;
  const errors = [];
  for (const p of (paths || [])) {
    const src = findBackedUp(p, root, sess);
    if (!src) { errors.push(`no backup of ${path.basename(String(p))}`); continue; }
    try { fs.copyFileSync(src, String(p)); restored++; }
    catch (e) { errors.push(`${path.basename(String(p))}: ${e.message}`); }
  }
  return [restored, errors];
}
function pruneBackups(keep = 5) {
  try {
    const dir = backupDir();
    const sessions = backupSessions(); // newest first
    for (const s of sessions.slice(keep)) {
      fs.rmSync(path.join(dir, s), { recursive: true, force: true });
    }
  } catch {}
}
// sha1 of a file, for backup-vs-current comparison in the browser
function fileSha1(p) {
  try { return crypto.createHash('sha1').update(fs.readFileSync(String(p))).digest('hex'); }
  catch { return null; }
}
// Backup browser (C03): every session with its per-file old→new detail.
// status per file: 'missing' (original gone), 'differs', 'identical'.
function backupBrowse() {
  const dir = backupDir();
  const sessions = backupSessions().map((name) => {
    const sessionPath = path.join(dir, name);
    const manifest = readManifest(sessionPath);
    const files = [];
    for (const [rel, orig] of Object.entries(manifest)) {
      const backupCopy = path.join(sessionPath, rel);
      const st = (() => { try { return fs.statSync(String(orig)); } catch { return null; } })();
      const bkp = (() => { try { return fs.statSync(backupCopy); } catch { return null; } })();
      let status;
      if (!st || !st.isFile()) status = 'missing';
      else if (!bkp || st.size !== bkp.size || fileSha1(orig) !== fileSha1(backupCopy)) status = 'differs';
      else status = 'identical';
      files.push({
        rel, original: String(orig),
        status,
        current_size: st ? st.size : null,
        backup_size: bkp ? bkp.size : null,
        backup_mtime: bkp ? bkp.mtimeMs : null,
      });
    }
    files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
    return { name, ts: `${name.slice(0, 4)}-${name.slice(4, 6)}-${name.slice(6, 8)} ${name.slice(9, 11)}:${name.slice(11, 13)}:${name.slice(13, 15)}`, files, counts: {
      missing: files.filter(f => f.status === 'missing').length,
      differs: files.filter(f => f.status === 'differs').length,
      identical: files.filter(f => f.status === 'identical').length,
    } };
  });
  return { dir, sessions };
}
function completeness(tracks) {
  const per = {};
  for (const k of REQUIRED_KEYS) per[k] = 0;
  let untaggable = 0;
  const missingTracks = [];
  for (const t of (tracks || [])) {
    const info = t.tags;
    if (!info || !info.backend) { untaggable++; continue; }
    let miss = false;
    for (const k of REQUIRED_KEYS) {
      if (tagText(info, k).trim()) per[k]++;
      else miss = true;
    }
    if (miss) missingTracks.push(t.path);
  }
  return { total: (tracks || []).length, untaggable, per_field: per, missing_tracks: missingTracks };
}

module.exports = {
  FIELDS, FIELD_BY_KEY, ALBUM_FIELDS, TRACK_FIELDS, REQUIRED_KEYS: [...REQUIRED_KEYS],
  NUMBERED_KEYS: [...NUMBERED_KEYS], LIST_SEP,
  ID3_MAP, VORBIS_MAP, MP4_MAP, ASF_MAP, MAPS, FORMAT_BY_EXT,
  backendForPath, resolveKey, validateField,
  cleanValue, splitNumber, joinNumber, normaliseValue,
  makeTagInfo, tagText, tagItems, tagMissing, taggable, toPayload, fromPayload,
  pictureTypeLabel, PICTURE_LABELS, parseAsfPicture, buildAsfPicture,
  parseLrcTimes, lrcFromTimes, hasTimestamp,
  readInfo, writeTags, writeLyrics, setPictureType,
  planChanges, formatDiff, parsePasteBlock,
  backupDir, backupFiles, readManifest, sessionFileCount, backupSessions, backupBrowse,
  latestBackup, findBackedUp, restoreFiles, pruneBackups, completeness,
  // ID3 frame splicer (shared with repair.js)
  id3bin: {
    MB_OWNER,
    hasId3Magic, parseId3Tag, loadId3Frames, storeId3Frames,
    parseTxxxDesc, parseCommSlot, parseSyltSlot, parseUfidOwner, parseApic,
    textFrameData, txxxFrameData, commFrameData, ufidFrameData, syltFrameData,
    apicFrameData, asciiBytes,
  },
};
