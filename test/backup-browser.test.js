'use strict';
// Tests for the backup/undo browser (C03): session listing with per-file
// status (missing / differs / identical) and single-file restore via the
// existing restore path. XDG_CONFIG_HOME redirected to a temp dir.
const { describe, it, before, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.XDG_CONFIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-bb-'));
const tags = require('../src/backend/tags');

let lib, album;
function mk(name, content) {
  const p = path.join(album, name);
  fs.writeFileSync(p, content);
  return p;
}
beforeEach(() => {
  lib = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-bblib-'));
  album = path.join(lib, 'Artist', 'Album');
  fs.mkdirSync(album, { recursive: true });
});

describe('backupBrowse (C03)', () => {
  it('starts empty', () => {
    assert.deepStrictEqual(tags.backupBrowse().sessions, []);
  });

  it('lists a session with per-file status after edits', async () => {
    const a = mk('01 - A.mp3', Buffer.from('aaaa'));
    const b = mk('02 - B.mp3', Buffer.from('bbbb'));
    const c = mk('03 - C.mp3', Buffer.from('cccc'));
    const session = tags.backupFiles([a, b, c], lib);
    assert.ok(session, 'session created');

    // unchanged / changed / deleted
    const browse1 = tags.backupBrowse();
    assert.strictEqual(browse1.sessions.length, 1);
    assert.deepStrictEqual(browse1.sessions[0].counts, { missing: 0, differs: 0, identical: 3 });
    assert.ok(browse1.sessions[0].files.every(f => f.status === 'identical'));

    fs.writeFileSync(b, Buffer.from('bbbb-modified'));
    fs.unlinkSync(c);
    const browse2 = tags.backupBrowse();
    const s = browse2.sessions[0];
    assert.deepStrictEqual(s.counts, { missing: 1, differs: 1, identical: 1 });
    const byRel = Object.fromEntries(s.files.map(f => [f.rel, f.status]));
    assert.strictEqual(byRel[path.relative(lib, a)], 'identical');
    assert.strictEqual(byRel[path.relative(lib, b)], 'differs');
    assert.strictEqual(byRel[path.relative(lib, c)], 'missing');
    assert.ok(s.files[0].backup_size > 0);
    assert.strictEqual(s.files.find(f => f.rel === path.relative(lib, c)).current_size, null);

    // per-track restore through the existing path
    const [n, errors] = tags.restoreFiles([c], lib, path.basename(session));
    assert.strictEqual(n, 1, errors.join(';'));
    assert.strictEqual(fs.readFileSync(c, 'utf8'), 'cccc');
  });

  it('orders sessions newest first and reports the backup dir', async () => {
    const a = mk('01 - A.mp3', Buffer.from('aaaa'));
    const s1 = tags.backupFiles([a], lib);
    await new Promise((r) => setTimeout(r, 1100)); // session names are second-resolution
    const s2 = tags.backupFiles([a], lib);
    assert.notStrictEqual(s1, s2);
    const browse = tags.backupBrowse();
    const names = browse.sessions.map(x => x.name);
    const i1 = names.indexOf(path.basename(s1));
    const i2 = names.indexOf(path.basename(s2));
    assert.ok(i2 < i1, 'newest session first');
    assert.ok(browse.dir.includes('backups'));
  });
});
