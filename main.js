const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const { Worker } = require('worker_threads');
const path = require('path');
const fs = require('fs');

const backend = require('./src/backend');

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

let mainWindow = null;

// ---- IPC trust boundary ----
// The renderer is treated as untrusted: file-access channels only accept
// paths inside the opened library root, plus paths main itself handed out
// via native dialogs. Everything else is rejected.
const { setLibraryRoot, underRoot, requireUnderRoot, rememberDialogPath, isDialogPath } = require('./src/trust');

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: 'Albuman',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  if (process.argv.includes('--dev')) mainWindow.webContents.openDevTools();
  // The window loads one local file and never navigates; anything else
  // (dragged links, window.open) is denied outright.
  mainWindow.webContents.on('will-navigate', (e) => e.preventDefault());
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.on('closed', () => { mainWindow = null; });
}

app.whenReady().then(() => {
  backend.util.setupLogging();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// ---- generic invoke helper: run backend fn off the UI thread (main is already async) ----
function handle(channel, fn) {
  ipcMain.handle(channel, async (_evt, ...args) => {
    try {
      const result = await fn(...args);
      return { ok: true, result };
    } catch (err) {
      backend.util.log('Albuman', 'warn', `${channel}: ${err && err.message ? err.message : err}`);
      return { ok: false, error: String((err && err.message) || err) };
    }
  });
}

handle('library:scan', (root) => { setLibraryRoot(root); return backend.library.scanLibrary(root); });
handle('library:signature', (root) => backend.library.folderSignature(root));
handle('library:loadCache', (root) => { setLibraryRoot(root); return backend.library.loadLibraryCache(root); });
handle('library:saveCache', (root, artists, sig) => { setLibraryRoot(root); return backend.library.saveLibraryCache(root, artists, sig); });
handle('library:reloadTrack', (trackPath) => backend.library.reloadTrackTags(trackPath));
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
  backend.util.log('Albuman.Library', 'info', `renamed artist ${oldFolder} -> ${dest}`);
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

handle('tags:read', (p) => backend.tags.readInfo(p));
handle('tags:write', (p, changes) => backend.tags.writeTags(p, changes));
handle('tags:validate', (key, values) => backend.tags.validateField(key, values));
handle('tags:plan', (targets, changes) => backend.tags.planChanges(targets, changes));
handle('tags:parsePaste', (text) => backend.tags.parsePasteBlock(text));
handle('tags:backup', (paths, root) => backend.tags.backupFiles(paths, root));
handle('tags:restore', (paths, root, session) => backend.tags.restoreFiles(paths, root, session));
handle('tags:sessions', () => backend.tags.backupSessions());
handle('tags:readManifest', (s) => backend.tags.readManifest(s));
handle('tags:writeLyrics', (p, text, synced) => backend.tags.writeLyrics(p, text, synced));
handle('tags:setPictureType', (p, t, i) => backend.tags.setPictureType(p, t, i));

handle('lyrics:fetch', (meta, allowScraping) => backend.lyrics.fetchLyricsText(meta, allowScraping));
handle('lyrics:readLrc', (p) => backend.lyrics.readLrc(requireUnderRoot(p)));
handle('lyrics:writeLrc', (p, text) => backend.lyrics.writeLrc(requireUnderRoot(p), text));
handle('lyrics:isSynced', (t) => backend.lyrics.isSynced(t));
handle('lyrics:toPlain', (t) => backend.lyrics.toPlain(t));
handle('lyrics:markInstr', (t, a) => backend.lyrics.markInstrumental(t, a));
handle('lyrics:unmarkInstr', (t, a) => backend.lyrics.unmarkInstrumental(t, a));
handle('lyrics:isInstr', (t, a) => backend.lyrics.isInstrumental(t, a));

handle('art:fetchAlbum', (folder, artist, album, overwrite) => backend.art.fetchAlbumArt(requireUnderRoot(folder), artist, album, overwrite));
handle('art:fetchArtist', (folder, artist, overwrite) => backend.art.fetchArtistArt(requireUnderRoot(folder), artist, overwrite));
handle('art:albumChoices', (artist, album) => backend.art.albumArtChoices(artist, album).then(list => list.map(c => ({ source: c.source, dataB64: c.data.toString('base64'), mime: sniffMime(c.data) }))));
handle('art:artistChoices', (artist) => backend.art.artistArtChoices(artist).then(list => list.map(c => ({ source: c.source, dataB64: c.data.toString('base64'), mime: sniffMime(c.data) }))));
handle('art:writeFile', (folder, dataB64, base) => {
  if (base !== 'folder' && base !== 'artist') throw new Error('invalid art file name');
  return backend.art.writeArtFile(requireUnderRoot(folder), Buffer.from(dataB64, 'base64'), base);
});
handle('art:extract', (p) => backend.art.extractEmbeddedArt(p).then(r => r ? { data: r.data.toString('base64'), mime: r.mime } : null));
handle('art:embed', (p, dataB64) => backend.art.embedArt(p, Buffer.from(dataB64, 'base64')));
handle('art:validate', (dataB64) => backend.art.validateImageBytes(Buffer.from(dataB64, 'base64')));

handle('sources:ids', (cat) => backend.sources.sourceIds(cat));
handle('sources:resolve', (cat) => backend.sources.resolveSources(cat));
handle('sources:label', (id) => backend.sources.labelFor(id));

handle('settings:get', () => backend.util.loadSettings());
handle('settings:set', (obj) => { backend.util.saveSettings(obj); return true; });

handle('repair:scanFile', (p) => backend.repair.scanFile(p));
handle('repair:repairFile', (p) => backend.repair.repairFile(p));
function repairPathsInWorker(paths) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'src/backend/repair-worker.js'), {
      workerData: { paths },
    });
    worker.once('message', (message) => {
      if (message && message.ok) resolve(message.result);
      else reject(new Error((message && message.error) || 'repair worker failed'));
    });
    worker.once('error', reject);
    worker.once('exit', (code) => {
      if (code !== 0) reject(new Error(`repair worker exited with code ${code}`));
    });
  });
}
handle('repair:repairPaths', (paths) => repairPathsInWorker(paths));

handle('flaccheck:probe', (p, opts) => backend.flaccheck.probe(p, opts));
handle('flaccheck:checkPaths', (paths, opts) => backend.flaccheck.checkPaths(paths, opts));
handle('flaccheck:spectrogram', (p, dur, markHz) => backend.flaccheck.renderSpectrogram(p, dur, 720, 360, markHz || 0).then(b => b ? b.toString('base64') : null));

handle('remux:plan', (p, opts) => backend.remux.planRemux(p, opts));
handle('remux:run', (plan, opts) => backend.remux.runRemux(plan, opts));

handle('changes:draft', (logPath, libRoot) => backend.changes.draftChanges(requireUnderRoot(logPath), libRoot));
handle('changes:append', (logPath, draft) => backend.changes.appendDraft(requireUnderRoot(logPath), draft));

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
