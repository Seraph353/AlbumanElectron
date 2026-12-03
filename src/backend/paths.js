'use strict';
// Shared filename/path helpers — port of MusicMan/musicman/utils.py
// (C13). Pure functions, no Electron, no fs: callers inject their own
// existence check so the same helpers work in tests and over the model.
const path = require('path');

// Windows-invalid characters: <>:"/\|?*  plus control characters
const INVALID_CHARS = /[<>:"/\\|?*]+/g;
const CONTROL_CHARS = /[\x00-\x1f\x7f]+/g;

// Windows reserved device names (case-insensitive, with or without an
// extension): CON, PRN, AUX, NUL, COM1-9, LPT1-9
const RESERVED = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);

function sanitizeFilename(name, replacement = ' ') {
  let s = String(name == null ? '' : name);
  if (!s.trim()) return 'Unknown';
  s = s.replace(CONTROL_CHARS, replacement).replace(INVALID_CHARS, replacement);
  s = s.replace(/\.\./g, '.').replace(/\s+/g, replacement).trim();
  // Windows disallows trailing dots and spaces in file/dir names
  s = s.replace(/[. ]+$/, '');
  if (!s) return 'Unknown';
  // Windows rejects reserved device names even with an extension (LPT1.txt)
  const stem = s.slice(0, s.includes('.') ? s.indexOf('.') : s.length).toUpperCase();
  if (RESERVED.has(s.toUpperCase()) || RESERVED.has(stem)) return 'Unknown';
  return s;
}

// "3/12" → 3, " 07 " → 7, "A" → null
function coerceInt(value) {
  if (value == null) return null;
  let s = String(value);
  if (s.includes('/')) s = s.split('/', 1)[0];
  s = s.trim();
  if (!s) return null;
  const n = Number.parseInt(s, 10);
  return Number.isFinite(n) ? n : null;
}

// First 4-digit 19xx/20xx year found anywhere in the value
function parseYear(value) {
  if (value == null) return null;
  const m = String(value).match(/(19|20)\d{2}/);
  return m ? m[0] : null;
}

// Clamp a single path segment to maxLen, preserving the extension
function ensureMaxLength(segment, maxLen = 120) {
  const s = String(segment == null ? '' : segment);
  if (s.length <= maxLen) return s;
  const ext = path.extname(s);
  const keep = Math.max(1, maxLen - ext.length);
  return s.slice(0, keep) + ext;
}

// Return a non-colliding name by appending " (n)" before the extension.
// exists(name) is called with the bare file name (not a full path) so the
// caller decides what counts as taken (case-insensitive FS, sidecars, …).
function uniqueName(dirName, fileName, exists) {
  if (!exists(dirName, fileName)) return fileName;
  const ext = path.extname(fileName);
  const stem = ext ? fileName.slice(0, -ext.length) : fileName;
  for (let n = 1; ; n++) {
    const candidate = `${stem} (${n})${ext}`;
    if (!exists(dirName, candidate)) return candidate;
  }
}

// Case-insensitive-safe comparison key for path/identity checks
function normcase(p) {
  return String(p == null ? '' : p).toLowerCase();
}

module.exports = {
  INVALID_CHARS, CONTROL_CHARS, RESERVED,
  sanitizeFilename, coerceInt, parseYear, ensureMaxLength,
  uniqueName, normcase,
};
