'use strict';
// Tests for the CSV/TXT exports (C21): builders, BOM, CSV quoting and
// the tracklist scope. XDG_CONFIG_HOME redirected to a temp dir.
const { describe, it, before, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.XDG_CONFIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-exp-'));
const x = require('../src/backend/export');

describe('csv builder (C21)', () => {
  it('quotes values containing commas, quotes and newlines', () => {
    assert.strictEqual(x.csvEscape('plain'), 'plain');
    assert.strictEqual(x.csvEscape('a,b'), '"a,b"');
    assert.strictEqual(x.csvEscape('say "hi"'), '"say ""hi"""');
    assert.strictEqual(x.csvEscape('line1\nline2'), '"line1\nline2"');
  });

  it('writes a BOM and CRLF rows', () => {
    const csv = x.toCsv(['a', 'b'], [['1', '2'], ['3', '4']]);
    assert.ok(csv.startsWith('\uFEFF'));
    assert.ok(csv.endsWith('\r\n'));
    assert.deepStrictEqual(csv.slice(1).split('\r\n'), ['a,b', '1,2', '3,4', '']);
  });
});

describe('issues exports', () => {
  const issues = {
    tracks: [
      { path: '/m/A/AL/01.mp3', title: 'Song, "live"', album: 'AL', artist: 'A', issues: ['missing_lrc', 'no_embedded_art'] },
    ],
    albums: [{ artist: 'A', album: 'AL', folder: '/m/A/AL', issue: 'missing_album_art' }],
    artists: [{ artist: 'A', folder: '/m/A', issue: 'missing_artist_art' }],
    counts: { tracks: 1, albums: 1, artists: 1, by_kind: { missing_lrc: 1, missing_album_art: 1, missing_artist_art: 1 } },
  };

  it('csv has one row per issue entry with quoting', () => {
    const csv = x.issuesCsv(issues);
    assert.ok(csv.startsWith('\uFEFF'));
    assert.ok(csv.includes('"Song, ""live"""'));
    assert.ok(csv.includes('track,/m/A/AL/01.mp3'));
    assert.ok(csv.includes('album,/m/A/AL'));
    assert.ok(csv.includes('artist,/m/A'));
  });

  it('txt has readable sections and counts', () => {
    const txt = x.issuesTxt(issues);
    assert.match(txt, /1 track\(s\), 1 album\(s\), 1 artist\(s\)/);
    assert.match(txt, /Tracks:/);
    assert.match(txt, /Albums:/);
    assert.match(txt, /Artists:/);
    assert.match(txt, /missing_lrc/);
  });
});

describe('tracklist exports', () => {
  let model;
  beforeEach(() => {
    model = [{
      name: 'A', folder: '/m/A', art_file: null,
      albums: [
        {
          name: 'AL', folder: '/m/A/AL', artist: 'A', art_file: null,
          tracks: [
            { path: '/m/A/AL/01.mp3', title: 'One', index_num: 1, disc: 1, duration: 201, lrc_path: '/m/A/AL/01.lrc', lrc_synced: true, instrumental: false },
            { path: '/m/A/AL/CD2/02.mp3', title: 'Two', index_num: 2, disc: 2, duration: 65, lrc_path: null, lrc_synced: null, instrumental: true },
          ],
        },
        { name: 'Other', folder: '/m/A/Other', artist: 'A', art_file: null, tracks: [{ path: '/m/A/Other/01.mp3', title: 'X', index_num: 1, disc: null, duration: null, lrc_path: null, lrc_synced: null, instrumental: false }] },
      ],
    }];
  });

  it('csv covers every track with disc/duration/lrc columns', () => {
    const csv = x.tracklistCsv(model, null);
    const lines = csv.slice(1).trim().split('\r\n');
    assert.strictEqual(lines.length, 4); // header + 3 tracks
    assert.ok(lines[1].includes('A,AL,1,1,One,3:21,/m/A/AL/01.lrc,synced'));
    assert.ok(lines[2].includes('A,AL,2,2,Two,1:05,,,instrumental'));
  });

  it('txt groups by album and marks instrumental/plain', () => {
    const txt = x.tracklistTxt(model, null);
    assert.match(txt, /A — AL/);
    assert.match(txt, /01 One \[3:21\]/);
    assert.match(txt, /d2 02 Two \[1:05\] \(instrumental\)/);
    assert.match(txt, /A — Other/);
  });

  it('scope filters by artist and album', () => {
    const rows = x.trackRows(model, { artist: 'A', album: 'AL' });
    assert.strictEqual(rows.length, 2);
    assert.strictEqual(x.trackRows(model, { artist: 'Nope' }).length, 0);
  });
});
