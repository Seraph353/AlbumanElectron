'use strict';
// MusicBrainz album metadata — release search + lookup mapped onto the
// app's tag vocabulary (§5.1 feature). Reuses the art chain's MusicBrainz
// access pattern: same User-Agent, timeouts, and the 1 req/s politeness
// sleep between the search and the release lookup.
const { log } = require('./util');
const { httpGet } = require('./art');

const MB = 'https://musicbrainz.org/ws/2';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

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
    const res = await httpGet(`${MB}/release?query=${encodeURIComponent(q)}&fmt=json&limit=5`);
    if (!res.ok) return { ok: false, error: `musicbrainz search failed (${res.status})` };
    const j = await res.json();
    const releases = [...((j && j.releases) || [])].sort((a, b) => ((b.score | 0) - (a.score | 0)));
    if (!releases.length || !releases[0].id) return { ok: false, error: 'no matching release' };
    const best = releases[0];
    await sleep(1000); // MB rate limit: max 1 req/s
    const detail = await httpGet(`${MB}/release/${best.id}?inc=recordings+artist-credits+labels+release-groups&fmt=json`);
    if (!detail.ok) return { ok: false, error: `musicbrainz lookup failed (${detail.status})` };
    const mapped = mapRelease(await detail.json());
    if (!mapped) return { ok: false, error: 'unusable release payload' };
    return { ok: true, score: best.score | 0, release: mapped };
  } catch (e) {
    log('Albuman.MB', 'warn', `album metadata failed: ${e.message}`);
    return { ok: false, error: String((e && e.message) || e) };
  }
}

module.exports = { fetchAlbumMetadata, mapRelease };
