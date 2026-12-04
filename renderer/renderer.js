'use strict';
/* Albuman Electron renderer — single window over the backend IPC bridge. */
const api = (ch, ...args) => window.albuman.invoke(ch, ...args).then(r => {
  // Main wraps results as { ok:true, result }; tolerate raw values too
  // (older handlers / errors) so image loading never throws 'ipc failed'.
  if (r && typeof r === 'object' && 'ok' in r) {
    if (r.ok !== true) throw new Error(r.error || 'ipc failed');
    return r.result;
  }
  return r;
});
// Image helpers: fs:readImageB64 returns { b64, mime } (or a legacy b64 string).
const imgB64 = (v) => {
  if (!v) return null;
  if (typeof v === 'string') return v;
  return v.b64 || null;
};
const imgUrl = (v, fallbackMime) => {
  if (!v) return null;
  if (typeof v === 'string') return `data:${fallbackMime || 'image/jpeg'};base64,${v}`;
  if (v.b64) return `data:${v.mime || fallbackMime || 'image/jpeg'};base64,${v.b64}`;
  return null;
};

const state = {
  root: null, artists: [], curArtist: null, curAlbum: null,
  tagTouched: new Set(), tagLoading: false, tagValues: {},
  lyricsStop: false, settings: {},
  playlists: [], plSel: null, // per-root playlists (manager editing tab)
};

const $ = (id) => document.getElementById(id);
const status = (t) => { $('status-text').textContent = t; };
// Per-tab status lines (T3): colour carries meaning — .ok success, .err
// failure, .warn warning/action-needed; plain text stays neutral (the
// old global warn-gold made successes and prompts look identical).
function setStatus(id, text, kind) {
  const el = $(id);
  el.textContent = text;
  el.className = kind ? `status ${kind}` : 'status';
}
// Same semantics for modal status lines (#m-err, #m-out, #mb-err, …).
function setModalStatus(m, sel, text, kind) {
  const el = m.querySelector(sel);
  el.textContent = text;
  el.className = kind ? `status ${kind}` : 'status';
}
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ---------- modal helper ----------
function modal(html) {
  const root = $('modal-root');
  root.innerHTML = `<div class="modal-back"><div class="modal">${html}</div></div>`;
  const back = root.firstElementChild;
  back.addEventListener('mousedown', (e) => { if (e.target === back) closeModal(); });
  return root.querySelector('.modal');
}
function closeModal() {
  const back = document.querySelector('#modal-root .modal-back');
  if (!back) return;
  back.classList.add('closing');
  setTimeout(() => back.remove(), 140); // matches modal-back-out duration
}

// ---------- Now playing sidebar (manager mode, view-only) ----------
// The engine lives in player-engine.js. Mode separation (owner rule):
// the manager shell only *observes* a running playback session — this
// collapsible sidebar shows the current track and the queue read-only.
// There is deliberately no play/queue/transport control here; everything
// that starts or steers playback lives in the player shell.
const pbFmt = (s) => {
  if (!Number.isFinite(s) || s < 0) return '0:00';
  s = Math.floor(s);
  const m = Math.floor(s / 60), h = Math.floor(m / 60);
  const two = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${two(m % 60)}:${two(s % 60)}` : `${m}:${two(s % 60)}`;
};
let qsQueueStamp = -1;
function renderQueueSideList(queue) {
  const ol = $('qs-list');
  ol.innerHTML = '';
  const curItem = queue.pos >= 0 ? queue.order[queue.pos] : -1;
  queue.order.forEach((itemIdx, orderPos) => {
    const t = queue.items[itemIdx];
    if (!t) return;
    const li = document.createElement('li');
    li.textContent = t.title || t.path.split('/').pop();
    if (itemIdx === curItem) li.className = 'cur';
    else if (queue.pos >= 0 && orderPos < queue.pos) li.className = 'past';
    ol.appendChild(li);
  });
}
function wireQueueSide() {
  const side = $('queueside');
  $('qs-hide').onclick = () => {
    $('qs-panel').hidden = true;
    $('qs-collapsed').hidden = false;
  };
  $('qs-collapsed').onclick = () => {
    $('qs-collapsed').hidden = true;
    $('qs-panel').hidden = false;
  };
  // The single playback control allowed in manager mode (owner request):
  // play/pause the running queue. Everything else stays view-only.
  $('qs-playpause').onclick = () => playerEngine.toggle();
  playerEngine.on((s, ev, detail) => {
    if (!s.hasSession) { side.hidden = true; return; }
    side.hidden = false;
    const t = s.current;
    $('qs-title').textContent = t ? (t.title || t.path.split('/').pop()) : '—';
    $('qs-sub').textContent = t ? [t.artist, t.album].filter(Boolean).join(' · ') : '';
    $('qs-state').textContent = s.playing ? 'playing' : 'paused';
    $('qs-playpause').innerHTML = AlbumanIcons.svg(s.playing ? 'pause' : 'play');
    $('qs-time').textContent = `${pbFmt(s.position)} / ${pbFmt(s.duration)}`;
    const stamp = `${s.queue.items.length}:${s.queue.pos}:${s.queue.shuffle}:${s.queue.repeat}:${s.queue.seed}`;
    if (stamp !== qsQueueStamp) {
      qsQueueStamp = stamp;
      renderQueueSideList(s.queue);
    }
    if (ev === 'error') status(String(detail || 'playback error'));
  });
}
// Sessions are per-root: only a state saved under the currently opened
// root is restored (paused at the saved position — restoring never
// autoplays, the user presses play in the player shell).
async function restorePlayerSession() {
  try {
    const st = await api('player:loadState');
    if (st && st.root === state.root) playerEngine.restore(st);
  } catch {}
}

// ---------- playlists (manager editing tab, phase 4) ----------
// Per-root CRUD over the playlists:* worker channels (the backend module
// owns its file — no paths cross the boundary). Editing is a manager-mode
// surface only (owner's separation rule); the player shell reads and
// plays playlists but cannot change them.
function playlistRef(t) {
  return {
    path: t.path, title: t.title,
    artist: t.artist || (state.curAlbum ? state.curAlbum.artist : ''),
    album: t.album || (state.curAlbum ? state.curAlbum.name : ''),
    duration: t.duration || 0,
  };
}
function selectedPlaylist() {
  return state.playlists.find(p => p.id === state.plSel) || state.playlists[0] || null;
}
async function savePlaylistTracks(pl, tracks) {
  const r = await api('playlists:setTracks', state.root, pl.id, tracks).catch(e => {
    setStatus('pl-status', String((e && e.message) || e), 'err');
    return null;
  });
  if (r) { state.playlists = await api('playlists:list', state.root); renderPlaylistDetail(); }
  return r;
}
async function refreshPlaylistsTab() {
  if (!state.root) {
    state.playlists = []; state.plSel = null;
    $('pl-list').innerHTML = '';
    $('pl-tracks').innerHTML = '';
    $('pl-detail-title').textContent = 'Tracks';
    return;
  }
  state.playlists = await api('playlists:list', state.root).catch(() => []);
  if (state.plSel && !state.playlists.some(p => p.id === state.plSel)) state.plSel = null;
  const ul = $('pl-list'); ul.innerHTML = '';
  for (const p of state.playlists) {
    const li = document.createElement('li');
    li.textContent = `${p.name} (${p.tracks.length})`;
    li.dataset.id = p.id;
    if (p.id === (state.plSel || (state.playlists[0] && state.playlists[0].id))) li.classList.add('sel');
    li.onclick = () => { state.plSel = p.id; refreshPlaylistsTab(); };
    ul.appendChild(li);
  }
  state.plSel = selectedPlaylist() ? selectedPlaylist().id : null;
  renderPlaylistDetail();
}
function renderPlaylistDetail() {
  const pl = selectedPlaylist();
  const ol = $('pl-tracks');
  ol.innerHTML = '';
  $('pl-detail-title').textContent = pl ? `${pl.name} — ${pl.tracks.length} track(s)` : 'Tracks';
  if (!pl) { $('pl-hint').hidden = false; return; }
  $('pl-hint').hidden = pl.tracks.length > 0;
  pl.tracks.forEach((t, i) => {
    const li = document.createElement('li');
    li.className = 'pl-track';
    li.innerHTML = `<span class="muted">${i + 1}</span><span>${esc(t.title || t.path.split('/').pop())}</span><span class="muted">${esc(t.artist || '')}</span>`;
    const acts = document.createElement('span');
    acts.className = 'p-trackacts';
    const up = document.createElement('button');
    up.className = 'p-mini'; up.textContent = '↑'; up.title = 'Move up';
    up.onclick = () => {
      if (i === 0) return;
      const tracks = pl.tracks.slice();
      [tracks[i - 1], tracks[i]] = [tracks[i], tracks[i - 1]];
      savePlaylistTracks(pl, tracks);
    };
    const down = document.createElement('button');
    down.className = 'p-mini'; down.textContent = '↓'; down.title = 'Move down';
    down.onclick = () => {
      if (i + 1 >= pl.tracks.length) return;
      const tracks = pl.tracks.slice();
      [tracks[i + 1], tracks[i]] = [tracks[i], tracks[i + 1]];
      savePlaylistTracks(pl, tracks);
    };
    const del = document.createElement('button');
    del.className = 'p-mini'; del.innerHTML = AlbumanIcons.svg('close'); del.title = 'Remove from playlist';
    del.onclick = () => savePlaylistTracks(pl, pl.tracks.filter((_, k) => k !== i));
    acts.append(up, down, del);
    li.appendChild(acts);
    ol.appendChild(li);
  });
}
function wirePlaylists() {
  $('pl-create').onclick = async () => {
    const name = ($('pl-new-name').value || '').trim();
    if (!name) { setStatus('pl-status', 'Enter a playlist name first.', 'warn'); return; }
    const r = await api('playlists:create', state.root, name).catch(e => {
      setStatus('pl-status', String((e && e.message) || e), 'err'); return null;
    });
    if (r) {
      $('pl-new-name').value = '';
      setStatus('pl-status', `Created "${r.name}".`, 'ok');
      state.plSel = r.id;
      refreshPlaylistsTab();
    }
  };
  $('pl-rename').onclick = async () => {
    const pl = selectedPlaylist();
    if (!pl) { setStatus('pl-status', 'Select a playlist first.'); return; }
    const name = prompt('Rename playlist:', pl.name);
    if (!name) return;
    const r = await api('playlists:rename', state.root, pl.id, name).catch(e => {
      setStatus('pl-status', String((e && e.message) || e), 'err'); return null;
    });
    if (r) refreshPlaylistsTab();
  };
  $('pl-delete').onclick = async () => {
    const pl = selectedPlaylist();
    if (!pl) { setStatus('pl-status', 'Select a playlist first.'); return; }
    if (!confirm(`Delete playlist "${pl.name}"? (The audio files are not touched.)`)) return;
    await api('playlists:delete', state.root, pl.id).catch(e => {
      setStatus('pl-status', String((e && e.message) || e), 'err'); return null;
    });
    state.plSel = null;
    refreshPlaylistsTab();
  };
  $('pl-export').onclick = async () => {
    const pl = selectedPlaylist();
    if (!pl) { setStatus('pl-status', 'Select a playlist first.'); return; }
    if (!pl.tracks.length) { setStatus('pl-status', 'The playlist is empty.', 'warn'); return; }
    const text = await api('playlists:m3u', state.root, pl.id).catch(e => {
      setStatus('pl-status', String((e && e.message) || e), 'err'); return null;
    });
    if (text == null) return;
    const target = await api('dialog:saveFile', `${pl.name.replace(/[\\/:*?"<>|]/g, '_')}.m3u`).catch(() => null);
    if (!target) return;
    const ok = await api('export:write', target, text).catch(e => {
      setStatus('pl-status', String((e && e.message) || e), 'err'); return null;
    });
    if (ok) setStatus('pl-status', `Exported ${target}`, 'ok');
  };
  // Add the Tags tab's current selection to a playlist (manager editing).
  $('btn-tags-playlist').onclick = () => openAddToPlaylist();
}
// Shared commit path for "add to playlist" (manager Tags tab and the
// player's card right-click menus): appends track refs to an existing or
// newly created playlist. Returns { pl } or { error }.
async function commitPlaylistAdd(plId, newName, tracks) {
  try {
    if (newName) {
      const created = await api('playlists:create', state.root, newName);
      plId = created.id;
    }
    const list = await api('playlists:list', state.root);
    const pl = list.find(p => p.id === plId);
    if (!pl) throw new Error('no such playlist');
    await api('playlists:setTracks', state.root, plId, pl.tracks.concat(tracks));
    state.playlists = await api('playlists:list', state.root);
    state.plSel = plId;
    return { pl };
  } catch (e) {
    return { error: String((e && e.message) || e) };
  }
}
function playlistPickerModal(trackCount, onOk) {
  const opts = state.playlists.map(p => `<option value="${esc(p.id)}">${esc(p.name)} (${p.tracks.length})</option>`).join('');
  const m = modal(`<h3>Add ${trackCount} track(s) to playlist</h3>
    <label>Playlist<br><select id="m-pl">${opts}</select></label>
    <label>…or create new: <input id="m-pl-new" type="text" placeholder="New playlist name"></label>
    <div class="row"><button id="m-pl-ok" class="primary">Add</button><button id="m-cancel">Cancel</button></div>
    <div id="m-pl-status" class="status"></div>`);
  m.querySelector('#m-cancel').onclick = closeModal;
  m.querySelector('#m-pl-ok').onclick = async () => {
    const newId = m.querySelector('#m-pl-new').value.trim();
    const plId = m.querySelector('#m-pl').value;
    const r = await commitPlaylistAdd(plId, newId, onOk());
    if (r.error) { setModalStatus(m, '#m-pl-status', r.error, 'err'); return; }
    status(`Added ${trackCount} track(s) to "${r.pl.name}".`);
    closeModal();
    refreshPlaylistsTab();
  };
  return m;
}
function openAddToPlaylist() {
  const tracks = selectedTagTracks().map(playlistRef);
  if (!tracks.length || !state.root) return;
  playlistPickerModal(tracks.length, () => tracks);
}

// ---------- startup ----------
async function init() {
  wireToolbar(); wireTabs(); wireAlbumArt(); wireArtistArt(); wireLyrics(); wireTags(); wirePlaylists(); wireUpdates(); wireQueueSide(); wirePlayerUI();
  const rc = $('issues-recompute');
  if (rc) rc.onclick = () => refreshIssues();
  const ex = $('issues-export');
  if (ex) ex.onclick = openExport;
  const dupes = $('issues-dupes');
  if (dupes) dupes.onclick = openDuplicates;


  try { state.settings = await api('settings:get'); } catch { state.settings = {}; }
  applyTheme(state.settings.theme);
  // primary shell: `primary_mode` setting ('manager' default) — the owner
  // wants the player mode selectable as the primary, both switchable live
  setMode(state.settings.primary_mode === 'player' ? 'player' : 'manager', false);
  const last = state.settings.last_root || null;
  if (last) await loadRoot(last, true);
  else status('Open… to choose a library root.');
}
document.addEventListener('DOMContentLoaded', init);

async function loadRoot(root, useCache = true) {
  state.root = root;
  status(`Loading ${root}…`);
  let artists = null;
  if (useCache) { try { artists = await api('library:loadCache', root); } catch {} }
  if (!artists) {
    const res = await api('library:scan', root);
    artists = res;
    try {
      const sig = await api('library:signature', root);
      await api('library:saveCache', root, artists, sig);
    } catch {}
  }
  state.artists = artists || [];
  state.curArtist = null; state.curAlbum = null;
  clearUiArtCaches(); // player-side card art may be stale after a rescan
  $('root-label').textContent = root;
  try { state.settings = await api('settings:merge', { last_root: root }); } catch {}
  playerEngine.setRoot(root);
  renderTree();
  refreshAllTabs();
  status(`Loaded ${state.artists.length} artist(s) from ${root}.`);
  restorePlayerSession();
  pRefresh();
}

function allAlbums() {
  const out = [];
  for (const a of state.artists) for (const b of (a.albums || [])) out.push({ artist: a, album: b });
  return out;
}

// Heavy library-wide loops and the FLAC check read the worker_threads
// setting (1–16, default 1): with more than one, several IPC calls run at
// once, each landing on its own backend worker thread in main's pool.
function clampThreads(n) {
  return Number.isFinite(n) ? Math.min(16, Math.max(1, Math.floor(n))) : 1;
}
function threadLimit() {
  return clampThreads(Number(state.settings && state.settings.worker_threads));
}
// Bounded-concurrency forEach: lanes pull the next item until the list is
// exhausted. limit 1 keeps the original strictly sequential behaviour.
async function poolEach(items, limit, fn) {
  if (!(limit > 1) || items.length <= 1) { for (const it of items) await fn(it); return; }
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  }));
}

// ---------- tree ----------
function trackCounts(album) {
  let missLrc = 0, missTags = 0, untag = 0;
  for (const t of (album.tracks || [])) {
    if (!t.lrc_path && !t.instrumental) missLrc++;
    const info = t.tags;
    if (!info || !info.backend) untag++;
    else {
      const req = ['title', 'artist', 'tracknumber', 'album', 'albumartist', 'date'];
      if (req.some(k => !((info.values || {})[k] || [])[0] || !String(((info.values || {})[k] || [])[0]).trim())) missTags++;
    }
  }
  return { missLrc, missTags, untag };
}
function renderTree() {
  const q = ($('tree-filter').value || '').toLowerCase();
  const tree = $('tree');
  tree.innerHTML = '';
  for (const a of state.artists) {
    if (q && !a.name.toLowerCase().includes(q) && !(a.albums || []).some(b => b.name.toLowerCase().includes(q))) continue;
    const ad = document.createElement('div');
    ad.className = 't-artist' + (state.curArtist === a ? ' sel' : '');
    const nAlb = (a.albums || []).length;
    let nTracks = 0;
    for (const b of (a.albums || [])) nTracks += (b.tracks || []).length;
    ad.innerHTML = `${esc(a.name)} <span class="t-counts">${nAlb} album${nAlb === 1 ? '' : 's'} · ${nTracks} tracks</span>`;
    ad.onclick = () => selectArtist(a);
    tree.appendChild(ad);
  }
}
function selectArtist(a) {
  state.curArtist = a;
  state.curAlbum = null;
  renderTree();
  refreshAllTabs();
  switchTab('artistart');
}
function selectAlbum(a, b) {
  state.curArtist = a;
  state.curAlbum = b;
  renderTree();
  refreshAllTabs();
  switchTab('albumart');
}

function refreshAllTabs() {
  updateTabVisibility();
  refreshHome();
  refreshIssues();
  refreshAlbumArt();
  refreshArtistArt();
  refreshLyricsTab();
  refreshTagsTab();
  refreshPlaylistsTab();
}

// Contextual tabs: a feature tab exists only while its subject is selected.
// Album Art / Lyrics / Tags need an album; Artist needs an artist.
// When the active tab becomes irrelevant, fall back to the first visible tab.
function visibleTabs() {
  const hasAlbum = !!state.curAlbum;
  const hasArtist = !!state.curArtist;
  return [
    { id: 'home', visible: true },
    { id: 'albumart', visible: hasAlbum },
    { id: 'artistart', visible: hasArtist },
    { id: 'lyrics', visible: hasAlbum },
    { id: 'tags', visible: hasAlbum },
    { id: 'playlists', visible: true },
  ];
}
function updateTabVisibility() {
  const tabs = visibleTabs();
  for (const t of tabs) {
    const btn = document.querySelector(`#tabs button[data-tab="${t.id}"]`);
    if (btn) btn.hidden = !t.visible;
  }
  // While an album is focused the Artist tab is replaced by a back button
  // returning to the artist page.
  const back = $('tabbtn-back');
  const artistBtn = document.querySelector('#tabs button[data-tab="artistart"]');
  if (state.curAlbum) {
    if (artistBtn) artistBtn.hidden = true;
    if (back) {
      back.hidden = false;
      back.textContent = `← ${state.curArtist ? state.curArtist.name : 'Artist'}`;
      back.title = `Back to ${state.curArtist ? state.curArtist.name : 'artist'}`;
    }
  } else if (back) back.hidden = true;
  const active = document.querySelector('#tabs button.active');
  if (active && active.hidden) {
    const first = tabs.find(t => t.visible);
    if (first) switchTab(first.id);
  }
  // Library-level actions need a root, not a selection.
  for (const id of ['btn-flac', 'btn-repair', 'btn-bulk', 'btn-changes']) {
    const el = $(id);
    if (el) el.disabled = !state.root;
  }
  // Topbar context.
  updateTopbarContext();
}
// The topbar reflects what is on screen (the active tab), not just the
// current selection — going back to Home must not keep the artist name.
function updateTopbarContext() {
  const title = $('context-title'), sub = $('context-sub');
  if (!title || !sub) return;
  const active = document.querySelector('#tabs button.active');
  const tab = active ? active.dataset.tab : 'home';
  if (tab && tab !== 'home' && state.curAlbum) {
    title.textContent = state.curAlbum.name;
    sub.textContent = `${state.curAlbum.artist} · ${(state.curAlbum.tracks || []).length} tracks`;
  } else if (tab === 'artistart' && state.curArtist) {
    title.textContent = state.curArtist.name;
    sub.textContent = `${(state.curArtist.albums || []).length} albums`;
  } else if (state.root) {
    title.textContent = 'Home';
    sub.textContent = state.root;
  } else {
    title.textContent = 'Home';
    sub.textContent = 'Pick a library to get started';
  }
}
function switchTab(id) {
  document.querySelectorAll('#tabs button').forEach(x => x.classList.remove('active'));
  document.querySelectorAll('.tab').forEach(x => x.classList.remove('active'));
  const btn = document.querySelector(`#tabs button[data-tab="${id}"]`);
  if (btn) btn.classList.add('active');
  const pane = $(`tab-${id}`);
  if (pane) pane.classList.add('active');
  updateAlbumBanner();
  updateTopbarContext();
}
// Shared album banner: visible on every album tab (Album Art, Lyrics, Tags),
// full-size on Album Art, collapsed to a slim strip on the secondary tabs.
function updateAlbumBanner() {
  const banner = $('album-banner');
  if (!banner) return;
  const active = document.querySelector('#tabs button.active');
  const tab = active ? active.dataset.tab : 'home';
  const show = !!state.curAlbum && (tab === 'albumart' || tab === 'lyrics' || tab === 'tags');
  banner.hidden = !show;
  banner.classList.toggle('collapsed', show && tab !== 'albumart');
}
// ---------- library issue lists (C05) ----------
// Persistent per-root lists derived from the scanned model (no second
// scanner): missing/unsynced .lrc, incomplete tags, untaggable files,
// missing embedded/album/artist art. Recomputed after every model
// refresh so fixes drop out without a full rescan.
const ISSUE_LABELS = {
  missing_lrc: 'no .lrc sidecar', lrc_unsynced: '.lrc not synced',
  incomplete_tags: 'incomplete tags', untaggable: 'untaggable',
  no_embedded_art: 'no embedded art', missing_album_art: 'no album art',
  missing_artist_art: 'no artist art',
};
function issueLabel(kind) { return ISSUE_LABELS[kind] || kind; }
async function refreshIssues() {
  if (!state.root) return;
  const data = await api('issues:compute', state.root, state.artists).catch(() => null);
  if (!data || !data.issues) return;
  const issues = data.issues;
  const chips = $('issues-chips');
  const list = $('issues-list');
  if (!chips || !list) return;
  const kinds = issues.counts.by_kind || {};
  const chipHtml = Object.entries(kinds).map(([k, n]) =>
    `<span class="chip">${esc(issueLabel(k))}: ${n}</span>`).join('');
  chips.innerHTML = chipHtml || '<span class="muted">no issues found</span>';
  const rows = [];
  for (const t of issues.tracks) {
    rows.push(`<div class="row tight"><button class="btn mini" data-track="${esc(t.path)}">open</button><code class="ellipsis">${esc(t.album)} — ${esc(t.title)}</code><span class="muted">${t.issues.map(issueLabel).map(esc).join(', ')}</span></div>`);
  }
  for (const b of issues.albums) {
    rows.push(`<div class="row tight"><button class="btn mini" data-album="${esc(b.folder)}">open</button><code>${esc(b.artist)} — ${esc(b.album)}</code><span class="muted">${esc(issueLabel(b.issue))}</span></div>`);
  }
  for (const a of issues.artists) {
    rows.push(`<div class="row tight"><button class="btn mini" data-artist="${esc(a.folder)}">open</button><code>${esc(a.artist)}</code><span class="muted">${esc(issueLabel(a.issue))}</span></div>`);
  }
  list.innerHTML = rows.join('') || '';
  list.querySelectorAll('button[data-track]').forEach(btn => {
    btn.onclick = () => {
      const hit = findTrackByPath(btn.dataset.track);
      if (hit) selectAlbum(hit.artist, hit.album);
    };
  });
  list.querySelectorAll('button[data-album]').forEach(btn => {
    btn.onclick = () => {
      const hit = allAlbums().find(x => x.album.folder === btn.dataset.album);
      if (hit) selectAlbum(hit.artist, hit.album);
    };
  });
  list.querySelectorAll('button[data-artist]').forEach(btn => {
    btn.onclick = () => {
      const a = state.artists.find(x => x.folder === btn.dataset.artist);
      if (a) selectArtist(a);
    };
  });
}
function findTrackByPath(p) {
  for (const { artist, album } of allAlbums()) {
    const t = (album.tracks || []).find(x => x.path === p);
    if (t) return { artist, album, track: t };
  }
  return null;
}
// Duplicates planner (C02) — report-only: same-audio groups (FLAC
// STREAMINFO MD5 from the check cache, MusicBrainz track ids) and weaker
// "possible duplicate" hints, ranked by quality; album completeness.
// Nothing is moved or written.
async function openDuplicates() {
  if (!state.root) return;
  const m = modal(`<h3>Duplicates Report</h3><div id="m-out" class="muted">scanning (read-only)…</div>
    <div id="m-rows" class="modal-scroll tall"></div>
    <div class="row"><button id="m-cancel">Close</button></div><div id="m-err" class="status"></div>`);
  m.querySelector('#m-cancel').onclick = closeModal;
  const off = window.albuman.on('job:progress', (p) => {
    if (p.channel === 'duplicates:scan') setModalStatus(m, '#m-out', `scanning (read-only)… ${p.done}/${p.total}`);
  });
  let report;
  try {
    report = await api('duplicates:scan', state.artists, state.root).catch(() => null);
  } finally { off(); }
  if (!report) { setModalStatus(m, '#m-out', 'scan failed', 'err'); return; }
  setModalStatus(m, '#m-out',
    `${report.counts.same_audio} same-audio group(s), ${report.counts.possible} possible duplicate(s), ${report.counts.incomplete_albums} incomplete album(s) — report only, nothing is moved`);
  const rows = [];
  for (const g of report.groups) {
    rows.push(`<div><b>${esc(g.kind)}</b> <span class="muted">(${g.count} copies)</span></div>`);
    for (const t of g.tracks) {
      rows.push(`<div class="row tight" style="margin-left:16px">${t.best ? '<span class="chip">best</span>' : '<span class="muted">copy</span>'}<code class="ellipsis">${esc(t.album)} — ${esc(t.title)}</code><span class="muted">${esc(t.format)} · ${(t.size / 1048576).toFixed(1)} MB</span></div>`);
    }
  }
  rows.push('<div style="margin-top:12px"><b>Album completeness</b></div>');
  for (const a of report.albums) {
    const badge = a.complete ? '<span class="muted">complete</span>'
      : `<span class="chip badge">gaps${a.gaps.length ? ': ' + a.gaps.join(',') : ''}</span>`;
    rows.push(`<div class="row tight"><code class="ellipsis fill">${esc(a.artist)} — ${esc(a.album)}</code><span class="muted">${a.tracks} track(s)</span>${badge}${a.incomplete_tags ? `<span class="muted">${a.incomplete_tags} incomplete tag set(s)</span>` : ''}</div>`);
  }
  m.querySelector('#m-rows').innerHTML = rows.join('') || '<span class="muted">no duplicates found</span>';
}

// Export… (C21): issues or track lists as CSV (UTF-8 with BOM) or TXT.
// The save path comes from the native dialog; the write channel refuses
// anything else.
function openExport() {
  const m = modal(`<h3>Export…</h3>
    <select id="m-f">
      <option value="issues-csv">Issues — CSV (spreadsheet)</option>
      <option value="issues-txt">Issues — TXT</option>
      <option value="tracklist-csv">Track list (whole library) — CSV</option>
      <option value="tracklist-txt">Track list (whole library) — TXT</option>
    </select>
    <div class="row"><button id="m-ok" class="primary">Save…</button><button id="m-cancel">Cancel</button></div>
    <div id="m-err" class="status"></div>`);
  m.querySelector('#m-cancel').onclick = closeModal;
  m.querySelector('#m-ok').onclick = async () => {
    const kind = m.querySelector('#m-f').value;
    const [what, format] = kind.split('-');
    const defaultName = `albuman-${what === 'issues' ? 'issues' : 'tracklist'}.${format}`;
    const dest = await api('dialog:saveFile', defaultName).catch(() => null);
    if (!dest) return;
    const content = what === 'issues'
      ? await api('export:issues', state.root, format).catch(() => null)
      : await api('export:tracklist', state.artists, format, null).catch(() => null);
    if (content == null) { setModalStatus(m, '#m-err', 'nothing to export — recalculate the issue list first', 'warn'); return; }
    try {
      await api('export:write', dest, content);
      closeModal();
      status(`exported to ${dest}`);
    } catch (e) {
      setModalStatus(m, '#m-err', String((e && e.message) || e), 'err');
    }
  };
}

function refreshHome() {
  const nArtists = state.artists.length;
  let nAlbums = 0, nTracks = 0;
  for (const a of state.artists) {
    nAlbums += (a.albums || []).length;
    for (const b of (a.albums || [])) nTracks += (b.tracks || []).length;
  }
  $('home-stats').innerHTML = state.root
    ? `<span class="chip">${nArtists} artists</span><span class="chip">${nAlbums} albums</span><span class="chip">${nTracks} tracks</span>`
    : '';
  $('home-sub').textContent = state.root
    ? 'Select an artist, then an album in the sidebar. Tabs appear as they become relevant.'
    : 'Open a library rooted at <Artist>/<Album>/ to manage covers, lyrics and tags.';
}

function wireToolbar() {
  $('tree-filter').addEventListener('input', renderTree);
  $('btn-open').onclick = async () => {
    const p = await api('dialog:openFolder').catch(() => null);
    if (p) loadRoot(p, true);
  };
  $('btn-rescan').onclick = async () => { if (state.root) loadRoot(state.root, false); };
  $('btn-settings').onclick = openSettings;
  $('btn-flac').onclick = openFlacWindow;
  $('btn-repair').onclick = openRepair;
  $('btn-bulk').onclick = openBulk;
  $('btn-changes').onclick = openChanges;
}
function wireTabs() {
  document.querySelectorAll('#tabs button').forEach(b => {
    if (b.id === 'tabbtn-back') { b.onclick = backToArtist; return; }
    b.onclick = () => { if (!b.hidden) switchTab(b.dataset.tab); };
  });
}
function backToArtist() {
  if (!state.curArtist) return;
  state.curAlbum = null;
  renderTree(); refreshAllTabs(); switchTab('artistart');
}

// ---------- album art ----------
function wireAlbumArt() {
  $('btn-album-set').onclick = async () => {
    if (!state.curAlbum) return;
    const p = await api('dialog:openImage').catch(() => null);
    if (!p) return;
    const img = await api('fs:readImageB64', p).catch(() => null);
    const b64 = imgB64(img);
    if (!b64) { setStatus('album-status', 'could not read image', 'err'); return; }
    const dest = await api('art:writeFile', state.curAlbum.folder, b64, 'folder').catch(e => { setStatus('album-status', String(e.message), 'err'); return null; });
    if (dest) { state.curAlbum.art_file = dest; refreshAlbumArt(); status(`Saved ${dest}`); }
  };
  $('btn-album-dl').onclick = async () => {
    if (!state.curAlbum) return;
    setStatus('album-status', 'Searching…');
    const choose = !!(state.settings.choose_mode);
    try {
      if (choose) {
        const choices = await api('art:albumChoices', state.curAlbum.artist, state.curAlbum.name);
        if (!choices.length) { setStatus('album-status', 'no artwork found online', 'warn'); return; }
        pickArtChoice(choices, async (item) => {
          const dest = await api('art:writeFile', state.curAlbum.folder, item.dataB64, 'folder');
          state.curAlbum.art_file = dest; refreshAlbumArt(); closeModal();
        });
      } else {
        const r = await api('art:fetchAlbum', state.curAlbum.folder, state.curAlbum.artist, state.curAlbum.name, true);
        if (r.saved) { state.curAlbum.art_file = r.dest; refreshAlbumArt(); }
        setStatus('album-status', r.saved ? `ok (${r.source})` : r.reason, r.saved ? 'ok' : 'warn');
      }
    } catch (e) { setStatus('album-status', String(e.message), 'err'); }
  };
  $('btn-album-extract').onclick = async () => {
    if (!state.curAlbum || !(state.curAlbum.tracks || []).length) return;
    for (const t of state.curAlbum.tracks) {
      const r = await api('art:extract', t.path).catch(() => null);
      if (r && r.data) {
        const dest = await api('art:writeFile', state.curAlbum.folder, r.data, 'folder');
        state.curAlbum.art_file = dest; refreshAlbumArt(); status('Extracted embedded art.'); return;
      }
    }
    setStatus('album-status', 'no embedded artwork in any track', 'warn');
  };
  $('btn-album-embed').onclick = async () => {
    if (!state.curAlbum) return;
    const art = state.curAlbum.art_file;
    if (!art) { setStatus('album-status', 'no folder art to embed', 'warn'); return; }
    const img = await api('fs:readImageB64', art).catch(() => null);
    const b64 = imgB64(img);
    if (!b64) { setStatus('album-status', 'could not read folder art', 'err'); return; }
    let n = 0;
    for (const t of (state.curAlbum.tracks || [])) {
      if (await api('art:embed', t.path, b64).catch(() => false)) n++;
    }
    setStatus('album-status', `embedded into ${n} file(s)`, 'ok');
  };
  $('btn-album-covercheck').onclick = openCoverCheck;
  $('btn-album-remove').onclick = async () => {
    if (!state.curAlbum || !state.curAlbum.art_file) return;
    if (!confirm('Remove album art file?')) return;
    const fsDel = state.curAlbum.art_file;
    state.curAlbum.art_file = null;
    setStatus('album-status', `(delete ${fsDel} manually — kept safe by default)`);
    refreshAlbumArt();
  };
}
async function refreshAlbumArt() {
  const b = state.curAlbum;
  setStatus('album-status', '');
  if (b) {
    $('banner-title').textContent = b.name;
    $('banner-sub').textContent = `${b.artist} · ${(b.tracks || []).length} tracks`;
    const c = trackCounts(b);
    const chips = [`${(b.tracks || []).length} tracks`];
    if (b.art_file) chips.push('cover on disk');
    else chips.push('no cover');
    if (c.missTags) chips.push(`${c.missTags} tags missing`);
    if (c.missLrc) chips.push(`${c.missLrc} lyrics missing`);
    $('banner-chips').innerHTML = chips.map(t => `<span class="chip">${esc(t)}</span>`).join('');
    const img = $('banner-art');
    if (b.art_file) {
      try {
        const data = await api('fs:readImageB64', b.art_file);
        const url = imgUrl(data);
        if (url) {
          img.onerror = () => { setStatus('album-status', `could not display ${b.art_file}`, 'err'); };
          img.onload = () => { img.onload = null; };
          img.src = url;
        } else {
          img.removeAttribute('src');
          setStatus('album-status', `could not read ${b.art_file}`, 'err');
        }
      } catch (e) {
        img.removeAttribute('src');
        setStatus('album-status', String((e && e.message) || e), 'err');
      }
    } else img.removeAttribute('src');
  }
  updateAlbumBanner();
}
function pickArtChoice(choices, onPick) {
  const m = modal(`<h3>Choose art</h3><div class="choices"></div><div class="row"><button id="m-cancel">Cancel</button></div>`);
  const box = m.querySelector('.choices');
  choices.forEach((c, i) => {
    const fig = document.createElement('figure');
    const url = imgUrl(c.dataB64 ? { b64: c.dataB64, mime: c.mime } : c.data, c.mime);
    fig.innerHTML = `<img src="${url}"><figcaption>${esc(c.source)}</figcaption>`;
    fig.onclick = () => { box.querySelectorAll('figure').forEach(f => f.classList.remove('sel')); fig.classList.add('sel'); fig.dataset.i = i; box.dataset.sel = i; };
    box.appendChild(fig);
  });
  const save = document.createElement('button');
  save.textContent = 'Save Selected'; save.className = 'primary';
  save.onclick = () => {
    const i = box.dataset.sel != null ? Number(box.dataset.sel) : 0;
    onPick(choices[i]);
  };
  m.appendChild(save);
  m.querySelector('#m-cancel').onclick = closeModal;
}

// ---------- artist art ----------
function wireArtistArt() {
  const cur = () => state.curArtist || (state.curAlbum && { name: state.curAlbum.artist, folder: state.curAlbum.folder.replace(/[/\\][^/\\]+$/, '') });
  $('btn-artist-set').onclick = async () => {
    const a = state.curArtist; if (!a) return;
    const p = await api('dialog:openImage').catch(() => null);
    if (!p) return;
    const img = await api('fs:readImageB64', p).catch(() => null);
    const b64 = imgB64(img);
    if (!b64) { setStatus('artist-status', 'could not read image', 'err'); return; }
    const dest = await api('art:writeFile', a.folder, b64, 'artist');
    a.art_file = dest; refreshArtistArt();
  };
  $('btn-artist-dl').onclick = async () => {
    const a = state.curArtist; if (!a) return;
    setStatus('artist-status', 'Searching…');
    if (state.settings.choose_mode) {
      const choices = await api('art:artistChoices', a.name);
      if (!choices.length) { setStatus('artist-status', 'no artist art found online', 'warn'); return; }
      pickArtChoice(choices, async (item) => {
        const dest = await api('art:writeFile', a.folder, item.dataB64, 'artist');
        a.art_file = dest; refreshArtistArt(); closeModal();
      });
    } else {
      const r = await api('art:fetchArtist', a.folder, a.name, true);
      if (r.saved) a.art_file = r.dest;
      setStatus('artist-status', r.saved ? `ok (${r.source})` : r.reason, r.saved ? 'ok' : 'warn');
      refreshArtistArt();
    }
  };
  $('btn-artist-remove').onclick = async () => {
    const a = state.curArtist; if (!a) return;
    if (!confirm('Remove artist art? This deletes the file on disk.')) return;
    if (a.art_file) { try { await api('fs:deleteFile', a.art_file); } catch {} }
    a.art_file = null; refreshArtistArt();
  };
  $('btn-artist-rename').onclick = openRenameArtist;
}
async function openRenameArtist() {
  const a = state.curArtist; if (!a) return;
  const m = modal(`<h3>Rename artist</h3>
    <p class="muted">Renames the artist folder on disk. Tags inside the files are left untouched.</p>
    <input id="m-name" style="width:100%" value="${esc(a.name)}">
    <div class="row" style="margin-top:10px"><button id="m-ok" class="btn primary">Rename</button><button id="m-cancel" class="btn ghost">Cancel</button></div>
    <div id="m-err" class="status"></div>`);
  m.querySelector('#m-cancel').onclick = closeModal;
  m.querySelector('#m-ok').onclick = async () => {
    const next = m.querySelector('#m-name').value.trim();
    if (!next) { setModalStatus(m, '#m-err', 'name cannot be empty', 'warn'); return; }
    if (next === a.name) { closeModal(); return; }
    try {
      const newFolder = await api('library:renameArtist', a.folder, next);
      closeModal();
      if (state.root) await loadRoot(state.root, false);
      const found = state.artists.find(x => x.folder === newFolder)
        || state.artists.find(x => x.name.toLowerCase() === next.toLowerCase());
      if (found) selectArtist(found);
      status(`Renamed artist to ${next}`);
    } catch (e) {
      setModalStatus(m, '#m-err', String((e && e.message) || e), 'err');
    }
  };
}
let albumGridToken = 0;
// Overflow treatment for album-card text lanes: resting state clips with a
// fade (lane-fade); hovering a card marquees only the lanes that actually
// overflow. Distances/durations derive from measured overflow each hover,
// so zoom, resize and font differences stay correct.
function armMarquee(card) {
  const lanes = [...card.querySelectorAll('.a-name, .a-meta')];
  if (!lanes.length) return;
  const start = () => {
    for (const lane of lanes) {
      if (lane.scrollWidth <= lane.clientWidth + 2) continue;
      lane.classList.add('lane-fade');
      const dist = lane.clientWidth - lane.scrollWidth; // negative px
      lane.style.setProperty('--scroll-dist', `${dist}px`);
      lane.style.setProperty('--marquee-dur', `${Math.min(10, Math.max(3, Math.abs(dist) / 40))}s`);
      // restart the animation if re-hovered mid-flight
      lane.classList.remove('lane-scroll');
      void lane.offsetWidth;
      lane.classList.add('lane-scroll');
    }
  };
  const stop = () => lanes.forEach(l => l.classList.remove('lane-scroll'));
  card.addEventListener('mouseenter', start);
  card.addEventListener('mouseleave', stop);
  // mark resting fades once layout is ready
  requestAnimationFrame(() => {
    if (!card.isConnected) return;
    lanes.forEach(l => { if (l.scrollWidth > l.clientWidth + 2) l.classList.add('lane-fade'); });
  });
}
async function renderAlbumGrid() {
  const grid = $('album-grid');
  const a = state.curArtist;
  if (!a) { grid.innerHTML = ''; return; }
  const albums = (a.albums || []);
  if (!albums.length) { grid.innerHTML = '<div class="album-empty">No albums found for this artist.</div>'; return; }
  const token = ++albumGridToken;
  grid.innerHTML = '';
  for (const b of albums) {
    const c = trackCounts(b);
    const card = document.createElement('button');
    card.className = 'album-card' + (state.curAlbum === b ? ' sel' : '');
    const meta = [`${(b.tracks || []).length} tracks`];
    if (c.missLrc) meta.push(`${c.missLrc} lyrics missing`);
    if (c.missTags) meta.push(`${c.missTags} tags missing`);
    card.innerHTML = `<img alt=""><div class="a-name" title="${esc(b.name)}"><span>${esc(b.name)}</span></div><div class="a-meta" title="${esc(meta.join(' · '))}"><span>${esc(meta.join(' · '))}</span></div>`;
    card.onclick = () => selectAlbum(a, b);
    grid.appendChild(card);
    armMarquee(card);
    const img = card.querySelector('img');
    if (b.art_file) {
      api('fs:readImageB64', b.art_file).then(data => {
        if (token !== albumGridToken) return;
        const url = imgUrl(data);
        if (url && img.isConnected) img.src = url;
      }).catch(() => {});
    }
  }
}
async function refreshArtistArt() {
  const a = state.curArtist;
  setStatus('artist-status', '');
  $('artist-title').textContent = a ? a.name : 'No artist selected';
  $('artist-info').textContent = a ? `${(a.albums || []).length} albums` : 'Select an artist in the sidebar to manage their photo.';
  if (a) {
    const chips = [`${(a.albums || []).length} albums`];
    chips.push(a.art_file ? 'photo on disk' : 'no photo');
    $('artist-chips').innerHTML = chips.map(t => `<span class="chip">${esc(t)}</span>`).join('');
  } else $('artist-chips').innerHTML = '';
  const img = $('artist-preview');
  if (a && a.art_file) {
    try {
      const data = await api('fs:readImageB64', a.art_file);
      const url = imgUrl(data);
      if (url) {
        img.onerror = () => { setStatus('artist-status', `could not display ${a.art_file}`, 'err'); };
        img.onload = () => { img.onload = null; };
        img.src = url;
      } else {
        img.removeAttribute('src');
        setStatus('artist-status', `could not read ${a.art_file}`, 'err');
      }
    } catch (e) {
      img.removeAttribute('src');
      setStatus('artist-status', String((e && e.message) || e), 'err');
    }
  } else img.removeAttribute('src');
  renderAlbumGrid();
}

// ---------- lyrics ----------
function wireLyrics() {
  $('btn-lyrics-fetch').onclick = fetchSingleLyric;
  $('btn-lyrics-fetch-all').onclick = fetchAllMissing;
  $('btn-lyrics-stop').onclick = () => { state.lyricsStop = true; };
  $('btn-lyrics-save').onclick = saveLyricsEditor;
  $('btn-lyrics-strip').onclick = async () => {
    const plain = await api('lyrics:toPlain', $('lyrics-editor').value);
    $('lyrics-editor').value = plain;
  };
  $('btn-lyrics-delete').onclick = async () => {
    const t = currentLyricTrack(); if (!t || !t.lrc_path) return;
    if (!confirm('Delete .lrc? This deletes the file on disk.')) return;
    try { await api('fs:deleteFile', t.lrc_path); } catch {}
    t.lrc_path = null; setStatus('lyrics-status', 'deleted', 'ok');
    refreshLyricsTab(); renderTree();
  };
  $('btn-lyrics-instr').onclick = async () => {
    const t = currentLyricTrack(); if (!t) return;
    await api('lyrics:markInstr', t.title, t.artist);
    t.instrumental = true; refreshLyricsTab(); renderTree();
  };
  $('btn-lyrics-uninstr').onclick = async () => {
    const t = currentLyricTrack(); if (!t) return;
    await api('lyrics:unmarkInstr', t.title, t.artist);
    t.instrumental = false; refreshLyricsTab(); renderTree();
  };
  $('btn-lyrics-open').onclick = async () => {
    if (state.curAlbum) api('shell:open', state.curAlbum.folder);
  };
  $('lyrics-track').onchange = loadLyricsEditor;
}
function lyricTracks() { return (state.curAlbum && state.curAlbum.tracks) || []; }
function currentLyricTrack() {
  const sel = $('lyrics-track').value;
  return lyricTracks().find(t => t.path === sel) || lyricTracks()[0] || null;
}
async function refreshLyricsTab() {
  const tracks = lyricTracks();
  const sel = $('lyrics-track');
  sel.innerHTML = '';
  const ul = $('lyrics-list'); ul.innerHTML = '';
  for (const t of tracks) {
    const o = document.createElement('option');
    o.value = t.path; o.textContent = `${t.title} — ${t.lrc_path ? 'have' : (t.instrumental ? 'instrumental' : 'missing')}`;
    sel.appendChild(o);
    const li = document.createElement('li');
    li.textContent = `${t.title}${t.pending_lyrics ? ' [review]' : ''}${t.instrumental ? ' (instrumental)' : ''}`;
    if (t.pending_lyrics) li.className = 'review';
    else if (t.instrumental) li.className = 'instr';
    if (currentLyricTrack() === t) li.className += ' sel';
    li.onclick = () => { sel.value = t.path; loadLyricsEditor(); };
    ul.appendChild(li);
  }
  await loadLyricsEditor();
}
async function loadLyricsEditor() {
  const t = currentLyricTrack();
  if (!t) { $('lyrics-editor').value = ''; return; }
  if (t.pending_lyrics) {
    $('lyrics-editor').value = t.pending_lyrics;
    setStatus('lyrics-status', `[review] from ${t.pending_source || '?'} — press Save to write. ${t.pending_url || ''}`, 'warn');
  } else if (t.lrc_path) {
    const text = await api('lyrics:readLrc', t.lrc_path).catch(() => '');
    $('lyrics-editor').value = text || '';
    setStatus('lyrics-status', t.lrc_path);
  } else {
    $('lyrics-editor').value = '';
    setStatus('lyrics-status', t.instrumental ? 'instrumental — skipped by fetch' : 'no .lrc');
  }
}
async function fetchSingleLyric() {
  const t = currentLyricTrack(); if (!t) return;
  setStatus('lyrics-status', 'Fetching…');
  try {
  const r = await api('lyrics:fetch', { title: t.title, artist: t.artist, album: t.album, duration: t.duration }, true);
  if (r.status === 'ok') {
    if (r.source === 'lrclib') {
      const dest = await api('lyrics:lrcPath', t.path);
      await api('lyrics:writeLrc', dest, r.text);
      t.lrc_path = dest; t.pending_lyrics = null;
      setStatus('lyrics-status', `saved from LRCLib`, 'ok');
    } else {
      t.pending_lyrics = r.text; t.pending_source = r.source; t.pending_url = r.url;
      setStatus('lyrics-status', `[review] from ${r.source}: ${r.url || ''} — press Save.`, 'warn');
    }
  } else if (r.status === 'instrumental') {
    t.instrumental = true;
    setStatus('lyrics-status', 'instrumental');
  } else setStatus('lyrics-status', 'not found', 'warn');
  } catch (e) { setStatus('lyrics-status', `error: ${e && e.message ? e.message : e}`, 'err'); }
  refreshLyricsTab(); renderTree();
}
async function fetchAllMissing() {
  const tracks = lyricTracks().filter(t => !t.lrc_path && !t.instrumental);
  state.lyricsStop = false;
  $('btn-lyrics-stop').disabled = false;
  let done = 0;
  await poolEach(tracks, threadLimit(), async (t) => {
    if (state.lyricsStop) return;
    setStatus('lyrics-progress', `Fetching ${done + 1}/${tracks.length}: ${t.title}`);
    const r = await api('lyrics:fetch', { title: t.title, artist: t.artist, album: t.album, duration: t.duration }, false);
    if (r.status === 'ok' && r.source === 'lrclib') {
      const dest = await api('lyrics:lrcPath', t.path);
      await api('lyrics:writeLrc', dest, r.text);
      t.lrc_path = dest;
    } else if (r.status === 'ok') {
      t.pending_lyrics = r.text; t.pending_source = r.source; t.pending_url = r.url;
    } else if (r.status === 'instrumental') t.instrumental = true;
    done++;
  });
  $('btn-lyrics-stop').disabled = true;
  setStatus('lyrics-progress', `done ${done}/${tracks.length}`, 'ok');
  refreshLyricsTab(); renderTree();
}
async function saveLyricsEditor() {
  const t = currentLyricTrack(); if (!t) return;
  const text = $('lyrics-editor').value;
  const dest = t.lrc_path || await api('lyrics:lrcPath', t.path);
  await api('lyrics:writeLrc', dest, text);
  t.lrc_path = dest; t.pending_lyrics = null; t.pending_source = null; t.pending_url = null;
  setStatus('lyrics-status', `saved ${dest}`, 'ok');
  refreshLyricsTab(); renderTree();
}

// ---------- tags ----------
const FIELD_DEFS = [
  ['title', 'track'], ['artist', 'track'], ['tracknumber', 'track'], ['discnumber', 'track'],
  ['album', 'album'], ['albumartist', 'album'], ['date', 'album'], ['genre', 'album'],
  ['label', 'album'], ['copyright', 'album'], ['artistsort', 'album'], ['albumsort', 'album'],
  ['albumartistsort', 'album'], ['musicbrainz_albumid', 'album'], ['musicbrainz_artistid', 'album'],
  ['musicbrainz_albumartistid', 'album'], ['composer', 'track'], ['bpm', 'track'],
  ['comment', 'track'], ['isrc', 'track'], ['titlesort', 'track'], ['musicbrainz_trackid', 'track'],
];
function wireTags() {
  $('btn-tags-save').onclick = saveTags;
  $('btn-tags-reload').onclick = async () => {
    if (!state.curAlbum) return;
    for (const t of state.curAlbum.tracks) {
      const fresh = await api('library:reloadTrack', t.path).catch(() => null);
      if (fresh) Object.assign(t, fresh);
    }
    refreshTagsTab(); renderTree();
  };
  $('btn-tags-bulk').onclick = openBulkEdit;
  $('btn-tags-mb').onclick = openMusicBrainz;
  $('btn-tags-rename').onclick = openRenameTags;
  $('btn-tags-clear').onclick = openClearField;
  $('btn-tags-pictype').onclick = openPictureType;
  $('btn-tags-lyrics').onclick = openLyricsInTags;
  $('btn-tags-restore').onclick = openRestore;
}
function selectedTagTracks() {
  const sels = [...$('tags-list').querySelectorAll('li.sel')].map(li => li.dataset.path);
  const tracks = (state.curAlbum && state.curAlbum.tracks) || [];
  if (!sels.length) return tracks.slice(0, 1);
  return tracks.filter(t => sels.includes(t.path));
}
function consensusFor(key) {
  const tracks = (state.curAlbum && state.curAlbum.tracks) || [];
  const seen = [];
  for (const t of tracks) {
    const info = t.tags;
    if (!info || !info.backend) continue;
    const v = ((info.values || {})[key] || [])[0] || '';
    if (!seen.includes(v)) seen.push(v);
  }
  return { value: seen.length === 1 ? seen[0] : '', differs: seen.length > 1 };
}
function refreshTagsTab() {
  const album = state.curAlbum;
  const ul = $('tags-list'); ul.innerHTML = '';
  for (const t of ((album && album.tracks) || [])) {
    const li = document.createElement('li');
    const fmt = (t.tags && t.tags.backend) || 'no-tag';
    li.textContent = `${t.title} [${fmt}]`;
    li.dataset.path = t.path;
    li.onclick = (e) => {
      if (!e.ctrlKey && !e.metaKey) ul.querySelectorAll('li').forEach(x => x.classList.remove('sel'));
      li.classList.toggle('sel');
      pushRefToEntries();
    };
    ul.appendChild(li);
  }
  // build entries
  for (const id of ['album-fields', 'track-fields']) $(id).innerHTML = '';
  state.tagTouched = new Set(); state.tagValues = {};
  if (!album) return;
  const ref = (album.tracks || [])[0];
  for (const [key, scope] of FIELD_DEFS) {
    const box = $(scope === 'album' ? 'album-fields' : 'track-fields');
    const lab = document.createElement('label'); lab.textContent = key;
    const inp = document.createElement('input');
    inp.dataset.key = key;
    let initial = '';
    let note = '';
    if (scope === 'album') {
      const c = consensusFor(key);
      initial = c.value; note = c.differs ? 'differs' : '';
    } else if (ref && ref.tags) {
      initial = (((ref.tags.values || {})[key] || [])[0]) || '';
    }
    inp.value = initial;
    const span = document.createElement('span'); span.className = 'note'; span.textContent = note;
    inp.addEventListener('input', () => { state.tagTouched.add(key); inp.classList.add('touched'); state.tagValues[key] = inp.value; });
    box.appendChild(lab); box.appendChild(inp); box.appendChild(span);
  }
  if (ul.firstChild) ul.firstChild.classList.add('sel');
}
function pushRefToEntries() {
  const sels = selectedTagTracks();
  const ref = sels[0];
  if (!ref || !ref.tags) return;
  state.tagLoading = true;
  document.querySelectorAll('#track-fields input').forEach(inp => {
    if (!state.tagTouched.has(inp.dataset.key)) {
      inp.value = (((ref.tags.values || {})[inp.dataset.key] || [])[0]) || '';
    }
  });
  state.tagLoading = false;
}
async function saveTags() {
  const album = state.curAlbum; if (!album) return;
  const touched = [...state.tagTouched];
  if (!touched.length) { setStatus('tags-status', 'nothing changed', 'warn'); return; }
  const albumKeys = FIELD_DEFS.filter(([k, s]) => s === 'album').map(([k]) => k);
  const changes = {};
  document.querySelectorAll('.fields input').forEach(inp => {
    if (state.tagTouched.has(inp.dataset.key)) changes[inp.dataset.key] = inp.value;
  });
  const sels = selectedTagTracks();
  const jobs = [];
  for (const t of (album.tracks || [])) {
    const c = {};
    for (const [k, v] of Object.entries(changes)) {
      const isAlbum = albumKeys.includes(k);
      if (isAlbum || sels.includes(t)) c[k] = v;
    }
    if (Object.keys(c).length) jobs.push({ t, c });
  }
  const r = await commitTagJobs(jobs);
  if (r != null) setStatus('tags-status', r, r.startsWith('wrote ') ? 'ok' : (r === 'No differences.' ? 'warn' : 'err'));
}
// Shared validate → plan → confirm → backup → write tail used by Save Tags
// and the MusicBrainz fill. jobs = [{t, c}] with c a {key: value} change set.
// Returns a status string, or null when the user cancelled.
async function commitTagJobs(jobs) {
  if (!jobs.length) return 'No differences.';
  for (const { c } of jobs) {
    for (const [k, v] of Object.entries(c)) {
      const err = await api('tags:validate', k, [v]).catch(() => null);
      if (err) return err;
    }
  }
  let allDiffs = [];
  for (const { t, c } of jobs) {
    const d = await api('tags:plan', [[{ path: t.path, title: t.title }, t.tags]], c);
    allDiffs.push(...d);
  }
  if (!allDiffs.length) return 'No differences.';
  const formatPreview = allDiffs.slice(0, 40).map(d => `${d.key}: ${d.label}: ${d.old || '(empty)'} -> ${d.new || '(removed)'}`).join('\n');
  if (!confirm(`Write ${allDiffs.length} change(s)?\n\n${formatPreview}`)) return null;
  const paths = [...new Set(allDiffs.map(d => d.path))];
  await api('tags:backup', paths, state.root);
  let n = 0;
  for (const { t, c } of jobs) {
    if (await api('tags:write', t.path, c).catch(() => false)) n++;
    const fresh = await api('library:reloadTrack', t.path).catch(() => null);
    if (fresh) Object.assign(t, fresh);
  }
  try {
    const sig = await api('library:signature', state.root);
    await api('library:saveCache', state.root, state.artists, sig);
  } catch {}
  state.tagTouched = new Set();
  refreshTagsTab(); renderTree();
  return `wrote ${n} file(s)`;
}

// ---------- embedded cover health scan/fix (C08) ----------
// Scans the current album's tracks for missing/oversized/unsupported
// embedded covers and offers a confirmed fix: embed the album's folder
// art (or re-encode the existing embed when the folder has none) as a
// ≤800px JPEG front cover, backed up first.
const COVER_STATUS = {
  ok: ['ok', ''], missing: ['missing', 'no embedded artwork'],
  oversized: ['oversized', 'too large for tags'], unsupported: ['unsupported', 'odd format'],
  untaggable: ['untaggable', ''], unreadable: ['unreadable', ''],
};
async function openCoverCheck() {
  const album = state.curAlbum; if (!album) return;
  const m = modal(`<h3>Embedded Cover Check</h3><div id="m-rows" class="m-pics modal-scroll"><span class="muted">scanning…</span></div>
    <div class="row"><button id="m-fix-folder" class="primary" disabled>Fix with folder art</button><button id="m-fix-existing" class="btn" disabled>Re-encode existing</button><button id="m-cancel">Close</button></div>
    <div id="m-err" class="status"></div>`);
  m.querySelector('#m-cancel').onclick = closeModal;
  const paths = (album.tracks || []).map(t => t.path);
  const off = window.albuman.on('job:progress', (p) => {
    if (p.channel === 'coverfix:scan') m.querySelector('#m-rows').innerHTML = `<span class="muted">scanning ${p.done}/${p.total}…</span>`;
  });
  let results = [];
  try {
    results = await api('coverfix:scan', paths).catch(() => []);
  } finally { off(); }
  const problems = results.filter(r => r.status !== 'ok');
  const renderResults = () => {
    m.querySelector('#m-rows').innerHTML = results.map(r => {
      const badge = r.status === 'ok'
        ? '<span class="muted">ok</span>'
        : `<span class="chip badge">${esc(r.status)}</span>`;
      return `<div class="row tight"><code class="ellipsis fill">${esc(r.path.split('/').pop())}</code>${badge}<span class="muted">${esc(r.why || (COVER_STATUS[r.status] || ['',''])[1])}</span></div>`;
    }).join('') || '<span class="muted">no files scanned</span>';
  };
  renderResults();
  const fixFolder = m.querySelector('#m-fix-folder');
  const fixExisting = m.querySelector('#m-fix-existing');
  fixFolder.disabled = !problems.length || !album.art_file;
  fixExisting.disabled = !problems.filter(r => r.status === 'oversized' || r.status === 'unsupported').length;
  if (!album.art_file) fixFolder.title = 'no folder art available for this album';
  const runFix = async (source) => {
    const targets = source === 'folder'
      ? problems.map(r => ({ path: r.path, source: 'folder' }))
      : problems.filter(r => r.status === 'oversized' || r.status === 'unsupported').map(r => ({ path: r.path, source: 'existing' }));
    if (!targets.length) return;
    if (!confirm(`Fix ${targets.length} file(s)? Each file is backed up first; only the front-cover frame changes.`)) return;
    const offFix = window.albuman.on('job:progress', (p) => {
      if (p.channel === 'coverfix:fix') setModalStatus(m, '#m-err', `fixing ${p.done}/${p.total}…`);
    });
    let out = [];
    try {
      out = await api('coverfix:fix', targets, state.root).catch(() => []);
    } finally { offFix(); }
    const okN = out.filter(r => r.ok).length;
    const fails = out.filter(r => !r.ok).map(r => `${r.path.split('/').pop()}: ${r.reason}`);
    setModalStatus(m, '#m-err', `fixed ${okN} file(s)${fails.length ? ' — ' + fails.join('; ') : ''}`, fails.length ? 'warn' : 'ok');
    // rescan in place and re-render
    results = await api('coverfix:scan', paths).catch(() => []);
    renderResults();
  };
  fixFolder.onclick = () => runFix('folder');
  fixExisting.onclick = () => runFix('existing');
}
// Plans a whole-album rename from tag values (default `{track} - {title}`),
// previews every old→new path, and applies after confirmation. The undo
// log lives app-side (`rename_log.json`); sessions can be reversed here.
async function openRenameTags() {
  const album = state.curAlbum; if (!album) return;
  const m = modal(`<h3>Rename from Tags</h3>
    <p class="muted">Tokens: <code>{track}</code> <code>{title}</code> <code>{artist}</code> <code>{albumartist}</code> <code>{album}</code> <code>{year}</code> — default <code>{track} - {title}</code></p>
    <div class="row"><input id="m-tpl" value="${esc('{track} - {title}')}" style="flex:1"><button id="m-prev" class="btn">Preview</button></div>
    <div id="m-rows" class="m-pics modal-scroll"></div>
    <div class="row"><button id="m-apply" class="primary" disabled>Apply</button><button id="m-cancel">Cancel</button></div>
    <div id="m-err" class="status"></div><div id="m-undo" class="status"></div>`);
  m.querySelector('#m-cancel').onclick = closeModal;
  let plans = [];
  const refreshUndo = async () => {
    const sessions = await api('rename:sessions').catch(() => []);
    const mine = sessions.filter(s => s.root === state.root && s.count > 0);
    const box = m.querySelector('#m-undo');
    box.innerHTML = mine.length
      ? `<select id="m-us">${mine.map(s => `<option value="${s.ts}">${new Date(s.ts).toLocaleString()} — ${s.count} file(s)</option>`).join('')}</select> <button id="m-undo-btn" class="btn danger-ghost">Undo…</button>`
      : '<span class="muted">no rename sessions to undo</span>';
    const btn = box.querySelector('#m-undo-btn');
    if (btn) btn.onclick = async () => {
      const ts = box.querySelector('#m-us').value;
      const r = await api('rename:undo', ts, state.root).catch(() => ({ restored: 0, errors: ['failed'] }));
      await reloadAfterRename([]);
      refreshUndo();
      setModalStatus(m, '#m-err', `restored ${r.restored} file(s)${r.errors && r.errors.length ? ' — ' + r.errors.map(e => e.error).join('; ') : ''}`, r.errors && r.errors.length ? 'warn' : 'ok');
    };
  };
  refreshUndo();
  m.querySelector('#m-prev').onclick = async () => {
    const template = m.querySelector('#m-tpl').value;
    const paths = (album.tracks || []).map(t => t.path);
    const r = await api('rename:plan', paths, template).catch(() => ({ plans: [], errors: ['failed'] }));
    plans = r.plans || [];
    const rows = (plans.length ? plans : []).map(p =>
      `<div>${esc(p.from.split('/').pop())} → <b>${esc(p.to.split('/').pop())}</b></div>`).join('')
      + (r.errors || []).map(e => `<div class="muted">${esc(e.path.split('/').pop())}: ${esc(e.error)}</div>`).join('');
    m.querySelector('#m-rows').innerHTML = rows || '<span class="muted">nothing to rename — names already match</span>';
    m.querySelector('#m-apply').disabled = !plans.length;
  };
  m.querySelector('#m-apply').onclick = async () => {
    if (!plans.length) return;
    if (!confirm(`Rename ${plans.length} file(s)? The batch is recorded and can be undone.`)) return;
    const r = await api('rename:apply', plans, state.root).catch(() => ({ renamed: [], errors: ['failed'] }));
    await reloadAfterRename(r.renamed || []);
    closeModal();
    refreshTagsTab(); refreshLyricsTab(); renderTree();
    setStatus('tags-status', `renamed ${(r.renamed || []).length} file(s)${r.errors && r.errors.length ? ' — ' + r.errors.map(e => e.error).join('; ') : ''}`, r.errors && r.errors.length ? 'warn' : 'ok');
  };
}
// Point the in-memory model at the new paths (reload each moved track's
// tags from disk) and refresh the scan cache so the next start matches.
async function reloadAfterRename(renamed) {
  for (const r of renamed) {
    const t = (state.curAlbum && (state.curAlbum.tracks || []).find(x => x.path === r.from)) || null;
    if (!t) continue;
    const fresh = await api('library:reloadTrack', r.to).catch(() => null);
    if (fresh) { Object.assign(t, fresh); t.path = r.to; }
  }
  try {
    const sig = await api('library:signature', state.root);
    await api('library:saveCache', state.root, state.artists, sig);
  } catch {}
}

// ---------- MusicBrainz album metadata (§5.1) ----------
function mbLocalNum(t) {
  const tn = parseInt(String((((t.tags || {}).values || {}).tracknumber || [])[0] || '').trim(), 10);
  if (Number.isFinite(tn)) return tn;
  return t.index_num != null ? t.index_num : null;
}
function mbLocalDisc(t) {
  const dn = parseInt(String((((t.tags || {}).values || {}).discnumber || [])[0] || '').trim(), 10);
  if (Number.isFinite(dn)) return dn;
  // B12/C04: the scanner infers the disc from CD1/CD2 subfolders even
  // before any discnumber tag exists — use it for release pairing
  if (Number.isFinite(t.disc)) return t.disc;
  return 1;
}
// MusicBrainz candidate review (C09): several ranked releases with score
// and evidence instead of only the top hit; the user picks one, can
// remember the choice for this artist/album (JSON mapping store), and
// the fill commits through the same review/write tail as before.
async function openMusicBrainz() {
  const album = state.curAlbum; if (!album) return;
  const artist = consensusFor('albumartist').value || album.artist;
  const albumName = consensusFor('album').value || album.name;
  const m = modal(`<h3>MusicBrainz</h3><pre class="report" id="mb-out">Searching MusicBrainz for “${esc(artist)} — ${esc(albumName)}”…</pre>`);
  const out = m.querySelector('#mb-out');
  let search;
  try { search = await api('mb:search', artist, albumName, 10); }
  catch (e) { out.textContent = `fetch failed: ${String((e && e.message) || e)}`; return; }
  if (!search || !search.ok || !search.candidates.length) {
    out.textContent = `no candidates: ${(search && search.error) || 'not found'}`;
    return;
  }
  const acceptedId = search.accepted && search.accepted.releaseId;
  m.innerHTML = `
    <h3>MusicBrainz — candidates</h3>
    <p class="muted">${esc(search.candidates.length)} release(s) for “${esc(artist)} — ${esc(albumName)}”. Pick one, optionally remember it for this album.</p>
    <div id="mb-cands" class="modal-scroll"></div>
    <label class="s-check"><input id="mb-remember" type="checkbox" ${acceptedId ? 'checked' : ''}> Remember this release for “${esc(artist)} — ${esc(albumName)}”</label>
    <div class="row"><button id="mb-pick" class="primary" disabled>Fetch details…</button><button id="mb-cancel">Cancel</button></div>
    <div id="mb-err" class="status"></div>`;
  const candsBox = m.querySelector('#mb-cands');
  candsBox.innerHTML = search.candidates.map((c, i) => {
    const remembered = acceptedId === c.id ? ' <span class="chip">remembered</span>' : '';
    return `<label class="s-check"><input type="radio" name="mb-cand" value="${i}" ${c.id === acceptedId || (!acceptedId && i === 0) ? 'checked' : ''}>
      <b>${esc(c.title)}</b> — ${esc(c.albumartist || artist)} · ${esc(c.date || 'unknown date')}${c.country ? ' · ' + esc(c.country) : ''} · score ${c.score}${c.trackCount != null ? ` · ${c.trackCount} track(s)` : ''}${remembered}</label>`;
  }).join('');
  const pickBtn = m.querySelector('#mb-pick');
  const selected = () => {
    const r = candsBox.querySelector('input[name="mb-cand"]:checked');
    return r ? search.candidates[Number(r.value)] : null;
  };
  candsBox.querySelectorAll('input[name="mb-cand"]').forEach(inp => { inp.onchange = () => { pickBtn.disabled = false; }; });
  m.querySelector('#mb-cancel').onclick = closeModal;
  pickBtn.onclick = async () => {
    const cand = selected();
    if (!cand) return;
    pickBtn.disabled = true;
    out.textContent = '';
    setModalStatus(m, '#mb-err', `fetching ${cand.title}…`);
    const detail = await api('mb:release', cand.id).catch(() => null);
    setModalStatus(m, '#mb-err', '');
    if (!detail || !detail.ok) {
      setModalStatus(m, '#mb-err', `lookup failed: ${(detail && detail.error) || 'failed'}`, 'err');
      pickBtn.disabled = false;
      return;
    }
    if (m.querySelector('#mb-remember').checked) {
      await api('mb:remember', artist, albumName, cand.id).catch(() => {});
    }
    showMbDetail(m, detail.release, artist, albumName);
  };
}

// The fill view for one chosen release (candidate review → this).
function showMbDetail(m, rel, artist, albumName) {
  const album = state.curAlbum;
  const mbTracks = [];
  for (const med of rel.media) for (const tr of med.tracks) mbTracks.push({ ...tr, disc: med.disc });
  const multiDisc = rel.media.length > 1;
  const locals = (album.tracks || []).slice();
  // Pair local tracks with MB tracks: in order when the counts match,
  // otherwise by disc/track number where the local tags carry one.
  const pairs = new Array(locals.length).fill(null);
  if (mbTracks.length === locals.length && locals.length) {
    locals.forEach((_, i) => { pairs[i] = mbTracks[i]; });
  } else {
    const byKey = new Map(mbTracks.map(tr => [`${tr.disc}:${tr.position}`, tr]));
    const byPos = new Map(mbTracks.map(tr => [tr.position, tr]));
    locals.forEach((t, i) => {
      const num = mbLocalNum(t);
      if (num == null) return;
      pairs[i] = byKey.get(`${mbLocalDisc(t)}:${num}`) || byPos.get(num) || null;
    });
  }
  const albumFields = [
    ['album', rel.title],
    ['albumartist', rel.albumartist],
    ['date', rel.date],
    ['label', rel.label],
    ['musicbrainz_albumid', rel.id],
    ['musicbrainz_albumartistid', rel.artistIds[0] || ''],
    ['musicbrainz_artistid', rel.artistIds[0] || ''],
  ].filter(([, v]) => v);
  const idNote = rel.artistIds.length > 1 ? ` (primary of ${rel.artistIds.length} artists)` : '';
  m.innerHTML = `
    <h3>MusicBrainz — ${esc(rel.title)}</h3>
    <p class="muted">${esc(rel.albumartist)} · ${esc(rel.date || rel.firstReleaseDate || 'unknown date')}${rel.label ? ' · ' + esc(rel.label) : ''}${rel.country ? ' · ' + esc(rel.country) : ''} · ${rel.trackCount} track(s)${multiDisc ? ` · ${rel.media.length} disc(s)` : ''}</p>
    <h4>Album fields</h4>
    <div id="mb-album"></div>
    <h4>Tracks</h4>
    <table id="mb-tracks"><thead><tr><th></th><th>local</th><th>MusicBrainz</th></tr></thead><tbody></tbody></table>
    <div class="row"><button id="mb-apply" class="primary">Review &amp; Write…</button><button id="mb-cancel">Close</button></div>
    <div id="mb-err" class="status"></div>`;
  const abox = m.querySelector('#mb-album');
  for (const [k, v] of albumFields) {
    const lab = document.createElement('label');
    const cb = document.createElement('input');
    cb.type = 'checkbox'; cb.checked = true; cb.dataset.k = k; cb.dataset.v = v;
    lab.appendChild(cb);
    const cur = consensusFor(k).value;
    const isId = k === 'musicbrainz_artistid' || k === 'musicbrainz_albumartistid';
    lab.appendChild(document.createTextNode(` ${k}: ${cur ? esc(cur) : '(empty)'} → ${esc(v)}${isId ? idNote : ''}`));
    abox.appendChild(lab);
  }
  const tbody = m.querySelector('#mb-tracks tbody');
  locals.forEach((t, i) => {
    const tr = pairs[i];
    const row = document.createElement('tr');
    const td0 = document.createElement('td');
    if (tr) {
      const cb = document.createElement('input');
      cb.type = 'checkbox'; cb.checked = true; cb.dataset.i = String(i);
      td0.appendChild(cb);
    } else td0.textContent = '—';
    const td1 = document.createElement('td');
    td1.textContent = `${t.index_num != null ? t.index_num + ' — ' : ''}${t.title}`;
    const td2 = document.createElement('td');
    td2.textContent = tr ? `${multiDisc ? tr.disc + '.' : ''}${tr.position} — ${tr.title}` : '(no match)';
    row.appendChild(td0); row.appendChild(td1); row.appendChild(td2);
    tbody.appendChild(row);
  });
  m.querySelector('#mb-cancel').onclick = closeModal;
  m.querySelector('#mb-apply').onclick = async () => {
    const err = m.querySelector('#mb-err');
    const albumC = {};
    m.querySelectorAll('#mb-album input:checked').forEach(inp => { albumC[inp.dataset.k] = inp.dataset.v; });
    const jobs = [];
    m.querySelectorAll('#mb-tracks input:checked').forEach(inp => {
      const i = parseInt(inp.dataset.i, 10);
      const t = locals[i];
      const tr = pairs[i];
      if (!t || !tr) return;
      const c = { ...albumC };
      c.title = tr.title;
      if (tr.position != null) c.tracknumber = String(tr.position);
      if (tr.recordingId) c.musicbrainz_trackid = tr.recordingId;
      if (multiDisc) c.discnumber = String(tr.disc);
      jobs.push({ t, c });
    });
    if (!jobs.length) { setModalStatus(m, '#mb-err', 'nothing selected', 'warn'); return; }
    closeModal();
    const r = await commitTagJobs(jobs);
    if (r != null) setStatus('tags-status', r, r.startsWith('wrote ') ? 'ok' : (r === 'No differences.' ? 'warn' : 'err'));
  };
}
function openBulkEdit() {
  const m = modal(`<h3>Bulk Edit</h3><p class="muted">One <code>field = value</code> per line. <code>-</code> clears. <code>;</code> splits genre.</p><textarea id="m-paste" rows="10"></textarea><div class="row"><button id="m-apply" class="primary">Apply</button><button id="m-cancel">Cancel</button></div><div id="m-err" class="status"></div>`);
  m.querySelector('#m-cancel').onclick = closeModal;
  m.querySelector('#m-apply').onclick = async () => {
    const { changes, errors } = await api('tags:parsePaste', m.querySelector('#m-paste').value);
    if (errors.length) { setModalStatus(m, '#m-err', errors.join('\n'), 'err'); return; }
    closeModal();
    for (const [k, v] of Object.entries(changes)) {
      state.tagTouched.add(k); state.tagValues[k] = v;
      const inp = document.querySelector(`.fields input[data-key="${k}"]`);
      if (inp) { inp.value = Array.isArray(v) ? v.join(', ') : (v == null ? '' : v); inp.classList.add('touched'); }
    }
    setStatus('tags-status', `pasted ${Object.keys(changes).length} field(s) — press Save Tags`, 'warn');
  };
}
function openClearField() {
  const m = modal(`<h3>Clear Field</h3><select id="m-key">${FIELD_DEFS.map(([k]) => `<option>${k}</option>`).join('')}</select><div class="row"><button id="m-ok" class="primary">Clear</button><button id="m-cancel">Cancel</button></div>`);
  m.querySelector('#m-cancel').onclick = closeModal;
  m.querySelector('#m-ok').onclick = () => {
    const k = m.querySelector('#m-key').value;
    state.tagTouched.add(k);
    const inp = document.querySelector(`.fields input[data-key="${k}"]`);
    if (inp) { inp.value = ''; inp.classList.add('touched'); }
    closeModal();
  };
}
// ID3v2 APIC picture types (BACKEND.md §4.5), used by the Artwork Type
// editor and the embedded-cover scan.
const PICTURE_TYPES = [
  'Other', "32x32 pixels 'file icon'", 'Other file icon', 'Front cover',
  'Back cover', 'Leaflet page', 'Media', 'Lead artist / lead performer / soloist',
  'Artist / performer', 'Conductor', 'Band / orchestra', 'Composer',
  'Lyricist / text writer', 'Recording location', 'During recording',
  'During performance', 'Movie / screen capture', 'A bright coloured fish',
  'Illustration', 'Band / artist logotype', 'Publisher / studio logotype',
  'Front cover (label defined)',
];
function pictureTypeOptions(current) {
  return PICTURE_TYPES.map((label, i) =>
    `<option value="${i}"${i === current ? ' selected' : ''}>${i} — ${esc(label)}</option>`).join('');
}
// Artwork Type editor (C15): one row per embedded picture across the
// selected tracks, each with the named ID3 type dropdown. Only pictures
// the user actually changed are written, and only that picture's type
// byte flips — the other frames are preserved by tags:setPictureType.
async function openPictureType() {
  const tracks = selectedTagTracks();
  if (!tracks.length) return;
  const rows = [];
  for (const t of tracks) {
    const info = t.tags || await api('tags:read', t.path).catch(() => null);
    const backend = (info && info.backend) || null;
    const pics = (info && info.pictures) || [];
    if (!pics.length) { rows.push(`<div class="m-track"><b>${esc(t.title)}</b> <span class="muted">— no embedded artwork${backend === 'mp4' ? ' (MP4 types not editable)' : ''}</span></div>`); continue; }
    const canEdit = backend === 'id3';
    const sel = pics.map((p, i) => canEdit
      ? `<select data-path="${esc(t.path)}" data-index="${i}" data-orig="${Number(p.type) || 0}">${pictureTypeOptions(p.type)}</select>`
      : `<span class="muted">${esc(p.label || 'front cover')} — not editable</span>`).join(' ');
    rows.push(`<div class="m-track"><b>${esc(t.title)}</b> <span class="muted">[${esc(backend || 'no-tag')}]</span><div class="m-pics">${sel}</div></div>`);
  }
  const m = modal(`<h3>Artwork Type</h3><p class="muted">Change the ID3 picture type of an embedded image without touching the image itself or any other frame.</p>${rows.join('')}<div class="row"><button id="m-ok" class="primary">Apply</button><button id="m-cancel">Cancel</button></div><div id="m-err" class="status"></div>`);
  m.querySelector('#m-cancel').onclick = closeModal;
  m.querySelector('#m-ok').onclick = async () => {
    const jobs = new Map(); // path -> [{index, type}]
    for (const s of [...m.querySelectorAll('select[data-path]')]) {
      const type = Number(s.value);
      const cur = Number(s.dataset.orig);
      if (cur !== type) {
        const p = s.dataset.path, i = Number(s.dataset.index);
        if (!jobs.has(p)) jobs.set(p, []);
        jobs.get(p).push({ index: i, type });
      }
    }
    if (!jobs.size) { closeModal(); return; }
    if (!confirm(`Change picture type on ${jobs.size} file(s)?`)) return;
    const err = m.querySelector('#m-err');
    await api('tags:backup', [...jobs.keys()], state.root).catch(() => {});
    let n = 0;
    for (const [p, list] of jobs) {
      for (const { index, type } of list) {
        const [ok, reason] = await api('tags:setPictureType', p, type, index).catch(() => [false, 'failed']);
        if (!ok) setModalStatus(m, '#m-err', `${p}: ${reason}`, 'err');
        else n++;
      }
      const fresh = await api('library:reloadTrack', p).catch(() => null);
      if (fresh && state.curAlbum) {
        const t = (state.curAlbum.tracks || []).find(x => x.path === p);
        if (t) Object.assign(t, fresh);
      }
    }
    try {
      const sig = await api('library:signature', state.root);
      await api('library:saveCache', state.root, state.artists, sig);
    } catch {}
    closeModal(); refreshTagsTab(); renderTree();
    status(`picture type updated on ${n} image(s)`);
  };
}
function openLyricsInTags() {
  const m = modal(`<h3>Lyrics in Tags</h3><div class="row"><button id="m-to">Copy .lrc → tags</button><button id="m-from">Copy tags → .lrc</button><button id="m-clear" class="danger">Clear embedded</button><button id="m-cancel">Close</button></div><div id="m-err" class="status"></div>`);
  m.querySelector('#m-cancel').onclick = closeModal;
  m.querySelector('#m-to').onclick = async () => {
    for (const t of (selectedTagTracks())) {
      if (!t.lrc_path) continue;
      const text = await api('lyrics:readLrc', t.lrc_path).catch(() => '');
      if (text) await api('tags:writeLyrics', t.path, text, null);
    }
    closeModal(); refreshTagsTab();
  };
  m.querySelector('#m-from').onclick = () => openEmbeddedExport();
  m.querySelector('#m-clear').onclick = async () => {
    for (const t of (selectedTagTracks())) await api('tags:writeLyrics', t.path, '', null);
    closeModal(); refreshTagsTab();
  };
}
// Embedded → .lrc export (C07): per-track preview of what would be written
// (sidecar path from lyrics:lrcPath, synced status, sync-drift flag), then
// a confirmed write. An existing differing sidecar needs an explicit
// overwrite; a synced sidecar is never downgraded to plain text.
async function openEmbeddedExport() {
  const tracks = selectedTagTracks();
  if (!tracks.length) return;
  const plans = [];
  for (const t of tracks) {
    const plan = await api('lyrics:planExport', t.path).catch(() => null);
    plans.push({ t, plan });
  }
  const exportable = plans.filter(p => p.plan && !p.plan.blocked);
  if (!exportable.length) {
    const m = modal(`<h3>Copy tags → .lrc</h3><div>${plans.map(p => `<div>${esc(p.t.title)} — <span class="muted">${esc((p.plan && p.plan.blocked) || 'unreadable')}</span></div>`).join('')}</div><div class="row"><button id="m-cancel">Close</button></div>`);
    m.querySelector('#m-cancel').onclick = closeModal;
    return;
  }
  const rows = exportable.map(({ t, plan }) => {
    const flags = [
      plan.synced ? 'synced' : 'plain',
      plan.sidecarExists ? (plan.needsOverwrite ? 'sidecar differs — will overwrite' : 'sidecar exists') : 'new sidecar',
      plan.drift ? `drift: runs ${Math.round(plan.overrun_ms / 1000)}s past the track end` : null,
    ].filter(Boolean).join(' · ');
    return `<div>${esc(t.title)} → <code>${esc(plan.lrcPath.split('/').pop())}</code> <span class="muted">${esc(flags)}</span></div>`;
  }).join('');
  const nOver = exportable.filter(p => p.plan.needsOverwrite).length;
  const m = modal(`<h3>Copy tags → .lrc</h3><p class="muted">Writes the embedded lyrics into the .lrc sidecar.</p><div>${rows}</div><div class="row"><button id="m-ok" class="primary">Export ${exportable.length} track(s)${nOver ? ` (${nOver} overwrite)` : ''}</button><button id="m-cancel">Cancel</button></div><div id="m-err" class="status"></div>`);
  m.querySelector('#m-cancel').onclick = closeModal;
  m.querySelector('#m-ok').onclick = async () => {
    let n = 0; const fails = [];
    for (const { t } of exportable) {
      const r = await api('lyrics:exportFromTags', t.path, true).catch(() => ({ ok: false, reason: 'failed' }));
      if (r.ok) n++;
      else fails.push(`${t.title}: ${r.reason}`);
    }
    for (const t of exportable.map(p => p.t)) {
      const fresh = await api('library:reloadTrack', t.path).catch(() => null);
      if (fresh && state.curAlbum) {
        const x = (state.curAlbum.tracks || []).find(y => y.path === t.path);
        if (x) Object.assign(x, fresh);
      }
    }
    try {
      const sig = await api('library:signature', state.root);
      await api('library:saveCache', state.root, state.artists, sig);
    } catch {}
    closeModal(); refreshLyricsTab(); refreshTagsTab(); renderTree();
    setStatus('lyrics-status', `exported ${n} sidecar(s)${fails.length ? ' — ' + fails.join('; ') : ''}`, fails.length ? 'warn' : 'ok');
  };
}
// Backup/undo browser (C03): every session with a per-track diff
// (missing / differs / identical), per-track restore and restore-all.
// Restore goes through the existing trust-checked tags:restore path.
async function openRestore() {
  const browse = await api('tags:browser').catch(() => ({ sessions: [] }));
  const sessions = browse.sessions || [];
  if (!sessions.length) {
    const m = modal('<h3>Restore Backup</h3><p class="muted">no backup sessions found — backups are created automatically before every tag write</p><div class="row"><button id="m-cancel">Close</button></div>');
    m.querySelector('#m-cancel').onclick = closeModal;
    return;
  }
  const statusBadge = (s) => s === 'missing' ? '<span class="chip badge danger">missing</span>'
    : s === 'differs' ? '<span class="chip badge">differs</span>'
    : '<span class="muted">identical</span>';
  const m = modal(`<h3>Restore Backup</h3>
    <div class="row"><select id="m-s" style="flex:1">${sessions.map(s => `<option value="${esc(s.name)}">${esc(s.ts)} — ${s.files.length} file(s)${s.counts.differs ? `, ${s.counts.differs} changed since` : ''}${s.counts.missing ? `, ${s.counts.missing} missing` : ''}</option>`).join('')}</select></div>
    <div id="m-rows" class="m-pics modal-scroll tall"></div>
    <div class="row"><button id="m-all" class="primary">Restore album files</button><button id="m-cancel">Close</button></div>
    <div id="m-err" class="status"></div>`);
  m.querySelector('#m-cancel').onclick = closeModal;
  const rowsBox = m.querySelector('#m-rows');
  const renderRows = () => {
    const s = sessions.find(x => x.name === m.querySelector('#m-s').value) || sessions[0];
    rowsBox.innerHTML = s.files.map((f, i) =>
      `<div class="row tight"><code class="ellipsis fill">${esc(f.rel)}</code> ${statusBadge(f.status)} <button class="btn mini" data-restore="${i}" ${f.status === 'identical' ? 'disabled' : ''}>Restore</button></div>`).join('')
      || '<span class="muted">empty session</span>';
    for (const btn of [...rowsBox.querySelectorAll('button[data-restore]')]) {
      btn.onclick = async () => {
        const f = s.files[Number(btn.dataset.restore)];
        const cur = (state.curAlbum.tracks || []).find(t => t.path === f.original) || null;
        const targets = cur ? [cur.path] : [f.original];
        const [n, errors] = await api('tags:restore', targets, state.root, s.name).catch(() => [0, ['failed']]);
        setModalStatus(m, '#m-err', `restored ${n}${errors.length ? ' — ' + errors.join('; ') : ''}`, errors.length ? 'warn' : 'ok');
        if (n) { refreshTagsTab(); refreshLyricsTab(); }
      };
    }
  };
  m.querySelector('#m-s').onchange = renderRows;
  renderRows();
  m.querySelector('#m-all').onclick = async () => {
    const s = sessions.find(x => x.name === m.querySelector('#m-s').value) || sessions[0];
    const paths = (state.curAlbum.tracks || []).map(t => t.path);
    const [n, errors] = await api('tags:restore', paths, state.root, s.name).catch(() => [0, ['failed']]);
    setModalStatus(m, '#m-err', `restored ${n}; ${errors.join('; ')}`, errors.length ? 'warn' : 'ok');
    refreshTagsTab();
  };
}

// ---------- settings ----------
// Source manager (Q9): each fetch category is an ordered checkbox list
// with human labels (no more hand-typed internal ids), and custom sources
// (LRCLib instances, image URL templates) are created here instead of by
// editing settings.json. Everything commits through settings:merge.
const SETTINGS_CATS = [
  ['lyrics_sources', 'Lyrics sources'],
  ['album_art_sources', 'Album art sources'],
  ['artist_art_sources', 'Artist art sources'],
];
// Appearance themes (styles.css). Dark is the default; `paper` and
// `paper-dark` are ported from the moodalike project's palette.
const THEMES = [
  ['dark', 'Dark (default)'],
  ['light', 'Light'],
  ['paper', 'Paper'],
  ['paper-dark', 'Paper dark'],
];
// Follow-system (report-styling §3.1, owner design): with the
// `follow_system` setting on, the user picks only the palette family —
// Default or Paper — and the light level follows the OS mode live. The
// `theme` setting then holds the family id ('dark' | 'paper'); resolve
// maps it to the concrete palette id that [data-theme] consumes.
const THEME_FAMILIES = [
  ['dark', 'Default', { dark: 'dark', light: 'light' }],
  ['paper', 'Paper', { dark: 'paper-dark', light: 'paper' }],
];
const systemDark = () => !!(window.matchMedia
  && window.matchMedia('(prefers-color-scheme: dark)').matches);
function resolveTheme(theme) {
  if (!state.settings.follow_system) return theme;
  const fam = THEME_FAMILIES.find(([id]) => id === (theme || 'dark')) || THEME_FAMILIES[0];
  return fam[2][systemDark() ? 'dark' : 'light'];
}
// Accent override (report-styling §3.6): an optional picked colour is
// injected as inline custom properties on <html>, which beat the
// [data-theme] stylesheet values; unset/invalid clears them again.
function applyAccent(resolved) {
  const el = document.documentElement;
  const d = AlbumanAccent.derive(state.settings.accent_color, resolved || 'dark');
  AlbumanAccent.PROPS.forEach((p) => {
    if (!d) el.style.removeProperty(p);
    else el.style.setProperty(p, d[p === '--accent' ? '' : p.slice(9)]);
  });
}
function applyTheme(theme) {
  const r = resolveTheme(theme);
  const t = THEMES.some(([id]) => id === r) && r !== 'dark' ? r : '';
  if (t) document.documentElement.dataset.theme = t;
  else delete document.documentElement.dataset.theme;
  applyAccent(t);
  // Ambient colours re-clamp to the applied theme's bands (§5.3) — the
  // applied id, not state.settings: a live theme preview applies before
  // the setting is committed, and the stored value would re-inject the
  // previous family (the light-mode bug).
  if (typeof updateAmbientForTheme === 'function') updateAmbientForTheme(t);
  // Secondary surfaces follow live theme changes (T1): the queue popout
  // window listens for this and re-syncs its own palette. Fired on every
  // apply (startup, settings preview, commit) — cheap and harmless.
  window.dispatchEvent(new CustomEvent('albuman:theme', { detail: t || 'dark' }));
}
// Ambient injection (report-styling §5, Stage 2): takes the family-
// INDEPENDENT raw picks, clamps them into the *active* theme's bands
// and sets the --ambient-* overrides inline on <html>; null/falsy
// clears them so the theme's hardcoded fallback tricolor shows. Count
// controls how many slots go inline (§5.3); the @property transition
// crossfades the change.
function applyAmbient(rawPicks, famOverride) {
  const el = document.documentElement;
  const off = () => AlbumanAmbient.PROPS.forEach(p => el.style.removeProperty(p));
  if (state.settings.ambient === false || !rawPicks) { off(); return; }
  const fam = famOverride || resolveTheme(state.settings.theme) || 'dark';
  const t = AlbumanAmbient.tokens(rawPicks, fam, state.settings.ambient_colors);
  if (!t) { off(); return; }
  AlbumanAmbient.PROPS.forEach((p) => {
    if (t[p]) el.style.setProperty(p, t[p]);
    else el.style.removeProperty(p);
  });
}
// OS light/dark flips re-resolve a follow-system theme live (the event
// also re-syncs the popout through player-ui's relay).
try {
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    applyTheme(state.settings.theme);
  });
} catch {}
function slugForSource(name, taken) {
  const base = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'source';
  let id = base, n = 2;
  while (taken.has(id)) id = `${base}-${n++}`;
  return id;
}
async function openSettings() {
  const [s, cat] = await Promise.all([api('settings:get'), api('sources:catalog').catch(() => null)]);
  const types = (cat && cat.types) || {};
  const builtin = (cat && cat.builtin) || {};
  const typeLabel = (t) => (types[t] && types[t].label) || t;
  const BUILTIN_LABELS = {};
  for (const k of Object.keys(builtin)) for (const b of builtin[k]) BUILTIN_LABELS[b.id] = b.label;
  // Editable model: per-category rows {id, on} (enabled first, in try
  // order) plus the custom-source list.
  const model = {
    custom: ((cat && cat.custom) || []).map(c => ({ ...c })),
    lists: {},
  };
  const customById = (sid) => model.custom.find(c => 'custom:' + c.id === sid) || null;
  const labelFor = (sid) => {
    if (BUILTIN_LABELS[sid]) return BUILTIN_LABELS[sid];
    const c = customById(sid);
    return c ? `${c.name || typeLabel(c.type)} — ${typeLabel(c.type)}` : sid;
  };
  // A custom type fits its own category; image templates fit both art lists.
  const fitsCat = (ctype, key) => {
    const t = types[ctype];
    if (!t) return false;
    if (t.category === key) return true;
    return t.category === 'image' && (key === 'album_art_sources' || key === 'artist_art_sources');
  };
  for (const [key] of SETTINGS_CATS) {
    const saved = Array.isArray(s[key]) && s[key].length ? s[key] : (builtin[key] || []).map(b => b.id);
    const enabled = saved.filter(sid => BUILTIN_LABELS[sid] || (customById(sid) && fitsCat(customById(sid).type, key)));
    const rows = enabled.map(sid => ({ id: sid, on: true }));
    const seen = new Set(enabled);
    for (const b of (builtin[key] || [])) if (!seen.has(b.id)) { rows.push({ id: b.id, on: false }); seen.add(b.id); }
    for (const c of model.custom) {
      const sid = 'custom:' + c.id;
      if (fitsCat(c.type, key) && !seen.has(sid)) rows.push({ id: sid, on: false });
    }
    model.lists[key] = rows;
  }

  const m = modal(`<h3>Settings</h3>
    <div id="s-lists"></div>
    <h4 class="s-head">Custom sources</h4>
    <div id="s-custom"></div>
    <div id="s-addform">
      <select id="s-ctype">${Object.entries(types).map(([t, d]) => `<option value="${esc(t)}">${esc(d.label)}</option>`).join('')}</select>
      <input id="s-cname" placeholder="Name (shown in results)">
      <input id="s-curl" placeholder="https://…">
      <button id="s-cadd" class="btn">Add</button>
    </div>
    <div class="muted" id="s-chint"></div>
    <h4 class="s-head">Appearance</h4>
    <label class="s-check"><input id="s-sysfollow" type="checkbox" ${s.follow_system ? 'checked' : ''}> Follow system light/dark (theme choice reduces to a palette family; the light level follows the OS mode live)</label>
    <label class="s-check s-threads">Theme:
      <select id="s-theme"></select>
      <span class="muted">Paper and Paper dark are ported from the moodalike palette (preview applies immediately; Cancel reverts)</span>
    </label>
    <label class="s-check s-threads">Accent colour:
      <input id="s-accent" type="color" value="${/^#[0-9a-fA-F]{6}$/.test(s.accent_color || '') ? s.accent_color : '#1db954'}">
      <button id="s-accent-reset" class="btn mini ghost">Theme default</button>
      <span class="muted">optional — overrides the theme's accent; the tints (hover, soft, line, glow, text ink) re-derive per theme</span>
    </label>
    <label class="s-check"><input id="s-ambient" type="checkbox" ${s.ambient === false ? '' : 'checked'}> Art-reactive background (the window's tricolor derives from the playing track's art, crossfading between tracks)</label>
    <label class="s-check s-threads">Colours to derive from the art:
      <select id="s-ambient-count">${[1, 2, 3].map(n => `<option value="${n}"${(Number(s.ambient_colors) || 3) === n ? ' selected' : ''}>${n}</option>`).join('')}</select>
      <span class="muted">fewer colours keep more of the theme's own base visible</span>
    </label>
    <h4 class="s-head">Behaviour</h4>
    <label class="s-check"><input id="s-choose" type="checkbox" ${s.choose_mode ? 'checked' : ''}> Choose mode (pick art per source instead of taking the first hit)</label>
    <label class="s-check"><input id="s-remux-backup" type="checkbox" ${s.remux_keep_backup ? 'checked' : ''}> Keep remux backups (preserve originals replaced by remuxes as *.container-backup)</label>
    <label class="s-check s-threads">Worker threads for heavy actions:
      <input id="s-threads" type="number" min="1" max="16" step="1" value="${clampThreads(Number(s.worker_threads))}">
      <span class="muted">1–16 — more threads run FLAC checks and bulk fetches in parallel (more CPU)</span>
    </label>
    <div class="row s-cache-row">
      <button id="s-flacache-reset" class="btn danger-ghost mini">Reset FLAC check cache…</button>
      <span class="muted">cached results make re-checks fast — only new or changed files are re-probed; reset forces a full re-probe</span>
    </div>
    <div class="row s-cache-row">
      <button id="s-httpcache-reset" class="btn danger-ghost mini">Reset online lookup cache…</button>
      <span class="muted">MusicBrainz / LRCLib / Genius results are cached for a day — reset forces fresh lookups</span>
    </div>
    <div class="row"><button id="m-ok" class="primary">Save</button><button id="m-cancel">Cancel</button><span id="s-err" class="muted"></span></div>`);
  const err = m.querySelector('#s-err');

  const renderLists = () => {
    m.querySelector('#s-lists').innerHTML = SETTINGS_CATS.map(([key, title]) => {
      const on = model.lists[key].filter(r => r.on);
      const off = model.lists[key].filter(r => !r.on);
      const rowHtml = (r, i) => `
        <div class="src-row${r.on ? '' : ' off'}">
          <input type="checkbox" data-cat="${esc(key)}" data-id="${esc(r.id)}" ${r.on ? 'checked' : ''}>
          <span class="src-name" title="${esc(r.id)}">${esc(labelFor(r.id))}</span>
          ${r.on ? `<span class="src-ord"><button class="btn mini" data-up="${i}"${i === 0 ? ' disabled' : ''}>↑</button><button class="btn mini" data-down="${i}"${i === on.length - 1 ? ' disabled' : ''}>↓</button></span>` : ''}
        </div>`;
      return `<div data-cat="${esc(key)}"><h4 class="s-head">${esc(title)} <span class="muted">— tried in this order</span></h4>
        <div class="src-list">${on.map(rowHtml).join('')}${off.map(r => rowHtml(r, -1)).join('')}</div></div>`;
    }).join('');
  };
  const renderCustom = () => {
    const el = m.querySelector('#s-custom');
    el.innerHTML = model.custom.length
      ? `<div class="src-list">${model.custom.map(c => {
          const field = (types[c.type] || {}).url_field;
          return `<div class="src-row">
            <span class="src-name" title="custom:${esc(c.id)}">${esc(c.name || typeLabel(c.type))}</span>
            <span class="chip">${esc(typeLabel(c.type))}</span>
            <code class="ellipsis" title="${esc(c[field] || '')}">${esc(c[field] || '')}</code>
            <button class="btn danger-ghost mini" data-del="${esc(c.id)}">Remove</button>
          </div>`;
        }).join('')}</div>`
      : '<div class="muted">(none — add an LRCLib-compatible instance or an image URL template below)</div>';
  };
  renderLists();
  renderCustom();

  const listsEl = m.querySelector('#s-lists');
  listsEl.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-up], button[data-down]');
    if (!btn) return;
    const key = btn.closest('[data-cat]').dataset.cat;
    const on = model.lists[key].filter(r => r.on);
    const i = Number(btn.dataset.up != null ? btn.dataset.up : btn.dataset.down);
    const j = btn.dataset.up != null ? i - 1 : i + 1;
    if (j < 0 || j >= on.length) return;
    [on[i], on[j]] = [on[j], on[i]];
    model.lists[key] = [...on, ...model.lists[key].filter(r => !r.on)];
    renderLists();
  });
  listsEl.addEventListener('change', (e) => {
    const cb = e.target.closest('input[type="checkbox"]');
    if (!cb) return;
    const row = model.lists[cb.dataset.cat].find(r => r.id === cb.dataset.id);
    if (!row) return;
    row.on = cb.checked; // enabling appends at the end of the order
    model.lists[cb.dataset.cat] = [...model.lists[cb.dataset.cat].filter(r => r.on), ...model.lists[cb.dataset.cat].filter(r => !r.on)];
    renderLists();
  });
  m.querySelector('#s-custom').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-del]');
    if (!btn) return;
    model.custom = model.custom.filter(c => c.id !== btn.dataset.del);
    for (const [key] of SETTINGS_CATS) model.lists[key] = model.lists[key].filter(r => r.id !== 'custom:' + btn.dataset.del);
    renderLists(); renderCustom();
  });

  const typeSel = m.querySelector('#s-ctype');
  const urlInput = m.querySelector('#s-curl');
  m.querySelector('#s-flacache-reset').onclick = async () => {
    if (!confirm('Discard all cached FLAC check results? The next check re-probes every file from scratch.')) return;
    try {
      const removed = await api('flaccheck:resetCache');
      // the verdict behind the toolbar button referred to cached results — drop it
      flacCheck.summary = null; flacCheck.reports = []; flacCheck.error = '';
      refreshFlacButton();
      err.textContent = removed ? `cache reset (${removed} file(s) removed)` : 'no cached results found';
      status('FLAC check cache reset — the next check rescans everything.');
    } catch (e) {
      err.textContent = `could not reset the cache: ${String((e && e.message) || e)}`;
    }
  };
  m.querySelector('#s-httpcache-reset').onclick = async () => {
    if (!confirm('Discard the cached online lookup results (MusicBrainz, LRCLib, Genius)? The next fetches hit the APIs fresh.')) return;
    try {
      await api('http:resetCache');
      err.textContent = 'online lookup cache reset';
      status('Online lookup cache reset.');
    } catch (e) {
      err.textContent = `could not reset the cache: ${String((e && e.message) || e)}`;
    }
  };
  const syncAddForm = () => {
    const d = types[typeSel.value] || {};
    m.querySelector('#s-chint').textContent = d.category === 'image'
      ? 'Image templates use {artist} and {album} placeholders (URL-encoded); the new source joins both art lists.'
      : 'LRCLib-compatible instances are queried like the built-in LRCLib; the new source joins the lyrics list.';
  };
  typeSel.onchange = syncAddForm;
  syncAddForm();
  m.querySelector('#s-cadd').onclick = () => {
    err.textContent = '';
    const type = typeSel.value;
    const d = types[type] || {};
    const name = m.querySelector('#s-cname').value.trim();
    const url = urlInput.value.trim();
    if (!name) { err.textContent = 'give the source a name'; return; }
    if (!/^https?:\/\//i.test(url)) { err.textContent = `${d.url_label || 'the URL'} must start with http:// or https://`; return; }
    const id = slugForSource(name, new Set(model.custom.map(c => c.id)));
    model.custom.push(d.url_field ? { id, type, name, [d.url_field]: url } : { id, type, name });
    for (const [key] of SETTINGS_CATS) {
      if (fitsCat(type, key) && !model.lists[key].some(r => r.id === 'custom:' + id)) model.lists[key].push({ id: 'custom:' + id, on: true });
    }
    m.querySelector('#s-cname').value = '';
    urlInput.value = '';
    renderLists(); renderCustom();
  };

  const themeSel = m.querySelector('#s-theme');
  const sysFollow = m.querySelector('#s-sysfollow');
  // follow-system reduces the choice to the palette families; without
  // it the full four-palette list is offered
  const renderThemeOptions = () => {
    const list = sysFollow.checked
      ? THEME_FAMILIES.map(([id, label]) => [id, label])
      : THEMES;
    const cur = sysFollow.checked && !list.some(([id]) => id === (s.theme || 'dark'))
      ? 'dark' // a concrete variant id is meaningless as a family
      : (s.theme || 'dark');
    themeSel.innerHTML = list.map(([id, label]) => `<option value="${id}"${cur === id ? ' selected' : ''}>${esc(label)}</option>`).join('');
  };
  renderThemeOptions();
  sysFollow.onchange = () => { renderThemeOptions(); applyTheme(themeSel.value); };
  // accent preview: mutate the live setting, re-apply (the derivation
  // reads state.settings.accent_color); Cancel restores the saved value.
  // The reset button clears the override for the pending commit too —
  // the picker's stale value would otherwise re-save it (dataset flag).
  const accentInput = m.querySelector('#s-accent');
  const accentHex = () => (accentInput.dataset.cleared
    ? null
    : (/^#[0-9a-fA-F]{6}$/.test(accentInput.value) ? accentInput.value : null));
  accentInput.oninput = () => {
    delete accentInput.dataset.cleared;
    state.settings.accent_color = accentHex();
    applyTheme(themeSel.value);
  };
  m.querySelector('#s-accent-reset').onclick = () => {
    accentInput.dataset.cleared = '1';
    delete state.settings.accent_color;
    applyTheme(themeSel.value);
    // show the palette's own accent in the picker while cleared
    accentInput.value = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
  };
  themeSel.onchange = () => applyTheme(themeSel.value); // live preview (resolved)
  // ambient preview: same mutate-and-reapply pattern as the accent —
  // the count change re-derives token slots, the toggle clears/applies
  const ambientInput = m.querySelector('#s-ambient');
  const ambientCount = m.querySelector('#s-ambient-count');
  ambientInput.onchange = () => {
    state.settings.ambient = ambientInput.checked;
    window.updateAmbientForTheme();
  };
  ambientCount.onchange = () => {
    state.settings.ambient_colors = Number(ambientCount.value);
    window.updateAmbientForTheme();
  };
  m.querySelector('#m-cancel').onclick = () => {
    state.settings.accent_color = (/^#[0-9a-fA-F]{6}$/.test(s.accent_color || '') ? s.accent_color : undefined);
    state.settings.ambient = s.ambient !== false; // undo the previews
    state.settings.ambient_colors = Number(s.ambient_colors) || 3;
    applyTheme(s.theme); // undo the preview
    closeModal();
  };
  m.querySelector('#m-ok').onclick = async () => {
    err.textContent = '';
    const patch = {
      custom_sources: model.custom,
      theme: themeSel.value,
      follow_system: sysFollow.checked,
      accent_color: accentHex() || null,
      ambient: ambientInput.checked,
      ambient_colors: Number(ambientCount.value) || 3,
      choose_mode: m.querySelector('#s-choose').checked,
      remux_keep_backup: m.querySelector('#s-remux-backup').checked,
      worker_threads: clampThreads(Number(m.querySelector('#s-threads').value)),
    };
    for (const [key, title] of SETTINGS_CATS) {
      const ids = model.lists[key].filter(r => r.on).map(r => r.id);
      // an empty list would silently fall back to all defaults — refuse
      if (!ids.length) { err.textContent = `keep at least one ${title.toLowerCase().replace(/ sources$/, ' source')} enabled`; return; }
      patch[key] = ids;
    }
    try { state.settings = await api('settings:merge', patch); } catch {}
    closeModal(); status('Settings saved.');
  };
}

// ---------- auto-update ----------
// main runs electron-updater (checks GitHub Releases on startup, downloads
// in the background) and streams state on update:state. The renderer only
// surfaces it: a small notifier pill in the topbar while an update is
// available, and an update window where the user picks what happens —
// nothing installs without that choice.
const updateUI = { state: null, modal: null };
const UPDATE_SHOWN = ['available', 'downloading', 'downloaded'];

function wireUpdates() {
  api('update:check').then(applyUpdateState).catch(() => {});
  window.albuman.on('update:state', applyUpdateState);
  $('btn-update').onclick = () => openUpdateWindow();
}

function applyUpdateState(s) {
  updateUI.state = s;
  const btn = $('btn-update');
  const show = UPDATE_SHOWN.includes(s.status);
  btn.hidden = !show;
  if (show) {
    btn.innerHTML = `${AlbumanIcons.svg('up')} v${s.version || ''}`;
    btn.classList.toggle('ready', s.status === 'downloaded');
    btn.title = s.status === 'downloaded'
      ? `Update to v${s.version} downloaded — click for details`
      : s.status === 'downloading'
        ? `Downloading v${s.version} (${Math.round(s.percent || 0)}%)…`
        : `Update v${s.version} available — click for details`;
  }
  // live-refresh the open update window (progress, buttons)
  if (updateUI.modal && updateUI.modal.isConnected) renderUpdateStatus();
}

function renderUpdateStatus() {
  const s = updateUI.state;
  const m = updateUI.modal;
  if (!s || !m) return;
  const st = m.querySelector('#u-status');
  const now = m.querySelector('#u-now');
  if (st) st.textContent = s.status === 'downloaded'
    ? 'Downloaded and verified — ready to install.'
    : s.status === 'downloading'
      ? `Downloading… ${Math.round(s.percent || 0)}%`
      : s.status === 'error' ? `Update check failed: ${s.error || 'unknown error'}` : '';
  if (now) {
    now.disabled = s.status !== 'downloaded';
    now.title = s.status === 'downloaded' ? 'Quit and install now' : 'still downloading…';
  }
}

async function openUpdateWindow() {
  const s = updateUI.state;
  if (!s || !s.version) return;
  const m = modal(`<h3>Update to v${esc(s.version)}</h3>
    <div class="muted" id="u-range">running v${esc(s.current || '?')} → v${esc(s.version)}</div>
    <div id="u-status"></div>
    <h4 class="s-head">Changes since v${esc(s.current || '')}</h4>
    <ul id="u-commits"><li class="muted">Loading changes…</li></ul>
    <div class="row">
      <button id="u-now" class="btn primary">Install and restart</button>
      <button id="u-later" class="btn">Install on exit</button>
      <button id="u-cancel" class="btn ghost">Cancel</button>
    </div>`);
  updateUI.modal = m;
  renderUpdateStatus();
  m.querySelector('#u-later').onclick = async () => {
    try { await api('update:install', 'onQuit'); } catch {}
    closeModal();
    status(`Update v${s.version} will be installed when you quit Albuman.`);
  };
  m.querySelector('#u-cancel').onclick = async () => {
    try { await api('update:install', 'cancel'); } catch {}
    closeModal();
    status('Update skipped — you can install it later from the Update button.');
  };
  m.querySelector('#u-now').onclick = async () => {
    try { await api('update:install', 'now'); } catch (e) { status(`Could not install: ${String((e && e.message) || e)}`); }
  };
  // Commit list between the running and the new version, via the GitHub
  // compare API (main process; the renderer's CSP blocks external fetches).
  const list = m.querySelector('#u-commits');
  try {
    const r = await api('update:commits');
    list.innerHTML = r.commits.length
      ? r.commits.map((c) => `<li>${esc(c.message)}<span class="u-meta">${esc(c.sha)} · ${esc(c.author)} · ${esc((c.date || '').slice(0, 10))}</span></li>`).join('')
      : '<li class="muted">No commits between the two tags.</li>';
  } catch (e) {
    const url = `https://github.com/${'Seraph353'}/${'AlbumanElectron'}/releases`;
    list.innerHTML = `<li>Change list unavailable: ${esc(String((e && e.message) || e))}
      <span class="u-meta">You can read the release notes online instead — <a href="#" id="u-open-releases">open the releases page</a>.</span></li>`;
    list.querySelector('#u-open-releases').onclick = (ev) => {
      ev.preventDefault();
      api('shell:openExternal', url).catch(() => {});
    };
  }
}

// ---------- FLAC check state ----------
// A run lives here rather than in the modal so it keeps going when the
// window is closed; the toolbar button shows progress and the verdict.
// Verify and the lossy-source scan default ON: a header-only pass is the
// weakest version of the check, and both degrade gracefully without
// ffmpeg/flac ("not verified" notes instead of failures).
const flacCheck = { running: false, dir: '', verify: true, deep: true, done: 0, total: 0, reports: [], summary: null, error: '', tally: { all: 0, issues: 0, bad: 0, lossy: 0, remux: 0 } };
let flacModal = null; // live FLAC window element; stale once disconnected

function flacHasIssues(sum) {
  return !!sum && (sum.bad + sum.suspect + sum.need_remux + sum.lossy) > 0;
}
function flacSummaryLine(sum) {
  const cached = sum.cache_hits ? ` (${sum.cache_hits} unchanged from cache)` : '';
  return `scanned ${sum.scanned}${cached}: ${sum.bad} bad, ${sum.suspect} suspect, ${sum.need_remux} need remux, ${sum.lossy} lossy`;
}
function refreshFlacButton() {
  const b = $('btn-flac');
  b.classList.remove('flac-running', 'flac-ok', 'flac-bad');
  if (flacCheck.running) b.classList.add('flac-running');
  else if (flacCheck.error) b.classList.add('flac-bad');
  else if (flacCheck.summary) b.classList.add(flacHasIssues(flacCheck.summary) ? 'flac-bad' : 'flac-ok');
}
// ---------- FLAC results view: status filter + artist/album tree ----------
const flacView = { filter: 'all', query: '', collapsed: new Set() };
const flacGroupTally = new Map(); // group key -> { files, issues }
const FLAC_FILTERS = [
  ['all', 'All'], ['issues', 'Issues'], ['bad', 'Bad'], ['lossy', 'Lossy'], ['remux', 'Needs remux'],
];

function flacIsIssue(r) {
  return r.status === 'warning' || r.status === 'error' || !!r.is_lossy || !!r.needs_remux;
}
function flacReportMatches(r) {
  if (flacView.query && !String(r.path).toLowerCase().includes(flacView.query.toLowerCase())) return false;
  switch (flacView.filter) {
    case 'issues': return flacIsIssue(r);
    case 'bad': return r.status === 'error';
    case 'lossy': return !!r.is_lossy;
    case 'remux': return !!r.needs_remux;
    default: return true;
  }
}
// Path relative to the scanned folder: the <Artist>/<Album>/track layout
// gives the grouping (best effort for arbitrarily chosen folders).
function flacRelParts(filePath) {
  const norm = (s) => String(s).replace(/\\/g, '/');
  let rel = norm(filePath);
  const root = norm(flacCheck.dir || '').replace(/\/+$/, '');
  if (root && rel.startsWith(root + '/')) rel = rel.slice(root.length + 1);
  return rel.split('/');
}
function flacGrouping(r) {
  const parts = flacRelParts(r.path);
  if (parts.length >= 3) return { artist: parts[0], album: parts[1] };
  if (parts.length === 2) return { artist: parts[0], album: null };
  return { artist: null, album: null };
}
function flacFileRow(r, level) {
  const div = document.createElement('div');
  div.className = 'f-row lvl' + level;
  div.innerHTML = `<span class="st sev-${esc(r.status || 'info')}">${esc(r.status || 'info')}</span>` +
    `<span class="f-name" title="${esc(r.path)}">${esc(String(r.path).split(/[\\/]/).slice(-1))}</span>` +
    `<span class="what">${esc((r.container_label || '') + ' / ' + (r.codec_label || ''))}</span>`;
  div.onclick = () => showFlacDetail(r.path);
  return div;
}
function flacGroupEl(name, key, sub) {
  const g = document.createElement('div');
  g.className = 'f-group' + (sub ? ' sub' : '') + (flacView.collapsed.has(key) ? '' : ' open');
  g.dataset.key = key;
  const head = document.createElement('div');
  head.className = 'f-group-head';
  head.innerHTML = `<span class="arrow"></span><b>${esc(name)}</b><span class="muted g-count"></span>`;
  head.onclick = () => {
    g.classList.toggle('open');
    if (g.classList.contains('open')) flacView.collapsed.delete(key);
    else flacView.collapsed.add(key);
  };
  const body = document.createElement('div');
  body.className = 'f-group-body';
  g.append(head, body);
  return g;
}
function flacBumpGroup(key, issue) {
  const t = flacGroupTally.get(key) || { files: 0, issues: 0 };
  t.files++;
  if (issue) t.issues++;
  flacGroupTally.set(key, t);
}
function flacGroupBadge(key) {
  if (!flacModal || !flacModal.isConnected) return;
  const el = flacModal.querySelector(`.f-group[data-key="${CSS.escape(key)}"] .g-count`);
  if (!el) return;
  const t = flacGroupTally.get(key) || { files: 0, issues: 0 };
  el.textContent = `${t.files} file${t.files === 1 ? '' : 's'} · ${t.issues ? `${t.issues} issue${t.issues === 1 ? '' : 's'}` : 'clean'}`;
}
// Full rebuild of the grouped tree from the current reports + view state.
function buildFlacTree() {
  if (!flacModal || !flacModal.isConnected) return;
  const tree = flacModal.querySelector('#f-tree');
  if (!tree) return;
  flacGroupTally.clear();
  tree.innerHTML = '';
  const artists = new Map();
  const loose = [];
  for (const r of flacCheck.reports) {
    if (!flacReportMatches(r)) continue;
    const g = flacGrouping(r);
    if (!g.artist) { loose.push(r); continue; }
    let a = artists.get(g.artist);
    if (!a) { a = { albums: new Map(), loose: [] }; artists.set(g.artist, a); }
    if (g.album) {
      let al = a.albums.get(g.album);
      if (!al) { al = []; a.albums.set(g.album, al); }
      al.push(r);
    } else a.loose.push(r);
  }
  for (const r of loose) tree.appendChild(flacFileRow(r, 0));
  for (const [artist, a] of artists) {
    const ag = flacGroupEl(artist, artist, false);
    tree.appendChild(ag);
    const agBody = ag.querySelector('.f-group-body');
    for (const r of a.loose) {
      flacBumpGroup(artist, flacIsIssue(r));
      agBody.appendChild(flacFileRow(r, 1));
    }
    for (const [album, files] of a.albums) {
      const akey = artist + '/' + album;
      const al = flacGroupEl(album, akey, true);
      agBody.appendChild(al);
      const alBody = al.querySelector('.f-group-body');
      for (const r of files) {
        flacBumpGroup(artist, flacIsIssue(r));
        flacBumpGroup(akey, flacIsIssue(r));
        alBody.appendChild(flacFileRow(r, 2));
      }
      flacGroupBadge(akey);
    }
    flacGroupBadge(artist);
  }
  if (!tree.children.length) tree.innerHTML = '<div class="f-empty">no files match the current filter</div>';
}
// Live append (files arrive sorted, so new groups always belong at the end).
function appendFlacReport(r) {
  flacCheck.reports.push(r);
  flacTallyAdd(r);
  updateFlacChips();
  if (!flacModal || !flacModal.isConnected || !flacReportMatches(r)) return;
  const tree = flacModal.querySelector('#f-tree');
  if (!tree) return;
  const empty = tree.querySelector('.f-empty');
  if (empty) empty.remove();
  const g = flacGrouping(r);
  const issue = flacIsIssue(r);
  if (!g.artist) { tree.appendChild(flacFileRow(r, 0)); return; }
  let ag = tree.querySelector(`.f-group[data-key="${CSS.escape(g.artist)}"]`);
  if (!ag) { ag = flacGroupEl(g.artist, g.artist, false); tree.appendChild(ag); }
  flacBumpGroup(g.artist, issue);
  flacGroupBadge(g.artist);
  if (!g.album) { ag.querySelector('.f-group-body').appendChild(flacFileRow(r, 1)); return; }
  const akey = g.artist + '/' + g.album;
  let al = ag.querySelector(`.f-group[data-key="${CSS.escape(akey)}"]`);
  if (!al) { al = flacGroupEl(g.album, akey, true); ag.querySelector('.f-group-body').appendChild(al); }
  flacBumpGroup(akey, issue);
  flacGroupBadge(akey);
  al.querySelector('.f-group-body').appendChild(flacFileRow(r, 2));
}
function flacTallyAdd(r) {
  const t = flacCheck.tally;
  t.all++;
  if (flacIsIssue(r)) t.issues++;
  if (r.status === 'error') t.bad++;
  if (r.is_lossy) t.lossy++;
  if (r.needs_remux) t.remux++;
}
function flacTallyReset() {
  flacCheck.tally = { all: 0, issues: 0, bad: 0, lossy: 0, remux: 0 };
  flacGroupTally.clear();
}
function updateFlacChips() {
  if (!flacModal || !flacModal.isConnected) return;
  for (const btn of flacModal.querySelectorAll('.f-filter')) {
    const span = btn.querySelector('.n');
    if (span) span.textContent = `(${flacCheck.tally[btn.dataset.filter] || 0})`;
    btn.classList.toggle('on', btn.dataset.filter === flacView.filter);
  }
}
function setFlacProgress(visible) {
  const prog = flacModal && flacModal.querySelector('#f-progress');
  if (!prog) return;
  prog.hidden = !visible;
  if (!visible) return;
  const fill = prog.querySelector('#f-bar-fill');
  if (fill) fill.style.width = flacCheck.total ? `${Math.round(100 * flacCheck.done / flacCheck.total)}%` : '0%';
  const txt = prog.querySelector('#f-progress-text');
  if (txt) txt.textContent = flacCheck.total ? `${flacCheck.done} / ${flacCheck.total} files` : 'scanning…';
}
// Repaint the open FLAC window (if any) from the current check state.
function renderFlacResults() {
  if (!flacModal || !flacModal.isConnected) return;
  const tree = flacModal.querySelector('#f-tree');
  const reportEl = flacModal.querySelector('#f-report');
  const detail = flacModal.querySelector('#f-detail');
  const run = flacModal.querySelector('#f-run');
  run.disabled = flacCheck.running;
  run.textContent = flacCheck.running ? 'Checking…' : 'Check';
  if (tree) tree.innerHTML = '';
  if (detail) detail.innerHTML = '';
  if (flacCheck.running) {
    const counts = flacCheck.total ? ` — ${flacCheck.done}/${flacCheck.total} files` : '';
    reportEl.textContent = `Checking ${flacCheck.dir}${counts} — the check keeps running if you close this window.`;
    setFlacProgress(true);
    updateFlacChips();
    return;
  }
  setFlacProgress(false);
  updateFlacChips();
  if (flacCheck.error) { reportEl.textContent = `check failed: ${flacCheck.error}`; return; }
  if (!flacCheck.summary) { reportEl.textContent = 'Pick Check to scan the chosen folder.'; return; }
  buildFlacTree();
  reportEl.textContent = flacSummaryLine(flacCheck.summary);
}
// Live per-file progress streamed from the backend worker via main.
function onFlacProgress(p) {
  if (!flacCheck.running || !p) return;
  flacCheck.done = p.done || 0;
  flacCheck.total = p.total || 0;
  status(`FLAC check ${flacCheck.done}/${flacCheck.total || '?'}…`);
  if (p.path) {
    appendFlacReport({
      path: p.path, status: p.status,
      container_label: p.container_label, codec_label: p.codec_label,
      is_lossy: !!p.is_lossy, needs_remux: !!p.needs_remux,
    });
  }
  if (!flacModal || !flacModal.isConnected) return;
  setFlacProgress(true);
  const reportEl = flacModal.querySelector('#f-report');
  if (reportEl) reportEl.textContent = `Checking ${flacCheck.dir} — ${flacCheck.done}/${flacCheck.total} files…`;
}
if (window.albuman && typeof window.albuman.on === 'function') {
  window.albuman.on('flaccheck:progress', (p) => onFlacProgress(p));
}
async function runFlacCheck(dir, verify, deep) {
  if (flacCheck.running) return;
  Object.assign(flacCheck, { running: true, dir, verify, deep, reports: [], summary: null, error: '' });
  flacTallyReset();
  refreshFlacButton();
  renderFlacResults();
  status(`FLAC check running on ${dir}…`);
  try {
    const sum = await api('flaccheck:checkPaths', [dir], { verify, deep, concurrency: threadLimit(), cacheRoot: dir });
    flacCheck.summary = sum;
    flacCheck.reports = sum.reports || [];
    flacTallyReset();
    for (const r of flacCheck.reports) flacTallyAdd(r);
    status(`FLAC check done — ${flacSummaryLine(sum)}`);
  } catch (e) {
    flacCheck.error = String((e && e.message) || e);
    status(`FLAC check failed: ${flacCheck.error}`);
  }
  flacCheck.running = false;
  refreshFlacButton();
  renderFlacResults();
}

// ---------- remux review: verify, then adopt or discard ----------
const flacRemux = { rows: [], running: false };

function fmtBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '?';
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = n, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${i === 0 || v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}
function renderFlacRemuxView(progressNote) {
  if (!flacModal || !flacModal.isConnected) return;
  const view = flacModal.querySelector('#f-remux-view');
  if (!view) return;
  const rows = flacRemux.rows;
  if (!rows.length && !progressNote) { view.hidden = true; view.innerHTML = ''; return; }
  view.hidden = false;
  const chip = (r) => {
    if (r.adopted === true) return '<span class="chip f-chip-info">replaced</span>';
    if (r.adopted === false) return '<span class="chip f-chip-error">not replaced</span>';
    if (r.discarded) return '<span class="chip">discarded</span>';
    return r.ok ? '<span class="chip">remuxed</span>' : '<span class="chip f-chip-error">failed</span>';
  };
  const verifyLine = (r) => {
    if (!r.ok) return `<span class="f-verify bad">${esc(r.note || 'remux failed')}</span>`;
    if (r.verified === 'decoded-md5') {
      return '<span class="f-verify ok">audio verified — decoded MD5s match, bit-identical to the source</span>';
    }
    return `<span class="f-verify warn">${esc(r.verify_message || 'decodes cleanly (decoded-MD5 comparison unavailable)')}</span>`;
  };
  const keepBackup = !!(state.settings && state.settings.remux_keep_backup);
  let html = `<h4>Remux review <span class="muted">(${rows.filter(r => r.ok).length} of ${rows.length} remuxed)</span></h4>`;
  if (progressNote) html += `<div class="muted">${esc(progressNote)}</div>`;
  html += '<ul class="f-remux-list">' + rows.map(r => `
    <li>
      <div class="f-remux-head"><b title="${esc(r.source)}">${esc(r.name)}</b>${chip(r)}</div>
      <div class="muted">${fmtBytes(r.source_size)} → ${fmtBytes(r.target_size)}${r.target ? ` · ${esc(r.target)}` : ''}</div>
      ${verifyLine(r)}
      ${r.adopted === true ? (keepBackup
        ? '<span class="f-verify ok">the original is kept beside it as *.container-backup</span>'
        : '<span class="f-verify ok">the original was replaced; no backup kept</span>') : ''}
      ${r.adopted === false ? `<span class="f-verify bad">${esc(r.note)}</span>` : ''}
    </li>`).join('') + '</ul>';
  const pending = rows.filter(r => r.ok && r.adopted === null && !r.discarded);
  if (pending.length) {
    html += `<div class="row">
      <button id="f-adopt" class="btn primary">Replace originals with remuxes</button>
      <button id="f-discard" class="btn ghost">Discard remuxed copies</button>
    </div>
    <div class="muted">Replacing keeps each original file name; ${keepBackup
      ? 'the old file is kept as &lt;name&gt;.container-backup.'
      : 'the old file is deleted once the swap succeeds (enable “Keep remux backups” in Settings to preserve it).'}</div>`;
  }
  view.innerHTML = html;
  const adopt = view.querySelector('#f-adopt');
  if (adopt) adopt.onclick = runFlacAdopt;
  const discard = view.querySelector('#f-discard');
  if (discard) discard.onclick = runFlacDiscard;
}
async function runFlacAdopt() {
  const rows = flacRemux.rows.filter(r => r.ok && r.adopted === null && !r.discarded);
  if (!rows.length) return;
  const keepBackup = !!(state.settings && state.settings.remux_keep_backup);
  if (!confirm(`Replace ${rows.length} original file(s) with their verified remuxes? Each original keeps its name${keepBackup ? ' and is preserved as <name>.container-backup' : ' and is then deleted — no backup is kept'}.`)) return;
  const adopted = [];
  for (const r of rows) {
    renderFlacRemuxView(`Replacing ${r.name}…`);
    const res = await api('remux:adopt', r.source, r.target, { keepBackup }).catch(e => ({ ok: false, message: String((e && e.message) || e) }));
    r.adopted = !!(res && res.ok);
    r.note = (res && res.message) || '';
    if (r.adopted) adopted.push(r);
    renderFlacRemuxView();
  }
  if (adopted.length) await refreshFlacAfterRemux(adopted);
  status(`FLAC remux: ${adopted.length} file(s) replaced with native FLAC${keepBackup ? ' — originals kept as *.container-backup.' : '.'}`);
}
async function runFlacDiscard() {
  const rows = flacRemux.rows.filter(r => r.ok && r.adopted === null && !r.discarded);
  if (!rows.length) return;
  if (!confirm(`Delete the ${rows.length} remuxed cop${rows.length === 1 ? 'y' : 'ies'}? The originals are not touched.`)) return;
  for (const r of rows) {
    const res = await api('remux:discard', r.source, r.target).catch(e => ({ ok: false, message: String((e && e.message) || e) }));
    r.discarded = !!(res && res.ok);
    if (!r.discarded) r.note = (res && res.message) || 'could not discard';
    renderFlacRemuxView();
  }
}
// Re-probe replaced files so the results tree reflects the new native FLACs.
async function refreshFlacAfterRemux(replaced) {
  for (const r of replaced) {
    try {
      const fresh = await api('flaccheck:probe', r.source, {});
      const i = flacCheck.reports.findIndex(x => String(x.path) === String(r.source));
      if (i >= 0) flacCheck.reports[i] = fresh;
    } catch {}
  }
  flacTallyReset();
  for (const r of flacCheck.reports) flacTallyAdd(r);
  if (flacCheck.summary) {
    const count = (fn) => flacCheck.reports.filter(fn).length;
    flacCheck.summary = {
      ...flacCheck.summary,
      bad: count(r => r.status === 'error'),
      suspect: count(r => r.status === 'warning'),
      lossy: count(r => r.is_lossy),
      need_remux: count(r => r.needs_remux),
    };
  }
  refreshFlacButton();
  renderFlacResults();
}

// Log-frequency position on the spectrogram's 30 Hz–22 kHz axis (matching
// the backend's row mapping), as a percentage from the top of the image.
function flacFreqTopPct(hz) {
  const fLo = 30, fHi = 22050;
  const t = Math.log(Math.max(Number(hz) || fLo, fLo) / fLo) / Math.log(fHi / fLo);
  return Math.max(0, Math.min(100, (1 - t) * 100));
}
// Plain-language verdict: why this track does or does not look fake.
function flacVerdict(full) {
  const s = full.spectral;
  const khz = (hz) => (hz / 1000).toFixed(1);
  if (full.error) return { cls: 'bad', text: `probe error: ${full.error}` };
  if (full.lossless === false) {
    return { cls: 'bad', text: `Lossy ${full.codec_label} audio — whatever the extension says, this is not a lossless rip.` };
  }
  if (s && s.likely_lossy) {
    let hint;
    if (!s.rolloff_hz) hint = 'nothing above 8 kHz, the signature of a very low-bitrate source';
    else if (s.rolloff_hz <= 16500) hint = `the band ends at ${khz(s.rolloff_hz)} kHz, the usual signature of 128 kbps MP3 or a low-bitrate stream`;
    else if (s.rolloff_hz <= 19500) hint = `the band ends at ${khz(s.rolloff_hz)} kHz, consistent with 192–256 kbps MP3 or AAC`;
    else hint = `the band ends near ${khz(s.rolloff_hz)} kHz, consistent with 320 kbps MP3 or a good AAC source`;
    return { cls: 'bad', text: `Lossy source suspected: ${hint} (${s.matching_windows} of ${s.windows} windows agree). Heuristic, not proof — quiet or dark masters can look the same.` };
  }
  if (s) {
    if (s.rolloff_hz) return { cls: 'ok', text: `No codec-style cutoff: energy extends to ${khz(s.rolloff_hz)} kHz${s.wall_hz != null ? ` and the ${khz(s.wall_hz)} kHz falloff is gradual` : ''}. Consistent with a genuine lossless rip.` };
    return { cls: 'ok', text: 'No frequency wall detected — consistent with a genuine lossless rip.' };
  }
  if ((full.findings || []).some(f => f.severity === 'error')) {
    return { cls: 'bad', text: 'Problems found — see the findings below.' };
  }
  return { cls: 'ok', text: 'No problems found.' };
}
// Row click → probe the track (always deep, so spectral facts exist) and
// render the detail view: verdict, findings, annotated spectrogram.
async function showFlacDetail(filePath) {
  if (!flacModal || !flacModal.isConnected) return;
  const detail = flacModal.querySelector('#f-detail');
  const name = String(filePath).split('/').slice(-1);
  detail.innerHTML = `<div class="muted">Probing ${esc(name)}…</div>`;
  let full;
  try { full = await api('flaccheck:probe', filePath, { verify: flacCheck.verify, deep: true }); }
  catch (e) {
    detail.innerHTML = `<div class="f-verdict bad">probe failed: ${esc(String((e && e.message) || e))}</div>`;
    return;
  }
  const s = full.spectral;
  const verdict = flacVerdict(full);
  let html = `<div class="f-detail-head"><b>${esc(name)}</b><span class="chip f-chip-${esc(full.status || 'info')}">${esc(full.status || 'info')}</span></div>
    <div class="muted">${esc(full.container_label)} container · ${esc(full.codec_label)} audio · ${full.lossless === false ? 'lossy' : full.lossless === true ? 'lossless' : 'unknown losslessness'}</div>
    <div class="f-verdict ${verdict.cls}">${esc(verdict.text)}</div>`;
  const findings = full.findings || [];
  if (findings.length) {
    html += '<ul class="f-findings">' + findings.map(f =>
      `<li class="f-sev-${esc(f.severity)}"><b>${esc(f.severity)}</b>${esc(f.message)}${f.fix ? ` <span class="muted">— ${esc(f.fix)}</span>` : ''}</li>`).join('') + '</ul>';
  }
  const dur = (full.audio || {}).duration_seconds || 0;
  const b64 = await api('flaccheck:spectrogram', filePath, dur, 0).catch(() => null);
  if (b64) {
    const marks = [];
    if (s) {
      if (s.wall_hz != null) {
        marks.push({ hz: s.wall_hz, bad: !!s.likely_lossy,
          label: `${(s.wall_hz / 1000).toFixed(1)} kHz cliff${s.wall_db != null ? ` (${s.wall_db.toFixed(1)} dB)` : ''}${s.likely_lossy ? ' — suspect cutoff' : ' — below the suspicion threshold'}` });
      }
      if (!s.rolloff_hz) marks.push({ hz: 8000, bad: !!s.likely_lossy, label: 'no energy above 8 kHz' });
      else if (s.wall_hz == null) marks.push({ hz: s.rolloff_hz, bad: false, label: `energy fades by ${(s.rolloff_hz / 1000).toFixed(1)} kHz` });
    }
    html += `<div class="f-spec"><img src="data:image/png;base64,${b64}" alt="spectrogram of ${esc(name)}">` +
      marks.map(mk => `<div class="f-spec-mark${mk.bad ? ' bad' : ''}" style="top:${flacFreqTopPct(mk.hz).toFixed(2)}%"><span>${esc(mk.label)}</span></div>`).join('') +
      `</div><div class="muted">Spectrogram — middle 45 s, 30 Hz–22 kHz log scale.${s ? '' : ' Spectral facts unavailable (ffmpeg missing, or the audio is too quiet).'}</div>`;
  } else {
    html += `<div class="muted">Spectrogram unavailable (ffmpeg missing, or the audio is too quiet).</div>`;
  }
  html += `<details class="f-raw"><summary>raw report</summary><pre class="report">${esc(JSON.stringify(full, null, 1).slice(0, 4000))}</pre></details>`;
  detail.innerHTML = html;
}

// ---------- FLAC window ----------
async function openFlacWindow() {
  let saved = {};
  try { saved = await api('settings:get'); } catch {}
  let flacDir = (saved.flac_root && String(saved.flac_root)) || state.root || '';
  const m = modal(`<h3>FLAC Check &amp; Remux</h3>
    <div class="row wrap">
      <span class="muted">Folder:</span><code id="f-dir">${esc(flacDir || '(none — choose a folder)')}</code>
      <button id="f-choose" class="btn ghost">Choose…</button>
    </div>
    <div class="row wrap f-opts">
      <label><input type="checkbox" id="f-verify"${flacCheck.verify ? ' checked' : ''}> Verify</label>
      <label><input type="checkbox" id="f-deep"${flacCheck.deep ? ' checked' : ''}> Look for lossy source</label>
      <button id="f-run" class="btn primary">Check</button>
      <button id="f-remux" class="btn ghost">Remux needing it…</button>
      <button id="f-train" class="btn ghost">Train detector…</button>
      <button id="f-close" class="btn ghost">Close</button>
    </div>
    <div id="f-progress" class="f-progress" hidden>
      <div class="f-bar"><div id="f-bar-fill"></div></div>
      <span id="f-progress-text" class="muted"></span>
    </div>
    <div class="row wrap f-controls">
      <div class="chips" id="f-filters"></div>
      <input id="f-search" type="search" placeholder="Filter by file name…">
      <button id="f-collapse" class="btn ghost">Collapse all</button>
      <button id="f-expand" class="btn ghost">Expand all</button>
    </div>
    <div id="f-tree"></div>
    <div id="f-remux-view" hidden></div>
    <div id="f-detail"></div>
    <pre class="report" id="f-report"></pre>`);
  flacModal = m;
  // visibility controls: status filter chips, name search, collapse/expand
  const filters = m.querySelector('#f-filters');
  filters.innerHTML = FLAC_FILTERS.map(([id, label]) => `<button class="chip f-filter" data-filter="${id}">${label} <span class="n"></span></button>`).join('');
  for (const btn of filters.querySelectorAll('.f-filter')) {
    btn.onclick = () => { flacView.filter = btn.dataset.filter; updateFlacChips(); buildFlacTree(); };
  }
  const search = m.querySelector('#f-search');
  search.value = flacView.query;
  let searchTimer = null;
  search.oninput = () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { flacView.query = search.value.trim(); buildFlacTree(); }, 250);
  };
  m.querySelector('#f-collapse').onclick = () => {
    for (const g of m.querySelectorAll('.f-group')) { g.classList.remove('open'); flacView.collapsed.add(g.dataset.key); }
  };
  m.querySelector('#f-expand').onclick = () => {
    flacView.collapsed.clear();
    for (const g of m.querySelectorAll('.f-group')) g.classList.add('open');
  };
  m.querySelector('#f-close').onclick = () => { flacModal = null; closeModal(); };
  m.querySelector('#f-train').onclick = () => { flacModal = null; closeModal(); openTrainWindow(); };
  m.querySelector('#f-choose').onclick = async () => {
    try {
      const p = await api('dialog:openFolder');
      if (!p) return;
      flacDir = p;
      m.querySelector('#f-dir').textContent = p;
      const merged = await api('settings:merge', { flac_root: p }).catch(() => null);
      if (merged) state.settings = merged;
    } catch (e) {
      m.querySelector('#f-report').textContent = `could not choose folder: ${String((e && e.message) || e)}`;
    }
  };
  m.querySelector('#f-run').onclick = async () => {
    if (flacCheck.running) return;
    if (!flacDir) { m.querySelector('#f-report').textContent = 'choose a folder first'; return; }
    flacCheck.verify = m.querySelector('#f-verify').checked;
    flacCheck.deep = m.querySelector('#f-deep').checked;
    await runFlacCheck(flacDir, flacCheck.verify, flacCheck.deep);
  };
  m.querySelector('#f-remux').onclick = async () => {
    if (flacRemux.running) return;
    const needing = flacCheck.reports.filter(r => r.needs_remux);
    if (!needing.length) { m.querySelector('#f-report').textContent = 'nothing needs remux'; return; }
    if (!confirm(`Remux ${needing.length} file(s) into native FLAC copies? The originals are left untouched until you review the result.`)) return;
    flacRemux.running = true;
    flacRemux.rows = [];
    try {
      for (let i = 0; i < needing.length; i++) {
        const r = needing[i];
        const row = {
          source: r.path, target: '', name: String(r.path).split(/[\\/]/).slice(-1),
          ok: false, note: '', verified: '', verify_message: '',
          source_size: r.size || 0, target_size: 0, adopted: null, discarded: false,
        };
        flacRemux.rows.push(row);
        renderFlacRemuxView(`Remuxing ${i + 1}/${needing.length}: ${row.name}…`);
        try {
          const plan = await api('remux:plan', r.path, {});
          if (!plan || !plan.ok) { row.note = (plan && plan.reason) || 'plan failed'; continue; }
          row.target = plan.target;
          // remux:run resolves with {ok:false,...} on failure instead of throwing
          const res = await api('remux:run', plan, {}).catch(e => ({ ok: false, message: String((e && e.message) || e) }));
          row.ok = !!(res && res.ok);
          row.note = (res && res.message) || '';
          row.verified = (res && res.verified) || '';
          row.verify_message = (res && res.verify_message) || '';
          row.target_size = (res && res.target_size) || 0;
          if (res && res.source_size) row.source_size = res.source_size;
        } catch (e) {
          row.note = String((e && e.message) || e);
        }
        renderFlacRemuxView();
      }
      const okN = flacRemux.rows.filter(x => x.ok).length;
      status(`FLAC remux: ${okN} of ${flacRemux.rows.length} remuxed to native FLAC copies — review, then replace or discard.`);
    } finally {
      flacRemux.running = false;
      renderFlacRemuxView();
    }
  };
  renderFlacRemuxView();
  renderFlacResults();
  refreshTrainButton();
}

// ---------- detector training ----------
// Like the FLAC check and repair runs, a training run lives here rather
// than in the modal: closing the window keeps the measurement going (the
// status bar and the FLAC window's Train button show the live state), and
// reopening the window repaints the run — progress, tables and the
// learned suggestion — from this state. The user presents labeled folders
// (fakes / genuine / reference MP3s) or corrects guessed rows; the
// backend learns the wall-depth and edge thresholds that separate them.
// The shipped defaults stay the fallback until a profile is applied.
const trainState = {
  running: false, phase: '',   // '' | 'calibrate' | 'guess'
  done: 0, total: 0, note: '',
  dirs: { fakes: null, reals: null, ref: null }, // labeled corpus folders
  judgedDir: null,             // guess & correct folder
  result: null,                // last calibrate:run payload
  judged: null,                // last calibrate:judge payload
  learned: null,               // last calibrate:learn payload
  labels: {},                  // user corrections: rel -> 'fake'|'real'|'skip'
  applied: false,              // the current suggestion was saved
  error: '',
};
let trainModal = null; // live training window element; stale once disconnected

const fmtProfile = (p) => {
  const eff = `wall ${p.effective.wallDb} dB, edge ${(p.effective.edgeLimit / 1000).toFixed(1)} kHz`;
  return p.active
    ? `Active: trained profile (${eff}, trained ${String(p.active.trained_at || '').slice(0, 10)})`
    : `Active: built-in defaults (${eff})`;
};
const fmtWall = (f) => f.wall_db != null ? f.wall_db.toFixed(1) : (f.measurable ? 'none' : '—');
const fmtRolloff = (f) => f.rolloff_hz != null ? (f.rolloff_hz === 0 ? 'none' : `${(f.rolloff_hz / 1000).toFixed(1)}k`) : '—';
const fmtVerdict = (b) => b == null ? '—' : (b ? 'FAKE' : 'pass');

// Measurement reports, rebuilt from the retained payloads so reopening
// the window shows exactly what the run found.
function calibrateReport(res) {
  const s = res.stats;
  const lines = [
    `corpus: ${s.fakes} fake(s), ${s.reals} genuine, ${s.refs} reference MP3(s)` + (res.unmeasurable.length ? `, ${res.unmeasurable.length} not measurable` : ''),
    `shipped defaults: ${s.fakesFired}/${s.fakes} fakes flagged, ${s.realsClean}/${s.reals} genuine clean`,
  ];
  if (res.suggestion && res.feasible) {
    lines.push(`learned: wall ${res.suggestion.wallDb} dB, edge ${(res.suggestion.edgeLimit / 1000).toFixed(1)} kHz — all fakes flagged, all genuine clean`,
      `margins: genuine safety ${s.minRealSlack != null ? s.minRealSlack.toFixed(1) : '∞'} dB, fake confidence ${s.minFakeSlack != null ? s.minFakeSlack.toFixed(1) : '∞'} dB`,
      `leave-one-out: fakes still flagged ${s.looFakes || 'n/a'}, genuine still clean ${s.looRealsClean || 'n/a'}`,
      `reference MP3s flagged (sensitivity): ${s.refsFired}/${s.refs}`);
  } else {
    lines.push(`no thresholds separate this corpus cleanly — ${res.reason || 'calibration not feasible'}`,
      'Add more or better-separated files, or keep the shipped defaults.');
  }
  return lines.join('\n');
}
function learnReport(res) {
  const s = res.stats;
  const lines = [`labels: ${s.fakes} fake, ${s.reals} genuine (${res.corrections} correction(s) vs the guesses)`];
  if (res.suggestion && res.feasible) {
    lines.push(`learned: wall ${res.suggestion.wallDb} dB, edge ${(res.suggestion.edgeLimit / 1000).toFixed(1)} kHz — all labeled fakes flagged, all labeled genuine clean`,
      `margins: genuine safety ${s.minRealSlack != null ? s.minRealSlack.toFixed(1) : '∞'} dB, fake confidence ${s.minFakeSlack != null ? s.minFakeSlack.toFixed(1) : '∞'} dB`,
      `leave-one-out: fakes still flagged ${s.looFakes || 'n/a'}, genuine still clean ${s.looRealsClean || 'n/a'}`);
  } else {
    lines.push(`no thresholds separate these labels — ${res.reason || 'calibration not feasible'}`,
      'Fix mislabeled rows (or mark unsure files "skip") and learn again.');
  }
  return lines.join('\n');
}

// The FLAC window's Train button circles while a measurement runs.
function refreshTrainButton() {
  const b = flacModal && flacModal.querySelector('#f-train');
  if (!b) return;
  b.classList.toggle('train-running', trainState.running);
  b.textContent = trainState.running ? 'Training…' : 'Train detector…';
}
function setTrainProgress(visible) {
  const prog = trainModal && trainModal.querySelector('.f-progress');
  if (!prog) return;
  prog.hidden = !visible;
  if (!visible) return;
  const fill = prog.querySelector('.f-bar > div');
  if (fill) fill.style.width = trainState.total ? `${Math.round(100 * trainState.done / trainState.total)}%` : '0%';
  const txt = prog.querySelector('span');
  if (txt) txt.textContent = trainState.total
    ? `${trainState.done} / ${trainState.total} files${trainState.note ? ` — ${trainState.note}` : ''}`
    : 'collecting…';
}
// Live per-file progress streamed from the backend worker via main.
function onTrainProgress(p) {
  if (!trainState.running || !p) return;
  trainState.done = p.done || 0;
  trainState.total = p.total || 0;
  trainState.note = p.note || '';
  status(`Training detector ${trainState.done}/${trainState.total || '?'}…`);
  if (trainModal && trainModal.isConnected) setTrainProgress(true);
}
if (window.albuman && typeof window.albuman.on === 'function') {
  window.albuman.on('calibrate:progress', (p) => onTrainProgress(p));
}

// Repaint whichever training window is open from the current run state.
function renderTrainState() {
  if (!trainModal || !trainModal.isConnected) return;
  if (trainModal.querySelector('#l-judge')) renderLabelState();
  else renderCalibrateState();
}
function renderCalibrateState() {
  const m = trainModal;
  if (!m || !m.isConnected) return;
  for (const key of ['fakes', 'reals', 'ref']) {
    const el = m.querySelector(`#t-${key}-dir`);
    if (el) el.textContent = trainState.dirs[key] || (key === 'ref' ? '(none)' : '(choose a folder)');
  }
  const running = trainState.running;
  const calibrating = running && trainState.phase === 'calibrate';
  const run = m.querySelector('#t-run');
  if (run) { run.disabled = running; run.textContent = calibrating ? 'Calibrating…' : 'Calibrate'; }
  const apply = m.querySelector('#t-apply');
  if (apply) apply.disabled = running || trainState.applied
    || !(trainState.result && trainState.result.suggestion && trainState.result.feasible);
  const reset = m.querySelector('#t-reset');
  if (reset) reset.disabled = running;
  const guess = m.querySelector('#t-guess');
  if (guess) guess.disabled = running;
  setTrainProgress(calibrating);
  const tbody = m.querySelector('#t-table tbody');
  if (tbody) {
    tbody.innerHTML = '';
    for (const f of ((trainState.result && trainState.result.files) || [])) {
      const tr = document.createElement('tr');
      tr.innerHTML = `<td>${esc(f.cat)}</td><td>${esc(f.rel)}</td><td>${esc(fmtWall(f))}</td><td>${esc(fmtRolloff(f))}</td>` +
        `<td>${esc(fmtVerdict(f.old))}</td><td>${esc(fmtVerdict(f.fresh))}</td>`;
      tbody.appendChild(tr);
    }
  }
  const report = m.querySelector('#t-report');
  if (report) {
    const parts = [];
    if (calibrating) parts.push(`Measuring ${trainState.done}/${trainState.total || '?'} files — the run keeps going if you close this window.`);
    if (trainState.error) parts.push(trainState.error);
    if (trainState.result) parts.push(calibrateReport(trainState.result));
    if (trainState.applied && trainState.result && trainState.result.suggestion) {
      parts.push(`Profile saved — learned thresholds (wall ${trainState.result.suggestion.wallDb} dB, edge ${(trainState.result.suggestion.edgeLimit / 1000).toFixed(1)} kHz) are now active.`);
    }
    report.textContent = parts.length ? parts.join('\n') : 'Choose a fakes folder and a genuine folder, then Calibrate.';
  }
}
async function refreshTrainStatus() {
  if (!trainModal || !trainModal.isConnected) return;
  const el = trainModal.querySelector('#t-status');
  if (!el) return;
  try { el.textContent = fmtProfile(await api('calibrate:profile')); } catch {}
}
async function pickCorpusDir(key) {
  try {
    const p = await api('dialog:openFolder');
    if (!p) return;
    trainState.dirs[key] = p;
  } catch (e) {
    trainState.error = `could not choose folder: ${String((e && e.message) || e)}`;
  }
  renderTrainState();
}
async function runCalibrate() {
  if (trainState.running) return;
  const { fakes, reals, ref } = trainState.dirs;
  if (!fakes || !reals) { trainState.error = 'choose a fakes folder and a genuine folder first'; renderTrainState(); return; }
  Object.assign(trainState, { running: true, phase: 'calibrate', done: 0, total: 0, note: '', result: null, applied: false, error: '' });
  refreshTrainButton();
  renderTrainState();
  status(`Training detector on ${fakes}…`);
  try {
    trainState.result = await api('calibrate:run', { fakes, reals, ref });
    status(`Detector training done — ${trainState.result.feasible ? 'learned thresholds ready to apply' : 'no clean separation found'}`);
  } catch (e) {
    trainState.error = `calibration failed: ${String((e && e.message) || e)}`;
    status(`Detector training failed: ${trainState.error}`);
  }
  trainState.running = false;
  trainState.phase = '';
  refreshTrainButton();
  renderTrainState();
}
async function saveTrainSuggestion(sug) {
  if (!sug) return;
  try {
    await api('calibrate:save', sug);
    trainState.applied = true;
    status('Spectral profile trained and saved.');
  } catch (e) {
    trainState.error = `could not save profile: ${String((e && e.message) || e)}`;
  }
  await refreshTrainStatus();
  renderTrainState();
}
async function resetTrainProfile() {
  if (!confirm('Discard the trained profile and return to the shipped defaults?')) return;
  try {
    await api('calibrate:reset');
    // drafted suggestions measured under the old profile are stale
    Object.assign(trainState, { result: null, learned: null, applied: false, error: '' });
    status('Trained profile discarded — the shipped defaults are active again.');
  } catch (e) {
    trainState.error = `could not reset profile: ${String((e && e.message) || e)}`;
  }
  await refreshTrainStatus();
  renderTrainState();
}
async function openTrainWindow() {
  const m = modal(`<h3>Train Fake Detector</h3>
    <p class="muted">Present your own labeled files. The detector learns the cliff-depth and frequency-edge thresholds that best separate them — nothing changes until you apply the result, and Reset always returns to the shipped defaults. A measurement keeps going if you close this window.</p>
    <div id="t-status" class="muted"></div>
    <div class="row wrap"><span class="muted">Fakes (FLAC/WAV):</span><code id="t-fakes-dir">(choose a folder)</code><button id="t-fakes-choose" class="btn ghost">Choose…</button></div>
    <div class="row wrap"><span class="muted">Genuine (FLAC):</span><code id="t-reals-dir">(choose a folder)</code><button id="t-reals-choose" class="btn ghost">Choose…</button></div>
    <div class="row wrap"><span class="muted">Reference MP3s (optional):</span><code id="t-ref-dir">(none)</code><button id="t-ref-choose" class="btn ghost">Choose…</button></div>
    <div class="row wrap">
      <button id="t-run" class="btn primary">Calibrate</button>
      <button id="t-apply" class="btn primary" disabled>Apply &amp; Save</button>
      <button id="t-reset" class="btn danger-ghost">Reset to defaults</button>
      <button id="t-guess" class="btn ghost">Guess &amp; correct a folder…</button>
      <button id="t-gen" class="btn ghost">Generate material…</button>
      <button id="t-back" class="btn ghost">Back to FLAC check</button>
    </div>
    <div class="f-progress" hidden>
      <div class="f-bar"><div></div></div>
      <span class="muted"></span>
    </div>
    <table id="t-table"><thead><tr><th></th><th>file</th><th>wall dB</th><th>rolloff</th><th>now</th><th>learned</th></tr></thead><tbody></tbody></table>
    <pre class="report" id="t-report"></pre>`);
  trainModal = m;
  m.querySelector('#t-back').onclick = () => { trainModal = null; openFlacWindow(); };
  m.querySelector('#t-guess').onclick = () => { trainModal = null; openLabelWindow(); };
  m.querySelector('#t-gen').onclick = () => { trainModal = null; openTrainGenerate(); };
  m.querySelector('#t-fakes-choose').onclick = () => pickCorpusDir('fakes');
  m.querySelector('#t-reals-choose').onclick = () => pickCorpusDir('reals');
  m.querySelector('#t-ref-choose').onclick = () => pickCorpusDir('ref');
  m.querySelector('#t-run').onclick = runCalibrate;
  m.querySelector('#t-apply').onclick = () => saveTrainSuggestion(trainState.result && trainState.result.suggestion);
  m.querySelector('#t-reset').onclick = resetTrainProfile;
  await refreshTrainStatus();
  renderTrainState();
}

// ---------- guess & correct (labeling) ----------
// Point the detector at an unlabeled folder of known goods (and
// optionally known or artificial bads); it guesses each file with the
// active thresholds, the user corrects the wrong rows, and the labels
// train the thresholds. The guess run, the table and the corrections
// survive closing the window; applying still requires confirmation.
function renderLabelState() {
  const m = trainModal;
  if (!m || !m.isConnected) return;
  const dir = m.querySelector('#l-dir');
  if (dir) dir.textContent = trainState.judgedDir || '(choose a folder)';
  const running = trainState.running;
  const guessing = running && trainState.phase === 'guess';
  const judge = m.querySelector('#l-judge');
  if (judge) { judge.disabled = running; judge.textContent = guessing ? 'Guessing…' : 'Guess'; }
  const learn = m.querySelector('#l-learn');
  if (learn) learn.disabled = running || !(trainState.judged && trainState.judged.files.some(f => f.measurable));
  const apply = m.querySelector('#l-apply');
  if (apply) apply.disabled = running || trainState.applied
    || !(trainState.learned && trainState.learned.suggestion && trainState.learned.feasible);
  setTrainProgress(guessing);
  const tbody = m.querySelector('#l-table tbody');
  if (tbody) {
    tbody.innerHTML = '';
    const learnedByRel = new Map(((trainState.learned && trainState.learned.files) || []).map(f => [f.rel, f]));
    for (const f of ((trainState.judged && trainState.judged.files) || [])) {
      const tr = document.createElement('tr');
      const guess = f.measurable ? (f.guess ? 'FAKE' : 'pass') : '—';
      const sel = f.measurable
        ? `<select data-rel="${esc(f.rel)}"><option value="">(keep guess)</option><option value="fake">FAKE</option><option value="real">genuine</option><option value="skip">skip</option></select>`
        : '—';
      const lr = learnedByRel.get(f.rel);
      tr.innerHTML = `<td>${esc(f.rel)}</td><td>${esc(fmtWall(f))}</td><td>${esc(fmtRolloff(f))}</td><td>${esc(guess)}</td><td>${sel}</td><td>${esc(fmtVerdict(lr && lr.fresh))}</td>`;
      tbody.appendChild(tr);
    }
    for (const sel of tbody.querySelectorAll('select')) {
      if (trainState.labels[sel.dataset.rel]) sel.value = trainState.labels[sel.dataset.rel];
      sel.onchange = () => {
        if (sel.value) trainState.labels[sel.dataset.rel] = sel.value;
        else delete trainState.labels[sel.dataset.rel];
      };
    }
  }
  const report = m.querySelector('#l-report');
  if (report) {
    const parts = [];
    if (guessing) parts.push(`Guessing — ${trainState.done}/${trainState.total || '?'} files measured. The run keeps going if you close this window.`);
    if (trainState.error) parts.push(trainState.error);
    if (trainState.judgedDir && !trainState.judged) parts.push('Folder chosen — pick Guess to judge every file with the active thresholds.');
    if (trainState.judged && !trainState.learned) {
      const n = trainState.judged.files.length;
      const fired = trainState.judged.files.filter(f => f.guess).length;
      parts.push(`guessed ${n} file(s) with the active thresholds (wall ${trainState.judged.active.wallDb} dB, edge ${(trainState.judged.active.edgeLimit / 1000).toFixed(1)} kHz): ${fired} flagged FAKE, ${n - fired} pass.` +
        '\nCorrect any wrong rows via "your label", then Learn from labels. Rows left on "(keep guess)" train as guessed.');
    }
    if (trainState.learned) parts.push(learnReport(trainState.learned));
    if (trainState.applied && trainState.learned && trainState.learned.suggestion) {
      parts.push(`Profile saved — learned thresholds (wall ${trainState.learned.suggestion.wallDb} dB, edge ${(trainState.learned.suggestion.edgeLimit / 1000).toFixed(1)} kHz) are now active.`);
    }
    report.textContent = parts.length ? parts.join('\n') : 'Choose a folder of files you can vouch for, then Guess.';
  }
}
async function pickJudgedDir() {
  try {
    const p = await api('dialog:openFolder');
    if (!p) return;
    Object.assign(trainState, { judgedDir: p, judged: null, learned: null, labels: {}, applied: false, error: '' });
  } catch (e) {
    trainState.error = `could not choose folder: ${String((e && e.message) || e)}`;
  }
  renderTrainState();
}
async function runGuess() {
  if (trainState.running) return;
  if (!trainState.judgedDir) { trainState.error = 'choose a folder first'; renderTrainState(); return; }
  Object.assign(trainState, { running: true, phase: 'guess', done: 0, total: 0, note: '', judged: null, learned: null, labels: {}, applied: false, error: '' });
  refreshTrainButton();
  renderTrainState();
  status(`Guessing ${trainState.judgedDir}…`);
  try {
    trainState.judged = await api('calibrate:judge', trainState.judgedDir);
    status('Guess done — correct any wrong rows, then Learn from labels.');
  } catch (e) {
    trainState.error = `guess failed: ${String((e && e.message) || e)}`;
    status(`Detector guess failed: ${trainState.error}`);
  }
  trainState.running = false;
  trainState.phase = '';
  refreshTrainButton();
  renderTrainState();
}
async function runLearn() {
  if (trainState.running || !trainState.judgedDir) return;
  trainState.error = '';
  renderTrainState();
  try {
    trainState.learned = await api('calibrate:learn', { dir: trainState.judgedDir, labels: trainState.labels });
    trainState.applied = false;
  } catch (e) {
    trainState.error = `learning failed: ${String((e && e.message) || e)}`;
  }
  renderTrainState();
}
// ---------- training-material generator ----------
// The user's known-good FLACs in, a labeled good/fake mix out: a byte
// copy of each source ([good]), an MP3 transcode, and a FLAC re-encode
// of that MP3 ([fake]) — the same recipe as the private corpus. The
// truth lives in training-manifest.json and the file names. Blind-run
// & self-correct judges the folder and learns from the manifest truth;
// the folder then drops into the normal guess & correct window for
// review or manual fixes.
const GEN_BITRATES = [
  ['320k', '320 kbps CBR'],
  ['256k', '256 kbps CBR'],
  ['192k', '192 kbps CBR'],
  ['v0', 'VBR V0 (best VBR)'],
  ['v2', 'VBR V2'],
];
function openTrainGenerate() {
  const flacs = (state.curAlbum && (state.curAlbum.tracks || []).filter(t => t.path.toLowerCase().endsWith('.flac'))) || [];
  const m = modal(`<h3>Generate Training Material</h3>
    <p class="muted">Turns known-good FLACs into a labeled mix: a <code>[good]</code> copy of each file, a lossy MP3 transcode, and a <code>[fake]</code> FLAC re-encode of that MP3 — the detector's blind-run then self-corrects against the recorded truth before learning. Nothing is applied without Apply &amp; Save.</p>
    <div class="row wrap"><span class="muted">Good FLACs:</span><code id="g-src" class="ellipsis">${flacs.length ? `${flacs.length} track(s) from ${esc(state.curAlbum.artist)} — ${esc(state.curAlbum.name)}` : '(select an album, or choose a folder)'}</code>
      <button id="g-folder" class="btn ghost">Choose folder…</button></div>
    <div class="row wrap"><span class="muted">Output folder:</span><code id="g-out">(choose a folder)</code><button id="g-out-choose" class="btn ghost">Choose…</button></div>
    <div class="row wrap">
      <span class="muted">MP3 quality:</span>
      <select id="g-bitrate">${GEN_BITRATES.map(([v, l]) => `<option value="${v}"${v === '320k' ? ' selected' : ''}>${l}</option>`).join('')}</select>
      <label><input type="checkbox" id="g-keepmp3"> Keep the MP3s ([fake src] reference)</label>
    </div>
    <div class="row wrap">
      <button id="g-run" class="btn primary">Generate</button>
      <button id="g-blind" class="btn primary" disabled>Blind-run &amp; self-correct…</button>
      <button id="g-manual" class="btn ghost" disabled>Guess &amp; correct manually…</button>
      <button id="g-cancel" class="btn ghost">Close</button>
    </div>
    <div class="f-progress" hidden><div class="f-bar"><div></div></div><span class="muted"></span></div>
    <pre class="report" id="g-report"></pre>`);
  const report = (t) => { m.querySelector('#g-report').textContent = t; };
  const setProgress = (visible, p) => {
    const prog = m.querySelector('.f-progress');
    prog.hidden = !visible;
    if (visible && p) {
      prog.querySelector('.f-bar > div').style.width = p.total ? `${Math.round(100 * p.done / p.total)}%` : '0%';
      prog.querySelector('span').textContent = `${p.done} / ${p.total}${p.item ? ` — ${p.item}` : ''}`;
    }
  };
  const g = { folder: null, outDir: null };
  m.querySelector('#g-cancel').onclick = closeModal;
  m.querySelector('#g-folder').onclick = async () => {
    const p = await api('dialog:openFolder').catch(() => null);
    if (!p) return;
    g.folder = p;
    m.querySelector('#g-src').textContent = p;
  };
  m.querySelector('#g-out-choose').onclick = async () => {
    const p = await api('dialog:openFolder').catch(() => null);
    if (!p) return;
    g.outDir = p;
    m.querySelector('#g-out').textContent = p;
  };
  m.querySelector('#g-run').onclick = async () => {
    const sources = g.folder ? [g.folder] : (flacs.length ? flacs.map(t => t.path) : null);
    if (!sources) { report('select an album in the library or choose a folder of FLACs first'); return; }
    if (!g.outDir) { report('choose an output folder first'); return; }
    const br = m.querySelector('#g-bitrate').value;
    const opts = { keepMp3: m.querySelector('#g-keepmp3').checked };
    if (br === 'v0') opts.vbr = 0; else if (br === 'v2') opts.vbr = 2; else opts.bitrate = br;
    m.querySelector('#g-run').disabled = true;
    const off = window.albuman.on('job:progress', (p) => { if (p.channel === 'trainmat:generate') setProgress(true, p); });
    try {
      const r = await api('trainmat:generate', sources, g.outDir, opts);
      const okN = (r.results || []).filter(x => x.ok).length;
      const fails = (r.results || []).filter(x => !x.ok).map(x => `${x.source.split('/').pop()}: ${x.reason}`);
      report(`generated ${okN} source(s) → ${Object.keys(r.manifest.files).length} file(s) in ${r.outDir}${fails.length ? `\nfailures: ${fails.join('; ')}` : ''}`);
      status('Training material generated.');
    } catch (e) {
      report(`generation failed: ${String((e && e.message) || e)}`);
    } finally { off(); setProgress(false); m.querySelector('#g-run').disabled = false; m.querySelector('#g-blind').disabled = false; m.querySelector('#g-manual').disabled = false; }
  };
  m.querySelector('#g-blind').onclick = async () => {
    if (!g.outDir) return;
    m.querySelector('#g-blind').disabled = true;
    const off = window.albuman.on('job:progress', (p) => { if (p.channel === 'trainmat:autoLearn') setProgress(true, p); });
    let res;
    try {
      res = await api('trainmat:autoLearn', g.outDir);
    } catch (e) {
      report(`self-correction failed: ${String((e && e.message) || e)}`);
      m.querySelector('#g-blind').disabled = false;
      off(); setProgress(false);
      return;
    } finally { off(); }
    setProgress(false);
    // drop the folder into the existing label window: judged rows visible,
    // labels prefilled with the manifest truth, learned result attached —
    // the user reviews, can correct any row, and applies as usual.
    const truth = await api('trainmat:readManifest', g.outDir).catch(() => null);
    const labels = {};
    if (truth && truth.files) {
      for (const [rel, info] of Object.entries(truth.files)) labels[rel] = info.kind === 'good' ? 'real' : info.kind === 'fake' ? 'fake' : 'skip';
    }
    Object.assign(trainState, {
      judgedDir: res.dir, judged: res.judged, learned: res.learned,
      labels, applied: false, running: false, phase: '', error: '',
    });
    closeModal();
    openLabelWindow();
    status(`Self-correction done — the program fixed ${res.selfCorrected} of its own guesses, ${res.accuracy.correct}/${res.accuracy.total} matched the truth before training.`);
  };
  m.querySelector('#g-manual').onclick = () => {
    if (!g.outDir) return;
    Object.assign(trainState, { judgedDir: g.outDir, judged: null, learned: null, labels: {}, applied: false, error: '' });
    closeModal();
    openLabelWindow();
  };
}
async function openLabelWindow() {
  const m = modal(`<h3>Label &amp; Train</h3>
    <p class="muted">The detector guesses every file in a folder you know the truth about. Correct the rows it got wrong — your labels become the training corpus. Nothing is applied until you confirm, and a guess keeps going if you close this window.</p>
    <div class="row wrap"><span class="muted">Folder:</span><code id="l-dir">(choose a folder)</code><button id="l-choose" class="btn ghost">Choose…</button></div>
    <div class="row wrap">
      <button id="l-judge" class="btn primary">Guess</button>
      <button id="l-learn" class="btn primary" disabled>Learn from labels</button>
      <button id="l-apply" class="btn primary" disabled>Apply &amp; Save</button>
      <button id="l-back" class="btn ghost">Back to training</button>
    </div>
    <div class="f-progress" hidden>
      <div class="f-bar"><div></div></div>
      <span class="muted"></span>
    </div>
    <table id="l-table"><thead><tr><th>file</th><th>wall dB</th><th>rolloff</th><th>guess</th><th>your label</th><th>learned</th></tr></thead><tbody></tbody></table>
    <pre class="report" id="l-report"></pre>`);
  trainModal = m;
  m.querySelector('#l-back').onclick = () => { trainModal = null; openTrainWindow(); };
  m.querySelector('#l-choose').onclick = pickJudgedDir;
  m.querySelector('#l-judge').onclick = runGuess;
  m.querySelector('#l-learn').onclick = runLearn;
  m.querySelector('#l-apply').onclick = () => saveTrainSuggestion(trainState.learned && trainState.learned.suggestion);
  renderTrainState();
}

// ---------- repair ----------
// A run lives here rather than in the modal so it keeps going when the
// window is closed; the toolbar button shows progress and the verdict,
// exactly like the FLAC check. Flow: scan drafts the fixes, the user
// confirms, then apply writes them (backed up first unless turned off).
const repairState = {
  running: false, phase: '',   // '' | 'scan' | 'repair'
  done: 0, total: 0,
  files: [],                   // MP3s collected for the current run
  draft: null,                 // { summary, records } from repair:scanPaths
  summary: null, error: '',
};
let repairModal = null; // live repair window element; stale once disconnected

function repairHasIssues(s) {
  return !!s && ((s.failures || []).length > 0 || s.files_with_issues > s.files_repaired);
}
function refreshRepairButton() {
  const b = $('btn-repair');
  b.classList.remove('rep-running', 'rep-ok', 'rep-bad');
  if (repairState.running) b.classList.add('rep-running');
  else if (repairState.error) b.classList.add('rep-bad');
  else if (repairState.summary) b.classList.add(repairHasIssues(repairState.summary) ? 'rep-bad' : 'rep-ok');
  else if (repairState.draft) b.classList.add(repairState.draft.summary.files_with_issues ? 'rep-bad' : 'rep-ok');
}
// Human-readable repair summary — same language as the backend's
// formatSummary, plus the per-file detail the JSON dump used to carry.
function repairReport(s) {
  if (!s.files_with_issues && !(s.failures || []).length) return `Checked ${s.scanned} file(s); no problems found.`;
  const bits = [`Checked ${s.scanned} file(s)`, `${s.files_with_issues} with issues`];
  if (s.files_repaired) bits.push(`repaired ${s.files_repaired}`);
  if (s.tag_keys) bits.push(`removed ${s.tag_keys} duplicate tag key(s)`);
  if (s.covers) bits.push(`fixed ${s.covers} cover MIME field(s)`);
  const lines = [bits.join(' · ') + '.'];
  for (const p of (s.fixed_paths || [])) lines.push(`repaired  ${p}`);
  for (const f of (s.failures || [])) lines.push(`failed    ${f}`);
  return lines.join('\n');
}
// Draft view: what a repair *would* change, before anything is written.
function repairDraftText(d) {
  const s = d.summary;
  if (!s.files_with_issues && !(s.failures || []).length) return `Checked ${s.scanned} file(s); no problems found.`;
  const bits = [`Checked ${s.scanned} file(s)`, `${s.files_with_issues} with issues`];
  if (s.tag_keys) bits.push(`${s.tag_keys} duplicate tag key(s)`);
  if (s.covers) bits.push(`${s.covers} cover MIME field(s)`);
  const lines = [bits.join(' · ') + '.', 'Draft — nothing written yet:'];
  for (const r of (d.records || [])) {
    if (r.error) { lines.push(`unreadable  ${r.path} — ${r.error}`); continue; }
    if (!r.tag_keys.length && !r.covers.length) continue;
    const what = [];
    if (r.tag_keys.length) what.push(`remove TXXX:${r.tag_keys.join(', ')}`);
    if (r.covers.length) what.push(`set ${r.covers.length} cover MIME(s)`);
    lines.push(`fix  ${r.path} — ${what.join('; ')}`);
  }
  return lines.join('\n');
}
function setRepairProgress(visible) {
  const prog = repairModal && repairModal.querySelector('#r-progress');
  if (!prog) return;
  prog.hidden = !visible;
  if (!visible) return;
  const fill = prog.querySelector('#r-bar-fill');
  if (fill) fill.style.width = repairState.total ? `${Math.round(100 * repairState.done / repairState.total)}%` : '0%';
  const txt = prog.querySelector('#r-progress-text');
  if (txt) txt.textContent = repairState.total ? `${repairState.done} / ${repairState.total} files` : 'collecting…';
}
// Repaint the open repair window (if any) from the current run state.
function renderRepairState() {
  if (!repairModal || !repairModal.isConnected) return;
  const out = repairModal.querySelector('#r-out');
  const scan = repairModal.querySelector('#r-scan');
  const fix = repairModal.querySelector('#r-repair');
  scan.disabled = repairState.running;
  scan.textContent = repairState.running && repairState.phase === 'scan' ? 'Scanning…' : 'Scan';
  fix.disabled = repairState.running || !repairState.draft || !repairState.draft.summary.files_with_issues;
  if (repairState.running) {
    const counts = repairState.total ? ` — ${repairState.done}/${repairState.total} files` : '';
    out.textContent = `${repairState.phase === 'scan' ? 'Scanning' : 'Repairing'} ${repairState.files.length} MP3(s)${counts} — the run keeps going if you close this window.`;
    setRepairProgress(true);
    return;
  }
  setRepairProgress(false);
  if (repairState.error) { out.textContent = `repair failed: ${repairState.error}`; return; }
  if (repairState.summary) { out.textContent = repairReport(repairState.summary); return; }
  if (repairState.draft) { out.textContent = repairDraftText(repairState.draft); return; }
  out.textContent = 'Pick Scan to draft the repairs.';
}
// Live per-file progress streamed from the backend worker via main.
function onRepairProgress(p) {
  if (!repairState.running || !p) return;
  repairState.done = p.done || 0;
  repairState.total = p.total || 0;
  status(`Repair ${repairState.phase} ${repairState.done}/${repairState.total || '?'}…`);
  if (!repairModal || !repairModal.isConnected) return;
  setRepairProgress(true);
  const out = repairModal.querySelector('#r-out');
  if (out) out.textContent = `${repairState.phase === 'scan' ? 'Scanning' : 'Repairing'} — ${repairState.done}/${repairState.total} files…`;
}
if (window.albuman && typeof window.albuman.on === 'function') {
  window.albuman.on('repair:progress', (p) => onRepairProgress(p));
}
async function runRepairScan(files) {
  if (repairState.running) return;
  Object.assign(repairState, { running: true, phase: 'scan', files, done: 0, total: files.length, draft: null, summary: null, error: '' });
  refreshRepairButton();
  renderRepairState();
  status(`Repair scan running on ${files.length} MP3(s)…`);
  try {
    repairState.draft = await api('repair:scanPaths', files);
    status(`Repair scan done — ${repairState.draft.summary.files_with_issues} file(s) with issues`);
  } catch (e) {
    repairState.error = String((e && e.message) || e);
    status(`Repair scan failed: ${repairState.error}`);
  }
  repairState.running = false;
  repairState.phase = '';
  refreshRepairButton();
  renderRepairState();
}
async function runRepairApply(backup) {
  if (repairState.running || !repairState.draft) return;
  const files = repairState.files;
  Object.assign(repairState, { running: true, phase: 'repair', done: 0, total: files.length, summary: null, error: '' });
  refreshRepairButton();
  renderRepairState();
  status(`Repairing ${files.length} file(s)…`);
  try {
    if (backup) await api('tags:backup', files, state.root);
    repairState.summary = await api('repair:repairPaths', files);
    repairState.draft = null; // consumed — Scan again to draft a new one
    status(`Repair done — ${repairReport(repairState.summary).split('\n')[0]}`);
    if (state.root) loadRoot(state.root, false);
  } catch (e) {
    repairState.error = String((e && e.message) || e);
    status(`Repair failed: ${repairState.error}`);
  }
  repairState.running = false;
  repairState.phase = '';
  refreshRepairButton();
  renderRepairState();
}
async function openRepair() {
  let saved = {};
  try { saved = await api('settings:get'); } catch {}
  const m = modal(`<h3>Repair Tags &amp; Covers</h3>
    <p class="muted">Scans MP3s for duplicate TXXX frames and empty APIC MIME, drafts the fixes, and applies them only after you confirm.</p>
    <div class="row wrap f-opts">
      <label><input type="checkbox" id="r-backup"${saved.repair_backup === false ? '' : ' checked'}> Back up before repairing</label>
    </div>
    <div class="row wrap">
      <button id="r-scan" class="btn primary">Scan</button>
      <button id="r-repair" class="btn" disabled>Repair…</button>
      <button id="r-close" class="btn ghost">Close</button>
    </div>
    <div id="r-progress" class="f-progress" hidden>
      <div class="f-bar"><div id="r-bar-fill"></div></div>
      <span id="r-progress-text" class="muted"></span>
    </div>
    <pre class="report" id="r-out"></pre>`);
  repairModal = m;
  m.querySelector('#r-close').onclick = () => { repairModal = null; closeModal(); };
  m.querySelector('#r-backup').onchange = async (e) => {
    try {
      const merged = await api('settings:merge', { repair_backup: e.target.checked });
      if (merged) state.settings = merged;
    } catch {}
  };
  m.querySelector('#r-scan').onclick = async () => {
    if (repairState.running) return;
    const files = [];
    for (const { album } of allAlbums()) for (const t of (album.tracks || [])) if (t.path.toLowerCase().endsWith('.mp3')) files.push(t.path);
    if (!files.length) { m.querySelector('#r-out').textContent = 'no MP3 files in the library'; return; }
    await runRepairScan(files);
  };
  m.querySelector('#r-repair').onclick = async () => {
    if (repairState.running || !repairState.draft) return;
    const n = repairState.draft.summary.files_with_issues;
    if (!n) return;
    const backup = m.querySelector('#r-backup').checked;
    const how = backup
      ? 'A backup session is made first.'
      : 'Backups are turned off — changes are applied in place.';
    if (!confirm(`Apply the drafted repairs to ${n} file(s)?\n${how}`)) return;
    await runRepairApply(backup);
  };
  renderRepairState();
}

// ---------- bulk ----------
// Bulk queue (C14): the Python original's selection-aware Bulk Actions.
// The queue is built from the current selection (selected album → that
// album; selected artist → their albums; nothing selected → whole
// library). Each row shows the chosen action and art source, its live
// result, and can be skipped or retried individually. Bulk lyric
// auto-save stays LRCLib-only.
function bulkScopeAlbums() {
  if (state.curAlbum) return [state.curAlbum];
  if (state.curArtist) return [...(state.curArtist.albums || [])];
  return allAlbums().map(({ album }) => album);
}
function openBulk() {
  const scope = bulkScopeAlbums();
  const whole = !state.curAlbum && !state.curArtist;
  const m = modal(`<h3>Bulk Actions</h3>
    <p class="muted">${whole ? 'Nothing selected — the queue below covers the whole library.' : 'Queue built from the current selection.'} Bulk lyric fetch auto-saves LRCLib results only.</p>
    <div class="row wrap">
      <button id="m-lyr" class="btn">Queue: fetch lyrics</button>
      <button id="m-art" class="btn">Queue: download album art</button>
      <button id="m-emb" class="btn">Queue: embed folder art</button>
      <button id="m-cancel" class="btn ghost">Close</button>
    </div>
    <div id="m-rows" class="modal-scroll"></div>
    <div id="m-out" class="status"></div>`);
  m.querySelector('#m-cancel').onclick = closeModal;
  const rowsBox = m.querySelector('#m-rows');
  const out = (t) => { m.querySelector('#m-out').textContent = t; };
  const statusCell = (r) => {
    if (r.skipped) return '<span class="muted">skipped</span>';
    if (r.running) return '<span class="muted">running…</span>';
    if (r.result == null) return '<span class="muted">queued</span>';
    if (r.ok) return `<span>${esc(r.result)}</span>`;
    return `<span class="chip badge">${esc(r.result)}</span>`;
  };
  const renderRows = () => {
    rowsBox.innerHTML = m.rows.map((r, i) =>
      `<div class="row tight">
        <code class="ellipsis fill">${esc(r.label)}</code>
        <span class="muted">${esc(r.action)}</span>
        ${r.action === 'download art' ? `<select data-src="${i}" ${r.running ? 'disabled' : ''}>${r.sourceOptions}</select>` : ''}
        ${statusCell(r)}
        <button class="btn mini" data-retry="${i}" ${r.running || r.result == null ? 'disabled' : ''}>${r.result && !r.ok ? 'Retry' : 'Run'}</button>
        <button class="btn mini" data-skip="${i}" ${r.skipped ? 'disabled' : ''}>${r.skipped ? 'Include' : 'Skip'}</button>
      </div>`).join('');
    for (const sel of [...rowsBox.querySelectorAll('select[data-src]')]) {
      sel.onchange = () => { m.rows[Number(sel.dataset.src)].source = sel.value; };
    }
    for (const btn of [...rowsBox.querySelectorAll('button[data-retry]')]) {
      btn.onclick = () => runQueue([m.rows[Number(btn.dataset.retry)]]);
    }
    for (const btn of [...rowsBox.querySelectorAll('button[data-skip]')]) {
      btn.onclick = () => {
        const r = m.rows[Number(btn.dataset.skip)];
        r.skipped = !r.skipped;
        if (r.skipped) { r.running = false; r.result = null; }
        renderRows();
      };
    }
  };
  const runQueue = async (rows) => {
    const active = rows.filter(r => !r.skipped && !r.running);
    if (!active.length) return;
    for (const r of active) r.running = true;
    renderRows();
    await poolEach(active, threadLimit(), async (r) => {
      try {
        if (r.action === 'fetch lyrics') {
          let n = 0;
          for (const t of (r.album.tracks || [])) {
            if (t.lrc_path || t.instrumental) continue;
            const res = await api('lyrics:fetch', { title: t.title, artist: t.artist, album: t.album, duration: t.duration }, false);
            if (res.status === 'ok' && res.source === 'lrclib' && res.text) {
              const dest = await api('lyrics:lrcPath', t.path);
              await api('lyrics:writeLrc', dest, res.text);
              t.lrc_path = dest; n++;
            }
          }
          r.ok = true; r.result = `fetched ${n}`;
        } else if (r.action === 'download art') {
          const res = await api('art:fetchAlbum', r.album.folder, r.album.artist, r.album.name, false, r.source === 'auto' ? null : r.source).catch(() => null);
          if (res && res.saved) { r.album.art_file = res.dest; r.ok = true; r.result = `from ${res.source}`; }
          else { r.ok = false; r.result = (res && res.reason) || 'failed'; }
        } else if (r.action === 'embed art') {
          if (!r.album.art_file) { r.ok = false; r.result = 'no folder art'; }
          else {
            const img = await api('fs:readImageB64', r.album.art_file).catch(() => null);
            const b64 = imgB64(img);
            if (!b64) { r.ok = false; r.result = 'could not read folder art'; }
            else {
              let n = 0;
              for (const t of (r.album.tracks || [])) if (await api('art:embed', t.path, b64).catch(() => false)) n++;
              r.ok = true; r.result = `embedded ${n}`;
            }
          }
        }
      } catch (e) {
        r.ok = false; r.result = String((e && e.message) || e);
      }
      r.running = false;
      renderRows();
    });
    renderTree(); refreshAllTabs();
    const done = m.rows.filter(r => r.result != null);
    out(`${done.filter(r => r.ok).length}/${done.length} succeeded${m.rows.some(r => !r.skipped && r.result == null) ? ' — more rows can still be run' : ''}`);
  };
  const addRows = (action, filter) => {
    let opts = null;
    const makeRows = async () => {
      if (action === 'download art' && !opts) {
        const cat = await api('sources:catalog').catch(() => null);
        const list = ((cat && cat.builtin && cat.builtin.album_art_sources) || []).map(x => [x.id, x.label]);
        for (const c of ((cat && cat.custom) || [])) list.push([`custom:${c.id}`, c.name]);
        opts = `<option value="auto">auto (source order)</option>`
          + list.map(([id, label]) => `<option value="${esc(id)}">${esc(label)}</option>`).join('');
      }
      for (const album of scope) {
        if (filter && !filter(album)) continue;
        const label = `${album.artist} — ${album.name}`;
        if (m.rows.some(r => r.label === label && r.action === action)) continue;
        m.rows.push({ label, action, album, source: 'auto', sourceOptions: opts || '', skipped: false, running: false, result: null, ok: false });
      }
      renderRows();
    };
    makeRows();
  };
  m.rows = [];
  m.querySelector('#m-lyr').onclick = () => addRows('fetch lyrics', (a) => (a.tracks || []).some(t => !t.lrc_path && !t.instrumental));
  m.querySelector('#m-art').onclick = () => addRows('download art', (a) => !a.art_file);
  m.querySelector('#m-emb').onclick = () => addRows('embed art', (a) => !!a.art_file);
}

// ---------- changes ----------
async function openChanges() {
  const m = modal(`<h3>Change Log</h3>
    <p class="muted">Compares the library against the last recorded snapshot and drafts the differences for <code>changes.txt</code>.</p>
    <div class="row wrap">
      <button id="m-draft" class="btn primary">Draft changes</button>
      <button id="m-append" class="btn" disabled>Append to log</button>
      <button id="m-cancel" class="btn ghost">Close</button>
    </div>
    <pre class="report" id="m-out"></pre>`);
  let draft = null;
  const appendBtn = m.querySelector('#m-append');
  m.querySelector('#m-cancel').onclick = closeModal;
  m.querySelector('#m-draft').onclick = async () => {
    const home = state.root || '.';
    draft = await api('changes:draft', `${home}/changes.txt`, home);
    m.querySelector('#m-out').textContent = draft.text;
    appendBtn.disabled = false;
  };
  appendBtn.onclick = async () => {
    if (!draft) return;
    await api('changes:append', `${state.root}/changes.txt`, draft);
    m.querySelector('#m-out').textContent += '\n(appended)';
    appendBtn.disabled = true;
  };
}
