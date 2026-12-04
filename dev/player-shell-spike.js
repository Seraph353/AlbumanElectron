'use strict';
/* Player-shell spike (not committed as a test): boots the real renderer
   (index.html + all scripts) in hidden windows with an empty config dir,
   registers a minimal main-side stub set (settings, image reads, the
   popout relay) plus the real popout hub shape, then verifies:
   both shells, mode switching, simulated clicks through pshow (nav,
   artist card, album card, track rows), card wiring, the queue drawer's
   YTM rows, and the popout round-trip (detach → sync → command →
   reattach). Usage: electron dev/player-shell-spike.js */
process.env.XDG_CONFIG_HOME = '/tmp/albuman-spike-config-' + process.pid;

const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('fs');
const path = require('path');
try { fs.rmSync(process.env.XDG_CONFIG_HOME, { recursive: true, force: true }); fs.mkdirSync(process.env.XDG_CONFIG_HOME, { recursive: true }); } catch {}

let ok = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { ok++; console.log(`  ✔ ${name}${extra ? ' — ' + extra : ''}`); }
  else { fail++; console.error(`  ✘ ${name}${extra ? ' — ' + extra : ''}`); }
}

// minimal main-side stubs so the renderer's api() calls resolve
const wrap = (fn) => async (_e, ...args) => ({ ok: true, result: await fn(...args) });
let popoutWin = null;
// a non-default theme exercises the T1 plumbing end-to-end (both windows
// apply it; live changes propagate through the popout:sync relay)
ipcMain.handle('settings:get', wrap(() => ({ theme: 'paper' })));
ipcMain.handle('settings:merge', wrap(() => ({})));
ipcMain.handle('player:loadState', wrap(() => null));
ipcMain.handle('player:saveState', wrap(() => true));
ipcMain.handle('fs:readImageB64', wrap(() => {
  const buf = fs.readFileSync(path.join(__dirname, '..', 'build', 'icon.png'));
  return { b64: buf.toString('base64'), mime: 'image/png' };
}));
ipcMain.handle('issues:get', wrap(() => ({ issues: { tracks: [], albums: [], artists: [], counts: { by_kind: {} } } })));
ipcMain.handle('dialog:openFolder', wrap(() => null));
ipcMain.handle('issues:compute', wrap(() => ({ issues: { tracks: [], albums: [], artists: [], counts: { by_kind: {} } } })));
ipcMain.handle('lyrics:readLrc', wrap(() => '[offset:0]\n[00:01.00] First line\n[00:05.00] Second line\n[00:09.00] Third line'));
// the popout hub — same shape as main.js
ipcMain.handle('popout:open', wrap(() => {
  if (popoutWin && !popoutWin.isDestroyed()) { popoutWin.focus(); return true; }
  popoutWin = new BrowserWindow({ show: false, parent: mainWindow, webPreferences: { preload: path.join(__dirname, '..', 'preload.js'), contextIsolation: true, nodeIntegration: false } });
  popoutWin.loadFile(path.join(__dirname, '..', 'renderer', 'queue-popout.html'));
  popoutWin.on('closed', () => {
    popoutWin = null;
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('popout:closed', {});
  });
  return true;
}));
ipcMain.handle('popout:close', wrap(() => { if (popoutWin && !popoutWin.isDestroyed()) popoutWin.close(); return true; }));
ipcMain.handle('popout:sync', wrap((state) => { if (popoutWin && !popoutWin.isDestroyed()) popoutWin.webContents.send('popout:state', state); return true; }));
ipcMain.handle('popout:cmd', wrap((cmd) => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('popout:cmd', cmd); return true; }));

let mainWindow = null;

app.whenReady().then(async () => {
  mainWindow = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, nodeIntegration: false, preload: path.join(__dirname, '..', 'preload.js') } });
  const errors = [];
  mainWindow.webContents.on('console-message', (e) => {
    if (e.level === 'error' && !/No handler registered/.test(e.message)) errors.push(e.message);
  });
  await mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  await new Promise(r => setTimeout(r, 1200));

  const run = (code) => mainWindow.webContents.executeJavaScript(code, true);

  // inject a synthetic one-artist library into the renderer state
  await run(`
    state.root = '/synthetic';
    state.artists = [{ name: 'Artist X', folder: '/synthetic/Artist X', art_file: '/synthetic/Artist X/artist.png',
      albums: [{ name: 'Album Y', folder: '/synthetic/Artist X/Album Y', artist: 'Artist X', art_file: '/synthetic/Artist X/Album Y/folder.png',
        tracks: [
          { path: '/synthetic/Artist X/Album Y/01.flac', title: 'T1', artist: 'Artist X', album: 'Album Y', duration: 100, tags: null, lrc_path: '/synthetic/01.lrc', index_num: 1 },
          { path: '/synthetic/Artist X/Album Y/02.flac', title: 'T2', artist: 'Artist X', album: 'Album Y', duration: 120, tags: null, lrc_path: null, index_num: 2 },
          { path: '/synthetic/Artist X/Album Y/03.flac', title: 'T3', artist: 'Artist X', album: 'Album Y', duration: 140, tags: null, lrc_path: null, index_num: 3 },
        ] }] }];
  `);
  await run('setMode("player"); pRefresh();');

  // -- clicks through pshow (the phase-3 regression: pshow was undefined) --
  await run(`document.querySelector('.pnav[data-pview="artists"]').click();`);
  const navClick = await run(`({
    active: document.getElementById('pview-artists').classList.contains('active'),
    cards: document.querySelectorAll('#p-artists .p-card').length,
  })`);
  check('nav button click opens the artists view', navClick.active, `${navClick.cards} card(s)`);

  await run(`document.querySelector('#p-artists .p-card .p-tile-meta').click();`);
  const artistClick = await run(`({
    active: document.getElementById('pview-artist').classList.contains('active'),
    name: document.getElementById('p-artist-name').textContent,
    albums: document.querySelectorAll('#p-artist-albums .p-card').length,
  })`);
  check('artist card click opens the artist page', artistClick.active && artistClick.name === 'Artist X', artistClick.name);
  check('artist page lists their album(s)', artistClick.albums === 1);

  await run(`document.querySelector('#p-artist-albums .p-card .p-tile-meta').click();`);
  const albumClick = await run(`({
    active: document.getElementById('pview-album').classList.contains('active'),
    name: document.getElementById('p-album-name').textContent,
    tracks: document.querySelectorAll('#p-album-tracks .p-track').length,
  })`);
  check('album card click opens the album page', albumClick.active && albumClick.name === 'Album Y', albumClick.name);
  check('album page lists its tracks', albumClick.tracks === 3);

  // -- card art wiring: stub returns icon.png bytes for every art_file --
  const artState = await run(`new Promise(res => setTimeout(() => {
    const imgs = [...document.querySelectorAll('#p-artists .p-tile-img')];
    const i = imgs[0];
    const box = i && i.getBoundingClientRect();
    const tile = i && i.parentElement.getBoundingClientRect();
    res({
      count: imgs.length,
      anyLoaded: imgs.some(i => !i.hidden),
      // the art must be constrained to the tile (absolute inset:0 +
      // object-fit cover) — natural-size images overflowed the page
      cs: i ? ((c => ({ position: c.position, objectFit: c.objectFit, width: c.width, height: c.height }))(getComputedStyle(i))) : null,
    });
  }, 400));`);
  check('card art images wired and loading via fs:readImageB64', artState.count === 1 && artState.anyLoaded, `${artState.count} img`);
  check('card art constrained to the tile box (inset cover)', artState.cs &&
    artState.cs.position === 'absolute' && artState.cs.objectFit === 'cover' &&
    artState.cs.width === '100%' && artState.cs.height === '100%',
    artState.cs ? artState.cs.position + '/' + artState.cs.objectFit + '/' + artState.cs.width : 'none');

  // -- queue drawer: YTM rows with thumbnails + drag wiring --
  await run(`playerEngine.play(state.artists[0].albums[0].tracks.map(t => ({ path: t.path, title: t.title, artist: t.artist, album: t.album, duration: t.duration })), 0);`);
  await run(`new Promise(r => setTimeout(r, 300));`);
  await run(`document.getElementById('p-queuebtn').click();`);
  const drawer = await run(`new Promise(res => setTimeout(() => {
    const rows = [...document.querySelectorAll('#p-queue-list .qv-row')];
    res({
      rows: rows.length,
      thumbs: rows.filter(r => r.querySelector('.qv-thumb')).length,
      draggable: rows.filter(r => r.draggable).length,
      cur: [...document.querySelectorAll('#p-queue-list .qv-row')].filter(r => r.classList.contains('cur')).length,
      artLoaded: rows.some(r => { const i = r.querySelector('.qv-thumb'); return i && !i.hidden; }),
      popBtn: !!document.getElementById('p-queue-pop'),
    });
  }, 400));`);
  check('drawer shows YTM rows (thumbnail, draggable, current highlighted)',
    drawer.rows === 3 && drawer.thumbs === 3 && drawer.draggable === 3 && drawer.cur === 1,
    `rows=${drawer.rows} thumbs=${drawer.thumbs} drag=${drawer.draggable}`);
  check('drawer thumbnails load art (stubbed fs:readImageB64)', drawer.artLoaded);
  check('drawer has the pop-out button', drawer.popBtn === true);

  // -- drag & drop reorder via the HTML5 DnD handlers (synthetic events;
  //     DataTransfer is not constructible here, but the handlers only
  //     need dragFrom, which they track themselves) --
  const dragResult = await run(`(function () {
    const rows = [...document.querySelectorAll('#p-queue-list .qv-row')];
    rows[1].dispatchEvent(new Event('dragstart'));
    rows[0].dispatchEvent(new Event('drop', { bubbles: true, cancelable: true }));
    const s = playerEngine.snapshot();
    return { first: s.queue.items[s.queue.order[0]].title };
  })()`);
  check('drag row 2 → row 1 reorders the queue', dragResult.first === 'T2', `first=${dragResult.first}`);

  // -- popout round-trip --
  await run(`document.getElementById('p-queue-pop').click();`);
  await new Promise(r => setTimeout(r, 700));
  const detached = await run(`({ popped: pPoppedOut, drawerHidden: document.getElementById('p-queue').hidden })`);
  check('detach hides the drawer and flips pPoppedOut', detached.popped === true && detached.drawerHidden === true);
  check('popout window exists', popoutWin !== null && !popoutWin.isDestroyed());

  if (popoutWin) {
    await new Promise(r => setTimeout(r, 500));
    const pState = await popoutWin.webContents.executeJavaScript(`({
      title: document.getElementById('qo-title').textContent,
      rows: document.querySelectorAll('#qo-list .qv-row').length,
      playText: document.getElementById('qo-play').textContent,
    })`, true);
    check('popout received synced state (title, rows)', pState.title === 'T1' && pState.rows === 3,
      `title=${pState.title} rows=${pState.rows}`);

    // command round-trip: popout next → main engine → sync back
    await popoutWin.webContents.executeJavaScript(`cmd('next');`, true);
    await new Promise(r => setTimeout(r, 400));
    const pAfter = await popoutWin.webContents.executeJavaScript(`({
      title: document.getElementById('qo-title').textContent,
      mainPos: -1,
    })`, true);
    const mainPos = await run(`playerEngine.snapshot().queue.pos`);
    check('popout command drives the engine (next)', mainPos === 2, `mainPos=${mainPos}`);
    check('popout repaints after the command (next → T3)', pAfter.title === 'T3', pAfter.title);

    // theme (T1): the popout applies the settings theme itself on load
    // (settings:get) and follows live applyTheme changes through the
    // popout:sync relay's theme field
    const popTheme1 = await popoutWin.webContents.executeJavaScript(
      `document.documentElement.dataset.theme || 'dark'`, true);
    check('popout applies its own theme from settings:get', popTheme1 === 'paper', popTheme1);
    await run(`applyTheme('light');`);
    await new Promise(r => setTimeout(r, 400));
    const popTheme2 = await popoutWin.webContents.executeJavaScript(
      `document.documentElement.dataset.theme || 'dark'`, true);
    check('popout follows a live theme change (sync theme field)', popTheme2 === 'light', popTheme2);
    await run(`applyTheme('paper');`); // restore the settings palette
    await new Promise(r => setTimeout(r, 300));

    // reattach: popout closes → popout:closed → drawer flag resets
    await popoutWin.webContents.executeJavaScript(`document.getElementById('qo-reattach').click();`, true);
    await new Promise(r => setTimeout(r, 600));
    const reattached = await run(`({ popped: pPoppedOut })`);
    check('reattach resets pPoppedOut (drawer available again)', reattached.popped === false);
    check('popout window closed', popoutWin === null || popoutWin.isDestroyed());
  }

  // -- back navigation: buttons + keyboard history --
  const backState = await run(`({
    onAlbum: document.getElementById('pview-album').classList.contains('active'),
  })`);
  check('still on the album view when back tests start', backState.onAlbum === true);
  await run(`document.getElementById('p-album-back').click();`);
  const back1 = await run(`({
    view: document.getElementById('pview-artist').classList.contains('active') ? 'artist' : 'other',
    name: document.getElementById('p-artist-name').textContent,
  })`);
  check('album back button returns to the artist page', back1.view === 'artist' && back1.name === 'Artist X', back1.view);
  await run(`document.getElementById('p-artist-back').click();`);
  const back2 = await run(`({
    view: document.getElementById('pview-artists').classList.contains('active') ? 'artists' : 'other',
  })`);
  check('artist back button returns to the artists list', back2.view === 'artists', back2.view);
  // keyboard: Backspace walks the same history (drill in twice, back twice)
  await run(`
    document.querySelector('#p-artists .p-card .p-tile-meta').click();
    document.querySelector('#p-artist-albums .p-card .p-tile-meta').click();
  `);
  const deep = await run(`document.getElementById('pview-album').classList.contains('active')`);
  check('drilled back into the album (for keyboard test)', deep === true);
  await run(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }));`);
  const kb1 = await run(`document.getElementById('pview-artist').classList.contains('active')`);
  check('Backspace goes back to the artist page', kb1 === true);
  await run(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));`);
  const kb2 = await run(`document.getElementById('pview-artists').classList.contains('active')`);
  check('Escape goes back to the artists list', kb2 === true);
  // nav jumps reset the history: Backspace from a top-level view falls home
  await run(`
    document.querySelector('.pnav[data-pview="albums"]').click();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }));
  `);
  const kb3 = await run(`document.getElementById('pview-home').classList.contains('active')`);
  check('nav jump resets history; Backspace falls back home', kb3 === true);
  // typing in the search box must not trigger back
  await run(`pshow('search'); document.getElementById('p-search').focus();`);
  await run(`document.getElementById('p-search').dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }));`);
  const kb4 = await run(`document.getElementById('pview-search').classList.contains('active')`);
  check('Backspace while typing does not navigate', kb4 === true);
  // Alt+← / Alt+→ walk back and forward
  await run(`
    document.querySelector('.pnav[data-pview="artists"]').click();
    document.querySelector('#p-artists .p-card .p-tile-meta').click();
    document.querySelector('#p-artist-albums .p-card .p-tile-meta').click();
  `);
  const deep2 = await run(`document.getElementById('pview-album').classList.contains('active')`);
  check('drilled into the album again (for alt-key test)', deep2 === true);
  await run(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true }));`);
  const alt1 = await run(`document.getElementById('pview-artist').classList.contains('active')`);
  check('Alt+← navigates back to the artist page', alt1 === true);
  await run(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, bubbles: true }));`);
  const alt2 = await run(`document.getElementById('pview-album').classList.contains('active')`);
  check('Alt+→ navigates forward to the album page', alt2 === true);
  // mouse thumb buttons: main relays the real app-command event shape
  mainWindow.webContents.send('ui:command', { cmd: 'browser-backward' });
  await new Promise(r => setTimeout(r, 300));
  const mouseBack = await run(`document.getElementById('pview-artist').classList.contains('active')`);
  check('mouse back button (app-command) navigates back', mouseBack === true);
  mainWindow.webContents.send('ui:command', { cmd: 'browser-forward' });
  await new Promise(r => setTimeout(r, 300));
  const mouseFwd = await run(`document.getElementById('pview-album').classList.contains('active')`);
  check('mouse forward button (app-command) navigates forward', mouseFwd === true);

  // -- playlists: real backend module behind stub channels --
  const pl = require(path.join(__dirname, '..', 'src', 'backend', 'playlists'));
  ipcMain.handle('playlists:list', wrap((root) => pl.listPlaylists(root)));
  ipcMain.handle('playlists:create', wrap((root, name) => pl.createPlaylist(root, name)));
  ipcMain.handle('playlists:setTracks', wrap((root, id, tracks) => pl.setPlaylistTracks(root, id, tracks)));
  const created = await run(`api('playlists:create', state.root, 'Spike Mix').then(r => r.name)`);
  check('manager create channel works (real backend)', created === 'Spike Mix', created);
  const ids = await run(`api('playlists:list', state.root).then(l => l.map(p => p.id))`);
  await run(`api('playlists:setTracks', state.root, ${JSON.stringify(ids[0])}, state.artists[0].albums[0].tracks.map(t => ({ path: t.path, title: t.title, artist: t.artist, album: t.album, duration: t.duration })))`);
  await run(`switchTab('playlists'); refreshPlaylistsTab();`);
  const mgrTab = await run(`new Promise(res => setTimeout(() => res({
    active: document.getElementById('tab-playlists').classList.contains('active'),
    items: [...document.querySelectorAll('#pl-list li')].map(li => li.textContent),
    rows: document.querySelectorAll('#pl-tracks .pl-track').length,
  }), 400));`);
  check('manager Playlists tab lists the playlist', mgrTab.active && mgrTab.items[0] === 'Spike Mix (3)', mgrTab.items[0]);
  check('manager playlist detail shows its tracks', mgrTab.rows === 3);
  const removed = await run(`(function () {
    const btn = document.getElementById('pl-tracks').querySelector('.p-mini[title="Remove from playlist"]');
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  const afterDel = await run(`new Promise(res => setTimeout(() => res(document.querySelectorAll('#pl-tracks .pl-track').length), 400));`);
  check('manager remove-from-playlist persists (3 → 2)', removed === true && afterDel === 2, `removed=${removed} rows=${afterDel}`);

  // player mode: read-only playlists view, play from a row
  await run(`setMode('player'); pshow('playlists');`);
  await new Promise(r => setTimeout(r, 400));
  const plView = await run(`({
    cards: document.querySelectorAll('#p-playlists .p-card').length,
    hint: document.getElementById('p-playlists').textContent,
  })`);
  check('player playlists view lists the playlist', plView.cards === 1, plView.cards);
  await run(`document.querySelector('#p-playlists .p-card').click();`);
  await new Promise(r => setTimeout(r, 300));
  const plDetail = await run(`({
    visible: !document.getElementById('p-pl-detail').hidden,
    name: document.getElementById('p-pl-name').textContent,
    rows: document.querySelectorAll('#p-pl-tracks .p-track').length,
    editControls: !!document.querySelector('#p-pl-tracks button[title="Remove from playlist"]'),
  })`);
  check('player playlist detail opens (read-only, no edit buttons)',
    plDetail.visible && plDetail.name === 'Spike Mix' && plDetail.rows === 2 && plDetail.editControls === false,
    `${plDetail.name} rows=${plDetail.rows}`);
  await run(`document.querySelector('#p-pl-tracks .p-track').click();`);
  const plPlay = await run(`playerEngine.snapshot()`);
  check('clicking a playlist row starts playback from there', plPlay.queue.pos === 0 && plPlay.current.title === 'T2', plPlay.current.title);

  // -- fullscreen player (YTM layout): bar click opens it, left 2/3 +
  //    right 1/3, queue rows in the right pane, lyrics tab (synced) --
  await run(`pPlayAlbum(allAlbums()[0], 0);`); // fresh 3-track queue, T1 current
  await new Promise(r => setTimeout(r, 300));
  await run(`document.getElementById('p-np').click();`); // plain bar click
  await new Promise(r => setTimeout(r, 500));
  const full = await run(`({
    open: document.body.dataset.pfull === '1' && !document.getElementById('p-full').hidden,
    mainHidden: getComputedStyle(document.getElementById('p-main')).display === 'none',
    navHidden: getComputedStyle(document.getElementById('p-nav')).display === 'none',
    barVisible: getComputedStyle(document.getElementById('p-np')).display !== 'none',
    leftGrow: getComputedStyle(document.getElementById('p-full-left')).flexGrow,
    rightGrow: getComputedStyle(document.getElementById('p-full-right')).flexGrow,
    title: document.getElementById('p-full-title').textContent,
    queueRows: document.querySelectorAll('#p-full-queue .qv-row').length,
    lyricsHidden: document.getElementById('p-full-lyrics').hidden,
    drawerHidden: document.getElementById('p-queue').hidden,
  })`);
  check('clicking the player bar opens the fullscreen view', full.open === true, JSON.stringify(full.open));
  check('fullscreen hides main+nav, keeps the bar at the bottom',
    full.mainHidden === true && full.navHidden === true && full.barVisible === true);
  check('left pane holds 2/3, right pane 1/3 (flex 2 vs 1)',
    full.leftGrow === '2' && full.rightGrow === '1', `left=${full.leftGrow} right=${full.rightGrow}`);
  check('fullscreen shows the current track title', full.title === 'T1', full.title);
  check('right pane renders the queue rows', full.queueRows === 3, `${full.queueRows}`);
  check('queue drawer is closed while fullscreen', full.drawerHidden === true);
  check('lyrics pane hidden while the queue tab is active', full.lyricsHidden === true);
  // lyrics tab: T1 carries an lrc_path — synced LRC renders as lines
  await run(`document.getElementById('p-tab-lyrics').click();`);
  await new Promise(r => setTimeout(r, 400));
  const lyr = await run(`({
    shown: !document.getElementById('p-full-lyrics').hidden,
    queueHidden: document.getElementById('p-full-queue').hidden,
    lines: [...document.querySelectorAll('#p-full-lyrics-lines .lyr-line')].map(l => l.textContent),
    syncClass: !!document.querySelector('#p-full-lyrics-lines .lyr-line.sync'),
  })`);
  check('lyrics tab replaces the queue pane', lyr.shown === true && lyr.queueHidden === true);
  check('synced .lrc renders its lines', JSON.stringify(lyr.lines) === JSON.stringify(['First line', 'Second line', 'Third line']),
    JSON.stringify(lyr.lines));
  check('synced lines carry the sync class', lyr.syncClass === true);
  // Escape closes the fullscreen view first
  await run(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));`);
  const fullClosed = await run(`({
    open: document.body.dataset.pfull === '1',
  })`);
  check('Escape closes the fullscreen view', fullClosed.open === false);

  // -- visualizer: fullscreen left pane mounts the canvas, click cycles --
  await run(`document.getElementById('p-np').click();`);
  await new Promise(r => setTimeout(r, 400));
  const viz = await run(`({
    display: getComputedStyle(document.getElementById('p-viz')).display,
    title: document.getElementById('p-viz').title,
    width: document.getElementById('p-viz').width,
  })`);
  check('fullscreen mounts the visualizer canvas', viz.display === 'block' && viz.width > 0,
    `${viz.display} w=${viz.width}`);
  check('visualizer title names the active renderer', /Visualizer: /.test(viz.title), viz.title);
  const before = await run(`state.settings.visualizer || 'bars'`);
  await run(`document.getElementById('p-viz').click();`);
  const after = await run(`({ set: state.settings.visualizer, title: document.getElementById('p-viz').title })`);
  check('clicking the canvas cycles the visualizer and persists',
    before === 'bars' ? after.set === 'wave' : true, `${before} → ${after.set}`);
  await run(`document.getElementById('p-full-close').click();`);

  // -- bar click toggles fullscreen back down --
  await run(`document.getElementById('p-np').click();`);
  await new Promise(r => setTimeout(r, 250));
  const reOpen = await run(`document.body.dataset.pfull === '1'`);
  check('bar click reopens fullscreen', reOpen === true);
  await run(`document.getElementById('p-np').click();`);
  await new Promise(r => setTimeout(r, 250));
  const toggled = await run(`document.body.dataset.pfull === '1'`);
  check('clicking the bar again brings fullscreen down', toggled === false);

  // -- queue right-click menu (fullscreen right pane) --
  await run(`document.getElementById('p-np').click();`);
  await new Promise(r => setTimeout(r, 250));
  await run(`document.querySelectorAll('#p-full-queue .qv-row')[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 200 }));`);
  await new Promise(r => setTimeout(r, 150));
  const menu = await run(`({
    exists: !!document.querySelector('.qv-menu'),
    items: [...document.querySelectorAll('.qv-menu .qv-menuitem')].map(b => b.textContent),
  })`);
  check('right-click on a queue row opens the context menu', menu.exists === true && menu.items.length === 3,
    JSON.stringify(menu.items));
  await run(`[...document.querySelectorAll('.qv-menu .qv-menuitem')][0].click();`); // Open album
  await new Promise(r => setTimeout(r, 300));
  const toAlbum = await run(`({
    albumView: document.getElementById('pview-album').classList.contains('active'),
    fullClosed: document.body.dataset.pfull === '1',
  })`);
  check('context "Open album" navigates and leaves fullscreen',
    toAlbum.albumView === true && toAlbum.fullClosed === false);
  await run(`document.getElementById('p-np').click();`);
  await new Promise(r => setTimeout(r, 250));
  await run(`document.querySelectorAll('#p-full-queue .qv-row')[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 200 }));`);
  await run(`[...document.querySelectorAll('.qv-menu .qv-menuitem')][1].click();`); // Open artist
  await new Promise(r => setTimeout(r, 300));
  const toArtist = await run(`document.getElementById('pview-artist').classList.contains('active')`);
  check('context "Open artist" navigates to the artist page', toArtist === true);
  await run(`document.getElementById('p-np').click();`);
  await new Promise(r => setTimeout(r, 250));
  await run(`document.querySelectorAll('#p-full-queue .qv-row')[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 200 }));`);
  await run(`[...document.querySelectorAll('.qv-menu .qv-menuitem')][2].click();`); // Remove from queue
  await new Promise(r => setTimeout(r, 300));
  const afterRemove = await run(`playerEngine.snapshot().queue.items.length`);
  check('context "Remove from queue" removes the row', afterRemove === 2, `${afterRemove}`);

  // -- clickable credits on the collapsed bar --
  await run(`pshow('home');`);
  await run(`playerEngine.play(state.artists[0].albums[0].tracks.map(t => ({ path: t.path, title: t.title, artist: t.artist, album: t.album, duration: t.duration })), 0);`);
  await new Promise(r => setTimeout(r, 500));
  const barArt = await run(`({
    hasSrc: !!document.getElementById('p-np-art').src,
    artShown: !document.getElementById('p-np-art').hidden,
    phHidden: document.getElementById('p-np-artph').hidden,
  })`);
  check('bar art loads from the album (placeholder yields)', barArt.hasSrc && barArt.artShown && barArt.phHidden,
    `src=${barArt.hasSrc} art=${barArt.artShown} ph=${barArt.phHidden}`);
  await run(`[...document.querySelectorAll('#p-np-sub .np-link')][0].click();`); // artist
  await new Promise(r => setTimeout(r, 250));
  const credArtist = await run(`document.getElementById('pview-artist').classList.contains('active')`);
  check('clicking the bar artist credit opens the artist page', credArtist === true);
  await run(`pshow('home');`);
  await run(`[...document.querySelectorAll('#p-np-sub .np-link')][1].click();`); // album
  await new Promise(r => setTimeout(r, 250));
  const credAlbum = await run(`document.getElementById('pview-album').classList.contains('active')`);
  check('clicking the bar album credit opens the album page', credAlbum === true);

  // -- clickable credits in the fullscreen main pane --
  await run(`document.getElementById('p-np').click();`);
  await new Promise(r => setTimeout(r, 250));
  const fullCredCount = await run(`[...document.querySelectorAll('#p-full-sub .np-link')].length`);
  check('fullscreen credits are clickable links', fullCredCount === 2, `${fullCredCount}`);
  await run(`[...document.querySelectorAll('#p-full-sub .np-link')][0].click();`); // artist
  await new Promise(r => setTimeout(r, 250));
  const fullCred = await run(`({
    artist: document.getElementById('pview-artist').classList.contains('active'),
    closed: document.body.dataset.pfull === '1',
  })`);
  check('fullscreen artist credit opens the artist page (closes fullscreen)',
    fullCred.artist === true && fullCred.closed === false);

  // -- library card right-click menus (artists view) --
  await run(`playerEngine.stop(); pshow('artists');`);
  await new Promise(r => setTimeout(r, 300));
  await run(`document.querySelector('#p-artists .p-card').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 150, clientY: 150 }));`);
  await new Promise(r => setTimeout(r, 150));
  const cardMenu = await run(`[...document.querySelectorAll('.qv-menu .qv-menuitem')].map(b => b.textContent)`);
  check('artist card right-click offers the expected actions',
    JSON.stringify(cardMenu) === JSON.stringify(['Play catalogue', 'Shuffle', 'Add to queue', 'Add to playlist…']),
    JSON.stringify(cardMenu));
  await run(`[...document.querySelectorAll('.qv-menu .qv-menuitem')][2].click();`); // Add to queue
  await new Promise(r => setTimeout(r, 300));
  const qAfterCard = await run(`playerEngine.snapshot().queue.items.length`);
  check('artist "Add to queue" appends the whole catalogue', qAfterCard === 3, `${qAfterCard}`);
  await run(`playerEngine.stop();`);
  // album card: shuffle
  await run(`pshow('albums');`);
  await new Promise(r => setTimeout(r, 250));
  await run(`document.querySelector('#p-albums .p-card').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 150, clientY: 150 }));`);
  await new Promise(r => setTimeout(r, 150));
  const albumMenu = await run(`[...document.querySelectorAll('.qv-menu .qv-menuitem')].map(b => b.textContent)`);
  check('album card right-click offers the expected actions',
    JSON.stringify(albumMenu) === JSON.stringify(['Play', 'Shuffle', 'Add to queue', 'Add to playlist…', 'Open artist']),
    JSON.stringify(albumMenu));
  await run(`[...document.querySelectorAll('.qv-menu .qv-menuitem')][1].click();`); // Shuffle
  await new Promise(r => setTimeout(r, 300));
  const shuffled = await run(`({ len: playerEngine.snapshot().queue.items.length, sh: playerEngine.snapshot().queue.shuffle })`);
  check('album "Shuffle" plays the album shuffled', shuffled.len === 3 && shuffled.sh === true,
    `len=${shuffled.len} sh=${shuffled.sh}`);
  await run(`playerEngine.stop();`);
  // album card: Add to playlist… (create-new via the picker modal)
  await run(`pshow('albums');`);
  await run(`document.querySelector('#p-albums .p-card').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 150, clientY: 150 }));`);
  await run(`[...document.querySelectorAll('.qv-menu .qv-menuitem')][3].click();`); // Add to playlist…
  await new Promise(r => setTimeout(r, 400));
  const picker = await run(`({
    open: !!document.querySelector('.modal'),
    sel: !!document.querySelector('.modal #m-pl'),
    input: !!document.querySelector('.modal #m-pl-new'),
  })`);
  check('album "Add to playlist…" opens the picker modal', picker.open && picker.sel && picker.input);
  await run(`document.querySelector('.modal #m-pl-new').value = 'Card Mix';`);
  await run(`document.querySelector('.modal #m-pl-ok').click();`);
  await new Promise(r => setTimeout(r, 500));
  const plCheck = await run(`api('playlists:list', state.root).then(l => l.find(p => p.name === 'Card Mix'))`);
  check('playlist picker created a playlist with the album\'s tracks',
    plCheck && plCheck.tracks.length === 3, plCheck ? `${plCheck.tracks.length} tracks` : 'missing');

  // -- popout right-click navigates the main window --
  await run(`pPlayAlbum(allAlbums()[0], 0);`); // the popout needs queue rows
  await new Promise(r => setTimeout(r, 300));
  await run(`document.getElementById('p-queue-pop').click();`);
  await new Promise(r => setTimeout(r, 700));
  if (popoutWin) {
    await popoutWin.webContents.executeJavaScript(
      `document.querySelectorAll('#qo-list .qv-row')[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 100, clientY: 100 }));`, true);
    await new Promise(r => setTimeout(r, 200));
    const pmenu = await popoutWin.webContents.executeJavaScript(
      `[...document.querySelectorAll('.qv-menu .qv-menuitem')].map(b => b.textContent)`, true);
    check('popout queue rows have the context menu', pmenu.length === 3, JSON.stringify(pmenu));
    await popoutWin.webContents.executeJavaScript(
      `[...document.querySelectorAll('.qv-menu .qv-menuitem')][0].click();`, true);
    await new Promise(r => setTimeout(r, 500));
    const afterPop = await run(`({
      mode: document.body.dataset.mode,
      album: document.getElementById('pview-album').classList.contains('active'),
    })`);
    check('popout "Open album" navigates the main window',
      afterPop.mode === 'player' && afterPop.album === true);
    await popoutWin.webContents.executeJavaScript(`document.getElementById('qo-reattach').click();`, true);
    await new Promise(r => setTimeout(r, 500));
  }

  const realErrors = errors.filter(m => !/autoplay|AudioContext|not-allowed|play\(\) failed/i.test(m));
  check('no console errors', realErrors.length === 0, realErrors.slice(0, 3).join(' | '));

  console.log(`\nspike: ${ok} passed, ${fail} failed`);
  app.exit(fail ? 1 : 0);
}).catch((e) => { console.error(e); app.exit(1); });
