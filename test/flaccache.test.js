'use strict';
// FLAC check result cache (src/backend/flaccache.js): hit/miss rules,
// option strength, per-root persistence, pruning, reset, and the
// check_paths integration — a second scan of unchanged files is all
// cache hits with an identical summary.
const { describe, it, before } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.XDG_CONFIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-flaccache-'));
const fc = require('../src/backend/flaccheck');
const cache = require('../src/backend/flaccache');

let dir;
before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-flaccache-lib-')); });
const junk = (p, extra = 0) => fs.writeFileSync(p, Buffer.concat([
  Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00]),
  Buffer.alloc(extra),
]));

describe('flac check cache', () => {
  it('hits on matching size+mtime when cached options are at least as strong', () => {
    const p = path.join(dir, 'hit.flac');
    junk(p);
    const c = cache.loadCheckCache(dir);
    cache.cacheStore(c, p, { path: p, status: 'info' }, true, true);
    assert.ok(cache.cacheHit(c, p, true, true), 'same options must hit');
    assert.ok(cache.cacheHit(c, p, false, false), 'a weaker request must hit the stronger cached report');
    assert.ok(cache.cacheHit(c, p, false, true) && cache.cacheHit(c, p, true, false), 'mixed weaker requests hit');
    // deep clone: mutating a hit must not corrupt the stored entry
    const hit = cache.cacheHit(c, p, true, true);
    hit.status = 'error';
    assert.strictEqual(cache.cacheHit(c, p, true, true).status, 'info');
  });

  it('misses when the file changed or the cached options are weaker', () => {
    const p = path.join(dir, 'miss.flac');
    junk(p);
    const c = cache.loadCheckCache(dir);
    cache.cacheStore(c, p, { path: p }, false, false);
    assert.ok(!cache.cacheHit(c, p, true, false), 'weak cache must not answer a verify request');
    assert.ok(!cache.cacheHit(c, p, false, true), 'weak cache must not answer a deep request');
    junk(p, 3); // size + mtime change
    assert.ok(!cache.cacheHit(c, p, false, false), 'a changed file must be re-probed');
  });

  it('persists per root, prunes deleted files, and resets on demand', () => {
    const a = path.join(dir, 'keep.flac');
    const b = path.join(dir, 'gone.flac');
    junk(a); junk(b);
    const c = cache.loadCheckCache(dir);
    cache.cacheStore(c, a, { path: a }, false, false);
    cache.cacheStore(c, b, { path: b }, false, false);
    cache.saveCheckCache(c, dir);
    const reloaded = cache.loadCheckCache(dir);
    assert.ok(cache.cacheHit(reloaded, a, false, false), 'entries must survive the save/load round-trip');
    fs.unlinkSync(b);
    cache.saveCheckCache(reloaded, dir);
    const pruned = cache.loadCheckCache(dir);
    assert.ok(!pruned.files[b], 'deleted files must be pruned on save');
    assert.strictEqual(cache.resetCheckCaches(), 1, 'reset must remove the root cache file');
    assert.strictEqual(Object.keys(cache.loadCheckCache(dir).files).length, 0, 'reset must clear everything');
  });

  it('check_paths reuses cached reports and re-probes only changed files', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-flaccache-scan-'));
    const files = [];
    for (let i = 0; i < 3; i++) {
      const p = path.join(root, `t${i}.flac`);
      junk(p);
      files.push(p);
    }
    const first = await fc.checkPaths([root], { cacheRoot: root });
    assert.strictEqual(first.cache_hits, 0, 'the first scan probes everything');
    const second = await fc.checkPaths([root], { cacheRoot: root });
    assert.strictEqual(second.cache_hits, files.length, 'an unchanged tree is all cache hits');
    assert.deepStrictEqual(second.reports, first.reports, 'cache hits must reproduce the same reports');
    junk(files[0], 5); // one file changes
    const third = await fc.checkPaths([root], { cacheRoot: root });
    assert.strictEqual(third.cache_hits, files.length - 1, 'only the changed file is re-probed');
    assert.notStrictEqual(third.reports[0].size, first.reports[0].size, 'the changed file must carry its new size');
  });
});
