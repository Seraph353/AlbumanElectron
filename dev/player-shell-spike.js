'use strict';
/* Player-shell spike (not committed as a test): boots the real renderer
   (index.html + all scripts) in a hidden window with an empty config dir,
   switches to the player shell and back, and fails on any console error
   or broken element. Usage: electron dev/player-shell-spike.js */
process.env.XDG_CONFIG_HOME = '/tmp/albuman-spike-config-' + process.pid;

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
try { fs.rmSync(process.env.XDG_CONFIG_HOME, { recursive: true, force: true }); fs.mkdirSync(process.env.XDG_CONFIG_HOME, { recursive: true }); } catch {}

let ok = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { ok++; console.log(`  ✔ ${name}${extra ? ' — ' + extra : ''}`); }
  else { fail++; console.error(`  ✘ ${name}${extra ? ' — ' + extra : ''}`); }
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, nodeIntegration: false, preload: require('path').join(__dirname, '..', 'preload.js') } });
  const errors = [];
  win.webContents.on('console-message', (e) => {
    if (e.level === 'error') errors.push(e.message);
  });
  await win.loadFile(require('path').join(__dirname, '..', 'renderer', 'index.html'));
  await new Promise(r => setTimeout(r, 1200));

  const run = (code) => win.webContents.executeJavaScript(code, true);

  const basics = await run(`({
    scriptsLoaded: typeof playerEngine !== 'undefined' && typeof playerEngine.snapshot === 'function'
      && typeof AlbumanQueue !== 'undefined' && typeof setMode === 'function',
    mode: document.body.dataset.mode,
    managerVisible: !!document.getElementById('app'),
    playerShell: !!document.getElementById('player-shell'),
    playerHidden: document.getElementById('player-shell').hidden,
    navCount: document.querySelectorAll('.pnav').length,
    queueside: !!document.getElementById('queueside'),
  })`);
  check('scripts loaded (queue model, engine, renderer, player-ui)', basics.scriptsLoaded);
  check('starts in manager mode by default', basics.mode === 'manager', `mode=${basics.mode}`);
  check('both shells exist in the DOM', basics.playerShell && basics.managerVisible && basics.queueside);
  check('player shell hidden in manager mode', basics.playerHidden === true);
  check('player nav buttons wired (5 views)', basics.navCount === 5, `${basics.navCount}`);

  const toPlayer = await run(`
    setMode('player');
    ({
      mode: document.body.dataset.mode,
      appHidden: getComputedStyle(document.getElementById('app')).display === 'none',
      shellVisible: !document.getElementById('player-shell').hidden,
      homeActive: document.getElementById('pview-home').classList.contains('active'),
      hint: document.getElementById('p-home-artists').textContent.includes('Open a library'),
      rootLabel: document.getElementById('p-root-label').textContent,
    })`);
  check('switches to player mode', toPlayer.mode === 'player');
  check('manager shell hidden in player mode', toPlayer.appHidden === true);
  check('player shell visible', toPlayer.shellVisible === true);
  check('home view is the active player view', toPlayer.homeActive);
  check('empty-library hint shows (no config in temp dir)', toPlayer.hint === true);
  check('player nav root label present', toPlayer.rootLabel === 'no library');

  const back = await run(`
    setMode('manager');
    ({
      mode: document.body.dataset.mode,
      shellHidden: document.getElementById('player-shell').hidden,
      tabsThere: document.querySelectorAll('#tabs button').length > 0,
    })`);
  check('switches back to manager mode', back.mode === 'manager' && back.shellHidden === true);
  check('manager tabs intact after round-trip', back.tabsThere);

  // queue panel + np bar paint from a synthetic session via the engine API
  const session = await run(`
    playerEngine.setRoot('/tmp/fake-root');
    playerEngine.play([{ path: '/tmp/fake-root/A/B/01.flac', title: 'T1', artist: 'Ar', album: 'Al', duration: 100 },
                       { path: '/tmp/fake-root/A/B/02.flac', title: 'T2', artist: 'Ar', album: 'Al', duration: 100 }], 0);
    new Promise(res => setTimeout(() => {
      const s = playerEngine.snapshot();
      res({
        hasSession: s.hasSession,
        queueLen: s.queue.items.length,
        pos: s.queue.pos,
        npHidden: document.getElementById('p-np').hidden,
        npTitle: document.getElementById('p-np-title').textContent,
        queueSideVisible: !document.getElementById('queueside').hidden,
        managerSideTitle: document.getElementById('qs-title').textContent,
      });
    }, 300));
  `);
  check('engine session starts (synthetic paths)', session.hasSession && session.queueLen === 2 && session.pos === 0);
  check('now-playing bar appears in player shell', session.npHidden === false, session.npTitle);
  check('manager view-only sidebar appears', session.queueSideVisible === true && session.managerSideTitle === 'T1');
  // mode separation: manager shell has no enqueue buttons at all
  const noEnqueue = await run(`
    ({
      noPlayBtn: !document.getElementById('btn-album-play'),
      noMiniBar: !document.getElementById('playerbar'),
      sidebarReadOnly: !document.getElementById('queueside').querySelector('button[title="Play/Pause"]'),
    })`);
  check('manager shell has no enqueue/transport controls', noEnqueue.noPlayBtn && noEnqueue.noMiniBar && noEnqueue.sidebarReadOnly);

  const realErrors = errors.filter(m => !/autoplay|AudioContext|not-allowed|play\(\) failed/i.test(m));
  check('no console errors', realErrors.length === 0, realErrors.slice(0, 3).join(' | '));

  console.log(`\nspike: ${ok} passed, ${fail} failed`);
  app.exit(fail ? 1 : 0);
}).catch((e) => { console.error(e); app.exit(1); });
