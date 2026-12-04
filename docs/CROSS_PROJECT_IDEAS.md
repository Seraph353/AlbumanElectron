# Cross-project feature report (draft)

**Date:** 2026-11-29
**Status:** Tier A adopted and implemented 2026-12-03 (owner-approved) — see §9 for the implementation record; §1–§8 remain as the original survey. Not scheduled: Tier B/C, C12.
**Scope:** every reusable idea found in the sibling projects under the git workspace that could plausibly be added to AlbumanElectron. This is a catalogue, not a promise to implement it.

All paths below are **workspace-relative**: `AlbumanElectron/...` is this app, `LyricMan/...`, `MusicMan/...` etc. are sibling projects. Function names are given so each claim can be checked in source. Effort: **S** ≤ half a day, **M** a few days, **L** a week or more for one contributor. "Partial" means AlbumanElectron has an adjacent primitive, not the complete feature.

## 1. Method and deduplication baseline

Surveyed: `Albuman` (Python original), `AlbumanElectron`, `LyricMan`, `LyricPull`, `MusicMan`, `Musicsort`, `MusMan`, `musmanme`, `Musicbrainzprepper`, `intellectual`, `Genie`, `moodalike`, `last`, `last2yt`, `LastfmHistogram`, `YTHistogram` (+ copy), `lastgraph`, `Histomerge`, `scrobbleext`, `scrobblefm`, `Scrobl`, `DiscRadio`, `DiscStreamYT` (+ `DiscMan`), `Icecast`, `RtspStream`, `StreamOverlay`, `AudioVisual`, `summary`, plus a glance at the non-media folders.

Evidence used: READMEs, docs, and source files/functions. No runtime testing was done; this is a read-only survey.

Already present in AlbumanElectron, so **not** a new addition by itself:

- library scan, per-root cache v4, incremental rescan, canonical `.lrc` paths (`src/backend/library.js`);
- 22-field tag vocabulary, diff/plan/confirm/backup/write tail (`src/backend/tags.js`);
- paste-block bulk tag edit and clear-field; artist-folder rename;
- MusicBrainz album fill (`src/backend/mb.js`) via one release in a review modal;
- album/artist art sources, choose mode, extract/embed, custom sources (`src/backend/art.js`, `src/backend/sources.js`);
- LRCLib + Genius lyrics, `.lrc` sidecars, embedded USLT/SYLT, instrumental DB, strip-timestamps button (`src/backend/lyrics.js`, `renderer/renderer.js`);
- FLAC check, verify, spectral detection, spectrogram, trained detector, verified remux (`src/backend/flaccheck.js`, `calibrate.js`, `remux.js`);
- MP3 TXXX/APIC repair, change-log drafting, rotating log, per-channel progress for FLAC/repair/calibration;
- global "Bulk Actions" modal (fetch all missing lyrics LRCLib-only, download art for all albums, embed art for all albums) — **global only**, no selection or per-item source choice.

The app's own roadmap is `AlbumanElectron/docs/report.md` §8 (open items) and `AlbumanElectron/docs/report-findings.md` §5 (feature ideas); candidate IDs below point at the matching item where one exists.

## 2. Summary catalogue

### Tier A — high fit (natural extensions of the album-manager identity)

| ID | Candidate | Source project(s) | Effort | Novelty | Roadmap link |
|---|---|---|---|---|---|
| C01 | Tag→filename rename with preview + undo log | `MusicMan` | M | New | §5.2 |
| C02 | Duplicate / quality / completeness planner | `Musicsort` | L | New | §5.3 |
| C03 | Backup/undo browser with per-session diff + per-track restore | `MusicMan`, `Musicsort`, `Albuman` | M | Partial | §5.5 |
| C04 | Multi-disc (`CD1`/`CD2`) inference | `Musicsort` | M | New | §5.9 / §8 B12 |
| C05 | Persistent missing-lyrics/art/embed issue lists + sidecar hygiene | `LyricMan` | M | Partial | §5.6 |
| C06 | LRCLib/Genius fetch hardening (retry, scoring, sync detection) | `LyricMan`, `DiscStreamYT` | M | Partial | §5.7 |
| C07 | Embedded lyrics round-trip + sync-drift check | `Albuman` | M | Partial | §5.7 / Q10 |
| C08 | Embedded cover health scan/fix | `LyricMan` | M | Partial | §5 art |
| C09 | MusicBrainz candidate review + proposal/vote auto-accept | `moodalike`, `scrobblefm` | L | Partial | §5.1 follow-up |
| C10 | Shared provider rate limiting + lookup cache | `MusMan`, `LyricPull`, `last2yt` | M | Partial | architecture |
| C11 | Generic long-job progress / cancel / ETA | `LyricMan`, `last2yt` | M | Partial | §8 polish |
| C12 | Root watcher + cache validation | `LyricMan`, `DiscRadio` | M–L | New | §5.4 |
| C13 | Filename/path sanitizers and collision handling | `MusicMan` | S | New | supports C01 |
| C14 | Selection-aware bulk queue with per-item source choice | `Albuman` | M | Partial | bulk modal |
| C15 | Embedded picture-type (APIC) editor UI | `Albuman` | S–M | Partial | §4.5 |

### Tier B — medium fit / stretch

| ID | Candidate | Source project(s) | Effort | Marker |
|---|---|---|---|---|
| C16 | Last.fm tag → genre / tempo / mood suggestions | `moodalike`, `MusMan` | M–L | metadata enrichment |
| C17 | Local descriptor + similarity schema (`genre`/`tempo`/`mood`, reviews) | `moodalike` | L | `social-only` unless trimmed |
| C18 | Persistent translation map + ambiguous correction review | `scrobblefm`, `Scrobl` | L | review pattern |
| C19 | Art resolution ranking + best-MB-recording cover | `LyricPull`, `LastfmHistogram` | M | art quality |
| C20 | Genius image proxy/resize + lyric-text cleaner | `intellectual`, `DiscStreamYT` | M | brittle scraping |
| C21 | CSV/TXT exports of issues and track lists | `LyricMan` | S | export |
| C22 | Cached library metadata for local art resolution/serving | `DiscRadio`, `DiscStreamYT/DiscMan` | S–M | small reusable pattern |
| C23 | Background Last.fm→YouTube mapping jobs + SQLite cache | `last2yt`, `Histomerge` | L | `web-app` |
| C24 | Listening histograms / recap | `LastfmHistogram`, `YTHistogram` | M | `stats-only` |
| C25 | Whisper transcription → generated `.lrc` from audio | `summary` | L | `stretch`, heavy deps |
| C26 | Playback session snapshots, quota pruning, prefetch | `DiscStreamYT` | L | `playback-only` |
| C27 | Standalone Last.fm-compatible scrobble proxy companion | `scrobblefm`, `Scrobl` | L | `web-service-only` |

### Tier C — low fit / recommended skip

| ID | Candidate | Source | Why skip |
|---|---|---|---|
| C28 | DM-controlled YouTube→Icecast/RTSP bots | `Icecast`, `RtspStream` | playback/streaming, external services, tokens |
| C29 | Discord radio queue + cover endpoints | `DiscRadio` | playback coupling; only C22 is reusable |
| C30 | OBS current-media overlay | `StreamOverlay` | Windows WinRT, different domain |
| C31 | WASAPI loopback visualizer | `AudioVisual` | platform-specific playback visualisation |
| C32 | Stackable image effects / background removal | `ImageControl` | image editing, not library metadata |
| C33 | Minecraft proximity voice (VAD, gain, RNNoise) | `simple-voice-chat` | unrelated platform and stack |
| C34 | Process-launcher/tray log merger | `slskdman` | Windows-only utility, marginal value |
| C35 | 2007 Django Last.fm graphs | `lastgraph` | README says it is kept only for posterity |
| C36 | Generic M3U playlist export | app §5.12 + `DiscRadio` queue | cheap but weak cross-project source; own backlog item |
| C37 | Shell/zip/scaffold leftovers | `last`, `pw`, `flows`, `Python`, `spawnrand`, `vibealike`, `mkdocs`, `New folder*` | no reusable music feature |

## 3. Tier A — detailed proposals

### C01 — Tag→filename rename with preview + undo log

- **Source:** `MusicMan/musicman/scheme.py` (`NamingScheme.build_relative_path`), `MusicMan/musicman/operations.py` (`find_audio_files`, `plan_renames`, `apply_plans`, `write_undo_log`, `undo_from_log`), `MusicMan/musicman/pattern_infer.py` (`infer_filename_pattern`).
- **Idea:** plan `NN - Title.ext` (or a user template) from tag values, show every old→new path, apply atomically where possible, write a JSON undo log that can reverse a batch.
- **Fit:** new `src/backend/rename.js` operating on the scanned model; reuse `tags.js` only for reading values (never for writing tags). Renderer gets a preview table in the album/tags tab; every apply goes through the existing confirm→backup tail. Pair with C13 before writing paths.
- **Work:** M. New IPC channels (`rename:plan`, `rename:apply`, `rename:undo`) following the three-part channel rule; trust checks must stay inside the opened root.
- **Risk:** collisions, case-insensitive filesystems, long paths, interrupted batch. Undo must be validated against the current tree, not blindly trust the log.

### C02 — Duplicate / quality / completeness planner

- **Source:** `Musicsort/musicsort_core.py` (`quality_score`, `dedupe_by_track_id`, `compute_album_completeness`, `is_complete_album`, `plan_moves`, `execute_moves`, `restore_from_backup`).
- **Idea:** group same-audio files (decoded MD5 already computed by `flaccheck`, plus MusicBrainz track IDs), rank by bitrate/sample rate/channels/duration/size, and report "same audio in N albums" plus Complete/Incomplete album classification with a reversible move plan.
- **Fit:** `src/backend/flaccheck.js` already produces decoded MD5s; a new read-only `duplicates:scan` can reuse the cache. Renderer gets a health/dashboard view; any move is a *plan* first and uses C03's undo records.
- **Work:** L. New model fields or a separate result store; large destructive moves need their own backup mechanism (current backup copies files, it does not record moves).
- **Risk:** false-positive grouping on MBIDs, huge libraries, destructive reorganising. Keep the first version **report-only**.

### C03 — Backup/undo browser with per-session diff and per-track restore

- **Source:** `MusicMan/musicman/operations.py` (`write_undo_log`, `undo_from_log`), `Musicsort/musicsort_core.py` (`restore_from_backup`), `Albuman/albuman/tags.py` (Restore Backup session list), `AlbumanElectron/src/backend/tags.js` (existing file-copy backup sessions, 5 kept).
- **Idea:** first-class browser over `~/.config/albuman/backups`: session manifest, per-track old→new diff, restore one track or a whole session, and a general undo command for rename/move operations.
- **Fit:** direct extension of `tags:backup`/`tags:restore`; the renderer already has a minimal restore modal (`openRestore` in `renderer/renderer.js`) but no diff view.
- **Work:** M. New read-only channels for listing/inspecting sessions; restore reuses the existing trust-checked write path.
- **Risk:** restoring over newer edits; manifest drift after a rename (pair with C01/C02 undo logs).

### C04 — Multi-disc (`CD1`/`CD2`) inference

- **Source:** `Musicsort/musicsort_core.py` (CD-aware tree planning), combined with the app's own §8 B12 finding.
- **Idea:** detect `CD1/`, `CD2/`, `Disc 1/` subfolders, infer `discnumber`, and keep per-disc track numbering instead of scanning the folder flat.
- **Fit:** `src/backend/library.js` scan + `src/backend/tags.js` vocabulary; the MusicBrainz fill already writes `discnumber` for multi-media releases, so this closes the gap between scan and fill.
- **Work:** M. Cache payload shape changes → bump `CACHE_VERSION` (see `ARCHITECTURE.md` "Cache").
- **Risk:** albums that use CD folders for non-disc purposes; must be a reviewable plan, not a silent tag write.

### C05 — Persistent issue lists + sidecar hygiene

- **Source:** `LyricMan/scanner.py` (`_is_instrumental_lrc`, `_expected_lrc_for`, `_resolve_lrc_path`, `_lrc_exists`, `find_missing_lrcs`), `LyricMan/fetch_lrc.py` (`mark_instrumental`, `mark_instrumentals_bulk`), `LyricMan/main.py`/`actions.py` (serialise/deserialise per-root missing lyrics/art/embed lists, `rescan`, action completion).
- **Idea:** persist a per-root list of missing/non-synced `.lrc` sidecars, missing album/artist art and bad embeds; let fixes remove items from the list without a full rescan.
- **Fit:** extends the scanned model (`lrc_path`, `lrc_synced`, `instrumental`, `art_file`) and `src/backend/changes.js`-style JSON state. Renderer gets a filterable health view (app §5.6).
- **Work:** M. Needs explicit "rescan issues" semantics and cache invalidation on action completion.
- **Risk:** stale issue lists; false "missing" on alternate sidecar naming — reuse `library.lrcPathFor()` rather than re-deriving paths (AGENTS.md B10).

### C06 — LRCLib/Genius fetch hardening

- **Source:** `LyricMan/fetch_lrc.py` (`_get_lrclib_session`, `_LoggingRetry`, `_pick_best_result`, `query_lrclib`, `get_lyrics_text`, `parse_lrc_headers`, `is_synced_lrc_text`, `fetch_synced_lyrics`), `DiscStreamYT/lyricscrape.py` (`get_lyrics_page` and cleaning helpers).
- **Idea:** retry/backoff with `Retry-After`, result scoring and metadata cleaning, sync detection/header parsing, and a configurable Intellectual fallback instead of the current single Genius scrape.
- **Fit:** `src/backend/lyrics.js` already has `lrclibExact`, `lrclibSearch`, `similarity`, `geniusLookup`, `geniusScrape` — this is a hardening pass, not a new subsystem. Reuse `src/backend/sources.js` for any new fallback source.
- **Work:** M.
- **Risk:** rate limits and brittle HTML selectors; keep scraped results in the existing `[review]` flow (never auto-save them).

### C07 — Embedded lyrics round-trip + sync-quality check

- **Source:** Albuman's "Lyrics in Tags" action (`Albuman/README.md`, `Albuman/albuman/tags.py`) — copy `.lrc` → embedded lyrics, embedded lyrics → `.lrc`, clear; plus app §5.7/Q10.
- **Idea:** implement the missing **tags → `.lrc`** direction, and flag drift between embedded SYLT/USLT timestamps and the sidecar or track duration.
- **Fit:** `BACKEND.md` §4.6 already specifies per-format embedded lyric storage; `tags.js` is the only tag reader/writer. Renderer adds a button beside the existing strip/save actions.
- **Work:** M.
- **Risk:** overwriting a good sidecar with a worse embedded copy — always preview and confirm, and keep the backup session.

### C08 — Embedded cover health scan/fix

- **Source:** `LyricMan/embed_scanner.py` (`find_tracks_with_bad_embeds`, `_preferred_folder_art`, `_resize_to_800_jpeg`, `_mp3_set_front_cover`, `fix_embed_for_file`).
- **Idea:** scan for missing/wrong/oversized/unsupported embedded covers; prefer the folder's `folder.jpg`, downscale to ~800 px JPEG, and fix only the front-cover frame.
- **Fit:** `src/backend/art.js` already extracts/embeds art and validates images; add a read-only scan plus a confirm→backup→write plan that reuses `tags.id3bin`.
- **Work:** M. Renderer needs a results table with per-file "why".
- **Risk:** destructive tag writes and format limits; never resize or replace files without an explicit per-file decision.

### C09 — MusicBrainz candidate review + proposal/vote auto-accept

- **Source:** `moodalike/src/moodalike/main.py` (`find_musicbrainz_release_group_matches`, `overall_score`, `compute_proposal_net_score`, `accept_proposal`), `moodalike/schema.sql` (`description_proposals`, `proposal_votes`), `scrobblefm/app.py` (`_queue_ambiguous_review`).
- **Idea:** show several ranked MB candidates (with match score and evidence) instead of applying the top release; let the user correct one and remember the correction. The proposal/vote idea is the social variant; locally it reduces to "suggestion → accepted mapping".
- **Fit:** extends `src/backend/mb.js` search and the existing review modal in `renderer/renderer.js`; commit still goes through `tags:plan` → confirm → backup → write.
- **Work:** L (M if only the multi-candidate UI is built).
- **Risk:** external API politeness, wrong release pairing, state store for accepted mappings (JSON, not a database — see C17).

### C10 — Shared provider rate limiting + lookup cache

- **Source:** `MusMan/musman/providers.py` (`_RateLimitedService`, `_check_rate_limit`, `_sleep_if_needed`), `LyricPull/scripts/lrcrt.py` (`rate_limited_request`), `last2yt/server/lib/db.js` (`upsertCache`, `getCache`).
- **Idea:** one HTTP wrapper with per-host rate limits, `Retry-After`/remaining-header handling, timeouts, and a small persistent query→result cache.
- **Fit:** `src/backend/art.js` has UA/timeout, `mb.js` has 1 req/s politeness — centralise those in a new `src/backend/http.js` used by art, lyrics and MB.
- **Work:** M. Settings additions go through `settings:merge` (AGENTS.md B11).
- **Risk:** stale cached art/lyrics; cap TTL and add a cache reset next to the existing FLAC cache reset.

### C11 — Generic long-job progress / cancel / ETA

- **Source:** `LyricMan/progress.py` (`ProgressMixin`, `_progress_start`, `_progress_update`, `_record_eta_sample`), `last2yt/server/lib/jobs.js` (`enqueueJob`, `pump`, `requestCancel`, `updateJob`).
- **Idea:** a single job runner with determinate progress, ETA sampling and cooperative cancellation, reused by bulk lyrics/art and future renames.
- **Fit:** the app already streams `flaccheck:progress`, `repair:progress` and `calibrate:progress`; generalise that pattern rather than adding a fourth bespoke channel. Jobs live in renderer state so closing a window does not cancel them (as detector training already does).
- **Work:** M. Cancellation must be checked inside worker loops; new events need preload allowlisting.
- **Risk:** partially applied batches on cancel; define "cancel = stop after current item" semantics.

### C12 — Root watcher + cache validation

- **Source:** `LyricMan/watcher.py` (`WatcherMixin`, `_snapshot_root`, `_start_watcher`), `DiscRadio/bot.py` (`scan_library` cache validation).
- **Idea:** watch configured roots (with mtime/size polling fallback) and auto-rescan changed albums; validate that cached files still exist before serving them.
- **Fit:** `src/backend/library.js` cache v4 already has per-album signatures; a watcher only needs to invalidate/refresh changed folders. Optional toggle in Settings.
- **Work:** M–L.
- **Risk:** refresh storms from art/lyrics writes, editor saves and network drives; debounce and ignore sidecar writes made by the app itself.

### C13 — Filename/path sanitizers and collision handling

- **Source:** `MusicMan/musicman/utils.py` (`sanitize_filename`, `coerce_int`, `parse_year`, `ensure_max_length`, `unique_path`, `normcase`).
- **Idea:** shared helpers for safe names, year normalisation, max-length enforcement and collision-free unique paths.
- **Fit:** small `src/backend/paths.js`; a prerequisite for C01 and for any future export/organise feature.
- **Work:** S. Pure functions, easy to unit-test.
- **Risk:** reserved names and case-insensitive collisions; keep the helpers in one place so every feature uses the same rules.

### C14 — Selection-aware bulk queue with per-item source choice

- **Source:** `Albuman/README.md` "Bulk Actions" (multi-select albums/artists without changing pane selection, per-item queue, choose source image, extract art, set embedded artwork types, bulk "Lyrics in Tags").
- **Idea:** replace/extend the global Bulk modal with a queue built from the current selection: each row shows the chosen source, action and result; skip/retry individual items.
- **Fit:** renderer change over `allAlbums()` bulk actions; uses existing `art:fetch*`, `lyrics:fetch` and C07/C15 backends plus C11 job state.
- **Work:** M.
- **Risk:** modal state complexity; keep the LRCLib-only rule for bulk lyric auto-save.

### C15 — Embedded picture-type (APIC) editor

- **Source:** `Albuman/README.md` Tags tab → "Artwork Type..." (change ID3 picture type of the first embedded image; preserve additional images; MP4 reported as front cover).
- **Idea:** let the user relabel an embedded cover as front/back/artist/media/etc. without touching other pictures.
- **Fit:** `BACKEND.md` §4.5 and `tags.js` already model pictures and expose `setPictureType()` (`src/backend/tags.js:918`); only the renderer dialog is missing.
- **Work:** S–M.
- **Risk:** files with several pictures — only the selected one may change type.

## 4. Tier B — medium fit and stretch proposals

**C16 — MB/Last.fm metadata suggestions.** `moodalike/src/moodalike/main.py` (`infer_genre_from_tags`, `infer_tempo_from_tags`, `infer_mood_label`), `MusMan/musman/service.py` (`enrich_from_musicbrainz`, `enrich_tags`). Suggest `genre` and `bpm` from Last.fm tags and present them like the MusicBrainz fill plan. Mood has no 22-field slot; it would need a custom `TXXX:MOOD` decision. M–L; risk of inconsistent external tags.

**C17 — Local descriptor/similarity schema.** `moodalike/schema.sql` (`albums`, `tracks`, `similarities`, `reviews`, `activities`), `moodalike/src/moodalike/db.py`. A structured, local-only store for genre/tempo/mood, "similar albums" and reviews. Only worthwhile if the owner wants a discovery feature; the SQLite/social parts conflict with the app's no-database design and album-manager scope. L, `social-only`.

**C18 — Translation map + ambiguous review queue.** `scrobblefm/app.py` (`_queue_ambiguous_review`, `_process_lastfm_ytmusic_enrichment`), `Scrobl/README.md`, `Scrobl/ROUTES.md`. Keep source-pair → canonical artist/title mappings and queue low-confidence corrections for review instead of auto-applying. Locally this would improve lyric/MB lookup after renames; reuse the existing `[review]` row pattern. L; needs a persisted JSON store and careful scoping (global vs per-library).

**C19 — Art resolution ranking.** `LyricPull/scripts/lrcrt.py` (`get_image_resolution`, `download_image`, `find_and_download_album_art`), `LastfmHistogram/server/index.cjs` (`coverArtUrl`, `pickBestRecording`). Compare candidates by pixel dimensions and pick the best MB recording/cover rather than the first hit. M; cap image size and keep magic-byte sniffing from `art.js`.

**C20 — Genius image proxy + text cleaner.** `intellectual/src/api.rs` (`image`), `intellectual/src/lyrics.rs` (`lyrics`), `DiscStreamYT/lyricscrape.py`. Proxy/resize Genius images and improve referent handling/cleaning of scraped lyric HTML. M; brittle selectors and terms-of-service concerns; keep as an optional source.

**C21 — CSV/TXT exports.** `LyricMan/actions.py` (`export_results`, `export_tracklist`, `_export_csv`, `_export_txt`, `_export_art_csv`, `_export_art_txt`). Export issue lists and track lists for auditing. S; needs `dialog:save`-style path validation and an encoding decision (UTF-8 with BOM for spreadsheet friendliness).

**C22 — Cached local art resolution/serving.** `DiscRadio/bot.py` (`get_meta`, `scan_library`, `find_image`, `artist_thumb`, `album_thumb`), `DiscStreamYT/DiscMan/README.md`. Use the library cache to resolve `artist.jpg`/`cover.jpg` without re-reading tags. S–M; mostly a pattern the app already follows, so likely only useful if a web preview/remote-control view is added.

**C23 — Background mapping jobs + cache.** `last2yt/server/lib/jobs.js` (`enqueueJob`, `pump`, `runJob`, `fetchScrobbles`, `ytSearch`, `mapToHistoryItem`), `last2yt/server/lib/db.js`, `Histomerge/merge_watch_history.py` (`dedup_key`, `merge_histories`). Only relevant if scrobble/history import becomes a feature; otherwise overlaps C11 generically. L, `web-app`.

**C24 — Listening histograms/recap.** `LastfmHistogram/src/utils/histogram.ts` (`buildHistogram`, `getRangeBounds`), `stats.ts` (`computeStats`, `computeRecapStats`), `YTHistogram/README.md`. Zero-filled day/week/month buckets, top artists/songs, recap metrics. M, `stats-only` — needs a listening-history source the app does not have.

**C25 — Whisper transcription → `.lrc`.** `summary/video_summarizer/ffmpeg_utils.py` (`ensure_ffmpeg_available`, `probe_audio_streams`), `summary/video_summarizer/vad.py` (`has_speech`), `summary/README.md`. Generate timestamped lyrics for tracks with no source lyrics using speech detection + transcription (SRT→LRC). High user value for a lyrics manager but L effort, heavy Python/model dependencies, and accuracy/licensing questions; only the ffmpeg-availability pattern is directly reusable. `stretch`.

**C26 — Session snapshots/quota/prefetch.** `DiscStreamYT/stream.py` (`enforce_sessions_dir_quota`, `prune_history`, `schedule_precache_entire_queue`, `_prefetch_worker`, `save_session`). Reusable only as a robustness pattern for long jobs (C11); the playback semantics are out of scope. L, `playback-only`.

**C27 — Standalone scrobble proxy companion.** `scrobblefm/README.md`, `Scrobl/ROUTES.md`. A separate Last.fm-compatible service with client credential isolation and an ambiguous-review UI. Useful to the owner's wider setup, but not an AlbumanElectron feature; at most a link from Settings. L, `web-service-only`.

## 5. Explicitly not recommended

See Tier C table above. In short: `Icecast`/`RtspStream`/`DiscRadio`/`DiscStreamYT` are playback bots; `StreamOverlay`/`AudioVisual` are Windows-specific visual display; `ImageControl` is image effects; `simple-voice-chat` is a Minecraft mod; `slskdman` is a Windows launcher; `lastgraph` is a documented historical artefact; `Histomerge`/`last2yt`/`LastfmHistogram`/`YTHistogram` are history/stats tools; `lastfmtoyt`, `pw`, `websitethingyyt`, `flows`, `Python`, `spawnrand`, `vibealike`, `mkdocs` and the empty `New folder*` directories contain no reusable music-library feature.

Projects with **no substantially new reusable code**:

- `Albuman` — the Python original; most modules are already ported (the remaining deltas are C07, C14, C15).
- `Musicbrainzprepper` — only a sample tracklist file.
- `YTHistogram - Copy` — duplicate of `YTHistogram`.
- `Scrobl` — near-copy of `scrobblefm`; no new feature beyond C18/C27.
- `Genie` — lyrics scraper with a documented roadblock; superseded by the existing Genius source and C06.
- `cread` — a credentials note, not a project; no values copied into this report and nothing from it should be ported.

## 6. Suggested sequencing (owner decision required)

| Priority | Candidates | Rationale |
|---|---|---|
| P0 — cheap, isolated | C13, C15, C07, C21 | Small, testable, no new architecture; fill obvious gaps against the Python original. |
| P1 — core value | C01, C03, C04, C05, C06, C08, C09, C10, C11, C14 | Match or exceed the sibling tools while reusing the existing confirm/backup/progress flows. |
| P2 — larger but in scope | C02, C12, C16, C18, C19, C20, C22 | Need new state, read-only dashboards or external-service design; do after P1. |
| P3 — only on explicit request | C17, C23, C24, C25, C26, C27 | Scope expansion (social, stats, history, transcription, playback, server). |
| Skip | C28–C37 | Wrong domain, legacy, or no content. |

Dependency notes: C13 before C01; C03 before any bulk move (C02); C11 before C14 at scale; C10 before adding more external sources (C06/C09/C19/C20); C04 requires a cache-version bump.

## 7. Repo rules that apply when any candidate is implemented

From `AlbumanElectron/AGENTS.md` and `docs/ARCHITECTURE.md`:

1. No Electron imports in `src/backend/*`; those modules must run under plain Node in the worker, CLI and tests.
2. Every new IPC channel needs a worker (or main) handler, a `preload.js` allowlist entry, and — if it touches files — a trust rule in `main.js`'s `prepare` hook. Paths must stay inside the opened library or come from a native dialog.
3. `tags.js` remains the only tag reader/writer; reuse its ID3 splicer. Tag writes must preserve non-canonical metadata (B1 regression).
4. `.lrc` paths come from `lyrics:lrcPath`; do not re-derive them in the renderer (B10). Settings writes go through `settings:merge` (B11).
5. Do not re-tune the spectral thresholds; corpus growth (§8 item 3) needs the owner's private files.
6. For each implemented candidate: add tests, update `README.md` features/config tables, `docs/ARCHITECTURE.md` module map/flows, `docs/BACKEND.md` contracts, and `docs/report.md` §7/§8.
7. Run full `npm test` (plus `npm audit`) before calling work done; live-smoke-test network features. Commit format is mandated by `AGENTS.md` and the hook, but **pushing is the owner's job**.

## 8. Open questions for the owner

1. Which tier should be treated as the next work queue: P0, P1, or a specific subset?
2. Is a read-only health/dashboard view acceptable as the first step for C02/C05, or must repairs be in the same release?
3. Should the 22-field tag vocabulary gain `mood` (custom `TXXX`) for C16, or should enrichment stay limited to `genre`/`bpm`?
4. Are external services (scrobble proxy, Last.fm→YouTube jobs, Whisper models) wanted at all, or should C17/C23–C27 be deleted from this report?
5. For C25, is generated-lyric accuracy good enough to be useful, and is there a preferred local transcription stack?

## 9. Implementation record (2026-12-03, owner-approved)

The owner approved: **all of Tier A** (C01–C09, C11–C15), C02 as
**report-only**, C21 after C05, and **skipping Tier B/C entirely with C12
(root watcher) deferred**. Fifteen feature commits plus one lockfile-only
audit fix; one commit per candidate, message format per AGENTS.md.
`npm test` was green after every commit; the final count is **187/187**
(up from 103 at the start of the run).

### Foundations (no UI)

| ID | Commit | What landed |
|---|---|---|
| C13 | `a93c2a4` | `src/backend/paths.js`: `sanitizeFilename` (Windows-invalid/control chars, trailing dot/space, reserved device names incl. `LPT1.txt`-style stems), `coerceInt`, `parseYear`, `ensureMaxLength`, `uniqueName` (injectable exists check), `normcase` |
| C15 | `bfac663` | Artwork Type dialog rewritten: every embedded picture of the selected tracks with the 22 named ID3 types, per-picture dropdowns, only changed pictures written |
| C07 | `ff6c525` | `lyrics.js`: `maxLrcTimestampMs`/`overrunMs` (drift = stamps >5s past audio end), `embeddedLyricsInfo`, `planEmbeddedExport`, `exportEmbeddedToLrc`; sidecar path always via `lrcPathFor` (B10); refuses identical writes, requires overwrite confirmation, never downgrades a synced sidecar to plain. Channels `lyrics:embeddedInfo/planExport/exportFromTags` |
| C10 | `28b1f68` | `src/backend/http.js`: default UA, timeouts, per-host rate limiting (musicbrainz.org 1 req/s — mb.js's manual sleep removed), 429/503 retry honouring `Retry-After` (capped 30s), persistent `http_cache.json` (24 h TTL, 1000 entries, oldest pruned); art/lyrics/mb rewired; `http:resetCache` + Settings button |
| C11 | `5a842f6` | `src/backend/jobs.js`: token-registered jobs, `runItems` streams `{done,total,eta_ms}`, `checkCancelled` throws `.cancelled`, stop-after-current-item; control-message cancel broadcast (`jobs:cancel`) to all workers; generic `job:progress` event for channels outside `PROGRESS_EVENTS` |

### Core features

| ID | Commit | What landed |
|---|---|---|
| C01 | `fe5ce16` | `src/backend/rename.js`: `planRenames` (template `{track} {title} {artist} {albumartist} {album} {year}`, default `NN - Title`, collisions via `uniqueName`), `applyRenames` (sequential, root-validated, re-verifies targets), per-batch undo sessions in `rename_log.json` (last 20) with tree-validated `undoRenames`. Channels `rename:plan/apply/sessions/undo`; apply/undo trust-check every from/to in main's prepare; undo re-loads sessions from disk so the renderer can only name a timestamp. Renderer: Rename from Tags… modal |
| C03 | `59e5a06` | `tags.backupBrowse()`: sessions newest-first with per-file identical/differs/missing (size + sha1) and backup size/mtime; browser UI with per-track restore via the existing trust-checked `tags:restore` |
| C04 | `f2eb074` | B12: `collectAlbumFiles` — `^(cd|disc)[\s._-]*(\d{1,2})$` subfolders are discs, files carry an inferred `disc` (null elsewhere), scan order disc→track, cache payload carries `disc`, **CACHE_VERSION 4→5**, `reloadTrackTags` re-derives, MB fill pairs on tag discnumber then inferred disc |
| C05 | `002609a` | `src/backend/issues.js`: per-root issue lists (`missing_lrc`, `lrc_unsynced`, `incomplete_tags`, `untaggable`, `no_embedded_art`, `missing_album_art`, `missing_artist_art`) derived from the scan model, persisted as `issues-<sha1>.json`, recomputed on every load/fix; Home-tab health view with jump-to-album buttons; `issues:compute/get` (root must be the opened library; `trust.getLibraryRoot()` added) |
| C21 | `43af92d` | `src/backend/export.js`: issuesCsv/issuesTxt/tracklistCsv/tracklistTxt (UTF-8 BOM + CRLF, quote-escaping); writes only through `export:write` (main-side, `isDialogPath` only) fed by the new `dialog:saveFile`; Export… modal on the issues card |
| C06 | `89da856` | `lyrics.js`: `parseLrcHeaders`, `shiftLrc` (per-stamp rewrite, clamped ≥0), `normaliseSyncedLrc` applied to every fetched synced result (offset compensation, header dropped); `scoreLrclibCandidate` (synced-weighted, exact matches, duration ±2s, karaoke/cover/tribute/"made famous by" hard-skipped unless nothing else; remasters never flagged) |
| C08 | `fb41390` | `src/backend/coverfix.js`: `scanEmbeds` verdicts (missing/oversized >1000px/unsupported/untaggable/unreadable, MP4 presence-only), `fixEmbeds` embeds folder art or re-encodes the existing embed as ≤800px JPEG front cover via ffmpeg, backups first; progress via C11; Check Embedded Covers… on the album art tab |
| C14 | `27bd8bd` | Bulk Actions rewritten as a selection-aware queue (selected album/artist, else whole library): per-row action, per-item art source (`onlySource` filter added to `fetchAlbumArt`), skip/include, run/retry, live results; LRCLib-only bulk lyric auto-save preserved |
| C09 | `18ed778` | `mb.searchReleases` (≤10 ranked candidates via mapReleaseSummary), `fetchReleaseById`, `mb_mappings.json` accepted-choice store (`rememberMapping`/`acceptedMapping`, lowercased artist|album keys); candidate review modal → existing fill view unchanged |
| C02 | `5c99595` | `src/backend/duplicates.js`: report-only scan — same-audio groups from FLAC STREAMINFO MD5 served fresh-validated by `flaccache.cacheHit` (no re-probing) and MB track ids; weak hints (normalised title+artist, 2s duration bucket) across ≥2 albums; quality ranking (format tier → cached streaminfo → size, best copy marked); album completeness (continuous 1..N) + incomplete-tag counts. No moves, no writes |

### Verification

- Live smoke test through the new wrapper against real APIs: MB
  `searchReleases('Radiohead', 'OK Computer')` → 5 candidates, score 100
  top hit; `fetchReleaseById` → EMI / 33 tracks; LRCLib `Creep` → synced
  `ok` via `lrclib`; second identical call served from `http_cache.json`.
- `npm test` green after every commit (final **187/187**, up from 103);
  `npm audit fix` (lockfile-only, non-breaking) cleared a newly published
  `cross-spawn` critical in the electron-builder dev chain; the 7
  remaining advisories are dev-chain `tar`/`minimatch`, runtime
  unaffected.
- One transient calibrate timing flake was observed twice in full-suite
  runs and never in isolation — synthetic-corpus ffmpeg timing under
  parallel load, unrelated to this work (no http/lyrics involvement).
- Docs updated in the same commits: README (features/config),
  ARCHITECTURE.md (module map, IPC trust table, cache v5, flows),
  BACKEND.md (§3.2 discs, §4.5 note, §6 round-trip + hardening, §7
  `only_source`), report.md §7/§8.

### Not implemented (owner decision)

- **C12** root watcher — deferred (§8 item 1 of report.md).
- **Tier B (C16–C27)** and **Tier C (C28–C37)** — declined.
- **C02 moves** — the report stays read-only; moves need a reversible
  move-backup mechanism and explicit owner request.
