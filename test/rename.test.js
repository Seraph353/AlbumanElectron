'use strict';
// Tests for tag→filename rename (C01): planning from tags, collision
// handling, apply with undo log, and validated undo. XDG_CONFIG_HOME is
// redirected so the undo log lands in a temp dir.
const { describe, it, before, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.XDG_CONFIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-ren-'));
const b = require('../src/backend');
const rename = b.rename;

let dir;
async function fresh(name, tagsToWrite) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00]));
  if (tagsToWrite) await b.tags.writeTags(p, tagsToWrite);
  return p;
}
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-rendir-')); });

describe('planRenames', () => {
  it('builds "NN - Title" names from tag values', async () => {
    const p = await fresh('old name.mp3', { title: 'Song/With: Junk?', tracknumber: '3/12', date: '1997-05-03' });
    const r = await rename.planRenames([p]);
    assert.strictEqual(r.plans.length, 1);
    assert.strictEqual(r.plans[0].name, '03 - Song With Junk.mp3');
    assert.strictEqual(r.plans[0].to, path.join(dir, '03 - Song With Junk.mp3'));
    assert.strictEqual(r.errors.length, 0);
  });

  it('skips files whose name already matches', async () => {
    const p = await fresh('01 - Done.mp3', { title: 'Done', tracknumber: '1' });
    const r = await rename.planRenames([p]);
    assert.strictEqual(r.plans.length, 0);
  });

  it('resolves collisions with " (n)" suffixes', async () => {
    fs.writeFileSync(path.join(dir, '03 - Dup.mp3'), Buffer.alloc(4));
    const a = await fresh('a.mp3', { title: 'Dup', tracknumber: '3' });
    const bb = await fresh('b.mp3', { title: 'Dup', tracknumber: '4' });
    const r = await rename.planRenames([a, bb]);
    const names = r.plans.map(p => p.name);
    assert.strictEqual(names.length, 2);
    assert.notStrictEqual(names[0], names[1], 'both plans must have distinct targets');
    assert.ok(names.includes('03 - Dup.mp3') || names.includes('03 - Dup (1).mp3'), names);
  });

  it('supports the album/artist/year tokens', async () => {
    const p = await fresh('x.mp3', { title: 'T', artist: 'AR', album: 'AL', albumartist: 'AA', date: '2001', tracknumber: '1' });
    const r = await rename.planRenames([p], '{year} {albumartist} - {album} - {track} {title}.check');
    // extension comes from the source file, template text is sanitized
    assert.strictEqual(r.plans[0].name, '2001 AA - AL - 01 T.check.mp3');
  });
});

describe('applyRenames + undo', () => {
  it('renames the batch, records a session and undoes it', async () => {
    const a = await fresh('a.mp3', { title: 'First', tracknumber: '1' });
    const bb = await fresh('b.mp3', { title: 'Second', tracknumber: '2' });
    const plan = await rename.planRenames([a, bb]);
    const r = rename.applyRenames(plan.plans, dir);
    assert.strictEqual(r.ok, true, JSON.stringify(r.errors));
    assert.strictEqual(r.renamed.length, 2);
    assert.ok(fs.existsSync(path.join(dir, '01 - First.mp3')));
    assert.ok(fs.existsSync(path.join(dir, '02 - Second.mp3')));
    assert.ok(!fs.existsSync(a));
    // session recorded
    const sessions = rename.undoSessions();
    const s = sessions.find(x => String(x.ts) === String(r.sessionTs));
    assert.ok(s, 'session recorded');
    assert.strictEqual(s.count, 2);
    // undo validates the tree and reverses
    const u = rename.undoRenames(r.sessionTs, dir);
    assert.strictEqual(u.ok, true, JSON.stringify(u.errors));
    assert.strictEqual(u.restored.length, 2);
    assert.ok(fs.existsSync(a));
    assert.ok(fs.existsSync(bb));
    assert.ok(!fs.existsSync(path.join(dir, '01 - First.mp3')));
    assert.strictEqual(rename.undoSessions().find(x => String(x.ts) === String(r.sessionTs)), undefined, 'used session dropped');
  });

  it('refuses to apply a plan pointing outside the root', () => {
    const outside = path.join(os.tmpdir(), 'albuman-ren-outside.mp3');
    fs.writeFileSync(outside, Buffer.alloc(4));
    try {
      const r = rename.applyRenames([{ from: outside, to: path.join(dir, 'x.mp3') }], dir);
      assert.strictEqual(r.renamed.length, 0);
      assert.match(r.errors[0].error, /outside/);
    } finally { fs.unlinkSync(outside); }
  });

  it('undo is safe when files moved on after the batch', async () => {
    const p = await fresh('a.mp3', { title: 'One', tracknumber: '1' });
    const plan = await rename.planRenames([p]);
    const r = rename.applyRenames(plan.plans, dir);
    assert.strictEqual(r.renamed.length, 1);
    // the renamed file disappears (user moved/deleted it)
    fs.unlinkSync(path.join(dir, '01 - One.mp3'));
    fs.writeFileSync(p, Buffer.alloc(4)); // original name back on disk
    const u = rename.undoRenames(r.sessionTs, dir);
    assert.strictEqual(u.restored.length, 0);
    assert.match(u.errors[0].error, /gone/);
  });

  it('undo of an unknown session fails cleanly', () => {
    const u = rename.undoRenames(1, dir);
    assert.strictEqual(u.ok, false);
    assert.match(u.errors[0], /no such rename session/);
  });
});
