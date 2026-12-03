'use strict';
// Album/artist art — port of albuman/art.py (BACKEND.md §7).
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { log } = require('./util');
const mm = require('./mm');
const sources = require('./sources');
const library = require('./library');

const UA = 'Albuman/1.0 (local music library maintenance tool)';
const TIMEOUT_MS = 20000;
const MB = 'https://musicbrainz.org/ws/2';
const CAA = 'https://coverartarchive.org';
const ITUNES = 'https://itunes.apple.com/search';
const DEEZER = 'https://api.deezer.com/search/artist';
const LASTFM = 'https://ws.audioscrobbler.com/2.0/';
const http = require('./http');

// Delegates to the shared wrapper (C10) — per-host rate limiting, 429/
// Retry-After retry and timeouts live there now.
async function httpGet(url, headers = {}, timeoutMs = TIMEOUT_MS) {
  return http.httpGet(url, { headers, timeoutMs });
}

// ---- image handling (no Pillow; magic bytes + ffmpeg conversion) ----
function sniffFormat(buf) {
  if (!buf || buf.length < 4) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'JPEG';
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'PNG';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'WEBP';
  if (buf.length >= 6 && (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a')) return 'GIF';
  return null;
}
function pngSize(buf) {
  try {
    if (sniffFormat(buf) !== 'PNG' || buf.length < 24) return null;
    return [buf.readUInt32BE(16), buf.readUInt32BE(20)];
  } catch { return null; }
}
function jpegSize(buf) {
  try {
    let i = 2;
    while (i + 3 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const m = buf[i + 1];
      if (m === 0xd8 || m === 0xd9 || (m >= 0xd0 && m <= 0xd7) || m === 0x01) { i += 2; continue; }
      if (i + 3 >= buf.length) break;
      const len = buf.readUInt16BE(i + 2);
      if (m >= 0xc0 && m <= 0xc3) {
        return [buf.readUInt16BE(i + 7), buf.readUInt16BE(i + 5)];
      }
      i += 2 + len;
    }
  } catch {}
  return null;
}
function validateImageBytes(data) {
  try {
    const fmt = sniffFormat(data);
    if (!fmt) return null;
    if (fmt === 'JPEG') { jpegSize(data); return 'JPEG'; }
    if (fmt === 'PNG') { pngSize(data); return 'PNG'; }
    return fmt; // WEBP/GIF convertible
  } catch { return null; }
}
function encodeImage(data) {
  const fmt = validateImageBytes(data);
  if (!fmt) throw new Error('invalid image');
  if (fmt === 'JPEG') return [Buffer.from(data), 'jpg'];
  if (fmt === 'PNG') return [Buffer.from(data), 'png'];
  // WEBP/GIF -> JPEG q92 via ffmpeg
  const os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-'));
  const tmpIn = path.join(dir, 'in.img');
  const tmpOut = path.join(dir, 'out.jpg');
  try {
    fs.writeFileSync(tmpIn, data);
    const r = spawnSync('ffmpeg', ['-v', 'error', '-nostdin', '-y', '-i', tmpIn, '-pix_fmt', 'yuvj420p', '-q:v', '2', tmpOut], { timeout: 30000 });
    if (r.error || r.status !== 0) throw new Error('convert failed');
    return [fs.readFileSync(tmpOut), 'jpg'];
  } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
}
function writeArtFile(folder, data, baseName, overwrite = true) {
  const [bytes, ext] = encodeImage(data);
  fs.mkdirSync(String(folder), { recursive: true });
  if (overwrite) {
    const names = (String(baseName).toLowerCase() === 'folder' ? library.ALBUM_ART_NAMES : library.ARTIST_ART_NAMES)
      .map(s => s.toLowerCase());
    try {
      for (const e of fs.readdirSync(String(folder), { withFileTypes: true })) {
        try {
          if (e.isFile() && names.includes(e.name.toLowerCase())) fs.unlinkSync(path.join(String(folder), e.name));
        } catch {}
      }
    } catch {}
  }
  const dest = path.join(String(folder), `${baseName}.${ext}`);
  fs.writeFileSync(dest, bytes);
  return dest;
}
async function downloadCandidate(url, source) {
  try {
    const res = await httpGet(url);
    if (res.status !== 200) return null;
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (!ct.startsWith('image/')) { log('Albuman.Art', 'warn', `${source}: non-image content-type ${ct}`); return null; }
    const ab = await res.arrayBuffer();
    const bytes = Buffer.from(ab);
    if (bytes.length > 8 * 1024 * 1024) { log('Albuman.Art', 'warn', `${source}: image too large (${bytes.length} bytes)`); return null; }
    if (!validateImageBytes(bytes)) { log('Albuman.Art', 'warn', `${source}: invalid image bytes`); return null; }
    return bytes;
  } catch (e) { log('Albuman.Art', 'warn', `${source} download failed: ${e.message}`); return null; }
}
function templateUrl(template, artist, album = '') {
  const t = String(template || '').trim();
  if (!t || !t.startsWith('http')) return null;
  const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  // safe="" equivalent: encodeURIComponent leaves A-Za-z0-9 - _ . ~ ; also encode / etc. encodeURIComponent already encodes /.
  // Additionally encode . _ - ~ ? encodeURIComponent leaves them; spec says nothing unescaped -> encode them too.
  const strict = (s) => enc(s).replace(/[.~_-]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return t.split('{artist}').join(strict(artist || '')).split('{album}').join(strict(album || ''));
}

// ---- candidates ----
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function mbCandidate(artist, album, preferSize = 600) {
  try {
    const q = `"${album}" AND artist:"${artist}"`;
    const rel = await httpGet(`${MB}/release?query=${encodeURIComponent(q)}&fmt=json&limit=5`);
    if (rel.ok) {
      const j = await rel.json();
      const releases = [...((j && j.releases) || [])].sort((a, b) => ((b.score | 0) - (a.score | 0)));
      await sleep(1000);
      for (const r of releases) {
        if (!r.id) continue;
        const sizeQ = preferSize ? `?size=${preferSize}` : '';
        const img = await httpGet(`${CAA}/release/${r.id}/front${sizeQ}`);
        if (img.status === 200 && (img.headers.get('content-type') || '').startsWith('image/')) {
          return [img.url || `${CAA}/release/${r.id}/front`, 'CAA:release'];
        }
      }
    }
    const rg = await httpGet(`${MB}/release-group?query=${encodeURIComponent(`"${album}" AND artist:"${artist}"`)}&fmt=json&limit=5`);
    await sleep(1000);
    if (rg.ok) {
      const j = await rg.json();
      const groups = [...((j && j['release-groups']) || [])].sort((a, b) => ((b.score | 0) - (a.score | 0)));
      for (const g of groups) {
        if (!g.id) continue;
        const sizeQ = preferSize ? `?size=${preferSize}` : '';
        const img = await httpGet(`${CAA}/release-group/${g.id}/front${sizeQ}`);
        if (img.status === 200 && (img.headers.get('content-type') || '').startsWith('image/')) {
          return [img.url || `${CAA}/release-group/${g.id}/front`, 'CAA:release-group'];
        }
      }
    }
  } catch (e) { log('Albuman.Art', 'warn', `musicbrainz failed: ${e.message}`); }
  return null;
}
async function itunesAlbumCandidate(artist, album) {
  try {
    const res = await httpGet(`${ITUNES}?term=${encodeURIComponent(`${artist} ${album}`)}&entity=album&limit=12`);
    if (!res.ok) return null;
    const j = await res.json();
    const wa = norm(artist), wb = norm(album);
    let best = null, bestScore = -1;
    for (const r of (j.results || [])) {
      if (!r.artworkUrl100) continue;
      const ra = norm(r.artistName || ''), rb = norm(r.collectionName || '');
      let s = 0;
      if (ra === wa) s += 2; else if (ra.includes(wa) || wa.includes(ra)) s += 1;
      if (rb === wb) s += 2; else if (rb.includes(wb) || wb.includes(rb)) s += 1;
      if (s >= 3 && s > bestScore) { bestScore = s; best = r; }
    }
    if (!best) return null;
    const url = String(best.artworkUrl100).replace(/\/\d+x\d+bb\./, '/1200x1200bb.');
    return [url, 'iTunes'];
  } catch (e) { log('Albuman.Art', 'warn', `itunes album failed: ${e.message}`); return null; }
}
function bandcampSlugs(artist) {
  let slug = String(artist || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  if (!slug) slug = String(artist || '').toLowerCase();
  if (slug.endsWith('music')) return [slug];
  return [slug, slug + 'music'];
}
async function bandcampAlbumCandidate(artist, album) {
  const want = norm(album);
  for (const slug of bandcampSlugs(artist)) {
    try {
      const res = await httpGet(`https://${slug}.bandcamp.com/music`);
      if (res.status !== 200) continue;
      const html = await res.text();
      const items = [...html.matchAll(/<li[^>]*music-grid-item[^>]*>([\s\S]*?)<\/li>/gi)].map(m => m[1]);
      for (const it of items) {
        const link = /\/album\/[^"'\s>]+/.exec(it);
        const titleM = /class="[^"]*title[^"]*"[^>]*>([\s\S]*?)<\//i.exec(it);
        const imgM = /<img[^>]+src="([^"]+)"/i.exec(it);
        if (!link || !titleM || !imgM) continue;
        const titleText = titleM[1].replace(/<[^>]+>/g, '').trim();
        if (norm(titleText) !== want && !norm(titleText).includes(want)) continue;
        let src = imgM[1].replace(/_\d+\.jpg$/, '_10.jpg');
        return [src, 'Bandcamp'];
      }
    } catch {}
  }
  return null;
}
async function lastfmAlbumCandidate(artist, album) {
  const key = (process.env.LASTFM_API_KEY || '').trim();
  if (!key) return null;
  try {
    const res = await httpGet(`${LASTFM}?method=album.getInfo&artist=${encodeURIComponent(artist)}&album=${encodeURIComponent(album)}&api_key=${encodeURIComponent(key)}&format=json`);
    if (!res.ok) return null;
    const j = await res.json();
    const imgs = (((j || {}).album || {}).image) || [];
    let last = null;
    for (const im of imgs) {
      const u = im['#text'];
      if (u) {
        last = u;
        if (im.size === 'mega' || im.size === 'extralarge') break;
      }
    }
    return last ? [last, 'Last.fm'] : null;
  } catch { return null; }
}
async function albumCandidates(artist, album, preferSize = 600, onlySource = null) {
  const out = [];
  for (const spec of sources.resolveSources('album_art_sources')) {
    // C14 per-item source choice: restrict to one source id when given
    if (onlySource && spec.id !== onlySource) continue;
    try {
      if (spec.type === 'musicbrainz') {
        const c = await mbCandidate(artist, album, preferSize);
        if (c) out.push({ url: c[0], source: c[1] });
      } else if (spec.type === 'itunes') {
        const c = await itunesAlbumCandidate(artist, album);
        if (c) out.push({ url: c[0], source: c[1] });
      } else if (spec.type === 'bandcamp') {
        const c = await bandcampAlbumCandidate(artist, album);
        if (c) out.push({ url: c[0], source: c[1] });
      } else if (spec.type === 'lastfm') {
        const c = await lastfmAlbumCandidate(artist, album);
        if (c) out.push({ url: c[0], source: c[1] });
      } else if (spec.type === 'image_template') {
        const u = templateUrl(spec.template, artist, album);
        if (u) out.push({ url: u, source: spec.name || 'Custom' });
      }
    } catch {}
  }
  return out;
}
async function artistCandidates(artist) {
  const out = [];
  for (const spec of sources.resolveSources('artist_art_sources')) {
    try {
      if (spec.type === 'wikipedia') {
        const c = await wikipediaCandidate(artist);
        if (c) out.push({ url: c[0], source: c[1] });
      } else if (spec.type === 'bandcamp') {
        const c = await bandcampArtistCandidate(artist);
        if (c) out.push({ url: c[0], source: c[1] });
      } else if (spec.type === 'itunes') {
        const res = await httpGet(`${ITUNES}?term=${encodeURIComponent(artist)}&entity=musicArtist&limit=5`);
        if (res.ok) {
          const j = await res.json();
          const first = (j.results || [])[0];
          const u = first && (first.artworkUrl100 || first.artworkUrl30);
          if (u) out.push({ url: String(u).replace(/\/\d+x\d+bb\./, '/600x600bb.'), source: 'iTunes' });
        }
      } else if (spec.type === 'deezer') {
        const res = await httpGet(`${DEEZER}?q=${encodeURIComponent(artist)}`);
        if (res.ok) {
          const j = await res.json();
          const first = ((j || {}).data || [])[0];
          const u = first && (first.picture_xl || first.picture_medium);
          if (u) out.push({ url: u, source: 'Deezer' });
        }
      } else if (spec.type === 'lastfm') {
        const key = (process.env.LASTFM_API_KEY || '').trim();
        if (key) {
          const res = await httpGet(`${LASTFM}?method=artist.getInfo&artist=${encodeURIComponent(artist)}&api_key=${encodeURIComponent(key)}&format=json`);
          if (res.ok) {
            const j = await res.json();
            const imgs = (((j || {}).artist || {}).image) || [];
            let last = null;
            for (const im of imgs) if (im['#text']) last = im['#text'];
            if (last) out.push({ url: last, source: 'Last.fm' });
          }
        }
      } else if (spec.type === 'image_template') {
        const u = templateUrl(spec.template, artist, '');
        if (u) out.push({ url: u, source: spec.name || 'Custom' });
      }
    } catch {}
  }
  return out;
}
async function wikipediaCandidate(artist) {
  try {
    const sum = await httpGet(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(artist)}`);
    if (sum.status === 200) {
      const j = await sum.json();
      const u = (j.originalimage && j.originalimage.source) || (j.thumbnail && j.thumbnail.source);
      if (u) return [u, 'Wikipedia'];
    }
    // disambiguation search
    const s = await httpGet(`https://commons.wikimedia.org/w/api.php?action=query&format=json&list=search&srsearch=${encodeURIComponent(`"${artist}"`)}&srnamespace=0&srlimit=8`);
    if (s.ok) {
      const j = await s.json();
      const hits = (((j || {}).query || {}).search) || [];
      const al = String(artist).toLowerCase();
      for (const h of hits) {
        const t = String(h.title || '');
        const tl = t.toLowerCase();
        if (tl === al || (tl.startsWith(al) && tl.includes('('))) {
          const s2 = await httpGet(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(t)}`);
          if (s2.status === 200) {
            const j2 = await s2.json();
            const u = (j2.originalimage && j2.originalimage.source) || (j2.thumbnail && j2.thumbnail.source);
            if (u) return [u, 'Wikipedia'];
          }
          break;
        }
      }
    }
    // Commons file search
    const c = await httpGet(`https://commons.wikimedia.org/w/api.php?action=query&format=json&generator=search&gsrnamespace=6&gsrlimit=10&gsrsearch=${encodeURIComponent(`"${artist}" musician`)}&prop=imageinfo&iiprop=url%7Cmime%7Csize&iiurlwidth=1000`);
    if (c.ok) {
      const j = await c.json();
      const pages = (((j || {}).query || {}).pages) || {};
      let best = null, bestScore = -1;
      for (const pg of Object.values(pages)) {
        const ii = (pg.imageinfo || [])[0];
        if (!ii) continue;
        if (ii.mime !== 'image/jpeg' && ii.mime !== 'image/png') continue;
        if ((ii.width || 0) < 400) continue;
        const title = String(pg.title || '').toLowerCase();
        if (!title.includes(String(artist).toLowerCase())) continue;
        if (/\b(cover|album|single|artwork|logo|poster|booklet|front|back)\b/.test(title)) continue;
        let score = 1 + Math.min((ii.width || 0) / 1000, 3);
        if (/\b(singer|songwriter|musician|performing|performance|concert|portrait|photo|live)\b/.test(title)) score += 3;
        if (score > bestScore) { bestScore = score; best = ii.thumburl || ii.url; }
      }
      if (best) return [best, 'Wikimedia Commons'];
    }
  } catch (e) { log('Albuman.Art', 'warn', `wikipedia failed: ${e.message}`); }
  return null;
}
async function bandcampArtistCandidate(artist) {
  const want = norm(artist);
  for (const slug of bandcampSlugs(artist)) {
    try {
      const res = await httpGet(`https://${slug}.bandcamp.com/`);
      if (res.status !== 200) continue;
      const html = await res.text();
      const titleM = /<title>([\s\S]*?)<\/title>/i.exec(html);
      const titleText = titleM ? titleM[1].replace(/<[^>]+>/g, '').trim() : '';
      if (!norm(titleText).includes(want)) continue;
      const low = titleText.toLowerCase().replace(/[^a-z]/g, '');
      if (/(signup|livestream|watchlive|available)/.test(low)) continue;
      let m = /<meta[^>]+property="og:image"[^>]+content="([^"]+)"/i.exec(html)
        || /<meta[^>]+content="([^"]+)"[^>]+property="og:image[^"]*"/i.exec(html)
        || /<link[^>]+rel="image_src"[^>]+href="([^"]+)"/i.exec(html);
      if (m) return [m[1].replace(/_\d+\.jpg$/, '_10.jpg'), 'Bandcamp'];
    } catch {}
  }
  return null;
}

// ---- public ----
async function albumArtChoices(artist, album, preferSize = 600) {
  const out = [];
  for (const c of await albumCandidates(artist, album, preferSize)) {
    const data = await downloadCandidate(c.url, c.source);
    if (data) out.push({ source: c.source, data });
  }
  return out;
}
async function artistArtChoices(artist) {
  const out = [];
  for (const c of await artistCandidates(artist)) {
    const data = await downloadCandidate(c.url, c.source);
    if (data) out.push({ source: c.source, data });
  }
  return out;
}
async function fetchAlbumArt(folder, artist, album, overwrite = true, preferSize = 600, onlySource = null) {
  try { if (!fs.statSync(String(folder)).isDirectory()) return { saved: false, dest: null, source: null, reason: 'album folder not found' }; }
  catch { return { saved: false, dest: null, source: null, reason: 'album folder not found' }; }
  if (!overwrite) {
    const ex = library.findAlbumArt(String(folder));
    if (ex) return { saved: false, dest: ex, source: null, reason: 'art exists' };
  }
  const cands = await albumCandidates(artist, album, preferSize, onlySource);
  if (!cands.length) return { saved: false, dest: null, source: null, reason: 'no artwork found online' };
  for (const c of cands) {
    const data = await downloadCandidate(c.url, c.source);
    if (!data) continue;
    try {
      const dest = writeArtFile(String(folder), data, 'folder', true);
      return { saved: true, dest, source: c.source, reason: 'ok' };
    } catch {}
  }
  return { saved: false, dest: null, source: null, reason: 'download failed' };
}
async function fetchArtistArt(folder, artist, overwrite = true) {
  try { if (!fs.statSync(String(folder)).isDirectory()) return { saved: false, dest: null, source: null, reason: 'artist folder not found' }; }
  catch { return { saved: false, dest: null, source: null, reason: 'artist folder not found' }; }
  if (!overwrite) {
    const ex = library.findArtistArt(String(folder));
    if (ex) return { saved: false, dest: ex, source: null, reason: 'art exists' };
  }
  const cands = await artistCandidates(artist);
  if (!cands.length) return { saved: false, dest: null, source: null, reason: 'no artist art found online' };
  for (const c of cands) {
    const data = await downloadCandidate(c.url, c.source);
    if (!data) continue;
    try {
      const dest = writeArtFile(String(folder), data, 'artist', true);
      return { saved: true, dest, source: c.source, reason: 'ok' };
    } catch {}
  }
  return { saved: false, dest: null, source: null, reason: 'download failed' };
}
function imageSize(p) {
  try {
    const buf = fs.readFileSync(String(p));
    const f = sniffFormat(buf);
    if (f === 'PNG') { const s = pngSize(buf); return s ? { width: s[0], height: s[1] } : null; }
    if (f === 'JPEG') { const s = jpegSize(buf); return s ? { width: s[0], height: s[1] } : null; }
    return null;
  } catch { return null; }
}

// ---- embedded art ----
async function extractEmbeddedArt(filePath) {
  try {
    const md = await mm.parseFile(String(filePath));
    const pics = (md.common && md.common.picture) || [];
    if (pics.length && pics[0].data) {
      return { data: Buffer.from(pics[0].data), mime: pics[0].format || 'image/jpeg' };
    }
  } catch (e) { log('Albuman.Art', 'warn', `extract failed ${filePath}: ${e.message}`); }
  return null;
}
function mimeOfImage(data) {
  const f = sniffFormat(data);
  if (f === 'PNG') return ['image/png', 'png'];
  if (f === 'WEBP') return ['image/webp', 'jpg'];
  return ['image/jpeg', 'jpg'];
}
function apicPictureType(data) {
  // APIC frame data: [enc(1)] [mime null-terminated] [picture type(1)] ...
  if (!data || !data.length) return null;
  let i = 1; // skip encoding byte
  while (i < data.length && data[i] !== 0) i++;
  i++; // skip null terminator
  if (i >= data.length) return null;
  return data[i];
}

async function embedArt(filePath, imageBytes, picType = 3) {
  const ext = path.extname(String(filePath)).toLowerCase();
  const [mime] = mimeOfImage(imageBytes);
  try {
    if (ext === '.mp3') {
      // Splice: drop all APIC frames, add one — every other frame survives.
      const { id3bin } = require('./tags');
      let tag = null;
      try { tag = id3bin.loadId3Frames(filePath); } catch (e) {
        log('Albuman.Art', 'warn', `embed: cannot read tag ${filePath}: ${e.message}`);
        return false;
      }
      if (!tag) {
        try { fs.statSync(String(filePath)); } catch { return false; }
        tag = { ver: 3, flags: 0, frames: [], audioOffset: 0 };
      }
      // Replace only the APIC frame(s) of the same picture type, preserving
      // other embedded artwork (back covers, booklets, logotypes, ...).
      tag.frames = tag.frames.filter(f => !(f.id === 'APIC' && apicPictureType(f.data) === picType));
      tag.frames.push({
        id: 'APIC',
        data: id3bin.apicFrameData(mime === 'image/png' ? 'image/png' : 'image/jpeg', picType, '', Buffer.from(imageBytes), tag.ver),
      });
      try { return id3bin.storeId3Frames(filePath, tag); }
      catch (e) { log('Albuman.Art', 'warn', `embed failed ${filePath}: ${e.message}`); return false; }
    }
    if (!hasFfmpeg()) return false;
    // Generic: ffmpeg attach cover via temp file
    const os = require('os');
    const imgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-'));
    const tmpImg = path.join(imgDir, `cover${mime === 'image/png' ? '.png' : '.jpg'}`);
    const tmpOut = String(filePath) + '.albuman-arttmp' + ext;
    try {
      fs.writeFileSync(tmpImg, imageBytes);
      const args = ext === '.m4a' || ext === '.mp4' || ext === '.m4b'
        ? ['-v', 'error', '-nostdin', '-y', '-i', String(filePath), '-i', tmpImg, '-map', '0', '-map', '1', '-c', 'copy', '-disposition:v:0', 'attached_pic', tmpOut]
        : ['-v', 'error', '-nostdin', '-y', '-i', String(filePath), '-i', tmpImg, '-map', '0', '-map', '1', '-c', 'copy', '-disposition:v:0', 'attached_pic', '-map_metadata', '0', tmpOut];
      const { spawnSync: ss } = require('child_process');
      const r = ss('ffmpeg', args, { timeout: 120000 });
      if (r.error || r.status !== 0) { try { fs.unlinkSync(tmpOut); } catch {} return false; }
      fs.renameSync(tmpOut, String(filePath));
      return true;
    } finally { try { fs.rmSync(imgDir, { recursive: true, force: true }); } catch {} }
  } catch (e) { log('Albuman.Art', 'warn', `embed failed ${filePath}: ${e.message}`); return false; }
}
function hasFfmpeg() {
  const { spawnSync: ss } = require('child_process');
  const r = ss('ffmpeg', ['-version'], { timeout: 5000 });
  return !r.error && r.status === 0;
}

module.exports = {
  httpGet,
  validateImageBytes, imageSize, writeArtFile, templateUrl,
  albumArtChoices, artistArtChoices, fetchAlbumArt, fetchArtistArt,
  extractEmbeddedArt, embedArt,
};
