'use strict';
// Tests for the LRCLib/Genius fetch hardening (C06): LRC header parsing,
// offset compensation, timestamp shifting, and candidate scoring that
// skips karaoke/cover versions. Pure functions — no network.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const lyrics = require('../src/backend/lyrics');

describe('parseLrcHeaders (C06)', () => {
  it('reads ti/ar/al/offset headers', () => {
    const h = lyrics.parseLrcHeaders('[ti:Song]\n[ar:Artist]\n[al:Album]\n[offset:+250]\n[00:01.00]line');
    assert.strictEqual(h.ti, 'Song');
    assert.strictEqual(h.ar, 'Artist');
    assert.strictEqual(h.al, 'Album');
    assert.strictEqual(h.offset, 250);
  });

  it('handles negative offsets and no headers', () => {
    assert.strictEqual(lyrics.parseLrcHeaders('[offset:-300]\n[00:01.00]x').offset, -300);
    assert.strictEqual(lyrics.parseLrcHeaders('[00:01.00]x').offset, undefined);
    assert.deepStrictEqual(lyrics.parseLrcHeaders(''), {});
  });
});

describe('shiftLrc (C06)', () => {
  it('shifts all timestamps by the delta, clamping at zero', () => {
    assert.strictEqual(lyrics.shiftLrc('[00:01.50]a\n[01:02.250]b', 500),
      '[0:02.000]a\n[1:02.750]b');
    assert.strictEqual(lyrics.shiftLrc('[00:01.00]a', -2000), '[0:00.000]a');
  });

  it('leaves plain lines and zero deltas untouched', () => {
    assert.strictEqual(lyrics.shiftLrc('no stamps\n[00:01.00]x', 0), 'no stamps\n[00:01.00]x');
  });
});

describe('scoreLrclibCandidate (C06)', () => {
  const meta = { title: 'Song', artist: 'Artist', duration: 200 };

  it('prefers synced, exact matches', () => {
    const good = lyrics.scoreLrclibCandidate(
      { trackName: 'Song', artistName: 'Artist', syncedLyrics: '[00:01.00]x', duration: 200 }, meta);
    const plain = lyrics.scoreLrclibCandidate(
      { trackName: 'Song', artistName: 'Artist', plainLyrics: 'x', duration: 200 }, meta);
    assert.strictEqual(good.synced, 1);
    assert.ok(good.score > plain.score);
    assert.strictEqual(good.badVersion, false);
  });

  it('flags karaoke/cover/tribute versions', () => {
    for (const name of ['Song (Karaoke Version)', 'Song made famous by Artist', 'Song - Tribute']) {
      const s = lyrics.scoreLrclibCandidate({ trackName: name, artistName: 'Artist', syncedLyrics: 'x' }, meta);
      assert.strictEqual(s.badVersion, true, name);
    }
    // remasters are not flagged
    assert.strictEqual(lyrics.scoreLrclibCandidate(
      { trackName: 'Song (2011 Remaster)', artistName: 'Artist', syncedLyrics: 'x' }, meta).badVersion, false);
  });
});

describe('normaliseSyncedLrc (C06)', () => {
  it('compensates the offset header and drops it', () => {
    const out = lyrics.normaliseSyncedLrc('[offset:+500]\n[00:01.00]line');
    // positive offset = stamps sit late → shift earlier by 500ms
    assert.strictEqual(out, '[0:00.500]line');
  });

  it('keeps text without an offset header intact', () => {
    const src = '[ti:X]\n[00:01.00]line';
    assert.strictEqual(lyrics.normaliseSyncedLrc(src), src);
  });
});
