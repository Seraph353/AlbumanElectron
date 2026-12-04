'use strict';
/* Player shell UI (mode: player). The single surface for playback
   control (owner's separation rule): browse the library, queue albums /
   tracks, steer playback. No tag/art/lyrics editing exists here — that
   lives in the manager shell only. Shares renderer.js's globals (state,
   api, esc, loadRoot, …); loaded after renderer.js, wired from init().
   The queue drawer renders via AlbumanQueueView (queue-view.js): click a
   row to jump, ✕ to remove, drag to reorder, thumbnails from album art.
   The drawer can also detach into a popout window (popout:*) that keeps
   working after switching to the manager mode. */

let pView = 'home';
let pCurArtist = null;   // artist model object
let pCurAlbum = null;    // { artist, album } entry from allAlbums()
let pCurPlaylist = null; // selected playlist (read-only in player mode)
let pQueueOpen = false;
let pQueueStamp = '';
let pPoppedOut = false; // the queue drawer is detached into the popout window
// drill-in history for the back button / Backspace-Escape / Alt-arrows /
// mouse thumb buttons (browser-style backward+forward)
let pNavStack = [];      // back history: [{ view, artist, album, playlist }]
let pFwdStack = [];      // forward history (filled by going back)

const $p = (id) => document.getElementById(id);

// Art caches shared by the player surfaces: card art (art_file → data
// URL) and track → album art_file mapping. Both cleared on every library
// reload so manager-side art edits are picked up.
const artCache = new Map();
const artFileCache = new Map();
function clearUiArtCaches() { artCache.clear(); artFileCache.clear(); }

// Mode switching (owner's separation rule). The setting `primary_mode`
// decides which shell loads at startup; the toggle buttons switch without
// a restart. Manager mode hides this shell; player mode hides the
// manager's — the two surfaces never mix.
function setMode(mode, persist = true) {
  document.body.dataset.mode = mode;
  $p('player-shell').hidden = mode !== 'player';
  if (mode !== 'player' && pFullOpen) closeFull(); // never fullscreen in the manager
  if (mode === 'player') pRefresh();
  if (persist) api('settings:merge', { primary_mode: mode }).catch(() => {});
}

function trackRef(t, artistName, albumName) {
  return {
    path: t.path, title: t.title,
    artist: t.artist || artistName, album: t.album || albumName,
    duration: t.duration || 0,
  };
}
const albumTracks = (entry) => (entry.album.tracks || []).map(t => trackRef(t, entry.artist.name, entry.album.name));

// ---- cards ----
async function cardArt(imgEl, artFile) {
  if (!artFile) return;
  let url = artCache.get(artFile);
  if (!url) {
    try {
      const data = await api('fs:readImageB64', artFile);
      url = imgUrl(data);
      if (url) artCache.set(artFile, url);
      else return;
    } catch { return; }
  }
  imgEl.src = url;
  imgEl.hidden = false;
}

function tileArt(entry, kind) {
  const el = document.createElement('div');
  el.className = 'p-tile';
  const letter = (kind === 'artist' ? entry.name : entry.album.name || '?').trim()[0] || '?';
  el.innerHTML = `<div class="p-tile-art">${esc(letter)}<img class="p-tile-img" alt="" hidden></div><div class="p-tile-meta"><div class="p-tile-title">${esc(kind === 'artist' ? entry.name : entry.album.name)}</div><div class="muted">${esc(kind === 'artist' ? `${(entry.albums || []).length} album(s)` : entry.name)}</div></div>`;
  const img = el.querySelector('.p-tile-img');
  cardArt(img, kind === 'artist' ? entry.art_file : entry.album.art_file);
  return el;
}

function pCard(entry, kind) {
  const card = tileArt(entry, kind);
  card.classList.add('p-card');
  const play = document.createElement('button');
  play.className = 'p-card-play';
  play.innerHTML = AlbumanIcons.svg('play');
  play.title = kind === 'artist'
    ? 'Shuffle-play this artist'
    : 'Play album';
  play.onclick = (e) => {
    e.stopPropagation();
    if (kind === 'artist') pPlayArtist(entry);
    else pPlayAlbum(entry, 0);
  };
  card.appendChild(play);
  card.onclick = () => {
    if (kind === 'artist') pOpenArtist(entry);
    else pOpenAlbum(entry);
  };
  // right-click: play / shuffle / add the whole item to the queue or a
  // playlist (the owner-requested playlist add runs the same commit path
  // as the manager's Tags-tab flow)
  card.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const tracks = kind === 'artist'
      ? allAlbums().filter(x => x.artist === entry).flatMap(albumTracks)
      : albumTracks(entry);
    if (!tracks.length) return;
    const items = [
      {
        label: kind === 'artist' ? 'Play catalogue' : 'Play',
        fn: () => (kind === 'artist' ? pPlayArtistNatural(entry) : pPlayAlbum(entry, 0)),
      },
      {
        label: 'Shuffle',
        fn: () => {
          playerEngine.play(tracks, 0);
          playerEngine.setShuffle(true);
          status(`Shuffling ${kind === 'artist' ? entry.name : entry.album.name}.`);
        },
      },
      {
        label: 'Add to queue',
        fn: () => {
          const n = playerEngine.addToQueue(tracks);
          status(`Queued ${n} track(s).`);
        },
      },
      {
        label: 'Add to playlist…',
        fn: () => openPlayerPlaylistModal(tracks),
      },
    ];
    if (kind === 'album') {
      items.push({ label: 'Open artist', fn: () => pOpenArtist(entry.artist) });
    }
    AlbumanQueueView.showQueueMenu(e.clientX, e.clientY, items);
  });
  return card;
}
// Play an artist's catalogue in natural (unshuffled) order — the hover
// button shuffles, the menu offers both.
function pPlayArtistNatural(a) {
  const tracks = allAlbums().filter(x => x.artist === a).flatMap(albumTracks);
  if (!tracks.length) return;
  playerEngine.play(tracks, 0);
  status(`Playing ${a.name} — ${tracks.length} track(s).`);
}
// Player-mode "add to playlist" picker (same commit path as the manager).
function openPlayerPlaylistModal(tracks) {
  if (!state.root || !tracks.length) return;
  api('playlists:list', state.root).then(list => {
    state.playlists = list;
    playlistPickerModal(tracks.length, () => tracks);
  }).catch(() => {});
}

// ---- views ----
function pEmptyHint(box, msg) {
  box.innerHTML = `<div class="muted">${esc(msg)}</div>`;
}

function pRefreshView(view) {
  if (view === 'home') {
    const box = $p('p-home-artists');
    box.innerHTML = '';
    if (!state.artists.length) { pEmptyHint(box, 'Open a library to browse it here.'); return; }
    $p('p-home-sub').textContent = `${state.artists.length} artist(s) · ${allAlbums().length} album(s) — ${state.root}`;
    for (const a of state.artists) box.appendChild(pCard(a, 'artist'));
  } else if (view === 'artists') {
    const box = $p('p-artists');
    box.innerHTML = '';
    if (!state.artists.length) { pEmptyHint(box, 'No library loaded.'); return; }
    for (const a of state.artists) box.appendChild(pCard(a, 'artist'));
  } else if (view === 'albums') {
    const box = $p('p-albums');
    box.innerHTML = '';
    const albums = allAlbums();
    if (!albums.length) { pEmptyHint(box, 'No library loaded.'); return; }
    for (const entry of albums) box.appendChild(pCard(entry, 'album'));
  } else if (view === 'artist') {
    if (!pCurArtist) return;
    $p('p-artist-name').textContent = pCurArtist.name;
    const nAlb = (pCurArtist.albums || []).length;
    $p('p-artist-sub').textContent = `${nAlb} album(s)`;
    loadHeroArt($p('p-artist-art'), pCurArtist.art_file);
    const box = $p('p-artist-albums');
    box.innerHTML = '';
    for (const entry of (allAlbums().filter(x => x.artist === pCurArtist))) {
      box.appendChild(pCard(entry, 'album'));
    }
  } else if (view === 'album') {
    if (!pCurAlbum) return;
    const { artist, album } = pCurAlbum;
    $p('p-album-artist').textContent = artist.name;
    $p('p-album-name').textContent = album.name;
    $p('p-album-sub').textContent = `${(album.tracks || []).length} track(s)`;
    loadHeroArt($p('p-album-art'), album.art_file);
    const ol = $p('p-album-tracks');
    ol.innerHTML = '';
    (album.tracks || []).forEach((t, i) => {
      const li = document.createElement('li');
      li.className = 'p-track';
      li.innerHTML = `<span class="p-tracknum muted">${esc(t.index_num != null ? t.index_num : i + 1)}</span><span class="p-tracktitle">${esc(t.title)}</span><span class="muted p-trackdur">${pbFmt(t.duration)}</span>`;
      const acts = document.createElement('span');
      acts.className = 'p-trackacts';
      const bNext = document.createElement('button');
      bNext.className = 'p-mini'; bNext.title = 'Play next'; bNext.textContent = '⇥';
      bNext.onclick = (e) => { e.stopPropagation(); playerEngine.playNext([trackRef(t, artist.name, album.name)]); status(`Playing next: ${t.title}`); };
      const bQueue = document.createElement('button');
      bQueue.className = 'p-mini'; bQueue.title = 'Add to queue'; bQueue.textContent = '＋';
      bQueue.onclick = (e) => { e.stopPropagation(); playerEngine.addToQueue([trackRef(t, artist.name, album.name)]); status(`Queued: ${t.title}`); };
      acts.append(bNext, bQueue);
      li.appendChild(acts);
      li.onclick = () => pPlayAlbum(pCurAlbum, i);
      ol.appendChild(li);
    });
  } else if (view === 'search') {
    pRunSearch();
  } else if (view === 'playlists') {
    pRenderPlaylists();
  }
}

// ---- playlists view (player mode is read-only: play and queue only) ----
async function pRenderPlaylists() {
  if (!state.root) {
    $p('p-pl-browser').hidden = false;
    $p('p-pl-detail').hidden = true;
    pEmptyHint($p('p-playlists'), 'Open a library to see its playlists.');
    return;
  }
  // playlists are per-root; fetch fresh on every entry (cheap, cached file)
  const list = await api('playlists:list', state.root).catch(() => []);
  if (pCurPlaylist) {
    // detail view
    const pl = list.find(p => p.id === pCurPlaylist.id);
    if (!pl) { pCurPlaylist = null; pRenderPlaylists(); return; }
    $p('p-pl-browser').hidden = true;
    $p('p-pl-detail').hidden = false;
    $p('p-pl-name').textContent = pl.name;
    $p('p-pl-sub').textContent = `${pl.tracks.length} track(s)`;
    $p('p-pl-art').hidden = true;
    $p('p-pl-art').removeAttribute('src');
    const arts = [...new Set(pl.tracks.map(t => t.path).map(p => {
      const hit = findTrackByPath(p);
      return hit ? hit.album.art_file : null;
    }).filter(Boolean))];
    if (arts.length) cardArt($p('p-pl-art'), arts[0]);
    const ol = $p('p-pl-tracks');
    ol.innerHTML = '';
    pl.tracks.forEach((t, i) => {
      const li = document.createElement('li');
      li.className = 'p-track';
      li.innerHTML = `<span class="p-tracknum muted">${i + 1}</span><span class="p-tracktitle">${esc(t.title || t.path.split('/').pop())}</span><span class="muted">${esc(t.artist || '')}</span><span class="muted p-trackdur">${pbFmt(t.duration)}</span>`;
      const acts = document.createElement('span');
      acts.className = 'p-trackacts';
      const bNext = document.createElement('button');
      bNext.className = 'p-mini'; bNext.title = 'Play next'; bNext.textContent = '⇥';
      bNext.onclick = (e) => { e.stopPropagation(); playerEngine.playNext([t]); };
      const bQueue = document.createElement('button');
      bQueue.className = 'p-mini'; bQueue.title = 'Add to queue'; bQueue.textContent = '＋';
      bQueue.onclick = (e) => { e.stopPropagation(); playerEngine.addToQueue([t]); };
      acts.append(bNext, bQueue);
      li.appendChild(acts);
      li.onclick = () => { playerEngine.play(pl.tracks, i); status(`Playing playlist "${pl.name}" from ${t.title}.`); };
      ol.appendChild(li);
    });
  } else {
    // list view
    $p('p-pl-browser').hidden = false;
    $p('p-pl-detail').hidden = true;
    const box = $p('p-playlists');
    box.innerHTML = '';
    if (!list.length) { pEmptyHint(box, 'No playlists yet — create one in the manager mode (Playlists tab).'); return; }
    for (const pl of list) {
      const card = document.createElement('div');
      card.className = 'p-card';
      card.innerHTML = `<div class="p-tile-art">${AlbumanIcons.svg('note')}</div><div class="p-tile-meta"><div class="p-tile-title">${esc(pl.name)}</div><div class="muted">${pl.tracks.length} track(s)</div></div>`;
      const play = document.createElement('button');
      play.className = 'p-card-play';
      play.innerHTML = AlbumanIcons.svg('play');
      play.title = 'Play playlist';
      play.onclick = (e) => { e.stopPropagation(); if (pl.tracks.length) { playerEngine.play(pl.tracks, 0); status(`Playing playlist "${pl.name}".`); } };
      card.appendChild(play);
      card.onclick = () => { pPushState(); pCurPlaylist = { id: pl.id }; pRenderPlaylists(); };
      box.appendChild(card);
    }
  }
}
function pRefresh() { pRefreshView(pView); updatePBarStatic(); }

// View switch: the nav buttons and the browse cards all funnel here.
// Drill-in views (artist/album) have no nav button — no .pnav stays
// highlighted while one of them is open.
function pshow(view) {
  pView = view;
  document.querySelectorAll('.pview').forEach(s => s.classList.remove('active'));
  const pane = $p('pview-' + view);
  if (pane) pane.classList.add('active');
  document.querySelectorAll('.pnav').forEach(b => b.classList.toggle('active', b.dataset.pview === view));
  pRefreshView(view);
}

async function loadHeroArt(img, artFile) {
  img.removeAttribute('src');
  if (!artFile) return;
  try {
    const data = await api('fs:readImageB64', artFile);
    const url = imgUrl(data);
    if (url) img.src = url;
  } catch {}
}

// ---- navigation history (back/forward) ----
const pStateSnap = () => ({ view: pView, artist: pCurArtist, album: pCurAlbum, playlist: pCurPlaylist });
function pRestoreState(s) {
  pCurArtist = s.artist;
  pCurAlbum = s.album;
  pCurPlaylist = s.playlist;
  pshow(s.view);
}
function pPushState() {
  pNavStack.push(pStateSnap());
  if (pNavStack.length > 50) pNavStack.shift();
  pFwdStack = []; // a new branch invalidates forward history
}
function pGoBack() {
  const prev = pNavStack.pop();
  if (!prev) {
    // nothing deeper behind — fall back to the home view (forward can
    // still return to where you were)
    pFwdStack.push(pStateSnap());
    pCurArtist = null; pCurAlbum = null; pCurPlaylist = null;
    pshow('home');
    return;
  }
  pFwdStack.push(pStateSnap());
  if (pFwdStack.length > 50) pFwdStack.shift();
  pRestoreState(prev);
}
function pGoForward() {
  const next = pFwdStack.pop();
  if (!next) return;
  pNavStack.push(pStateSnap());
  if (pNavStack.length > 50) pNavStack.shift();
  pRestoreState(next);
}
// keyboard + mouse-style back/forward: Escape/Backspace walk back,
// Alt+←/Alt+→ (and the mouse thumb buttons relayed from main as
// browser-backward/browser-forward app commands) walk back/forward.
// Player mode only, never while typing or with a modal open; Escape
// closes the expanded view / queue drawer first.
function wirePlayerKeys() {
  document.addEventListener('keydown', (e) => {
    if (document.body.dataset.mode !== 'player') return;
    if (e.key !== 'Escape' && e.key !== 'Backspace' &&
        !(e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight'))) return;
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    if (document.getElementById('modal-root').innerHTML !== '') return;
    if (pFullOpen) {
      closeFull();
      e.preventDefault();
      return;
    }
    if (pQueueOpen && e.key !== 'ArrowRight' && !e.altKey) {
      pQueueOpen = false;
      $p('p-queue').hidden = true;
      e.preventDefault();
      return;
    }
    if (e.altKey && e.key === 'ArrowLeft') { pGoBack(); e.preventDefault(); return; }
    if (e.altKey && e.key === 'ArrowRight') { pGoForward(); e.preventDefault(); return; }
    pGoBack();
    e.preventDefault();
  });
  // mouse thumb buttons: main relays the window's app-command events
  window.albuman.on('ui:command', (c) => {
    if (document.body.dataset.mode !== 'player') return;
    if (c && c.cmd === 'browser-backward') pGoBack();
    else if (c && c.cmd === 'browser-forward') pGoForward();
  });
}

function pOpenArtist(a) {
  pPushState();
  pCurArtist = a;
  pCurAlbum = null;
  pCurPlaylist = null;
  pshow('artist');
}
function pOpenAlbum(entry) {
  pPushState();
  pCurAlbum = entry;
  pCurPlaylist = null;
  pshow('album');
}

// ---- play actions (the only place playback is enqueued) ----
function pPlayAlbum(entry, index = 0) {
  const tracks = albumTracks(entry);
  if (!tracks.length) return;
  playerEngine.play(tracks, index);
  status(`Playing ${entry.album.name} — ${tracks.length} track(s).`);
}
function pPlayArtist(a) {
  // shuffle the artist's whole catalogue into one session
  const tracks = [];
  for (const entry of (allAlbums().filter(x => x.artist === a))) tracks.push(...albumTracks(entry));
  if (!tracks.length) return;
  playerEngine.play(tracks, 0);
  playerEngine.setShuffle(true);
  status(`Shuffling ${a.name} — ${tracks.length} track(s).`);
}

// ---- search ----
function pRunSearch() {
  const out = $p('p-search-out');
  out.innerHTML = '';
  const q = ($p('p-search').value || '').trim().toLowerCase();
  if (!q) { pEmptyHint(out, 'Type to search the loaded library.'); return; }
  if (!state.artists.length) { pEmptyHint(out, 'No library loaded.'); return; }
  const trackHits = [];
  const albumHits = [];
  const artistHits = state.artists.filter(a => a.name.toLowerCase().includes(q));
  for (const entry of allAlbums()) {
    if (entry.album.name.toLowerCase().includes(q)) albumHits.push(entry);
    for (const t of (entry.album.tracks || [])) {
      if ((t.title || '').toLowerCase().includes(q)) trackHits.push({ entry, t });
    }
  }
  const head = (txt) => { const h = document.createElement('h3'); h.textContent = txt; out.appendChild(h); };
  if (artistHits.length) {
    head('Artists');
    const grid = document.createElement('div'); grid.className = 'p-grid';
    artistHits.forEach(a => grid.appendChild(pCard(a, 'artist')));
    out.appendChild(grid);
  }
  if (albumHits.length) {
    head('Albums');
    const grid = document.createElement('div'); grid.className = 'p-grid';
    albumHits.forEach(en => grid.appendChild(pCard(en, 'album')));
    out.appendChild(grid);
  }
  if (trackHits.length) {
    head('Tracks');
    const ol = document.createElement('ol'); ol.className = 'p-tracks';
    for (const { entry, t } of trackHits.slice(0, 50)) {
      const li = document.createElement('li');
      li.className = 'p-track';
      li.innerHTML = `<span class="p-tracktitle">${esc(t.title)}</span><span class="muted">${esc(entry.album.name)} — ${esc(entry.artist.name)}</span><span class="muted p-trackdur">${pbFmt(t.duration)}</span>`;
      const acts = document.createElement('span'); acts.className = 'p-trackacts';
      const bPlay = document.createElement('button');
      bPlay.className = 'p-mini'; bPlay.title = 'Play this album from here'; bPlay.innerHTML = AlbumanIcons.svg('play');
      bPlay.onclick = (e) => {
        e.stopPropagation();
        const idx = (entry.album.tracks || []).indexOf(t);
        pPlayAlbum(entry, idx);
      };
      const bNext = document.createElement('button');
      bNext.className = 'p-mini'; bNext.title = 'Play next'; bNext.textContent = '⇥';
      bNext.onclick = (e) => { e.stopPropagation(); playerEngine.playNext([trackRef(t, entry.artist.name, entry.album.name)]); };
      const bQueue = document.createElement('button');
      bQueue.className = 'p-mini'; bQueue.title = 'Add to queue'; bQueue.textContent = '＋';
      bQueue.onclick = (e) => { e.stopPropagation(); playerEngine.addToQueue([trackRef(t, entry.artist.name, entry.album.name)]); };
      acts.append(bPlay, bNext, bQueue);
      li.appendChild(acts);
      li.onclick = () => pOpenAlbum(entry);
      ol.appendChild(li);
    }
    out.appendChild(ol);
  }
  if (!artistHits.length && !albumHits.length && !trackHits.length) {
    pEmptyHint(out, `No matches for “${q}”.`);
  }
}

// ---- queue drawer (YTM-style: thumbnails, drag to reorder) ----
const queueAlbumLookup = (t) => {
  const hit = findTrackByPath(t.path);
  return hit ? hit.album.art_file : null;
};
function renderQueuePanel(queue) {
  AlbumanQueueView.renderList($p('p-queue-list'), queue, queueAlbumLookup, queueRowHandlers());
  const badge = $p('p-queuecount');
  badge.hidden = !queue.items.length;
  badge.textContent = String(queue.items.length);
}
// shared right-click actions for every queue surface in this window:
// navigate to the track's album/artist page (leaving fullscreen first)
function openTrackPage(t, target) {
  const hit = findTrackByPath(t.path);
  if (!hit) return;
  setMode('player');
  if (pFullOpen) closeFull();
  if (target === 'artist') pOpenArtist(hit.artist);
  else pOpenAlbum(hit);
}function queueRowHandlers() {
  return {
    onJump: (itemIdx) => playerEngine.jumpToItem(itemIdx),
    onRemove: (itemIdx) => playerEngine.removeQueueItem(itemIdx),
    onMove: (from, to) => playerEngine.moveQueueRow(from, to),
    onOpenAlbum: (t) => openTrackPage(t, 'album'),
    onOpenArtist: (t) => openTrackPage(t, 'artist'),
  };
}

// ---- visualizer (fullscreen left pane; click the canvas to cycle) ----
let vizInst = null;
function vizPaintTitle() {
  if (!vizInst) return;
  $p('p-viz').title = `Visualizer: ${vizInst.label} — click to change`;
}
function vizStart() {
  vizStop();
  vizInst = AlbumanViz.create(state.settings.visualizer || 'bars', $p('p-viz'), () => playerEngine.analyserNode());
  vizPaintTitle();
  vizInst.start();
}
function vizStop() {
  if (vizInst) { vizInst.stop(); vizInst = null; }
}

// ---- fullscreen player (YTM-style) + lyrics pane ----
let pFullOpen = false;
let pRightTab = 'queue';
let pLyrics = null;        // { synced, lines: [{t|null, text}] } for the current track
let pLyricsTrack = null;   // path the lyrics were loaded for
let pLyricsActive = -1;

// Parse LRC text into { synced, lines } — synced when at least one line
// carries a [mm:ss.xx] stamp. The optional [offset:±ms] tag shifts all
// stamps (positive = lyrics earlier). Non-timestamped lines keep null t.
function parseLrc(text) {
  let offsetMs = 0;
  const off = (text || '').match(/^\s*\[offset:\s*([+-]?\d+)\s*\]/im);
  if (off) offsetMs = Number(off[1]) || 0;
  const tag = /\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/g;
  const lines = [];
  let synced = false;
  for (const raw of (text || '').split(/\r?\n/)) {
    const times = [];
    let m;
    tag.lastIndex = 0;
    while ((m = tag.exec(raw))) {
      const min = Number(m[1]);
      const sec = Number(String(m[2]).replace(':', '.'));
      if (Number.isFinite(min) && Number.isFinite(sec)) times.push(min * 60 + sec);
    }
    const body = raw.replace(/\[[^\]]*\]/g, '').trim();
    if (times.length) {
      synced = true;
      for (const t of times) lines.push({ t: Math.max(0, t - offsetMs / 1000), text: body });
    } else if (body) {
      lines.push({ t: null, text: body });
    }
  }
  lines.sort((a, b) => (a.t == null ? Infinity : a.t) - (b.t == null ? Infinity : b.t));
  return { synced, lines };
}

async function loadFullLyrics() {
  const t = playerEngine.snapshot().current;
  if (!t) { pLyrics = null; pLyricsTrack = null; paintFullLyrics(); return; }
  if (pLyricsTrack === t.path) return;
  pLyricsTrack = t.path;
  pLyrics = null;
  pLyricsActive = -1;
  paintFullLyrics(); // clear immediately
  const hit = findTrackByPath(t.path);
  const track = hit ? hit.track : null;
  if (track && track.instrumental) {
    pLyrics = { synced: false, lines: [{ t: null, text: 'Instrumental track' }] };
  } else if (track && track.lrc_path) {
    try {
      const text = await api('lyrics:readLrc', track.lrc_path);
      // a newer track may have been selected while this was in flight
      if (pLyricsTrack !== t.path) return;
      pLyrics = parseLrc(text || '');
    } catch { pLyrics = null; }
  }
  if (pLyricsTrack !== t.path) return;
  paintFullLyrics();
}

function paintFullLyrics() {
  const box = $p('p-full-lyrics-lines');
  box.innerHTML = '';
  pLyricsActive = -1;
  if (!pLyrics || !pLyrics.lines.length) {
    const hint = document.createElement('div');
    hint.className = 'lyr-hint';
    hint.textContent = 'No lyrics available for this track.';
    box.appendChild(hint);
    return;
  }
  for (const line of pLyrics.lines) {
    const div = document.createElement('div');
    div.className = 'lyr-line' + (pLyrics.synced ? ' sync' : '');
    if (line.text) {
      div.textContent = line.text;
      div.dataset.t = line.t == null ? '' : String(line.t);
    } else div.innerHTML = AlbumanIcons.svg('note');
    box.appendChild(div);
  }
}

// Highlight the line matching the playback position and keep it centred.
function syncFullLyrics(position) {
  if (!pFullOpen || pRightTab !== 'lyrics' || !pLyrics || !pLyrics.synced) return;
  const box = $p('p-full-lyrics-lines');
  const kids = [...box.children];
  let active = -1;
  for (let i = 0; i < kids.length; i++) {
    const t = parseFloat(kids[i].dataset.t);
    if (Number.isFinite(t) && t <= position + 0.05) active = i;
  }
  if (active === pLyricsActive) return;
  pLyricsActive = active;
  kids.forEach((k, i) => k.classList.toggle('active', i === active));
  if (active >= 0) kids[active].scrollIntoView({ block: 'center', behavior: 'smooth' });
}

function paintRightTab() {
  $p('p-tab-queue').classList.toggle('active', pRightTab === 'queue');
  $p('p-tab-lyrics').classList.toggle('active', pRightTab === 'lyrics');
  $p('p-full-queue').hidden = pRightTab !== 'queue';
  $p('p-full-lyrics').hidden = pRightTab !== 'lyrics';
}

let pfullAnimTimer = null;

function openFull() {
  if (pFullOpen) return;
  pFullOpen = true;
  document.body.dataset.pfull = '1';
  // .pfull-anim keeps the library page up (as an absolute overlay) while
  // the fullscreen pane slides over it, so nothing vanishes on click
  document.body.classList.add('pfull-anim');
  document.body.classList.remove('pfull-return'); // stale from a fast close
  const full = $p('p-full');
  full.classList.remove('closing');
  full.hidden = false;
  clearTimeout(pfullAnimTimer);
  pfullAnimTimer = setTimeout(() => document.body.classList.remove('pfull-anim'), 320);
  // the drawer and the popout are redundant while the right pane shows the queue
  pQueueOpen = false;
  $p('p-queue').hidden = true;
  paintRightTab();
  const s = playerEngine.snapshot();
  if (s.current) {
    $p('p-full-title').textContent = s.current.title || '';
    paintCredits($p('p-full-sub'), s.current, true);
    const hit = findTrackByPath(s.current.path);
    if (hit) cardArt($p('p-full-art'), hit.album.art_file);
  }
  // queue DOM rebuild, lyrics fetch and the visualizer loop wait for the
  // slide so the animation gets clean frames (fixes mid-slide stutter)
  setTimeout(() => {
    if (!pFullOpen) return;
    renderFullQueue(playerEngine.snapshot().queue);
    vizStart();
    loadFullLyrics();
  }, 300);
}
function closeFull() {
  if (!pFullOpen) return;
  pFullOpen = false;
  vizStop();
  // slide the fullscreen pane back down before hiding it (matches
  // pfull-out); .pfull-anim keeps the library page visible underneath
  document.body.classList.add('pfull-anim');
  clearTimeout(pfullAnimTimer);
  // nav returns: commit it at its slid-out offset first (reflow), then
  // let .pfull-return transition the margin back to 0 with the pane
  document.body.classList.remove('pfull-return');
  void document.body.offsetWidth;
  document.body.classList.add('pfull-return');
  const full = $p('p-full');
  full.classList.add('closing');
  setTimeout(() => {
    full.classList.remove('closing');
    full.hidden = true;
    document.body.dataset.pfull = '';
    document.body.classList.remove('pfull-anim', 'pfull-return');
  }, 240);
}
function renderFullQueue(queue) {
  if (pRightTab !== 'queue') return;
  AlbumanQueueView.renderList($p('p-full-queue'), queue, queueAlbumLookup, queueRowHandlers());
}

// ---- now-playing bar + fullscreen view ----
// Paint the "artist · album" credit line with clickable links (bar when
// collapsed, main pane when fullscreen). Rebuilt only when the track
// changes — the timeupdate events fire 4×/s and would churn hover states.
let pSubTrack = null;
// Player-bar thumbnail: album art when the track's album has one, a ♪
// placeholder square otherwise — the empty-box look came from the img
// never being wired. Reloads per track change (race-guarded).
function paintBarArt(t) {
  const img = $p('p-np-art'), ph = $p('p-np-artph');
  img.hidden = true;
  img.removeAttribute('src');
  ph.hidden = false; // the placeholder shows until art lands
  if (!t) return;
  const want = t.path;
  const hit = findTrackByPath(t.path);
  cardArt(img, hit ? hit.album.art_file : null).then(() => {
    const cur = playerEngine.snapshot().current;
    if (cur && cur.path === want && img.src && !img.hidden) ph.hidden = true;
    else ph.hidden = false;
  });
}
function paintCredits(el, t, force = false) {
  const path = t ? t.path : null;
  if (!force && path === pSubTrack) return;
  pSubTrack = path;
  el.innerHTML = '';
  if (!t) { el.textContent = ''; return; }
  const mk = (label, target) => {
    const s = document.createElement('span');
    s.className = 'np-link';
    s.textContent = label;
    s.title = target === 'artist' ? 'Open the artist page' : 'Open the album page';
    s.onclick = (e) => {
      e.stopPropagation();
      openTrackPage(t, target);
    };
    return s;
  };
  let added = false;
  if (t.artist) { el.appendChild(mk(t.artist, 'artist')); added = true; }
  if (t.artist && t.album) { el.appendChild(document.createTextNode(' · ')); }
  if (t.album) { el.appendChild(mk(t.album, 'album')); added = true; }
  if (!added) el.textContent = '';
}
function updatePBarStatic() {
  // library root label on the nav
  $p('p-root-label').textContent = state.root || 'no library';
}
let pSeeking = false;
function wireTransport(prefix) {
  const seek = $p('p-seek');
  seek.addEventListener('input', () => {
    pSeeking = true;
  });
  seek.addEventListener('change', () => {
    const d = playerEngine.snapshot().duration;
    playerEngine.seek((seek.value / 1000) * (d || 0));
    pSeeking = false;
  });
  $p(`${prefix}-play`).onclick = () => playerEngine.toggle();
  $p(`${prefix}-next`).onclick = () => playerEngine.next();
  $p(`${prefix}-prev`).onclick = () => playerEngine.prev();
  $p(`${prefix}-shuffle`).onclick = () => {
    const s = playerEngine.snapshot().queue;
    playerEngine.setShuffle(!s.shuffle);
  };
  $p(`${prefix}-repeat`).onclick = () => {
    const s = playerEngine.snapshot().queue;
    const order = ['off', 'all', 'one'];
    playerEngine.setRepeat(order[(order.indexOf(s.repeat) + 1) % order.length]);
  };
}
function paintTransport(prefix, s) {
  // icons via the AlbumanIcons registry (report-styling §3.2)
  $p(`${prefix}-play`).innerHTML = AlbumanIcons.svg(s.playing ? 'pause' : 'play');
  $p(`${prefix}-shuffle`).classList.toggle('on', s.queue.shuffle);
  const rep = $p(`${prefix}-repeat`);
  rep.classList.toggle('on', s.queue.repeat !== 'off');
  rep.title = `Repeat: ${s.queue.repeat}`;
  rep.innerHTML = AlbumanIcons.svg(s.queue.repeat === 'one' ? 'repeatOne' : 'repeat');
}

function wirePlayerUI() {
  // nav (top-level jumps clear the drill-in history)
  document.querySelectorAll('.pnav').forEach(btn => {
    btn.onclick = () => { pNavStack = []; pCurArtist = null; pCurAlbum = null; pCurPlaylist = null; pshow(btn.dataset.pview); };
  });
  // back buttons (album/artist views + playlist detail) + keyboard back
  $p('p-artist-back').onclick = () => pGoBack();
  $p('p-album-back').onclick = () => pGoBack();
  $p('p-pl-back').onclick = () => pGoBack();
  wirePlayerKeys();
  $p('p-pl-play').onclick = async () => {
    if (!pCurPlaylist || !state.root) return;
    const list = await api('playlists:list', state.root).catch(() => []);
    const pl = list.find(x => x.id === pCurPlaylist.id);
    if (pl && pl.tracks.length) {
      playerEngine.play(pl.tracks, 0);
      status(`Playing playlist "${pl.name}".`);
    }
  };
  $p('p-pl-queue').onclick = async () => {
    if (!pCurPlaylist || !state.root) return;
    const list = await api('playlists:list', state.root).catch(() => []);
    const pl = list.find(x => x.id === pCurPlaylist.id);
    if (pl) {
      const n = playerEngine.addToQueue(pl.tracks);
      status(`Queued ${n} track(s) from "${pl.name}".`);
    }
  };
  $p('p-open').onclick = async () => {
    const root = await api('dialog:openFolder').catch(() => null);
    if (!root) return;
    await loadRoot(root, true);
  };
  $p('p-rescan').onclick = async () => {
    if (state.root) await loadRoot(state.root, false);
  };
  $p('p-search').addEventListener('input', pRunSearch);
  $p('p-managermode').onclick = () => setMode('manager');
  const mgrBtn = document.getElementById('btn-playermode');
  if (mgrBtn) mgrBtn.onclick = () => setMode('player');

  // album detail actions
  $p('p-album-play').onclick = () => { if (pCurAlbum) pPlayAlbum(pCurAlbum, 0); };
  $p('p-album-queue').onclick = () => {
    if (!pCurAlbum) return;
    const n = playerEngine.addToQueue(albumTracks(pCurAlbum));
    status(`Queued ${n} track(s) from ${pCurAlbum.album.name}.`);
  };

  // transport (bar; the fullscreen view keeps it at the bottom)
  wireTransport('p');
  $p('p-vol').addEventListener('input', (e) => playerEngine.setVolume(e.target.value / 100));
  $p('p-mute').onclick = () => playerEngine.toggleMute();
  $p('p-queuebtn').onclick = () => {
    pQueueOpen = !pQueueOpen;
    $p('p-queue').hidden = !pQueueOpen;
    // opening the drawer must paint the current queue even if no engine
    // event fired since the last change (play() emits 'track', not 'queue')
    if (pQueueOpen) {
      const s = playerEngine.snapshot();
      const stamp = `${s.queue.items.length}:${s.queue.pos}:${s.queue.shuffle}:${s.queue.repeat}:${s.queue.seed}`;
      if (stamp !== pQueueStamp) {
        pQueueStamp = stamp;
        renderQueuePanel(s.queue);
      }
    }
  };
  $p('p-queue-hide').onclick = () => { pQueueOpen = false; $p('p-queue').hidden = true; };
  // Detach: hide the drawer and open the popout window. It stays alive
  // across mode switches (main owns it) and reattaches via popout:closed.
  $p('p-queue-pop').onclick = () => {
    pPoppedOut = true;
    pQueueOpen = false;
    $p('p-queue').hidden = true;
    api('popout:open').catch(() => {});
  };
  $p('p-queue-clear').onclick = () => playerEngine.stop();
  // fullscreen player: the art button and any click on the bar itself
  // (excluding its controls) toggle the YTM-style fullscreen view
  $p('p-np-expand').onclick = () => openFull();
  $p('p-np').onclick = (e) => {
    if (e.target.closest('button, input, .p-badge')) return;
    if (pFullOpen) closeFull(); else openFull();
  };
  $p('p-full-close').onclick = () => closeFull();
  $p('p-tab-queue').onclick = () => { pRightTab = 'queue'; paintRightTab(); renderFullQueue(playerEngine.snapshot().queue); };
  $p('p-tab-lyrics').onclick = () => { pRightTab = 'lyrics'; paintRightTab(); loadFullLyrics(); };

  // visualizer: click the canvas to cycle through the registry; the
  // choice persists as the `visualizer` settings key
  $p('p-viz').onclick = () => {
    const cur = vizInst ? vizInst.name : (state.settings.visualizer || 'bars');
    const nextName = AlbumanViz.next(cur);
    state.settings.visualizer = nextName;
    if (vizInst) vizInst.setName(nextName);
    vizPaintTitle();
    api('settings:merge', { visualizer: nextName }).catch(() => {});
  };

  // ---- popout relay ----
  // State publisher: the engine subscription forwards snapshots to the
  // popout window through main. Time events throttle to ~3 Hz; every
  // other event syncs immediately. Queue items get their resolved album
  // art paths attached so the popout can load thumbnails itself.
  const trackArtFile = (path) => {
    if (!artFileCache.has(path)) {
      const hit = findTrackByPath(path);
      artFileCache.set(path, hit ? (hit.album.art_file || null) : null);
    }
    return artFileCache.get(path);
  };
  let popoutLastTime = 0;
  // annotate queue items with their resolved album art paths (the popout
  // has no scan model and reads thumbnails through fs:readImageB64)
  const withArt = (queue) => (queue.items.length
    ? { ...queue, items: queue.items.map(t => ({ ...t, art: trackArtFile(t.path) })) }
    : queue);
  function syncPopout(s, ev, themeOverride) {
    if (!pPoppedOut) return;
    const now = Date.now();
    if (ev === 'time' && now - popoutLastTime < 300) return;
    popoutLastTime = now;
    api('popout:sync', {
      playing: s.playing, position: s.position, duration: s.duration,
      volume: s.volume, muted: s.muted, queue: withArt(s.queue),
      // T1: the popout follows the main window's palette (applied on its
      // own load via settings:get; live changes arrive through the relay).
      // The override carries the *applied* palette — state.settings only
      // updates on commit, so a live preview would otherwise sync stale.
      // followSystem lets the popout re-resolve when the OS mode flips;
      // accent carries the picked accent override (§3.6) — previews
      // mutate state.settings.accent_color before the re-sync fires.
      theme: themeOverride !== undefined ? themeOverride
        : ((state.settings && state.settings.theme) || 'dark'),
      followSystem: themeOverride !== undefined ? false
        : !!(state.settings && state.settings.follow_system),
      accent: (state.settings && state.settings.accent_color) || null,
    }).catch(() => {});
  }
  // State reports for main-process consumers (MPRIS). Always published —
  // not just when the popout is open — with the same throttle.
  function reportState(s, ev) {
    const now = Date.now();
    if (ev === 'time' && now - popoutLastTime < 300) return;
    const t = s.current;
    api('player:report', {
      playing: s.playing, position: s.position, duration: s.duration,
      volume: s.volume, muted: s.muted,
      repeat: s.queue.repeat, shuffle: s.queue.shuffle,
      index: s.queue.pos, current: t ? { title: t.title, artist: t.artist, album: t.album } : null,
      artFile: t ? trackArtFile(t.path) : null,
    }).catch(() => {});
  }
  // ---- art-reactive background (report-styling §5, Stage 2) ----
  // Sample the current track's album art once per track change and hand
  // the raw picks to applyAmbient (renderer.js), which clamps per the
  // ACTIVE theme's bands — so a theme switch while playing re-clamps
  // from the cache instead of re-injecting the old family's values.
  // Idle/no art → null clears the injection (theme fallback tricolor).
  const ambientPicksCache = new Map(); // artFile → family-independent raw picks
  let ambientToken = 0;
  async function updateAmbient(t, famOverride) {
    const token = ++ambientToken;
    if (!t) { applyAmbient(null); return; }
    const hit = findTrackByPath(t.path);
    const artFile = hit ? (hit.album.art_file || null) : null;
    if (!artFile) { applyAmbient(null); return; }
    try {
      let picks = ambientPicksCache.get(artFile);
      if (!picks) {
        const data = await api('fs:readImageB64', artFile);
        const url = imgUrl(data);
        if (!url) throw new Error('no art url');
        const img = new Image();
        img.src = url;
        await img.decode();
        const c = document.createElement('canvas');
        c.width = 32; c.height = 32;
        const cx = c.getContext('2d');
        cx.drawImage(img, 0, 0, 32, 32);
        const fd = cx.getImageData(0, 0, 32, 32);
        picks = AlbumanAmbient.extractRaw(fd, 3);
        if (picks) ambientPicksCache.set(artFile, picks);
      }
      if (token === ambientToken) applyAmbient(picks, famOverride);
    } catch {
      if (token === ambientToken) applyAmbient(null);
    }
  }
  // Theme changes re-clamp to the new bands from the cached raw picks
  // (cheap). applyTheme passes the APPLIED theme id — a live preview
  // applies before the setting is committed, and clamping against the
  // stored setting re-injected the previous family. Referenced by
  // applyTheme via this global hook.
  window.updateAmbientForTheme = (applied) => {
    if (!ambientPicksCache.size || state.settings.ambient === false) { applyAmbient(null); return; }
    const s = playerEngine.snapshot();
    updateAmbient(s.current, applied);
  };
  // Command dispatcher: the popout's transport/queue actions land here
  // (relayed by main) and are executed on the engine.
  window.albuman.on('popout:cmd', (c) => {
    if (!c || typeof c !== 'object') return;
    switch (c.op) {
      case 'toggle': {
        // MPRIS Play/Pause carry an intent — honour it when meaningful
        const s = playerEngine.snapshot();
        if (c.force === 'pause' && !s.playing) break;
        if (c.force === 'play' && s.playing) break;
        playerEngine.toggle();
        break;
      }
      case 'next': playerEngine.next(); break;
      case 'prev': playerEngine.prev(); break;
      case 'stop': playerEngine.stop(); break;
      case 'seekBy': {
        const s = playerEngine.snapshot();
        playerEngine.seek(s.position + (Number(c.seconds) || 0));
        break;
      }
      case 'seekAbs': playerEngine.seek(Number(c.seconds) || 0); break;
      case 'shuffleSet': playerEngine.setShuffle(!!c.value); break;
      case 'repeatSet': playerEngine.setRepeat(c.value); break;
      case 'raise': {
        // MPRIS Raise — bring the app window forward (player shell)
        setMode('player');
        window.focus();
        break;
      }
      case 'quit': window.close(); break;
      case 'seekTo': {
        const d = playerEngine.snapshot().duration;
        playerEngine.seek((Number(c.frac) || 0) * (d || 0));
        break;
      }
      case 'volume': playerEngine.setVolume(c.value); break;
      case 'muteToggle': playerEngine.toggleMute(); break;
      case 'shuffleToggle': playerEngine.setShuffle(!playerEngine.snapshot().queue.shuffle); break;
      case 'repeatCycle': {
        const order = ['off', 'all', 'one'];
        const cur = playerEngine.snapshot().queue.repeat;
        playerEngine.setRepeat(order[(order.indexOf(cur) + 1) % order.length]);
        break;
      }
      case 'jump': playerEngine.jumpToItem(c.item); break;
      case 'remove': playerEngine.removeQueueItem(c.item); break;
      case 'move': playerEngine.moveQueueRow(c.from, c.to); break;
      case 'openTrack': {
        // popout right-click → navigate the main window to that page
        if (!c.path) break;
        openTrackPage({ path: c.path }, c.target === 'artist' ? 'artist' : 'album');
        break;
      }
      case 'resync': {
        // the popout just (re)loaded — publish once, ignoring the throttle
        if (pPoppedOut) syncPopout(playerEngine.snapshot(), 'resync');
        break;
      }
      default: break;
    }
  });
  // Reattach: the popout window closed (either button) — bring the drawer
  // back if it was open before the detach.
  window.albuman.on('popout:closed', () => {
    pPoppedOut = false;
    if (pQueueOpen) $p('p-queue').hidden = false;
  });
  // Live theme changes (T1): applyTheme fires albuman:theme on every
  // apply (startup, settings preview, cancel-undo) — re-publish a sync so
  // an open popout follows even while playback is paused (no engine
  // events). The detail carries the applied palette id ('dark' default).
  window.addEventListener('albuman:theme', (e) => {
    if (pPoppedOut) syncPopout(playerEngine.snapshot(), 'theme', e.detail);
  });

  playerEngine.on((s, ev, detail) => {
    syncPopout(s, ev);
    reportState(s, ev);
    const t = s.current;
    // bar
    $p('p-np').hidden = !s.hasSession;
    $p('p-np-title').textContent = t ? (t.title || t.path.split('/').pop()) : '—';
    paintCredits($p('p-np-sub'), t);
    $p('p-pos').textContent = pbFmt(s.position);
    $p('p-dur').textContent = pbFmt(s.duration);
    if (!pSeeking) $p('p-seek').value = s.duration ? String(Math.round((s.position / s.duration) * 1000)) : '0';
    $p('p-vol').value = String(Math.round(s.volume * 100));
    $p('p-mute').innerHTML = AlbumanIcons.svg(s.muted ? 'mute' : 'volume');
    paintTransport('p', s);
    // fullscreen player (YTM layout): title/sub always, art and lyrics
    // reload once per track change, queue repaints on stamp change
    if (pFullOpen) {
      $p('p-full-title').textContent = $p('p-np-title').textContent;
      paintCredits($p('p-full-sub'), t);
      if (ev === 'track' && s.current) {
        const entry = findTrackByPath(s.current.path);
        if (entry) cardArt($p('p-full-art'), entry.album.art_file);
        loadFullLyrics();
      }
      if (ev === 'time') syncFullLyrics(s.position);
    }
    // bar art reloads once per track change, not per event
    if (ev === 'track') paintBarArt(t);
    // ambient background follows the track (Stage 2): track change
    // samples the art; stop/end-of-queue clear the injection (theme
    // fallback); a restored paused session picks up where it saved
    if (ev === 'track') updateAmbient(t);
    else if (ev === 'stop' || ev === 'ended') updateAmbient(null);
    else if (ev === 'restored') updateAmbient(t);
    // queue panel (stamp guard: rebuild only when the queue actually changed)
    const stamp = `${s.queue.items.length}:${s.queue.pos}:${s.queue.shuffle}:${s.queue.repeat}:${s.queue.seed}`;
    if ((!$p('p-queue').hidden || ev === 'queue') && stamp !== pQueueStamp) {
      pQueueStamp = stamp;
      renderQueuePanel(s.queue);
      renderFullQueue(s.queue);
    }
    if (ev === 'error') status(String(detail || 'playback error'));
  });
}
