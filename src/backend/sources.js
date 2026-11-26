'use strict';
// Source registry — port of albuman/sources.py
const { loadSettings } = require('./util');

const LYRICS_SOURCES = [
  ['lrclib', 'LRCLib (synced + text)'],
  ['genius', 'Genius (scraped lyrics)'],
];
const ALBUM_ART_SOURCES = [
  ['musicbrainz', 'MusicBrainz / Cover Art Archive'],
  ['itunes', 'iTunes'],
  ['lastfm', 'Last.fm'],
  ['bandcamp', 'Bandcamp'],
];
const ARTIST_ART_SOURCES = [
  ['wikipedia', 'Wikipedia / Wikimedia'],
  ['bandcamp', 'Bandcamp'],
  ['itunes', 'iTunes'],
  ['deezer', 'Deezer'],
  ['lastfm', 'Last.fm'],
];
const CATEGORY_KEYS = {
  lyrics_sources: LYRICS_SOURCES.map(s => s[0]),
  album_art_sources: ALBUM_ART_SOURCES.map(s => s[0]),
  artist_art_sources: ARTIST_ART_SOURCES.map(s => s[0]),
};
const CATEGORY_LABELS = {
  lyrics_sources: 'Lyrics',
  album_art_sources: 'Album art',
  artist_art_sources: 'Artist art',
};
const BUILTIN_LABEL = {};
for (const items of [LYRICS_SOURCES, ALBUM_ART_SOURCES, ARTIST_ART_SOURCES])
  for (const [sid, label] of items) BUILTIN_LABEL[sid] = label;

const CUSTOM_TYPES = {
  lyrics_lrclib: { category: 'lyrics_sources', label: 'LRCLib-compatible API', url_label: 'Base URL of an LRCLib-compatible server', url_field: 'base_url' },
  image_template: { category: 'image', label: 'Image URL template', url_label: 'Template URL using {artist} and {album} (URL-encoded)', url_field: 'template' },
};

function categoryLabel(kind) { return CATEGORY_LABELS[kind] || kind; }

function sourceIds(kind) {
  const val = loadSettings()[kind];
  if (!Array.isArray(val) || val.length === 0) return [...(CATEGORY_KEYS[kind] || [])];
  return [...val];
}

function customSources() {
  const val = loadSettings()['custom_sources'];
  return Array.isArray(val) ? [...val] : [];
}

function customById() {
  const out = {};
  for (const c of customSources()) {
    if (c && typeof c === 'object' && c.id && c.type) out[c.id] = c;
  }
  return out;
}

function labelFor(sid) {
  if (BUILTIN_LABEL[sid]) return BUILTIN_LABEL[sid];
  if (typeof sid === 'string' && sid.startsWith('custom:')) {
    const c = customById()[sid.slice(7)];
    if (c) return c.name || c.type || 'custom';
  }
  return sid;
}

function resolveSources(kind) {
  const custom = customById();
  const specs = [];
  for (const sid of sourceIds(kind)) {
    if (BUILTIN_LABEL[sid]) { specs.push({ id: sid, type: sid }); continue; }
    if (typeof sid === 'string' && sid.startsWith('custom:')) {
      const c = custom[sid.slice(7)];
      if (!c) continue;
      const spec = { id: sid, type: c.type, name: labelFor(sid) };
      const field = (CUSTOM_TYPES[c.type] || {}).url_field;
      if (field) spec[field] = c[field];
      specs.push(spec);
    }
  }
  return specs;
}

// Everything the Settings source manager needs in one call (Q9): the
// built-in lists (id + human label, default order), the user's custom
// sources (malformed entries dropped) and the custom types the UI can
// create. Read-only; the UI commits through settings:merge.
function catalog() {
  const builtin = {
    lyrics_sources: LYRICS_SOURCES.map(([id, label]) => ({ id, label })),
    album_art_sources: ALBUM_ART_SOURCES.map(([id, label]) => ({ id, label })),
    artist_art_sources: ARTIST_ART_SOURCES.map(([id, label]) => ({ id, label })),
  };
  const custom = customSources()
    .filter(c => c && typeof c === 'object' && c.id && c.type)
    .map(c => ({ ...c }));
  return { builtin, custom, types: CUSTOM_TYPES };
}

module.exports = {
  LYRICS_SOURCES, ALBUM_ART_SOURCES, ARTIST_ART_SOURCES,
  CATEGORY_KEYS, CUSTOM_TYPES,
  categoryLabel, sourceIds, customSources, labelFor, resolveSources, catalog,
};
