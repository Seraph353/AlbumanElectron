const { app, BrowserWindow, ipcMain, dialog, shell, protocol, nativeTheme } = require('electron');
const { Worker } = require('worker_threads');
const path = require('path');
const fs = require('fs');
const { Readable } = require('stream');

const util = require('./src/backend/util');
const updates = require('./src/updates');
const media = require('./src/media-protocol');

// Software-rendering fallback for Mesa/radv systems where Electron's GPU
// process exits (viz_main_impl / shared_image errors). Must run before
// app.whenReady(). Env vars let users opt back into hardware GL:
//   ALBUMAN_GPU=1 npm start
if (!process.env.ALBUMAN_GPU) {
  try {
    app.disableHardwareAcceleration();
    app.commandLine.appendSwitch('disable-gpu');
    app.commandLine.appendSwitch('disable-gpu-sandbox');
    app.commandLine.appendSwitch('use-angle', 'swiftshader');
    app.commandLine.appendSwitch('enable-unsafe-swiftshader');
    app.commandLine.appendSwitch('in-process-gpu');
  } catch {}
}

// Playback streaming (media player, Phase 1): the renderer never gets
// disk-wide media access — every albuman-media:// URL is resolved in main
// against the trust boundary (inside the opened library root) and a
// Chromium-decodable extension allowlist. standard+secure+corsEnabled
// keeps the scheme same-origin-capable so a Web Audio MediaElementSource
// can attach to it (otherwise the analyser sees silence). Must run
// before app ready.
protocol.registerSchemesAsPrivileged([
  {
    scheme: media.SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true },
  },
]);

let mainWindow = null;

// ---- IPC trust boundary ----
// The renderer is treated as untrusted: file-access channels only accept
// paths inside the opened library root, plus paths main itself handed out
// via native dialogs. Everything else is rejected.
const { setLibraryRoot, underRoot, requireUnderRoot, rememberDialogPath, isDialogPath } = require('./src/trust');

// Launch flash (T2): the window paints the OS default (white) until the
// first CSS paint, and applyTheme only runs after the async settings
// IPC — so light/paper users saw a flash at launch. Main reads
// settings.json itself and hands each window a solid stand-in for the
// theme's --body-bg as backgroundColor (set before loadFile paints).
// paper/paper-dark use gradients in CSS; the flat --bg value
// approximates them. Kept in sync with styles.css's palettes. A
// follow-system theme resolves here too (nativeTheme — the renderer's
// matchMedia view agrees with it).
const THEME_BG = {
  dark: '#121212', light: '#f4f4f5', paper: '#f7f3e8', 'paper-dark': '#17161d',
};
function launchBackgroundColor() {
  return THEME_BG[bootThemeId()] || THEME_BG.dark;
}
// The resolved concrete palette id for boot: passed to the pages as a
// query parameter so boot-theme.js can pin [data-theme] before the
// stylesheet's first paint (otherwise the page paints the default dark
// palette and crossfades to light — the startup flash the owner saw).
function bootThemeId() {
  const s = util.loadSettings();
  let t = s.theme || 'dark';
  if (s.follow_system) {
    const dark = nativeTheme.shouldUseDarkColors;
    t = t === 'paper' ? (dark ? 'paper-dark' : 'paper') : (dark ? 'dark' : 'light');
  }
  return THEME_BG[t] ? t : 'dark';
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: 'Albuman',
    backgroundColor: launchBackgroundColor(),
    // Without this the running window falls back to a generic icon
    // (the icon ships inside the package via build.files).
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'), { query: { theme: bootThemeId() } });
  if (process.argv.includes('--dev')) mainWindow.webContents.openDevTools();
  // The window loads one local file and never navigates; anything else
  // (dragged links, window.open) is denied outright.
  mainWindow.webContents.on('will-navigate', (e) => e.preventDefault());
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // Mouse thumb buttons arrive as app commands (browser-backward /
  // browser-forward) — relay them to the renderer's player navigation
  // instead of the (denied) history navigation.
  mainWindow.on('app-command', (_e, cmd) => {
    if (cmd === 'browser-backward' || cmd === 'browser-forward') {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('ui:command', { cmd });
      }
    }
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
    // the popout is a child of the main window — make sure it dies too
    if (popoutWindow && !popoutWindow.isDestroyed()) popoutWindow.destroy();
    popoutWindow = null;
  });
}

// ---- albuman-media:// playback streaming ----
// URL shape: albuman-media://media/<fully percent-encoded absolute path>.
// The handler re-validates every request against the trust boundary
// (trust.js's underRoot — the root set by library:scan/loadCache) and the
// playable-extension allowlist, then streams the file with HTTP Range
// support so the <audio> element can seek. main decides what is playable;
// the renderer only names paths it already received from a scan.
function registerMediaProtocol() {
  protocol.handle(media.SCHEME, (request) => {
    let p;
    try {
      p = media.parseMediaUrl(request.url);
      if (!p) throw new Error('bad media url');
      media.validateMediaPath(p, underRoot);
    } catch (e) {
      util.log('Albuman.Media', 'warn', `denied ${request.url}: ${e && e.message}`);
      return new Response('forbidden', { status: 403 });
    }
    let st;
    try {
      st = fs.statSync(p);
      if (!st.isFile()) throw new Error('not a file');
    } catch {
      return new Response('not found', { status: 404 });
    }
    const size = st.size;
    let range = null;
    try {
      range = media.parseRange(request.headers.get('range'), size);
    } catch {
      return new Response(null, {
        status: 416,
        headers: { 'Content-Range': `bytes */${size}` },
      });
    }
    const start = range ? range.start : 0;
    const end = range ? range.end : size - 1;
    const headers = {
      'Content-Type': media.contentTypeFor(p),
      'Content-Length': String(end - start + 1),
      'Accept-Ranges': 'bytes',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    };
    if (range) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    const nodeStream = fs.createReadStream(p, { start, end });
    return new Response(Readable.toWeb(nodeStream), {
      status: range ? 206 : 200,
      headers,
    });
  });
}

app.whenReady().then(() => {
  util.setupLogging();
  registerMediaProtocol();
  createWindow();
  // Startup update check — packaged builds only; a short delay keeps it
  // out of the way of the first library paint. State lands on the
  // renderer via the update:state event stream (pushUpdater).
  setTimeout(startUpdateCheck, 3000);
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// ---- main-thread invoke helper ----
// For channels that must run in main itself (dialogs, shell, small fs ops
// guarded by the trust boundary). Backend work goes through handleWorker()
// below so it never blocks this thread.
function handle(channel, fn) {
  ipcMain.handle(channel, async (_evt, ...args) => {
    try {
      const result = await fn(...args);
      return { ok: true, result };
    } catch (err) {
      util.log('Albuman', 'warn', `${channel}: ${err && err.message ? err.message : err}`);
      return { ok: false, error: String((err && err.message) || err) };
    }
  });
}

// ---- backend worker bridge ----
// All backend calls (scans, tag writes, ffmpeg/flac subprocesses, network
// fetches) run in Worker threads; the main thread only brokers IPC, so the
// window stays responsive no matter how long the work takes. The pool size
// comes from the worker_threads setting (default 1 = the original single
// worker): each call goes to the least-loaded live worker, so heavy actions
// overlap. A crashed worker rejects only its own pending calls; the next
// call respawns a replacement.
let backendWorkers = []; // { worker, pending: Set<call id> }
let workerCallSeq = 0;
const pendingWorkerCalls = new Map();
// Streamed worker progress is routed per channel: the FLAC check, the
// repair scan/apply runs and the detector-training measurements each have
// their own renderer event. Any other channel's progress lands on the
// generic job:progress event (C11) tagged with its channel name.
const PROGRESS_EVENTS = {
  'flaccheck:checkPaths': 'flaccheck:progress',
  'repair:scanPaths': 'repair:progress',
  'repair:repairPaths': 'repair:progress',
  'calibrate:run': 'calibrate:progress',
  'calibrate:judge': 'calibrate:progress',
};

function desiredWorkerCount() {
  const n = Number(util.loadSettings().worker_threads);
  return Number.isFinite(n) ? Math.min(16, Math.max(1, Math.floor(n))) : 1;
}
function failWorker(entry, err) {
  if (!backendWorkers.includes(entry)) return;
  backendWorkers = backendWorkers.filter((w) => w !== entry);
  for (const id of entry.pending) {
    const p = pendingWorkerCalls.get(id);
    if (p) p.reject(err);
    pendingWorkerCalls.delete(id);
  }
  entry.pending.clear();
}
function spawnBackendWorker() {
  const entry = { worker: new Worker(path.join(__dirname, 'src', 'backend-worker.js')), pending: new Set() };
  entry.worker.on('message', (msg) => {
    // streamed progress update (same call id, final reply still pending)
    if (msg && msg.progress) {
      const ev = PROGRESS_EVENTS[msg.channel] || 'job:progress';
      if (mainWindow) {
        mainWindow.webContents.send(ev,
          ev === 'job:progress' ? { ...msg.progress, channel: msg.channel } : msg.progress);
      }
      return;
    }
    const p = pendingWorkerCalls.get(msg.id);
    if (!p) return;
    entry.pending.delete(msg.id);
    pendingWorkerCalls.delete(msg.id);
    if (msg.ok) p.resolve(msg.result);
    else p.reject(new Error(msg.error));
  });
  entry.worker.on('error', (err) => failWorker(entry, err));
  entry.worker.on('exit', () => failWorker(entry, new Error('backend worker exited')));
  return entry;
}
function backendWorkerForCall() {
  const want = desiredWorkerCount();
  while (backendWorkers.length < want) backendWorkers.push(spawnBackendWorker());
  // shrink only by retiring idle extras — busy workers finish their calls
  for (let i = backendWorkers.length - 1; i >= 0 && backendWorkers.length > want; i--) {
    const w = backendWorkers[i];
    if (!w.pending.size) {
      backendWorkers.splice(i, 1);
      try { w.worker.terminate(); } catch {}
    }
  }
  // least-loaded live worker keeps concurrent calls spreading evenly
  return backendWorkers.reduce((a, b) => (b.pending.size < a.pending.size ? b : a));
}
// prepare(...args) runs here in main (trust checks, root tracking) and
// returns the argument list to forward; it may throw to reject the call.
function handleWorker(channel, prepare) {
  ipcMain.handle(channel, async (_evt, ...args) => {
    try {
      const fwd = prepare ? prepare(...args) : args;
      const entry = backendWorkerForCall();
      const id = ++workerCallSeq;
      const result = await new Promise((resolve, reject) => {
        pendingWorkerCalls.set(id, { resolve, reject });
        entry.pending.add(id);
        entry.worker.postMessage({ id, channel, args: fwd });
      });
      return { ok: true, result };
    } catch (err) {
      util.log('Albuman', 'warn', `${channel}: ${err && err.message ? err.message : err}`);
      return { ok: false, error: String((err && err.message) || err) };
    }
  });
}

handleWorker('library:scan', (root) => { setLibraryRoot(root); return [root]; });
handleWorker('library:signature');
handleWorker('library:loadCache', (root) => { setLibraryRoot(root); return [root]; });
handleWorker('library:saveCache', (root, artists, sig) => { setLibraryRoot(root); return [root, artists, sig]; });
handleWorker('library:reloadTrack');
handle('library:renameArtist', (oldFolder, newName) => {
  requireUnderRoot(oldFolder);
  const raw = String(newName == null ? '' : newName).trim();
  const clean = raw.replace(/[\\/]/g, '').trim();
  if (!clean) throw new Error('name cannot be empty');
  if (clean === '.' || clean === '..' || clean.includes('..')) throw new Error('invalid name');
  if (/[. ]$/.test(clean)) throw new Error('name cannot end with dot or space');
  const reserved = new Set(['CON','PRN','AUX','NUL','COM1','COM2','COM3','COM4','COM5','COM6','COM7','COM8','COM9','LPT1','LPT2','LPT3','LPT4','LPT5','LPT6','LPT7','LPT8','LPT9']);
  if (reserved.has(clean.toUpperCase())) throw new Error('reserved name');
  const st = fs.statSync(String(oldFolder));
  if (!st.isDirectory()) throw new Error('artist folder not found');
  const dest = path.join(path.dirname(String(oldFolder)), clean);
  if (fs.existsSync(dest) && path.resolve(dest) !== path.resolve(String(oldFolder))) {
    throw new Error(`"${clean}" already exists`);
  }
  if (path.resolve(dest) === path.resolve(String(oldFolder))) return String(oldFolder);
  fs.renameSync(String(oldFolder), dest);
  util.log('Albuman.Library', 'info', `renamed artist ${oldFolder} -> ${dest}`);
  return dest;
});

// Sidecar/art deletion only, inside the library. The renderer uses this
// for .lrc files and folder/artist art; anything else is refused.
const DELETABLE_EXTS = new Set(['.lrc', '.jpg', '.jpeg', '.png', '.webp', '.gif']);
handle('fs:deleteFile', (filePath) => {
  const p = requireUnderRoot(filePath);
  if (!DELETABLE_EXTS.has(path.extname(p).toLowerCase())) throw new Error('refusing to delete this file type');
  try { if (fs.statSync(p).isFile()) fs.unlinkSync(p); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  return true;
});

handleWorker('tags:read');
handleWorker('tags:write');
handleWorker('tags:validate');
handleWorker('tags:plan');
handleWorker('tags:parsePaste');
handleWorker('tags:backup');
handleWorker('tags:restore');
handleWorker('tags:sessions');
handleWorker('tags:readManifest');
// Backup browser (C03): read-only over the app's own backup dir — no
// paths from the renderer, no trust rule.
handleWorker('tags:browser');
handleWorker('tags:writeLyrics');
handleWorker('tags:setPictureType');

handleWorker('lyrics:fetch');
handleWorker('lyrics:lrcPath', (p) => [requireUnderRoot(p)]);
handleWorker('lyrics:readLrc', (p) => [requireUnderRoot(p)]);
handleWorker('lyrics:writeLrc', (p, text) => [requireUnderRoot(p), text]);
handleWorker('lyrics:isSynced');
handleWorker('lyrics:toPlain');
handleWorker('lyrics:markInstr');
handleWorker('lyrics:unmarkInstr');
handleWorker('lyrics:isInstr');
// Embedded↔sidecar round-trip (C07): reads embedded lyrics and writes the
// .lrc sidecar (path always from library.lrcPathFor). All three take a
// library path — trust-checked.
handleWorker('lyrics:embeddedInfo', (p) => [requireUnderRoot(p)]);
handleWorker('lyrics:planExport', (p) => [requireUnderRoot(p)]);
handleWorker('lyrics:exportFromTags', (p, overwrite) => [requireUnderRoot(p), overwrite]);

handleWorker('art:fetchAlbum', (folder, artist, album, overwrite, onlySource) => [requireUnderRoot(folder), artist, album, overwrite, onlySource]);
handleWorker('art:fetchArtist', (folder, artist, overwrite) => [requireUnderRoot(folder), artist, overwrite]);
handleWorker('art:albumChoices');
handleWorker('art:artistChoices');
handleWorker('art:writeFile', (folder, dataB64, base) => {
  if (base !== 'folder' && base !== 'artist') throw new Error('invalid art file name');
  return [requireUnderRoot(folder), dataB64, base];
});
handleWorker('art:extract');
handleWorker('art:embed');
handleWorker('art:validate');

// Embedded cover health scan/fix (C08) — model paths, core-function
// channel like art:embed.
handleWorker('coverfix:scan');
handleWorker('coverfix:fix');

// Duplicates planner (C02): read-only report — the scan takes the
// renderer's artists model plus the opened root (no file writes exist).
handleWorker('duplicates:scan', (artists, root) => {
  if (path.resolve(String(root)) !== getLibraryRoot()) throw new Error('root is not the opened library');
  if (!Array.isArray(artists)) throw new Error('artists model required');
  return [artists, root];
});

handleWorker('sources:ids');
handleWorker('sources:resolve');
handleWorker('sources:label');
// No trust rule: the catalog is read-only and takes no paths (Q9 UI).
handleWorker('sources:catalog');

handleWorker('mb:albumMeta');
// Candidate review (C09): search/remember take no paths; the release
// detail is fetched by id. No trust rule.
handleWorker('mb:search');
handleWorker('mb:release');
handleWorker('mb:remember');

handle('settings:get', () => util.loadSettings());
// Merge-and-save: concurrent writers (last_root vs flac_root) each send
// only their own keys, so interleaved writes can no longer drop the
// other's update (B11).
handle('settings:merge', (obj) => util.mergeSettings(obj));

// Persistent playback session (queue between launches): the renderer
// sends the whole session snapshot and main validates + atomically writes
// it to the fixed player_state.json. No renderer-chosen paths (the file
// location is fixed here) — content is shape-validated in
// src/player-state.js; track paths still re-validate at play time via the
// media protocol, so a stale queue pointing outside the root simply 403s.
const playerState = require('./src/player-state');
handle('player:saveState', (state) => playerState.saveState(state));
handle('player:loadState', () => playerState.loadState());

handleWorker('repair:scanFile');
handleWorker('repair:scanPaths');
handleWorker('repair:repairFile');
handleWorker('repair:repairPaths');

handleWorker('flaccheck:probe');
handleWorker('flaccheck:checkPaths');
handleWorker('flaccheck:spectrogram');
// No trust rule: the reset takes no paths, it just deletes cache files.
handleWorker('flaccheck:resetCache');
// Shared online-lookup cache reset (C10) — no paths, no trust rule.
handleWorker('http:resetCache');

// Long-job cancellation (C11): broadcast a control message to every live
// worker; each cancels its own matching token. The job's runner stops
// after the current item (never mid-item). No paths, no trust rule.
handle('jobs:cancel', (token) => {
  for (const e of backendWorkers) {
    try { e.worker.postMessage({ control: 'cancel', token: String(token == null ? '' : token) }); } catch {}
  }
  return true;
});

// Calibration corpus folders come from native dialogs (or the library
// root); anything else is refused so the renderer can't point the worker
// at arbitrary paths. The guess & correct flow judges one such folder
// and learns from labels the user set on the judged rows.
handleWorker('calibrate:run', (dirs) => {
  const d = (dirs && typeof dirs === 'object' && !Array.isArray(dirs)) ? dirs : {};
  const ok = (p) => { if (p != null && !underRoot(p) && !isDialogPath(p)) throw new Error('path is outside the library'); return p; };
  return [{ fakes: ok(d.fakes), reals: ok(d.reals), ref: ok(d.ref) }];
});
handleWorker('calibrate:judge', (dir) => {
  if (!underRoot(dir) && !isDialogPath(dir)) throw new Error('path is outside the library');
  return [dir];
});
handleWorker('calibrate:learn', (payload) => {
  const p = (payload && typeof payload === 'object' && !Array.isArray(payload)) ? payload : {};
  if (!underRoot(p.dir) && !isDialogPath(p.dir)) throw new Error('path is outside the library');
  const labels = (p.labels && typeof p.labels === 'object' && !Array.isArray(p.labels)) ? p.labels : {};
  return [p.dir, labels];
});
handleWorker('calibrate:profile');
handleWorker('calibrate:save');
handleWorker('calibrate:reset');

// Self-calibration material generation (trainmat): source FLACs and the
// output folder must be inside the opened library or come from a native
// dialog. autoLearn writes the learned profile suggestion but never
// applies it (calibrate:save stays the only apply path).
handleWorker('trainmat:generate', (sourcePaths, outDir, opts) => {
  const ok = (p) => { if (p != null && !underRoot(p) && !isDialogPath(p)) throw new Error('path is outside the library'); return p; };
  for (const p of (sourcePaths || [])) ok(p);
  return [sourcePaths, ok(outDir), opts];
});
handleWorker('trainmat:autoLearn', (dir) => {
  if (!underRoot(dir) && !isDialogPath(dir)) throw new Error('path is outside the library');
  return [dir];
});
handleWorker('trainmat:readManifest', (dir) => {
  if (!underRoot(dir) && !isDialogPath(dir)) throw new Error('path is outside the library');
  return [dir];
});

handleWorker('remux:plan');
handleWorker('remux:run');
handleWorker('remux:adopt');
handleWorker('remux:discard');

handleWorker('changes:draft', (logPath, libRoot) => [requireUnderRoot(logPath), libRoot]);
handleWorker('changes:append', (logPath, draft) => [requireUnderRoot(logPath), draft]);

// Tag→filename rename (C01). Plans are previews (read-only). Applying
// and undoing touch arbitrary file paths inside the library, so every
// from/to is trust-checked here before it reaches the worker; the undo
// session itself is re-loaded from the on-disk log (the renderer only
// names a timestamp) and its paths are re-validated.
handleWorker('rename:plan', (pathsIn, template) => {
  for (const p of (pathsIn || [])) requireUnderRoot(p);
  return [pathsIn, template];
});
handleWorker('rename:apply', (plans, root) => {
  for (const p of (plans || [])) { requireUnderRoot(p.from); requireUnderRoot(p.to); }
  return [plans, root];
});
handleWorker('rename:sessions');

// Issue lists (C05): root must be the currently opened library; the
// artists model is renderer state mirrored back for recomputation.
const { getLibraryRoot } = require('./src/trust');
handleWorker('issues:compute', (root, artists) => {
  if (path.resolve(String(root)) !== getLibraryRoot()) throw new Error('root is not the opened library');
  if (!Array.isArray(artists)) throw new Error('artists model required');
  return [root, artists];
});
handleWorker('issues:get', (root) => {
  if (path.resolve(String(root)) !== getLibraryRoot()) throw new Error('root is not the opened library');
  return [root];
});

// Exports (C21): builders are read-only; the write goes through a
// main-side channel that only accepts paths handed out by the save
// dialog (never renderer-chosen ones).
handleWorker('export:issues', (root, format) => {
  if (path.resolve(String(root)) !== getLibraryRoot()) throw new Error('root is not the opened library');
  return [root, format];
});
handleWorker('export:tracklist', (artists, format, scope) => {
  if (!Array.isArray(artists)) throw new Error('artists model required');
  if (format !== 'csv' && format !== 'txt') throw new Error('unknown export format');
  return [artists, format, scope];
});
// Per-root playlists (phase 4): the backend module owns its file
// (playlists-<sha1(root)>.json in the config dir) — the renderer passes
// the root plus data, never a file path, so no trust rules. Track paths
// re-validate at play time via the media protocol.
handleWorker('playlists:list');
handleWorker('playlists:create');
handleWorker('playlists:delete');
handleWorker('playlists:rename');
handleWorker('playlists:setTracks');
handleWorker('playlists:m3u');

handle('dialog:saveFile', async (defaultName) => {
  const r = await dialog.showSaveDialog(mainWindow, { defaultPath: String(defaultName || 'export.txt') });
  if (r.canceled || !r.filePath) return null;
  return rememberDialogPath(r.filePath);
});
handle('export:write', (p, content) => {
  const target = path.resolve(String(p));
  if (!isDialogPath(target)) throw new Error('export path must come from the save dialog');
  if (typeof content !== 'string') throw new Error('content required');
  fs.writeFileSync(target, content, 'utf8');
  util.log('Albuman.Export', 'info', `wrote ${target}`);
  return true;
});
handleWorker('rename:undo', (ts, root) => {
  const rename = require('./src/backend/rename');
  const session = rename.findSession(ts);
  if (!session) throw new Error('no such rename session');
  for (const r of (session.renames || [])) { requireUnderRoot(r.from); requireUnderRoot(r.to); }
  return [ts, root];
});

// ---- native dialogs (kept in main so renderer stays sandboxed) ----
// NOTE: all channels must return { ok:true, result } via handle() — the
// renderer unwraps that shape. Raw ipcMain.handle returns broke image
// loading (fs:readImageB64) and folder dialogs.
function sniffMime(buf) {
  try {
    if (!buf || buf.length < 4) return null;
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif';
    if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  } catch {}
  return null;
}
handle('dialog:openFolder', async () => {
  const r = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] });
  if (r.canceled || !r.filePaths.length) return null;
  return rememberDialogPath(r.filePaths[0]);
});
handle('dialog:openImage', async () => {
  const r = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile'],
    filters: [{ name: 'Images', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif'] }],
  });
  if (r.canceled || !r.filePaths.length) return null;
  return rememberDialogPath(r.filePaths[0]);
});
handle('shell:open', async (target) => {
  const p = requireUnderRoot(target);
  if (!fs.statSync(p).isDirectory()) throw new Error('only folders inside the library can be opened');
  await shell.openPath(p);
  return true;
});
handle('shell:openExternal', async (url) => {
  const u = String(url || '');
  if (!/^https?:\/\//i.test(u)) throw new Error('only http(s) URLs can be opened');
  await shell.openExternal(u);
  return true;
});
handle('fs:readImageB64', async (p) => {
  const target = path.resolve(String(p));
  if (!underRoot(target) && !isDialogPath(target)) throw new Error('path is outside the library');
  const buf = fs.readFileSync(target);
  if (buf.length > 64 * 1024 * 1024) throw new Error('image too large');
  const mime = sniffMime(buf);
  if (!mime) throw new Error('not an image');
  return { b64: buf.toString('base64'), mime };
});

// ---- queue popout window (detachable queue, created in player mode) ----
// The main window's renderer owns the playback engine; the popout is a
// remote control surface. main relays: popout:sync (engine state, main
// window → popout) and popout:cmd (queue/transport commands, popout →
// main window renderer, which dispatches to the engine). No file paths
// are decided by the popout: it only ever reads library art paths that
// arrived inside the synced queue, and fs:readImageB64 re-checks them
// against the trust boundary like any other renderer call.
let popoutWindow = null;
handle('popout:open', () => {
  if (popoutWindow && !popoutWindow.isDestroyed()) { popoutWindow.focus(); return true; }
  popoutWindow = new BrowserWindow({
    width: 360, height: 560, minWidth: 260, minHeight: 320,
    title: 'Albuman — Queue',
    parent: mainWindow,
    show: false,
    backgroundColor: launchBackgroundColor(), // T2, same rationale
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  popoutWindow.loadFile(path.join(__dirname, 'renderer', 'queue-popout.html'), { query: { theme: bootThemeId() } });
  // Show on ready-to-show, with a did-finish-load fallback: under the
  // software-rendering path a hidden window may never emit
  // ready-to-show (the compositor produces no frame for it until it is
  // shown), which left the popout invisible forever while the drawer
  // was already hidden. The backgroundColor stand-in keeps the fallback
  // flash-free. Showing the window is what lets ready-to-show fire.
  const showPopout = () => {
    if (popoutWindow && !popoutWindow.isDestroyed() && !popoutWindow.isVisible()) {
      popoutWindow.show();
    }
  };
  popoutWindow.once('ready-to-show', showPopout);
  popoutWindow.webContents.once('did-finish-load', () => setTimeout(showPopout, 100));
  popoutWindow.on('closed', () => {
    popoutWindow = null;
    // During app quit the main window's webContents can already be
    // destroyed even though isDestroyed() is still false — guard both
    // (user-visible "Object has been destroyed" at this send).
    try {
      if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
        mainWindow.webContents.send('popout:closed', {});
      }
    } catch {}
  });
  popoutWindow.webContents.on('will-navigate', (e) => e.preventDefault());
  popoutWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  util.log('Albuman.Player', 'info', 'queue popped out');
  return true;
});
handle('popout:close', () => {
  if (popoutWindow && !popoutWindow.isDestroyed()) popoutWindow.close();
  return true;
});
handle('popout:sync', (state) => {
  if (popoutWindow && !popoutWindow.isDestroyed()) {
    popoutWindow.webContents.send('popout:state', state);
  }
  return true;
});
handle('popout:cmd', (cmd) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('popout:cmd', cmd);
  }
  return true;
});

// Persistent player state reports (renderer → main, always — not just
// when the popout is open): feeds MPRIS and could later feed other
// surfaces. Content-shape light; paths only used for MPRIS artUrl (the
// desktop client reads the file itself as the same user).
let mpris = null;
handle('player:report', (state) => {
  if (mpris) mpris.update(state);
  return true;
});

// ---- MPRIS2 (media keys / desktop player widget) ----
// Registered on the session bus; failure (no bus, no name) degrades to
// null and the app runs exactly as before. Commands map onto the same
// popout:cmd relay the popout window uses — one engine, one command path.
const mprisMod = require('./src/mpris');
try {
  mpris = mprisMod.createMpris({
    onCommand: (cmd) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('popout:cmd', cmd);
      }
    },
    onError: (e) => util.log('Albuman.MPRIS', 'warn', `bus error: ${e && e.message}`),
  });
  if (mpris) util.log('Albuman.MPRIS', 'info', 'registered on the session bus');
  else util.log('Albuman.MPRIS', 'warn', 'unavailable (no session bus) — continuing without media keys');
} catch (e) {
  util.log('Albuman.MPRIS', 'warn', `init failed: ${e && e.message}`);
}

// ---- auto-update (electron-updater) ----
// The app checks GitHub Releases at startup (packaged builds only — the
// dev tree has no app-update.yml) and downloads in the background, but
// nothing is ever installed without an explicit user choice in the
// renderer's update window: "Install and restart", "Install on exit" or
// Cancel. "Install on exit" flips autoInstallOnAppQuit (default false);
// Cancel keeps it off so a dismissed update never self-applies.
const { autoUpdater } = require('electron-updater');
const updater = {
  status: 'idle', current: null, version: null, percent: null,
  error: null, installOnQuit: false, commits: null,
};
function updaterSnapshot() {
  const { status, current, version, percent, error, installOnQuit } = updater;
  return { status, current, version, percent, error, installOnQuit };
}
function pushUpdater() {
  if (mainWindow) mainWindow.webContents.send('update:state', updaterSnapshot());
}
function updateStatus(status, extra = {}) {
  updater.status = status;
  Object.assign(updater, extra);
  util.log('Albuman.Updater', 'info', `${status}${extra.version ? ' → ' + extra.version : ''}`);
  pushUpdater();
}
autoUpdater.autoDownload = true;
autoUpdater.autoInstallOnAppQuit = false;
autoUpdater.on('checking-for-update', () => updateStatus('checking'));
autoUpdater.on('update-not-available', () => updateStatus('not-available'));
autoUpdater.on('update-available', (i) => {
  updater.commits = null; // cache is per-version
  updateStatus('available', { version: (i && i.version) || null, percent: null, error: null });
});
autoUpdater.on('download-progress', (p) => updateStatus('downloading', { percent: p && p.percent }));
autoUpdater.on('update-downloaded', () => updateStatus('downloaded', { percent: 100 }));
autoUpdater.on('error', (e) => updateStatus('error', { error: String((e && e.message) || e) }));

function startUpdateCheck() {
  updater.current = app.getVersion();
  if (!app.isPackaged || process.argv.includes('--dev')) {
    updateStatus('disabled');
    return updaterSnapshot();
  }
  if (updater.status === 'checking') return updaterSnapshot();
  autoUpdater.checkForUpdates().catch((e) => updateStatus('error', { error: String((e && e.message) || e) }));
  return updaterSnapshot();
}
// No trust rule: none of these channels takes a path; the updater picks
// its own download location and verifies the payload's sha512 itself.
handle('update:check', () => startUpdateCheck());
handle('update:commits', async () => {
  if (!updater.version) throw new Error('no update available');
  if (!updater.commits) {
    updater.commits = await updates.fetchCompare(updates.OWNER, updates.REPO, app.getVersion(), updater.version);
  }
  return { current: app.getVersion(), version: updater.version, commits: updater.commits };
});
handle('update:install', (mode) => {
  if (mode === 'now') {
    if (updater.status !== 'downloaded') throw new Error('the update is not downloaded yet');
    autoUpdater.quitAndInstall();
    return true;
  }
  if (mode === 'onQuit') {
    autoUpdater.autoInstallOnAppQuit = true;
    updater.installOnQuit = true;
    pushUpdater();
    return true;
  }
  if (mode === 'cancel') {
    autoUpdater.autoInstallOnAppQuit = false;
    updater.installOnQuit = false;
    pushUpdater();
    return true;
  }
  throw new Error('unknown mode');
});

