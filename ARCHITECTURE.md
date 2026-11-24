# Albuman — Architecture

Condensed reference for the codebase: how the modules fit, how the data flows, and the few
invariants a change is likely to break. For user-facing behaviour see [README.md](README.md).

## At a glance

A single-window Tkinter desktop app over a folder-based music library, plus a standalone
FLAC audit/remux CLI. Python 3, no web framework, no database. ~9,900 lines across 13 modules;
`gui.py` is ~35% of it.

Dependencies: `mutagen` (tags), `requests` (network), `Pillow` (image validation),
`beautifulsoup4` (Genius scraping). Linux/Fedora only — `xdg-open` and `~/.config`.

The app is **read-mostly**: it scans a library into memory, lets you edit fields, and writes
back through mutagen, always after a confirmation dialog and a file-copy backup.

## Module map

| Module | Lines | Responsibility | Imports from |
|---|---|---|---|
| `main.py` | 12 | `setup_logging()`, then `App().mainloop()` | `util` |
| `util.py` | 61 | Config dir, `settings.json`, logging, default music root | — (leaf) |
| `library.py` | 519 | Scan `<root>/<Artist>/<Album>/` → `Artist`/`Album`/`Track`; art-file discovery; JSON index cache | `tags`, `lyrics`, `util` |
| `tags.py` | 1518 | Read/write tags across 4 mutagen backends, pictures, embedded lyrics, diff planning, backup store | `util` |
| `art.py` | 794 | Art source chain, save to folder, extract/embed into audio tags | `tags`, `sources`, `library` |
| `lyrics.py` | 438 | `.lrc` sidecar I/O, sync detection, fetch chain, instrumental DB | `sources`, `util` |
| `sources.py` | 119 | Source registry; resolve user order/preferences from settings | `util` |
| `repair.py` | 286 | Detect/fix two ID3v2 defects (in-place, takes no backups) | `tags`, `art` |
| `flaccheck.py` (root) | 192 | `check` / `remux` CLI: argument parsing, text + JSON output, exit codes | `flaccheck`, `remux`, `util` |
| `albuman/flaccheck.py` | 1667 | Identify a file's real container/codec, report integrity + labelling findings, verify MD5 | `tags`, `art`, `util` |
| `albuman/remux.py` | 335 | Plan and run lossless remuxes into native FLAC (stream copy, verify, atomic publish) | `flaccheck`, `tags`, `art` |
| `albuman/flaccheck_gui.py` | 499 | The check window: renders reports, queues remux plans, worker → Tk hand-off | `flaccheck`, `remux` |
| `gui.py` | 3439 | All UI. The only consumer of every other module | all of the above |

Two conventions keep the dependency graph acyclic and startup cheap:

- **mutagen and `bs4` are imported lazily**, inside the functions that use them
  (`tags.read_info`, `tags.write_tags`, `lyrics._scrape_genius_page`, …). Importing a module
  never pulls in mutagen.
- Package-internal imports between modules are frequently function-local
  (`from . import sources as smod`), so `library` ↔ `lyrics` can both refer to each other.

## Data model

`library.py` holds the scanned model. Nothing else re-reads the filesystem to answer a
question — the GUI reads these objects.

```
Artist  (dataclass)          name, folder, art_file, albums[]
  └── Album  (dataclass)     name, folder, artist, art_file, tracks[]
        └── Track  (dataclass, eq=False)   index_num, title, artist, album, duration,
                                          path, lrc_path, lrc_synced, instrumental,
                                          pending_lyrics/_source/_url, tags: TagInfo|None
```

- **`Track` is `eq=False` on purpose.** It keeps identity `__eq__`/`__hash__`, and `Track`
  objects are used as dict keys in `tags.plan_changes()`. Do not "fix" this to a value
  dataclass.
- **`title` / `artist` / `album` are tag values with filename fallbacks**, not raw tags.
  `_core_values()` prefers the tag, else derives the title from the filename stem (stripping
  a `01 - ` prefix) and the artist/album from directory names. The same helper is reused by
  `Track.reload_tags()`, so the fallback can't drift between scan and refresh.
- **`tags: TagInfo | None` is the tag view of one file** (`tags.py`): `fmt`, `values` (always
  `dict[str, list[str]]`), `pictures`, `lyrics`, `duration`, `error`. `TagInfo.taggable` is
  simply `fmt is not None`.
- Album-level consensus comes from `Album.consensus(key)`, `.consensus_items(key)` and
  `.agrees_on(key)`. All three **skip untaggable tracks**, and `consensus` returns `""` for
  both "tracks disagree" and "all tracks are untaggable" — the GUI disambiguates with the
  separate `differs` / `no tag support` notes.
- `instrumental` and the `pending_lyrics`/`_source`/`_url` fields are **UI-session state, not
  disk state**. They are never written to the library index cache.

## The tag format abstraction

This is the core of `tags.py` and the part most worth understanding before editing it.

A single canonical vocabulary (`FIELDS`, 22 `FieldSpec`s) is translated per format. Four flat
maps — `_ID3_MAP`, `_VORBIS_MAP`, `_MP4_MAP`, `_ASF_MAP` — each map all 22 canonical keys to
that format's native key, with the per-format quirks encoded in the value:

| canonical key | id3 | vorbis | mp4 | asf |
|---|---|---|---|---|
| `title` | `TIT2` | `title` | `\xa9nam` | `Title` |
| `tracknumber` | `TRCK` | `tracknumber` | `trkn` | `WM/TrackNumber` |
| `label` | `TPUB` | `label` | `----:com.apple.iTunes:Label` | `WM/Publisher` |
| `musicbrainz_albumid` | `TXXX:MusicBrainz Album Id` | `musicbrainz_albumid` | `----:com.apple.iTunes:MusicBrainz Album Id` | `MusicBrainz/Album Id` |

- `_MAPS` is the dispatch table (`{"id3", "vorbis", "mp4", "asf"}` → map), and is also used
  for the "does this format support this key" membership test.
- `_READERS` and `_WRITERS` are parallel dicts of callables, keyed identically. A read is
  `read_info(path)` → `_READERS[fmt](tags)`; a write is `write_tags(path, changes)` →
  filter to `_MAPS[fmt]` → `_validate()` → `_WRITERS[fmt](tags, changes)` → one `audio.save()`.
- `FieldSpec.kind` selects the encoding. `text` → one frame/string. `list` (only `genre`) →
  joined with `LIST_SEP = "; "` for id3/asf, a real multi-value list for vorbis/mp4.
  `int` (only `bpm`) → numeric where the format allows. `tracknumber`/`discnumber` are
  `NUMBERED_KEYS` and use a `(num, total)` pair atom on MP4 but a `"3/12"` string elsewhere.
- Deletion is uniform: `write_tags` treats `None`, `""` and `[]` as "remove this key".
- Each writer wraps its per-field work in `try/except`, so one bad frame cannot abort a
  whole-file write — the cost is that a partial write still returns `True`.
- Special cases are deliberate: id3 `UFID` is only read/written for the MusicBrainz owner
  (other owners are preserved across a write), and `COMM` frames with a non-empty description
  (other languages) are likewise preserved.

**Read-only / unsupported surface**, worth knowing before promising a feature:

- MP4 cover art has no type byte, so `set_picture_type()` fails there and every `covr` reads
  back as `FRONT_COVER`.
- `.aac` and `.wav` (plus `.ape`, `.wv`, `.mka`, …) are absent from `FORMAT_BY_EXT`, so
  `read_info()` returns `error="mutagen cannot tag …"` **without opening the file**. They
  appear in the library flagged *no tag support* and are excluded from every write path.
- mutagen 1.48 gives Ogg Vorbis/Opus no picture API, so embedded art in `.ogg`/`.opus` cannot
  be read or written by this app.

## Key flows

**Startup.** `__init__` builds the UI, then schedules `_startup_load` at 80 ms. That reads
`last_root` from settings (falling back to `~/Music`), then `_load_root()`:
`_confirm_discard_*` guards → clear the model → try `load_library_cache(root)`. A cache hit
**returns without starting a thread**; a miss scans on a worker via `_run_async`. The cache is
validated against `folder_signature(root)`, a cheap `(file_count, newest_mtime)` fingerprint
over audio/art/`.lrc` files only. `rescan` just re-runs `_load_root(allow_cache=False)`.

**Tag edit → write.** This is the most intricate path.

1. `_refresh_tags_tab()` rebuilds the track list from `_cur_album` and clears `_tag_touched`.
2. `on_tag_track_select()` pushes the reference track's values into every entry, then
   **overwrites only the album-scope entries** with `Album.consensus*()`. Notes render
   `differs` / `empty` / `missing` from `agrees_on()` and `Track.missing_tags`.
3. `save_tags()` collects **only touched fields** — `_collect_tag_changes()` splits them by
   `FieldSpec.scope` into album changes (→ every taggable track) and track changes (→ the
   selection only) → validates each with `validate_field()` → `plan_changes()` per track so
   only genuine diffs are shown → one `askyesno` with `format_diff()` → `backup_files()` →
   a second `askyesno` *only if the backup failed* → `_run_tag_write()`.
4. `_on_tag_write_done()` re-reads tags for the whole album, clears the dirty state, and
   re-saves the index cache so the tree counts stay truthful.

**Touched-field tracking** is the subtle part. Each entry is a `StringVar` with
`trace_add("write", …)`, which fires on *programmatic* `var.set()` as well as on typing. The
`_tag_loading` flag is set around every internal value push so the trace can distinguish the
two:

```python
self._tag_loading = True          # in _set_tag_entries / on_tag_track_select
try:  ... var.set(value) ...
finally: self._tag_loading = False
```

`_collect_tag_changes` iterates `FIELDS` in display order, not touch order, and only reads
keys present in `_tag_touched` — so untouched fields are never written.

**Lyrics fetch.** `lyrics.fetch_lyrics_text(meta)` walks `sources.resolve_sources()` in the
user's configured order (default LRCLib → Genius), short-circuits to a local "instrumental"
blocklist before any network call, and returns a `LyricResult(text, status, source, url)`.
The **trust policy lives in the GUI and is hard-coded on `source == "lrclib"`**: LRCLib hits
are written to `.lrc` immediately, everything else is loaded into the editor as an unsaved
`[review]` row the user must confirm. A consequence: lyrics from a *custom* LRCLib-compatible
server always land in review, because its `source` is the user's name, never `"lrclib"`.

**Art fetch.** `art.fetch_album_art()` / `fetch_artist_art()` walk the same ordered source
chain, take the first candidate that passes `_download_candidate()` (HTTP 200 +
`Content-Type: image/*` + `validate_image_bytes()`), and `write_art_file()` it. In *choose
mode* the `*_choices()` variants instead collect the top candidate from **every** enabled
source so the GUI can show a picker. Every network helper swallows exceptions and returns
`None`/`[]`, so failures surface only through `ArtResult.reason` and the log.

## The FLAC checker and remuxer

A second, non-GUI front end: `flaccheck.py` at the repo root. It shares `util` for config and
logging and touches nothing the GUI owns, so it can run against a library the GUI has never
opened.

**`albuman/flaccheck.py` answers "what is this file, really?"** A file's extension is treated
as a claim, never as evidence. `probe(path)` walks the bytes:

- **ISO-BMFF** (`.mp4`/`.m4a`) is parsed by a recursive box walker that keeps per-`trak`
  state. Sample entries are read *after* the walk, because `mdhd`/`stts`/`stsd` can legally
  appear in any order inside `mdia`; a `dfLa` sample entry carries a nested FLAC
  `STREAMINFO`, which is where the true sample rate, depth, channel count and duration live.
  `mdhd` duration is scaled by its own version and falls back to `stts`, since the FLAC
  header's sample count can be zero.
- **Native FLAC** is validated as a `fLaC` magic plus metadata blocks; a junk tag or ID3
  header ahead of the magic is tolerated and located (`flac_location()`), because that is a
  real defect worth fixing, not a reason to give up.
- Anything else falls back to `ffprobe`, which is why an MP3 named `.flac` is caught.

Each `FileReport` carries facts, `Finding(code, severity, message, fix)` entries and notes;
`check_paths()` walks folders and `format_report()` renders one file. Severities are
`ok < info < warning < error`, and the CLI's exit status follows the worst finding.
`check_paths(..., on_report=...)` reports each file as it is decided — the hook the GUI uses
to fill its table while the scan runs, and the reason raising out of it cancels a scan without
losing the rows already collected.

`COMMON_RATES`/`COMMON_DEPTHS` only ever produce the informational `unusual_parameters` note;
they never call a stream broken. A STREAMINFO is judged against what a decoder could have
produced (rate 3000–768000 Hz, 1–8 channels, 4–32 bit, non-inverted block/frame sizes), so an
8 kHz voice rip is an ordinary file rather than a corrupt one.

**Verification is opt-in and provable.** `verify_with_flac()` shells out to `flac -t` when the
binary exists; otherwise the decoded PCM is piped out of ffmpeg and hashed. The MD5 that
FLAC records is over **little-endian** samples (`pcm_s16le`, `pcm_s24le`, …) — comparing
against a big-endian decode reports a mismatch on every healthy file, so `_MD5_PCM` is the
one place that mapping lives.

**The one heuristic** is `spectral_facts()` (and its `SpectralFacts.likely_lossy` verdict).
A lossy source leaves a permanent hole in the spectrum, and re-encoding that hole to FLAC
yields a perfectly valid file of damaged music. It decodes a few Hann-windowed windows,
turns each into a magnitude spectrum relative to its own 1–4 kHz reference, and reads the
median's shape: the steepest `_EDGE_SPAN_HZ` step in the band (a codec empties out within a
few hundred hertz where a master keeps sliding) compared as the `_WALL_REACH_HZ`-wide
plateau just below against the floor just above it, provided nothing audible comes back
past the step and the step sits at or below `_EDGE_HZ_LIMIT`. Two guards keep it honest:
windows more than `_WINDOW_DROP_DB` below the loudest one are discarded (every threshold is
relative, so a quiet passage measures its own noise floor), and fewer than two usable
windows returns `None` rather than a number. It can only ever raise a *warning*, and the
message says it is a heuristic. The full investigation — corpus, failed designs (the
wall-at-the-−60-crossing rule that missed dark masters, floor-level gating, deeper spans),
the parameter sweep that set every threshold above, and the validation numbers — is
recorded in `SPECTRAL_RESEARCH.md`; re-run `dev/spectral-validation/verify_engine.py`
(before and after any threshold change) to confirm the 36/38 · 1/48 result still holds.

**`albuman/remux.py` only ever stream-copies.** `plan_remux()` refuses before any work
happens: lossy or non-FLAC audio, a file that is already native FLAC, or an existing target
(`--force` for the last). `run_remux()` then:

1. encodes with `-c copy` (and `-c:v copy` + `attached_pic` when the source has artwork),
   mapping metadata across;
2. decodes **both** files and compares audio before publishing anything — a mismatch is a
   failure, not a warning;
3. copies Vorbis/ID3 pictures the container codec could not carry, and strips tags that only
   existed because of the container (`stik`, `rtng`, `----:com.apple.iTunes`);
4. copies the source's permission bits onto the temp file, then `os.replace()`s it into place,
   so a reader never sees a half-written FLAC;
5. with `in_place=True`, renames the original to `*.container-backup` first and restores its
   permissions afterwards.

`run_remux()` returns a `RemuxResult` that names every step it took, which is what the CLI
prints and what the tests assert on. `plan_remux(..., replace=True)` additionally ignores an
existing sibling target, because a replacement never writes beside the source.

**`albuman/flaccheck_gui.py` is the same engine as a window.** File → *FLAC Check & Remux…*
opens one modeless `FlacCheckWindow` per `App` (`open_window()` reuses it), pointed at the
library root. It owns no logic: it renders `format_report()` into the details pane, asks
`check_paths()` for rows, and hands `plan_remux()` results to `run_remux()`. Two decisions are
worth keeping:

- **Workers never touch Tk.** The options are read on the Tk thread before the thread starts,
  and everything a worker produces goes into a `queue.Queue` that `_drain()` empties from an
  `after` tick. A worker calling `after()` directly works only while the main thread happens to
  be inside Tcl's event loop; otherwise `_tkinter` raises `RuntimeError: main thread is not in
  main loop` and the result is silently lost.
- **Nothing is remuxed before you agree to it.** The plan is shown first — targets, skipped
  files with reasons, and either the backup name (replace in place) or the sibling target
  (write beside) — and the rows are re-probed afterwards so the table cannot keep claiming a
  file is mislabelled after it has been fixed.

The selected row also has a **Spectrogram** action. It calls `render_spectrogram()` in a
worker, then creates the `tk.PhotoImage` on the Tk thread from the returned PNG. The picture
uses the middle of the track, a log frequency axis up to 22.05 kHz, and marks the measured
spectral edge in green; it is explanatory evidence for the warning, not a second verdict.

## GUI conventions

- One `App(tk.Tk)` class holds all state; four notebook tabs (`Album Art`, `Artist Art`,
  `Lyrics`, `Tags`) plus a left `Treeview` navigator. Selecting an album sets `_cur_album` and
  calls all four `_refresh_*_tab()` methods — the tabs are pure functions of the model, and the
  Lyrics and Tags track lists are **not** cross-synchronised with each other.
- **Threading**: `_run_async(func, on_done)` is the only helper. It runs `func` on a daemon
  thread and marshals back with `self.after(0, on_done, result)`; `after` is the sole
  cross-thread channel. `self.after(...)` is also called directly from workers for progress.
  Long jobs register their buttons in `self._action_buttons`, which `_set_busy()` greys out.
  Only *Fetch All Missing* is cancellable (`threading.Event`); every other job is merely
  disabled.
- **The check window is the exception that proves the rule**: `flaccheck_gui` hands worker
  output to a queue drained on the Tk thread instead of calling `after()` from the worker (see
  *The FLAC checker and remuxer*), because that call fails whenever the main thread is not
  inside Tcl.
- Destructive actions are confirmed with `askyesno`; unsaved work is guarded by
  `_confirm_discard_lyrics()` / `_confirm_discard_tags()` before the library is swapped.
- The artist/album tree uses prefixed iids (`a:<folder>`, `b:<folder>`, `t:<path>`) and keeps
  `self._artist_by_id` / `self._album_by_id` lookup tables alongside, because a
  `<<TreeviewSelect>>` handler receives iids, not objects.
- Sash positions are persisted as **fractions of window width**, so they survive a resize or
  a move to a different-resolution display.

## Files on disk

Everything lives under `$XDG_CONFIG_HOME/albuman`, else `~/.config/albuman`:

| Path | Contents |
|---|---|
| `settings.json` | last library root, window geometry/zoom, sash positions, source order, choose mode |
| `library_cache.json` | the scanned index + fingerprint (single slot, one library) |
| `instrumentals.json` | `"<artist>|<title>"` → raw title/artist |
| `backups/<YYYYmmdd-HHMMSS>/` | file copies mirroring the library tree + `manifest.json` |
| `albuman.log` | rotating log, 1 MB × 3 |

Settings and the instrumental DB are plain JSON, re-read from disk on every accessor — there
is no in-process cache, so a settings dialog that writes is immediately visible everywhere.

## Conventions

- `tags.py` is the only module that talks to mutagen for tags; `repair.py` imports
  `art.validate_image_bytes` rather than reaching for Pillow itself. `art.py` does import two
  private helpers from `tags` (`_parse_asf_picture`, `_build_asf_picture`) — a real cross-module
  contract hiding behind an underscore.
- Per-format art filenames: 12 recognised album-art names (`folder.*`, `cover.*`, `front.*`,
  `albumart*.*`) and 3 artist-art names (`artist.*`), matched case-insensitively. Writes
  always land on `.jpg` unless the source is a PNG, and `write_art_file()` unlinks every other
  recognised name first so exactly one art file survives per folder.
- `tags.py` validates in two layers with different jobs: `validate_field()` is the GUI
  pre-flight (blocks the save), `_validate()` is the write-time filter (silently drops a bad
  value and leaves the field untouched).
- `Bulk Edit` input is parsed by `tags.parse_paste_block()`: one `field = value` per line,
  `=` or `:`, `#`/`//` comments, `;` or `,` for repeated values, `-` to clear. Unrecognised
  lines are collected and reported *before* anything is written.

## Extension points

- **A new container to recognise**: `flaccheck` decides by walking bytes, so an unhandled
  container falls through to ffprobe and reports `unknown_container`. Add a branch to the
  probe dispatch and, if it can hold FLAC, a `plan_remux()` target mapping in
  `remux._TAG_BACKEND` so its tags survive the move.
- **A new tag field**: add a `FieldSpec` to `FIELDS`, then add its key to all four
  `_*_MAP` dicts. `ALBUM_FIELDS`/`TRACK_FIELDS`/`REQUIRED_KEYS` derive automatically, and the
  GUI builds its entry from `FIELDS` with no further change. Verify with a read/write round
  trip per format — the four maps are not validated against each other anywhere.
- **A new tag format**: extend `FORMAT_BY_EXT`, add a `_*_MAP` plus a `_READERS`/`_WRITERS`
  pair, and register it in `_MAPS`. `_read_pictures` also needs a branch if the format holds
  artwork.
- **A new art source**: add `(id, label)` to `ALBUM_ART_SOURCES`/`ARTIST_ART_SOURCES` in
  `sources.py`, then a `type == "<id>"` branch in `art._album_candidates()` or
  `_artist_candidates()`. Return a `{"source", "data"}` dict; the download is validated for
  you.
- **A new lyrics source**: add it to `LYRICS_SOURCES` and branch on `spec["type"]` in
  `lyrics.fetch_lyrics_text()`, returning a `LyricResult`. If the source should auto-save,
  extend the GUI's `source == "lrclib"` check — that policy is a string comparison, not a
  flag on the result.
- **A custom source type** (LRCLib-compatible server, URL template) needs no code change; it
  is described in `sources.CUSTOM_TYPES` and edited through the Settings dialog.
- **A new lossless codec to remux out of a container**: `plan_remux()` refuses anything whose
  codec is not FLAC by name. Widening it means extending the codec allow-list *and* adding a
  verification path that proves the copy is sample-exact, or the MD5 guarantee weakens
  silently.

## Known issues

Verified against the current tree. None block the app; all are worth knowing before you
rely on the surrounding code.

1. **The spectral check needs ffmpeg and two loud windows.** `spectral_facts()`
    deliberately reports nothing when ffmpeg is missing, when the file is shorter than a
    window, or when fewer than two windows are within `_WINDOW_DROP_DB` of the loudest one.
    Dark or very dynamic masters can therefore go unmeasured — reported as *not measurable*,
    never as *clean*. And a genuinely dark mix that *is* measurable can read as band-limited;
    that is why `band_limited` is a warning whose message states it is a heuristic. Validated
    on a genuine/lossy triad plus known-bad and known-good albums: 36/38 known-bad files
    trip, 1/48 known-good files trips (a control whose own 19.2 kHz filter is steeper than
    anything a codec leaves behind), and a 44.1 kHz master still reading full-band never
    trips.
2. **Backup restore is implemented twice.** `tags.restore_files()` / `find_backed_up()` /
   `latest_backup()` have no callers — the GUI walks the session and resolves destinations
   from `read_manifest()` itself, with a different fallback policy.
3. **Dead code with no callers**: `tags.restore_files`, `tags.completeness`,
   `repair.scan_paths`, `sources.category_label`, `library._TRACK_KEYS`, `Track.tag_text`
   (and `tag_format`), `lyrics._scrape_genius`. `tags.FIELDS` is the one list to keep in sync
   by hand.

---

## Tests

```
.venv/bin/python -m unittest discover -s tests -t . -v
```

576 tests, stdlib `unittest` only, no new dependencies. `pyflakes tests/ albuman/` is clean.

### Layout

| File | Covers |
| --- | --- |
| `tests/__init__.py` | Process-wide isolation, installed on import of the `tests` package |
| `tests/support.py` | Synthetic MP3/FLAC builders, image bytes, temp libraries, `TkTestCase` |
| `tests/test_tags.py` | Key maps, read/write, lyrics, backups, per-format coverage |
| `tests/test_gui_tags.py` | The real `App`: selection, edits, save, clear, payload round trips |
| `tests/test_library.py` | Scanner, filename parsing, models, consensus, index cache |
| `tests/test_art.py` | Image validation, file writing, source chains, embed/extract |
| `tests/test_lyrics.py` | LRC parsing, instrumental DB, LRCLib/Genius chain |
| `tests/test_sources.py` | Built-in and custom source resolution |
| `tests/test_repair.py` | ID3 TXXX/APIC repair against real MP3s |
| `tests/test_flaccheck.py` | Container/codec identification, MP4 box walk, STREAMINFO, verdicts, MD5, spectral rolloff |
| `tests/test_remux.py` | Refusals, tag/artwork transfer, verification, atomic publish, in-place backup, CLI |
| `tests/test_flaccheck_gui.py` | The check window: rows and counts, Stop, the remux plan gate, remux end to end |
| `tests/test_util.py` | Config paths, settings, logging |
| `tests/test_harness.py` | Asserts the isolation below actually holds |

### Isolation

Importing `tests` rewires the process, so a test cannot disturb the machine it runs on:

- **Config** — `XDG_CONFIG_HOME` and `XDG_DATA_HOME` point into one temp dir; `LASTFM_API_KEY`
  is removed.
- **UI** — `messagebox`, `filedialog`, and `webbrowser` are replaced by recorders; modal
  `Toplevel` methods (`grab_set`, `wait_window`, …) become no-ops so nothing blocks. A test
  that needs an affirmative answer opts in with `support.confirming()`; the global default is
  "no", so no prompt can cause a destructive action by accident. `PhotoImage.__init__` is
  stubbed because the index-cache and art paths build images that Tk cannot render headlessly.
- **Library scan** — `gui.default_music_root` is set to `None`, and `TkTestCase` cancels queued
  `after` callbacks before `update()` ever runs, so startup never scans the real `~/Music`.
- **Network** — `socket.socket` raises `NetworkAccessDenied` process-wide, and `requests.get`
  is expected to be stubbed per test. A passing suite proves the backstop never fired.
- **Logging** — every `Albuman.*` logger gets a `NullHandler`; no output noise.

### Audio fixtures

MP3 is a real MPEG-1 Layer III frame stream. FLAC is a real STREAMINFO block plus one verbatim
(uncompressed) audio frame — a header-only FLAC is *not* enough, because mutagen's format
sniffing refuses to open one and picture round trips would be untestable. MP4/WMA/OGG cannot be
synthesised cheaply, so their writer paths are covered through the key maps and by asserting
that embedding into them fails safely.

`support.make_mp4_flac()` builds a hand-assembled `moov`/`trak`/`mdia` tree carrying a real
`dfLa` sample entry, so identification and duration logic can be tested byte for byte; it is
deliberately *not* decodable. `support.make_decodable_mp4_flac()` instead encodes with the
`flac` binary and splices that audio into an MP4 shell, for the tests that need ffmpeg to
actually read audio (verification, remux). Both take an iTunes-style `udta/meta/ilst` chunk,
which is why `tests/test_flaccheck.py`, `tests/test_remux.py` and the check window's remux tests
can cover artwork without shipping binary images.

### Regression status

The former expected-failure cases have been converted to passing regression tests. The suite
currently has no expected failures; remaining known issues are the accepted spectral heuristic
limits and a small amount of dead backup/utility code.
