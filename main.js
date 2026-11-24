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

handle('library:scan', (root) => backend.library.scanLibrary(root));
handle('library:signature', (root) => backend.library.folderSignature(root));
handle('library:loadCache', (root) => backend.library.loadLibraryCache(root));
handle('library:saveCache', (root, artists, sig) => backend.library.saveLibraryCache(root, artists, sig));
handle('library:reloadTrack', (trackPath) => backend.library.reloadTrackTags(trackPath));
handle('library:renameArtist', (oldFolder, newName) => {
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

handle('fs:deleteFile', (filePath) => {
  const p = String(filePath || '');
  if (!p) throw new Error('no path');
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
handle('lyrics:readLrc', (p) => backend.lyrics.readLrc(p));
handle('lyrics:writeLrc', (p, text) => backend.lyrics.writeLrc(p, text));
handle('lyrics:isSynced', (t) => backend.lyrics.isSynced(t));
handle('lyrics:toPlain', (t) => backend.lyrics.toPlain(t));
handle('lyrics:markInstr', (t, a) => backend.lyrics.markInstrumental(t, a));
handle('lyrics:unmarkInstr', (t, a) => backend.lyrics.unmarkInstrumental(t, a));
handle('lyrics:isInstr', (t, a) => backend.lyrics.isInstrumental(t, a));

handle('art:fetchAlbum', (folder, artist, album, overwrite) => backend.art.fetchAlbumArt(folder, artist, album, overwrite));
handle('art:fetchArtist', (folder, artist, overwrite) => backend.art.fetchArtistArt(folder, artist, overwrite));
handle('art:albumChoices', (artist, album) => backend.art.albumArtChoices(artist, album).then(list => list.map(c => ({ source: c.source, dataB64: c.data.toString('base64'), mime: sniffMime(c.data) }))));
handle('art:artistChoices', (artist) => backend.art.artistArtChoices(artist).then(list => list.map(c => ({ source: c.source, dataB64: c.data.toString('base64'), mime: sniffMime(c.data) }))));
handle('art:writeFile', (folder, dataB64, base) => backend.art.writeArtFile(folder, Buffer.from(dataB64, 'base64'), base));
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

handle('changes:draft', (logPath, libRoot) => backend.changes.draftChanges(logPath, libRoot));
handle('changes:append', (logPath, draft) => backend.changes.appendDraft(logPath, draft));

// ---- native dialogs (kept in main so renderer stays sandboxed) ----
// NOTE: all channels must return { ok:true, result } via handle() — the
// renderer unwraps that shape. Raw ipcMain.handle returns broke image
// loading (fs:readImageB64) and folder dialogs.
function sniffMime(buf) {
  try {
    if (!buf || buf.length < 4) return 'image/jpeg';
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif';
    if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  } catch {}
  return 'image/jpeg';
}
handle('dialog:openFolder', async () => {
  const r = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] });
  if (r.canceled || !r.filePaths.length) return null;
  return r.filePaths[0];
});
handle('dialog:openImage', async () => {
  const r = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile'],
    filters: [{ name: 'Images', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif'] }],
  });
  if (r.canceled || !r.filePaths.length) return null;
  return r.filePaths[0];
});
handle('dialog:openFile', async () => {
  const r = await dialog.showOpenDialog(mainWindow, { properties: ['openFile'] });
  if (r.canceled || !r.filePaths.length) return null;
  return r.filePaths[0];
});
handle('shell:open', async (target) => { await shell.openPath(target); return true; });
handle('shell:openExternal', async (url) => { await shell.openExternal(url); return true; });
handle('fs:readImageB64', async (p) => {
  const buf = fs.readFileSync(p);
  return { b64: buf.toString('base64'), mime: sniffMime(buf) };
});
