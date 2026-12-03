'use strict';
// Unit tests for the playback streaming protocol's pure logic
// (src/media-protocol.js): URL parsing, trust + extension validation,
// HTTP Range parsing, content types.
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const media = require('../src/media-protocol');
const trust = require('../src/trust');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-media-'));

describe('media protocol urls', () => {
  it('round-trips a library path through the url builder', () => {
    const p = path.join(root, 'a cloud', 'Al bum', '01 - Tr?ack#1.flac');
    const url = media.mediaUrlFor(p);
    assert.ok(url.startsWith(media.PREFIX));
    assert.strictEqual(media.parseMediaUrl(url), p);
  });

  it('rejects urls with a different host, scheme or no leading slash', () => {
    assert.strictEqual(media.parseMediaUrl('albuman-media://evil/etc/passwd'), null);
    assert.strictEqual(media.parseMediaUrl('http://media/x.flac'), null);
    assert.strictEqual(media.parseMediaUrl('albuman-media://media'), null);
    assert.strictEqual(media.parseMediaUrl(''), null);
    assert.strictEqual(media.parseMediaUrl(null), null);
  });

  it('percent-encoded traversal stays encoded until decoding, then trust-checks', () => {
    // decodeURIComponent turns %2e%2e into .. — the resolved path is
    // validated against the root afterwards, so it cannot escape.
    const p = path.join(root, '..', 'outside.flac');
    const url = media.mediaUrlFor(p);
    const decoded = media.parseMediaUrl(url);
    assert.strictEqual(decoded, p);
    assert.throws(() => media.validateMediaPath(decoded, trust.underRoot), /outside the library/);
  });
});

describe('media path validation', () => {
  beforeEach(() => trust.setLibraryRoot(root));

  it('accepts playable audio extensions inside the root', () => {
    for (const ext of media.PLAYABLE_EXTS) {
      const p = path.join(root, 'Artist', `01${ext}`);
      assert.strictEqual(media.validateMediaPath(p, trust.underRoot), p);
    }
  });

  it('rejects paths outside the library root', () => {
    assert.throws(() => media.validateMediaPath('/etc/passwd', trust.underRoot), /outside the library/);
    assert.throws(() => media.validateMediaPath(root + '-sibling/01.flac', trust.underRoot), /outside the library/);
  });

  it('rejects extensions the browser cannot decode or unknown ones', () => {
    assert.throws(() => media.validateMediaPath(path.join(root, 'a.ape'), trust.underRoot), /cannot play/);
    assert.throws(() => media.validateMediaPath(path.join(root, 'a.tta'), trust.underRoot), /cannot play/);
    assert.throws(() => media.validateMediaPath(path.join(root, 'cover.jpg'), trust.underRoot), /cannot play/);
    assert.throws(() => media.validateMediaPath(path.join(root, 'noext'), trust.underRoot), /cannot play/);
  });
});

describe('media range parsing', () => {
  it('returns null when no range header is present', () => {
    assert.strictEqual(media.parseRange(null, 100), null);
    assert.strictEqual(media.parseRange('', 100), null);
  });

  it('parses closed, open and suffix ranges against the file size', () => {
    assert.deepStrictEqual(media.parseRange('bytes=0-49', 100), { start: 0, end: 49 });
    assert.deepStrictEqual(media.parseRange('bytes=50-', 100), { start: 50, end: 99 });
    assert.deepStrictEqual(media.parseRange('bytes=-25', 100), { start: 75, end: 99 });
    // end clamps to size-1; suffix longer than the file yields the whole file
    assert.deepStrictEqual(media.parseRange('bytes=0-999', 100), { start: 0, end: 99 });
    assert.deepStrictEqual(media.parseRange('bytes=-999', 100), { start: 0, end: 99 });
  });

  it('throws on malformed and unsatisfiable ranges (→ 416)', () => {
    assert.throws(() => media.parseRange('bytes=', 100), /malformed/);
    assert.throws(() => media.parseRange('bytes=-', 100), /malformed/);
    assert.throws(() => media.parseRange('items=0-1', 100), /malformed/);
    assert.throws(() => media.parseRange('bytes=100-200', 100), /unsatisfiable/);
    assert.throws(() => media.parseRange('bytes=-0', 100), /unsatisfiable/);
    assert.throws(() => media.parseRange('bytes=200-50', 100), /unsatisfiable/);
  });
});

describe('media content types', () => {
  it('maps every playable extension to an audio content type', () => {
    for (const ext of media.PLAYABLE_EXTS) {
      assert.match(media.contentTypeFor(`x${ext}`), /^audio\//);
    }
  });
  it('falls back to octet-stream for unknown extensions', () => {
    assert.strictEqual(media.contentTypeFor('x.unknown'), 'application/octet-stream');
  });
});
