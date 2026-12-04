# Albuman (Electron) — Architecture

Condensed reference for this codebase: how the processes fit, how data flows,
and the invariants a change is likely to break. For the exact behavioural
specification of every backend operation see [BACKEND.md](BACKEND.md); for
user-facing setup see [README.md](../README.md).

## At a glance

A single-window Electron desktop app over a folder-based music library, plus
a standalone FLAC audit/remux CLI and a built-in media player (manager +
player shells, queue, playlists, visualizers, MPRIS). Node.js, no web
framework, no database. ~16.6k lines; `renderer/renderer.js` and
`src/backend/tags.js` are the two biggest files.

Dependencies: `music-metadata` (tag reading, ESM, loaded lazily via
`src/backend/mm.js`), `node-id3` (ID3 fallback writer),
`electron-updater` (in-app auto-update, main process only),
`@jellybrick/dbus-next` (MPRIS media-key integration; degrades silently
with no session bus). External binaries:
`ffmpeg`/`ffprobe` (non-MP3 tag writes, art conversion, remux, spectrograms,
decode verification), `flac` (optional full verification). Linux; config under
`$XDG_CONFIG_HOME/albuman`.

The app is **read-mostly**: it scans a library into memory, lets you edit
fields, and writes back through the tag abstraction — always after a
confirmation dialog and a file-copy backup.

## Process model

Three processes/threads; the split is the most important architectural fact:

```
renderer (sandboxed, untrusted)          main (broker)           backend worker
  renderer.js  DOM only                   main.js                 src/backend-worker.js
    │  window.albuman.invoke(channel)      │  trust checks          │  src/backend/*
    ├──────────── preload.js ─────────────►│  (src/trust.js)        │  all heavy work:
    │        channel allowlist only         ├──── postMessage ──────►│  scans, tag writes,
    │                                       │  {id,channel,args}     │  ffmpeg/flac spawns,
    ◄──────────── {ok, result} ─────────────┤◄── {id,ok,result} ─────┤  network fetches
```

- **Main never runs backend code.** Every `library:*`, `tags:*`, `lyrics:*`,
  `art:*`, `flaccheck:*`, `calibrate:*`, `remux:*`, `repair:*`, `changes:*`,
  `sources:*` channel is forwarded to a **pool of worker threads** via a
  pending-call map. The pool size comes from the `worker_threads` setting
  (default 1 = a single worker); each call goes to the least-loaded live
  worker so heavy actions overlap, and a crashed worker rejects only its
  own pending calls (the next call respawns it).   Only
  Electron-bound channels stay in main: dialogs, `shell:*`,
  `fs:readImageB64`, `fs:deleteFile`, `settings:*`, `library:renameArtist`,
  and the auto-updater (`update:*` — electron-updater itself is main-only;
  it takes no paths from the renderer, so no trust rule).
- **The renderer is untrusted.** `contextIsolation: true`,
  `nodeIntegration: false`, a CSP in `index.html`, navigation and popups
  denied, and a channel allowlist in `preload.js`.
- **Backend modules have no Electron imports** — they run unchanged in the
  worker, in the CLI, and in tests under plain `node`.

## IPC trust boundary

`src/trust.js` (unit-tested in `test/trust.test.js`) tracks the opened
library root (set by `library:scan`/`loadCache`/`saveCache`) and paths main
handed out via native dialogs. Main enforces, *before* forwarding:

| Channel | Rule |
|---|---|
| `fs:readImageB64` | library root or dialog paths only; image magic bytes; 64 MB cap |
| `fs:deleteFile` | library root only; `.lrc`/image extensions only |
| `art:writeFile` | base name ∈ {`folder`,`artist`}; folder in root |
| `art:fetchAlbum`/`fetchArtist`, `lyrics:lrcPath`/`readLrc`/`writeLrc`/`embeddedInfo`/`planExport`/`exportFromTags`, `changes:*`, `library:renameArtist` | path inside library root |
| `shell:open` | folders inside the library only |
| `shell:openExternal` | `http(s)` URLs only |
| `tags:*`, `art:extract`/`embed`, `flaccheck:*`, `remux:*` | unrestricted by design — core function channels that only ever receive model paths (exception: `tags:browser` takes no paths at all — read-only over the app's own backup dir) |
| `calibrate:run`/`judge`/`learn` | corpus folders from the library root or native dialogs only; `calibrate:save`/`reset` take no paths |
| `trainmat:generate`/`autoLearn`/`readManifest` | source FLACs and the output folder from the library root or native dialogs only |
| `rename:plan`/`apply`/`undo` | every from/to path inside the library root; undo sessions are re-loaded from the on-disk log (the renderer only names a timestamp) and re-validated |
| `issues:compute`/`get`, `export:issues`/`tracklist` | root must equal the currently opened library; `export:tracklist` takes the model, no paths |
| `export:write` | only paths handed out by the `dialog:saveFile` native dialog; content must be a string |
| `albuman-media://` (playback streaming — not an IPC channel) | every request re-validated in main: path must sit inside the opened library root and have a Chromium-decodable audio extension (flac/mp3/m4a/mp4/aac/ogg/opus/wav); anything else answers 403. Pure logic in `src/media-protocol.js` (unit-tested); wired via `protocol.handle()` in main.js |
| `popout:open`/`close`/`sync`/`cmd` (queue popout relay) | no trust rule: none decides a file path. `popout:sync` relays engine state (including queue items with their resolved album art paths and the current `theme`) from the main window renderer to the popout window; `popout:cmd` relays transport/queue commands back. The popout applies the theme itself (`settings:get` on load, then the sync's `theme` field for live changes). The popout's own `fs:readImageB64` calls are trust-checked like any renderer's |

All channels return the same envelope: `{ok: true, result}` or
`{ok: false, error}`; the renderer's `api()` helper unwraps it.

## Module map

| Module | Lines | Responsibility |
|---|---|---|
| `main.js` | ~740 | Window (+ queue popout), dialogs, trust checks, worker bridge, `albuman-media://` protocol wiring, auto-updater, MPRIS bus startup, popout relay + app-command forwarding |
| `preload.js` | 38 | Channel allowlist; the only renderer↔main seam |
| `src/trust.js` | 31 | Library-root/dialog-path tracking and path checks |
| `src/backend-worker.js` | ~195 | Worker entry: channel → backend function dispatch, base64 conversions, per-channel progress streaming |
| `src/backend/index.js` | 25 | Barrel re-export of every backend module (worker dispatch + tests import from here) |
| `src/backend/util.js` | 91 | Config dir, atomic `settings.json` (merge-safe), rotating log |
| `src/backend/library.js` | ~460 | Scan `<root>/<Artist>/<Album>/`, multi-disc inference (CD1/Disc 2 → `disc`, B12/C04), per-root cache v5, incremental rescan, canonical `.lrc` path |
| `src/backend/rename.js` | ~170 | Tag→filename rename (C01): plan from a template, per-item apply, JSON undo log with validated undo |
| `src/backend/issues.js` | ~90 | Persistent per-root issue lists (C05): missing/unsynced `.lrc`, incomplete tags, missing art — derived from the scan model, recomputed after fixes |
| `src/backend/export.js` | ~110 | CSV/TXT builders for issue lists and track lists (C21); writes go through a dialog-path-only main channel |
| `src/backend/playlists.js` | ~180 | Per-root playlists (phase 4): `playlists-<sha1(root)>.json` in the config dir (Q8 idiom — the module owns its file, no renderer-chosen paths, no trust rules); validated track refs, name/truncate validation, M3U text builder (export still via the dialog-only `export:write` channel). Editing is a manager-mode surface; the player shell only reads and plays |
| `src/backend/duplicates.js` | ~170 | Duplicates/completeness report (C02), read-only: FLAC STREAMINFO MD5 from the check cache + MB track ids group same-audio copies, quality-ranked; gappy-album classification |
| `src/backend/trainmat.js` | ~200 | Self-calibration material generator: known-good FLACs → `[good]` copies + MP3 transcodes + `[fake]` FLAC re-encodes (ffmpeg/libmp3lame), `training-manifest.json` truth, blind judge + manifest self-correction into the existing calibration flow |
| `src/backend/paths.js` | ~90 | Shared filename sanitizers/unique-name/year helpers (C13) |
| `src/backend/tags.js` | 1229 | 22-field abstraction over 4 tag formats, ID3 splicer, backups |
| `src/backend/http.js` | ~120 | Shared HTTP wrapper (C10): per-host rate limit + Retry-After retry, timeouts, persistent lookup cache (24 h TTL, 1000 entries) |
| `src/backend/jobs.js` | ~60 | Generic long-job runner (C11): cooperative cancel by token, determinate progress with ETA, stop-after-current-item semantics; cancel broadcasts from main to every worker as a control message |
| `src/backend/lyrics.js` | ~450 | `.lrc` sidecars, embedded↔sidecar round-trip, LRCLib/Genius chain, instrumental DB |
| `src/backend/art.js` | ~525 | Art sources, download/validate, extract/embed (mkdtemp for ffmpeg); fetches route through `http.js` |
| `src/backend/coverfix.js` | ~170 | Embedded-cover health scan/fix (C08): missing/oversized/unsupported verdicts, ≤800px JPEG re-encode via ffmpeg, front-cover embed through the backup tail |
| `src/backend/mb.js` | ~150 | MusicBrainz release search/lookup mapped to the tag vocabulary, candidate ranking + remembered `artist|album` mappings (C09; cached via `http.js`) |
| `src/backend/sources.js` | 108 | Source registry; user order + custom sources from settings; `catalog()` feeds the Settings source manager |
| `src/backend/repair.js` | 178 | ID3 TXXX/APIC repair on the splicer; read-only `scan_paths` drafts the fixes |
| `src/backend/flaccheck.js` | 1116 | Container/codec identification, verification, spectral heuristic, spectrogram |
| `src/backend/flaccache.js` | 90 | Per-root FLAC check result cache: size+mtime+option-strength hits, atomic save, prune, reset |
| `src/backend/calibrate.js` | ~300 | Learns the spectral decision thresholds from a labeled corpus or from user corrections on guessed files (grid search + leave-one-out) |
| `src/backend/spectral-profile.js` | ~60 | Persists/validates the learned profile; missing or invalid → shipped defaults |
| `src/backend/remux.js` | ~230 | Lossless remux planning/execution with MD5 verification, sidecar copies + adopt/discard review flow |
| `src/backend/changes.js` | 180 | Change-log drafting from filesystem snapshots |
| `src/backend/mm.js` | 19 | Lazy ESM loader for music-metadata |
| `src/updates.js` | 63 | Auto-updater helpers: release-tag normalization, GitHub compare fetch/parse for the update window's commit list (no Electron imports — unit-tested) |
| `src/media-protocol.js` | ~105 | `albuman-media://` playback protocol logic: URL build/parse (fully percent-encoded paths), trust + playable-extension validation, HTTP Range parsing (→ 206/416), content types — no Electron imports, unit-tested; `protocol.handle()` wiring lives in `main.js` |
| `src/player/queue-model.js` | ~230 | Pure play-queue model (no Electron, no DOM): seeded deterministic shuffle, repeat off/all/one, insert-next/append/remove/reorder with current-track preservation, snapshot/restore validation; loaded as a classic script by the renderer, required by tests |
| `src/player-state.js` | ~80 | Persistent playback session (`player_state.json`): shape validation, atomic write, corrupt-file discard; Electron-free, main handles the pathless `player:saveState`/`loadState` channels |
| `src/mpris.js` | ~280 | MPRIS2 on the session bus (`@jellybrick/dbus-next`): org.mpris.MediaPlayer2[.Player] for desktop media keys — metadata (xesam + artUrl), interpolating Position, Seeked signal, LoopStatus/Shuffle/Volume read-write; commands map onto the `popout:cmd` relay; pure helpers unit-tested, bus wiring verified by `dev/mpris-spike.js`; degrades silently with no session bus |
| `renderer/renderer.js` | ~3490 | All manager UI (tabs, modals, tree, editors, detector training) + the shared `setMode()` shell switcher, fullscreen-player layout and theming |
| `renderer/player-engine.js` | ~280 | Playback engine: one `<audio>` (albuman-media://, `crossOrigin='anonymous'`) → `MediaElementSource` → `AnalyserNode` → `GainNode`; drives the queue model; session save/restore, volume/seek/transport API, state subscription |
| `renderer/player-ui.js` | ~1020 | Player shell (mode: player): sidebar nav + browse/search views, album/artist/playlist detail, search, navigation history (Back/forward, Escape/Backspace, Alt+arrows, mouse thumb buttons), fullscreen player with synced lyrics, all playback control (transport, queue drawer, now-playing view), queue detach/reattach popout relay (sync publisher + command dispatcher); `setMode()` switches shells and persists `primary_mode` |
| `renderer/icons.js` | ~70 | Inline SVG icon registry (Lucide v0.469.0, ISC): one swappable `ICON_PATHS` table + `svg(name)` for JS-painted icons and `data-icon` markers hydrated on load — transport/chrome icons render identically across the main window, popout and fullscreen pane regardless of system fonts |
| `renderer/queue-view.js` | ~170 | Shared YTM-style queue list renderer (thumbnail per item with cached art, title/artist, click to jump, ✕ remove, drag & drop reorder + right-click menus via display positions) — used by the drawer, the fullscreen pane and the popout window |
| `renderer/queue-popout.html` + `.js` | ~150 | Detachable queue popout window (WMP-style): a remote control over the engine in the main window; receives `popout:sync` snapshots (including the theme — it applies its own palette on load via `settings:get` and follows live changes), sends `popout:cmd` commands; created in player mode, survives manager-mode switches, closed with the main window |
| `renderer/visualizers.js` | ~235 | Visualizer framework (phase 5): registry of canvas-2D renderers ({name,label,draw}) over the engine's AnalyserNode — built-ins bars/wave/radial/meter; `create(name, canvas, getAnalyser)` owns the rAF loop, DPR resize and frame buffers, degrades to an idle baseline with no analyser; theme colours (`--accent`, `--viz-wash`) are read once and cached, invalidated by the `albuman:theme` event (not per frame); dual export (classic script + CJS for tests). The fullscreen/now-playing view hosts it; clicking the canvas cycles and persists the `visualizer` settings key |
| `cli/flaccheck.js`, `cli/changes.js` | 126 | Standalone CLI over the same backend |

## Data model

`library.js` holds the scanned model; nothing else re-reads the filesystem
to answer a question.

```
Artist   name, folder, art_file, albums[]
  └── Album   name, folder, artist, art_file, tracks[]
        └── Track   index_num, title, artist, album, duration, path, disc,
                    lrc_path, lrc_synced, instrumental,
                    pending_lyrics/_source/_url, tags: TagInfo|null
```

- `title`/`artist`/`album` are **tag values with filename/directory
  fallbacks** (`coreValues`); the same helper is reused by
  `reloadTrackTags`, so scan and refresh cannot drift.
- `disc` is the inferred multi-disc number (`CD1`/`Disc 2` subfolders,
  B12/C04); `null` for non-disc files. Scanner never writes tags.
- `instrumental` and the `pending_*` fields are **UI-session state**, never
  cached; `instrumental` is recomputed from the DB on every cache load.
- `tags: TagInfo|null` is the tag view of one file: `backend`, `values`
  (always `dict[str, list[str]]`), `pictures`, `lyrics`, `duration`,
  `error`. `backend == null` means untaggable.

## Cache (version 5)

Version 5 adds the multi-disc `disc` field on each cached track (B12/C04);
version-4 caches are ignored and the first scan after the bump is full.

One file per library root: `~/.config/albuman/library_cache-<sha1(root)>.json`,
so switching roots keeps each root's cache and every root reloads
instantly between starts. A pre-existing single-file
`library_cache.json` is still read when it matches the root (migration),
and removed once that root's per-root file is saved. Two signature
layers, both
`[count, newest_mtime, sorted_names_joined_with_\x01]` over the counted
files (audio, `.lrc`, recognised art names) of a folder:

- **Global signature** — `loadLibraryCache` fast path: identical signature →
  instant load, no scan at all.
- **Per-album signature** (`sig` on each cached album) — `scanLibrary` is
  incremental: it reads the stored cache regardless of global staleness and
  serves unchanged albums from their cached payloads (tags via
  `fromPayload`, instrumental recomputed); only new/changed albums pay the
  per-file tag read. A rename changes `names` and therefore invalidates.

Bump `CACHE_VERSION` whenever the payload shape changes — old caches are
then ignored (first scan after that is full, which is correct).

The FLAC check has the same shape at file granularity:
`src/backend/flaccache.js` keeps one `flaccheck_cache-<hash>.json` per
scanned root. A hit needs an unchanged size+mtime **and** cached
`verify`/`deep` at least as strong as requested (a deep+verify report
answers any weaker question), so the first full check is the only slow
one; tag writes and remuxes change mtimes, so edited files re-probe
exactly like the library's incremental rescan. Entries store the raw
probe report — album-context annotation is recomputed per scan — and the
Settings reset button deletes every root's cache via `flaccheck:resetCache`.

## The tag format abstraction

One canonical vocabulary (`FIELDS`, 22 specs) translated per format by four
flat maps (`ID3_MAP`, `VORBIS_MAP`, `MP4_MAP`, `ASF_MAP`). Exact tables and
byte-level rules: [BACKEND.md §4](BACKEND.md). Two implementation facts
worth knowing:

- **MP3 writes go through a hand-rolled ID3v2.3/2.4 frame splicer**
  (`tags.js`): it rewrites only the frames it owns and preserves every other
  byte of the tag (unknown frames, pictures, foreign `COMM`/`TXXX`/`UFID`),
  streaming the audio and publishing atomically via rename. Exotic tags
  (extended header, unsynchronisation, v2.2) fall back to a node-id3
  raw-object edit.
- **Non-MP3 writes go through ffmpeg stream-copy** with
  `-map_metadata 0` plus only the changed keys as overrides, so
  non-canonical metadata (REPLAYGAIN, custom comments, embedded lyrics)
  survives. ffmpeg cannot delete a single key; a null change is written as
  an empty value (recent ffmpeg removes the key for Vorbis).

## Key flows

- **Playback (media player, phases 1–2)**: the renderer builds
  `albuman-media://media/<encoded path>` from a scan-model track and feeds
  it to a single `<audio>` element in `renderer/player-engine.js`
  (`crossOrigin='anonymous'` — required so the custom scheme's
  MediaElementSource, and with it the Phase-5 AnalyserNode, receives
  samples instead of silence). Main resolves the URL against the trust
  boundary and streams with Range support (seek). Play order is owned by
  the pure queue model (`src/player/queue-model.js`: seeded deterministic
  shuffle, repeat off/all/one, insert-next/append/remove/reorder,
  snapshot/restore); the session persists to `player_state.json`
  (`src/player-state.js`, validated + atomic, via the pathless
  `player:saveState`/`player:loadState` channels) and is restored —
  paused — on the next launch under the same library root.
  **Mode separation (owner rule)**: media management and playback control
  are separate shells in one window. The manager shell only *observes* a
  running session via the collapsible Now-playing sidebar — view-only
  except for a single play/pause button (the owner's one allowed
  control); it cannot queue or steer. All playback control (browse,
  enqueue, transport, queue reorder) lives in the player shell
  (`renderer/player-ui.js`), which has no editing UI. `primary_mode`
  (settings key, default `manager`) decides which shell loads; both
  switch live via `setMode()` — `body[data-mode]` shows exactly one. The
  player shell's queue drawer can detach into a popout window that keeps
  working after switching to the manager mode (the popout is a remote
  control; the engine never moves).
- **Open library**: `loadRoot` → `library:loadCache` (instant on signature
  match) → miss → `library:scan` (incremental) → `library:saveCache`.
- **Tag edit**: build changes → `tags:plan` diff → confirm → `tags:backup`
  (file copies + manifest, 5 sessions kept) → `tags:write` per track →
  `library:reloadTrack` → `library:saveCache`. The MusicBrainz fill
  (`mb:search`/`mb:release` → candidate review modal, `mb:remember` →
  JSON mapping store) commits through this same tail.
- **Lyrics fetch**: `lyrics:fetch` walks the configured sources; LRCLib
  results auto-save to the `.lrc` sidecar (path from `lyrics:lrcPath`,
  never re-derived in the renderer), scraped results land in
  `pending_lyrics` for review. Bulk fetch is LRCLib-only by design.
- **FLAC check/remux**: `flaccheck:checkPaths` reports per file;
  `remux:plan` refuses anything that would hide a lossy source;
  `remux:run` stream-copies, verifies decode + decoded MD5, then publishes
  atomically (in-place keeps `<name>.container-backup`). The review panel
  then adopts (`remux:adopt`) or discards (`remux:discard`) each copy;
  adopt keeps `<name>.container-backup` only when the `remux_keep_backup`
  setting is on (default off — the accepted swap deletes the replaced
  original; the rename staging still makes the swap itself reversible).
- **Detector training**: `calibrate:run` measures the user's labeled
  fakes/genuine/reference folders and grid-searches the two decision
  thresholds; `calibrate:judge` guesses an unlabeled folder with the
  active thresholds and `calibrate:learn` turns the user's corrections
  into the same search (cached evidence, no re-decode);
  `calibrate:save` persists the learned profile (applied
  immediately in the worker), `calibrate:reset` returns to the shipped
  defaults. Nothing changes until the user applies a result. Both
  measuring runs stream per-file `calibrate:progress` events and live
  in renderer state (`trainState`), so closing the training window keeps
  the run — the status bar and the FLAC window's Train button show the
  live state, and reopening repaints progress, tables, user labels and
  the drafted suggestion; the windows are state-driven, with buttons that
  disable and relabel while a run is active.
- **Auto-update**: packaged builds check GitHub Releases 3s after startup
  (electron-updater in main; dev trees report `disabled`); an available
  version downloads in the background and lights the `⬆` notifier pill in
  the topbar. The pill opens the update window: the commit list between
  the running and the new release tag, fetched from the GitHub compare
  API by `src/updates.js` (`update:commits`, cached per version), and
  three user choices — **Install and restart** (`update:install 'now'`,
  only once downloaded), **Install on exit** (flips
  `autoInstallOnAppQuit`, default off), or **Cancel**. State streams to
  the renderer on the `update:state` event channel; nothing installs
  without one of the first two choices.

## Conventions

- `tags.js` is the only module that reads/writes tags; `repair.js` and
  `art.js` reuse its splicer (`tags.id3bin`) instead of re-parsing ID3.
- Album art: 12 recognised album names, 3 artist names, case-insensitive;
  `writeArtFile` unlinks other recognised names so one art file survives
  per folder. Writes land on `.jpg` unless the source is PNG; WEBP/GIF are
  converted via ffmpeg (in a `mkdtemp` directory — never predictable names
  in the shared temp dir).
- Two-layer validation: `validateField` is the GUI pre-flight (blocks the
  save); the write path silently drops bad values and leaves the field
  untouched.
- Bulk-edit paste blocks: one `field = value` per line, `=` or `:`,
  `#`/`//` comments, `;`/`,` split list fields, `-` clears; unknown lines
  are reported before anything is written.
- Settings writes are atomic (tmp + rename) and go through
  `settings:merge` (load-merge-save) so concurrent writers can't drop
  each other's keys; the log rotates at 1 MB × 3.

## Extension points

- **New tag field**: add a spec to `FIELDS` and the key to all four maps.
  `ALBUM_FIELDS`/`TRACK_FIELDS`/`REQUIRED_KEYS` derive automatically; the
  renderer's `FIELD_DEFS` mirrors `FIELDS` by hand — keep them in sync.
- **New tag format**: extend `FORMAT_BY_EXT`, add a map, register it in
  `MAPS`; `readInfo`/`writeTags` dispatch on the backend name.
- **New art/lyrics source**: add `(id, label)` to the source list in
  `sources.js`, then a `spec.type` branch in `art.js` candidates or
  `lyrics.fetchLyricsText`. Custom LRCLib instances and URL templates need
  no code change (settings `custom_sources`, created in the Settings
  source manager over `sources:catalog`).
- **New IPC channel**: add the handler in `src/backend-worker.js` (or
  `main.js` if it needs Electron), the name to `preload.js`'s allowlist,
  and — if it touches files — a trust rule in `main.js`'s `prepare` hook.
- **New lossless codec to remux**: `planRemux` refuses anything whose codec
  is not FLAC; widening it requires a verification path that proves the
  copy is sample-exact, or the MD5 guarantee weakens silently.

## Known issues

1. **The spectral check is a heuristic by design** — it reports *not
   measurable* (never *clean*) when ffmpeg is missing, the file is too
   short, or fewer than two loud windows exist; a genuinely dark measurable
   mix can read as band-limited, which is why `band_limited` is a warning
   whose message says so. Validation numbers and the lock-in rule are in
   [SPECTRAL_RESEARCH.md](SPECTRAL_RESEARCH.md) — do not re-tune thresholds.
   **History**: the port originally shipped the rule broken (an inverted
   wall subtraction meant the edge+wall verdict could never fire — 0/9 on
   the ground-truth corpus); fixed in `f9a2443` together with an
   album-context corroboration layer. After any change to the heuristic,
   run the corpus harness `node dev/spectral-validation/verify.js`
   (expects: fake FLAC 9/9, fake WAV 8/9 — `05 - Basin.wav` is a
   documented borderline — real FLAC 0/9). The corpus lives in the
   **gitignored** `context/` folder (local only, ~1.4 GB); its layout and
   rules are described in `context/fraud/acloudyskye/False Files/CONTEXT.md`.
2. **Renderer duplicates backend knowledge**: `FIELD_DEFS`, the
   required-keys list and `.lrc` path derivation are re-implemented in
   `renderer.js` and can drift from `tags.js`/`library.js`.
3. **Genius scraping** is regex-based HTML extraction with a browser
   User-Agent — fragile and ToS-hostile; it will break on markup changes.
4. **Packaging is wired but unpolished**: electron-builder produces
   AppImage/deb/rpm (`npm run dist`, CI in `.github/workflows/build.yml`;
   deb/rpm declare `Depends: ffmpeg, flac`). The icon is a placeholder.

## Tests

```sh
npm test        # node --test test/*.test.js
```

260 tests, stdlib `node:test` only. Layout:

| File | Covers |
|---|---|
| `test/smoke.test.js` | Vocabulary, paste parsing, library parsing, sources, container ID |
| `test/tags-id3.test.js` | ID3 splicer: writes, lyrics frames, picture types, streaming store, CJS-runtime tag reading |
| `test/remediation.test.js` | Non-MP3 write metadata preservation, cache round-trip + rename invalidation, bare-session restore |
| `test/trust.test.js` | IPC trust boundary: root containment, traversal, dialog paths |
| `test/media-protocol.test.js` | Playback streaming: URL build/parse, trust + extension validation, Range parsing, content types |
| `test/queue-model.test.js` | Play queue: order/shuffle determinism, repeat modes, mutations (insert/remove/reorder), snapshot/restore |
| `test/player-state.test.js` | Player session persistence: round-trip, junk validation, queue cap, corrupt-file discard |
| `test/playlists.test.js` | Per-root playlists: CRUD, name validation, root independence, track-ref validation, M3U text |
| `test/visualizers.test.js` | Visualizer registry: built-ins, cycle order, junk-def rejection, create fallback |
| `test/mpris.test.js` | MPRIS pure helpers: metadata mapping, repeat/loop mapping, µs conversions, dead-bus error surfacing |
| `test/backend-worker.test.js` | Worker bridge protocol, error propagation, junk-file scan, concurrency |
| `test/incremental.test.js` | Single-decode spectrogram, incremental rescan reuse, new-file pickup |
| `test/flaccheck-spectral.test.js` | Spectral heuristic maths: wall sign, notch gate, window matching, album-context corroboration |
| `test/calibrate.test.js` | Threshold search (pure), profile persistence + shipped-defaults fallback, synthetic end-to-end calibration, guess & correct labeling |
| `test/trainmat.test.js` | Training-material generator: manifest build, transcode plan, blind-judge + manifest self-correction (ffmpeg-gated) |
| `test/followups.test.js` | B10 `lrcPathFor`, B11 `mergeSettings`, sources catalog, MB release mapping |
| `test/remux.test.js` | Remux plan/run/verify, adopt/discard (ffmpeg-gated) |
| `test/updates.test.js` | Auto-update helpers (offline): tag normalisation, compare fetch/parse |
| `test/commit-msg.test.js` | Commit-message hook rules |
| `test/flaccache.test.js` | FLAC check cache hits, save/prune/reset |
| `test/paths.test.js` | C13 filename sanitizers, unique names, year parsing |
| `test/lyrics-roundtrip.test.js` | C07 embedded→sidecar export, overwrite/downgrade refusals, drift check |
| `test/http.test.js` | C10 rate limiting, Retry-After retry, persistent lookup cache (stubbed fetch) |
| `test/jobs.test.js` | C11 job runner unit + worker-bridge progress/cancel |
| `test/rename.test.js` | C01 plan/collision/apply/undo |
| `test/backup-browser.test.js` | C03 session browse statuses + per-track restore |
| `test/multidisc.test.js` | C04/B12 disc inference, cache v5 round-trip |
| `test/issues.test.js` | C05 issue derivation, persistence, fix-dropout |
| `test/export.test.js` | C21 CSV/TXT builders, BOM, quoting, scope |
| `test/lyrics-hardening.test.js` | C06 LRC headers, offset compensation, karaoke filtering |
| `test/coverfix.test.js` | C08 embed verdicts, scan, ffmpeg-gated fix |
| `test/mb-candidates.test.js` | C09 candidate summaries, accepted-mapping store |
| `test/duplicates.test.js` | C02 grouping keys, quality ranking, completeness |

Isolation: every file that touches config redirects `XDG_CONFIG_HOME` into a
temp dir before requiring the backend, so cache/backup/log writes never
touch the real `~/.config/albuman`. ffmpeg-dependent tests skip gracefully
when ffmpeg is absent.
