'use strict';
// Tests for the §8 followups: B10 (lrcPathFor over IPC), B11
// (mergeSettings), and the MusicBrainz release mapping (§5.1).
// XDG_CONFIG_HOME is redirected to a temp dir so settings writes never
// touch real config.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.XDG_CONFIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-followups-'));
const b = require('../src/backend');

describe('lrcPathFor (B10)', () => {
  it('returns the existing sidecar findLrc would pick', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-lrc-'));
    const audio = path.join(dir, '01 - Song.mp3');
    fs.writeFileSync(audio, 'x');
    const sidecar = path.join(dir, '01 - Song.lrc');
    fs.writeFileSync(sidecar, '[00:01.00]hi');
    assert.strictEqual(b.library.lrcPathFor(audio), sidecar);
  });

  it('derives the default companion path when no sidecar exists', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-lrc-'));
    const audio = path.join(dir, '02 - Other.flac');
    fs.writeFileSync(audio, 'x');
    assert.strictEqual(b.library.lrcPathFor(audio), path.join(dir, '02 - Other.lrc'));
  });

  it('keeps dots inside the stem (only the extension is replaced)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-lrc-'));
    const audio = path.join(dir, '03 - A.B.C.ogg');
    fs.writeFileSync(audio, 'x');
    assert.strictEqual(b.library.lrcPathFor(audio), path.join(dir, '03 - A.B.C.lrc'));
  });
});

describe('mergeSettings (B11)', () => {
  it('merges without dropping keys written by the other flow', () => {
    // Simulates the race: loadRoot stores last_root, the FLAC window
    // stores flac_root from a stale snapshot — merge must keep both.
    b.util.saveSettings({ last_root: '/music/a', lyrics_sources: ['lrclib'] });
    const merged = b.util.mergeSettings({ flac_root: '/music/b' });
    assert.strictEqual(merged.last_root, '/music/a');
    assert.strictEqual(merged.flac_root, '/music/b');
    assert.deepStrictEqual(merged.lyrics_sources, ['lrclib']);
    const reread = b.util.loadSettings();
    assert.strictEqual(reread.last_root, '/music/a', 'last_root must survive the flac_root write');
    assert.strictEqual(reread.flac_root, '/music/b');
  });

  it('overwrites only the merged keys and tolerates junk input', () => {
    b.util.saveSettings({ keep: 'yes', drop: 'no' });
    const merged = b.util.mergeSettings({ drop: 'yes' });
    assert.strictEqual(merged.keep, 'yes');
    assert.strictEqual(merged.drop, 'yes');
    assert.deepStrictEqual(b.util.mergeSettings(null), merged, 'null partial is a no-op');
    assert.deepStrictEqual(b.util.mergeSettings(['array']), merged, 'array partial is a no-op');
  });
});

describe('sources catalog (Q9 settings UI)', () => {
  it('exposes built-ins, custom types and the saved custom sources', () => {
    b.util.saveSettings({
      lyrics_sources: ['custom:mine', 'lrclib'],
      custom_sources: [{ id: 'mine', type: 'lyrics_lrclib', name: 'My LRCLib', base_url: 'https://lrclib.example.net' }],
    });
    const cat = b.sources.catalog();
    assert.deepStrictEqual(cat.builtin.lyrics_sources, [
      { id: 'lrclib', label: 'LRCLib (synced + text)' },
      { id: 'genius', label: 'Genius (scraped lyrics)' },
    ]);
    assert.strictEqual(cat.types.lyrics_lrclib.url_field, 'base_url');
    assert.strictEqual(cat.types.image_template.url_field, 'template');
    assert.deepStrictEqual(cat.custom, [{ id: 'mine', type: 'lyrics_lrclib', name: 'My LRCLib', base_url: 'https://lrclib.example.net' }]);
    // the catalog mirrors what resolveSources will actually walk
    const specs = b.sources.resolveSources('lyrics_sources');
    assert.deepStrictEqual(specs[0], { id: 'custom:mine', type: 'lyrics_lrclib', name: 'My LRCLib', base_url: 'https://lrclib.example.net' });
    assert.deepStrictEqual(specs[1], { id: 'lrclib', type: 'lrclib' });
  });

  it('drops malformed custom entries from the catalog', () => {
    b.util.saveSettings({ custom_sources: [{ type: 'lyrics_lrclib' }, 'junk', null] });
    assert.deepStrictEqual(b.sources.catalog().custom, []);
  });
});

describe('mapRelease (MusicBrainz §5.1)', () => {
  const fixture = {
    id: 'rel-1',
    title: 'Nightfall',
    date: '1997-05-03',
    country: 'GB',
    'artist-credit': [
      { name: 'The', artist: { id: 'art-1', name: 'The Band' }, joinphrase: ' ' },
      { name: 'Band', artist: { id: 'art-1', name: 'The Band' }, joinphrase: '' },
    ],
    'label-info': [{ label: { id: 'lab-1', name: 'Some Label' }, 'catalog-number': 'SL-001' }],
    'release-group': { id: 'rg-1', 'first-release-date': '1997' },
    media: [
      {
        position: 1, format: 'CD',
        tracks: [
          { position: 1, title: 'Alpha', recording: { id: 'rec-1', title: 'Alpha', length: 100000 } },
          { position: 2, title: 'Beta', recording: { id: 'rec-2', title: 'Beta' } },
        ],
      },
      {
        position: 2, format: 'CD',
        tracks: [
          { position: 1, title: 'Gamma', recording: { id: 'rec-3', title: 'Gamma' } },
        ],
      },
    ],
  };

  it('maps artist credit, label, date and ids', () => {
    const r = b.mb.mapRelease(fixture);
    assert.strictEqual(r.id, 'rel-1');
    assert.strictEqual(r.title, 'Nightfall');
    assert.strictEqual(r.albumartist, 'The Band');
    assert.deepStrictEqual(r.artistIds, ['art-1'], 'duplicate artist ids are deduped');
    assert.strictEqual(r.date, '1997-05-03');
    assert.strictEqual(r.label, 'Some Label');
    assert.strictEqual(r.catalogNumber, 'SL-001');
    assert.strictEqual(r.releaseGroupId, 'rg-1');
    assert.strictEqual(r.firstReleaseDate, '1997');
  });

  it('flattens multi-disc media and counts tracks', () => {
    const r = b.mb.mapRelease(fixture);
    assert.strictEqual(r.media.length, 2);
    assert.strictEqual(r.trackCount, 3);
    assert.strictEqual(r.media[0].disc, 1);
    assert.strictEqual(r.media[1].disc, 2);
    assert.strictEqual(r.media[1].tracks[0].title, 'Gamma');
    assert.strictEqual(r.media[1].tracks[0].recordingId, 'rec-3');
  });

  it('falls back to the release-group date and tolerates sparse payloads', () => {
    const r = b.mb.mapRelease({ id: 'x', 'release-group': { 'first-release-date': '2001' } });
    assert.strictEqual(r.date, '2001');
    assert.strictEqual(r.albumartist, '');
    assert.deepStrictEqual(r.artistIds, []);
    assert.strictEqual(r.label, '');
    assert.strictEqual(r.trackCount, 0);
    assert.strictEqual(b.mb.mapRelease(null), null);
    assert.strictEqual(b.mb.mapRelease({}), null, 'payload without an id is unusable');
  });
});
