'use strict';
// Backend worker entry: runs the pure-Node backend off the Electron main
// thread. Main forwards already-validated IPC calls here ({id, channel,
// args}) and awaits the reply ({id, ok, result|error}). Results must be
// structured-cloneable — channels that produce binary data convert to
// base64 before replying, exactly like the old main-process handlers.
const { parentPort } = require('worker_threads');
const backend = require('./backend');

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

const handlers = {
  'library:scan': (root) => backend.library.scanLibrary(root),
  'library:signature': (root) => backend.library.folderSignature(root),
  'library:loadCache': (root) => backend.library.loadLibraryCache(root),
  'library:saveCache': (root, artists, sig) => backend.library.saveLibraryCache(root, artists, sig),
  'library:reloadTrack': (trackPath) => backend.library.reloadTrackTags(trackPath),

  'tags:read': (p) => backend.tags.readInfo(p),
  'tags:write': (p, changes) => backend.tags.writeTags(p, changes),
  'tags:validate': (key, values) => backend.tags.validateField(key, values),
  'tags:plan': (targets, changes) => backend.tags.planChanges(targets, changes),
  'tags:parsePaste': (text) => backend.tags.parsePasteBlock(text),
  'tags:backup': (paths, root) => backend.tags.backupFiles(paths, root),
  'tags:restore': (paths, root, session) => backend.tags.restoreFiles(paths, root, session),
  'tags:sessions': () => backend.tags.backupSessions(),
  'tags:readManifest': (s) => backend.tags.readManifest(s),
  'tags:browser': () => backend.tags.backupBrowse(),
  'tags:writeLyrics': (p, text, synced) => backend.tags.writeLyrics(p, text, synced),
  'tags:setPictureType': (p, t, i) => backend.tags.setPictureType(p, t, i),

  'lyrics:fetch': (meta, allowScraping) => backend.lyrics.fetchLyricsText(meta, allowScraping),
  'lyrics:lrcPath': (p) => backend.library.lrcPathFor(p),
  'lyrics:readLrc': (p) => backend.lyrics.readLrc(p),
  'lyrics:writeLrc': (p, text) => backend.lyrics.writeLrc(p, text),
  'lyrics:isSynced': (t) => backend.lyrics.isSynced(t),
  'lyrics:toPlain': (t) => backend.lyrics.toPlain(t),
  'lyrics:markInstr': (t, a) => backend.lyrics.markInstrumental(t, a),
  'lyrics:unmarkInstr': (t, a) => backend.lyrics.unmarkInstrumental(t, a),
  'lyrics:isInstr': (t, a) => backend.lyrics.isInstrumental(t, a),
  'lyrics:embeddedInfo': (p) => backend.lyrics.embeddedLyricsInfo(p),
  'lyrics:planExport': (p) => backend.lyrics.planEmbeddedExport(p),
  'lyrics:exportFromTags': (p, overwrite) => backend.lyrics.exportEmbeddedToLrc(p, { overwrite: !!overwrite }),

  'art:fetchAlbum': (folder, artist, album, overwrite, onlySource) => backend.art.fetchAlbumArt(folder, artist, album, overwrite, 600, onlySource || null),
  'art:fetchArtist': (folder, artist, overwrite) => backend.art.fetchArtistArt(folder, artist, overwrite),
  'art:albumChoices': (artist, album) => backend.art.albumArtChoices(artist, album)
    .then(list => list.map(c => ({ source: c.source, dataB64: c.data.toString('base64'), mime: sniffMime(c.data) }))),
  'art:artistChoices': (artist) => backend.art.artistArtChoices(artist)
    .then(list => list.map(c => ({ source: c.source, dataB64: c.data.toString('base64'), mime: sniffMime(c.data) }))),
  'art:writeFile': (folder, dataB64, base) => backend.art.writeArtFile(folder, Buffer.from(dataB64, 'base64'), base),
  'art:extract': (p) => backend.art.extractEmbeddedArt(p)
    .then(r => r ? { data: r.data.toString('base64'), mime: r.mime } : null),
  'art:embed': (p, dataB64) => backend.art.embedArt(p, Buffer.from(dataB64, 'base64')),
  'art:validate': (dataB64) => backend.art.validateImageBytes(Buffer.from(dataB64, 'base64')),

  'coverfix:scan': (pathsIn, emit) => backend.coverfix.scanEmbeds(pathsIn, { emit }),
  'coverfix:fix': (items, root, emit) => backend.coverfix.fixEmbeds(items, root, { emit }),

  'duplicates:scan': (artists, root, emit) => backend.duplicates.scanDuplicates(artists, root, { emit }),

  'sources:ids': (cat) => backend.sources.sourceIds(cat),
  'sources:resolve': (cat) => backend.sources.resolveSources(cat),
  'sources:label': (id) => backend.sources.labelFor(id),
  'sources:catalog': () => backend.sources.catalog(),

  'mb:albumMeta': (artist, album) => backend.mb.fetchAlbumMetadata(artist, album),
  'mb:search': (artist, album, limit) => backend.mb.searchReleases(artist, album, limit),
  'mb:release': (id) => backend.mb.fetchReleaseById(id),
  'mb:remember': (artist, album, id) => backend.mb.rememberMapping(artist, album, id),

  'repair:scanFile': (p) => backend.repair.scanFile(p),
  'repair:repairFile': (p) => backend.repair.repairFile(p),
  // Already off the main thread here — no nested worker needed. Both batch
  // channels stream {done,total} per file; main forwards it as
  // repair:progress so the GUI can show live status like flaccheck.
  'repair:scanPaths': (paths, emit) => backend.repair.scanPaths(paths, (done, total) => emit({ done, total })),
  'repair:repairPaths': (paths, emit) => backend.repair.repairPaths(paths, (done, total) => emit({ done, total })),

  'flaccheck:probe': (p, opts) => backend.flaccheck.probe(p, opts),
  'flaccheck:checkPaths': (paths, opts, emit) => backend.flaccheck.checkPaths(paths, {
    ...opts,
    onReport: (summary, rep, n, total) => {
      try {
        emit({ done: n, total, path: rep.path, status: rep.status,
          container_label: rep.container_label, codec_label: rep.codec_label,
          is_lossy: !!rep.is_lossy, needs_remux: !!rep.needs_remux });
      } catch {}
    },
  }),
  'flaccheck:spectrogram': (p, dur, markHz) => backend.flaccheck.renderSpectrogram(p, dur, 720, 360, markHz || 0)
    .then(b => b ? b.toString('base64') : null),
  // Settings reset: deletes every flaccheck_cache-*.json (no paths).
  'flaccheck:resetCache': () => backend.flaccache.resetCheckCaches(),
  'http:resetCache': () => backend.http.resetHttpCache(),

  'calibrate:run': (dirs, emit) => backend.calibrate.calibrate(dirs, (done, total, note) => emit({ done, total, note })),
  'calibrate:judge': (dir, emit) => backend.calibrate.judgeFolder(dir, (done, total, note) => emit({ done, total, note })),
  'calibrate:learn': (dir, labels) => backend.calibrate.learnFromCorrections(dir, labels),
  'calibrate:profile': () => backend.flaccheck.activeSpectralProfile(),
  'calibrate:save': (suggestion, stats) => backend.calibrate.saveLearned(suggestion, stats),
  'calibrate:reset': () => backend.calibrate.resetLearned(),

  // Self-calibration material generation (trainmat): known-good FLACs in,
  // labeled good/fake mix out; blind judge + manifest self-correction.
  'trainmat:generate': (sourcePaths, outDir, opts, emit) =>
    backend.trainmat.generateTrainingMaterial(sourcePaths, outDir, opts, { emit }),
  'trainmat:autoLearn': (dir, emit) =>
    backend.trainmat.autoLearnFromMaterial(dir, (done, total, note) => emit({ done, total, note })),
  'trainmat:readManifest': (dir) => backend.trainmat.readTrainingManifest(dir),

  'remux:plan': (p, opts) => backend.remux.planRemux(p, opts),
  'remux:run': (plan, opts) => backend.remux.runRemux(plan, opts),
  'remux:adopt': (source, candidate, opts) => backend.remux.adoptRemux(source, candidate, opts),
  'remux:discard': (source, candidate) => backend.remux.discardRemux(source, candidate),

  'changes:draft': (logPath, libRoot) => backend.changes.draftChanges(logPath, libRoot),
  'changes:append': (logPath, draft) => backend.changes.appendDraft(logPath, draft),

  'rename:plan': (pathsIn, template) => backend.rename.planRenames(pathsIn, template),
  'rename:apply': (plans, root) => backend.rename.applyRenames(plans, root),
  'rename:sessions': () => backend.rename.undoSessions(),
  'rename:undo': (ts, root) => backend.rename.undoRenames(ts, root),

  'issues:compute': (root, artists) => {
    const issues = backend.issues.computeIssues(root, artists);
    return backend.issues.saveIssues(root, issues);
  },
  'issues:get': (root) => backend.issues.loadIssues(root),

  // CSV/TXT exports (C21): pure string builders over the model / the
  // persisted issue lists; the write itself is main-side behind a
  // dialog-path trust rule.
  'export:issues': (root, format) => {
    const issues = backend.issues.loadIssues(root);
    if (!issues) throw new Error('no issue list for this root — recalculate first');
    return format === 'txt' ? backend.export.issuesTxt(issues.issues) : backend.export.issuesCsv(issues.issues);
  },
  'export:tracklist': (artists, format, scope) => {
    return format === 'txt'
      ? backend.export.tracklistTxt(artists, scope)
      : backend.export.tracklistCsv(artists, scope);
  },

  // Generic job runner (C11). jobs:demo is the bridge test channel — it
  // paces runItems() so cancel semantics can be exercised end-to-end.
  'jobs:demo': async (items, token, emit) => {
    const job = backend.jobs.createJob(token);
    try {
      const r = await backend.jobs.runItems(items, async (n) => {
        for (let i = 0; i < 6; i++) {
          backend.jobs.checkCancelled(job);
          await backend.jobs.sleep(20);
        }
        return n * 2;
      }, { job, emit: (p) => emit({ ...p, token }), onItem: (n) => n });
      return r;
    } finally { backend.jobs.releaseJob(job); }
  },
};

// Control messages (no reply): cancel a running long-job token (C11).
function handleControl(msg) {
  if (msg && msg.control === 'cancel') backend.jobs.cancelJob(msg.token);
}

parentPort.on('message', async (msg) => {
  if (msg && msg.control) { handleControl(msg); return; }
  const { id, channel, args } = msg || {};
  const fn = handlers[channel];
  if (!fn) {
    parentPort.postMessage({ id, ok: false, error: `unknown channel ${channel}` });
    return;
  }
  // emit(progress) lets a long-running handler stream progress updates to
  // main (which forwards them to the window) ahead of the final reply; the
  // channel tag tells main which event to route them to.
  const emit = (progress) => { try { parentPort.postMessage({ id, channel, progress }); } catch {} };
  try {
    const result = await fn(...(args || []), emit);
    parentPort.postMessage({ id, ok: true, result });
  } catch (err) {
    parentPort.postMessage({ id, ok: false, error: String((err && err.message) || err) });
  }
});
