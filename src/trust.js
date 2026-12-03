'use strict';
// IPC trust boundary — shared state + path checks for main-process handlers.
// Kept free of Electron imports so the security-critical logic is unit-testable.
const path = require('path');

let libraryRoot = null;
const dialogPaths = new Set();

function setLibraryRoot(root) {
  if (typeof root === 'string' && root) libraryRoot = path.resolve(root);
}
function underRoot(p) {
  if (!libraryRoot) return false;
  try {
    const r = path.resolve(String(p));
    return r === libraryRoot || r.startsWith(libraryRoot + path.sep);
  } catch { return false; }
}
function requireUnderRoot(p) {
  if (!underRoot(p)) throw new Error('path is outside the library');
  return String(p);
}
function rememberDialogPath(p) {
  if (typeof p === 'string' && p) dialogPaths.add(path.resolve(p));
  return p;
}
function isDialogPath(p) {
  try { return dialogPaths.has(path.resolve(String(p))); } catch { return false; }
}

function getLibraryRoot() { return libraryRoot; }

module.exports = { setLibraryRoot, getLibraryRoot, underRoot, requireUnderRoot, rememberDialogPath, isDialogPath };
