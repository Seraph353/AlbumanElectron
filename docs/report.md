# Albuman (Electron port) — Project Review

Review date: 2026-11-24 · Scope: full code review of the Electron port (`main.js`, `preload.js`, `src/backend/*`, `renderer/*`, `cli/*`, `test/*`, docs, packaging). No changes were made; this is a report only.

Overall: this is a solid, thoughtful port. The Electron security basics are done right (contextIsolation on, nodeIntegration off, IPC channel allowlist in the preload, atomic temp-file-then-rename writes, backups before tag writes, a hand-rolled ID3 splicer that preserves foreign frames). The most serious problems are (1) a metadata-destroying tag-write path for non-MP3 files, (2) an outdated/EOL Electron, (3) predictable temp-file names in the shared system temp dir, and (4) the fact that nearly all backend work — including `ffmpeg`/`flac` subprocess calls with timeouts up to one hour — runs synchronously on the main process, freezing the UI.

---

## 1. Security findings

| # | Severity | Location | Finding |
|---|----------|----------|---------|
| S1 | 🟠 High | [art.js:74-75](../src/backend/art.js#L74), [art.js:478](../src/backend/art.js#L478) | **Predictable temp files in the shared temp dir.** `encodeImage()` and `embedArt()` create `albuman-in-<Date.now()>.img`, `albuman-out-<Date.now()>.jpg`, `albuman-cover-<Date.now()>…` directly in `os.tmpdir()`. On a multi-user machine a local attacker can pre-create symlinks with the predicted name and make ffmpeg write over arbitrary files (classic /tmp symlink attack). Fix: `fs.mkdtemp()` per operation, or `crypto.randomUUID()` names with `O_EXCL` semantics. |
| S2 | 🟠 High | [package.json:18](../package.json#L18) | **Electron 33 is end-of-life.** Electron 33 (Oct 2024) stopped receiving security updates in early 2025; the app bundles a Chromium with known unpatched CVEs. Upgrade to a supported major and pin it. |
| S3 | 🟡 Medium | [main.js:186-192](../main.js#L186), [preload.js](../preload.js) | **Over-broad IPC surface / renderer fully trusted.** `fs:readImageB64` will base64 *any* file on disk (not just images); `shell:open`/`shell:openExternal` accept any path/URL with no scheme validation (`openExternal` on `file://`, custom schemes, etc.); `changes:append` writes arbitrary text to any path; `art:writeFile` joins a renderer-supplied `baseName` into a path (path traversal if it ever contains separators). Today the renderer is local and benign, so exploitability is low — but the whole point of contextIsolation + a channel allowlist is to not fully trust the renderer. Cheap hardening: validate `openExternal` to `https?:`, restrict file IPC to paths under the open library root, and whitelist `baseName` to `folder`/`artist`. |
| S4 | 🟡 Medium | [lyrics.js:249-275](../src/backend/lyrics.js#L249) | **Genius scraping is fragile and ToS-hostile.** Regex-based HTML extraction of copyrighted lyrics will break on any markup change and violates Genius' terms; it also ships a spoofed browser User-Agent. Consider making it opt-in with a clear warning, or dropping it in favour of LRCLib-compatible instances. |
| S5 | ⚪ Low | [renderer/index.html](../renderer/index.html) | **No CSP, no navigation guards.** The page has no `Content-Security-Policy` meta tag, and `main.js` installs no `will-navigate` handler or `setWindowOpenHandler`. The renderer never loads remote content and `esc()` is used consistently in `innerHTML` templates (good), so this is defense-in-depth only — but a CSP (`default-src 'self'; img-src 'self' data:`) costs one line. |
| S6 | ⚪ Low | [main.js:66-79](../main.js#L66) | **`library:renameArtist` sanitisation is incomplete.** It strips `/` and `\` but not `..`, Windows-reserved names (`CON`, `NUL`), or trailing dots/spaces. The `existsSync` check happens to catch `..`/`.` today, but an explicit validation (reject `..`, reserved names, empty) would not depend on that accident. |
| S7 | ⚪ Low | [util.js:41-46](../src/backend/util.js#L41), [lyrics.js:47-70](../src/backend/lyrics.js#L47) | **Non-atomic / unserialised state writes.** `saveSettings()` writes `settings.json` in place (a crash mid-write corrupts it; `changes.js` already does tmp+rename — copy that pattern), and `instrumentals.json` is read-modify-write with no lock, so two concurrent fetches can clobber each other's marks. |
| S8 | ⚪ Low | [art.js:96-107](../src/backend/art.js#L96) | **No download size cap.** `downloadCandidate()` buffers the whole response; a misbehaving source could feed a multi-GB "image" into memory. Cap at a few MB. |
| S9 | ⚪ Low | [sources.js](../src/backend/sources.js), [lyrics.js:289](../src/backend/lyrics.js#L289) | **Custom LRCLib `base_url` is not scheme-validated** (unlike `image_template`, which requires `http…`). Node's fetch rejects `file://`, so this is not exploitable today, but validate anyway for consistency. |

Positives worth keeping: no secrets in the tree (Last.fm key comes from `LASTFM_API_KEY` env), preload channel allowlist, `contextIsolation: true` / `nodeIntegration: false`, dialogs kept in main, and the ID3 splicer's atomic publish (`tmp` + `rename`, mode preserved).

---

## 2. Correctness / data-integrity bugs

| # | Severity | Location | Finding |
|---|----------|----------|---------|
| B1 | 🔴 Critical | [tags.js:701](../src/backend/tags.js#L701) | **Non-MP3 tag writes destroy unrelated metadata.** `writeTags()` for Vorbis/MP4/ASF rewrites via `ffmpeg … -map_metadata -1` and then re-adds *only the 22 canonical fields* it can read. Everything else in the container is silently deleted: `REPLAYGAIN_*`, custom Vorbis comments, embedded `LYRICS`/`UNSYNCEDLYRICS` on FLAC/OGG, non-canonical MP4/ASF atoms. Concretely: editing the genre of a FLAC that has embedded lyrics wipes the lyrics. This directly violates BACKEND.md §4 ("apply the per-format writer, then save once" — mutagen edited in place and preserved everything). Note `writeLyrics()` right next to it correctly uses `-map_metadata 0` ([tags.js:909](../src/backend/tags.js#L909)). Fix: use `-map_metadata 0` plus selective `-metadata` overrides (ffmpeg replaces only the given keys), or write Vorbis/MP4/ASF natively instead of via ffmpeg. |
| B2 | 🟠 High | [renderer.js:857](../renderer/renderer.js#L857) | **Restore ignores the selected backup session.** `openRestore()` builds a session dropdown, reads the choice into `s`… and then calls `tags:restore` with `null`, so it always restores from the *latest* backup regardless of what the user picked. |
| B3 | 🟠 High | [art.js:468](../src/backend/art.js#L468) | **MP3 art embed deletes all other embedded artwork.** `embedArt()` drops *every* APIC frame and adds one front cover — back covers, booklets and logotypes are lost. This contradicts the project's own splicer philosophy (repair.js and writeTags go to great lengths to preserve foreign frames). Replace only the type-3 frame, or ask. |
| B4 | 🟡 Medium | [renderer.js:408-412](../renderer/renderer.js#L408) | **"Remove artist art" does nothing on disk.** It asks for confirmation, then only nulls the in-memory `art_file`; the file stays and reappears on the next rescan. Either delete the file (with backup/confirm) or rename the button to what it does. |
| B5 | 🟡 Medium | [renderer.js:540-545](../renderer/renderer.js#L540) | **"Delete .lrc" is a stub** — it just tells the user to delete the file themselves. There is no IPC to delete a sidecar; add one (with confirm). |
| B6 | 🟡 Medium | [renderer.js:975-983](../renderer/renderer.js#L975) | **Remux failures are silently swallowed.** In the FLAC window, plans that fail (`!plan.ok`, e.g. "target already exists") are `continue`d and the UI reports "remux done" regardless. No per-file success/failure list. |
| B7 | 🟡 Medium | [library.js:236-259](../src/backend/library.js#L236) | **Cache signature misses renames.** `folderSignature()` is (file count, newest mtime). Renaming a track inside an album keeps both identical, so the stale cache is served after a rename. Include names (or a cheap hash of the sorted name list) in the signature. |
| B8 | ⚪ Low | [renderer.js:604](../renderer/renderer.js#L604) | **Unhandled promise rejections.** `fetchSingleLyric()` (and several other handlers) have no `try/catch`; a network failure dies silently with no status update. |
| B9 | ⚪ Low | [remux.js:145-155](../src/backend/remux.js#L145) | **Floating promise in `copyMetadata()`** — `mm.parseFile().then(...)` is never awaited and its errors are swallowed; a failed picture copy is invisible. |
| B10 | ⚪ Low | [renderer.js:612, 634](../renderer/renderer.js#L612) | **Renderer re-derives the `.lrc` path** with `t.path.replace(/\.[^.]*$/, '.lrc')`, duplicating `findLrc()` logic in the backend — drift risk for odd filenames. Expose the backend's path or return it from the fetch. |
| B11 | ⚪ Low | [renderer.js:859-880](../renderer/renderer.js#L859) | **Settings read-modify-write races.** `loadRoot` (writes `last_root`) and the FLAC window (writes `flac_root`) each do get→modify→set of the whole object; interleaving them can drop one key. Merge on write, or add a `settings:merge` IPC. |
| B12 | ⚪ Low | [library.js:96-116](../src/backend/library.js#L96) | **Nested subfolders skipped.** `audioFilesIn()` ignores album subdirectories that themselves contain directories (`CD1/Extra/`), and multi-disc folders are flattened without setting `discnumber`. |
| B13 | ⚪ Low | [main.js:164-170](../main.js#L164) | **`sniffMime` defaults to `image/jpeg`** for unknown bytes, mislabeling GIF/other data in the UI. |

---

## 3. Quality-of-life issues

| # | Severity | Location | Finding |
|---|----------|----------|---------|
| Q1 | 🔴 Critical | [main.js:55-88](../main.js#L55), [tags.js:714](../src/backend/tags.js#L714), [remux.js:75](../src/backend/remux.js#L75), [flaccheck.js:395-434](../src/backend/flaccheck.js#L395) | **The UI freezes during all backend work.** The comment at main.js:55 claims handlers run "off the UI thread" — they do not; `async` functions still execute on the main process. Every scan, cache signature walk, cache JSON parse, tag write, `flac -t` verify (30-min timeout), remux (1-hour timeout) and spectrogram runs synchronously there and blocks all IPC + rendering. Only `repair:repairPaths` uses a Worker. This is the single biggest perceived-quality problem: move the backend into a `utilityProcess`/Worker (or at minimum use async `spawn` instead of `spawnSync`). |
| Q2 | 🟠 High | [flaccheck.js:958](../src/backend/flaccheck.js#L958) | **Spectrogram spawns ffmpeg once per pixel column** — up to 720 process launches per image. Decode the whole span once and window it in memory. |
| Q3 | 🟠 High | [library.js:150-190](../src/backend/library.js#L150) | **No incremental rescan.** Any single file change invalidates the whole-library cache and forces re-reading tags of every file. Rescan only changed albums (per-folder signatures), or watch the tree. |
| Q4 | 🟡 Medium | [renderer.js:1005-1040](../renderer/renderer.js#L1005) | **Library-wide bulk actions have no progress and no cancel** (album-level lyrics fetch has both — reuse that pattern). |
| Q5 | 🟡 Medium | [renderer.js:285](../renderer/renderer.js#L285) | **Album art download overwrites existing art with no confirmation** (`fetchAlbum` is always called with `overwrite=true`). |
| Q6 | 🟡 Medium | [art.js:460-470](../src/backend/art.js#L460) | **Choice mode downloads every candidate at full size** before showing the picker. Fetch small/preview variants (iTunes/Deezer already offer sized URLs) or stream thumbnails. |
| Q7 | 🟡 Medium | [renderer.js:425-431](../renderer/renderer.js#L425) | **Artist rename triggers a full rescan** instead of updating the model in place. |
| Q8 | ⚪ Low | [library.js:233](../src/backend/library.js#L233) | **One global cache file** — switching library roots discards the previous cache. Key the cache by root. |
| Q9 | ⚪ Low | [renderer.js:880-884](../renderer/renderer.js#L880) | **Settings UI only edits source order as raw comma-separated ids.** The backend supports custom LRCLib instances and image templates (`custom_sources`), but there is no UI to create them. |
| Q10 | ⚪ Low | [renderer.js:783](../renderer/renderer.js#L783) | **"Copy tags → .lrc" is stubbed** with a message pointing at another view; `readInfo` already returns `info.lyrics`, so implementing it is trivial. |
| Q11 | ⚪ Low | [renderer.js:775-780](../renderer/renderer.js#L775) | **Save-tags confirm preview truncates at 40 changes** with no way to see the rest (scrollable list). |
| Q12 | ⚪ Low | [main.js:12-24](../main.js#L12) | **GPU is disabled unconditionally** unless `ALBUMAN_GPU=1`. Reasonable Mesa workaround, but auto-detect (try hardware, fall back) beats requiring an env var. |
| Q13 | ⚪ Low | [util.js:56-72](../src/backend/util.js#L56) | **`log()` does sync `statSync`+`appendFileSync` on the main thread per call**; batch or make async once Q1 is addressed. |
| Q14 | ⚪ Low | [preload.js](../preload.js) | **Dead IPC channels**: `shell:openExternal`, `art:validate`, `sources:ids/resolve/label`, `dialog:openFile`, `tags:readManifest`, `repair:scanFile`, `lyrics:isSynced` are exposed but never invoked by the renderer. Remove or use them. |

---

## 4. Architectural issues

| # | Severity | Location | Finding |
|---|----------|----------|---------|
| A1 | 🔴 Critical | [main.js](../main.js) | **Main process is a god-thread** (same root cause as Q1). The clean target state: backend runs in a `utilityProcess`/Worker pool, main only brokers IPC, renderer stays pure DOM. The `repair-worker.js` already proves the pattern works. |
| A2 | 🟡 Medium | [renderer.js:648-653](../renderer/renderer.js#L648), [renderer.js:96-104](../renderer/renderer.js#L96) | **Renderer duplicates backend knowledge**: `FIELD_DEFS` re-declares the 22-field vocabulary, `trackCounts()` re-implements `tags.tagMissing()`, required-keys list is copy-pasted, `.lrc` path derivation duplicated (B10). These *will* drift. Expose `tags.FIELDS` / helpers over IPC once (they're static) or generate a shared constants module. |
| A3 | 🟡 Medium | [ARCHITECTURE.md](ARCHITECTURE.md) | **Docs describe the wrong project.** ARCHITECTURE.md documents the original Python/Tkinter app ("gui.py 3439 lines", "Linux/Fedora only"). There is no README.md at all, and ARCHITECTURE.md links to one. BACKEND.md is a good behavioural spec for the port — keep it, but rewrite ARCHITECTURE.md for the Electron app and add a README (setup, ffmpeg/flac requirements, scripts). |
| A4 | ⚪ Low | [changes.js:12-17](../src/backend/changes.js#L12) | **`defaultDbPath()` re-implements `util.appdataBase()`** (XDG logic copy-pasted). Import from `util`. |
| A5 | ⚪ Low | [flaccheck.js:470-486](../src/backend/flaccheck.js#L470) | **Dead code**: `fftMag()` is unused (and its bit-reversal comment admits doubt); `remux.js` `SRC_PIC_BACKEND` is unused. Delete. |
| A6 | ⚪ Low | [package.json](../package.json) | **Not distributable.** No packaging config (electron-builder/forge), no `license`/`author`, and `allowScripts` is not a standard npm field (looks like a policy-tool artifact). Also no CI. |
| A7 | ⚪ Low | [test/](../test) | **Thin test coverage.** Smoke + ID3 splicer tests only. The riskiest logic — `writeTags` ffmpeg path (B1), library scan/cache, art source chain, remux verification — has no tests. B1 would have been caught by a "write one field, assert others survive" test. |

---

## 5. Feature ideas (within the album-manager scope)

Roughly in value order; all fit the existing "folder-based library, tags/art/lyrics, honesty checker" identity:

1. **MusicBrainz album metadata fetch** — the art chain already searches MusicBrainz; reuse the release search to pull full album metadata (tracklist, dates, MBIDs) and offer it as a tag-fill plan in the existing diff/confirm flow.
2. **File renaming from tags** — the inverse of `parseTitleFromFilename`: batch-rename tracks to `NN - Title.ext` with a preview, backed by the existing backup mechanism.
3. **Duplicate detection** — `flaccheck` already computes decoded MD5s; surface "same audio appears in N albums" across the library.
4. **Watch mode** — auto-rescan on filesystem events instead of the manual Rescan button (also mitigates Q3).
5. **Backup/undo browser** — backups already exist (`~/.config/albuman/backups`); give them a first-class UI: per-session diff view, per-track restore (fixing B2 along the way).
6. **Library health dashboard** — the scan already computes per-album missing-lyrics/missing-tags counts; add a home view listing "albums missing albumartist", "untagged files", "art missing", sortable/filterable.
7. **Embedded lyrics round-trip** — implement "Copy tags → .lrc" (Q10) and a sync-quality check (offset drift detection between SYLT/LRC and duration).
8. **ReplayGain/loudness analysis** — ffmpeg `loudnorm`/`replaygain` filters are already a dependency; compute and offer to store `REPLAYGAIN_*` tags.
9. **Multi-disc awareness** — detect `CD1/CD2` subfolders, auto-fill `discnumber`, keep per-disc track numbering (relates to B12).
10. **Custom sources UI** — done (see §7): the Settings window is now a source manager; this item is kept for history.
11. **Drag-and-drop art** — drop an image onto an album card to set its cover (the `art:writeFile` IPC already supports it).
12. **Playlist export** — M3U8 export per album/artist/selection.
13. **Keyboard navigation** — the tree/album grid is mouse-only; arrows + Enter would cost little.

---

## 6. Suggested priority order

*(All seven items are done — see §7 and §8. What remains is listed in §8.)*

1. **B1** — stop `writeTags` from wiping non-canonical metadata (data loss, violates the port's own spec).
2. **S1 + S2** — mkdtemp for temp files; upgrade Electron to a supported major.
3. **Q1/A1** — move backend off the main thread (async `spawn` at minimum; Worker/`utilityProcess` ideally).
4. **B2, B3, B4, B5, B6** — the "button says X, app does Y" cluster; each is small.
5. **Q3** — incremental rescan (per-album signatures) once the threading work lands.
6. **A3/A6** — README + refreshed ARCHITECTURE.md + packaging config.
7. Feature work from §5, starting with the MusicBrainz tag fetch.

## 7. Remediation status (updated 2026-11-24)

- **Fixed** (commit `299838d` + follow-up `42dd389`): B1–B9, S1, S5 (CSP), S6–S9, B2/B4/B5/B6/B7 (B7 completed in the follow-up: the names component is now compared and the cache length check matches the 3-part signature).
- **Fixed** (this pass): **S2** — Electron upgraded 33.4.11 → 45.5.0 (pinned; `allowScripts` kept in sync), plus `music-metadata` 10 → 12.8.3 clearing both npm audit vulnerabilities (high: crafted-file DoS in the tag reader). **S3** — IPC trust boundary in [src/trust.js](../src/trust.js): file channels (`fs:readImageB64`, `fs:deleteFile`, `art:writeFile`, `art:fetch*`, `lyrics:readLrc`/`writeLrc`, `changes:*`, `library:renameArtist`, `shell:open`) now only accept paths inside the opened library root or dialog-returned paths; `shell:openExternal` is `http(s)`-only; `art:writeFile` base names are whitelisted; `fs:deleteFile` is sidecar/art-extensions only; `fs:readImageB64` sniffs image magic bytes and caps size; `will-navigate`/`setWindowOpenHandler` deny navigation; unused `dialog:openFile` channel removed. Unit-tested in [test/trust.test.js](../test/trust.test.js).
- **Fixed** (this pass): **Q1/A1** — the backend now runs in a Worker thread ([src/backend-worker.js](../src/backend-worker.js)); main only brokers IPC (trust checks stay in main, results keep the same `{ok, result}` shape), so scans, tag writes, ffmpeg/flac subprocesses and network fetches no longer freeze the window. The old nested repair worker was folded into the same worker. Bridge covered by [test/backend-worker.test.js](../test/backend-worker.test.js) and a live boot test (renderer → main → worker → scan → cache write).
- **Fixed** (this pass): **Q2** — the spectrogram decodes the whole span once and windows it in memory (one ffmpeg call instead of one per pixel column; a 45s-span render dropped from ~720 spawns to 0.5s). **Q3** — incremental rescan: the cache stores a per-album signature and `scanLibrary` reuses cached albums (tracks + tag payloads) whose folder is unchanged, so a single edited file no longer forces re-reading every file's tags. `CACHE_VERSION` bumped to 4; covered by [test/incremental.test.js](../test/incremental.test.js).
- **Fixed** (this pass): **A3/A5** — documentation now describes this codebase: new [README.md](../README.md) (features, requirements, install, CLI, config, safety model), [ARCHITECTURE.md](ARCHITECTURE.md) rewritten for the Electron app (process model, trust boundary, module map, cache v4, extension points, test layout), [BACKEND.md](BACKEND.md) header and the sections the port changed (§3.3 cache, §4.4 write path, §7 embed, §4.8 restore) updated to current behaviour, and provenance notes added to the historical research docs. Dead `src/backend/repair-worker.js` removed (absorbed by the backend worker).
- **Fixed** (this pass): **A6** — packaging and CI: electron-builder config (AppImage + deb + rpm; deb/rpm `Depends: ffmpeg, flac`; ffmpeg not bundled by design), `dist*` scripts, GitHub Actions workflow (tests → build → artifacts, `v*` tags publish releases). The packaged AppImage was smoke-tested end-to-end (backend worker runs from inside the asar; no unpacking needed). Placeholder icon and `UNLICENSED` license await the owner's choices.
- **Fixed** (later commits `644a2d9`/`e428ea8`/`f9a2443`, not by this review): license/author resolved in package.json; the local ground-truth corpus under `context/` gitignored; and a real port bug found via that corpus — the spectral edge+wall verdict could never fire (inverted wall subtraction), fixed together with an album-context corroboration layer, a `dev/spectral-validation/` harness, and `test/flaccheck-spectral.test.js`. Corpus validation is green: fake FLAC 9/9, fake WAV 8/9 (documented borderline), real FLAC 0/9.
- **Fixed (this pass, 2026-11-25)**: **B10** — the renderer no longer re-derives `.lrc` paths; `library.lrcPathFor()` (existing sidecar, else the derived default) is exposed over a trust-checked `lyrics:lrcPath` worker channel and used at all four renderer write sites. **B11** — settings writes go through a new `settings:merge` channel (`util.mergeSettings`, load-merge-save); `loadRoot`, the FLAC window and the sources modal each send only their own keys, and the racy whole-object `settings:set` channel is removed. **§5.1** — MusicBrainz album-metadata fetch: new [src/backend/mb.js](../src/backend/mb.js) (release search + lookup, 1 req/s politeness, mapped onto the tag vocabulary) behind `mb:albumMeta`; the tags tab's "MusicBrainz…" modal pairs local tracks with the matched release (order when counts match, disc/track number otherwise) and commits through the same validate → plan → confirm → backup → write tail as Save Tags (`commitTagJobs`). Covered by [test/followups.test.js](../test/followups.test.js); 58/58 tests pass and the live MB fetch was smoke-tested (OK Computer → score 100, correct title/artist/label/tracklist).
- **Fixed (this pass, 2026-11-25, later the same day)**: **Q8** — the scan cache is now one file per library root (`library_cache-<sha1(root)>.json`) instead of a single global `library_cache.json`, so each root's cache survives restarts *and* root switches (previously opening another root discarded the first's cache). A legacy single-file cache is still honoured when it matches the root and is removed once that root's per-root file is saved; a legacy cache belonging to a different root is never migrated away. Covered by three new tests in [test/incremental.test.js](../test/incremental.test.js). Note the cache was already persisted between starts before this change — `loadRoot` tries `library:loadCache` first and only rescans on a signature mismatch; Q8 closed the root-switching gap.
- **Residual, accepted**: `tags:*`, `art:extract`/`art:embed`, `flaccheck:*`, `remux:*` channels still accept arbitrary paths by design (they are the app's core function and only ever receive model paths from the renderer).
- **Fixed (this pass, 2026-11-26)**: MP4-FLAC probing bugs, found via a real DASH-packaged file (`iso8/mp41 dash` brand): the dfLa config-box span was recorded 4 bytes past its documented start, so a perfectly valid STREAMINFO was misread as "block type 16" and reported as `header_invalid` ("truncated or damaged"); the 16.16 sample-rate decode used a signed shift, so every common rate read negative (48000 → −17536, and total_samples went negative with it); `needs_remux` was assigned *after* `judge()`, leaving the `flac_not_native`/`flac_in_other_container` findings dead — FLAC-in-MP4 fell through to the misleading `extension_mismatch` "rename it to .flac" advice; and a zero-payload `free` box aborted the whole box walk, so MP4s with an end-of-file moov (ffmpeg's default layout) parsed as unknown codec. DASH packaging can also leave mdhd empty — a sane STREAMINFO duration now stands in. Covered by three ffmpeg-gated regression tests in [test/flaccheck-spectral.test.js](../test/flaccheck-spectral.test.js).
- **Fixed (this pass, 2026-11-26)**: the remux flow now verifies before it touches anything. Remuxes write as sidecar copies with the content comparison surfaced (`verified: decoded-md5` when both sides' decoded MD5s matched, `decode-only` otherwise, plus source/target sizes); the FLAC window shows a review panel per file and only then offers **Replace originals with remuxes** — `adoptRemux` swaps each verified copy into the original's own name, staging the original as `*.container-backup` (reversible, rolls back on failure) — or **Discard remuxed copies** (`discardRemux`, which refuses to touch the original). After adopting, the results tree, filter chips, summary line and toolbar verdict refresh from fresh probes without a rescan. New channels `remux:adopt`/`remux:discard` follow the worker-bridge pattern. Covered by [test/remux.test.js](../test/remux.test.js) and a bridge test in [test/backend-worker.test.js](../test/backend-worker.test.js); BACKEND.md §10 updated.
- **Fixed (this pass, 2026-11-26)**: repository cleanup — the root-level docs moved into `docs/` (ARCHITECTURE.md, BACKEND.md, SPECTRAL_RESEARCH.md, this file; README.md and AGENTS.md stay in root by convention), CASE_STUDY.md merged into SPECTRAL_RESEARCH.md §0 as the narrative opening (its port-errata blockquote deduplicated into a pointer to §11), and every cross-reference updated (README/AGENTS links, intra-doc links, `../` prefixes for repo-relative links). README's test count refreshed to the actual 87. No code changed.
- **Changed (this pass, 2026-11-26, owner request)**: adopting remuxes no longer leaves `*.container-backup` files by default. The review panel's **Replace originals with remuxes** now passes the new `remux_keep_backup` setting (default **false** — the user has already reviewed and accepted the verified swap, so the replaced original is deleted once the rename succeeds; the rename staging still makes the swap itself atomic and reversible on failure). A "Keep remux backups" checkbox in Settings restores the old preserve-as-backup behaviour. The backend `adoptRemux` contract is unchanged (its `keepBackup` option already existed; the CLI keeps its `--no-backup` default of keeping backups). Confirm/status/review-panel texts follow the setting. Covered by a new ffmpeg-gated test in [test/remux.test.js](../test/remux.test.js); 88/88 tests pass.
- **Fixed (this pass, 2026-11-26)**: **Q9** — the Settings window is now a source manager instead of raw comma-separated id lists. Each category (lyrics / album art / artist art) renders as an ordered checkbox list with human labels and ↑/↓ reorder buttons; disabled sources stay visible below the enabled order. A custom-sources section creates and removes `custom_sources` entries (LRCLib-compatible instances and image URL templates) with name + URL validation (`http(s)` only), auto-enabling them in the matching lists (image templates join both art lists). New read-only `sources:catalog` channel (`sources.catalog()`: built-ins with labels, custom entries, creatable types) follows the worker-bridge pattern with no trust rule (takes no paths). Save still commits through `settings:merge` and refuses to disable every source in a category (an empty list silently falls back to all defaults). Covered by two new tests in [test/followups.test.js](../test/followups.test.js); 90/90 tests pass. BACKEND.md §5 updated (`catalog()` contract, "Settings UI out of scope" note replaced).
- **Fixed (this pass, 2026-11-26)**: detector-training menu overhaul. The training windows' buttons were unstyled leftovers (`class="primary"`/`"danger"` without the `btn` base class, so Calibrate/Apply/Reset/Guess rendered as bare HTML buttons) and every run lived in modal-local state — closing the window orphaned the measurement and silently discarded its results, with no progress feedback and no guard against starting a second concurrent run. The training run now lives in renderer state (`trainState`) like the FLAC check and repair runs: `calibrate:run`/`calibrate:judge` gained an optional per-file `progress(done, total, note)` callback ([src/backend/calibrate.js](../src/backend/calibrate.js)), streamed over the worker bridge as a new `calibrate:progress` event (`PROGRESS_EVENTS` in main.js, allowlisted in preload.js), and both windows repaint from state — progress bar, buttons that disable/relabel while a run is active, retained corpus folders, judged tables, user labels and the drafted suggestion all survive close/reopen. The FLAC window's Train button circles while a measurement runs; buttons use the standard `btn` classes with Back navigation to the FLAC check. Covered by progress assertions in [test/calibrate.test.js](../test/calibrate.test.js) and a new ffmpeg-gated bridge test in [test/backend-worker.test.js](../test/backend-worker.test.js); 98/98 tests pass. BACKEND.md §9.5 and ARCHITECTURE.md (key flow, module map) updated.
- **Added (this pass, 2026-12-03, owner request)**: UI themes. All hardcoded palette colours in [renderer/styles.css](../renderer/styles.css) moved into CSS custom properties, with four palettes selected by `[data-theme]` on `<html>`: **Dark** (the previous look, unchanged as default), **Light**, and **Paper** / **Paper dark** ported from the moodalike project's palette (cream paper, ink text, burnt-orange accent with teal secondary, radial-gradient body background, serif headings via local serif fallbacks — moodalike's Fraunces/Space Grotesk webfonts would need a CSP `font-src` relaxation, deliberately not done). The theme is a plain `theme` settings key committed through `settings:merge` (Appearance section in Settings, live preview on change, Cancel reverts to the saved value, Save persists and it is re-applied at startup). No backend, IPC or trust-boundary change.
- **Added (this pass, 2026-12-03, owner request)**: in-app auto-update via [electron-updater](https://www.electron.build/auto-update), replacing the dnf-repo plan for packaged installs. Packaged builds check GitHub Releases 3s after startup (a `publish: {provider: github}` block in the build config makes electron-builder bake the feed and generate `latest-linux.yml`; the manifest on each release is **not optional** — installed clients cannot see a release without it). An available version downloads in the background and lights a small `⬆` notifier pill in the topbar; the pill opens the update window showing the commit list between the running and the new `v*` tag — fetched from the public GitHub compare API by the new Electron-free [src/updates.js](../src/updates.js) (`update:commits`, cached per version, live smoke-tested against the real repo: 10 commits v1.0.0→v2.0.0) — with three explicit choices: **Install and restart** (`quitAndInstall`, enabled only once the download finished), **Install on exit** (flips `autoInstallOnAppQuit`, default off) or **Cancel** (keeps it off, so a dismissed update never self-applies; the pill stays for later). Nothing installs without one of the first two picks. New main-process channels `update:check`/`update:commits`/`update:install` (no trust rule — no paths) and the `update:state` event stream; the renderer only reflects state (CSP blocks external fetches, so the changelog fetch lives in main). Dev trees report `disabled`. Because the updater reads releases anonymously, the repo and its releases must stay public — README's Releasing section documents that plus the manifest requirement. Covered by five new offline tests in [test/updates.test.js](../test/updates.test.js); 103/103 tests pass and `npm audit` is unchanged (the 8 pre-existing upstream electron-builder advisories are identical before/after).
- **Fixed (this pass, 2026-12-03)**: the CI `lint-commits` job failed on every tag push — a tag event has no `before` SHA, so the workflow's fallback linted the *entire* history and the pre-convention commits (everything before `2.0.0`, published before the hook existed) failed it. Tag pushes are now skipped (`if: github.ref_type != 'tag'` in [build.yml](../.github/workflows/build.yml)) — their commits were already linted when pushed to master — and the brand-new-branch fallback lints `origin/master..HEAD` instead of the whole history. Verified locally: the master-push range (`9f17dfd..HEAD`) passes, the fallback passes, and the old whole-history range reproduces the exact CI failure list (by design it is no longer run). AGENTS.md notes the tag-push exemption.

## 8. For the next agent (updated 2026-11-26)

State of the tree at this writing: all findings from §1–§4 that mattered are
fixed (B1–B11, S1–S9, Q1–Q3, Q8, A1–A6 plus the later spectral wall-sign fix);
the §5.1 MusicBrainz album-metadata fetch is implemented; the FLAC Check
window has since gained a background-run/progress/annotated-spectrogram
overhaul with collapsible artist/album results, MP4-FLAC probing fixes
(§7 above), the verify-then-adopt remux review flow (§7 above), the
Settings source manager (Q9, §7 above) and the detector-training menu
overhaul (§7 above);
**98/98 tests pass**; `npm audit` shows 6 moderate advisories in the
`electron-builder` **dev** chain (newly published `minimatch`
GHSA-g3hv-75wg-m249 against the existing lockfile; the only offered fix
is the breaking `electron-builder@25.1.0` downgrade, deliberately not
taken — runtime dependencies are unaffected); the corpus harness
(`node dev/spectral-validation/verify.js`) is green. What remains, in
suggested order:

1. **B12 — multi-disc awareness** (feature-sized, §5.9): `CD1/CD2` folders
   are still scanned flat with no `discnumber` inference. Note the
   MusicBrainz fill already writes `discnumber` (and per-disc track
   numbers) when the matched release has multiple media, but the scanner
   itself still flattens the folders.
2. **Feature work from §5** beyond the MB fetch: file renaming from tags
   (§5.2), duplicate detection (§5.3), watch mode (§5.4), the backup/undo
   browser (§5.5), etc. A read-only survey of how the sibling projects
   implement these (and other candidates) is in
   [CROSS_PROJECT_IDEAS.md](CROSS_PROJECT_IDEAS.md) — draft, awaiting owner
   prioritisation, not scheduled work.
3. **Corpus growth**: `context/` holds one album (acloudyskye). More albums
   — dark masters, dynamic material, other MP3 encoders — would strengthen
   the spectral validation; the corpus's own `CONTEXT.md` instructs asking
   the user to add files if the samples prove insufficient.
4. **Polish**: the packaging icon (`build/icon.png`) is a placeholder —
   this is the owner's design choice, not something an agent should pick
   unilaterally.
5. **Do not** re-tune the spectral thresholds: `05 - Basin.wav` missing at
   −15.2 dB vs the −15.5 cut is a documented borderline
   (`SPECTRAL_RESEARCH.md §11`), not a regression.
6. **Known-benign stderr noise (investigated 2026-11-26, do not chase)**:
   `npm start` on Linux occasionally prints Chromium-level `ERROR:` lines
   that are upstream noise, not app bugs:
   - `Frame latency is negative: -0.0x ms`
     (`components/viz/service/display/display.cc`) — the compositor's
     frame-latency accounting sees sub-millisecond clock jitter between a
     frame's nominal timestamp and its swap start (`swap_start -
     frame_time_` goes slightly negative), so it logs and skips that
     frame's latency sample. Expected under the forced SwiftShader
     software-compositing path in `main.js`, where frame pacing is
     irregular; harmless either way.
   - `GLib-GObject: ... instance '0x...' has no handler with id 'NNN'`
     (`content/browser/browser_main_loop.cc`) — Chromium's
     `SetUpGLibLogHandler()` forwards GTK/GLib runtime warnings into its
     own `LOG(ERROR)`. This one is a signal-handler disconnect race
     inside Chromium's own GTK integration (native dialogs, window
     state, clipboard), reported in Electron apps on Linux for years.
   Neither affects behaviour. Suppressing them would require
   `--log-level=3`, which would also hide genuine errors, so they are
   left as-is.
