'use strict';
// Unit tests for the IPC trust boundary (src/trust.js).
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const trust = require('../src/trust');

// trust.js keeps module-level state; give each test a fresh root.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-trust-'));

describe('IPC trust boundary', () => {
  beforeEach(() => trust.setLibraryRoot(root));

  it('accepts the root itself and paths inside it', () => {
    assert.strictEqual(trust.underRoot(root), true);
    assert.strictEqual(trust.underRoot(path.join(root, 'Artist')), true);
    assert.strictEqual(trust.underRoot(path.join(root, 'Artist', 'Album', '01.mp3')), true);
    assert.strictEqual(trust.requireUnderRoot(path.join(root, 'a.lrc')), path.join(root, 'a.lrc'));
  });

  it('rejects paths outside the root, including traversal', () => {
    assert.strictEqual(trust.underRoot(path.join(root, '..', 'elsewhere')), false);
    assert.strictEqual(trust.underRoot('/etc/passwd'), false);
    assert.strictEqual(trust.underRoot('/home'), false);
    assert.throws(() => trust.requireUnderRoot('/etc/passwd'), /outside the library/);
    // a sibling that merely shares a string prefix must not pass
    const sibling = root + '-other';
    assert.strictEqual(trust.underRoot(sibling), false);
  });

  it('rejects everything while no library root has been set', () => {
    // fresh module instance = the app state before any library is opened
    const resolved = require.resolve('../src/trust');
    delete require.cache[resolved];
    const fresh = require(resolved);
    assert.strictEqual(fresh.underRoot(path.join(root, 'a.mp3')), false);
    assert.throws(() => fresh.requireUnderRoot(path.join(root, 'a.mp3')), /outside the library/);
  });

  it('allows dialog-returned paths regardless of location', () => {
    const outside = path.join(os.tmpdir(), 'picked-cover.jpg');
    assert.strictEqual(trust.isDialogPath(outside), false);
    trust.rememberDialogPath(outside);
    assert.strictEqual(trust.isDialogPath(outside), true);
    assert.strictEqual(trust.isDialogPath(outside + '.bak'), false);
    assert.strictEqual(trust.rememberDialogPath(null), null);
  });
});
