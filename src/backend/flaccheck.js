'use strict';
// FLAC honesty checker — port of albuman/flaccheck.py (BACKEND.md §9). Never writes.
const fs = require('fs');
const path = require('path');
const { spawnSync, spawn } = require('child_process');
const { log } = require('./util');
const flaccache = require('./flaccache');

const AUDIO_EXTENSIONS = ['.flac', '.mp3', '.m4a', '.mp4', '.m4b', '.aac', '.alac', '.ogg', '.oga', '.opus', '.wav', '.aiff', '.aif', '.aifc', '.ape', '.wv', '.wvp', '.tta', '.mpc', '.mp+', '.amr', '.mka', '.webm', '.wv12'];
const ACCEPTED = {
  '.flac': new Set(['flac']),
  '.m4a': new Set(['isobmff']), '.mp4': new Set(['isobmff']), '.m4b': new Set(['isobmff']),
  '.aac': new Set(['isobmff']), '.alac': new Set(['isobmff']),
  '.mp3': new Set(['mp3']),
  '.ogg': new Set(['ogg']), '.oga': new Set(['ogg']), '.opus': new Set(['ogg']),
  '.wav': new Set(['riff']),
  '.aiff': new Set(['form']), '.aif': new Set(['form']), '.aifc': new Set(['form']),
  '.ape': new Set(['ape']),
  '.wv': new Set(['wavpack']), '.wvp': new Set(['wavpack']),
  '.tta': new Set(['tta']),
  '.mpc': new Set(['musepack']), '.mp+': new Set(['musepack']),
  '.amr': new Set(['amr']),
  '.mka': new Set(['matroska']), '.webm': new Set(['matroska']),
};
const CODEC_INFO = {
  flac: ['FLAC', true], alac: ['Apple Lossless', true], aiff: ['PCM', true], pcm: ['PCM', true],
  ape: ["Monkey's Audio", true], wavpack: ['WavPack', true], tta: ['TTA', true], shorten: ['Shorten', true],
  aac: ['AAC', false], mp3: ['MP3', false], opus: ['Opus', false], vorbis: ['Vorbis', false],
  speex: ['Speex', false], musepack: ['Musepack', false], ac3: ['Dolby Digital', false],
  ec3: ['Dolby Digital Plus', false], amr: ['AMR', false], adpcm: ['ADPCM', false],
};
const FOURCC_CODEC = {
  fLaC: 'flac', dfLa: 'flac', alac: 'alac', mp4a: 'aac', 'ac-3': 'ac3', 'ec-3': 'ec3',
  Opus: 'opus', sowt: 'pcm', twos: 'pcm', lpcm: 'pcm', in24: 'pcm', fl32: 'pcm', fl64: 'pcm', 'raw ': 'pcm',
};
const CONTAINER_BOXES = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'udta', 'meta', 'ilst', 'moof', 'traf', 'mvex', 'edts', 'dinf', 'wave', 'meco', 'sinf', 'schi']);
const BLOCK_LABELS = { 0: 'STREAMINFO', 1: 'PADDING', 2: 'APPLICATION', 3: 'SEEKTABLE', 4: 'VORBIS_COMMENT', 5: 'CUESHEET', 6: 'PICTURE', 127: 'INVALID' };
const blockLabel = (t) => BLOCK_LABELS[t] !== undefined ? BLOCK_LABELS[t] : `type ${t}`;
const COMMON_RATES = new Set([44100, 48000, 88200, 96000, 176400, 192000]);
const COMMON_DEPTHS = new Set([16, 24]);

const SEV_RANK = { error: 0, warning: 1, info: 2 };
function worstFindingsRank(findings) {
  let w = 'info';
  for (const f of findings) {
    if ((SEV_RANK[f.severity] ?? 99) < (SEV_RANK[w] ?? 99)) w = f.severity;
  }
  return w;
}

// ---- MP4 box walk ----
function* iterBoxes(buf, start, end, depth = 0) {
  if (depth > 10) return;
  let off = start;
  while (off + 8 <= end) {
    let size = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    let header = 8;
    if (size === 1) {
      if (off + 16 > end) return;
      size = Number(buf.readBigUInt64BE(off + 8));
      header = 16;
      if (!Number.isSafeInteger(size)) return;
    } else if (size === 0) {
      size = end - off;
    }
    if (size < header) return;
    const ps = off + header, pe = Math.min(off + size, end);
    if (pe < ps) return;
    // a well-formed zero-payload box (e.g. ffmpeg's empty 'free') must be
    // skipped, not treated as the end of the walk
    if (pe === ps) { off += size; continue; }
    yield { type, payloadStart: ps, payloadEnd: pe };
    off += size;
  }
}
function readMp4(buf) {
  const st = { brand: '', entries: [], flacBox: null, coverAtom: false, coverTrack: false, trak: 0, mdhd: {}, stts: {} };
  const walk = (s, e, depth) => {
    for (const b of iterBoxes(buf, s, e, depth)) {
      const { type, payloadStart: ps, payloadEnd: pe } = b;
      if (type === 'ftyp' && pe - ps >= 4) {
        const major = buf.toString('latin1', ps, ps + 4);
        const compat = [];
        for (let i = ps + 8; i + 4 <= pe; i += 4) compat.push(buf.toString('latin1', i, i + 4));
        st.brand = compat.length ? `${major}/${compat.join(' ')}` : major;
      } else if (type === 'trak') {
        st.trak++;
        walk(ps, pe, depth + 1);
      } else if (type === 'mdhd') {
        if (pe - ps < 1) continue;
        const ver = buf[ps];
        try {
          if (ver === 1 && pe - ps >= 32) {
            st.mdhd[`${st.trak}.mdhd`] = [buf.readUInt32BE(ps + 20), buf.readUInt32BE(ps + 24)];
          } else if (pe - ps >= 20) {
            st.mdhd[`${st.trak}.mdhd`] = [buf.readUInt32BE(ps + 12), buf.readUInt32BE(ps + 16)];
          }
        } catch {}
      } else if (type === 'stts') {
        try {
          if (pe - ps < 8) continue;
          const runs = buf.readUInt32BE(ps + 4);
          let total = 0;
          const n = Math.min(runs, 1 << 20);
          for (let i = 0; i < n; i++) {
            const at = ps + 8 + i * 8;
            if (at + 8 > pe) break;
            total += buf.readUInt32BE(at);
          }
          st.stts[`${st.trak}.stts`] = total;
        } catch {}
      } else if (type === 'stsd') {
        try {
          if (pe - ps < 8) continue;
          const count = buf.readUInt32BE(ps + 4);
          let off = ps + 8;
          for (let i = 0; i < Math.min(count, 32); i++) {
            if (off + 8 > pe) break;
            const size = buf.readUInt32BE(off);
            const fourcc = buf.toString('latin1', off + 4, off + 8);
            if (size < 8 || off + size > pe) break;
            if (fourcc === 'jpeg' || fourcc === 'png ') st.coverTrack = true;
            if (FOURCC_CODEC[fourcc] !== undefined || ['jpeg', 'png ', 'avc1'].includes(fourcc)) {
              let entry = { fourcc, channels: 0, sample_size: 0, sample_rate: 0, total_samples: 0, timescale: 0, duration_units: 0, trak: st.trak };
              try {
                // body starts after 8-byte box header
                const body = off + 8;
                if (body + 28 <= pe) {
                  entry.channels = buf.readUInt16BE(body + 16);
                  entry.sample_size = buf.readUInt16BE(body + 18);
                  entry.sample_rate = buf.readUInt32BE(body + 24) >>> 16;
                }
              } catch {}
              st.entries.push(entry);
              if ((fourcc === 'fLaC' || fourcc === 'dfLa') && !st.flacBox) {
                try {
                  const es = off + 36;
                  if (es + 8 <= pe) {
                    const sz = buf.readUInt32BE(es);
                    const nm = buf.toString('latin1', es + 4, es + 8);
                    if ((nm === 'dfLa' || nm === 'fLaC') && sz >= 8 && es + sz <= pe) {
                      st.flacBox = [es, es + sz];
                    } else st.flacBox = [off, off + size];
                  } else st.flacBox = [off, off + size];
                } catch { st.flacBox = [off, off + size]; }
              }
            }
            off += size;
          }
        } catch {}
      } else if (type === 'ilst') {
        for (const c of iterBoxes(buf, ps, pe, depth + 1)) {
          if (c.type === 'covr') st.coverAtom = true;
        }
      } else if (type === 'meta') {
        walk(ps + 4, pe, depth + 1);
      } else if (CONTAINER_BOXES.has(type)) {
        walk(ps, pe, depth + 1);
      }
    }
  };
  walk(0, buf.length, 0);
  const fourccs = st.entries.map(e => e.fourcc);
  let audio = st.entries.find(e => FOURCC_CODEC[e.fourcc] && FOURCC_CODEC[e.fourcc] !== 'pcm')
    || st.entries[0] || null;
  let codec = '';
  if (audio) {
    const mapped = FOURCC_CODEC[audio.fourcc];
    if (mapped) {
      codec = mapped;
      const md = st.mdhd[`${audio.trak}.mdhd`] || [0, 0];
      audio.timescale = md[0]; audio.duration_units = md[1];
      audio.total_samples = st.stts[`${audio.trak}.stts`] || 0;
    } else codec = '';
  } else if (st.entries.length) codec = 'aac';
  return { ...st, mp4Entries: fourccs, mp4Audio: audio, codec };
}
function id3v2Length(head) {
  if (!head || head.length < 10 || head.toString('latin1', 0, 3) !== 'ID3') return 0;
  const size = ((head[6] & 0x7f) << 21) | ((head[7] & 0x7f) << 14) | ((head[8] & 0x7f) << 7) | (head[9] & 0x7f);
  return size + 10;
}
function mp3Describe(b0, b1, b2) {
  try {
    const ver = (b1 >> 3) & 3, layer = (b1 >> 1) & 3;
    const rates = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
    const bitrates = {
      '3,3': [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0],
      '3,2': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0],
      '3,1': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0],
      '2,3': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0],
      '2,2': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0],
      '0,3': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0],
    };
    const vnames = { 3: 'MPEG-1', 2: 'MPEG-2', 0: 'MPEG-2.5' };
    const lnames = { 3: 'Layer I', 2: 'Layer II', 1: 'Layer III' };
    const rate = (rates[ver] || [])[(b2 >> 2) & 3];
    const br = ((bitrates[`${ver},${layer === 1 ? 3 : layer}`] || [])[(b2 >> 4) & 15]) || 0;
    return `MP3 ${vnames[ver] || 'MPEG'}, ${lnames[layer] || 'Layer III'}, ${rate ? Math.round(rate / 1000) + ' kHz' : 'unknown rate'}, ${br ? br + ' kbps' : 'unknown bitrate'}${(b1 & 0xc0) === 0xc0 ? '' : ''}`;
  } catch { return 'MP3'; }
}

function identify(head) {
  const rec = { container: 'unknown', container_label: 'Unknown', codec: '', codec_label: '', lossless: null, brand: '', id3_bytes: 0, mp4_entries: [], mp4_audio: null, flac_box: null, wav: null, has_cover_atom: false, has_cover_track: false, notes: [] };
  if (!head || !head.length) return rec;
  const at = (off, s) => head.length >= off + s ? head.toString('latin1', off, off + s) : '';
  const bytes = (off, arr) => arr.every((b, i) => head[off + i] === b);
  let cid = null, clabel = null;
  if (at(0, 4) === 'fLaC') { cid = 'flac'; clabel = 'FLAC'; }
  else if (at(0, 4) === 'OggS') { cid = 'ogg'; clabel = 'Ogg'; }
  else if (at(0, 4) === 'RIFF') { cid = 'riff'; clabel = 'RIFF'; }
  else if (at(0, 4) === 'FORM') { cid = 'form'; clabel = 'AIFF'; }
  else if (head.length >= 8 && at(4, 4) === 'ftyp') { cid = 'isobmff'; clabel = 'MP4/M4A'; }
  else if (at(0, 3) === 'ID3') { cid = 'id3'; clabel = 'ID3v2 tag'; }
  else if (at(0, 4) === 'MAC ') { cid = 'ape'; clabel = "Monkey's Audio"; }
  else if (at(0, 3) === 'wvp') { cid = 'wavpack'; clabel = 'WavPack'; }
  else if (at(0, 4) === 'TTA1') { cid = 'tta'; clabel = 'TTA'; }
  else if (at(0, 4) === 'MPCK' || at(0, 3) === 'MP+') { cid = 'musepack'; clabel = 'Musepack'; }
  else if (at(0, 4) === 'ADIF') { cid = 'adpcm'; clabel = 'ADPCM'; }
  else if (at(0, 4) === '#!AM') { cid = 'amr'; clabel = 'AMR'; }
  else if (bytes(0, [0x1a, 0x45, 0xdf, 0xa3])) { cid = 'matroska'; clabel = 'Matroska/WebM'; }
  else if (['fffb', 'fff3', 'fff2', 'fffa', 'ffe3'].includes(head.length >= 2 ? head.slice(0, 2).toString('hex').toLowerCase() : '')) { cid = 'mp3'; clabel = 'MP3'; }
  if (!cid) { rec.notes.push('no recognised audio signature'); return rec; }
  rec.container = cid; rec.container_label = clabel;
  if (cid === 'flac') { rec.codec = 'flac'; rec.codec_label = 'FLAC'; rec.lossless = true; }
  else if (cid === 'id3') {
    const len = id3v2Length(head);
    rec.id3_bytes = len;
    const inner = head.slice(len, len + 16);
    const innerStr = inner.toString('latin1');
    if (innerStr.startsWith('fLaC')) {
      rec.codec = 'flac'; rec.codec_label = 'FLAC'; rec.lossless = true;
      rec.notes.push(`ID3v2 tag of ${len} bytes before the fLaC marker`);
    } else if (inner.length >= 2 && ['fb', 'f3', 'f2', 'fa', 'e3'].includes(inner.slice(0, 2).toString('hex').slice(2)) ) {
      rec.container = 'mp3'; rec.container_label = 'MP3';
      rec.codec = 'mp3'; rec.codec_label = 'MP3'; rec.lossless = false;
      rec.notes.push(`ID3v2 tag of ${len} bytes before the first frame`);
    } else if (inner.length >= 2 && [0xff].includes(inner[0]) && [0xfb, 0xf3, 0xf2, 0xfa, 0xe3].includes(inner[1])) {
      rec.container = 'mp3'; rec.container_label = 'MP3';
      rec.codec = 'mp3'; rec.codec_label = 'MP3'; rec.lossless = false;
      rec.notes.push(`ID3v2 tag of ${len} bytes before the first frame`);
    } else {
      rec.notes.push(`ID3v2 tag of ${len} bytes, unknown audio after it`);
    }
  } else if (cid === 'ogg') {
    const window = head.slice(0, Math.min(head.length, 65536)).toString('latin1');
    if (window.includes('\x7fFLAC')) { rec.codec = 'flac'; rec.codec_label = 'FLAC'; rec.lossless = true; }
    else if (window.includes('OpusHead')) { rec.codec = 'opus'; rec.codec_label = 'Opus'; rec.lossless = false; }
    else if (window.includes('\x01vorbis')) { rec.codec = 'vorbis'; rec.codec_label = 'Vorbis'; rec.lossless = false; }
    else if (window.includes('Speex   ')) { rec.codec = 'speex'; rec.codec_label = 'Speex'; rec.lossless = false; }
    else { rec.notes.push('Ogg, unknown codec'); }
  } else if (cid === 'riff') {
    if (at(8, 4) === 'WAVE') {
      rec.codec = 'pcm'; rec.codec_label = 'PCM'; rec.lossless = true;
      try {
        const idx = head.indexOf(Buffer.from('fmt '));
        if (idx >= 0 && idx + 24 <= head.length) {
          const tag = head.readUInt16LE(idx + 8), ch = head.readUInt16LE(idx + 10),
            rate = head.readUInt32LE(idx + 12), bits = head.readUInt16LE(idx + 22);
          rec.wav = { tag, channels: ch, rate, bits };
          rec.codec_label = tag === 3 ? 'PCM float' : tag === 1 ? 'PCM' : `format 0x${tag.toString(16)}`;
          rec.lossless = [1, 3, 6, 7].includes(tag);
        }
      } catch {}
    } else rec.container_label = 'RIFF (not WAVE)';
  } else if (cid === 'form') {
    const kind = at(8, 4);
    if (kind === 'AIFF' || kind === 'AIFC') { rec.codec = 'aiff'; rec.codec_label = 'PCM'; rec.lossless = true; }
    else rec.container_label = `AIFF-family (${kind})`;
  } else if (cid === 'isobmff') {
    const m = readMp4(head);
    rec.brand = m.brand; rec.mp4_entries = m.mp4Entries; rec.mp4_audio = m.mp4Audio;
    rec.flac_box = m.flacBox; rec.has_cover_atom = m.coverAtom; rec.has_cover_track = m.coverTrack;
    if (m.coverTrack) rec.notes.push('cover art stored as a video track');
    if (m.codec) {
      rec.codec = m.codec;
      const info = CODEC_INFO[m.codec];
      rec.codec_label = info ? info[0] : m.codec; rec.lossless = info ? info[1] : null;
    } else rec.codec = 'aac';
    if (!rec.codec_label) { const info = CODEC_INFO[rec.codec]; rec.codec_label = info ? info[0] : rec.codec; rec.lossless = info ? info[1] : null; }
  } else {
    rec.codec = cid;
    const info = CODEC_INFO[cid];
    if (info) { rec.codec_label = info[0]; rec.lossless = info[1]; }
    else { rec.codec_label = clabel; }
    if (cid === 'mp3' && head.length >= 4) rec.notes.push(mp3Describe(head[0], head[1], head[2]));
  }
  return rec;
}
function flacLocation(ident) {
  if (ident.codec !== 'flac') return null;
  if ((ident.container === 'flac' || ident.container === 'id3') && ident.id3_bytes) return 'id3';
  if (ident.container === 'flac' || ident.container === 'id3') return 'native';
  if (ident.container === 'isobmff') return 'mp4';
  if (ident.container === 'ogg') return 'ogg';
  return null;
}

// ---- STREAMINFO ----
function parseStreaminfo(buf) {
  // 34 bytes
  const min_block = buf.readUInt16BE(0), max_block = buf.readUInt16BE(2);
  const min_frame = (buf[4] << 16) | (buf[5] << 8) | buf[6];
  const max_frame = (buf[7] << 16) | (buf[8] << 8) | buf[9];
  const packed = buf.readBigUInt64BE(10);
  const sample_rate = Number(packed >> 44n);
  const channels = Number(((packed >> 41n) & 7n)) + 1;
  const bit_depth = Number(((packed >> 36n) & 31n)) + 1;
  const total_samples = Number(packed & 0xfffffffffn);
  const md5 = buf.slice(18, 34).toString('hex');
  return { min_block, max_block, min_frame, max_frame, sample_rate, channels, bit_depth, total_samples, md5,
    duration: sample_rate ? total_samples / sample_rate : 0,
    has_md5: md5 !== '00000000000000000000000000000000' && /[1-9a-f]/.test(md5) };
}
function streaminfoProblems(si) {
  const out = [];
  if (si.sample_rate && (si.sample_rate < 3000 || si.sample_rate > 768000)) out.push(`sample rate ${si.sample_rate} Hz`);
  if (si.channels && (si.channels < 1 || si.channels > 8)) out.push(`${si.channels} channels`);
  if (si.bit_depth && (si.bit_depth < 4 || si.bit_depth > 32)) out.push(`${si.bit_depth} bit depth`);
  if (si.min_block && (si.min_block < 16 || si.min_block > 65535)) out.push(`minimum block size ${si.min_block}`);
  if (si.max_block && (si.max_block < 16 || si.max_block > 65535)) out.push(`maximum block size ${si.max_block}`);
  if (si.min_block && si.max_block && si.min_block > si.max_block) out.push(`block sizes inverted (${si.min_block} > ${si.max_block})`);
  if (si.min_frame && si.max_frame && si.min_frame > si.max_frame) out.push(`frame sizes inverted (${si.min_frame} > ${si.max_frame})`);
  if (si.max_frame && si.max_frame > (1 << 20)) out.push(`maximum frame size ${si.max_frame.toLocaleString('en-US')} bytes`);
  return out;
}
function readFlacMetadata(buf, offset) {
  const meta = { streaminfo: null, blocks: [], vendor: '', comments: {}, pictures: 0, seektable: 0, error: '' };
  let off = offset;
  for (let i = 0; i < 64; i++) {
    if (off + 4 > buf.length) { meta.error = 'metadata block chain does not terminate'; break; }
    const last = (buf[off] & 0x80) !== 0;
    const type = buf[off] & 0x7f;
    const len = (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3];
    if (off + 4 + len > buf.length) { meta.error = `metadata block ${blockLabel(type)} is truncated`; break; }
    meta.blocks.push([type, len]);
    const body = buf.slice(off + 4, off + 4 + len);
    if (type === 0 && len >= 34 && !meta.streaminfo) {
      try { meta.streaminfo = parseStreaminfo(body.slice(0, 34)); } catch {}
    } else if (type === 4) {
      try {
        let p = 0;
        const vlen = body.readUInt32LE(p); p += 4;
        meta.vendor = body.slice(p, p + vlen).toString('utf8'); p += vlen;
        const count = body.readUInt32LE(p); p += 4;
        for (let k = 0; k < Math.min(count, 65536) && p + 4 <= body.length; k++) {
          const el = body.readUInt32LE(p); p += 4;
          const s = body.slice(p, p + el).toString('utf8'); p += el;
          const eq = s.indexOf('=');
          if (eq > 0) meta.comments[s.slice(0, eq).toUpperCase()] = s.slice(eq + 1);
        }
      } catch {}
    } else if (type === 6) meta.pictures++;
    else if (type === 3) meta.seektable++;
    off += 4 + len;
    if (last) break;
    if (i === 63) meta.error = 'metadata block chain does not terminate';
  }
  if (!meta.blocks.length) meta.error = meta.error || 'no metadata blocks found';
  if (!meta.streaminfo) meta.error = meta.error || 'STREAMINFO block is missing or unreadable';
  return meta;
}

// ---- audio facts ----
function formatDuration(s) {
  const t = Math.max(0, Math.floor(s));
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
}
function haveBin(name) {
  const r = spawnSync(name, ['-version'], { timeout: 5000 });
  return !r.error && r.status === 0;
}
const haveFfmpeg = () => haveBin('ffmpeg');
const haveFfprobe = () => haveBin('ffprobe');
const haveFlac = () => haveBin('flac');

async function ffprobeParams(filePath) {
  try {
    const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'a:0',
      '-show_entries', 'stream=sample_rate,channels,bits_per_raw_sample,duration,nb_samples', '-of', 'json', String(filePath)],
      { encoding: 'utf8', timeout: 300000 });
    if (r.error || r.status !== 0) return null;
    const j = JSON.parse(r.stdout || '{}');
    const s = ((j.streams || [])[0]) || {};
    const num = (v) => { const n = parseInt(String(v), 10); return Number.isFinite(n) ? n : 0; };
    const fnum = (v) => { const n = parseFloat(String(v)); return Number.isFinite(n) ? n : 0; };
    return {
      sample_rate: num(s.sample_rate), channels: num(s.channels),
      bit_depth: num(s.bits_per_raw_sample),
      duration: fnum(s.duration) || (s.nb_samples && num(s.sample_rate) ? num(s.nb_samples) / num(s.sample_rate) : 0),
    };
  } catch { return null; }
}

// ---- verification ----
function verifyWithFlac(filePath) {
  if (!haveFlac()) return { ok: null, method: 'flac', detail: 'the flac command is not installed' };
  const r = spawnSync('flac', ['-t', '-s', '-w', String(filePath)], { encoding: 'utf8', timeout: 1800000 });
  if (r.error) return { ok: null, method: 'flac', detail: `flac could not be run: ${r.error.message}` };
  if (r.status === 0) return { ok: true, method: 'flac -t', detail: 'every frame decodes and matches the recorded MD5' };
  const out = `${r.stderr || ''}\n${r.stdout || ''}`;
  const lines = out.split('\n').map(s => s.trim()).filter(Boolean);
  const reason = lines.length ? lines[lines.length - 1] : `exit status ${r.status}`;
  const warnings = lines.filter(l => /warning/i.test(l));
  const errors = lines.filter(l => /error/i.test(l));
  if (warnings.length && !errors.length && warnings.every(l => /md5|cannot check/i.test(l))) {
    return { ok: null, method: 'flac -t', detail: 'decodes cleanly, but the stream records no MD5 to check it against' };
  }
  return { ok: false, method: 'flac -t', detail: reason };
}
const MD5_PCM = { 8: 'pcm_s8', 16: 'pcm_s16le', 24: 'pcm_s24le', 32: 'pcm_s32le' };
function decodedMd5(filePath, depth) {
  const enc = MD5_PCM[depth];
  if (!enc || !haveFfmpeg()) return null;
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', String(filePath), '-map', '0:a:0', '-c:a', enc, '-f', 'md5', '-'],
    { encoding: 'utf8', timeout: 600000 });
  if (r.error || r.status !== 0) return null;
  const m = /MD5=([0-9a-fA-F]{32})/.exec(r.stdout || '');
  return m ? m[1].toLowerCase() : null;
}
function verifyFlacStream(filePath, metadata, native) {
  if (native) {
    const v = verifyWithFlac(filePath);
    if (v.ok === true || v.ok === false) return v;
    const si = metadata && metadata.streaminfo;
    if (si && si.has_md5 && si.bit_depth && MD5_PCM[si.bit_depth]) {
      const got = decodedMd5(filePath, si.bit_depth);
      if (got) {
        return got === si.md5
          ? { ok: true, method: 'ffmpeg md5', detail: 'decoded audio matches the recorded MD5' }
          : { ok: false, method: 'ffmpeg md5', detail: `decoded MD5 ${got} != recorded ${si.md5}` };
      }
    }
    return v;
  }
  if (!haveFfmpeg()) return { ok: null, method: 'none', detail: 'install ffmpeg to decode-verify this file' };
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', String(filePath), '-map', '0:a:0', '-f', 'null', '-'],
    { encoding: 'utf8', timeout: 600000 });
  const errOut = (r.stderr || '').trim();
  if (r.error || r.status !== 0) {
    const last = errOut.split('\n').filter(Boolean).pop() || `exit ${r.status}`;
    return { ok: false, method: 'ffmpeg decode', detail: last };
  }
  const si = metadata && metadata.streaminfo;
  if (si && si.has_md5 && si.bit_depth && MD5_PCM[si.bit_depth]) {
    const got = decodedMd5(filePath, si.bit_depth);
    if (got) {
      return got === si.md5
        ? { ok: true, method: 'ffmpeg md5', detail: 'decoded audio matches the recorded MD5' }
        : { ok: false, method: 'ffmpeg md5', detail: `decoded MD5 ${got} != recorded ${si.md5}` };
    }
    return { ok: true, method: 'ffmpeg decode', detail: 'decodes cleanly' };
  }
  return { ok: true, method: 'ffmpeg decode', detail: 'decodes cleanly (no usable reference MD5 in this container)' };
}
function fileMd5(filePath) {
  const crypto = require('crypto');
  const h = crypto.createHash('md5');
  const fd = fs.openSync(String(filePath), 'r');
  const buf = Buffer.alloc(1 << 20);
  try {
    let n;
    do { n = fs.readSync(fd, buf, 0, buf.length); if (n > 0) h.update(buf.slice(0, n)); } while (n > 0);
  } finally { fs.closeSync(fd); }
  return h.digest('hex');
}

// ---- spectral heuristic ----
const SPEC = { rate: 44100, fft: 4096, bandLo: 8000, bandHi: 21900, threshDb: -60, dropDb: 20, cutoffLimit: 20900, edgeSpan: 600, edgeLimit: 20700, wallDb: -15.5, reach: 700, span: 400, smooth: 200 };

// ---- learned spectral profile ----
// The shipped SPEC is the fallback and always works standalone. If the
// user has trained a profile (calibration UI / calibrate.js), its two
// decision thresholds overlay the defaults; anything else stays built-in.
const BUILTIN_SPECTRAL = { wallDb: SPEC.wallDb, edgeLimit: SPEC.edgeLimit };
const spectralProfile = require('./spectral-profile');
function applySpectralProfile() {
  const p = spectralProfile.loadProfile();
  SPEC.wallDb = (p && p.wallDb !== undefined) ? p.wallDb : BUILTIN_SPECTRAL.wallDb;
  SPEC.edgeLimit = (p && p.edgeLimit !== undefined) ? p.edgeLimit : BUILTIN_SPECTRAL.edgeLimit;
  return p;
}
applySpectralProfile();
function activeSpectralProfile() {
  return {
    active: spectralProfile.loadProfile(),
    builtin: { ...BUILTIN_SPECTRAL },
    effective: { wallDb: SPEC.wallDb, edgeLimit: SPEC.edgeLimit },
  };
}
function hann(n) { const w = new Float64Array(n); for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n); return w; }
function fftMagnitudeSpectrum(samples) {
  const n = samples.length;
  // bit-reversed copy
  const bits = Math.log2(n);
  const re = new Float64Array(n), im = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let j = 0;
    for (let b = 0; b < bits; b++) j |= ((i >> b) & 1) << (bits - 1 - b);
    re[j] = samples[i];
  }
  for (let len = 2; len <= n; len *= 2) {
    const ang = -2 * Math.PI / len;
    for (let i = 0; i < n; i += len) {
      for (let j = 0; j < len / 2; j++) {
        const wr = Math.cos(ang * j), wi = Math.sin(ang * j);
        const a = re[i + j], b = im[i + j];
        const c = re[i + j + len / 2], d = im[i + j + len / 2];
        re[i + j] = a + c * wr - d * wi; im[i + j] = b + c * wi + d * wr;
        re[i + j + len / 2] = a - c * wr + d * wi; im[i + j + len / 2] = b - c * wi - d * wr;
      }
    }
  }
  const out = new Float64Array(n / 2 + 1);
  for (let k = 0; k <= n / 2; k++) out[k] = Math.sqrt(re[k] * re[k] + im[k] * im[k]) / n;
  return out;
}
function decodeWindow(filePath, startSec, lenSec) {
  if (!haveFfmpeg()) return null;
  const r = spawnSync('ffmpeg', ['-v', 'error', '-ss', String(startSec), '-i', String(filePath),
    '-map', '0:a:0', '-ac', '1', '-ar', String(SPEC.rate), '-c:a', 'pcm_s16le', '-f', 's16le', '-t', String(lenSec), '-'],
    { encoding: 'buffer', timeout: 120000, maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status !== 0 || !r.stdout || !r.stdout.length) return null;
  const buf = r.stdout;
  const n = Math.floor(buf.length / 2);
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) out[i] = buf.readInt16LE(i * 2) / 32768;
  return out;
}
async function spectralFacts(filePath, durationSec = 0, windows = 4) {
  try {
    const dur = durationSec || 3;
    const winLen = SPEC.fft / SPEC.rate + 0.05;
    const H = hann(SPEC.fft);
    const binHz = SPEC.rate / SPEC.fft;
    const refLo = Math.floor(1000 / binHz), refHi = Math.ceil(4000 / binHz);
    const perWindowDb = [];
    const refs = [];
    const rolloffs = [];
    for (let i = 0; i < windows; i++) {
      const start = Math.max(0, dur * (i + 0.5) / windows - (SPEC.fft / SPEC.rate) / 2);
      const pcm = decodeWindow(filePath, start, winLen);
      if (!pcm || pcm.length < SPEC.fft / 2) continue;
      let peak = 0;
      for (const v of pcm) { const a = Math.abs(v); if (a > peak) peak = a; }
      if (peak < 1e-4) continue;
      const seg = pcm.slice(0, SPEC.fft);
      for (let k = 0; k < seg.length; k++) seg[k] *= H[k];
      const mag = fftMagnitudeSpectrum(seg);
      let ref = 0;
      for (let k = refLo; k <= refHi && k < mag.length; k++) if (mag[k] > ref) ref = mag[k];
      if (ref <= 1e-9) continue;
      refs.push(ref);
      const db = new Float64Array(mag.length);
      for (let k = 0; k < mag.length; k++) db[k] = 20 * Math.log10(Math.max(mag[k], 1e-12) / ref);
      perWindowDb.push(db);
      // own rolloff
      let ro = 0;
      const lo = Math.floor(SPEC.bandLo / binHz), hi = Math.ceil(SPEC.bandHi / binHz);
      for (let k = Math.min(hi, db.length - 1); k >= lo; k--) {
        if (db[k] >= SPEC.threshDb) { ro = Math.round(k * binHz); break; }
      }
      rolloffs.push(ro);
    }
    if (perWindowDb.length < 2) return null;
    const loud = Math.max(...refs);
    const keepIdx = [];
    for (let i = 0; i < perWindowDb.length; i++) if (refs[i] >= loud * Math.pow(10, -SPEC.dropDb / 20)) keepIdx.push(i);
    const keep = keepIdx.map(i => perWindowDb[i]);
    if (keep.length < 2) return null;
    // matching_windows counts only windows that survived the loudness gate
    const keptRolloffs = keepIdx.map(i => rolloffs[i]);
    const nbins = keep[0].length;
    const median = new Float64Array(nbins);
    for (let k = 0; k < nbins; k++) {
      const col = keep.map(d => d[k]).sort((a, b) => a - b);
      median[k] = col[Math.floor(col.length / 2)];
    }
    // peak-hold smoothing ±200Hz
    const rad = Math.max(1, Math.round(SPEC.smooth / binHz));
    const sm = new Float64Array(nbins);
    for (let k = 0; k < nbins; k++) {
      let m = -Infinity;
      for (let j = Math.max(0, k - rad); j <= Math.min(nbins - 1, k + rad); j++) if (median[j] > m) m = median[j];
      sm[k] = m;
    }
    const lo = Math.floor(SPEC.bandLo / binHz), hi = Math.min(Math.ceil(SPEC.bandHi / binHz), nbins - 1);
    let rolloff = 0;
    for (let k = hi; k >= lo; k--) if (sm[k] >= SPEC.threshDb) { rolloff = Math.round(k * binHz); break; }
    // steepest 600Hz drop
    const spanBins = Math.max(1, Math.round(SPEC.edgeSpan / binHz));
    let edge = lo, bestDrop = -Infinity;
    for (let k = lo; k + spanBins <= hi; k++) {
      const drop = sm[k] - sm[k + spanBins];
      if (drop > bestDrop) { bestDrop = drop; edge = k; }
    }
    const edgeHz = Math.round(edge * binHz);
    const bandOf = (a, b) => {
      const vals = [];
      for (let k = Math.max(0, Math.floor(a / binHz)); k <= Math.min(nbins - 1, Math.ceil(b / binHz)); k++) vals.push(sm[k]);
      if (!vals.length) return null;
      return vals.reduce((x, y) => x + y, 0) / vals.length;
    };
    const below = bandOf(edgeHz - SPEC.reach, edgeHz - SPEC.reach + SPEC.span);
    const above = bandOf(edgeHz + SPEC.reach - SPEC.span, edgeHz + SPEC.reach);
    // wall_db is negative for a cliff (floor sits below the plateau); the
    // verdict compares it against SPEC.wallDb (-15.5), per BACKEND.md 9.4.
    const wallDb = (below != null && above != null) ? (above - below) : null;
    // notch invalidation: anything >= -60dB in [edge+1100, ceiling]
    let notch = false;
    for (let k = Math.floor((edgeHz + 1100) / binHz); k < nbins && k * binHz <= SPEC.bandHi; k++) {
      if (sm[k] >= SPEC.threshDb) { notch = true; break; }
    }
    const wallHz = notch ? null : edgeHz;
    const matching = keptRolloffs.filter(r => r <= SPEC.cutoffLimit).length;
    const likely = (rolloff === 0) || (wallHz != null && wallHz <= SPEC.edgeLimit && wallDb != null && wallDb <= SPEC.wallDb);
    return { rolloff_hz: rolloff, reference: loud, wall_db: notch ? null : wallDb, wall_hz: wallHz, windows: keep.length, matching_windows: matching, likely_lossy: likely };
  } catch (e) { log('Albuman.FlacCheck', 'warn', `spectral failed: ${e.message}`); return null; }
}

// ---- probe + judge ----
async function probe(filePath, opts = {}) {
  const { verify = false, deep = false, headSize = 4 * 1024 * 1024 } = opts || {};
  const report = {
    path: String(filePath), size: 0, extension: path.extname(String(filePath)).toLowerCase(),
    container: 'unknown', container_label: 'Unknown', codec: '', codec_label: '',
    lossless: null, flac_location: null, brand: '',
    audio: { sample_rate: 0, bit_depth: 0, channels: 0, total_samples: 0, duration_seconds: 0, source: 'unknown' },
    metadata: { blocks: [], vendor: '', pictures: 0, seektable: 0, streaminfo_sane: false, md5: '' },
    verify: { ok: null, method: 'none', detail: '' },
    spectral: null, findings: [], notes: [], error: '',
  };
  let st;
  try { st = fs.statSync(String(filePath)); report.size = st.size; }
  catch (e) { report.error = String(e.message); return report; }
  let head;
  try {
    const fd = fs.openSync(String(filePath), 'r');
    const n = Math.min(headSize, st.size);
    head = Buffer.alloc(n);
    fs.readSync(fd, head, 0, n, 0);
    fs.closeSync(fd);
  } catch (e) { report.error = String(e.message); return report; }
  const ident = identify(head);
  report.container = ident.container; report.container_label = ident.container_label;
  report.codec = ident.codec || ident.container; report.codec_label = ident.codec_label || ident.container_label;
  report.lossless = ident.lossless; report.brand = ident.brand;
  report.notes.push(...ident.notes);
  report.flac_location = flacLocation(ident);
  // metadata
  let metadata = null;
  try {
    if (ident.container === 'flac') metadata = readFlacMetadata(head, 4);
    else if (ident.container === 'id3' && ident.id3_bytes) metadata = readFlacMetadata(head, ident.id3_bytes + 4);
    else if (ident.container === 'ogg') {
      const idx = head.indexOf(Buffer.from([0x7f, 0x46, 0x4c, 0x41, 0x43]));
      metadata = idx >= 0 ? readFlacMetadata(head, idx + 5) : { error: 'no FLAC marker inside the Ogg stream' };
    } else if (ident.container === 'isobmff' && ident.flac_box) {
      const [bs, be] = ident.flac_box;
      if (be - bs >= 38 && head.length >= bs + 38) {
        const body = head.slice(bs + 12, be);
        if (body.length >= 4 && (body[0] & 0x7f) === 0) {
          const len = (body[1] << 16) | (body[2] << 8) | body[3];
          metadata = { streaminfo: parseStreaminfo(body.slice(4, 4 + Math.min(len, 34))), blocks: [[0, len]], vendor: '', comments: {}, pictures: 0, seektable: 0, error: '' };
        } else metadata = { error: `first block in the MP4 FLAC entry is ${blockLabel(body[0] & 0x7f)}, not STREAMINFO` };
      } else metadata = { error: 'FLAC sample entry is too small to hold STREAMINFO' };
    } else if (ident.flac_box === null && ident.container === 'isobmff') {
      metadata = { error: 'no FLAC sample entry in this MP4' };
    }
  } catch (e) { metadata = { error: String(e.message) }; }
  let si = metadata && metadata.streaminfo;
  // audio facts
  if (ident.wav) {
    report.audio = { sample_rate: ident.wav.rate || 0, bit_depth: ident.wav.bits || 0, channels: ident.wav.channels || 0, total_samples: 0, duration_seconds: 0, source: 'wav-header' };
    const info = CODEC_INFO[report.codec];
    if (ident.wav.tag != null) {
      report.codec_label = ident.wav.tag === 3 ? 'PCM float' : ident.wav.tag === 1 ? 'PCM' : `format 0x${ident.wav.tag.toString(16)}`;
      report.lossless = [1, 3, 6, 7].includes(ident.wav.tag);
    }
  } else if (ident.mp4_audio) {
    const a = ident.mp4_audio;
    const ts = a.timescale || 0, du = a.duration_units || 0;
    let seconds = ts ? du / ts : 0;
    // DASH-style packaging can leave mdhd empty; a sane STREAMINFO still
    // knows the true duration.
    if (!seconds && si && si.duration) seconds = si.duration;
    let samples = (si && si.sample_rate) ? si.total_samples : 0;
    if (!samples && a.sample_rate) samples = Math.round(seconds * a.sample_rate);
    report.audio = { sample_rate: a.sample_rate || 0, bit_depth: (si && si.bit_depth) || 0, channels: a.channels || 0, total_samples: samples, duration_seconds: seconds, source: 'mp4-sample-entry' };
  } else if (si && si.sample_rate) {
    report.audio = { sample_rate: si.sample_rate, bit_depth: si.bit_depth, channels: si.channels, total_samples: si.total_samples, duration_seconds: si.duration, source: 'streaminfo' };
  }
  if (metadata) {
    report.metadata.blocks = (metadata.blocks || []).map(([t]) => blockLabel(t));
    report.metadata.vendor = metadata.vendor || '';
    report.metadata.pictures = metadata.pictures || 0;
    report.metadata.seektable = metadata.seektable || 0;
    if (si) {
      const probs = streaminfoProblems(si);
      report.metadata.streaminfo_sane = si.sample_rate && si.channels && si.bit_depth && probs.length === 0 ? true : false;
      report.metadata.md5 = si.has_md5 ? si.md5 : '';
    }
    if (metadata.error && report.codec === 'flac') {
      // judged below
    }
    report._metaError = metadata.error || '';
    report._siProblems = si ? streaminfoProblems(si) : [];
  }
  // verify / deep params
  const described = report.audio.sample_rate && report.audio.channels;
  if ((verify || deep) && !(described && report.audio.total_samples)) {
    const p = await ffprobeParams(filePath);
    if (p) {
      report.audio = { ...report.audio, sample_rate: report.audio.sample_rate || p.sample_rate, bit_depth: report.audio.bit_depth || p.bit_depth, channels: report.audio.channels || p.channels, duration_seconds: report.audio.duration_seconds || p.duration, source: report.audio.source === 'unknown' ? 'ffprobe' : report.audio.source };
      if (!report.audio.total_samples && report.audio.sample_rate && report.audio.duration_seconds) {
        report.audio.total_samples = Math.round(report.audio.sample_rate * report.audio.duration_seconds);
      }
    }
  }
  if (verify || deep) {
    if (report.codec === 'flac') {
      const native = report.container === 'flac' && (report.flac_location === 'native' || report.flac_location === 'id3');
      report.verify = verifyFlacStream(String(filePath), metadata, native);
    } else if (report.lossless === false) {
      report.verify = { ok: null, method: 'none', detail: 'lossy audio: there is nothing lossless to verify' };
    } else {
      report.verify = { ok: null, method: 'none', detail: 'no verifier for this format' };
    }
  }
  // needs_remux must be set before judge(): the remux findings are part of
  // the verdict chain (BACKEND.md §9.3) and read it.
  report.needs_remux = report.lossless === true && report.flac_location && report.flac_location !== 'native';
  // judge
  judge(report, ident, metadata);
  // spectral
  if (deep && report.lossless !== false) {
    const facts = await spectralFacts(String(filePath), report.audio.duration_seconds || 0, 16);
    report.spectral = facts ? { rolloff_hz: facts.rolloff_hz, wall_db: facts.wall_db, wall_hz: facts.wall_hz, windows: facts.windows, matching_windows: facts.matching_windows, likely_lossy: facts.likely_lossy } : null;
    judgeSpectral(report);
  }
  report.status = report.error ? 'error' : worstFindingsRank(report.findings);
  report.ok = report.status === 'info';
  report.native_flac = report.container === 'flac' && (report.flac_location === 'native' || report.flac_location === 'id3');
  report.is_lossy = report.lossless === false;
  return report;
}
function F(code, severity, message, fix) { return { code, severity, message, fix: fix || '' }; }
function judge(report, ident, metadata) {
  const si = metadata && metadata.streaminfo;
  const probs = (report._siProblems) || [];
  if (metadata && metadata.error && report.codec === 'flac') {
    report.findings.push(F('header_invalid', 'error', `the FLAC metadata is unreadable: ${metadata.error}`, 'the file is truncated or damaged; get it again'));
  }
  if (probs.length && si && si.sample_rate) {
    const msg = `the STREAMINFO block is not self-consistent -- it claims ${probs.join('; ')}`;
    if (report.container === 'flac') report.findings.push(F('streaminfo_bogus', 'error', msg, 'a native FLAC with this STREAMINFO is broken'));
    else report.findings.push(F('streaminfo_bogus', 'warning', msg, `the parameters below come from the ${report.audio.source} instead`));
  }
  const ext = report.extension;
  if (ext === '.flac' && report.codec !== 'flac') {
    const label = report.codec_label || report.container_label;
    const extFor = rightExtension(report.codec, report.container);
    if (report.lossless === false) {
      report.findings.push(F('not_flac', 'error', `this is ${label}, not FLAC: lossy audio in a .flac file (the extension hides how it was encoded)`, `rename it to .${extFor} or re-encode it from a lossless source; wrapping lossy audio in FLAC adds size, not quality`));
    } else {
      report.findings.push(F('not_flac', 'error', `this is ${label}, not FLAC`, `rename it to .${extFor}`));
    }
  } else if (report.needs_remux) {
    if (ext === '.flac') {
      report.findings.push(F('flac_not_native', 'error', `the audio is lossless ${report.codec_label}, but the FLAC stream is inside a ${report.container_label} container, so the file is not a .flac file: readers that look for the fLaC marker (Nicotine+, mutagen, 'file') reject it`, 'remux the audio into a native FLAC stream (no re-encoding)'));
    } else {
      report.findings.push(F('flac_in_other_container', 'info', `the ${report.container} container holds a FLAC stream, which is unusual but valid -- only players that expect a bare FLAC stream will object; the .${ext.replace(/^\./, '')} extension is honest about the container`, 'leave it, or remux to native FLAC if you want maximum compatibility'));
    }
  } else if (report.flac_location === 'id3') {
    report.findings.push(F('id3_before_flac', 'error', `an ID3v2 tag of ${ident.id3_bytes} bytes sits before the fLaC marker, so the file does not start with fLaC and most readers reject it`, 'remux or strip the ID3 tag'));
  } else if (ext && ACCEPTED[ext] && !ACCEPTED[ext].has(report.container) && report.container !== 'unknown') {
    const want = [...ACCEPTED[ext]].sort().map(c => `.${c}`).join(' or ');
    report.findings.push(F('extension_mismatch', 'warning', `${ext} should hold ${want}, but this is a ${report.container_label} file`, `rename it to .${rightExtension(report.codec, report.container)}`));
  }
  if (report.lossless === false && ['.flac', '.ape', '.wv', '.tta', '.alac', '.wav'].includes(ext)) {
    report.findings.push(F('lossy_where_lossless_expected', 'error', `lossy ${report.codec_label} audio in a lossless library (${ext})`, 're-acquire lossless audio if you need lossless'));
  }
  if (report.verify.ok === false) report.findings.push(F('verification_failed', 'error', `verification failed (${report.verify.method}): ${report.verify.detail}`, ''));
  else if (report.verify.ok == null && report.verify.method && report.verify.method !== 'none') report.findings.push(F('not_verified', 'info', report.verify.detail, ''));
  if (si && !si.has_md5 && report.container === 'flac') {
    report.findings.push(F('md5_absent', 'info', 'the STREAMINFO records no MD5, so nothing can prove later that the audio was not altered', ''));
  }
  if (si && report.metadata.streaminfo_sane && report.audio.sample_rate && report.audio.bit_depth) {
    if (!COMMON_RATES.has(report.audio.sample_rate) || !COMMON_DEPTHS.has(report.audio.bit_depth)) {
      report.findings.push(F('unusual_parameters', 'info', `${report.audio.bit_depth}-bit ${report.audio.sample_rate} Hz is not a normal release format, so confirm the source really was this and was not upsampled`, ''));
    }
  }
  if (report.container !== 'flac' && si && report.metadata.streaminfo_sane && report.audio.source !== 'unknown') {
    const checks = [['sample rate', si.sample_rate, report.audio.sample_rate, 'Hz'], ['bit depth', si.bit_depth, report.audio.bit_depth, '-bit'], ['channels', si.channels, report.audio.channels, 'ch']];
    for (const [label, claimed, actual] of checks) {
      if (claimed && actual && claimed !== actual) {
        report.findings.push(F('parameter_conflict', 'warning', `the FLAC STREAMINFO and the container disagree: ${label} ${claimed} in STREAMINFO but ${actual} in the ${report.audio.source}; trust the container: it is what the decoder reads`, 'trust the container: it is what the decoder reads'));
      }
    }
  }
  if (metadata && metadata.pictures) report.notes.push(`${metadata.pictures} embedded picture block(s)`);
  if (metadata && metadata.vendor) report.notes.push(`encoder: ${metadata.vendor}`);
  if (ident.has_cover_atom) report.notes.push('cover art present (covr atom)');
  if (ident.has_cover_track) report.notes.push('cover art stored as a video track');
  if (report.container === 'flac' && metadata && !Object.keys(metadata.comments || {}).length) report.notes.push('no Vorbis comments');
}
function judgeSpectral(report) {
  const s = report.spectral;
  if (!s) { report.notes.push('spectral shape not measurable (quiet, too short, or no ffmpeg)'); return; }
  if (report.audio.sample_rate >= 88200) report.notes.push(`the spectrum was measured through 44.1 kHz, so anything above 22 kHz in this ${report.audio.sample_rate} Hz file was not examined`);
  const khz = (hz) => (hz / 1000).toFixed(1);
  if (s.likely_lossy) {
    let hint;
    if (s.rolloff_hz === 0) hint = 'a very low-bitrate source, which stops far below any release format';
    else if (s.rolloff_hz <= 16500) hint = 'about 16 kHz, the usual signature of 128 kbps MP3 or a low-bitrate stream';
    else if (s.rolloff_hz <= 19500) hint = 'between 16 and 19.5 kHz, consistent with 192-256 kbps MP3 or AAC';
    else hint = 'about 20 kHz, consistent with 320 kbps MP3 or a good AAC source';
    const where = s.rolloff_hz === 0 ? 'nothing above 8 kHz'
      : `the band ends at ${khz(s.rolloff_hz)} kHz${s.wall_db != null ? ` behind a ${Math.abs(s.wall_db).toFixed(1)} dB cliff` : ''}`;
    report.findings.push(F('band_limited', 'warning',
      `${where} (${s.matching_windows} of ${s.windows} windows agree) -- ${hint}. This FLAC wraps audio that was already lossy (heuristic, not proof: quiet or dark masters can look the same)`,
      'if this came from a lossy source, go back to a lossless rip before transcoding'));
  } else if (s.rolloff_hz && s.rolloff_hz <= SPEC.cutoffLimit) {
    report.notes.push(`energy present up to ${khz(s.rolloff_hz)} kHz, but it slopes down instead of dropping off a cliff: a dark or filtered master rather than a codec cutoff`);
  } else if (s.rolloff_hz) {
    report.notes.push(`energy present up to ${khz(s.rolloff_hz)} kHz (consistent with an unband-limited source)`);
  }
}
function rightExtension(codec, container) {
  const byCodec = { flac: 'flac', alac: 'm4a', pcm: 'wav', aiff: 'aiff', ape: 'ape', wavpack: 'wv', tta: 'tta', musepack: 'mpc', mp3: 'mp3', aac: 'm4a', opus: 'opus', vorbis: 'ogg', speex: 'ogg', ac3: 'ac3', ec3: 'ec3' };
  if (byCodec[codec]) return byCodec[codec];
  const byContainer = { isobmff: 'm4a', ogg: 'ogg', riff: 'wav', form: 'aiff', ape: 'ape', wavpack: 'wv', tta: 'tta', matroska: 'mka' };
  return byContainer[container] || 'bin';
}
function headline(report) {
  let h = `${report.container_label} container, ${report.codec_label} audio`;
  const a = report.audio;
  if (a.sample_rate && a.channels) {
    h += `, ${a.bit_depth ? a.bit_depth + '-bit ' : ''}${a.sample_rate} Hz ${a.channels} ch`;
    if (a.duration_seconds) h += `, ${formatDuration(a.duration_seconds)}`;
  } else if (a.duration_seconds) h += `, ${formatDuration(a.duration_seconds)}`;
  if (report.lossless === false) h += ', LOSSY';
  else if (report.lossless === true) h += ', lossless';
  return h;
}
function iterAudioFiles(root, extensions = null) {
  const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
  if (isFile(root)) return [String(root)];
  let exts = null;
  if (extensions) exts = new Set([...extensions].map(e => { e = String(e).toLowerCase(); return e.startsWith('.') ? e : '.' + e; }));
  else exts = new Set(AUDIO_EXTENSIONS);
  const out = [];
  const stack = [String(root)];
  while (stack.length) {
    const d = stack.pop();
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    entries.sort((a, b) => a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1);
    for (const e of entries) {
      const full = path.join(d, e.name);
      try {
        if (e.isDirectory()) stack.push(full);
        else if (e.isFile() && exts.has(path.extname(e.name).toLowerCase())) out.push(full);
      } catch {}
    }
  }
  return out.sort((a, b) => a.toLowerCase() < b.toLowerCase() ? -1 : 1);
}
// Album-context corroboration (fallback layer for --deep). Never creates or
// raises a finding on its own: it only rewords an existing band_limited
// warning and adds notes, from facts the deep scan already computed. This is
// what resolves the documented failure classes a per-file rule cannot see:
// a lone cliff whose album-mates run full-band (PORTER 06: master-side filter)
// and a borderline non-firing track among firing mates (NOVOB 06).
function annotateAlbumContext(reps) {
  const withSpectral = reps.filter(r => r.spectral);
  if (!withSpectral.length) return;
  const firedCount = withSpectral.filter(r => r.spectral.likely_lossy).length;
  for (const rep of reps) {
    const others = withSpectral.filter(r => r !== rep);
    if (!others.length) continue;
    const firingOthers = others.filter(r => r.spectral.likely_lossy);
    const finding = rep.findings.find(f => f.code === 'band_limited');
    if (finding) {
      if (firingOthers.length >= 1) {
        finding.message += `; ${firedCount} of ${withSpectral.length} tracks in this folder show the same shape`;
      } else {
        const mateRolloffs = others.map(r => r.spectral.rolloff_hz || 0);
        if (mateRolloffs.every(v => v > SPEC.cutoffLimit)) {
          const lowest = Math.min(...mateRolloffs);
          finding.message += `; the only cliff in this folder -- the other tracks' bands extend past ${(lowest / 1000).toFixed(1)} kHz, so a master-side filter can produce this same shape (heuristic, not proof)`;
        }
      }
    } else if (rep.spectral) {
      // borderline class: band ends low without a verdict while mates fired
      const s = rep.spectral;
      if (!s.likely_lossy && firingOthers.length >= 1 && s.rolloff_hz && s.rolloff_hz <= SPEC.cutoffLimit) {
        rep.notes.push(`band ends at ${(s.rolloff_hz / 1000).toFixed(1)} kHz without a verdict while ${firingOthers.length} album-mate(s) were flagged -- worth a manual look`);
      }
    } else if (firingOthers.length >= 1) {
      rep.notes.push(`spectral shape not measurable while ${firingOthers.length} album-mate(s) were flagged -- worth a manual look`);
    }
  }
}
// Bounded-concurrency mapper that preserves list order: lane workers pull
// the next index and results land in their original positions.
async function mapLimit(items, limit, fn) {
  if (!(limit > 1) || items.length <= 1) {
    const out = [];
    for (const it of items) out.push(await fn(it));
    return out;
  }
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  }));
  return out;
}
async function checkPaths(paths, opts = {}) {
  const { extensions = null, verify = false, deep = false, concurrency = 1, cacheRoot = null, progress = null, onReport = null } = opts || {};
  const files = [];
  for (const p of (paths || [])) files.push(...iterAudioFiles(p, extensions));
  const summary = { scanned: 0, ok: 0, suspect: 0, bad: 0, lossy: 0, not_lossless_claimed: 0, need_remux: 0, unverifiable: 0, cache_hits: 0, reports: [] };
  // cacheRoot opts in to the per-root result cache: unchanged files reuse
  // their stored report instead of being re-probed (the GUI always passes
  // the scanned folder; the CLI stays cache-free and fully fresh).
  const cache = cacheRoot ? flaccache.loadCheckCache(cacheRoot) : null;
  let n = 0;
  // iterAudioFiles returns a sorted list, so each directory's files are
  // contiguous; probe per-directory batches so album context can annotate
  // before reports are emitted (order of emission is unchanged).
  const batches = [];
  let cur = null, curDir = null;
  for (const f of files) {
    const d = path.dirname(f);
    if (d !== curDir) { cur = []; batches.push(cur); curDir = d; }
    cur.push(f);
  }
  try {
    for (const batch of batches) {
      // concurrency > 1 probes several files of the batch at once — probe is
      // subprocess-bound (ffprobe/ffmpeg/flac), so lanes overlap naturally.
      // mapLimit preserves list order, so emission order and the album-context
      // annotation below are unchanged. Cache hits short-circuit the probe;
      // misses are stored raw (pre-annotation) so annotation stays per-scan.
      const reps = await mapLimit(batch, concurrency, async (f) => {
        if (cache) {
          const hit = flaccache.cacheHit(cache, f, verify, deep);
          if (hit) { summary.cache_hits++; return hit; }
        }
        const rep = await probe(f, { verify, deep });
        if (cache) flaccache.cacheStore(cache, f, rep, verify, deep);
        return rep;
      });
      if (deep) annotateAlbumContext(reps);
      for (const rep of reps) {
        n++;
        summary.scanned++;
        if (rep.status === 'info') summary.ok++;
        else if (rep.status === 'warning') summary.suspect++;
        else summary.bad++;
        if (rep.is_lossy) summary.lossy++;
        if (rep.extension === '.flac' && rep.lossless !== true) summary.not_lossless_claimed++;
        if (rep.needs_remux) summary.need_remux++;
        if (rep.verify.ok == null) summary.unverifiable++;
        summary.reports.push(rep);
        try { if (progress) progress(n, files.length); } catch {}
        if (onReport) onReport(summary, rep, n, files.length);
      }
    }
  } finally {
    // save even when an onReport exception cancels the scan — probed files
    // keep their upgraded entries for the next run
    if (cache) flaccache.saveCheckCache(cache, cacheRoot);
  }
  return summary;
}
function formatReport(report, verbose = true) {
  const lines = [];
  lines.push(`${String(report.status).padEnd(8)} ${report.path}`);
  lines.push(`    ${headline(report)}`);
  if (report.brand) lines.push(`    brand: ${report.brand}`);
  if (report.verify.method && report.verify.method !== 'none') {
    const v = report.verify.ok === true ? 'pass' : report.verify.ok === false ? 'FAIL' : 'not verified';
    lines.push(`    verify (${report.verify.method}): ${v} -- ${report.verify.detail}`);
  }
  for (const f of report.findings) {
    const mark = f.severity === 'error' ? '!!' : f.severity === 'warning' ? ' !' : '  ';
    lines.push(`    ${mark} [${f.code}] ${f.message}`);
    if (verbose && f.fix) lines.push(`       -> ${f.fix}`);
  }
  for (const note of report.notes) lines.push(`    -  ${note}`);
  if (report.error) lines.push(`    !! ${report.error}`);
  return lines.join('\n');
}
function formatSummary(s) {
  const parts = [`Checked ${s.scanned} file(s)`];
  if (s.bad) parts.push(`${s.bad} bad`);
  if (s.suspect) parts.push(`${s.suspect} suspect`);
  if (s.need_remux) parts.push(`${s.need_remux} needing a lossless remux`);
  if (s.lossy) parts.push(`${s.lossy} lossy`);
  else if (s.not_lossless_claimed) parts.push(`${s.not_lossless_claimed} not lossless`);
  if (!s.bad && !s.suspect) parts.push('no problems found');
  return parts.join('; ') + '.';
}

// ---- spectrogram PNG (pure JS) ----
const RAMP = [[6, 6, 14], [44, 18, 96], [140, 30, 112], [230, 110, 40], [255, 214, 70], [255, 250, 235]];
const STOPS = [0.0, 0.30, 0.55, 0.75, 0.90, 1.0];
function rampColor(t) {
  t = Math.max(0, Math.min(1, t));
  for (let i = 1; i < STOPS.length; i++) {
    if (t <= STOPS[i]) {
      const t0 = STOPS[i - 1], t1 = STOPS[i];
      const f = (t - t0) / (t1 - t0 || 1);
      const a = RAMP[i - 1], b = RAMP[i];
      return [Math.round(a[0] + (b[0] - a[0]) * f), Math.round(a[1] + (b[1] - a[1]) * f), Math.round(a[2] + (b[2] - a[2]) * f)];
    }
  }
  return RAMP[RAMP.length - 1];
}
function crc32(buf) {
  let table = crc32._t;
  if (!table) {
    table = new Int32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      table[i] = c;
    }
    crc32._t = table;
  }
  let crc = -1;
  for (let i = 0; i < buf.length; i++) crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ -1) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([td, data])));
  return Buffer.concat([len, td, data, crc]);
}
async function renderSpectrogram(filePath, durationSec = 0, width = 720, height = 360, markHz = 0, span = 45) {
  try {
    if (width < 16 || height < 16) return null;
    const dur = durationSec || 3;
    const useSpan = Math.max(2, Math.min(span, dur));
    const start = Math.max(0, (dur - useSpan) / 2);
    const totalSamples = Math.floor(useSpan * SPEC.rate);
    const step = Math.max(1, Math.floor((totalSamples - SPEC.fft) / (width - 1)));
    const H = hann(SPEC.fft);
    const binHz = SPEC.rate / SPEC.fft;
    // Decode the whole span once and window it in memory: one ffmpeg call
    // for the entire spectrogram instead of one per pixel column.
    const pcm = decodeWindow(filePath, start, useSpan);
    let peak = 0;
    const colMags = [];
    for (let x = 0; x < width; x++) {
      const off = x * step;
      if (!pcm || off + SPEC.fft > pcm.length) { colMags.push(null); continue; }
      const seg = pcm.slice(off, off + SPEC.fft);
      for (let k = 0; k < seg.length; k++) seg[k] *= H[k];
      const mag = fftMagnitudeSpectrum(seg);
      colMags.push(mag);
      for (let k = 0; k < mag.length; k++) if (mag[k] > peak) peak = mag[k];
    }
    if (!peak || peak <= 0) return null;
    // rows: log axis 30..22050
    const fLo = 30, fHi = 22050;
    const rowFreq = (y) => fLo * Math.pow(fHi / fLo, 1 - (y + 0.5) / height); // y=0 top = high freq
    const pixels = Buffer.alloc(width * height * 3);
    for (let x = 0; x < width; x++) {
      const mag = colMags[x];
      for (let y = 0; y < height; y++) {
        const f = rowFreq(y);
        const k = Math.max(0, Math.min(mag ? mag.length - 1 : 0, Math.round(f / binHz)));
        let db = -90;
        if (mag) db = 20 * Math.log10(Math.max(mag[k], 1e-12) / peak);
        const t = Math.max(0, Math.min(1, (db + 90) / 90));
        let [r, g, b] = rampColor(t);
        if (markHz > 0) {
          const fm = rowFreq(y);
          const fUp = y > 0 ? rowFreq(y - 1) : fHi, fDn = y < height - 1 ? rowFreq(y + 1) : fLo;
          if (markHz <= Math.max(fUp, fm) && markHz >= Math.min(fm, fDn)) { r = 0; g = 255; b = 0; }
        }
        const o = (y * width + x) * 3;
        pixels[o] = r; pixels[o + 1] = g; pixels[o + 2] = b;
      }
    }
    const zlib = require('zlib');
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
    const rows = [];
    for (let y = 0; y < height; y++) rows.push(Buffer.concat([Buffer.from([0]), pixels.slice(y * width * 3, (y + 1) * width * 3)]));
    const idat = zlib.deflateSync(Buffer.concat(rows));
    const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
  } catch { return null; }
}

module.exports = {
  AUDIO_EXTENSIONS, SPEC,
  identify, readMp4: readMp4, parseStreaminfo, readFlacMetadata,
  probe, checkPaths, formatReport, formatSummary, headline,
  verifyWithFlac, decodedMd5, verifyFlacStream, fileMd5,
  spectralFacts, renderSpectrogram, iterAudioFiles,
  haveFfmpeg, haveFfprobe, haveFlac,
  hann, fftMagnitudeSpectrum, decodeWindow, annotateAlbumContext,
  applySpectralProfile, activeSpectralProfile,
};
