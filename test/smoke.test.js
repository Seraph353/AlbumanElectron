'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const b = require('../src/backend');

describe('tags vocabulary', () => {
  it('resolves aliases', () => {
    assert.strictEqual(b.tags.resolveKey('Album Artist'), 'albumartist');
    assert.strictEqual(b.tags.resolveKey('year'), 'date');
    assert.strictEqual(b.tags.resolveKey('track num'), 'tracknumber');
    assert.strictEqual(b.tags.resolveKey('nope'), null);
  });
  it('parses paste blocks', () => {
    const { changes, errors } = b.tags.parsePasteBlock('title = Hi\n# c\n genre = A; B\nx = 1');
    assert.deepStrictEqual(errors, ["line 4: unknown field 'x'"]);
    assert.strictEqual(changes.title, 'Hi');
    assert.deepStrictEqual(changes.genre, ['A', 'B']);
  });
  it('plans and formats diffs', () => {
    const d = b.tags.planChanges(
      [[{ path: '/a/01.mp3', title: 'T' }, { values: { title: ['Old'] } }]],
      { title: 'New', artist: 'A' });
    assert.strictEqual(d.length, 2);
    assert.ok(b.tags.formatDiff(d).includes('Title'));
    assert.strictEqual(b.tags.formatDiff([]), 'No differences.');
  });
});

describe('library parsing', () => {
  it('parses track numbers and titles', () => {
    assert.strictEqual(b.library.parseTrackNumber('01 - Title.mp3'), 1);
    assert.strictEqual(b.library.parseTrackNumber('Title.mp3'), null);
    assert.strictEqual(b.library.parseTitleFromFilename('01 -  My  Song.mp3'), 'My Song');
  });
  it('detects synced lyrics', () => {
    assert.strictEqual(b.lyrics.isSynced('[00:12.00]hello'), true);
    assert.strictEqual(b.lyrics.isSynced('plain'), false);
    assert.strictEqual(b.lyrics.toPlain('[00:12.00]hello\nworld'), 'hello\nworld');
  });
});

describe('sources', () => {
  it('falls back to defaults', () => {
    assert.deepStrictEqual(b.sources.sourceIds('lyrics_sources'), ['lrclib', 'genius']);
    assert.deepStrictEqual(b.sources.sourceIds('bogus'), []);
  });
});

describe('flaccheck', () => {
  it('identifies FLAC magic', () => {
    const id = b.flaccheck.identify(Buffer.concat([Buffer.from('fLaC'), Buffer.alloc(64)]));
    assert.strictEqual(id.container, 'flac');
    assert.strictEqual(id.codec, 'flac');
  });
  it('reports unknown for junk', () => {
    const id = b.flaccheck.identify(Buffer.from('x'.repeat(32)));
    assert.strictEqual(id.container, 'unknown');
  });
});
