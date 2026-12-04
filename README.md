# Albuman

Folder-based music library manager (Electron). Point it at a library laid out
as `<root>/<Artist>/<Album>/` and it keeps tags, cover art and lyrics honest —
including a FLAC "honesty checker" that catches lossy audio dressed up as
lossless.

This is the Electron/Node port of the original Python Albuman backend; the
behavioural spec it implements is [BACKEND.md](docs/BACKEND.md).

> **AI agents:** read [AGENTS.md](AGENTS.md) before changing anything —
> working rules, hard rules, and the required commit format (enforced by a
> commit-msg hook and CI).

## Features

- **Playback (in progress)**: a full player mode alongside the manager —
  Spotify-style library browsing (artists, albums, search with cover
  tiles), per-album and per-track play actions, a now-playing bar with
  transport/seek/volume, a YouTube-Music-style queue (per-item album-art
  thumbnails, drag to reorder, click to jump, remove), and an expanded
  now-playing view with a pluggable visualizer (spectrum bars,
  oscilloscope, radial spectrum, level meter — click the canvas to
  cycle; the choice persists). **Playlists** are stored per library root: created,
  renamed, reordered and deleted in the manager's ♪ Playlists tab (tracks
  added from a Tags-tab selection), played and queued in the player mode,
  exported as `.m3u`. The queue can pop out into its own always-available
  window (media-player-style) that keeps working when you switch to the
  manager mode. On Linux, playback is exposed over **MPRIS2** — desktop
  media keys, shell player widgets and `playerctl` can control it (no
  session bus just means no media keys, everything else is unaffected).
  The manager shell shows the running queue in a read-only
  sidebar with a single play/pause button. Audio streams over an
  `albuman-media://` protocol
  that re-validates every request in the main process — only files inside
  the opened library root with a browser-decodable format (FLAC, MP3,
  M4A/AAC, OGG/Opus, WAV) are playable, and HTTP Range support makes
  seeking exact; formats the browser cannot decode (`.ape`, `.tta`, …)
  are surfaced as not playable rather than silently failing. The play
  queue persists between launches per library root. **Mode separation**:
  the `primary_mode` setting (default `manager`) picks which shell the
  app opens in; both switch live. The manager shell only shows a
  read-only "Now playing" sidebar while a queue runs — queueing and
  playback control live in the player mode, tag editing in the manager
  mode, and neither shell exposes the other's functions.
- **Library health issues**: a persistent per-root list of everything
  needing attention — missing or unsynced `.lrc` sidecars, incomplete
  tags, untaggable files, missing embedded/album/artist art — shown on
  the Home tab with an "open" button per issue that jumps straight to
  the album. The list is recomputed on every library load and after
  fixes, so repaired items drop out without a rescan.
- **Library scan** of `<root>/<Artist>/<Album>/` with a per-root JSON
  cache and incremental rescans (only changed albums are re-read; each
  root's cache survives restarts and root switches). Multi-disc albums
  (`CD1/`, `Disc 2/` subfolders) get an inferred disc number with per-disc
  track numbering, which the MusicBrainz fill uses for release pairing.
- **Tags**: 22-field vocabulary (title, artist, track/disc, album, dates,
  MusicBrainz ids, sort keys, …) across MP3 (ID3v2.3/2.4), FLAC/OGG/Opus
  (Vorbis), M4A/MP4 and WMA. Diff preview + confirmation before every write,
  automatic file-copy backups, paste-block bulk edit, and an embedded-picture
  type editor that relabels an MP3 cover (front/back/artist/…, the 22 ID3
  types) without touching the image bytes or any other frame.
- **MusicBrainz album fill**: search the release database and review the
  ranked candidates (score, dates, track counts) instead of only the top
  hit; a picked release can be remembered for that artist/album so the
  same correction is pre-selected next time. The chosen release's album
  fields, track titles/numbers and MB ids are offered as a reviewable
  tag-fill plan that commits through the same diff/confirm/backup flow.
- **Rename from tags**: batch-rename an album's files from tag values with
  a `{track} - {title}` template (artist/album/year tokens too), a full
  old→new preview, collision-safe unique names, and a recorded batch that
  can be undone (the undo log re-validates against the current tree).
- **Album & artist art**: fetch from MusicBrainz/Cover Art Archive, iTunes,
  Last.fm, Bandcamp, Wikipedia/Wikimedia, Deezer; extract from or embed into
  audio files; per-source "choose mode"; and an embedded-cover health
  check per album — missing/oversized/unsupported covers are listed with
  a reason and can be fixed from the folder art (downscaled to a ≤800 px
  JPEG front cover, backed up first). All online fetches (art, lyrics,
  MusicBrainz) share one polite HTTP layer: per-host rate limiting
  (1 req/s for MusicBrainz), `Retry-After` handling, and a day-long lookup
  cache with a reset button in Settings.
- **Lyrics**: LRCLib (synced + plain) and Genius scraping with hardened
  fetching — retried/politely rate-limited requests, cached lookups,
  karaoke/cover-version filtering, and `[offset:…]` compensation on
  fetched synced lyrics — `.lrc` sidecars,
  embedded USLT/SYLT lyrics, instrumental database, and a full
  embedded ↔ sidecar round-trip: copy `.lrc` → tags, copy tags → `.lrc`
  (previewed per track, refuses to overwrite an unconfirmed sidecar or
  downgrade a synced one), plus a sync-drift check that flags embedded
  timestamps running past the audio's end.
- **Exports**: the issue list and the whole-library track list export to
  CSV (UTF-8 with BOM for spreadsheets) or TXT via a native save dialog.
- **Duplicates report** (read-only): same-audio groups found via the FLAC
  STREAMINFO MD5 (served from the check cache — no re-probing) and
  MusicBrainz track ids, plus weaker title+duration hints, each ranked by
  quality (format/size/stream info) with the best copy marked; album
  completeness (gappy 1..N numbering) is classified alongside. Nothing is
  ever moved by the report.
- **Backup browser**: every pre-write backup session is browsable with a
  per-track diff (identical / differs / missing since the backup), and any
  single track — or the whole album — can be restored from it; tag-write
  batches made by **Rename from Tags** have their own per-session undo.
- **Settings**: lyrics/art sources managed as ordered checkbox lists with
  human labels (no hand-typed internal ids), custom LRCLib-compatible
  instances and image URL templates, choose mode, remux-backup option,
  worker-thread count (1–16; more threads run heavy actions in parallel).
- **Auto-update** (packaged builds): checks GitHub Releases on startup,
  downloads in the background and shows a small `⬆` pill in the topbar.
  The pill opens the update window — the commit list between the running
  and the new release tag — with three explicit choices: install and
  restart, install on exit, or cancel. Nothing installs without the
  user's pick.
- **FLAC check & remux**: identify the real container/codec of a file,
  verify (`flac -t` / decoded MD5), detect lossy sources by spectral shape
  (`--deep`), and losslessly remux FLAC-in-MP4 etc. into native FLAC.
  In the app, Verify and Look for lossy source are on by default — a
  header-only pass is the weakest version of the check; turn either off
  for a faster scan. (The CLI keeps `-v`/`--deep` opt-in.)
  In the app a check keeps running in the background after you close the
  FLAC Check window: the toolbar button shows a circling outline while it
  runs, then turns green (no issues) or red (issues found) with the
  verdict. The window streams live per-file progress (progress bar and
  results as they arrive), and clicking a track opens a detail view with
  an annotated spectrogram — the suspected cutoff frequency is marked on
  the image and a plain-language verdict explains why the track does or
  does not look like a fake. Results are grouped collapsibly by artist
  and album (following the `<Artist>/<Album>/` layout), with status
  filter chips (issues / bad / lossy / needs remux), a file-name search,
  and collapse-all/expand-all for navigating large libraries. Remuxing
  writes verified native-FLAC copies beside the originals and shows a
  review panel (sizes, decoded-MD5 comparison against the source); only
  then can you replace the originals under their own names — by default
  the old files are deleted once the verified swap succeeds (a Settings
  option preserves them as `*.container-backup`) — or discard the copies.
  The detector ships with tuned defaults and can also be **trained**:
  present your own labeled fakes/genuine files in the app
  ("Train detector…") and it learns the thresholds that separate them —
  or point it at an unlabeled folder you know the truth about
  ("Guess & correct…"), fix the rows it gets wrong, and let your
  corrections do the training. You can also **generate your own training
  material** from known-good FLACs ("Generate material…"): each source is
  copied as a `[good]` file, transcoded to an MP3 (bitrate selectable,
  optionally kept as a `[fake src]` reference), and the MP3 is re-encoded
  into a `[fake]` FLAC — the same recipe as the shipped corpus, with the
  truth recorded in `training-manifest.json` and mirrored in the file
  names. "Blind-run & self-correct" then judges the folder without
  knowing anything, self-corrects its guesses against the manifest, and
  learns — after which the folder opens in the normal Guess & correct
  window for review and manual fixes. Nothing is applied without
  Apply & Save. Measurements run in the background with
  live per-file progress — closing the training window does not cancel
  them, and reopening shows the ongoing run and its results. The shipped
  defaults always remain the fallback.
  Check results are cached per folder (size+mtime snapshot, like the
  library cache): the first check is the slow one, later checks re-probe
  only new or changed files — a cached deep+verify report also answers
  weaker header-only passes. The cache can be reset in Settings.
  See [SPECTRAL_RESEARCH.md](docs/SPECTRAL_RESEARCH.md).
- **Repair**: fix duplicate TXXX frames shadowing standard frames and empty
  APIC MIME types in MP3s, in place, preserving every other tag byte. The
  scan drafts the fixes and asks for confirmation before writing anything;
  a backup session is made first unless you turn backups off, and the run
  continues in the background with live progress.
- **Change log**: draft/append a human-readable log of library additions,
  updates and removals.

## Requirements

- **Node.js ≥ 20** (tested on 24).
- **ffmpeg + ffprobe** on `PATH` — required for non-MP3 tag writes, art
  conversion/embedding, remux, spectrograms and decode verification.
- **flac** (optional) — enables full `flac -t` verification.
- Linux; config lives under `$XDG_CONFIG_HOME/albuman` (default
  `~/.config/albuman`).
- Optional: `LASTFM_API_KEY` environment variable to enable the Last.fm art
  sources.

## Install & run

```sh
npm install
npm start          # run the app
npm run dev        # run with DevTools open
```

The app renders in software (SwiftShader) by default to work around GPU
process crashes on some Mesa/radv systems. Opt back into hardware GL with:

```sh
ALBUMAN_GPU=1 npm start
```

## Library layout

```
<root>/
  <Artist>/
    artist.jpg                 (optional artist photo)
    <Album>/
      folder.jpg               (optional cover; several names recognised)
      01 - Track Title.flac
      01 - Track Title.lrc     (optional lyrics sidecar)
```

Track numbers and titles fall back to the filename (`01 - ` prefix stripped)
when tags are missing. Multi-disc folders (`CD1/`, `CD2/`) are scanned flat.

## CLI

```sh
npm run flaccheck -- check <path...> [-v] [--deep] [--json]
npm run flaccheck -- remux <path...> [--in-place] [--dry-run]
npm run changes -- --library <root> [--log <changes.txt>] [--json]
```

`check` exits non-zero when bad or suspect files are found; `remux` only ever
stream-copies (never re-encodes) and verifies the result before publishing.
`changes` defaults to `~/Music` and `~/Music/changes.txt`.

## Configuration

`~/.config/albuman/` (or `$XDG_CONFIG_HOME/albuman/`):

| File | Purpose |
|---|---|
| `settings.json` | last library root, primary shell mode (`primary_mode`: manager/player), default visualizer (`visualizer`), source order + custom sources, choose mode, remux-backup option, worker-thread count, UI theme (`theme`; with `follow_system` on, the choice reduces to the Default/Paper family and the light level follows the OS mode live), accent override (`accent_color`, hex — overrides the theme's accent, derived tints re-derive per theme), art-reactive background (`ambient`, default on — the window's tricolor derives from the playing track's art with a smooth crossfade; `ambient_colors`, 1–3, how many colours to derive) (written atomically) |
| `library_cache-<hash>.json` | one scan cache per library root (version 5: global + per-album signatures, multi-disc `disc` field) — each root reloads instantly between starts; a legacy single `library_cache.json` is migrated on first save |
| `flaccheck_cache-<hash>.json` | one FLAC check result cache per scanned folder — re-checks only probe new or changed files (reset via Settings) |
| `http_cache.json` | cached online lookup results (MusicBrainz, LRCLib, Genius — 24 h TTL, capped entries; reset via Settings) |
| `instrumentals.json` | instrumental database (`artist|title` keys) |
| `rename_log.json` | tag→filename rename sessions (last 20) — per-session undo |
| `mb_mappings.json` | remembered MusicBrainz release choices per artist/album |
| `training-manifest.json` | generated self-calibration material truth (per generated folder: `[good]`/`[fake]`/`[fake src]`) |
| `issues-<hash>.json` | persistent per-root library issue lists (Home tab) |
| `player_state.json` | persistent playback session (queue + position + shuffle/repeat/volume) — restored paused on the next launch under the same library root |
| `playlists-<hash>.json` | one playlist store per library root — create/rename/delete/reorder in the manager's ♪ Playlists tab, add tracks from a Tags-tab selection ("Add to Playlist…"), play/queue them in the player mode, export as `.m3u` |
| `backups/` | pre-write file-copy backup sessions (5 kept) |
| `albuman.log` | rotating log (1 MB × 3) |

## Safety model

- Every tag write shows a diff and asks for confirmation, and copies the
  affected files into a backup session first (restorable per session).
- The renderer is sandboxed and untrusted: file IPC only accepts paths inside
  the opened library (plus paths picked via native dialogs), external links
  are `http(s)`-only, and navigation/popups are denied. See
  [ARCHITECTURE.md](docs/ARCHITECTURE.md#ipc-trust-boundary).
- Remux verifies the candidate decodes and its decoded MD5 matches the
  source before replacing anything; the original is kept as
  `<name>.container-backup`.

## Tests

```sh
npm test
```

260 tests: tag vocabulary and ID3 splicing, library parsing, cache round-trips
and incremental rescan, backup/restore, the backend worker bridge, the IPC
trust boundary, the FLAC spectrogram/spectral heuristic, detector
calibration (threshold search, profile persistence and fallback), and the
media player (streaming protocol validation, queue model, session
persistence, playlists, visualizer registry, MPRIS helpers). ffmpeg-dependent
tests skip gracefully when ffmpeg is absent.

The spectral heuristic additionally has an end-to-end harness:
`node dev/spectral-validation/verify.js` scores the engine against a local
ground-truth corpus under `context/`. The corpus is gitignored and never committed; it is the owner's private reference set of FLACs, MP3s and WAVs that the heuristic is tuned to. If you wish to perform your own validation, build your own corpus: the script discovers audio files recursively under `context/fraud` and `context/real`, so artist and folder names are free-form — but all four categories are required. The expected layout of the context directory is:

```
context/
  fraud/
    <artist>/
      <any folders>/
        <track>.flac
        <track>.wav
  real/
    <artist>/
      <any folders>/
        <track>.flac
        <track>.mp3
```

Every FLAC and WAV under `fraud/` must fire (be flagged as lossy-sourced),
every FLAC under `real/` must pass, and the real MP3s are a sensitivity
reference only — reported, never scored. A missing or empty category fails
the run.

## Packaging

```sh
npm run dist            # AppImage + deb + rpm into dist/
npm run dist:appimage   # single target
```

The deb/rpm packages declare `Depends: ffmpeg, flac`; the AppImage expects
them on the system (the app reports clearly when a binary is missing).
ffmpeg is deliberately not bundled — it is large and GPL-licensed, and every
distro ships it.

**Fedora note:** electron-builder's bundled `fpm` (portable Ruby) needs the
legacy `libcrypt.so.1`, which recent Fedora no longer ships by default.
Install it once with `sudo dnf install libxcrypt-compat`, or without root:

```sh
dnf download libxcrypt-compat
rpm2cpio libxcrypt-compat-*.x86_64.rpm | cpio -id
LD_LIBRARY_PATH=$PWD/usr/lib64 npm run dist -- --publish never
```

## Releasing

Releases are built **locally** — CI runs the tests only and never builds
or publishes packages. To publish a release:

```sh
npm version patch       # bumps package.json, commits, and tags vX.Y.Z
                        # (use minor / major for bigger jumps)
git push origin master vX.Y.Z     # CI runs the tests; it builds nothing
GH_TOKEN=<pat> npm run dist -- --publish always
```

The final step builds all three packages **and publishes the GitHub
Release** with them, including `dist/latest-linux.yml` — the manifest the
app's auto-updater reads, so it is not optional. Give the token
fine-grained write access (*Contents: read & write*).

To publish through the web UI instead, run `npm run dist -- --publish
never` and attach `dist/*.AppImage`, `dist/*.deb`, `dist/*.rpm` **and**
`dist/latest-linux.yml` to a release for the tag (Releases → Draft a new
release → choose the tag → upload → Publish). Without the manifest on the
release, installed apps will never see the update.

The auto-updater reads releases with the app's own identity — no token is
shipped to users — so **the repository and its releases must stay
public**; a private repo makes installed clients' update checks fail
(they will show the notifier error, nothing worse). The update window's
change list is fetched from the public GitHub compare API between the two
`v*` tags, which is why the release tags matter.

Notes: on Fedora, deb/rpm need `sudo dnf install libxcrypt-compat`
first (see the note above); moving an already-pushed tag requires
`git push --force origin vX.Y.Z`.

CI (`.github/workflows/build.yml`) runs the commit-message lint and the
tests on every push and tag; it builds nothing. The icon at
`build/icon.png` is a placeholder — replace when convenient. (The license
field is set per the owner's choice.)

## Documentation

- [ARCHITECTURE.md](docs/ARCHITECTURE.md) — process model, module map, data flow,
  threading rules, extension points.
- [BACKEND.md](docs/BACKEND.md) — the behavioural specification of every backend
  operation (the source of truth for porting or reimplementation).
- [SPECTRAL_RESEARCH.md](docs/SPECTRAL_RESEARCH.md)
  — the spectral lossy-detection heuristic: case-study narrative, research
  log, numbers, lock-in.
- [report.md](docs/report.md) — the 2026-11 code review this cleanup round came
  from, with remediation status.
- [CROSS_PROJECT_IDEAS.md](docs/CROSS_PROJECT_IDEAS.md) — draft survey of
  candidate features from the sibling projects; not scheduled work.
