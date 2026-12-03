'use strict';
// albuman-media:// — pure logic for the playback streaming protocol.
// The renderer is untrusted, so every media URL is resolved here: the
// path must sit inside the opened library root and have an audio
// extension Chromium's <audio> can decode. Kept Electron-free so the
// security-critical checks are unit-testable (test/media-protocol.test.js).
// The actual protocol.handle() wiring lives in main.js.
const path = require('path');

const SCHEME = 'albuman-media';
const HOST = 'media';
const PREFIX = `${SCHEME}://${HOST}/`;

// Extensions Chromium's <audio> can decode. Formats the scanner knows but
// the browser cannot decode (.ape, .tta, ...) are surfaced as "not
// playable" instead of silently failing in the player.
const PLAYABLE_EXTS = new Set([
  '.flac', '.mp3', '.m4a', '.mp4', '.aac', '.ogg', '.opus', '.wav',
]);
const CONTENT_TYPES = {
  '.flac': 'audio/flac',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.wav': 'audio/wav',
};

// Renderer helper for building a media URL from a library path. The whole
// path is percent-encoded (not just segments) so '?'/'#' in filenames
// cannot become query or fragment boundaries; parseMediaUrl mirrors this.
function mediaUrlFor(filePath) {
  return PREFIX + encodeURIComponent(String(filePath));
}

// Extract the absolute path from a media URL, or null if malformed.
function parseMediaUrl(url) {
  const raw = String(url || '');
  if (!raw.startsWith(PREFIX)) return null;
  try {
    const p = decodeURIComponent(raw.slice(PREFIX.length));
    if (!p.startsWith('/')) return null;
    return p;
  } catch { return null; }
}

// Trust + extension check for a resolved path. `underRoot` is injected
// (trust.js's underRoot) so this module stays testable without state.
function validateMediaPath(p, underRoot) {
  if (!underRoot(p)) throw new Error('path is outside the library');
  const ext = path.extname(p).toLowerCase();
  if (!PLAYABLE_EXTS.has(ext)) {
    throw new Error(`cannot play this file type (${ext || 'no extension'})`);
  }
  return p;
}

// Parse a Range header ("bytes=a-b", "bytes=a-", "bytes=-n") into an
// inclusive { start, end } against a file size, or null for "no range".
// Malformed or unsatisfiable ranges throw (the caller answers 416).
function parseRange(header, size) {
  if (header == null || header === '') return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m || (m[1] === '' && m[2] === '')) throw new Error('malformed range');
  const sizeNum = Number(size);
  if (!Number.isFinite(sizeNum) || sizeNum < 0) throw new Error('unsatisfiable');
  const [, a, b] = m;
  let start, end;
  if (a === '') {
    // suffix: last N bytes (RFC 9110; zero is unsatisfiable, a suffix
    // longer than the file yields the whole file)
    const n = Number(b);
    if (n === 0) throw new Error('unsatisfiable');
    start = Math.max(0, sizeNum - n);
    end = sizeNum - 1;
  } else {
    start = Number(a);
    end = b === '' ? sizeNum - 1 : Math.min(Number(b), sizeNum - 1);
    if (start >= sizeNum) throw new Error('unsatisfiable');
  }
  if (end < start) throw new Error('unsatisfiable');
  return { start, end };
}

function contentTypeFor(p) {
  return CONTENT_TYPES[path.extname(p).toLowerCase()] || 'application/octet-stream';
}

module.exports = {
  SCHEME, HOST, PREFIX, PLAYABLE_EXTS, CONTENT_TYPES,
  mediaUrlFor, parseMediaUrl, validateMediaPath, parseRange, contentTypeFor,
};
