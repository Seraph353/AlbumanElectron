# Albuman — Backend Recreation Guide

Purpose: enable a fresh implementer in **any programming language** to
reimplement **every backend behaviour** without reading the UI. Frontend
(`renderer/`) is out of scope except where it imposes a contract on the
backend (trust policy, choose-mode, threading).

How to read this document: it is a **behavioural specification**, not a code
walkthrough. It was originally written against the Python reference
implementation (`albuman/*.py`, preserved history: Tkinter GUI, mutagen,
requests, Pillow, bs4); **this repository is the Electron/Node port that now
implements it**, and the spec below describes the port's observable behaviour
(bytes on disk, HTTP requests, strings returned) so you can reproduce it
with any ID3/MP4/Vorbis/ASF library, any HTTP client, any JSON library.
Python-era names are kept in parentheses only as historical cross-reference.

Canonical companions (do not duplicate; read first):

- `README.md` (repo root) — user-visible behaviour, library layout, CLI
  examples, install.
- `ARCHITECTURE.md` — process model, module map, data model, IPC trust
  boundary, key flows, threading rules, extension points, known issues,
  test layout.
- `SPECTRAL_RESEARCH.md` (case study + research log) — spectral heuristic:
  corpus, failed designs, sweep numbers, lock-in rule. Do not re-tune
  thresholds.

Code under description (this repository): `src/backend/util.js` (91),
`src/backend/library.js` (462), `src/backend/tags.js` (1229),
`src/backend/sources.js` (108), `src/backend/lyrics.js` (453),
`src/backend/art.js` (522), `src/backend/repair.js` (178),
`src/backend/flaccheck.js` (1116), `src/backend/flaccache.js` (90),
`src/backend/remux.js` (226),
`src/backend/changes.js` (180), `src/backend/rename.js` (173),
`src/backend/issues.js` (96), `src/backend/export.js` (102),
`src/backend/duplicates.js` (145), `src/backend/playlists.js` (146),
`src/backend/paths.js` (82), `src/backend/http.js` (138),
`src/backend/jobs.js` (59), `src/backend/mb.js` (149),
`src/backend/coverfix.js` (147), `src/backend/trainmat.js` (196),
`src/backend/calibrate.js` (299), `src/backend/spectral-profile.js` (48),
plus `src/backend-worker.js` (194, IPC dispatch) and `cli/flaccheck.js`
(101), `cli/changes.js` (25). The media player's backend side
(`src/player/queue-model.js`, `src/player-state.js`,
`src/media-protocol.js`, `src/mpris.js`) is specified in §14.

Dependencies (this port): `music-metadata` (tag reading), `node-id3`
(ID3 fallback writer), `electron-updater` (packaged auto-update, main
process only), `@jellybrick/dbus-next` (MPRIS; degrades silently with no
session bus), Node's built-in `fetch` (HTTP, wrapped by `http.js`).
External binaries:
`ffmpeg`/`ffprobe` (non-MP3 tag writes via stream-copy, decode, MD5,
spectral, remux, art conversion), `flac` (optional `flac -t` verifier).
OS: Linux, `$XDG_CONFIG_HOME` or `~/.config/albuman`. The tag library is
**loaded lazily** (`src/backend/mm.js`) — importing a backend module must
never require it to be present.

Global conventions (all modules):

- File paths are OS paths; comparisons of file names/extensions are
  **case-insensitive** (compare `lowercase(name)`). Extensions include the
  leading dot (`.mp3`) and are lowercased before lookup.
- JSON files are UTF-8. Settings JSON is pretty-printed with 2-space indent;
  cache JSON is compact. All reads tolerate missing/corrupt files by falling
  back to a documented default; all writes swallow I/O errors (log and
  continue) except where noted.
- Text tag values are conceptually `map<string, list<string>>`: every field
  holds zero or more strings. An absent/empty value means “delete the field”.
- All network helpers catch every exception (timeout, DNS, HTTP error,
  bad JSON) and return null/empty; failure surfaces as a reason string
  (`ArtResult.reason`), `LyricResult(status="not-found")`, or a log line.
  No retries. Timeouts: lyrics 15 s, art 20 s.
- Logging: base logger `Albuman` plus `Albuman.Library`, `Albuman.Lyrics`,
  `Albuman.Art`, `Albuman.Repair`, `Albuman.Tags`, `Albuman.FlacCheck`
  (remux logs under its module name), level INFO, no propagation, rotating
  file 1 MB × 3 at `<config>/albuman.log` (see §2).
- “Empty” string means zero-length after stripping surrounding whitespace
  (spaces, tabs, newlines) unless stated otherwise. NUL bytes (`0x00`) are
  stripped from tag values before whitespace stripping.
- Sorting of files/artists/albums is by `lowercase(name)`, byte-wise after
  lowercasing. No locale-aware collation.
- Timestamps in backup names use local time `YYYYMMDD-HHMMSS`.

---

## 1. Library layout assumed by every module

```
<root>/<Artist>/<Album>/
  artist.jpg|artist.png|artist.jpeg        # at <Artist>/ level
  folder.jpg|cover.jpg|front.jpg|...      # at <Album>/ level (12 names, below)
  01 - Title.ext
  01 - Title.lrc
```

- Audio extensions scanned by the library scanner:
  `.mp3 .flac .m4a .aac .wma .ogg .opus .wav`. Case-insensitive. This is a
  **subset** of the extensions the FLAC checker knows (§9); the scanner only
  walks music-library extensions.
- Tag backends by extension (lowercased):
  `.mp3` → ID3v2; `.flac`/`.ogg`/`.opus`/`.oga` → Vorbis comment;
  `.m4a`/`.mp4`/`.m4b` → MP4/iTunes; `.wma` → ASF/WMA. Everything else
  (`.aac .wav .ape .wv .mka` and the rest) is **untaggable**: reading tags
  returns “no backend” with error `mutagen cannot tag <ext> files` (where
  `<ext>` is the lowercased suffix, or the words `this file` if there is no
  suffix) without opening the file. If a taggable file cannot be opened as
  audio at all, the backend is also reported as absent with a similar error.
- Album-art filenames (case-insensitive match, priority in listed order):
  `folder.jpg`, `folder.png`, `folder.jpeg`, `cover.jpg`, `cover.png`,
  `cover.jpeg`, `front.jpg`, `front.png`, `front cover.jpg`, `albumart.jpg`,
  `albumart.png`, `albumartsmall.jpg`.
- Artist-art filenames: `artist.jpg`, `artist.png`, `artist.jpeg`.
- Art lookup: build a map from `lowercase(directory entry name)` to entry;
  iterate the name list in order and return the first entry whose lowercased
  name is present **and** is a regular file. Return absent on any I/O error.
  Priority is list order, not directory order.
- Art writes always land on `<base>.jpg` unless the source bytes are PNG
  (see §7 encoding rules): album art base is `folder`, artist art base is
  `artist`. When overwriting, delete every other recognised name for that
  kind first so exactly one art file survives.

---

## 2. Config, settings, on-disk state

Base directory: `$XDG_CONFIG_HOME/albuman` if the environment variable is set
(non-empty counts as set; join with path separator), else
`~/.config/albuman` (home directory + `.config/albuman`). Create it on demand
with “create parents as needed, no error if exists”; ignore creation errors.

| Path | Format / behaviour |
|---|---|
| `settings.json` | JSON object. Known keys: `last_root` (string path), window geometry/zoom, sash fractions, `lyrics_sources`/`album_art_sources`/`artist_art_sources` (ordered string id lists), `custom_sources` (array of objects), `choose_mode` (boolean), `remux_keep_backup` (boolean, default false — GUI preference: whether adopting a remux preserves the replaced original as `*.container-backup`; the backend default of `adopt_remux` stays `keep_backup=true`), `repair_backup` (boolean, default true — GUI preference: whether the repair flow copies files into a backup session before applying fixes; the repair module itself never makes backups), `worker_threads` (integer, default 1, clamped 1–16 — GUI preference: size of the backend worker pool in main; 1 = a single worker, the original behaviour; heavy per-file work such as FLAC probing additionally accepts a per-call concurrency), `theme` (string, GUI-only UI palette: `dark` default, `light`, `paper`/`paper-dark` ported from the moodalike project; applied as `[data-theme]` on `<html>` in the renderer — main also reads it at window creation to set a matching `backgroundColor` — and the queue popout applies it on its own load, anything unknown falls back to dark), `follow_system` (boolean, default false — GUI-only: when on, `theme` holds a palette *family* (`dark` = Default, `paper` = Paper) and the concrete light/dark variant resolves from the OS mode (`nativeTheme.shouldUseDarkColors` in main, `prefers-color-scheme` in the renderers), re-resolving live when the OS mode flips), `accent_color` (string `#rrggbb`, GUI-only: optional accent override — the renderers derive the accent family (hover/tip/ink/soft/line/glow/focus) per resolved palette in `renderer/accent.js` and inject them as inline custom properties on `<html>`; unset or malformed removes the injection and the palette's own accent applies; the popout derives its own from the synced value), `ambient` (boolean, default true — GUI-only: the art-reactive background; when on, the playing track's album art is sampled once per track change (`renderer/ambient.js`: quantized histogram → distinct-hue picks → clamped into the theme's readability band) and the `--ambient-1..4` tokens are injected inline on `<html>` over the theme's hardcoded fallback tricolor, crossfading via registered `<color>` custom properties; session end clears the injection), `ambient_colors` (integer 1–3, default 3 — how many colours to derive; fewer keeps more of the theme's own base visible), `primary_mode` (string, `manager` default or `player` — which shell the single window loads at startup; both switch live at runtime), `visualizer` (string, name of the now-playing canvas visualizer; unknown names fall back to the first built-in). Load returns `{}` on missing file, parse error, or non-object JSON. Save overwrites with indented (2-space) UTF-8 JSON; swallow errors. Re-read from disk on every access — no in-process cache. |
| `library_cache-<hash>.json` | One file per library root (sha1 of the resolved root path, first 16 hex chars); see §3.3. A legacy single-file `library_cache.json` is still read when its `root` matches (and removed once that root's per-root file is saved). |
| `flaccheck_cache-<hash>.json` | One file per scanned root (sha1 of the resolved path, first 16 hex chars). `{cache_version:1, root, files:{<path>:{size, mtime_ms, verify, deep, report}}}` — the FLAC check's result cache; see §9. Reset via the `flaccheck:resetCache` channel (deletes every such file). |
| `instrumentals.json` | `{"entries": {"<artist\|title>": {"title":…, "artist":…}}}`. Key = `lowercase(trim(artist)) + "\|" + lowercase(trim(title))` (artist first, original-case values preserved). See §6. |
| `backups/<YYYYmmdd-HHMMSS>[-N]/` + `manifest.json` | File copies mirroring library tree + `{relative-path: absolute-source-path}` manifest. Keep max 5 sessions (delete oldest by name, newest-first sort). See §4.8. |
| `albuman.log` | Rotating file, max 1 000 000 bytes × 3 backups, UTF-8, format `%(asctime)s [%(levelname)s] %(name)s: %(message)s` (timestamp, level in brackets, logger name, message), level INFO, no propagation to parent loggers. Remove null handlers; add the rotating handler once. |
| `.albuman_change_state.json` (repository root) | `{"version":1,"libraries":{"<absolute-root>":{"albums":{…}}}}`. See §11. |
| `player_state.json` | Persistent playback session (media player §14): `{root, queue, current, position, shuffle, repeat, volume, …}` — shape-validated, atomic write, corrupt files discarded, queue capped at 2000. Written by the pathless `player:saveState` channel; load discards junk instead of wedging launches. |
| `playlists-<hash>.json` | One per library root (same sha1 scheme as the library cache); see §14. Corrupt store tolerated (returns empty; next save recovers). |
| `rename_log.json`, `mb_mappings.json`, per-root issue/export state | Feature stores for the rename undo (C01), remembered MusicBrainz mappings (C09) and issue lists (C05); each module owns its file, see the module map in ARCHITECTURE.md. |

- `default_music_root()`: return `~/Music` if it exists and is a directory,
  else absent/null. Convenience default only.
- `appdata_base()`: join + create-parents as above (no path canonicalisation).

---

## 3. Library scan + cache

### 3.1 Records

Language-neutral shapes (reference uses value objects; identity matters only
for `Track`):

- `Track`: `index_num` (integer or null), `title`/`artist`/`album` (strings),
  `duration` (integer seconds rounded, or null), `path` (string),
  `lrc_path` (string or null), `lrc_synced` (true/false/null),
  `instrumental` (boolean, default false), `pending_lyrics`/`pending_source`/
  `pending_url` (strings or null; UI-session only, never cached),
  `tags` (TagInfo record or null). Reference uses identity equality for
  tracks (usable as map keys in diff planning); a port must not deduplicate or
  merge tracks by value.
  - Derived: `filename` = last path component; `tag_format` = tags backend or
    null; `taggable` = backend present; `missing_tags` = required keys with no
    value (empty array if untaggable or no tags); `reload_tags()` re-reads tags
    from disk and recomputes title/artist/album/duration exactly as the
    scanner does (see §3.2) so edits are reflected everywhere.
- `Album`: `name`, `folder`, `artist`, `art_file` (or null), `tracks` array.
  - `lyrics_count` = tracks whose `lrc_path` exists on disk.
  - `instrumental_count` = tracks flagged instrumental.
  - `missing_lyrics_count` = tracks with no existing `.lrc` and not
    instrumental.
  - `incomplete_tags_count` = tracks with any required key empty.
  - `untaggable_count` = tracks with no tag backend.
  - `consensus(key)`: collect `text(key)` from taggable tracks in order,
    deduplicated preserving first-seen order; if exactly one distinct value,
    return it, else return `""`. Note: if all are empty, the single value is
    `""`. Skip untaggable tracks and tracks without tags.
  - `consensus_items(key)`: same but with the full value list per track
    (list equality); return the single agreed list or `[]`.
  - `agrees_on(key)`: true when the set of `text(key)` over taggable tracks
    has size 0 or 1.
- `Artist`: `name`, `folder`, `art_file` (or null), `albums` array.

### 3.2 Scanning algorithm

`scan_library(root)`:

1. If `root` is not a directory, return empty list.
2. Load the current instrumental key set once (see §6; on error use empty set).
3. List entries of `root`, sorted by `lowercase(name)`. Skip non-directories.
   Each is an artist with `name` = directory name, `art_file` =
   artist-art lookup (§1).
4. For each artist, list entries sorted by `lowercase(name)`. Skip
   non-directories. For each candidate album directory, collect audio files
   (see below). Skip directories with zero audio files. Otherwise create an
   album with `name` = directory name, `artist` = parent directory name,
   `art_file` = album-art lookup, `tracks` = one record per audio file,
   sorted (see below).
5. Skip artists that ended with zero albums.

`_audio_files_in(folder)`:

- List entries of `folder` sorted by `lowercase(name)`.
- Regular file whose lowercased suffix is in the §1 scanner set → include.
- Subdirectory: peek inside; if it contains any subdirectory, skip it entirely
  (it is treated as a separate album, not a disc subfolder). Otherwise list
  its entries sorted by `lowercase(name)` and include regular files with a
  scanned suffix. Only one level deep. Any I/O error → skip that entry (or
  return what was collected for the outer folder).
- Multi-disc inference (Electron port, C04/B12): a subdirectory whose name
  matches `^(cd|disc)[\s._-]*(\d{1,2})$` (case-insensitive) is a disc — its
  files carry `disc = <that number>` instead of `null`, per-disc track
  numbering is preserved, and scan order is disc then track number.
  Unrecognised subfolders keep the flat one-level behaviour with
  `disc = null`; nothing is ever written to tags by the scanner. The
  cache payload carries `disc` (cache version 5), and the MusicBrainz
  fill pairs on tag `discnumber` first, then the inferred `disc`.

`_parse_track_number(filename)` — apply to the **file name** (with extension):

- Regex: optional leading whitespace, then 1–3 ASCII digits (capture group 1),
  then either (optional whitespace + one of `-` `.` `_` + optional
  whitespace) or at least one whitespace character. In standard notation:
  `^\s*(\d{1,3})(?:\s*[-._]\s*|\s+)`. On match, convert group 1 to integer;
  else null. Examples: `01 - Title.mp3` → 1; `12_Title.flac` → 12;
  `Title.mp3` → null.

`_parse_title_from_filename(filename)` — apply to the stem (file name without
last suffix):

- If the stem matches the track-number regex above, drop the matched prefix.
- Collapse every run of whitespace (spaces/tabs/newlines) to a single space
  and trim leading/trailing whitespace. Example: stem `01 -  My  Song ` →
  `My Song`.

`_core_values(path, tag-values)` → `(title, artist, album)`:

- `title` = first `title` tag value trimmed (see “first” below) if present,
  else filename-derived title.
- `artist` = first `artist` tag value if present, else parent’s parent
  directory name, or if that is empty, parent directory name.
- `album` = first `album` tag value if present, else parent directory name.
- “First” = element 0 of the value list, converted to string and trimmed; null
  if the list is empty, conversion fails, or the trimmed result is empty.
- Shared by the scanner and `Track.reload_tags()`.

LRC discovery:

- Candidate 1: same path with suffix replaced by `.lrc`. Candidate 2: sibling
  `<stem>.lrc` in the same directory (functionally identical for normal names;
  check both in order, first existing file wins; both require existence).
- If a file is found, read it as UTF-8 with replacement for invalid bytes;
  `lrc_synced` = synced test below; unreadable → null; no file → null.
- Synced test (same in library and lyrics modules): for each line, check
  regex `^\s*(?:\[\d{1,2}:\d{2}(?:[.,]\d{1,3})?\])+` (optional whitespace, one
  or more `[minutes:seconds[.frag]]` stamps). If a line matches **and** the
  line with all leading stamps removed is non-empty after trimming, return
  true. Else false. Note: requires content after the stamps; a line of only
  timestamps does not count.

Instrumental flag: compute `instrumental_key(title, artist)` (§6) and test
membership in the set loaded at scan start. Track without title and artist
together is never instrumental. Tag library import is lazy; on error treat as
not instrumental.

`_sort_tracks`: sort key `(index_num if present else 1000000, lowercase(filename))`.

### 3.3 Cache (fast startup + incremental rescan)

`folder_signature(root)` → `(file_count, newest_mtime, names)`:

- Iterative directory walk with directory entries (no symlink following).
- Count a regular file iff: lowercased suffix in scanner set (§1) **or**
  suffix is `.lrc` **or** lowercased file name is in the combined album+artist
  art name set (lowercased). All other files (images with other names,
  playlists, etc.) are ignored.
- `newest_mtime` = maximum modification time (seconds, float) over counted
  files; 0.0 if none. Ignore stat errors per file/directory.
- `names` = the counted files' names, sorted, joined with `\x01` — so a
  rename (same count, same mtimes) still changes the signature.

`save_library_cache(root, artists, signature)` — one file per library
root, `library_cache-<sha1(resolved root) first 16 hex>.json` under the
config dir, containing the JSON object:

```json
{"root": "<root as string>", "cache_version": 5,
 "signature": [count, mtime, names],
 "artists": [{"name":…, "folder":…,"art_file":…|"null","albums":[
   {"name":…, "folder":…, "artist":…, "art_file":…,
    "sig": [count, mtime, names],
    "tracks":[{"index_num":…,"title":…,"artist":…,"album":…,"duration":…,
      "path":…, "disc": <integer|null>, "lrc_path":…|"null",
      "lrc_synced":…,
      "tags": <TagInfo payload>|null}]}]}]}
```

- Track payload is `TagInfo.to_payload()` (§4.3). Instrumental and pending
  fields are **not** stored. Album/artist dicts are analogous. `sig` is the
  `folder_signature` of that album's own folder. No pretty printing
  (compact JSON); any whitespace is acceptable on reimplementation as long
  as the shape matches.

`load_library_cache(root)` → artist list or null:

- Null if: file missing/unreadable/invalid JSON; top level not an object; or
  `root` string mismatch; or `cache_version` mismatch; or `signature` not a
  3-element array; or the recomputed signature differs (`count` unequal,
  `|stored_mtime − fresh_mtime| > 1e-6`, or `names` unequal).
- On hit, rebuild records from payload, converting path strings back to
  paths, `TagInfo` via `from_payload` (§4.3). Recompute `instrumental` from
  the **current** instrumental database (cached values are stale by design).
  Special case: if a stored tag payload has backend null **and** error null,
  replace it with error `"not scanned yet"`.

`scan_library(root)` is **incremental**: it reads the stored cache payload
regardless of global-signature staleness (same `root` and `cache_version`
only) and, for each album folder, compares the stored `sig` with a freshly
computed album-folder signature. Unchanged albums are served from the cached
payload (same rebuild rules as `load_library_cache`, fresh `art_file`
lookup); new or changed albums are fully scanned (per-file tag read). A
forced rescan therefore costs one signature walk per album plus tag reads
only for albums that actually changed.

- Startup use: try cache; on hit return immediately; on miss scan
  (incrementally, in the backend worker). After tag writes, re-save the
  cache so counts stay truthful.

---

## 4. Tags — the core abstraction

Design background is in `ARCHITECTURE.md § The tag format abstraction`. This
section gives the exact tables and byte-level rules needed to port it to any
tag library.

### 4.1 Field vocabulary (22 fields)

Each field has `key` (stable identifier), `label` (display), `scope` (`album`
= edited once and applied to every track; `track` = edited per track), `kind`
(`text`, `int`, or `list` = repeatable values), `required` flag, and editing
`hint`. Order below is display order. Album/track field sets derive by
filtering on `scope`. Required set = `{title, artist, tracknumber, album,
albumartist, date}`.

| key | label | scope | kind | notes |
|---|---|---|---|---|
| title | Title | track | text, required | |
| artist | Artist | track | text, required | |
| tracknumber | Track No | track | text, required | `N` or `N/total`, e.g. `3` or `3/12` |
| discnumber | Disc No | track | text | `N` or `N/total` |
| album | Album | album | text, required | |
| albumartist | Album Artist | album | text, required | |
| date | Year / Date | album | text, required | `1997` or `1997-05-03` |
| genre | Genre | album | **list** (the only list field) | multiple values allowed |
| label | Publisher / Label | album | text | |
| copyright | Copyright | album | text | |
| artistsort | Artist Sort | album | text | |
| albumsort | Album Sort | album | text | |
| albumartistsort | Album Artist Sort | album | text | |
| musicbrainz_albumid | MusicBrainz Album Id | album | text | |
| musicbrainz_artistid | MusicBrainz Artist Id | album | text | |
| musicbrainz_albumartistid | MusicBrainz Album Artist Id | album | text | |
| composer | Composer | track | text | |
| bpm | BPM | track | **int** (the only int field) | decimal integer string |
| comment | Comment | track | text | |
| isrc | ISRC | track | text | |
| titlesort | Title Sort | track | text | |
| musicbrainz_trackid | MusicBrainz Track Id | track | text | |

`resolve_key(typed_name)` → canonical key or null:

1. Trim surrounding whitespace, strip surrounding double-quote characters,
   lowercase, replace every `-` with `_`.
2. If the result equals a field key, return it.
3. Else if it equals an alias (table below), return the mapped key.
4. Else collapse every run of spaces/underscores to a single space, trim, and
   look up the alias table again. Return the mapping or null.

Full alias table (`typed → canonical`):

- `album artist`, `album_artist`, `band`, `bandname` → `albumartist`
- `albumartistsort`, `album artistsort` → `albumartistsort`
- `title`, `song`, `name` → `title`
- `track`, `trackno`, `track num`, `track number`, `tracknumber` → `tracknumber`
- `disc`, `discno`, `disc num`, `disc number`, `discnumber` → `discnumber`
- `year` → `date`; `genre`, `genres` → `genre`; `publisher`, `label` → `label`
- `copyright` → `copyright`; `composer` → `composer`; `bpm`, `tempo` → `bpm`
- `comment`, `description` → `comment`; `isrc` → `isrc`
- `musicbrainz track id`, `musicbrainz_trackid`, `mb_track_id` → `musicbrainz_trackid`
- `musicbrainz album id`, `musicbrainz_albumid`, `mb_album_id` → `musicbrainz_albumid`
- `musicbrainz artist id`, `musicbrainz_artistid`, `mb_artist_id` → `musicbrainz_artistid`
- `musicbrainz album artist id`, `musicbrainz_albumartistid`, `mb_albumartist_id` → `musicbrainz_albumartistid`
- `titlesort`, `title sort` → `titlesort`; `albumsort`, `album sort` → `albumsort`
- `artistsort`, `artist sort` → `artistsort`

Constants: `NUMBERED_KEYS = {tracknumber, discnumber}` (stored as `N` or
`N/total`); `LIST_SEP = "; "` (semicolon + space; used when a repeatable field
must live in a single-value slot).

### 4.2 Per-format storage maps (must be ported verbatim)

Membership in a map is the support test: a field is storable in a format iff
it appears in that format’s map.

- **ID3v2** (`.mp3`): `title→TIT2`, `artist→TPE1`, `album→TALB`,
  `albumartist→TPE2`, `tracknumber→TRCK`, `discnumber→TPOS`, `date→TDRC`,
  `genre→TCON`, `label→TPUB`, `copyright→TCOP`, `composer→TCOM`, `bpm→TBPM`,
  `comment→COMM`, `isrc→TSRC`, `titlesort→TSOT`, `artistsort→TSOP`,
  `albumsort→TSOA`, `albumartistsort→TSO2`,
  `musicbrainz_trackid→UFID` (special, below),
  `musicbrainz_albumid→TXXX:MusicBrainz Album Id`,
  `musicbrainz_artistid→TXXX:MusicBrainz Artist Id`,
  `musicbrainz_albumartistid→TXXX:MusicBrainz Album Artist Id`.
- **Vorbis comment** (`.flac .ogg .opus .oga`): identity lowercase —
  `title→title`, `artist→artist`, `album→album`,
  `albumartist→albumartist`, `tracknumber→tracknumber`,
  `discnumber→discnumber`, `date→date`, `genre→genre`, `label→label`,
  `copyright→copyright`, `composer→composer`, `bpm→bpm`,
  `comment→comment`, `isrc→isrc`, `titlesort→titlesort`,
  `artistsort→artistsort`, `albumsort→albumsort`,
  `albumartistsort→albumartistsort`,
  `musicbrainz_trackid→musicbrainz_trackid`, etc.
- **MP4/iTunes** (`.m4a .mp4 .m4b`): `title→©nam`, `artist→©ART`,
  `album→©alb`, `albumartist→aART`, `tracknumber→trkn`, `discnumber→disk`,
  `date→©day`, `genre→©gen`, `label→----:com.apple.iTunes:Label`,
  `copyright→cprt`, `composer→©wrt`, `bpm→tmpo`, `comment→©cmt`,
  `isrc→----:com.apple.iTunes:ISRC`,
  `titlesort→----:com.apple.iTunes:TITLESORT`,
  `artistsort→----:com.apple.iTunes:ARTISTSORT`,
  `albumsort→----:com.apple.iTunes:ALBUMSORT`,
  `albumartistsort→----:com.apple.iTunes:ALBUMARTISTSORT`,
  `musicbrainz_trackid→----:com.apple.iTunes:MusicBrainz Release Track Id`,
  `musicbrainz_albumid→----:com.apple.iTunes:MusicBrainz Album Id`,
  `musicbrainz_artistid→----:com.apple.iTunes:MusicBrainz Artist Id`,
  `musicbrainz_albumartistid→----:com.apple.iTunes:MusicBrainz Album Artist Id`.
  (The `©` character is U+00A9. `----:` atoms are freeform raw-bytes atoms.)
- **ASF/WMA** (`.wma`): `title→Title`, `artist→Author`,
  `album→WM/AlbumTitle`, `albumartist→WM/AlbumArtist`,
  `tracknumber→WM/TrackNumber`, `discnumber→WM/PartOfSet`, `date→WM/Year`,
  `genre→WM/Genre`, `label→WM/Publisher`, `copyright→Copyright`,
  `composer→WM/Composer`, `bpm→WM/BeatsPerMinute`, `comment→Description`,
  `isrc→WM/ISRC`, `titlesort→WM/TitleSortOrder`,
  `artistsort→WM/ArtistSortOrder`, `albumsort→WM/AlbumSortOrder`,
  `albumartistsort→WM/AlbumArtistSortOrder`,
  `musicbrainz_trackid→MusicBrainz/Track Id`,
  `musicbrainz_albumid→MusicBrainz/Album Id`,
  `musicbrainz_artistid→MusicBrainz/Artist Id`,
  `musicbrainz_albumartistid→MusicBrainz/Album Artist Id`.

Special ID3 cases: `UFID` frames are only read/written for owner
`http://musicbrainz.org` (other owners preserved untouched); `COMM` frames
with a non-empty description (other languages) are preserved untouched — only
`desc=""` is Albuman’s slot. Every per-field write is isolated so one bad
field cannot abort the others (a partial write still saves).

### 4.3 Value cleaning, numbers, and the `TagInfo` record

`TagInfo` record: `path`, `backend` (one of `id3/vorbis/mp4/asf` or null),
`values` (map field-key → string array), `pictures` (array of
`{type, label, mime, data}` with raw bytes), `lyrics` (string or null),
`lyrics_synced` (boolean), `duration` (integer seconds or null), `error`
(string or null).

- `text(key)` = first value or `""`. `items(key)` = copy of the array.
  `joined(key, sep)` = values joined with separator (default `", "`).
  `missing()` = required keys whose `text` is empty after trimming.
  `taggable` = backend present.
- Cache payload (`to_payload`): `{backend, values (only non-empty entries),
  pictures: [{type, mime, label}] (no image bytes), lyrics, lyrics_synced,
  duration, error}`. `from_payload` reverses it: coerces single strings to
  one-element arrays, drops empty strings, keeps only integer/float durations,
  recomputes picture labels if missing.

Cleaning rules (all formats):

- `_clean`: skip nulls; convert to string; strip all `0x00` bytes from both
  ends, then strip whitespace from both ends; drop results that are empty.
- `_split_list` (applied on **read** only to `genre` in all four formats):
  split each value on NUL (`0x00`) or the exact separator `"; "`; trim each
  part; drop empties. This unpacks repeatable values that were packed into a
  single slot on write.
- Numbered keys (`tracknumber`, `discnumber`): stored as `N` or `N/total`.
  Join `(num, total)` → `"N/total"` if total non-zero else `"N"`.
  Split a string: trim; empty → null (= delete); split on the first `/`;
  parse the left part as float then truncate toward zero to integer
  (`int(float(s))` semantics: `"3.9"` → 3); on failure → null; right part
  likewise, default 0, on failure 0. So `"3/12"` → (3,12); `"3"` → (3,0);
  anything unparseable → null (delete).
- Integer field (`bpm`): pre-flight validation (`validate_field`) requires
  every non-empty value to parse as a plain integer (`int(trimmed)`, no float,
  no units), else error `"<Label>: '<value>' is not a number"` (value
  repr-quoted). On write, normalise to `string(round(float(first_value)))`
  (float-tolerant, first value only); unparseable → drop the field with a
  warning; empty → delete.
- `_normalise_value`: null → null (= delete); array/set → trim each element
  as string, drop empties; scalar → one trimmed string; empty result → null.
  Deletion is uniform: null, `""`, whitespace-only, or `[]` all mean “remove
  the field”.

Read path (`read_info(path)`):

1. Determine backend from lowercased extension. If none, return “no backend”
   with error without opening the file.
2. Open the audio file (reference: `mutagen.File(path, easy=False)`). If the
   file cannot be opened as audio, return “no backend” with error.
3. `duration` = round(`audio length in seconds`) to nearest integer, or null
   on error.
4. Ensure a tag container exists (create if missing; on failure proceed with
   no values but keep duration). Then read values, pictures, lyrics with three
   **independent** error guards (one failing does not affect the others).

Per-format readers:

- ID3: `UFID` — only frames whose `owner` is exactly `http://musicbrainz.org`,
  payload bytes decoded as ASCII with replacement; `COMM` — only frames with
  empty description, first text string per frame; `TXXX:<description>` — all
  frames with that exact description, first text string each; all other frames
  — all frames with that ID stringified. Then `_clean`; `genre` unpacked with
  `_split_list`.
- Vorbis: read each mapped comment key as all values (handle both old
  `getall(key)` and new mapping-style APIs in the reference library); then
  `_clean`; `genre` unpacked.
- MP4: fetch each atom’s value array; empty → `[]`; numbered keys → join each
  `(num,total)` pair; `bpm` → join if tuple/list else raw; others → decode
  each value (bytes tried as UTF-8, then UTF-16, then Latin-1, fallback
  UTF-8-with-replacement; non-bytes stringified). Then `_clean`; `genre`
  unpacked. Freeform (`----:`) atoms hold raw bytes.
- ASF: unwrap attribute objects to their plain value (`.value` if present);
  null → `[]`; array → clean each unwrapped element; scalar → clean single.
  Then `_clean`; `genre` unpacked.

### 4.4 Write path

`write_tags(path, changes)` where `changes` maps field-key → new value (scalar
string, string array, or null/empty for delete). Returns true iff the file was
saved:

**Port note (non-MP3 formats):** this port writes Vorbis/MP4/ASF via an
ffmpeg stream-copy rewrite that copies all existing metadata and applies
only the changed keys as overrides — non-canonical fields (REPLAYGAIN_*,
custom comments, embedded lyrics, foreign atoms) always survive. ffmpeg has
no per-key delete, so a null change is written as an empty value (recent
ffmpeg removes the key outright for Vorbis comments; older versions leave an
empty value, which reads back as missing either way). MP3 writes go through
the byte-level ID3 splicer (§4.5) and delete keys exactly.

1. Drop every change whose key is not in the file’s format map (log the
   dropped keys). If nothing remains, return false without touching the file.
2. Normalise the integer field (see §4.3); drop/warn bad values. If nothing
   remains, return false.
3. Open the audio file; create a tag container if missing (fail → false).
4. Apply the per-format writer (below; each field isolated), then save once.

Per-format writers:

- ID3: `UFID` — keep frames with other owners, delete all `UFID`, re-add kept
  frames, then add one `UFID(owner="http://musicbrainz.org",
  data=first_value ASCII with replacement)` if a value remains. `COMM` —
  keep frames with non-empty description, delete all `COMM`, re-add kept,
  then add `COMM(encoding=utf-16-ish=3, language="eng", description="",
  text=all_values)` if values remain. `TXXX:<desc>` — delete all with that
  description, then add one `TXXX(encoding=3, description=<desc>,
  text=[value])` **per value** if values remain. All other frames — delete
  all with that ID, then if values remain add one frame: for the list-kind
  field (`genre`) join all values with `"; "` into a single frame; otherwise
  store only the first value. Text encoding is always 3 (UTF-16-ish/UTF-8
  equivalent; use your library’s Unicode text encoding).
- Vorbis: delete the comment key then, if values remain, store the array
  natively (single value as scalar, multiple as array). Multi-value is native.
- MP4: numbered keys — parse first value with split-number (§4.3); null →
  delete the atom, else store `[(num,total)]`. `bpm` — empty → delete, else
  store `[round(float(first)) as integer]`, on failure skip with warning.
  Empty → delete via tolerant delete (try `delall`, else `del`, ignore
  errors). Freeform atoms (`----:` prefix) — store as UTF-8 bytes: all values
  if list-kind else first value only. Normal atoms — store as strings: all
  values if list-kind else first value only.
- ASF: if list-kind and values present, join all with `"; "` into one string.
  Empty → delete; else store the single string.

### 4.5 Embedded pictures

Picture types 0–21 (ID3v2 APIC table; 3 = Front cover). Full labels: 0 Other,
1 `32x32 pixels 'file icon'`, 2 Other file icon, 3 Front cover, 4 Back cover,
5 Leaflet page, 6 Media, 7 Lead artist / lead performer / soloist, 8 Artist /
performer, 9 Conductor, 10 Band / orchestra, 11 Composer, 12 Lyricist / text
writer, 13 Recording location, 14 During recording, 15 During performance,
16 Movie / screen capture, 17 A bright coloured fish, 18 Illustration, 19 Band /
artist logotype, 20 Publisher / studio logotype, 21 Front cover (label
defined). `picture_type_label(n)`: table lookup by integer, else
`"Unknown (<n>)"`, on unparseable input `"Unknown"`.

`_read_pictures(backend, audio, tags)` → array of
`{type, label, mime, data-bytes}`:

- ID3: every `APIC` frame: `type` = frame type or 3, `label` from table,
  `mime` = frame mime or `image/jpeg`, `data` = frame bytes.
- Vorbis: native picture list on the audio object (if present) plus every
  base64 `metadata_block_picture` entry decoded as a FLAC `Picture` structure;
  same defaults.
- ASF: every `WM/Picture` value decoded with the wire format below.
- MP4: every `covr` entry; MIME is `image/png` iff the entry is typed PNG,
  else `image/jpeg`; type always reported as 3 (MP4 has no per-picture type).

ASF `WM/Picture` wire format (must match byte-for-byte for interop):

```
[picture-type: 1 byte]
[data-length: 4 bytes little-endian unsigned]
[mime: UTF-16LE + 2-byte NUL terminator]
[description: UTF-16LE + 2-byte NUL terminator]
[image bytes: data-length bytes]
```

Decode: type = byte 0; length = little-endian 32-bit at [1:5]; MIME = UTF-16LE
decode from offset 5 up to the first NUL, description starts at
`5 + (len(mime)+1)*2`, image starts at `desc_start + (len(desc)+1)*2` and runs
`length` bytes; empty image → null; MIME defaults to `image/jpeg`. Encode is
the inverse with `(mime or "image/jpeg")` and `(desc or "")`.
`set_picture_type(path, pic_type, index=0)` → `(ok, reason)`:

- No backend → `(false, "mutagen cannot tag <ext> files")`. MP4 →
  `(false, "MP4 cover art has no picture type")` always. No tags →
  `(false, "no tags to read")`. No pictures → `(false, "no embedded artwork")`.
  Index out of range → `(false, "only <N> embedded image(s)")`.
- ID3: set `frames[index].type`, delete all `APIC`, re-add **all** frames so
  siblings survive. Vorbis: decode all pictures (native + base64 blocks), set
  the target’s type, rebuild every picture preserving `type/mime/description/
  width/height/depth/data` (defaults `image/jpeg`, `""`, 0), then try native
  clear+add; on failure store as base64 `metadata_block_picture` array. ASF:
  decode the indexed value, re-encode with the new type keeping MIME but
  clearing description, splice back into the array. Other backends →
  `(false, "<Label> picture types are not editable")`. Save; success →
  `(true, "ok")`.

### 4.6 Embedded lyrics (per-format text + timestamps)

Timestamp pattern (all modules): `[minutes:seconds[.fraction]]` where minutes
and seconds are 1–2 digits, fraction is 1–3 digits after `.` or `,`. Regex:
`\[(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?\]`.

- `parse_lrc_times(text)` → array of `(line_text, milliseconds)`: for each
  line collect all timestamps; strip all timestamps to get the body, trim; skip
  lines with no stamps or empty body; for each stamp compute
  `minutes*60000 + seconds*1000 + right_pad(fraction, 3, "0")` (e.g. `.5` →
  `500`, `.12` → `120`). Multi-stamp lines expand to one entry per stamp.
- `lrc_from_times(pairs)` — inverse, one timestamp per line:
  `minutes = floor(ms/60000)`, `remainder = ms mod 60000`,
  `seconds = floor(remainder/1000)`, `millis = remainder mod 1000`,
  line = `[MM:SS.cc]text` with MM/SS/cc zero-padded to 2 digits where
  `cc = floor(millis/10)` (centiseconds).
- Read: ID3 — all `SYLT` (synchronised) timestamp/text pairs sorted by time
  → convert to LRC, synced=true; else first non-empty `USLT` (unsynchronised)
  text, synced = whether it contains a timestamp pattern. Vorbis — `LYRICS`
  then `UNSYNCEDLYRICS`, joined with newlines, same sniff/strip rule. MP4 —
  `©lyr` atom. ASF — `WM/Lyrics` unwrapped. Empty/whitespace-only → (null,
  false).
- Write (`write_lyrics(path, text, synced=null)` → `(ok, reason)`): trim text;
  if `synced` is null, sniff for a timestamp pattern. **Unlike tag writes, it
  never creates a tag container**: if the file has no tags, return
  `(false, "no tags to write")`. Empty body deletes. ID3: delete `USLT`+`SYLT`,
  if body present add `USLT(encoding=3, lang="eng", desc="", text=body)` plus,
  if synced and timestamps parse, `SYLT(encoding=3, lang="eng", format=2,
  type=1, desc="", pairs)`. Vorbis: delete `LYRICS`+`UNSYNCEDLYRICS`, if body
  store `LYRICS=[body]`. MP4: delete `©lyr`, if body store `[body]`. ASF:
  delete `WM/Lyrics`, if body store scalar body. Unknown backend →
  `(false, "<backend> does not support embedded lyrics")`. `clear_lyrics` =
  write with `""`.

### 4.7 Diff, paste-block, backups

`plan_changes(targets, changes)` → array of `{path, label, key, old, new}`:

- `targets` maps a track record (or a path string) to a TagInfo record (or a
  raw `field→values` map). Path = target’s path; label = file name for bare
  paths, else track title or file name.
- Render both sides: list-kind fields join normalised values with `", "`
  (comma + space — note: different from storage `"; "`); other fields take
  the first value or `""`. Emit an entry only when `old != new` (exact string
  comparison after rendering).

`format_diff(changes, limit=40)` — human-readable confirmation text:

- Empty → `"No differences."`. Group by field key preserving first-seen order.
  Per field: header `"<Label> (<N> track[s])"` (singular `track` when 1) where
  label is the field label or key; then up to 3 rows
  `"    <track-label>: <old or (empty)>  ->  <new or (removed)>"`; if more
  than 3, add `"    ... and <N-3> more"`. If total changes exceed `limit`,
  append a blank line plus `"(<total> field changes in total)"`.

`parse_paste_block(text)` → `(changes, errors)` for pasted `field = value`
lines:

- Per line (1-based numbering): trim; skip empty lines and lines starting with
  `#` or `//`. Split on the first `=` if present else the first `:`; if
  neither, error `line <N>: expected 'field = value'`. Resolve the left side
  with `resolve_key`; unknown → error `line <N>: unknown field '<name>'`
  (name trimmed). Trim the value; `-` or `(remove)` → null (= delete);
  list-kind → split on `;` or `,` (regex `[;,]`), trim each, drop empties;
  else store the raw string. Caller must abort the write if `errors` is
  non-empty.

Backups (file-level undo for tag edits):

- `backup_dir()` = `<config>/backups`. Session name = local-time
  `YYYYMMDD-HHMMSS`; on collision append `-2`, `-3`, … until free.
- `backup_files(paths, library_root)` → session path or null: skip
  non-existent paths; if none remain return null. For each file, relative path
  = path relative to `library_root`, or just the file name if outside the
  root. Create `session/relative` parents, copy data + metadata (reference:
  `shutil.copy2`), record `manifest[relative_string] = absolute_resolved_path`.
  If nothing was copied return null. Write `manifest.json` (indented JSON),
  prune old sessions, return the session directory.
- `read_manifest(session)` → `{relative: absolute}` map or `{}` on error.
- `session_file_count(session)` = count of files under the session excluding
  `manifest.json`.
- `find_backed_up(source, root, session)`: `session/relative` if it exists,
  else first match (sorted) of `session/**/basename` or null (filename
  fallback so a moved library can still be restored).
- `restore_files(paths, root, session=null)` → `(restored_count, errors)`:
  default session is the newest; no session → `(0, ["no backups found"])`;
  `session` may be a bare session name (resolved against the backups
  directory — this is what the session list returns) or a full session
  path; per file copy backup over original; miss → `"no backup of <name>"`;
  failure → `"<name>: <error>"`.
- `prune_backups(keep=5)`: list sessions (directories) sorted by name
  descending (newest first), delete everything from index `keep` on.
- `backup_sessions()`/`latest_backup()` as above. Note: the app’s GUI walks
  the manifest itself; `restore_files`/`find_backed_up`/`latest_backup`/
  `backup_sessions` plus `completeness()` (per-field fill rates:
  `{total, untaggable, per_field:{key:count}, missing_tracks}` over required
  keys) have no callers in the app besides tests — port only if needed.

---

## 5. Source registry

Ordered built-in sources (tuple order = default order; ids are stable):

- Lyrics: `[("lrclib", "LRCLib (synced + text)"), ("genius", "Genius (scraped lyrics)")]`
- Album art: `[("musicbrainz", "MusicBrainz / Cover Art Archive"), ("itunes",
  "iTunes"), ("lastfm", "Last.fm"), ("bandcamp", "Bandcamp")]`
- Artist art: `[("wikipedia", "Wikipedia / Wikimedia"), ("bandcamp",
  "Bandcamp"), ("itunes", "iTunes"), ("deezer", "Deezer"), ("lastfm",
  "Last.fm")]`
- Category keys: `lyrics_sources`, `album_art_sources`, `artist_art_sources`
  mapping to the default id arrays above. Category display labels: Lyrics,
  Album art, Artist art.
- Custom types: `lyrics_lrclib` (category `lyrics_sources`, label
  `LRCLib-compatible API`, URL label `Base URL of an LRCLib-compatible
  server`, URL field `base_url`); `image_template` (category `image`, label
  `Image URL template`, URL label `Template URL using {artist} and {album}
  (URL-encoded)`, URL field `template`).

Behaviour:

- `source_ids(category)`: ordered enabled ids from settings, or the defaults
  if the setting is missing, not an array, or empty. Unknown categories → `[]`.
- `custom_sources()`: settings `custom_sources` array or `[]`.
- `label_for(id)`: built-in label if the id is built-in; `custom:<id>` →
  custom object’s `name` or its `type`, else the raw id if unknown.
- `resolve_sources(category)` → ordered array of `{id, type, name?,
  base_url?/template?}`: built-ins become `{id, type=same}`; `custom:<x>`
  looks up the custom object by `x` (skip if missing); attach `name` =
  `label_for(id)` plus the URL field named by the custom type (`base_url` for
  LRCLib-compatible, `template` for image templates) if that type is known.
  Unknown ids (neither built-in nor `custom:`-resolvable) are skipped. No
  category filtering is applied to custom types — downstream modules ignore
  types they do not handle.
- `catalog()` → `{builtin: {<category>: [{id, label}]}, custom:
  [custom objects], types: CUSTOM_TYPES}` — one read-only call feeding the
  Settings source manager (Q9): built-in ids with human labels in default
  order, the saved custom sources (malformed entries dropped, objects
  copied), and the creatable custom types. The Settings UI edits
  order/disable plus custom `{id, type, name, base_url|template}` plus
  `choose_mode`; it refuses to disable every source in a category (an
  empty list would fall back to the defaults) and only accepts `http(s)`
  URLs. Last.fm is only queried when a `LASTFM_API_KEY` environment
  variable is present and non-blank (checked in the art module).

---

## 6. Lyrics

Constants: LRCLib base `https://lrclib.net`, LRCLib user-agent
`Albuman/1.0 (https://github.com/local/albuman)`, timeout 15 s; Genius base
`https://genius.com`, search URL `https://genius.com/api/search/multi`,
browser user-agent `Mozilla/5.0 (Windows NT 10.0; Win64; x64)
AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36`.

File I/O: read `.lrc` as UTF-8 with replacement for invalid bytes; write as
UTF-8. `is_synced(text)`: true iff any line starts (after optional whitespace)
with one or more `[M:SS[.fff]]` stamps **and** has non-whitespace content after
the stamps (same regex as §3.2). `to_plain(text)`: per line trim; skip empties;
if the trimmed line starts with `[`, strip all leading timestamp groups and
trim again; skip if now empty; join survivors with `\n`. Non-`[` lines are kept
as-is (trimmed).

Embedded ↔ sidecar round-trip (Electron port, C07): the sidecar path for
every operation comes from `lrc_path_for` — never re-derived by callers.
`max_lrc_timestamp_ms(text)` → highest `[M:SS.f]` stamp in ms (null when
none); `overrun_ms(text, duration)` → highest stamp minus the track
duration in ms (null without stamps or duration); a synced text whose
stamps run more than 5 s past the audio is flagged as drift.
`embedded_lyrics_info(path)` reads via the tags module (`read_info`) and
reports `{ok, backend, has_lyrics, text, synced, duration, overrun_ms,
drift}`. `plan_embedded_export(path)` → `{blocked, needs_overwrite,
identical, sidecar_exists, sidecar_synced, lrc_path, …}`: blocked when the
file is untaggable or has no embedded lyrics, when the sidecar already
matches, or when the sidecar is synced but the embedded text is plain
(refuses to downgrade); a differing sidecar sets `needs_overwrite`.
`export_embedded_to_lrc(path, {overwrite})` writes the embedded text into
the sidecar (`ok, reason, wrote, lrc_path`); without `overwrite: true` a
differing existing sidecar is never touched. The Electron renderer drives
this through `lyrics:embeddedInfo` / `lyrics:planExport` /
`lyrics:exportFromTags` (trust-checked paths).

Records: `TrackMeta{title, artist, album, duration_seconds}` (any may be
null); `LyricResult{text, status, source, url}` where status is one of `ok`
(lyrics found), `instrumental` (no lyrics — track is instrumental), `not-found`.

Instrumental database (`instrumentals.json`, guarded by a mutex):

- Key = `lowercase(trim(artist)) + "|" + lowercase(trim(title))` (artist
  first); null if either side is missing/empty. Stored value preserves
  original case: `{title, artist}`. File shape
  `{"entries": {key: {title, artist}}}`.
- Load tolerates missing/corrupt/non-object files → `{"entries": {}}` (ensure
  `entries` exists). Save writes indented UTF-8 JSON; swallow errors.
- `instrumental_set()` = key set; `is_instrumental(title, artist)` = key
  membership; `mark_instrumental` returns false if the key is null or already
  present, else inserts + saves and returns true; `unmark_instrumental`
  returns false if null or absent, else removes + saves and returns true.

LRCLib (JSON API; no key):

- Exact lookup `GET {base}/api/get?track_name=&artist_name=&album_name=&duration=`:
  requires all four of title/artist/album/duration to be present, else skip
  without a request (return null). HTTP 404 → null (no match). Other errors →
  null with a warning log. Non-object JSON → null. Base URL trailing slashes
  are stripped before appending `/api/get`.
- Search `GET {base}/api/search?track_name=&artist_name=&album_name=`: drop
  empty parameters. 404 → null; non-array or empty array → null. Pick the best
  candidate by maximum tuple `(has_synced, title_match + artist_match +
  duration_match)` where `has_synced` = 1 if `syncedLyrics` is non-empty else
  0; `title_match` = 1 if candidate `trackName` case-insensitively equals the
  wanted title else 0; `artist_match` likewise on `artistName`;
  `duration_match` = 1 if both durations present and
  `|candidate.duration - wanted.duration| <= 2` (integer seconds) else 0.
- Result mapping: if the JSON object’s `instrumental` flag is truthy, record
  the **result’s** `trackName`/`artistName` (not the query) in the instrumental
  database and return `instrumental`. Else if `syncedLyrics` or `plainLyrics`
  is present, return `ok` with `syncedLyrics` preferred (convert to string).
  Else null (try the next source).
- Human-checkable URL: `{base}/api/search?track_name=<t>&artist_name=<a>`
  plus `&album_name=<b>` only when album is present, URL-encoded
  (`application/x-www-form-urlencoded` rules).

Genius (no key; uses the same JSON endpoint the genius.com web client calls;
pause 0.5 s before **each** HTTP call):

- Query: `"<artist> <cleaned-title>"` where cleaning removes `(...)` groups
  (whitespace + parentheses), then `[…]` groups, then a trailing
  `feat…`/`Feat…` suffix (case-insensitive `whitespace + feat + optional dot +
  rest`), then trim. Example: `Song (Remix) [Live] feat. X` → `Song`.
- `GET /api/search/multi?q=<query>` with browser user-agent plus
  `Accept-Language: en-US,en;q=0.9`. HTTP 401/403/429 → null with a
  “blocked” warning. Walk `response.sections[].hits[].result`; keep only
  entries with a `path`, `_type == "song"`, not flagged `instrumental`, and
  `lyrics_state` null or `"complete"`.
- Token normalisation: `lowercase` then delete every run of non-`a-z0-9`.
  Applied to artist names directly and to **cleaned** titles (clean first,
  fall back to raw if cleaning yields empty).
- Scoring per hit: artist score `a`: 3 if normalised want == hit
  (`primary_artist.name`), 2 if either contains the other, else 1 if string
  similarity ≥ 0.6 (reference: `difflib.SequenceMatcher` ratio; any equivalent
  ≥ 0.6 fuzzy match), else 0. If `a == 0` and a wanted artist exists → reject
  (-1). Title score `t`: same 3/2/1/0 on cleaned tokens; if the hit title is
  empty → 0; if the wanted title is empty → 1; if `t == 0` and a wanted title
  exists → reject. Total `a*10 + t` (artist weighted far above title so a
  same-title cover can never beat the right artist). Skip negative scores;
  keep the maximum with score ≥ 0 (initial best -1).
- Page scrape `GET {GENIUS_BASE}{path}` (same headers + 0.5 s pause; requires
  an HTML parser): find all `div[data-lyrics-container="true"]`; if none →
  null. Per container, if its first direct-child `div` has a class list
  containing `LyricsHeader` as a substring, remove that child (it holds
  contributor/translation/description text, not lyrics). Take the container’s
  text with newlines, split into lines, trim each, keep non-empty lines. Join
  all containers with `\n`; empty → null.
- `looks_like_instrumental(text)`: `lowercase(trim(text))` with trailing
  `.`/`!` stripped is exactly `this song has no lyrics` or `no lyrics found`.
- Helper returns `(plain_text_or_null, page_url_or_null)`. Instrumental-looking
  text is recorded in the instrumental database (using the **queried**
  title/artist) and reported as `instrumental`.

Orchestrator `fetch_lyrics_text(meta, allow_scraping=true)`:

1. If title or artist is missing/empty → `not-found` (no I/O). If the local
   instrumental database already contains the key → `instrumental` before any
   network.
2. Walk `resolve_sources("lyrics_sources")` in order: `lrclib` → exact lookup,
   else search; on a mapped result attach the LRCLib query URL and return.
   `lyrics_lrclib` (custom) → same against `base_url` (skip if empty; source
   label = custom `name` or `"custom"`), attach that server’s query URL.
   `genius` → only if `allow_scraping` is true; scrape and return
   `(plain, ok, genius, page_url)` or instrumental as above. Unknown types are
   ignored. A mapped-but-empty LRCLib result (no lyrics, not instrumental)
   falls through to the next source.
3. Else `not-found` (no URL).

Fetch hardening (Electron port, C06): fetched synced lyrics are
normalised before review — an `[offset:+N]` header compensates the
stamps (`shift_lrc` by −N ms, clamp ≥ 0) and the header line is dropped;
`parse_lrc_headers` reads `ti/ar/al/offset/length/by/tool/re`. The LRCLib
search scorer (`score_lrc candidate`) prefers synced results, exact
title/artist matches and duration within 2 s, and hard-skips
karaoke/cover/tribute/"made famous by" versions unless the response
contains nothing else (remasters are never flagged). All HTTP goes
through the shared wrapper (per-host rate limit, `Retry-After` retry,
24 h lookup cache). Fallback sources stay user-configurable through the
Settings source manager.

Trust contract (must preserve in any port): only `source == "lrclib"`
auto-saves to `.lrc`; every other source (including custom LRCLib-compatible
servers) is presented as unsaved `[review]` text plus its URL. Bulk fetching
uses `allow_scraping=false` (LRCLib-compatible only).

---

## 7. Art

Constants: MusicBrainz `https://musicbrainz.org/ws/2`, Cover Art Archive
`https://coverartarchive.org`, iTunes `https://itunes.apple.com/search`,
Deezer `https://api.deezer.com/search/artist`, Last.fm
`https://ws.audioscrobbler.com/2.0/`, Wikipedia summary
`https://en.wikipedia.org/api/rest_v1/page/summary/{title}`, Wikimedia API
`https://commons.wikimedia.org/w/api.php`. User-agent
`Albuman/1.0 (local music library maintenance tool)`, timeout 20 s, MusicBrainz
rate limit 1.0 s pause after each search (both release and release-group).

`ArtResult{saved, dest_or_null, source_or_null, reason_string}`.

Image handling (any image library with JPEG/PNG/WEBP/GIF support):

- `validate_image_bytes(data)` → `JPEG`/`PNG`/`WEBP`/`GIF` or null: open and
  fully verify the image; return its format. Anything else (or undecodable)
  → null. JPEG/PNG are stored as-is; WEBP/GIF are convertible (next).
- `_encode_image(data)` → `(bytes, ext_without_dot)`: JPEG → `(data, "jpg")`;
  PNG → `(data, "png")`; anything else open, convert to RGB, save as JPEG
  quality 92 → `(bytes, "jpg")`. Invalid input raises (callers only feed
  validated downloads, so a port may return an error instead).
- `write_art_file(folder, data, base_name, overwrite=true)` → created path:
  encode, create the folder (parents as needed), and if `overwrite` is true,
  delete every regular file whose lowercased name is in the recognised set for
  that kind (`folder` → album list, anything else → artist list). Then write
  `folder/<base_name>.<ext>`. Base names used by callers: `folder` (album),
  `artist` (artist).
- `_download_candidate(url, source)` → bytes or null: GET; require HTTP 200
  **and** `Content-Type` starting with `image/` **and** successful image
  validation. Anything else → null (with warning log).
- `_template_url(template, artist, album="")` → URL or null: trim; null if
  empty or not starting with `http`; else substitute `{artist}` and `{album}`
  with percent-encoding where **nothing** is left unescaped (`safe=""`, i.e.
  even `/` becomes `%2F`).

Album candidates `_album_candidates(artist, album, prefer_size=600)` in
configured-source order (one URL per source at most; MusicBrainz returns at
most one URL total):

- `musicbrainz`: `GET {MB}/release?query="<album>" AND artist:"<artist>"`
  (`fmt=json`, `limit=5`; quotes are literal). Sort results by integer `score`
  descending (missing → 0). Pause 1 s. For each release id in order:
  `GET {CAA}/release/{id}/front?size=<prefer_size>` (omit `size` if
  `prefer_size` is 0); first response with HTTP 200 + image content-type wins
  → `(final_URL_after_redirects, "CAA:release")`, stop. If none, repeat with
  `GET {MB}/release-group?...` (`release-groups` key) →
  `{CAA}/release-group/{id}/front` → `(URL, "CAA:release-group")`. Else empty.
- `itunes`: `GET {ITUNES}?term="<artist> <album>"&entity=album&limit=12`.
  Normalise with `lowercase` then delete every run of non-`a-z0-9`. Score per
  result (needs `artworkUrl100`): artist exact → +2, artist substring → +1;
  album exact → +2, album substring either direction → +1. Require total ≥ 3;
  keep the highest. Upscale the art URL by replacing `/<WxH>bb.` with
  `/1200x1200bb.` (regex `/\d+x\d+bb\.`). Return `(URL, "iTunes")`.
- `bandcamp`: slug = `lowercase(artist)` with every non-`a-z0-9` run deleted
  (fallback: raw lowercase if empty); candidates `[slug]` if it ends with
  `music`, else `[slug, slug+"music"]`. `GET https://{slug}.bandcamp.com/music`
  (skip non-200). Parse release grid items: list items whose class contains
  `music-grid-item`; each must contain an `/album/…` link and a title
  paragraph (class contains `title`) plus an `img src`. Strip HTML tags from
  the title, normalise as above; require `album_norm == title_norm` or
  `album_norm` contained in `title_norm`. First match wins; rewrite trailing
  `_<digits>.jpg` → `_10.jpg` (largest size). Label `Bandcamp`.
- `lastfm` (only when the API key exists): `GET {LASTFM}?method=album.getInfo
  &artist=&album=&api_key=&format=json`. Walk the `album.image` array;
  remember the last non-empty `#text` URL but stop early when a URL with
  `size` `mega` or `extralarge` is seen. Null if none. Label `Last.fm`.
- `image_template`: build the template URL with (artist, album); if present
  → `(URL, custom_name or "Custom")`.

Artist candidates `_artist_candidates(artist)` likewise:

- `wikipedia`: try the lead image of the exact title (`GET
  WIKI_SUMMARY(title percent-encoded)` → HTTP 200 → `originalimage.source`
  else `thumbnail.source`), label `Wikipedia`. Else disambiguation search
  `GET {WIKI_API}?action=query&format=json&list=search&srsearch="<artist>"
  &srnamespace=0&srlimit=8`: pick the first hit whose title lowercased equals
  the artist or starts with the artist and contains `(` (e.g. `Riverside` →
  `Riverside (band)`), and take its lead image (label `Wikipedia`). Else
  Commons file search `GET {WIKI_API}?action=query&format=json
  &generator=search&gsrnamespace=6&gsrlimit=10&gsrsearch="<artist>" musician
  &prop=imageinfo&iiprop=url|mime|size&iiurlwidth=1000`: require MIME
  `image/jpeg`/`image/png`, pixel width ≥ 400, artist (lowercased) contained in
  the file title (lowercased); reject titles matching whole words
  `cover|album|single|artwork|logo|poster|booklet|front|back`; score
  `1 + min(width/1000, 3) + 3` if the title matches whole words
  `singer|songwriter|musician|performing|performance|concert|portrait|photo|live`;
  keep the highest. Label `Wikimedia Commons`.
- `bandcamp`: `GET https://{slug}.bandcamp.com/` (same slugs). Extract
  `<title>…</title>`, strip tags/trim; require normalised artist contained in
  normalised title; reject titles containing `signup`, `livestream`,
  `watchlive`, or `available`. Extract the image trying three patterns in
  order: `og:image` property-then-content, content-then-property (both accept
  `meta` or `link`, `og:image` or `og:image:url`), then
  `link[rel=image_src]`; rewrite size suffix as above. Label `Bandcamp`.
- `itunes`: `GET {ITUNES}?term=<artist>&entity=musicArtist&limit=5` → first
  result’s `artworkUrl100` else `artworkUrl30` (null if neither); upscale to
  `600x600bb` with the same regex. Label `iTunes`.
- `deezer`: `GET {DEEZER}?q=<artist>` → first entry with `picture_xl` else
  `picture_medium`. Label `Deezer`.
- `lastfm`: `method=artist.getInfo` → last non-empty `image.#text`.
  Label `Last.fm`.
- `image_template`: template with (artist, `""`).

Public behaviour:

- `album_art_choices(artist, album, prefer_size=600)` /
  `artist_art_choices(artist)` → array of `{source, data_bytes}`: build the
  ordered candidate list above, download each URL, keep successful downloads.
  Used for the choose-mode picker (top candidate per source).
- `fetch_album_art(folder, artist, album, overwrite=true, prefer_size=600,
  only_source=null)` — the Electron port adds `only_source`: when set to a
  source id (builtin or `custom:<id>`), the candidate walk is restricted to
  that one source (used by the bulk queue's per-item source choice);
  `fetch_artist_art(folder, artist, overwrite=true)` → `ArtResult`: if the
  folder is not a directory → `(false, null, null, "album folder not found"` /
  `"artist folder not found")`. If art already exists and `overwrite` is false
  → `(false, existing_path, null, "art exists")` without network. If no
  candidates → `(false, null, null, "no artwork found online"` /
  `"no artist art found online")`. Else first successful download wins: write
  via `write_art_file` (`folder`/`artist` base) → `(true, dest, source, "ok")`
  (save failures are skipped, not fatal). If all fail →
  `(false, null, null, "download failed")`.
- `image_size(path)` → `(width, height)` or null on error.

Embedded art (per audio format; tolerate missing text tags when pictures
exist — a file can carry artwork with no text tags):

- `extract_embedded_art(path)` → `(bytes, mime)` or null: MP3 → first `APIC`
  frame (`mime` or `image/jpeg`); FLAC → native picture list first element,
  else tag picture list, else first base64 `metadata_block_picture` decoded as
  a FLAC Picture; M4A/MP4 → first `covr` entry (`image/png` iff typed PNG else
  `image/jpeg`); OGG/Opus → base64 `metadata_block_picture`; WMA → each
  `WM/Picture` decoded with §4.5 until one parses. Extension decides the
  branch (MP3 branch also triggers if any `APIC:` key exists; FLAC branch
  triggers on FLAC/VCFLAC type names or `.flac`).
- `embed_art(path, image_bytes, pic_type=3)` → boolean: MIME from
  `_mime_of_image` (`PNG` → `image/png`, `WEBP` → `image/webp`, everything
  else → `image/jpeg`; second return is `png` only for PNG else `jpg`).
  MP3: delete only the `APIC` frames whose picture type equals `pic_type`
  (frames of other types — back covers, booklets, logotypes — are
  preserved), then add `APIC(encoding=3, mime, type, desc="",
  data)`. FLAC: fail (false) if no native picture list; else clear + add
  `Picture(type, mime, data)`. M4A/MP4: store `covr=[cover(bytes, PNG iff png
  else JPEG)]` (type is always front cover — MP4 stores no type). OGG/Opus:
  store `metadata_block_picture=[base64(Picture.write())]`. WMA: store
  `WM/Picture=[build_asf_picture(type, mime, "", bytes)]`. Create a tag
  container if missing (except MP3/FLAC paths that fail as documented);
  return false with a log/notice for unsupported extensions. Note: picture
  read/write for OGG via this path is version-sensitive in the reference
  stack — callers must fail safely.

---

## 8. Repair (MP3/ID3 defect fixer)

Scope: MP3/ID3 only. Any file whose tag backend is not ID3 returns “clean”
without opening. Repairs are in-place; no backups are made by this module
(callers back up first). Only the offending frames/fields are touched; the
audio stream and every other frame survive; a repair that finds defects saves
exactly once, and only then.

Two curated defects (a short table, not a generic rule):

- Duplicate tag keys: a `TXXX:<name>` user-text frame whose name matches a
  standard frame’s external key. The table is exactly
  `{"encoder" → "TSSE", "disc" → "TPOS"}` (lowercase description → standard
  frame ID). Rationale: only these single-word keys are genuinely reported
  twice by downstream readers (observed with fre:ac writing `TSSE` +
  `TXXX:ENCODER` and `TPOS` + `TXXX:DISC`; media servers folding tags into a
  case-insensitive map crash on the duplicate). Multi-word fields such as
  `TXXX:ALBUM_ARTIST` beside `TPE2` are **not** duplicates (readers keep them
  distinct) and must be preserved, including real MusicBrainz data.
- `duplicate_tag_keys(tags)` → array of stored descriptions: null tags → `[]`;
  read all `TXXX` frames (on error `[]`); per frame trim the description, skip
  empties; look up `lowercase(desc)` in the table, skip if absent; check the
  standard frame is present (`fid in tags`, on error false); collect exact
  stored-case descriptions, deduplicated. Return values are directly usable as
  `TXXX:<desc>` delete keys (case-sensitive).
- Covers with an empty MIME type: an `APIC` frame whose image bytes are valid
  JPEG/PNG but whose MIME field is empty/whitespace. Downstream readers then
  expose no attached-picture stream and the cover disappears.
- `_sniff_image_mime(bytes)`: first 3 bytes `FF D8 FF` → `image/jpeg`; first
  8 bytes `89 50 4E 47 0D 0A 1A 0A` (`‰PNG…`) → `image/png`; else null.
- `broken_apic_mimes(tags)` → array of frame indexes: null tags → `[]`; read
  all `APIC` frames (on error `[]`); per index skip if `mime` is non-blank
  after trimming; take `data` bytes (empty → skip); require sniffable JPEG/PNG
  **and** image-library validation returning JPEG/PNG (the repairable set is
  exactly `{JPEG → image/jpeg, PNG → image/png}`). Collect indexes.

Records: `FileIssues{path, tag_keys[], covers[], repaired=false, error=""}`:
`found` = `len(tag_keys)+len(covers)`; `summary()`: error → error; 0 → `clean`;
else `tags a, b` and/or `<N> cover MIME(s)` joined with `; `.
`RepairSummary{scanned, files_with_issues, files_repaired, tag_keys, covers,
fixed_paths[], failures[]}`.

- `scan_file(path)` (read-only): non-ID3 → clean record (no open). Open the
  ID3 tag set (fail → `error=str(error)`); null tags → clean; else fill both
  lists (on error `error=str(error)`).
- `repair_file(path)`: same guards; if nothing found return without saving.
  Delete each `TXXX:<stored_desc>`; re-fetch the `APIC` list (order is
  unchanged since no APIC frames were added/removed, so detected indexes still
  align); for each cover index in range, sniff its current bytes and set
  `frame.mime` if sniffable; save once; `repaired=true` + info log. On error
  `error=str(error)` + warning log.
- `scan_paths(paths, progress=null)`: per path scan, `scanned+=1`, accumulate
  (`tag_keys`/`covers` sums, `found→files_with_issues+=1`,
  `repaired→files_repaired+=1` plus path, `error→failures+="name: error"`);
  call `progress(done_count, total_count)` after each file, swallowing its
  errors. Returns `{summary, records}` — the GUI's read-only draft.
- `repair_paths(paths, progress=null)` where
  `progress(done_count, total_count)`: same accumulation over `repair_file`
  (unexpected exceptions become `FileIssues(path, error)`); call progress
  after each file, swallowing its errors; info log with all six counters.
- `format_summary(s)`: no issues and no failures →
  `Checked <N> file(s); no problems found.` Else `Checked <N> file(s)` plus,
  when non-zero, `repaired <N> file(s)`, `removed <N> duplicate tag key(s)`,
  `fixed <N> cover MIME field(s)`, `<N> failed`, joined with `; ` plus `.`.
- App wiring (contract): File → Repair scans all MP3s (`scan_paths`), shows
  the drafted fixes, and applies them only after the user confirms; a backup
  session is made first unless the user turned backups off (`repair_backup`
  setting, default on). Scan and apply both stream per-file progress and keep
  running in the background. In a port, back up before `repair_paths` unless
  the user explicitly opted out.

---

## 9. FLAC check (byte-level honesty checker; never writes)

Single-file truth source for “what is this file, honestly”. Other modules
trust the extension; this module reads the bytes. Deterministic and
container-aware, with one deliberate heuristic exception: the spectral test
(§9.4) infers a lossy source from band shape — reported as measured numbers
plus a labelled guess, never proof. Only the standard library is needed for
header work; `ffmpeg` (decode/MD5/spectrum/remux), `ffprobe` (parameters), and
`flac` (frame verification) are used when present and reported as “not
verified” when absent. See `ARCHITECTURE.md § The FLAC checker` for flow and
the spectral docs for rationale. Do not re-tune thresholds.

### 9.1 Identification (header bytes only)

Magic table `(bytes, offset, container_id, label)`, matched against the first
16 bytes (`head[offset:offset+len] == magic`), first hit wins:

- `fLaC`@0 → `flac`/`FLAC`; `OggS`@0 → `ogg`/`Ogg`; `RIFF`@0 → `riff`/`RIFF`;
  `FORM`@0 → `form`/`AIFF`; `ftyp`@4 → `isobmff`/`MP4/M4A`; `ID3`@0 →
  `id3`/`ID3v2 tag`; `MAC ` (with trailing space)@0 → `ape`/`Monkey's Audio`;
  `wvp`@0 → `wavpack`/`WavPack`; `TTA1`@0 → `tta`/`TTA`; `MPCK`@0 and `MP+`@0
  → `musepack`/`Musepack`; `ADIF`@0 → `adpcm`/`ADPCM`; `#!AMR`@0 → `amr`/`AMR`;
  bytes `1A 45 DF A3`@0 → `matroska`/`Matroska/WebM`; five MP3 syncs@0 →
  `mp3`/`MP3`: `FF FB`, `FF F3`, `FF F2`, `FF FA`, `FF E3`.
- Codec table `codec → (label, lossless)`: `flac→(FLAC,true)`,
  `alac→(Apple Lossless,true)`, `aiff→(PCM,true)`, `pcm→(PCM,true)`,
  `ape→(Monkey's Audio,true)`, `wavpack→(WavPack,true)`, `tta→(TTA,true)`,
  `shorten→(Shorten,true)`, `aac→(AAC,false)`, `mp3→(MP3,false)`,
  `opus→(Opus,false)`, `vorbis→(Vorbis,false)`, `speex→(Speex,false)`,
  `musepack→(Musepack,false)`, `ac3→(Dolby Digital,false)`,
  `ec3→(Dolby Digital Plus,false)`, `amr→(AMR,false)`, `adpcm→(ADPCM,false)`.
- MP4 sample-entry fourCC → codec: `fLaC→flac`, `dfLa→flac` (same codec; Apple
  shipped one spelling, ffmpeg accepts both; Tidal streams `fLaC`),
  `alac→alac`, `mp4a→aac`, `ac-3→ac3`, `ec-3→ec3`, `Opus→opus`, `sowt/twos/
  lpcm/in24/fl32/fl64/raw␣→pcm`.
- Boxes whose payload is itself boxes: `{moov, trak, mdia, minf, stbl, udta,
  meta, ilst, moof, traf, mvex, edts, dinf, wave, meco, sinf, schi}`.
- Every audio extension known: `{.flac, .mp3, .m4a, .mp4, .m4b, .aac, .alac,
  .ogg, .oga, .opus, .wav, .aiff, .aif, .aifc, .ape, .wv, .wvp, .tta, .mpc,
  .mp+, .amr, .mka, .webm, .wv12}`.
- Accepted containers per extension (a `.flac` file must be **native**;
  Ogg-FLAC is lossless but not a `.flac` file): `.flac→{flac}`;
  `.m4a/.mp4/.m4b/.aac/.alac→{isobmff}`; `.mp3→{mp3}`; `.ogg/.oga/.opus→{ogg}`;
  `.wav→{riff}`; `.aiff/.aif/.aifc→{form}`; `.ape→{ape}`; `.wv/.wvp→{wavpack}`;
  `.tta→{tta}`; `.mpc/.mp+→{musepack}`; `.amr→{amr}`; `.mka/.webm→{matroska}`
  (`.wv12` has no entry).
- FLAC block types: `0 STREAMINFO, 1 PADDING, 2 APPLICATION, 3 SEEKTABLE,
  4 VORBIS_COMMENT, 5 CUESHEET, 6 PICTURE, 127 INVALID`; labels as named,
  fallback `type <N>`/raw integer in errors.
- Normal release formats (informational only, never an error):
  rates `{44100, 48000, 88200, 96000, 176400, 192000}`, depths `{16, 24}`.
- FLAC location constants: `native`, `mp4`, `ogg`, `id3` (`native` = `fLaC` at
  offset 0, the only form a `.flac` file may take). Severities `error`,
  `warning`, `info` ordered `error > warning > info` (worst = smallest rank;
  unknown severities ignored).

`Identification` record: `container` (default `unknown`),
`container_label` (default `Unknown`), `codec` (default `""`), `codec_label`
(default `""`), `lossless` (true/false/null), `brand` (MP4 major + compat,
default `""`), `id3_bytes` (0), `mp4_entries` (fourCC array),
`mp4_audio` (entry or null), `flac_box` (byte-span or null), `wav` (map),
`has_cover_atom`/`has_cover_track` (false), `notes` (strings).
`flac_location`: null if codec ≠ `flac`; else `id3` if container is
`flac`/`id3` and `id3_bytes` ≠ 0 else `native`; `mp4` if `isobmff`; `ogg` if
`ogg`; else null. `Mp4AudioEntry{fourcc, channels=0, sample_size=0,
sample_rate=0, total_samples=0, timescale=0, duration_units=0, trak=0}`.

Box walk (ISO-BMFF/MP4): `_iter_boxes(buffer, start, end, depth)` yields
`(type_bytes, payload_start, payload_end)`; stop if `depth > 10`. Per box:
`size` = big-endian 32-bit; type = next 4 bytes; header 8. If `size == 1`,
read 64-bit big-endian size at +8 (header 16; stop if beyond end). If
`size == 0`, size = `end − offset` (to end). If `size < header` stop; payload
= `[offset+header, min(offset+size, end))`; if truncated stop; if empty
(zero-payload box, e.g. ffmpeg's `free`) skip it and keep walking; yield;
advance by `size`. All bounds-checked so truncated/lying lengths end the walk.

`_read_mp4`: state `{brand, entries[], flac_box=null, trak=0, cover_atom=false,
cover_track=false, track{}}`; depth-first walk from 0. `ftyp` (payload ≥ 4):
major = Latin-1 4 bytes, compat = Latin-1 4-byte chunks from +8 while ≥ 4
remain, `brand = major + ("/" + space-joined compat if any)`. `trak` increments
the track counter. `mdhd`: version = first payload byte; v1 and payload ≥ 32
→ `(BE32[+20:+24], BE32[+24:+32])` (timescale, duration); else if payload ≥ 20
→ `(BE32[+12:+16], BE32[+16:+20])`; store as `"<trak>.mdhd"`. `stts`: if
payload < 8 return; runs = BE32[+4:+8]; total = sum of BE32 sample_counts for
`min(runs, 2^20)` runs of 8 bytes (`at = start+8+i*8`, break if beyond);
store as `"<trak>.stts"`. `stsd`: if payload < 8 return; count = BE32[+4:+8];
`off = start+8`; for `min(count, 32)` entries: need 8 bytes; entry size =
BE32, type = 4 bytes; break if `size < 8` or beyond payload; fourCC = Latin-1;
`jpeg`/`png␣`/`avc1` → cover-track true; if fourCC is a known codec, parse an
audio entry (fixed offsets: skip 8-byte box header, then at body+16 read 4×
big-endian 16-bit `channels, depth, compression, packet`, at body+24 read
big-endian 32-bit rate >> 16; on struct error return empty entry), tag with
`trak`, append; if FLAC and no box yet, locate the config box: at
`entry_start+36` expect 4-byte size + `dfLa`/`fLaC` with `8 ≤ size ≤ remaining`
→ `(body, body+size)`, else fallback `(entry_start, entry_end)`; advance by
entry size. `ilst`: any child box `covr` → cover-atom true. Recurse into
containers in the set above; `meta` is a FullBox — skip its first 4
version/flags bytes before recursing.
After the walk: per entry attach `(timescale, duration_units)` from
`"<trak>.mdhd"` (default 0,0) and `total_samples` from `"<trak>.stts"`
(default 0); `mp4_entries` = fourCCs; audio = first entry whose mapped codec
is known and not `pcm`, else first entry if any; if audio, `mp4_audio` + codec
from the fourCC map (unknown → `""`); else if any entries, codec = `aac`.

`_id3v2_length(header)`: 0 if shorter than 10 bytes or not starting `ID3`;
else synchsafe `size = (b6&0x7F)<<21 | (b7&0x7F)<<14 | (b8&0x7F)<<7 |
(b9&0x7F)`, return `size + 10`.

`identify(head_bytes)`:

- Empty head → unknown record. Else first magic hit wins; no hit → note `no
  recognised audio signature`, return unknown.
- `flac` → codec FLAC/lossless. `id3`: tag length from above;
  `id3_bytes` = length; inner 16 bytes at `[len:len+16]` matched against the
  magic table: `flac` → codec FLAC + note `ID3v2 tag of <N> bytes before the
  fLaC marker`; `mp3` → **relabel** container/label to MP3, codec MP3/lossy +
  note `ID3v2 tag of <N> bytes before the first frame`; else note `ID3v2 tag
  of <N> bytes, unknown audio after it` (codec stays empty).
- `ogg`: search the first 65536 bytes for `7F 46 4C 41 43` (`\x7fFLAC`) →
  FLAC; else `OpusHead` → Opus/lossy; else `01 vorbis` → Vorbis/lossy; else
  `Speex␣␣␣` → Speex/lossy; else label `Ogg, unknown codec` + note.
- `riff`: bytes [8:12] == `WAVE` → codec PCM/lossless + WAV map from the `fmt␣`
  chunk (find `fmt `, need 24 bytes: little-endian
  `tag,channels,rate,byterate,align,bits` (`<HHIIHH`); label PCM / `PCM float`
  / `format 0x…`; lossless iff tag in {1,3,6,7}); else label `RIFF (not WAVE)`.
- `form` (AIFF): bytes [8:12] `AIFF`/`AIFC` → codec `aiff`/PCM/lossless; else
  label `AIFF-family (<bytes>)`.
- `isobmff`: run the MP4 walk; codec = found codec or `aac`; label/lossless
  from the codec table (unknown → `(codec, null)`); cover-track note if set.
- Anything else: codec = container id; label/lossless from the codec table;
  MP3 containers add an MP3 description (MPEG version/layer/rate/bitrate from
  fixed tables: versions `{3:[44100,48000,32000], 2:[22050,24000,16000],
  0:[11025,12000,8000]}`, bitrate tables per (version,layer) as in code;
  fields at `(byte1>>3)&3` version, `(byte1>>1)&3` layer, `(byte2>>4)&15`
  bitrate id, `(byte2>>2)&3` rate id; output e.g. `MP3 MPEG-1, Layer III,
  44 kHz, 128 kbps CBR`).

### 9.2 FLAC metadata and audio facts

`StreamInfo` (decoded 34-byte STREAMINFO):
`min_block, max_block` (big-endian 16-bit each), `min_frame` (3-byte BE),
`max_frame` (3-byte BE), 8-byte packed big-endian
(`sample_rate = packed >> 44`, `channels = ((packed >> 41) & 7) + 1`,
`bit_depth = ((packed >> 36) & 31) + 1`,
`total_samples = packed & 0xFFFFFFFFF` (low 36 bits)), `md5` (16 bytes hex).
`duration = total_samples / sample_rate` or 0. `has_md5` = md5 non-empty and
not all `0` characters. `problems()` (impossible values only; uncommon-but-real
rates are **not** flagged): rate present and not 3000–768000 → `sample rate
<N> Hz`; channels present and not 1–8 → `<N> channels`; depth present and not
4–32 → `<N> bit depth`; min/max block present and not 16–65535 → `minimum/
maximum block size <N>`; min>max (both present) → `block sizes inverted
(<a> > <b>)`; min-frame>max-frame → `frame sizes inverted (…)`; max-frame >
2^20 → `maximum frame size <N,> bytes` (thousands separator). `sane` = rate,
channels, and depth all present **and** no problems. `describe()` =
`"<depth>-bit|unknown depth, <rate> Hz|unknown rate, <ch> ch|unknown channels"
[, "<M:SS>"]` (duration appended when known).

`read_flac_metadata(buffer, offset_past_fLaC)` → `FlacMetadata`: walk
`(last|type|length)` 4-byte headers (`last = byte0 & 0x80`, `type = byte0 &
0x7F`, `length` = 3-byte BE) with a 64-iteration guard. Truncated block →
error `metadata block <LABEL> is truncated`. Record `(type,length)`; first
STREAMINFO with length ≥ 34 decodes once (only while no MD5 has been stored);
Vorbis-comment blocks decode as little-endian `vendor_length + vendor UTF-8 +
count + (length + bytes)` entries split on the first `=` with uppercased keys
(capped at 65536 entries); PICTURE/SEEKTABLE increment counters. `last` set or
guard exceeded ends the walk (`metadata block chain does not terminate`). No
blocks → `no metadata blocks found`; STREAMINFO missing/unreadable (no MD5 and
rate 0) → `STREAMINFO block is missing or unreadable`.

`read_mp4_flac_metadata(buffer, box_span_or_null)`: null box → `no FLAC sample
entry in this MP4`. Else take `buffer[box_start+12 : box_end]` (8-byte box
header + 4-byte version/flags), require ≥ 38 bytes else `FLAC sample entry is
too small to hold STREAMINFO`; first byte `& 0x7F` must be STREAMINFO (0) else
`first block in the MP4 FLAC entry is <LABEL>, not STREAMINFO`; decode
`parse_streaminfo(body[4 : 4+min(length,34)])` where length is the 3-byte BE
block length.
`read_ogg_flac_metadata(buffer)`: find `\x7fFLAC`; absent → `no FLAC marker
inside the Ogg stream`; else `read_flac_metadata(buffer, index+5)`.
`FlacMetadata{streaminfo, blocks[] as (type,length), vendor="", comments={},
pictures=0, seektable=0, error=""}` plus `types` and `block_names()` (label
lookup, fallback `type <N>`).

`AudioFacts{sample_rate=0, bit_depth=0, channels=0, total_samples=0,
duration_seconds=0.0, source="unknown"}`: `duration` = `duration_seconds` if
set else `total_samples/sample_rate` else 0; `described` = rate, depth, and
channels all non-zero; `describe()` = `unknown parameters` if rate and
channels are both 0, else the same `<depth>, <rate>, <channels>` triple plus
`, <M:SS>` when duration is known. `format_duration(s)` = `<minutes>:<SS>`
with seconds zero-padded (`max(0,int(s))`).

`_resolve_audio_facts(ident, report)` (no I/O; prefer the truth):
RIFF with a WAV map → wav-header facts (rate/depth/channels from WAV) and
override codec label/lossless from WAV. MP4 with a sample entry →
`seconds = duration_units/timescale` (0 if timescale 0; when that is 0 the
sane STREAMINFO duration stands in — DASH-style packaging can leave mdhd
empty),
`samples = STREAMINFO total if sane else 0`, and if still 0 with a known entry
rate, `samples = round(seconds*rate)`; source `mp4-sample-entry`. Else if
STREAMINFO has a rate → streaminfo facts. Else source `unavailable`.
`_attach_flac_metadata(head, ident, report)`: native → read at offset 4; ID3
→ at `id3_bytes+4`; OGG → OGG reader; MP4 → MP4 reader with the stored box
(clearing it afterwards).

`probe(path, verify=false, deep=false, head_size=4 MiB)` → `FileReport`
(never writes; on stat/read error returns a report with `error` set):

1. Stat size, read the head (first `head_size` bytes); identify; copy
   container/label, codec/label (fallback to container label), lossless,
   location, brand, and notes.
2. Attach FLAC metadata by location; resolve audio facts.
3. If `verify` or `deep`: fill parameters via `ffprobe` (only when **not**
   already described with a sample count; command `ffprobe -v error
   -select_streams a:0 -show_entries
   stream=sample_rate,channels,bits_per_raw_sample,duration,nb_samples -of
   json <path>`, 300 s timeout; tolerant `int(float(v))`/`float(v)` parsing
   with fallbacks; source `ffprobe`) then run verification
   (`native = report.native_flac`).
4. Judge (§9.3). If `deep` and `lossless` is not false (true **or** unknown):
   `spectral_facts(path, duration=audio.duration, windows=16)` then spectral
   judgment. The spectral default is `windows=4`; deep scans use 16.

`FileReport{path, size, extension(lowercased), container, container_label,
codec, codec_label, lossless, flac_location, brand, audio, metadata, verify,
spectral_or_null, findings[], notes[], error}`:
`status` = `error` if set else worst finding severity else `info`;
`ok` = status is `info`; `needs_remux` = lossless true and location not null
and not `native`; `native_flac` = container `flac` and location `native`/`id3`;
`is_lossy` = lossless false. `headline()` =
`"<container-label> container, <codec-label> audio[, <params>][, LOSSY|lossless]"`
where params prefer audio facts, else sane STREAMINFO, else bare duration.
`to_payload()` JSON: path/size/extension/status/container(+label)/codec
(+label)/lossless/location/brand, `audio{sample_rate,bit_depth,channels,
total_samples,source}`, `metadata{blocks:[names],vendor,pictures,seektable,
streaminfo_sane,md5 (or "" when absent)}`, `verify{ok,method,detail}`,
`spectral{rolloff_hz,wall_db,wall_hz,windows,matching_windows,likely_lossy}` or
null, `findings[{code,severity,message,fix}]`, `notes`, `error`.

### 9.3 Verdict (`_judge`; pure logic, in order)

- `header_invalid` ERROR if metadata has an error and codec is FLAC:
  `the FLAC metadata is unreadable: <error>` / fix `the file is truncated or
  damaged; get it again`.
- `streaminfo_bogus` if STREAMINFO problems exist and rate is present:
  `the STREAMINFO block is not self-consistent -- it claims <p; p>`; native
  → ERROR (`a native FLAC with this STREAMINFO is broken`), foreign →
  WARNING (`the parameters below come from the <audio-source> instead`).
- If extension is `.flac` and codec ≠ `flac`: label = codec or container
  label; lossy → `not_flac` ERROR
  `this is <label>, not FLAC: lossy audio in a .flac file (the extension hides
  how it was encoded)` / fix `rename it to .<right-ext> or re-encode it from a
  lossless source; wrapping lossy audio in FLAC adds size, not quality`; else
  `this is <label>, not FLAC` / fix `rename it to .<right-ext>`.
- Else if `needs_remux`: with `.flac` → `flac_not_native` ERROR
  `the audio is lossless <codec-label>, but the FLAC stream is inside a
  <container-label> container, so the file is not a .flac file: readers that
  look for the fLaC marker (Nicotine+, mutagen, 'file') reject it` / fix
  `remux the audio into a native FLAC stream (no re-encoding)`; with an honest
  extension → `flac_in_other_container` INFO `the <container> container holds
  a FLAC stream, which is unusual but valid -- only players that expect a bare
  FLAC stream will object; the .<ext> extension is honest about the container`
  / fix `leave it, or remux to native FLAC if you want maximum compatibility`.
- Else if location is ID3 → `id3_before_flac` ERROR
  `an ID3v2 tag of <N> bytes sits before the fLaC marker, so the file does not
  start with fLaC and most readers reject it` / fix `remux or strip the ID3 tag`.
- Else if the extension is known and the container is not accepted →
  `extension_mismatch` WARNING `<ext> should hold <want>, but this is a
  <container-label> file` (want = ` or `-joined sorted accepted set) / fix
  `rename it to .<right-ext>`.
- If lossy and extension in `{.flac,.ape,.wv,.tta,.alac,.wav}` →
  `lossy_where_lossless_expected` ERROR
  `lossy <codec-label> audio in a lossless library (<ext>)` / fix
  `re-acquire lossless audio if you need lossless`.
- If `verify.ok` false → `verification_failed` ERROR
  `verification failed (<method>): <detail>`; else if null with a method →
  `not_verified` INFO with the detail string.
- If STREAMINFO has no MD5 and container is `flac` → `md5_absent` INFO
  `the STREAMINFO records no MD5, so nothing can prove later that the audio
  was not altered`.
- If STREAMINFO is sane and audio is described and rate not in common rates or
  depth not in common depths → `unusual_parameters` INFO
  `<depth>-bit <rate> Hz is not a normal release format, so confirm the source
  really was this and was not upsampled`.
- Cross-check (only when sane **and** described; skipped for native FLAC):
  for sample rate / bit depth / channels, if both sides present and unequal →
  `parameter_conflict` WARNING
  `the FLAC STREAMINFO and the container disagree: <label> <claimed> in
  STREAMINFO but <actual> in the <source>; …` / fix
  `trust the container: it is what the decoder reads`.
- Notes appended (not findings): `<N> embedded picture block(s)`; `encoder:
  <vendor>`; `cover art present (covr atom)`; `cover art stored as a video
  track`; `no Vorbis comments` (native FLAC with no comments).
- Right-extension helper: by codec
  `{flac→flac, alac→m4a, pcm→wav, aiff→aiff, ape→ape, wavpack→wv, tta→tta,
  musepack→mpc, mp3→mp3, aac→m4a, opus→opus, vorbis→ogg, speex→ogg, ac3→ac3,
  ec3→ec3}` else by container `{isobmff→m4a, ogg→ogg, riff→wav, form→aiff,
  ape→ape, wavpack→wv, tta→tta, matroska→mka}` else `bin`.
- `_verify(report, native)`: FLAC codec → full stream verification (below);
  lossy → `(null, "none", "lossy audio: there is nothing lossless to verify")`;
  else → `(null, "none", "no verifier for this format")`.

Bulk scanning: `iter_audio_files(root, extensions_or_null)` — a file path
returns `[itself]` (no extension filtering); a directory is walked
recursively (sorted) and every regular file kept whose lowercased suffix is in
`extensions` (dot-normalised set) when given, else in `AUDIO_EXTENSIONS`
(§9.1; deliberately broad so a lossy file hiding in a FLAC folder is found).
`check_paths(paths, extensions, verify, deep, concurrency, cache_root,
progress, on_report)` →
`CheckSummary{scanned, ok, suspect, bad, lossy, not_lossless_claimed,
need_remux, unverifiable, cache_hits, reports[]}`: per file `probe`; `ok/suspect/bad`
count `status == info/warning/error`; `lossy` counts `is_lossy`;
`need_remux` counts the flag; `not_lossless_claimed` counts `.flac` files
whose lossless is not true; `unverifiable` counts `verify.ok` null. When
`deep` is set, files are probed in per-directory batches (the file list is
sorted, so each directory's files are contiguous) and each batch is passed
through `annotate_album_context` (§9.4) before its reports are emitted;
emission order and the callback contract are unchanged. `concurrency`
(default 1) probes up to that many files of a directory batch at once —
probe is subprocess-bound (ffprobe/ffmpeg/flac), so lanes overlap
naturally; results keep list order, so emission order and the
album-context annotation are unchanged. `cache_root` (default null) opts
in to the per-root result cache (`src/backend/flaccache.js`, one
`flaccheck_cache-<hash>.json` per resolved root, version-gated load,
atomic tmp+rename save): a file is served from the cache when its size
and mtime are unchanged and the cached `verify`/`deep` options are at
least as strong as requested (both are strict supersets of the weaker
scan); misses are probed and stored raw — before album-context
annotation, which always runs per scan over the assembled batch. The
save prunes entries whose files no longer exist and also happens when
an `on_report` exception cancels the scan (probed files keep their
upgraded entries). `cache_hits` counts the served-from-cache files.
The GUI passes the scanned folder as `cache_root`; the CLI stays
cache-free. `flaccheck:resetCache` deletes every root's cache file and
returns the count. `progress
(n,total)` is best-effort (errors swallowed); `on_report(summary, report, n,
total)` is called with the running summary and any exception it raises escapes
(this is how a UI cancels a long scan while keeping collected rows).
`format_report(report, verbose=true)`: first line `"<status-padded-8>
<path>"`, second `headline()` indented 4; optional `brand:` line; optional
`verify (<method>): pass|FAIL|not verified -- <detail>`; per finding
`    <!!| !|  > [<code>] <message>` plus `       -> <fix>` when verbose and a
fix exists; per note `    -  <note>`; error as `    !! <error>`.
`format_summary(s)`: `Checked <N> file(s)` plus `; <N> bad` / `; <N> suspect` /
`; <N> needing a lossless remux` / `; <N> lossy` /
`; <N> not lossless` (only when no lossy count) / `; no problems found` (when
neither bad nor suspect), ending with `.`.

Verification (needs binaries):

- PCM encoder map for MD5: `{8→pcm_s8, 16→pcm_s16le, 24→pcm_s24le,
  32→pcm_s32le}`.
- `verify_with_flac(path)` → `{ok, method, detail}`: no `flac` binary →
  `(null, "flac", "the flac command is not installed")`. Run
  `flac -t -s -w <path>` (1800 s timeout); failure to launch → null. Exit 0 →
  `(true, "flac -t", "every frame decodes and matches the recorded MD5")`.
  Else take the last non-empty stderr/stdout line (or `exit status <N>`); if
  the combined output contains warnings **and** no `ERROR` lines **and** at
  least one warning **and** every warning mentions the missing MD5
  (`cannot check MD5`-style) → `(null, "flac -t", "decodes cleanly, but the
  stream records no MD5 to check it against")` (a file without a recorded hash
  still decodes); else `(false, "flac -t", reason)`.
- `decoded_md5(path, bit_depth)` → lowercase hex or null: look up the encoder;
  null if unknown depth or no `ffmpeg`. Run
  `ffmpeg -v error -i <path> -map 0:a:0 -c:a <enc> -f md5 -` and parse the
  `MD5=<hex>` line. Encoding is **little-endian** — big-endian silently
  mismatches every file.
- `verify_flac_stream(path, metadata, native)`:
  native → `verify_with_flac`; if conclusive (true/false) return it; else if a
  usable MD5 and depth exist, compare decoded vs recorded MD5
  (`(true, "ffmpeg md5", "decoded audio matches the recorded MD5")` vs
  `(false, "ffmpeg md5", "decoded MD5 <got> != recorded <want>")`); else return
  the inconclusive result. Foreign container → require `ffmpeg`
  (`(null, "none", "install ffmpeg to decode-verify this file")` if absent);
  trial-decode `ffmpeg -v error -i <path> -map 0:a:0 -f null -`; non-zero exit
  or any stderr → `(false, "ffmpeg decode", last_stderr_line)`. If a usable
  sane MD5 exists, compare as above (undecodable MD5 → `(true, "ffmpeg decode",
  "decodes cleanly")`); else `(true, "ffmpeg decode", "decodes cleanly (no
  usable reference MD5 in this container)")`.
- `have_ffmpeg()/have_flac()` = binary found on PATH. `file_md5(path)` =
  hex MD5 of the whole file, 1 MiB chunks (remux proof).

### 9.4 Spectral heuristic + spectrogram (summary; full derivation in SPECTRAL docs)

`SpectralFacts{rolloff_hz, reference, wall_db_or_null, wall_hz, windows,
matching_windows}`; `likely_lossy = (rolloff == 0) or (wall_hz ≤ 20700 and
wall_db ≤ −15.5)`. Constants: analysis rate 44100 Hz, FFT window 4096 points
(~10.8 Hz/bin, ~93 ms), analysis band 8000–21900 Hz, energy threshold −60 dB,
quiet-window drop −20 dB, per-window cutoff limit 20900 Hz, edge span 600 Hz,
edge-position limit 20700 Hz, wall threshold −15.5 dB, wall geometry
reach 700 / span 400, smoothing 200 Hz.

Pipeline (all levels relative to each window’s own 1–4 kHz reference, so quiet
passages measure their noise floor instead of the music):

1. Take `N` slices spread across the track
   (`start = duration*(i+0.5)/N − window/rate/2`, clamped ≥ 0; short/quiet
   files fall back to a 3 s assumed duration): decode each as mono 44100 Hz
   16-bit (`ffmpeg -ss <start> -i <path> -map 0:a:0 -ac 1 -ar 44100 -c:a
   pcm_s16le -f s16le -t <window/rate+0.05> -`; little-endian; big-endian hosts
   byte-swap; scale by 1/32768). Skip windows shorter than half the FFT size,
   with peak absolute sample < 1e-4 (digital silence), or whose 1–4 kHz maximum
   magnitude ≤ 1e-9.
2. Per window: Hann window `0.5 − 0.5·cos(2πi/n)`, radix-2 FFT, magnitude
   spectrum `|X|/n` (bins 0..n/2). Reference = maximum magnitude in 1–4 kHz.
3. Drop windows more than 20 dB below the loudest reference
   (`ref ≥ loudest · 10^(−20/20)`); require ≥ 2 survivors else return null
   (too quiet to measure — never a guess).
4. Convert to dB `20·log10(max(mag,1e-12)/ref)`; median across survivors per
   bin (one odd window must not decide). Peak-hold smoothing ±200 Hz
   (each bin = max over ±radius).
5. `_shape_from_db`: rolloff = highest bin ≥ −60 dB (0 if none — the band is
   gone, which is a finding, not a missing measurement); edge = position of
   the steepest 600 Hz drop in the band; wall = mean level in
   `[edge+300,edge+700]` (floor) minus mean in `[edge−700,edge−300]`
   (plateau) — negative for a cliff, compared against −15.5 (null if either
   side is empty). Invalidate notches (return `(cutoff,0,null)`) if any bin ≥
   −60 dB sits in `[edge+1100, ceiling]` — a codec wall has nothing above it.
   `matching` = survivors (windows that passed the quiet gate) whose own
   rolloff ≤ 20900 (0 counts as band-limited).

`_judge_spectral(report)`: null facts → note
`spectral shape not measurable (quiet, too short, or no ffmpeg)`. Rate ≥ 88200
→ note `the spectrum was measured through 44.1 kHz, so anything above 22 kHz
in this <rate> Hz file was not examined`. If likely-lossy → finding
`band_limited` WARNING
`the band ends at <kHz> kHz [behind a <dB> dB cliff] (<m> of <n> windows
agree) -- <hint>. This FLAC wraps audio that was already lossy (heuristic, not
proof: quiet or dark masters can look the same)` (or `nothing above 8 kHz`
when rolloff is 0) with fix `if this came from a lossy source, go back to a
lossless rip before transcoding`; hint = `a very low-bitrate source, which
stops far below any release format` (0), `about 16 kHz, the usual signature of
128 kbps MP3 or a low-bitrate stream` (≤ 16500),
`between 16 and 19.5 kHz, consistent with 192-256 kbps MP3 or AAC` (≤ 19500),
else `about 20 kHz, consistent with 320 kbps MP3 or a good AAC source`. Else if
rolloff present but ≤ 20900 → note `energy present up to <kHz> kHz, but it
slopes down instead of dropping off a cliff: a dark or filtered master rather
than a codec cutoff`; else note `energy present up to <kHz> kHz (consistent
with an unband-limited source)` (kHz with one decimal).

`annotate_album_context(reports)` — album-context corroboration, run by
`check_paths` on each directory batch during deep scans. It **never creates
or raises a finding on its own**; it only rewords an existing `band_limited`
warning and appends notes, from facts the scan already computed (no extra
decode). Rules, per report with at least one other measurable album-mate:
a firing track with ≥ 1 firing mate gains `; <f> of <n> tracks in this
folder show the same shape`; a firing track whose every mate's rolloff is
> 20900 gains `; the only cliff in this folder -- the other tracks' bands
extend past <kHz> kHz, so a master-side filter can produce this same shape
(heuristic, not proof)`; a non-firing track whose rolloff ≤ 20900 while ≥ 1
mate fired gains note `band ends at <kHz> kHz without a verdict while <k>
album-mate(s) were flagged -- worth a manual look`; an unmeasurable track
with ≥ 1 firing mate gains note `spectral shape not measurable while <k>
album-mate(s) were flagged -- worth a manual look`. This resolves the two
per-file failure classes the research docs accepted: the lone master-side
filter that mimics a codec cut (PORTER 06) and the borderline track among
firing album-mates (NOVOB 06).

`render_spectrogram(path, duration, width=720, height=360, mark_hz=0,
span=45)` → PNG bytes or null: reject width/height < 16; short durations fall
back to 3 s; clamp span to `[2, duration]` seconds taken from the **middle**
(`start = (duration−span)/2`); step = `(total−window)/(width−1)` samples per
column (≥ 1); decode in 64-column batches; silent/short columns become zero;
require at least one decoded column and a positive peak or return null. Levels
cover a 90 dB range below the peak; frequency axis is logarithmic 30–22050 Hz
(each row = max over its bins); colour ramp dark→hot
`(6,6,14)@0.00, (44,18,96)@0.30, (140,30,112)@0.55, (230,110,40)@0.75,
(255,214,70)@0.90, (255,250,235)@1.00` linearly interpolated to 256 RGB
triplets; `mark_hz` inside the axis draws a full-width green (`00 FF 00`) row
(a colour the ramp never produces). PNG is assembled with compression only
(8-bit RGB, filter byte 0 per row: `IHDR+IDAT+IEND` with CRCs). Returns
bytes-or-null; the caller creates the display image on the UI thread.

### 9.5 Learned spectral profile (self-training calibration)

The shipped `SPEC` constants are the fallback and the system always runs
as-is with them. A user who has their own labeled material can train a
profile that overlays exactly two decision thresholds — `wallDb` and
`edgeLimit` — leaving every other constant built-in.

`calibrate.js` (IPC `calibrate:*`, GUI "Train detector…" in the FLAC
window): the user presents three folders — fakes (FLAC/WAV), genuine
FLACs, and optional reference MP3s (a sensitivity check, never scored).
Every file is decoded once (`spectralFacts`, 16 windows); the measured
facts (`rolloff_hz`, `wall_hz`, `wall_db`) are independent of the decision
thresholds, so the full parameter sweep is free afterwards. Both
measuring entry points (`calibrate`, `judgeFolder`) accept an optional
`progress(done, total, note)` callback — one call per decoded file
(note `"<cat>: <rel>"` for the corpus run, the file's relative path for
a guess), callback errors swallowed — which the worker bridge forwards
as the `calibrate:progress` event so the GUI can show live state and
keep the run when its window is closed. The search
grid-spans `wallDb` −24…−6 dB (0.5 steps) × `edgeLimit` 18000–21600 Hz
(200 Hz steps) and picks, in order: feasible candidates (every fake
fires, no genuine does) first; then the widest genuine safety margin
(`min(wall_db − wallDb, (wall_hz − edgeLimit)/100)`, i.e. 1 dB per 100 Hz);
then the widest fake confidence margin; then the smallest drift from the
shipped defaults. If nothing separates the corpus, the result is
reported infeasible with the best split found and nothing is applied.
Leave-one-out validation re-runs the search without each file and
reports whether the held-out file is still judged correctly, so a tiny
corpus cannot silently overfit one lucky file.

**Guess & correct** (`calibrate:judge` / `calibrate:learn`, GUI
"Guess & correct a folder…"): the interactive path. The user points the
detector at one *unlabeled* folder of files they can vouch for — known
goods, optionally with known or artificial bads mixed in — and it guesses
every file with the currently active thresholds. The user then corrects
the wrong rows (fake / genuine / skip); rows left uncorrected keep their
guess as the label, skips are excluded, and the corrected labels feed the
same grid search. Evidence measured during the judge pass is cached in
the worker, so learning from labels never re-decodes a file — and the raw
evidence never crosses the IPC boundary, only the per-file verdicts. A
one-sided label set (no fakes or no genuine) is refused rather than
silently learned.

**Generated material** (`trainmat.js`, IPC `trainmat:*`, GUI "Generate
material…" in the training window — Electron port addition): the user
supplies known-good FLACs (explicit paths or a folder walked for `.flac`,
each header-verified as a native FLAC) and an output folder. Per source
the program writes three artifacts: a byte-identical copy named
`<stem> [good].flac`, an MP3 transcode (`ffmpeg -codec:a libmp3lame`,
CBR bitrate option or VBR `V0`/`V2`, temp file unless "keep" is set, in
which case it is kept as `<stem> [fake src].mp3`), and a FLAC re-encode
of that MP3 named `<stem> [fake].flac` — the same recipe as the private
ground-truth corpus. The truth is recorded in
`<out>/training-manifest.json` (`{files: {rel: {kind: good|fake|ref,
source, bitrate}}}`) and mirrored in the file names, so the user always
knows which file is which. Generation streams per-source progress and is
cancellable (stop after the current source; no manifest is written if the
run is aborted). `trainmat:autoLearn` then performs the blind pass:
`judgeFolder` runs on the generated folder without any truth, the
manifest's truth becomes the labels (good → `real`, fake → `fake`,
ref MP3 → `skip`), and `learnFromCorrections` trains from them —
self-correcting the program's own guesses automatically. The payload
carries the judged rows, the learned result and a pre-training
accuracy count; the folder also drops straight into the existing
Guess & correct window so the user can review, hand-correct any row, and
apply through the same confirm-gated `calibrate:save`. Output folders
must be inside the library or chosen via a native dialog; a folder that
already holds a manifest is refused (pick an empty one).

`spectral-profile.js` persists the learned values to
`<config>/albuman/spectral-profile.json` (atomic tmp+rename, version 1,
`trained_at` stamp). `flaccheck` applies the profile at module load and
re-applies it after every save/reset (`applySpectralProfile`); values
outside guarded bounds (`wallDb` −40…−3, `edgeLimit` 15000–23000) are
ignored, and a missing or corrupt file means the shipped defaults —
`activeSpectralProfile()` reports `{active, builtin, effective}` so the
GUI can always show which is in force. `calibrate:reset` deletes the
profile and restores the defaults.

---

## 10. Remux (lossless container fix; stream copy only, never re-encode)

Goal: FLAC-in-MP4/OGG/ID3 → native FLAC. Only lossless FLAC is accepted:
wrapping lossy audio in a FLAC stream would hide the loss behind a
lossless-looking extension, which is worse than the wrong container, so it is
refused. Nothing is overwritten until the new file is proven to hold identical
audio.

- Backup suffix for replaced originals: `.container-backup` (appended to the
  file name). Container-only tag keys deleted after remux (they describe the
  old container, not the music):
  `(major_brand, minor_version, compatible_brands)`. Source-picture tag
  backend by identified container:
  `{flac→vorbis, isobmff→mp4, id3→id3, ogg→vorbis, asf→asf, aiff→id3, ape→id3,
  musepack→id3, wavpack→id3, tta→id3, mpegts→id3}` (the file name cannot be
  trusted, so the backend is chosen from the checker’s container id).
- `default_target(source)`: a file already named `.flac` (case-insensitive) is
  mislabelled, not merely misfiled → `<stem>.remuxed.flac` in the same
  directory; otherwise replace the suffix with `.flac`.
- `plan_remux(path, target=null, report=null, overwrite=false, replace=false)`
  → `{source, target, report, ok, reason}` (checked in this order; first
  refusal wins): probe the file if no report was supplied; `report.error` →
  refuse with that error; audio codec ≠ `flac` → refuse
  `the audio is <codec-label or container-label>, not FLAC: putting it in a
  FLAC stream would hide a lossy source`; not lossless (false **or** unknown)
  → `the FLAC stream is not intact; fix the file before remuxing`; already
  native → `already a native FLAC file; there is nothing to remux`; target
  equals source → `the target is the source itself`; target exists and neither
  `overwrite` nor `replace` → `<name> already exists` (`replace` means the
  original itself will be swapped, so an existing sibling target is no reason
  to stop — nothing will be written there). Else `ok=true`. `describe` =
  `<src-name> -> <tgt-name>: <bits or ?>-bit <rate or ?> Hz <ch or ?> ch, copy
  stream`.
- `run_remux(plan, replace=false, keep_backup=true, overwrite=false,
  progress=null)` → `{ok, message, target_size, backup_or_null,
  replaced}`: refused plan → `plan.reason or "remux not allowed"`. Require an
  `ffmpeg` binary (`ffmpeg is required to remux but was not found`). Create
  target parents; temp file `.<target-name>.partial` in the target directory;
  optional `progress("remuxing <name>")`. Encode (two attempts): with picture
  `ffmpeg -v error -nostdin -y -i <src> -map_metadata 0 -map 0:a:0 -map 0:v:0
  -c copy -disposition:v:0 attached_pic -f flac <temp>`, on failure without
  picture `ffmpeg -v error -nostdin -y -i <src> -map_metadata 0 -map 0:a:0
  -c:a copy -f flac <temp>` (3600 s timeout each; un-runnable → `ffmpeg could
  not be run: <error>`; else last stderr/stdout line or `ffmpeg exited <N>`).
  On encode failure delete the temp and return the detail. Verify the result
  (below); on problem delete the temp and return it. Tidy tags and copy
  permissions (below); record `target_size`. If `replace`: optionally rename
  the source to `<name>.container-backup` (when `keep_backup`), then atomically
  rename temp over the source; on failure roll back (backup → source if the
  source vanished), delete temp,
  `could not replace <name>: <error>`; success →
  `<name> is now a native FLAC file[ (original kept as <backup-name>)]`,
  `replaced=true`. Else: if the target appeared during the run and `overwrite`
  is false, delete temp and
  `<name> appeared while remuxing; left it alone`; else atomically rename
  temp → target, `wrote <name> — <verify message>`, `ok=true`. The result
  also carries `verified` (`decoded-md5` when both sides' decoded MD5s were
  compared and matched; `decode-only` when only `flac -t` could run),
  `verify_message` (the human-readable verification note) and `source_size`.
- `_verify_result(source, candidate, bit_depth)` → `{ok, message, method}`:
  `flac -t` on the candidate must pass or return `the remuxed file does not
  decode: <detail>`. When depth is known, compare decoded-audio MD5s (§9.3)
  of both sides: both present and unequal → `the remuxed audio is not
  identical to the source (<new> != <old>); nothing was changed`; neither
  computable → `could not verify that the audio is unchanged; nothing was
  changed`; both present and equal → method `decoded-md5`, message `the
  decoded audio is bit-identical to the source`; otherwise (one side
  missing) pass with method `decode-only`. Any problem deletes the temp.
- `_copy_metadata(report, candidate)`: delete container-only keys via a FLAC
  tag open (ignore open/save errors with log). If the candidate has no
  pictures and a report exists, read the source’s pictures using the backend
  map above (MP4 class / ID3 class / generic audio open; parse with the tag
  picture reader) and embed the first one that succeeds via the §7 embed
  routine (picture type = stored type or 3); log a warning if data exists but
  embedding fails.
- `_copy_mode(source, candidate)`: copy permission bits (`mode & 07777`);
  ignore errors with a debug log.
- `remux_path(...)` = plan + run in one call. CLIs show the plan first
  (targets/skips/reasons), then re-probe affected rows.
- `adopt_remux(source, candidate, keep_backup=true)` →
  `{ok, message, backup_or_null, replaced}`: the review-and-adopt step —
  swap an already-remuxed (remux-time-verified) copy into the original's
  name; nothing is re-encoded. Refuse when the candidate is the source
  itself (`the remux is the source itself; nothing to adopt`) or no longer
  exists (`<name> no longer exists; nothing was changed`); `flac -t` the
  candidate first and refuse on a proven decode failure
  (`the remuxed file does not decode: <detail>; nothing was changed`).
  Rename source → `<name>.container-backup` (always, as staging, so the swap
  stays reversible), candidate → source; on failure roll the backup back and
  `could not replace <name>: <error>`; copy permission bits from the backup;
  drop the backup when `keep_backup` is false. Success →
  `<name> is now the remuxed native FLAC[ (original kept as <backup-name>)]`,
  `replaced=true`. The GUI's review panel passes the `remux_keep_backup`
  setting (default false — the user accepted the swap, so the replaced
  original is deleted once the rename succeeds); the CLI and the backend
  default keep the backup.
- `discard_remux(source, candidate)` → `{ok, message}`: delete a remux copy
  the user declined to adopt; refuse when the candidate is the source itself
  (`refusing to discard the original file`) or no longer exists
  (`<name> no longer exists`); success → `removed <name>`.

---

## 11. Change-log drafter

Date header pattern (case-insensitive): optional whitespace, optional
`Change` + whitespace, then `DD/MM/YY` with 1–2 digits each, optional
whitespace: `^\s*(?:Change\s+)?(\d{1,2})/(\d{1,2})/(\d{2})\s*$`. Groups are
day/month/2-digit-year → `date(2000+YY, MM, DD)`. Database path:
`<repo>/.albuman_change_state.json`. Audio extensions (11):
`{.aac, .ape, .flac, .m4a, .mka, .mp3, .ogg, .opus, .wav, .wma, .wv}`
(lowercased comparison).

- `_library_snapshot(root)`: walk **all** files recursively (sorted by
  casefolded POSIX path); skip non-files and non-audio suffixes; path relative
  to root must have ≥ 3 components (artist/album/file); album key =
  `second-last-two components joined with "/"` (e.g. `Artist/Album`),
  `artist` = third-last component, `album` = second-last; per file store
  `{mtime_ns, size}` (nanosecond mtime + byte size) under its POSIX relative
  path. Detects content changes, renames (delete+add), and moves.
- `_snapshot_changes(previous, current)`: additions = keys in current but not
  previous (casefold-sorted) → `(artist, album)`; removals = keys in previous
  but not current → `"Artist - 'Album'"` strings (casefold-sorted); changed =
  keys in both where the file maps differ (any mtime/size inequality,
  including added/removed files inside a kept album) → per album
  `(artist, album, changed_file_count)` plus the flat changed-file list (all
  casefold-sorted). Returns `(additions, changed_albums, changed_files,
  removals)`.
- `draft_changes(log_path, library_root, now=null, database_path=…)` →
  `ChangeDraft{last_entry_or_null, changed_albums, changed_files, additions,
  removals, initialized, text, _snapshot, _library_root, _database_path}`:
  resolve the library root; database key = resolved root as POSIX string; take
  the current snapshot; previous = stored snapshot for that key (absent =
  first run). `last_entry` = latest date header found in the log file (null if
  the log is missing or has no dated entries; parse errors → null).
  `observed` = `now` or current date; header line
  `Change DD/MM/YY` (day/month zero-padded to 2 digits, year 2 digits). First
  run: store `{albums: current}`, save atomically, text = header plus
  `Initialized change tracking for this library.` /
  `Recorded <N> album(s) as the starting state.` /
  `No changes drafted until the next scan.`, `initialized=true`. Later runs:
  diff as above; if additions, add `Added:` then per artist (casefold-sorted)
  `Added <artist> - 'A', 'B'`; if changed, add `Updated:` then per album
  `Updated audio file(s) for <artist> - '<album>'` (`file` singular when 1);
  if removals, add `Removal:` then `Removed <item>` per item; if all three are
  empty add `No library changes detected.`, `initialized=false`.
  `to_payload()` =
  `{last_entry: ISO-date or null, changed_albums: [{artist,album,files}],
  changed_files: [], additions: [{artist,album}], removals: [], initialized,
  text}`. Tool adapter `draft_changes_tool(args_or_null)` uses the default
  music paths unless `log_path`/`library_root`/`database_path` are given.
- Database load: JSON must be an object with an object `libraries`, else
  `{"version":1,"libraries":{}}` (I/O and parse errors likewise). Save: create
  parents, write indented UTF-8 JSON to `<name>.tmp`, atomically rename over
  the target.
- `append_draft(log_path, draft)`: append `\n\n + rstrip(text) + \n` (append
  mode, UTF-8). If the draft carries a root and snapshot, reload the database,
  store `{albums: snapshot}` under that root, and save atomically. Call only
  after human review.
- Root `changes.py` CLI: `--log <path>` (default music `changes.txt`),
  `--library <path>` (default music folder), `--json`; print indented JSON
  payload or plain text; exit 0.

---

## 12. Entry points / CLIs

- `main.py main(argv_or_null)`: set up logging; options `--tk` (legacy window),
  mutually exclusive `--paged`/`--tabs` (paged vs tabbed navigation);
  `--tk` opens the legacy app and returns 0, else delegate to the Qt app with
  `["--paged"]` when `--paged` was passed else `[]` (`--tabs` is accepted but
  currently a no-op). Argument parsing uses the process arguments when `argv`
  is null.
- Root `flaccheck.py` (check = report only, never writes; remux = container
  fix): exit codes 0 clean, 1 problems/skips/failures, 2 usage/tool error
  (including keyboard interrupt, which prints `interrupted` to stderr).
  Globals: `-q/--quiet` (only problem files + summary for check; skips
  skip/ok lines for remux but failures still go to stderr), `--log-level`
  (default `WARNING`, applied uppercased with fallback). `check` takes 1+
  paths plus `-e/--ext` (default `.flac`; the literal `any`, any case, means
  all audio extensions; otherwise a comma-separated list normalised to
  lowercase with a leading dot added when missing), `-v/--verify`, `--deep`,
  `--json`, `--no-progress`. `remux` takes 1+ paths plus `-e/--ext` (same
  parsing), `-o/--output` (target file, single input only), `--in-place`
  (replace each source), `--no-backup` (with `--in-place`, delete instead of
  keeping `.container-backup`), `--overwrite` (replace existing targets),
  `--verify` (decode-check before remuxing), `--dry-run` (plan only),
  `--json`. Collection uses `iter_audio_files` per input. Usage errors (exit
  2): `--output` with anything but exactly one input file
  (`--output needs exactly one input file`); `--output` together with
  `--in-place` (`--output and --in-place contradict each other`); more than
  one input without `--output` and without `--in-place`
  (`several inputs: pass --in-place to fix them in their own folders`). A
  single input with neither `--output` nor `--in-place` writes beside the
  source via `default_target`. Per file: probe (with `--verify`), plan (with
  `--overwrite`; `replace` intentionally not pre-passed), then unless
  `--dry-run` run with `replace=--in-place, keep_backup=not --no-backup`.
  Console lines: `  skip  <name>: <reason>`, `  plan  <describe>`,
  `  ok    <message>`, `  fail  <name>: <message>` (failures to stderr).
  Check JSON: `{scanned,ok,suspect,bad,lossy,need_remux,unverifiable,
  files:[FileReport payloads]}` (indented). Remux JSON:
  `{files:[{path,ok,reason|target+ dry_run|message,replaced,backup,size}],
  failures}`. Non-JSON check prints each non-skipped report plus the summary;
  remux prints `<planned|remuxed> <ok>/<total>[, <failures> skipped]`.
  Progress (`\r  <n>/<total>` to stderr plus a final newline) shows only when
  progress is not disabled, JSON is off, and stderr is a terminal.
- Qt tree model (for completeness; GUI out of scope):
  two-level Artist→Album model, display = name, user data = record object;
  full reset on `set_artists`. No logic.

---

## 13. Backend contracts the GUI relies on (do not break on port)

- Tag edit flow: track touched fields, split album vs track scope, run
  `validate_field` pre-flight → `plan_changes` → confirm with `format_diff` →
  back up with `backup_files` → write → re-read tags + re-save the cache.
  See `ARCHITECTURE.md § Key flows`.
- Lyrics trust: `source == "lrclib"` auto-saves; every other source lands as
  unsaved review text + URL. Bulk fetching uses `allow_scraping=false`.
  Instrumentals are excluded from missing counts and from fetching.
- Art choose-mode: `*_choices()` (download top candidate per source for the
  picker) vs `fetch_*` (first successful download wins).
- Threading: background work never touches the UI; results are marshalled
  back to the UI thread (reference: `after(0,…)`; check window drains a thread
  queue; only Fetch-All-Missing is cancellable via a stop flag). Any language
  must preserve: no UI access from workers, cancellable bulk lyrics fetch.
- Tree ids `a:<folder>/b:<folder>/t:<path>` plus lookup maps; sash fractions
  in settings.
- The tag module is the sole tag gateway (except repair reuses image
  validation and art reuses the ASF picture builder/parser).

---

## 14. Media player backend (owner-requested feature; §7 phases 1–6)

Contracts the playback feature imposes on the backend/config side. The
UI work (manager/player shells, fullscreen view, popout) is out of scope
here; the owner's **mode-separation rule** is, though: playlist
*editing* lives only in the manager mode — the player mode reads and
plays.

- **Streaming protocol** `albuman-media://media/<fully percent-encoded
  absolute path>`: registered in main as `standard`/`secure`/
  `corsEnabled` (a Web Audio `MediaElementSource` needs a CORS-clean
  source or the AnalyserNode sees silence). Every request is
  re-validated in main against the trust boundary: path inside the
  opened library root **and** a Chromium-decodable audio extension
  (`.flac .mp3 .m4a .mp4 .aac .ogg .opus .wav`; `.ape`, `.tta`, … →
  403). Response: `200` full body (byte-exact), `206` partial with
  `Content-Range` (open, suffix and byte ranges; seek is exact), `416`
  unsatisfiable. Pure logic (URL build/parse, validation, Range parsing,
  content types) is Electron-free in `src/media-protocol.js` and
  unit-tested; only `protocol.handle()` wiring lives in main.
- **Play queue model** (`src/player/queue-model.js`, pure — no Electron,
  no DOM; loaded as a classic script by the renderer, required by
  tests): items plus a display-order permutation; seeded deterministic
  shuffle (Fisher–Yates over mulberry32, current track pinned to the
  front of the shuffled order); repeat off/all/one; insert-next /
  append / remove / reorder (`swapOrder`, `moveOrder`) preserving the
  current track; snapshot/restore with strict validation.
- **Persistent session** `player_state.json` (`src/player-state.js`):
  `{root, queue:{items:[{path,title,artist,album,duration}…],
  order:[…]}}` (renderer-supplied extras ride along). Queue capped at
  2000 items; item paths must be absolute strings; shape-validated,
  atomic tmp+rename write; a corrupt file is discarded (and deleted) so
  it cannot wedge future launches. Pathless `player:saveState`/
  `player:loadState` main channels (no trust rule — the file location is
  fixed in main; track paths re-validate at play time via the protocol,
  so a stale queue outside the current root just 403s). Sessions are
  per-root: a saved state restores only under its own root, paused, and
  restoring never autoplays.
- **Playlists** (`src/backend/playlists.js`): one
  `playlists-<sha1(root) first 16 hex>.json` per library root (the Q8
  per-root idiom — the module owns its file; the renderer passes root +
  data, never a path, so the channels need no trust rules). Track refs
  are validated and stripped to `{path,title,artist,album,duration}`
  and re-validated at play time by the protocol. Name validation: 1–120
  chars, case-insensitive duplicate names refused; caps 200 playlists /
  2000 tracks; corrupt store tolerated (returns empty; next save
  recovers). `m3uText()` builds EXTM3U text; the write goes through the
  dialog-only `export:write` channel (§12-style: never a
  renderer-chosen path).
- **MPRIS2** (`src/mpris.js`, `@jellybrick/dbus-next`): exposes
  `org.mpris.MediaPlayer2` + `.Player` on the session bus as
  `org.mpris.MediaPlayer2.albuman` — Play/Pause/PlayPause/Stop/Next/
  Previous/Seek/SetPosition, read-write LoopStatus/Shuffle/Volume,
  interpolating Position, the Seeked signal, full xesam metadata
  (title/artist/album, `mpris:length`, `artUrl` as a `file://` URL).
  Commands route onto the existing `popout:cmd` relay (one engine, one
  command path). No session bus or a dead connection logs a warning and
  the app runs unchanged — media keys are a bonus, never a requirement.

Tests: `test/media-protocol.test.js`, `test/queue-model.test.js`,
`test/player-state.test.js`, `test/playlists.test.js`,
`test/mpris.test.js` (pure helpers; bus wiring verified live by
`dev/mpris-spike.js`, not part of CI).

---

## Appendix: test evidence

`tests/` (581 unit tests, standard library only): tag maps/read/write/
lyrics/backups, library scan/parse/consensus/cache, art validate/write/
chain/embed, lyrics LRC/database/LRCLib/Genius scoring, sources registry,
repair detection/fix, FLAC identification/MP4/STREAMINFO/MD5/spectral, remux
planning/verification, GUI tag dialogs, FLAC-check window, util, changes,
harness isolation asserts. Backend-only subset (tags/library/art/lyrics/
sources/repair/flaccheck/remux/util/changes/harness): 507 tests pass.
Run `.venv/bin/python -m unittest discover -s tests -t . -v`.
Test bootstrap redirects config to a temp directory, stubs dialogs and
network (`socket`), and photo images; audio fixtures are real MP3 frames plus
verbatim FLAC frames plus hand-built MP4-FLAC.