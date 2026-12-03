'use strict';
// Tests for the MusicBrainz candidate review (C09): ranked candidate
// summaries, accepted-mapping store. Pure/offline — no network.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.XDG_CONFIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-mbc-'));
const mb = require('../src/backend/mb');

describe('mapReleaseSummary (C09)', () => {
  it('maps a search payload to the candidate view', () => {
    const s = mb.mapReleaseSummary({
      id: 'rel-1', score: 87, title: 'Nightfall', country: 'GB', date: '1997-05-03',
      'track-count': 12,
      'artist-credit': [{ name: 'The', artist: { name: 'The Band' }, joinphrase: ' ' }, { name: 'Band', artist: { name: 'The Band' }, joinphrase: '' }],
      'release-group': { id: 'rg-1' },
    });
    assert.strictEqual(s.id, 'rel-1');
    assert.strictEqual(s.score, 87);
    assert.strictEqual(s.albumartist, 'The Band');
    assert.strictEqual(s.trackCount, 12);
    assert.strictEqual(s.releaseGroupId, 'rg-1');
  });

  it('drops unusable payloads', () => {
    assert.strictEqual(mb.mapReleaseSummary(null), null);
    assert.strictEqual(mb.mapReleaseSummary({ title: 'no id' }), null);
  });
});

describe('accepted mappings (C09)', () => {
  it('remembers and recalls artist|album choices', () => {
    assert.strictEqual(mb.acceptedMapping('Artist', 'Album'), null);
    assert.strictEqual(mb.rememberMapping('Artist', 'Album', 'rel-9'), true);
    const m = mb.acceptedMapping('artist', ' album '); // key is trimmed+lowercased
    assert.strictEqual(m.releaseId, 'rel-9');
    assert.ok(m.ts > 0);
    assert.strictEqual(mb.acceptedMapping('Other', 'Album'), null);
    assert.strictEqual(mb.rememberMapping('', 'Album', 'x'), false, 'needs both keys');
  });
});
