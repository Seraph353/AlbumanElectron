'use strict';
// Tests for the shared path helpers (C13, port of MusicMan/utils.py).
// Pure functions — no fs, no config dir needed.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const paths = require('../src/backend/paths');

describe('sanitizeFilename', () => {
  it('strips Windows-invalid and control characters', () => {
    assert.strictEqual(paths.sanitizeFilename('AC/DC: Back In Black?'), 'AC DC Back In Black');
    assert.strictEqual(paths.sanitizeFilename('a<b>c|d*e"f\\g'), 'a b c d e f g');
    assert.strictEqual(paths.sanitizeFilename('hi\x00\x1fthere'), 'hi there');
  });

  it('collapses dots-pairs, whitespace runs and trailing dots/spaces', () => {
    assert.strictEqual(paths.sanitizeFilename('My..Album'), 'My.Album');
    assert.strictEqual(paths.sanitizeFilename('  a   b  '), 'a b');
    assert.strictEqual(paths.sanitizeFilename('name. '), 'name');
  });

  it('returns Unknown for empty, dot-only and reserved names', () => {
    assert.strictEqual(paths.sanitizeFilename(''), 'Unknown');
    assert.strictEqual(paths.sanitizeFilename('   '), 'Unknown');
    assert.strictEqual(paths.sanitizeFilename('...'), 'Unknown');
    assert.strictEqual(paths.sanitizeFilename('CON'), 'Unknown');
    assert.strictEqual(paths.sanitizeFilename('com4'), 'Unknown');
    assert.strictEqual(paths.sanitizeFilename('LPT1.txt'), 'Unknown');
  });
});

describe('coerceInt', () => {
  it('parses ints, leading fractions and padded values', () => {
    assert.strictEqual(paths.coerceInt('3/12'), 3);
    assert.strictEqual(paths.coerceInt(' 07 '), 7);
    assert.strictEqual(paths.coerceInt('42'), 42);
    assert.strictEqual(paths.coerceInt(5), 5);
  });

  it('returns null for junk and empties', () => {
    assert.strictEqual(paths.coerceInt(null), null);
    assert.strictEqual(paths.coerceInt(''), null);
    assert.strictEqual(paths.coerceInt('  '), null);
    assert.strictEqual(paths.coerceInt('A1'), null);
    assert.strictEqual(paths.coerceInt('/2'), null);
  });
});

describe('parseYear', () => {
  it('extracts the first 19xx/20xx year', () => {
    assert.strictEqual(paths.parseYear('1997-05-03'), '1997');
    assert.strictEqual(paths.parseYear('Recorded live 2011 remaster 1988'), '2011');
    assert.strictEqual(paths.parseYear('2001'), '2001');
  });

  it('returns null when no year is present', () => {
    assert.strictEqual(paths.parseYear('no date'), null);
    assert.strictEqual(paths.parseYear('1899 2100'), null);
    assert.strictEqual(paths.parseYear(null), null);
  });
});

describe('ensureMaxLength', () => {
  it('clamps the stem but keeps the extension', () => {
    const long = 'x'.repeat(200) + '.flac';
    const out = paths.ensureMaxLength(long, 120);
    assert.strictEqual(out.length, 120);
    assert.ok(out.endsWith('.flac'));
  });

  it('leaves short segments untouched and handles extension-less names', () => {
    assert.strictEqual(paths.ensureMaxLength('short.flac'), 'short.flac');
    const out = paths.ensureMaxLength('y'.repeat(200), 100);
    assert.strictEqual(out.length, 100);
  });
});

describe('uniqueName', () => {
  const taken = (used) => (dir, name) => dir === 'd' && used.has(name);

  it('returns the original name when free', () => {
    assert.strictEqual(paths.uniqueName('d', '01 - A.flac', taken(new Set())), '01 - A.flac');
  });

  it('appends (n) before the extension until free', () => {
    const used = new Set(['01 - A.flac', '01 - A (1).flac']);
    assert.strictEqual(paths.uniqueName('d', '01 - A.flac', taken(used)), '01 - A (2).flac');
  });

  it('handles extension-less names and other directories', () => {
    assert.strictEqual(paths.uniqueName('d', 'cover', taken(new Set(['cover']))), 'cover (1)');
    assert.strictEqual(paths.uniqueName('other', 'cover', taken(new Set(['cover']))), 'cover');
  });
});

describe('normcase', () => {
  it('lowercases for case-insensitive comparisons', () => {
    assert.strictEqual(paths.normcase('/Music/Ab/CD1'), '/music/ab/cd1');
    assert.strictEqual(paths.normcase(null), '');
  });
});
