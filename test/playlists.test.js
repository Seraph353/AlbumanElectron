'use strict';
// Unit tests for per-root playlists (src/backend/playlists.js).
// Redirects XDG_CONFIG_HOME into a temp dir before requiring (repo rule).
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const os = require('os');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-playlists-'));
process.env.XDG_CONFIG_HOME = tmp;

const playlists = require('../src/backend/playlists');

const ROOT_A = '/music/a';
const ROOT_B = '/music/b';
const T = (n) => ({ path: `/music/a/Art/Alb/${String(n).padStart(2, '0')}.flac`, title: `T${n}`, artist: 'Art', album: 'Alb', duration: n * 10 });

describe('playlists per-root store', () => {
  beforeEach(() => {
    fs.rmSync(path.join(tmp, 'albuman'), { recursive: true, force: true });
  });

  it('starts empty and creates named playlists', () => {
    assert.deepStrictEqual(playlists.listPlaylists(ROOT_A), []);
    const pl = playlists.createPlaylist(ROOT_A, 'Road trip');
    assert.strictEqual(pl.name, 'Road trip');
    assert.strictEqual(pl.tracks.length, 0);
    assert.strictEqual(playlists.listPlaylists(ROOT_A).length, 1);
  });

  it('keeps roots independent (per-root file, Q8 idiom)', () => {
    playlists.createPlaylist(ROOT_A, 'Root A list');
    playlists.createPlaylist(ROOT_B, 'Root B list');
    assert.deepStrictEqual(playlists.listPlaylists(ROOT_A).map(p => p.name), ['Root A list']);
    assert.deepStrictEqual(playlists.listPlaylists(ROOT_B).map(p => p.name), ['Root B list']);
    assert.ok(fs.existsSync(playlists.playlistPath(ROOT_A)));
    assert.notStrictEqual(playlists.playlistPath(ROOT_A), playlists.playlistPath(ROOT_B));
  });

  it('persists across reloads', () => {
    playlists.createPlaylist(ROOT_A, 'Durable');
    assert.strictEqual(playlists.listPlaylists(ROOT_A)[0].name, 'Durable');
  });

  it('validates names and rejects duplicates case-insensitively', () => {
    assert.throws(() => playlists.createPlaylist(ROOT_A, ''), /1–120/);
    assert.throws(() => playlists.createPlaylist(ROOT_A, '   '), /1–120/);
    assert.throws(() => playlists.createPlaylist(ROOT_A, 'x'.repeat(121)), /1–120/);
    playlists.createPlaylist(ROOT_A, 'Mix');
    assert.throws(() => playlists.createPlaylist(ROOT_A, 'mix'), /already exists/);
    assert.throws(() => playlists.createPlaylist(ROOT_A, 'MIX '), /already exists/);
  });

  it('setTracks validates and strips track refs; duplicates allowed', () => {
    const pl = playlists.createPlaylist(ROOT_A, 'Trimmed');
    playlists.setPlaylistTracks(ROOT_A, pl.id, [T(1), T(2), T(1)]);
    const stored = playlists.listPlaylists(ROOT_A)[0];
    assert.strictEqual(stored.tracks.length, 3);
    assert.deepStrictEqual(stored.tracks[0], T(1));
    // junk fields are stripped, paths must be absolute
    assert.throws(() => playlists.setPlaylistTracks(ROOT_A, pl.id, [{ path: 'relative.flac' }]), /bad playlist track/);
    assert.throws(() => playlists.setPlaylistTracks(ROOT_A, pl.id, [{ title: 'no path' }]), /bad playlist track/);
    assert.throws(() => playlists.setPlaylistTracks(ROOT_A, pl.id, 'junk'), /array/);
    const big = Array.from({ length: playlists.MAX_TRACKS + 1 }, () => T(1));
    assert.throws(() => playlists.setPlaylistTracks(ROOT_A, pl.id, big), /up to/);
    assert.throws(() => playlists.setPlaylistTracks(ROOT_A, 'nope', []), /no such playlist/);
  });

  it('rename works and rejects collisions', () => {
    const a = playlists.createPlaylist(ROOT_A, 'One');
    const b = playlists.createPlaylist(ROOT_A, 'Two');
    playlists.renamePlaylist(ROOT_A, a.id, 'Uno');
    assert.deepStrictEqual(playlists.listPlaylists(ROOT_A).map(p => p.name), ['Uno', 'Two']);
    assert.throws(() => playlists.renamePlaylist(ROOT_A, b.id, 'uno'), /already exists/);
    assert.throws(() => playlists.renamePlaylist(ROOT_A, 'missing', 'x'), /no such playlist/);
  });

  it('delete removes the playlist', () => {
    const a = playlists.createPlaylist(ROOT_A, 'Gone');
    playlists.setPlaylistTracks(ROOT_A, a.id, [T(1)]);
    playlists.deletePlaylist(ROOT_A, a.id);
    assert.deepStrictEqual(playlists.listPlaylists(ROOT_A), []);
    assert.throws(() => playlists.deletePlaylist(ROOT_A, a.id), /no such playlist/);
  });

  it('m3u text is EXTM3U with metadata and paths', () => {
    const pl = playlists.createPlaylist(ROOT_A, 'Export');
    playlists.setPlaylistTracks(ROOT_A, pl.id, [T(1), T(2)]);
    const text = playlists.m3uText(ROOT_A, pl.id);
    const lines = text.split('\n');
    assert.strictEqual(lines[0], '#EXTM3U');
    assert.strictEqual(lines[1], '#EXTINF:10,Art - T1');
    assert.strictEqual(lines[2], T(1).path);
    assert.strictEqual(lines[3], '#EXTINF:20,Art - T2');
    assert.strictEqual(lines[4], T(2).path);
    assert.ok(text.endsWith('\n'));
  });

  it('tolerates a corrupt store file (returns empty)', () => {
    fs.mkdirSync(path.join(tmp, 'albuman'), { recursive: true });
    fs.writeFileSync(playlists.playlistPath(ROOT_A), '{junk', 'utf8');
    assert.deepStrictEqual(playlists.listPlaylists(ROOT_A), []);
    // and a subsequent save recovers the file
    playlists.createPlaylist(ROOT_A, 'Recovered');
    assert.strictEqual(playlists.listPlaylists(ROOT_A).length, 1);
  });
});
