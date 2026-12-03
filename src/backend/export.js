'use strict';
// CSV/TXT exports of issue lists and track lists (C21) — port of
// LyricMan's export_results/export_tracklist. Pure string builders
// (UTF-8 with BOM so spreadsheets open the CSV correctly); the save
// path always comes from a native dialog in main.
const CSV_BOM = '\uFEFF';

function csvEscape(v) {
  const s = String(v == null ? '' : v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function toCsv(headers, rows) {
  return CSV_BOM
    + [headers, ...rows].map(r => r.map(csvEscape).join(',')).join('\r\n')
    + '\r\n';
}

// ---- issues (C05 payload) ----
function issuesCsv(issues) {
  const rows = [];
  for (const t of (issues.tracks || [])) {
    rows.push(['track', t.path, t.artist, t.album, t.title, t.issues.join('; ')]);
  }
  for (const a of (issues.albums || [])) {
    rows.push(['album', a.folder, a.artist, a.album, '', a.issue]);
  }
  for (const a of (issues.artists || [])) {
    rows.push(['artist', a.folder, a.artist, '', '', a.issue]);
  }
  return toCsv(['kind', 'path', 'artist', 'album', 'title', 'issues'], rows);
}
function issuesTxt(issues) {
  const lines = [];
  const c = issues.counts || { by_kind: {} };
  lines.push(`Library issues — ${c.tracks || 0} track(s), ${c.albums || 0} album(s), ${c.artists || 0} artist(s)`);
  for (const [k, n] of Object.entries(c.by_kind || {})) lines.push(`  ${k}: ${n}`);
  lines.push('');
  if ((issues.tracks || []).length) {
    lines.push('Tracks:');
    for (const t of issues.tracks) lines.push(`  ${t.artist} — ${t.album} — ${t.title}  [${t.issues.join(', ')}]`);
    lines.push('');
  }
  if ((issues.albums || []).length) {
    lines.push('Albums:');
    for (const a of issues.albums) lines.push(`  ${a.artist} — ${a.album}  [${a.issue}]`);
    lines.push('');
  }
  if ((issues.artists || []).length) {
    lines.push('Artists:');
    for (const a of issues.artists) lines.push(`  ${a.artist}  [${a.issue}]`);
  }
  return lines.join('\n') + '\n';
}

// ---- track lists ----
const fmtDur = (s) => (s == null ? '' : `${Math.floor(Number(s) / 60)}:${String(Number(s) % 60).padStart(2, '0')}`);
function trackRows(artists, scope) {
  const rows = [];
  for (const a of (artists || [])) {
    if (scope && scope.artist && a.name !== scope.artist) continue;
    for (const b of (a.albums || [])) {
      if (scope && scope.album && b.name !== scope.album) continue;
      for (const t of (b.tracks || [])) {
        rows.push([
          a.name, b.name,
          t.disc == null ? '' : t.disc,
          t.index_num == null ? '' : t.index_num,
          t.title, fmtDur(t.duration),
          t.lrc_path || '', t.lrc_synced === true ? 'synced' : (t.lrc_synced === false ? 'plain' : ''),
          t.instrumental ? 'instrumental' : '',
          t.path,
        ]);
      }
    }
  }
  return rows;
}
const TRACK_HEADERS = ['artist', 'album', 'disc', 'track', 'title', 'duration', 'lrc', 'lrc_status', 'note', 'path'];
function tracklistCsv(artists, scope) {
  return toCsv(TRACK_HEADERS, trackRows(artists, scope));
}
function tracklistTxt(artists, scope) {
  const lines = [];
  for (const a of (artists || [])) {
    if (scope && scope.artist && a.name !== scope.artist) continue;
    for (const b of (a.albums || [])) {
      if (scope && scope.album && b.name !== scope.album) continue;
      lines.push(`${a.name} — ${b.name}`);
      for (const t of (b.tracks || [])) {
        const disc = t.disc == null ? '' : `d${t.disc} `;
        const no = t.index_num == null ? '' : `${String(t.index_num).padStart(2, '0')} `;
        const dur = t.duration == null ? '' : ` [${fmtDur(t.duration)}]`;
        const note = t.instrumental ? ' (instrumental)' : (t.lrc_synced === false ? ' (plain lrc)' : '');
        lines.push(`  ${disc}${no}${t.title}${dur}${note}`);
      }
      lines.push('');
    }
  }
  return lines.join('\n').replace(/\n+$/, '\n');
}

module.exports = { CSV_BOM, csvEscape, toCsv, issuesCsv, issuesTxt, tracklistCsv, tracklistTxt, trackRows };
