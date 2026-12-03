'use strict';
// Persistent library issue lists (C05) — port of LyricMan's per-root
// missing lyrics/art/embed lists. Derived from the scanned model (never
// a second scanner), persisted per library root, and recomputed after
// fixes so completed actions drop out without a full rescan. .lrc paths
// come from the scan model only (lrc_path / lrc_pathFor — B10).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { appdataBase, log } = require('./util');
const tags = require('./tags');

const ISSUES_VERSION = 1;

function issuesPath(root) {
  const h = crypto.createHash('sha1').update(String(root)).digest('hex').slice(16);
  return path.join(appdataBase(), `issues-${h}.json`);
}
function loadIssues(root) {
  try {
    const d = JSON.parse(fs.readFileSync(issuesPath(root), 'utf8'));
    if (d && d.issues_version === ISSUES_VERSION && typeof d.root === 'string') return d;
  } catch {}
  return null;
}
function saveIssues(root, issues) {
  const payload = { root: String(root), issues_version: ISSUES_VERSION, ts: Date.now(), issues };
  try { fs.writeFileSync(issuesPath(root), JSON.stringify(payload), 'utf8'); } catch (e) {
    log('Albuman.Issues', 'warn', `issues save failed: ${e.message}`);
  }
  return payload;
}

// Compute the issue lists from the current model. Read-only over the
// model; the only filesystem checks are art-file existence.
function computeIssues(root, artists) {
  const trackIssues = [];
  const albumIssues = [];
  const artistIssues = [];
  for (const a of (artists || [])) {
    if (!a.art_file || !fileExists(a.art_file)) {
      artistIssues.push({ artist: a.name, folder: a.folder, issue: 'missing_artist_art' });
    }
    for (const b of (a.albums || [])) {
      if (!b.art_file || !fileExists(b.art_file)) {
        albumIssues.push({ artist: a.name, album: b.name, folder: b.folder, issue: 'missing_album_art' });
      }
      for (const t of (b.tracks || [])) {
        const issues = trackIssueList(t);
        if (issues.length) {
          trackIssues.push({
            path: t.path, title: t.title, album: b.name, artist: a.name, issues,
          });
        }
      }
    }
  }
  return {
    tracks: trackIssues,
    albums: albumIssues,
    artists: artistIssues,
    counts: {
      tracks: trackIssues.length,
      albums: albumIssues.length,
      artists: artistIssues.length,
      by_kind: countKinds(trackIssues, albumIssues, artistIssues),
    },
  };
}
function fileExists(p) {
  try { return fs.statSync(String(p)).isFile(); } catch { return false; }
}
function trackIssueList(t) {
  const out = [];
  const info = t.tags;
  if (!info || !info.backend) {
    out.push('untaggable');
    return out;
  }
  if (tags.tagMissing(info).length) out.push('incomplete_tags');
  if (!t.instrumental) {
    if (!t.lrc_path || !fileExists(t.lrc_path)) out.push('missing_lrc');
    else if (t.lrc_synced === false) out.push('lrc_unsynced');
  }
  if (info.backend !== 'mp4' && !(info.pictures || []).length) out.push('no_embedded_art');
  return out;
}
function countKinds(tracks, albums, artists) {
  const kinds = {};
  for (const t of tracks) for (const k of t.issues) kinds[k] = (kinds[k] || 0) + 1;
  for (const a of albums) kinds[a.issue] = (kinds[a.issue] || 0) + 1;
  for (const a of artists) kinds[a.issue] = (kinds[a.issue] || 0) + 1;
  return kinds;
}

module.exports = { ISSUES_VERSION, issuesPath, loadIssues, saveIssues, computeIssues, trackIssueList };
