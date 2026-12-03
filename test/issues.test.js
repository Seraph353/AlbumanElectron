'use strict';
// Tests for the persistent issue lists (C05): per-root derivation from
// the model, persistence, and the exact issue kinds. XDG_CONFIG_HOME
// redirected to a temp dir.
const { describe, it, before, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.XDG_CONFIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-iss-'));
const b = require('../src/backend');
const issues = b.issues;

let root;
function model() {
  return [{
    name: 'A', folder: path.join(root, 'A'), art_file: null,
    albums: [{
      name: 'AL', folder: path.join(root, 'A', 'AL'), artist: 'A', art_file: path.join(root, 'A', 'AL', 'cover.jpg'),
      tracks: [
        { path: path.join(root, 'A', 'AL', '01.mp3'), title: 'T1', instrumental: false, lrc_path: null, lrc_synced: null, tags: b.tags.makeTagInfo('01.mp3', 'id3', { title: ['T1'], artist: ['A'], tracknumber: ['1'], album: ['AL'], albumartist: ['A'], date: ['2001'] }, [{ type: 3, mime: 'image/jpeg' }], null, false, 100, null) },
        { path: path.join(root, 'A', 'AL', '02.mp3'), title: 'T2', instrumental: false, lrc_path: path.join(root, 'A', 'AL', '02.lrc'), lrc_synced: false, tags: b.tags.makeTagInfo('02.mp3', 'id3', { title: ['T2'], artist: ['A'], tracknumber: ['2'], album: ['AL'], albumartist: ['A'], date: ['2001'] }, [], null, false, 100, null) },
        { path: path.join(root, 'A', 'AL', '03.mp3'), title: 'T3', instrumental: true, lrc_path: null, lrc_synced: null, tags: b.tags.makeTagInfo('03.mp3', 'id3', { title: ['T3'], artist: ['A'], tracknumber: ['3'], album: ['AL'], albumartist: ['A'], date: ['2001'] }, [], null, false, 100, null) },
        { path: path.join(root, 'A', 'AL', '04.mp3'), title: 'T4', instrumental: false, lrc_path: path.join(root, 'A', 'AL', '04.lrc'), lrc_synced: true, tags: null },
      ],
    }],
  }];
}
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-isslib-')); });

describe('computeIssues (C05)', () => {
  it('derives the exact issue kinds from the model', () => {
    const r = issues.computeIssues(root, model());
    // cover.jpg does not exist on disk → missing_album_art; artist has no art
    const track0 = r.tracks.find(t => t.title === 'T1');
    assert.deepStrictEqual(track0.issues, ['missing_lrc']);
    const track1 = r.tracks.find(t => t.title === 'T2');
    assert.deepStrictEqual(track1.issues, ['missing_lrc', 'no_embedded_art'],
      '02.lrc does not exist on disk in this fixture — it counts as missing, not unsynced');
    const track2 = r.tracks.find(t => t.title === 'T3');
    assert.deepStrictEqual(track2.issues, ['no_embedded_art'], 'instrumental skips lrc checks');
    const track3 = r.tracks.find(t => t.title === 'T4');
    assert.deepStrictEqual(track3.issues, ['untaggable']);
    assert.strictEqual(r.albums.length, 1);
    assert.strictEqual(r.albums[0].issue, 'missing_album_art');
    assert.strictEqual(r.artists.length, 1);
    assert.strictEqual(r.artists[0].issue, 'missing_artist_art');
    assert.strictEqual(r.counts.by_kind.missing_lrc, 2, 'T1 has no sidecar; T2 points at one that is not on disk');
    assert.strictEqual(r.counts.by_kind.untaggable, 1);
  });

  it('persists per root and reloads', () => {
    issues.saveIssues(root, issues.computeIssues(root, model()));
    const loaded = issues.loadIssues(root);
    assert.ok(loaded, 'persisted payload loads');
    assert.strictEqual(loaded.root, root);
    assert.strictEqual(loaded.issues.counts.tracks, 4);
    assert.ok(issues.issuesPath(root).includes('issues-'), 'per-root file name');
    assert.strictEqual(issues.loadIssues('/some/other/root'), null, 'other root misses');
  });

  it('a fixed track drops out on recompute without a rescan', () => {
    const m = model();
    issues.saveIssues(root, issues.computeIssues(root, m));
    // the fix: lyrics sidecar lands and the model is refreshed in place
    const t = m[0].albums[0].tracks[0];
    fs.mkdirSync(path.join(root, 'A', 'AL'), { recursive: true });
    fs.writeFileSync(path.join(root, 'A', 'AL', '01.lrc'), '[00:01.00]hi');
    t.lrc_path = path.join(root, 'A', 'AL', '01.lrc');
    t.lrc_synced = true;
    const r2 = issues.computeIssues(root, m);
    assert.strictEqual(r2.tracks.find(x => x.title === 'T1'), undefined, 'fully fixed track drops out of the list');
  });
});
