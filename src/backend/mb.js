'use strict';
// MusicBrainz album metadata — release search + lookup mapped onto the
// app's tag vocabulary (§5.1 feature). Reuses the art chain's MusicBrainz
// access pattern: same User-Agent, timeouts, and the 1 req/s politeness
// sleep between the search and the release lookup.
const { log, appdataBase } = require('./util');
const fs = require('fs');
const path = require('path');
const { cachedJson } = require('./http');

const MB = 'https://musicbrainz.org/ws/2';

// Pure mapping from a MusicBrainz release lookup
// (/release/{id}?inc=recordings+artist-credits+labels+release-groups&fmt=json)
// to the fields the tag editor understands. Exported for tests.
function mapRelease(j) {
  if (!j || !j.id) return null;
  const ac = j['artist-credit'] || [];
  const albumartist = ac
    .map(seg => `${seg.name || (seg.artist && seg.artist.name) || ''}${seg.joinphrase || ''}`)
    .join('').trim();
  const artistIds = [...new Set(ac.map(seg => seg.artist && seg.artist.id).filter(Boolean))];
  const labelInfo = (j['label-info'] || []).find(l => l.label && l.label.name);
  const rg = j['release-group'] || {};
  const media = (j.media || []).map(m => ({
    disc: m.position || 1,
    format: m.format || '',
    tracks: (m.tracks || []).map(t => ({
      position: t.position || null,
      title: t.title || (t.recording && t.recording.title) || '',
      recordingId: (t.recording && t.recording.id) || t.id || null,
      lengthMs: t.length || (t.recording && t.recording.length) || null,
    })),
  }));
  return {
    id: j.id,
    title: j.title || '',
    albumartist,
    artistIds,
    date: j.date || rg['first-release-date'] || '',
    country: j.country || '',
    label: labelInfo && labelInfo.label ? labelInfo.label.name : '',
    catalogNumber: labelInfo ? (labelInfo['catalog-number'] || '') : '',
    releaseGroupId: rg.id || null,
    firstReleaseDate: rg['first-release-date'] || '',
    media,
    trackCount: media.reduce((n, m) => n + m.tracks.length, 0),
  };
}

async function fetchAlbumMetadata(artist, album) {
  try {
    const q = `"${album}" AND artist:"${artist}"`;
    const search = await cachedJson(`${MB}/release?query=${encodeURIComponent(q)}&fmt=json&limit=5`);
    if (search.res) return { ok: false, error: `musicbrainz search failed (${search.res.status})` };
    const releases = [...((search.json && search.json.releases) || [])].sort((a, b) => ((b.score | 0) - (a.score | 0)));
    if (!releases.length || !releases[0].id) return { ok: false, error: 'no matching release' };
    const best = releases[0];
    // Per-host rate limiting (1 req/s for musicbrainz.org) lives in the
    // shared http wrapper; the lookup result is cached for a day.
    const detail = await cachedJson(`${MB}/release/${best.id}?inc=recordings+artist-credits+labels+release-groups&fmt=json`);
    if (detail.res) return { ok: false, error: `musicbrainz lookup failed (${detail.res.status})` };
    const mapped = mapRelease(detail.json);
    if (!mapped) return { ok: false, error: 'unusable release payload' };
    return { ok: true, score: best.score | 0, release: mapped };
  } catch (e) {
    log('Albuman.MB', 'warn', `album metadata failed: ${e.message}`);
    return { ok: false, error: String((e && e.message) || e) };
  }
}

// ---- candidate review (C09, port of moodalike's ranked matching) ----
// Ranked release search for the review modal: several candidates with
// score and evidence instead of only the top hit. The locally accepted
// mapping (if any) is surfaced as the pre-selected candidate.
function mapReleaseSummary(j) {
  if (!j || !j.id) return null;
  const ac = j['artist-credit'] || [];
  const albumartist = ac
    .map(seg => `${seg.name || (seg.artist && seg.artist.name) || ''}${seg.joinphrase || ''}`)
    .join('').trim();
  return {
    id: j.id,
    score: j.score | 0,
    title: j.title || '',
    albumartist,
    date: j.date || '',
    country: j.country || '',
    trackCount: j['track-count'] != null ? j['track-count'] : null,
    releaseGroupId: (j['release-group'] && j['release-group'].id) || null,
  };
}
async function searchReleases(artist, album, limit = 10) {
  try {
    const q = `"${album}" AND artist:"${artist}"`;
    const search = await cachedJson(`${MB}/release?query=${encodeURIComponent(q)}&fmt=json&limit=${limit}`);
    if (search.res) return { ok: false, error: `musicbrainz search failed (${search.res.status})`, candidates: [], accepted: null };
    const candidates = [...((search.json && search.json.releases) || [])]
      .map(mapReleaseSummary).filter(Boolean)
      .sort((a, b) => b.score - a.score);
    return { ok: true, candidates, accepted: acceptedMapping(artist, album) };
  } catch (e) {
    log('Albuman.MB', 'warn', `release search failed: ${e.message}`);
    return { ok: false, error: String((e && e.message) || e), candidates: [], accepted: null };
  }
}
async function fetchReleaseById(id) {
  try {
    const detail = await cachedJson(`${MB}/release/${id}?inc=recordings+artist-credits+labels+release-groups&fmt=json`);
    if (detail.res) return { ok: false, error: `musicbrainz lookup failed (${detail.res.status})` };
    const mapped = mapRelease(detail.json);
    if (!mapped) return { ok: false, error: 'unusable release payload' };
    return { ok: true, release: mapped };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

// ---- accepted mappings ("remembered" corrections) ----
// JSON store, not a database: artist|album → release id the user picked
// from the candidate review. Next time the same album is matched, the
// remembered release is pre-selected.
function mappingsPath() { return path.join(appdataBase(), 'mb_mappings.json'); }
function readMappings() {
  try {
    const d = JSON.parse(fs.readFileSync(mappingsPath(), 'utf8'));
    if (d && typeof d === 'object' && d.mappings && typeof d.mappings === 'object') return d;
  } catch {}
  return { mappings: {} };
}
function mappingKey(artist, album) {
  return `${String(artist || '').trim().toLowerCase()}|${String(album || '').trim().toLowerCase()}`;
}
function acceptedMapping(artist, album) {
  const e = readMappings().mappings[mappingKey(artist, album)];
  return e ? { releaseId: e.releaseId, ts: e.ts } : null;
}
function rememberMapping(artist, album, releaseId) {
  if (!artist || !album || !releaseId) return false;
  const d = readMappings();
  d.mappings[mappingKey(artist, album)] = { releaseId: String(releaseId), ts: Date.now() };
  try { fs.writeFileSync(mappingsPath(), JSON.stringify(d, null, 2), 'utf8'); return true; }
  catch (e) { log('Albuman.MB', 'warn', `mapping save failed: ${e.message}`); return false; }
}

module.exports = {
  fetchAlbumMetadata, mapRelease, mapReleaseSummary,
  searchReleases, fetchReleaseById, acceptedMapping, rememberMapping,
};
