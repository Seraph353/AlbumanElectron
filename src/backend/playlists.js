'use strict';
// Per-root playlists (phase 4). One file per library root in the config
// dir — playlists-<sha1(root)>.json, the same idiom as the scan and FLAC
// caches (Q8): switching roots switches the visible lists, every root's
// playlists survive restarts. The module owns its file completely: the
// renderer passes the root plus data, never a file path, so the
// playlists:* channels need no trust rules. Track entries are plain refs
// { path, title, artist, album, duration } built from the scan model —
// paths are re-validated at play time by the media protocol.
//
// Editing is a manager-mode surface; the player shell only reads and
// plays (mode separation, owner rule).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const util = require('./util');

const MAX_PLAYLISTS = 200;
const MAX_TRACKS = 2000;

function playlistPath(root) {
  const h = crypto.createHash('sha1').update(String(root)).digest('hex').slice(0, 16);
  return path.join(util.appdataBase(), `playlists-${h}.json`);
}

// Shape-check one track ref; strips anything but the known fields.
function trackRef(t) {
  if (!t || typeof t !== 'object' || typeof t.path !== 'string' || !t.path.startsWith('/')) {
    throw new Error('bad playlist track');
  }
  const str = (v) => (typeof v === 'string' ? v : '');
  return {
    path: t.path,
    title: str(t.title),
    artist: str(t.artist),
    album: str(t.album),
    duration: Number.isFinite(t.duration) ? t.duration : 0,
  };
}

function validName(name) {
  const n = String(name == null ? '' : name).trim();
  if (!n || n.length > 120) throw new Error('playlist name must be 1–120 characters');
  return n;
}

function loadAll(root) {
  try {
    const d = JSON.parse(fs.readFileSync(playlistPath(root), 'utf8'));
    if (d && Array.isArray(d.playlists)) {
      // tolerate junk rows: keep only well-shaped playlists
      return d.playlists.filter((p) => p && typeof p === 'object'
        && typeof p.id === 'string' && typeof p.name === 'string'
        && Array.isArray(p.tracks)).map((p) => ({ ...p, tracks: p.tracks.map(trackRef) }));
    }
  } catch {}
  return [];
}

function saveAll(root, playlists) {
  const p = playlistPath(root);
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ playlists }), 'utf8');
  fs.renameSync(tmp, p);
}

function find(list, id) {
  const pl = list.find((p) => p.id === String(id));
  if (!pl) throw new Error('no such playlist');
  return pl;
}

function listPlaylists(root) {
  return loadAll(root);
}

function createPlaylist(root, name) {
  const n = validName(name);
  const list = loadAll(root);
  if (list.length >= MAX_PLAYLISTS) throw new Error(`too many playlists (max ${MAX_PLAYLISTS})`);
  if (list.some((p) => p.name.toLowerCase() === n.toLowerCase())) {
    throw new Error(`a playlist named "${n}" already exists`);
  }
  const pl = {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    name: n,
    created: Date.now(),
    tracks: [],
  };
  list.push(pl);
  saveAll(root, list);
  return pl;
}

function deletePlaylist(root, id) {
  const list = loadAll(root);
  find(list, id);
  saveAll(root, list.filter((p) => p.id !== String(id)));
  return true;
}

function renamePlaylist(root, id, name) {
  const n = validName(name);
  const list = loadAll(root);
  const pl = find(list, id);
  if (list.some((p) => p !== pl && p.name.toLowerCase() === n.toLowerCase())) {
    throw new Error(`a playlist named "${n}" already exists`);
  }
  pl.name = n;
  saveAll(root, list);
  return pl;
}

// Replace a playlist's track list wholesale (add/remove/reorder all go
// through this one validated path). Duplicate paths are allowed (a track
// can appear twice in a playlist).
function setPlaylistTracks(root, id, tracks) {
  if (!Array.isArray(tracks) || tracks.length > MAX_TRACKS) {
    throw new Error(`playlist tracks must be an array of up to ${MAX_TRACKS}`);
  }
  const list = loadAll(root);
  const pl = find(list, id);
  pl.tracks = tracks.map(trackRef);
  saveAll(root, list);
  return pl;
}

// M3U export text (EXTM3U with track metadata). The write itself goes
// through the existing dialog-path-only export:write channel — same as
// the CSV/TXT exports (C21); this module only produces the text.
function m3uText(root, id) {
  const pl = find(loadAll(root), id);
  const lines = ['#EXTM3U'];
  for (const t of pl.tracks) {
    const len = Number.isFinite(t.duration) && t.duration > 0 ? Math.round(t.duration) : -1;
    lines.push(`#EXTINF:${len},${t.artist ? t.artist + ' - ' : ''}${t.title || path.basename(t.path)}`);
    lines.push(t.path);
  }
  return lines.join('\n') + '\n';
}

module.exports = {
  listPlaylists, createPlaylist, deletePlaylist, renamePlaylist,
  setPlaylistTracks, m3uText, playlistPath,
  MAX_PLAYLISTS, MAX_TRACKS,
};
