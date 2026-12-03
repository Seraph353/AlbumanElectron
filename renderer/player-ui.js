'use strict';
/* Player shell UI (mode: player). The single surface for playback
   control (owner's separation rule): browse the library, queue albums /
   tracks, steer playback. No tag/art/lyrics editing exists here — that
   lives in the manager shell only. Shares renderer.js's globals (state,
   api, esc, loadRoot, …); loaded after renderer.js, wired from init().
   The queue panel's up/down buttons swap adjacent displayed rows via the
   queue model's swap(); click a row to jump, ✕ to remove. */

let pView = 'home';
let pCurArtist = null;   // artist model object
let pCurAlbum = null;    // { artist, album } entry from allAlbums()
let pQueueOpen = false;
let pQueueStamp = '';

const $p = (id) => document.getElementById(id);

// Mode switching (owner's separation rule). The setting `primary_mode`
// decides which shell loads at startup; the toggle buttons switch without
// a restart. Manager mode hides this shell; player mode hides the
// manager's — the two surfaces never mix.
function setMode(mode, persist = true) {
  document.body.dataset.mode = mode;
  $p('player-shell').hidden = mode !== 'player';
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
function tileArt(entry, kind) {
  const el = document.createElement('div');
  el.className = 'p-tile';
  const letter = (kind === 'artist' ? entry.name : entry.album.name || '?').trim()[0] || '?';
  el.innerHTML = `<div class="p-tile-art">${esc(letter)}</div><div class="p-tile-meta"><div class="p-tile-title">${esc(kind === 'artist' ? entry.name : entry.album.name)}</div><div class="muted">${esc(kind === 'artist' ? `${(entry.albums || []).length} album(s)` : entry.name)}</div></div>`;
  return el;
}

function pCard(entry, kind) {
  const card = kind === 'artist' ? tileArt(entry, 'artist') : tileArt(entry, 'album');
  card.classList.add('p-card');
  const play = document.createElement('button');
  play.className = 'p-card-play';
  play.textContent = '▶';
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
  return card;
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
  }
}
function pRefresh() { pRefreshView(pView); updatePBarStatic(); }

async function loadHeroArt(img, artFile) {
  img.removeAttribute('src');
  if (!artFile) return;
  try {
    const data = await api('fs:readImageB64', artFile);
    const url = imgUrl(data);
    if (url) img.src = url;
  } catch {}
}

function pOpenArtist(a) {
  pCurArtist = a;
  pshow('artist');
}
function pOpenAlbum(entry) {
  pCurAlbum = entry;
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
      bPlay.className = 'p-mini'; bPlay.title = 'Play this album from here'; bPlay.textContent = '▶';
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

// ---- queue panel ----
function renderQueuePanel(queue) {
  const ol = $p('p-queue-list');
  ol.innerHTML = '';
  const curItem = queue.pos >= 0 ? queue.order[queue.pos] : -1;
  queue.order.forEach((itemIdx, orderPos) => {
    const t = queue.items[itemIdx];
    if (!t) return;
    const li = document.createElement('li');
    if (itemIdx === curItem) li.className = 'cur';
    else if (queue.pos >= 0 && orderPos < queue.pos) li.className = 'past';
    const num = document.createElement('span');
    num.className = 'muted p-qnum';
    num.textContent = String(orderPos + 1);
    const title = document.createElement('span');
    title.className = 'p-qtitle ellipsis';
    title.textContent = t.title || t.path.split('/').pop();
    const up = document.createElement('button');
    up.className = 'p-mini'; up.title = 'Move up'; up.textContent = '↑';
    up.onclick = (e) => { e.stopPropagation(); if (orderPos > 0) playerEngine.moveQueueRow(orderPos, orderPos - 1); };
    const down = document.createElement('button');
    down.className = 'p-mini'; down.title = 'Move down'; down.textContent = '↓';
    down.onclick = (e) => { e.stopPropagation(); if (orderPos + 1 < queue.order.length) playerEngine.moveQueueRow(orderPos, orderPos + 1); };
    const del = document.createElement('button');
    del.className = 'p-mini'; del.title = 'Remove from queue'; del.textContent = '✕';
    del.onclick = (e) => { e.stopPropagation(); playerEngine.removeQueueItem(itemIdx); };
    li.append(num, title, up, down, del);
    li.onclick = () => playerEngine.jumpToItem(itemIdx);
    ol.appendChild(li);
  });
  const badge = $p('p-queuecount');
  badge.hidden = !queue.items.length;
  badge.textContent = String(queue.items.length);
}

// ---- now-playing bar + expanded view ----
function updatePBarStatic() {
  // library root label on the nav
  $p('p-root-label').textContent = state.root || 'no library';
}
let pSeeking = false;
let pExpandSeeking = false;
function wireTransport(prefix) {
  const seek = $p(prefix === 'p' ? 'p-seek' : 'p-expand-seek');
  seek.addEventListener('input', () => {
    if (prefix === 'p') pSeeking = true; else pExpandSeeking = true;
  });
  seek.addEventListener('change', () => {
    const d = playerEngine.snapshot().duration;
    playerEngine.seek((seek.value / 1000) * (d || 0));
    if (prefix === 'p') pSeeking = false; else pExpandSeeking = false;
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
  $p(`${prefix}-play`).textContent = s.playing ? '⏸' : '▶';
  $p(`${prefix}-shuffle`).classList.toggle('on', s.queue.shuffle);
  const rep = $p(`${prefix}-repeat`);
  rep.classList.toggle('on', s.queue.repeat !== 'off');
  rep.title = `Repeat: ${s.queue.repeat}`;
  rep.textContent = s.queue.repeat === 'one' ? '↻¹' : '↻';
}

function wirePlayerUI() {
  // nav
  document.querySelectorAll('.pnav').forEach(btn => {
    btn.onclick = () => pshow(btn.dataset.pview);
  });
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

  // transport (bar + expanded) — one subscription paints both
  wireTransport('p');
  wireTransport('p-expand');
  $p('p-vol').addEventListener('input', (e) => playerEngine.setVolume(e.target.value / 100));
  $p('p-mute').onclick = () => playerEngine.toggleMute();
  $p('p-queuebtn').onclick = () => {
    pQueueOpen = !pQueueOpen;
    $p('p-queue').hidden = !pQueueOpen;
  };
  $p('p-queue-hide').onclick = () => { pQueueOpen = false; $p('p-queue').hidden = true; };
  $p('p-queue-clear').onclick = () => playerEngine.stop();
  $p('p-np-expand').onclick = () => { $p('p-expanded').hidden = false; };
  $p('p-expand-close').onclick = () => { $p('p-expanded').hidden = true; };

  playerEngine.on((s, ev, detail) => {
    const t = s.current;
    // bar
    $p('p-np').hidden = !s.hasSession;
    $p('p-np-title').textContent = t ? (t.title || t.path.split('/').pop()) : '—';
    $p('p-np-sub').textContent = t ? [t.artist, t.album].filter(Boolean).join(' · ') : '';
    $p('p-pos').textContent = pbFmt(s.position);
    $p('p-dur').textContent = pbFmt(s.duration);
    if (!pSeeking) $p('p-seek').value = s.duration ? String(Math.round((s.position / s.duration) * 1000)) : '0';
    $p('p-vol').value = String(Math.round(s.volume * 100));
    $p('p-mute').textContent = s.muted ? '🔇' : '🔊';
    paintTransport('p', s);
    // expanded
    if (!$p('p-expanded').hidden) {
      $p('p-expand-title').textContent = $p('p-np-title').textContent;
      $p('p-expand-sub').textContent = $p('p-np-sub').textContent;
      $p('p-expand-pos').textContent = pbFmt(s.position);
      $p('p-expand-dur').textContent = pbFmt(s.duration);
      if (!pExpandSeeking) $p('p-expand-seek').value = $p('p-seek').value;
      paintTransport('p-expand', s);
    }
    // expanded art loads once per track change, not per event
    if (ev === 'track' && s.current) {
      const entry = findTrackByPath(s.current.path);
      if (entry) loadHeroArt($p('p-expand-art'), entry.album.art_file);
    }
    // queue panel (stamp guard: rebuild only when the queue actually changed)
    const stamp = `${s.queue.items.length}:${s.queue.pos}:${s.queue.shuffle}:${s.queue.repeat}:${s.queue.seed}`;
    if ((!$p('p-queue').hidden || ev === 'queue') && stamp !== pQueueStamp) {
      pQueueStamp = stamp;
      renderQueuePanel(s.queue);
    }
    if (ev === 'error') status(String(detail || 'playback error'));
  });
}
