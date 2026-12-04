# Albuman (Electron port) — Project Review

Living review document. Reading order for agents:

- **§7 — Remediation status**: what was fixed/added, per pass,
  append-only (commit hashes referenced inline).
- **§8 — For the next agent**: current state and remaining work.
  **Start here.**
- Historical context (read only when you need the *why* behind a fix or
  the original rationale):
  - [report-findings.md](report-findings.md) — the frozen 2026-11-24
    baseline review: §1 security (S*), §2 data-integrity (B*), §3
    quality-of-life (Q*), §4 architecture (A*) findings, §5 feature
    ideas, §6 priority. Everything material has since been fixed.
  - [report-styling.md](report-styling.md) — styling/theming
    consistency audit (2026-12-04, findings T1–T6 plus proposed
    additions); the styling workstream tracks there.
  - [CROSS_PROJECT_IDEAS.md](CROSS_PROJECT_IDEAS.md) — cross-project
    candidate survey; Tier A implemented (§9 there).

---

## 7. Remediation status (append-only; terse by design)

*Commit messages and diffs carry the detail; finding ids refer to
[report-findings.md](report-findings.md) (S/B/Q/A),
[CROSS_PROJECT_IDEAS.md](CROSS_PROJECT_IDEAS.md) (C*) and this file's §5
(§5.x).*

- **Fixed** (`299838d` + `42dd389`): B1–B9, S1, S5 (CSP), S6–S9.
- **Fixed**: S2 (Electron 33.4.11 → 45.5.0, pinned; `music-metadata` →
  12.8.3, cleared npm audit) and S3 — IPC trust boundary in
  `src/trust.js` (root/dialog-path containment, `http(s)`-only
  `openExternal`, `art:writeFile` base-name whitelist, image sniff +
  size cap, navigation/popups denied; `test/trust.test.js`).
- **Fixed**: Q1/A1 — backend moved off the main thread into a worker
  (`src/backend-worker.js`); main only brokers IPC
  (`test/backend-worker.test.js`).
- **Fixed**: Q2 (single-decode spectrogram), Q3 (incremental rescan,
  `CACHE_VERSION` 4; `test/incremental.test.js`).
- **Fixed**: A3/A5 — README + ARCHITECTURE/BACKEND rewritten for this
  codebase; dead `repair-worker.js` removed.
- **Fixed**: A6 — electron-builder packaging (AppImage/deb/rpm) + GitHub
  Actions CI; packaged AppImage smoke-tested.
- **Fixed** (`644a2d9`/`e428ea8`/`f9a2443`): license/author; `context/`
  gitignored; spectral wall-sign fix + album-context corroboration +
  `dev/spectral-validation/` harness (corpus green: fake FLAC 9/9,
  fake WAV 8/9 documented borderline, real FLAC 0/9).
- **Fixed** (2026-11-25): B10 (`lyrics:lrcPath`), B11 (`settings:merge`),
  §5.1 MusicBrainz album fetch (`src/backend/mb.js`;
  `test/followups.test.js`; live-smoke-tested).
- **Fixed** (2026-11-25): Q8 — per-root scan cache
  `library_cache-<sha1(root)>.json` (`test/incremental.test.js`).
- **Residual, accepted**: `tags:*`, `art:extract`/`embed`, `flaccheck:*`,
  `remux:*` accept arbitrary paths by design (core-function channels that
  only receive model paths).
- **Fixed** (2026-11-26): MP4-FLAC probing bugs (dfLa span, signed
  sample-rate shift, `needs_remux` ordering, zero-payload `free` box,
  empty-mdhd stand-in; ffmpeg-gated tests in
  `test/flaccheck-spectral.test.js`).
- **Fixed** (2026-11-26): remux verify-then-adopt flow — sidecar copies,
  review panel, `remux:adopt`/`remux:discard` (`test/remux.test.js`;
  BACKEND.md §10).
- **Fixed** (2026-11-26): docs moved into `docs/`; CASE_STUDY.md merged
  into SPECTRAL_RESEARCH.md §0; cross-references updated.
- **Changed** (2026-11-26, owner): remux adoption no longer keeps
  `*.container-backup` by default (`remux_keep_backup`, default false;
  Settings checkbox restores it).
- **Fixed** (2026-11-26): Q9 — Settings source manager + `sources:catalog`
  (`test/followups.test.js`; BACKEND.md §5).
- **Fixed** (2026-11-26): detector-training overhaul — state-driven
  windows, `calibrate:progress` events (`test/calibrate.test.js`;
  BACKEND.md §9.5).
- **Added** (2026-12-03, owner): UI themes — four `[data-theme]` palettes,
  `theme` setting with live preview.
- **Added** (2026-12-03, owner): in-app auto-update via electron-updater +
  update window (`src/updates.js`; `test/updates.test.js`).
- **Fixed** (2026-12-03): CI `lint-commits` tag-push exemption
  (`.github/workflows/build.yml`).
- **Added** (2026-12-03, owner-approved): Tier A cross-project set (15
  commits): C13 `paths.js`, C10 `http.js`, C11 `jobs.js`; C15 picture-type
  editor, C07 lyrics round-trip, C01 tag→filename rename, C03 backup
  browser, C04/B12 multi-disc (cache v5), C05 issue lists, C21 exports,
  C06 LRCLib hardening, C08 cover fix, C14 bulk queue, C09 MB candidate
  review, C02 duplicates report — details + tests in
  CROSS_PROJECT_IDEAS.md §9.
- **Added** (2026-12-03, owner): media player phases 1–6 —
  `albuman-media://` streaming (`src/media-protocol.js`), pure queue
  model + persistent session (`src/player/queue-model.js`,
  `src/player-state.js`), player shell with fullscreen/lyrics/popout
  (`renderer/player-ui.js`, `renderer/queue-view.js`,
  `queue-popout.*`), per-root playlists (`src/backend/playlists.js`),
  visualizers (`renderer/visualizers.js`), MPRIS2 (`src/mpris.js`).
  Behavioural spec in BACKEND.md §14; module map/trust table in
  ARCHITECTURE.md. Includes the phase-3.1 fix batch (pshow click bug,
  card art, YTM queue, manager ⏯, popout relay) and the bar art
  thumbnail fix.
- **Added** (2026-12-03, owner): player back navigation + browser-style
  back/forward (Back buttons, Escape/Backspace history, Alt+arrows,
  mouse thumb buttons via `app-command`).
- **Added** (2026-12-03, owner): fullscreen player (YTM-style, queue/
  lyrics right pane), fullscreen toggle, queue right-click menus,
  clickable credits, right-click menus on player library cards
  (play/shuffle/queue/add-to-playlist).
- **Added** (2026-12-04, polish): renderer motion pass — animated
  menus/modals, hover/press transitions, drill-in fades, fullscreen
  slide (all under `prefers-reduced-motion`); fix series for slide
  glitches (`ca1d1b1`, `1c31656`, `f90cade`…`ed4cd74`). Releases
  `3.0.0`/`4.0.0` tagged after these batches.
- **Docs** (2026-12-04): [report-styling.md](report-styling.md) —
  styling/theming audit (T1–T6 + proposed additions); report only.
- **T1/T2 fixed** (2026-12-04, styling workstream): the queue popout
  themes itself (its own `settings:get` on load + a `theme` field on the
  `popout:sync` relay; `applyTheme` fires an `albuman:theme` DOM event
  and player-ui re-syncs, so live preview and Cancel-undo propagate even
  while paused — no new IPC channel, no preload/trust changes); both
  windows get a palette-matched `backgroundColor` before first paint
  (main reads `settings.json` via a `THEME_BG` map) so light/paper users
  no longer see a launch flash. Spike covers the relay end-to-end (72
  checks; 2 pre-existing focus-quirk failures on master unchanged);
  260/260 tests pass. Remaining: T3–T6 + additions.
- **Popout never showed** (2026-12-04, user-reported, pre-existing
  artifact of the popout implementation): under the software-rendering
  path a hidden `BrowserWindow` may never emit `ready-to-show` (the
  compositor produces no frame for it until it is shown), so the
  `ready-to-show → show()` gate left the popout invisible forever while
  the drawer was already hidden. The show now has a `did-finish-load`
  fallback (the T2 `backgroundColor` keeps it flash-free); verified with
  the real `main.js` driven headlessly. Also guarded the popout
  `closed` handler: during app quit the main window's webContents can
  already be destroyed while `isDestroyed()` is still false
  ("Object has been destroyed" at the `popout:closed` send).
- **T3/T4 fixed** (2026-12-04, styling workstream): status-line
  semantics — the per-tab and modal `.status` elements were always
  warning-gold; now neutral by default with `.ok`/`.warn`/`.err`
  colour modifiers, every writer swept through
  `setStatus`/`setModalStatus` helpers (~75 sites); inline-style dedup —
  the repeated fake badges / modal scroll caps / left-aligned rows in
  `renderer.js` modals replaced by `.chip.badge` (+`.chip.danger`, so
  the backup "missing" badge actually renders danger-styled),
  `.modal-scroll`(+`.tall`), `.row.tight`, and the existing
  `.ellipsis` utility (gained `min-width:0`/`.fill`). Dynamic one-offs
  stay inline. 260/260 tests pass; spike 72 (2 pre-existing
  unchanged). Remaining: T5/T6 + additions.
- **T5/T6 fixed** (2026-12-04, styling workstream): token cleanup — new
  `--shadow` elevation token in all four palettes (the 7 hardcoded
  `rgba(0,0,0,…)` box-shadows now use it) and `--viz-wash` for the
  visualizer canvas idle wash; visualizer accent/wash are cached and
  invalidated by the `albuman:theme` event instead of a
  `getComputedStyle` call every frame (verified live); popout body font
  stack aligned with the main body; `.multisel`/`.m-pics` documented as
  intentional unstyled markers (T6). **The T1–T6 styling findings are
  all closed** — only the report-styling.md §3 additions remain
  (1–4 agent-sized; 5–6 need owner input). 260/260 tests pass.
- **Themed scrollbars** (2026-12-04, report-styling §3.4): standard
  `scrollbar-width: thin` + `scrollbar-color: var(--arrow) transparent`
  on `:root`, inherited app-wide — the default OS scrollbars read loud
  against the panels. Electron 45 honours the standard properties over
  the webkit pseudos, so the reduced-motion lane's hidden-scrollbar
  rule moved to `scrollbar-width: none`. Verified by computed style
  and screenshot.
- **Follow-system theme** (2026-12-04, report-styling §3.1,
  owner-designed shape): a "Follow system light/dark" checkbox in
  Settings — with it on, the theme choice reduces to the Default/Paper
  palette *families* and the light level follows the OS mode live
  (`prefers-color-scheme` in the renderers, `nativeTheme` for main's
  launch backgroundColor); both windows re-resolve on OS flips through
  the existing relay. Verified end-to-end against the real `main.js`
  (boot resolution, live flips in both windows, reduced modal choice).
- **Keyboard focus ring** (2026-12-04, report-styling §3.3): a global
  `:focus-visible` outline (`2px var(--accent-line)`) for keyboard
  focus only — mouse clicks show nothing; text-entry fields keep their
  own accent-border focus styles. Prerequisite for the deferred
  keyboard-navigation item (report-findings §5.13).
- **Unified SVG icons** (2026-12-04, report-styling §3.2,
  owner-approved self-sourcing): `renderer/icons.js` — inline SVG
  registry with path data from Lucide v0.469.0 (ISC), one swappable
  `ICON_PATHS` table; JS icons via `AlbumanIcons.svg(name)`, static
  HTML via `data-icon` markers hydrated on load. Transport, volume/
  mute, queue chrome, card/mini plays and labelled play buttons wired
  in the main window, popout and fullscreen pane — font-glyph
  rendering variance across surfaces is gone. Follow-up same day
  (owner spotted): the manager/player nav pills (⌂ ← ♪ ✎ ⌕), the
  update pill, the queue burger and the ♪ placeholders (bar art,
  playlist tiles, empty lyric lines) now use registry icons too — no
  hardcoded glyphs remain outside comments. Re-skinning = edit the
  one table.
- **Accent-color customization** (2026-12-04, report-styling §3.6;
  owner chose one accent across all themes): an optional `accent_color`
  in Settings (picker + "Theme default" reset, live preview / Cancel
  revert). The other seven accent-family tokens are derived per
  resolved palette in the new `renderer/accent.js` — hover/tip follow
  the palette's direction, soft/line/glow/focus reuse the palette
  alphas, text ink is auto dark/light by WCAG luminance — and injected
  as inline custom properties on `<html>` (they beat `[data-theme]`);
  reset clears the injection. The popout derives its own from the
  synced settings; visualizers follow via their `--accent` read.
  Unit-tested (`test/accent.test.js`); end-to-end verified (preview,
  commit, relay to the popout, reset). Semantic tokens (`--ok`) stay
  palette-owned by design. **The styling workstream is fully closed.**

---

## 8. For the next agent (updated 2026-12-04)

State of the tree at this writing (2026-12-04): all findings from the
original review that mattered are fixed (B1–B11, S1–S9, Q1–Q3, Q8, A1–A6
plus the later spectral wall-sign fix — ids in
[report-findings.md](report-findings.md), fixes in §7); §5.1 (MB album
fetch) and §5.9/B12 (multi-disc) are implemented; the Tier A
cross-project feature set (C01–C09, C13–C15, C21) is implemented — see
§7 above and [CROSS_PROJECT_IDEAS.md](CROSS_PROJECT_IDEAS.md) §9; the
FLAC Check window has the background-run/progress/annotated-spectrogram
overhaul, the verify-then-adopt remux review flow, the Settings source
manager (Q9) and the detector-training menu overhaul; and the **media
player feature set** (owner-requested, §7 phases 1–6) is complete:
manager/player mode separation, `albuman-media://` streaming, persistent
queue, per-root playlists, YTM-style queue drawer with popout, the
visualizer framework and MPRIS2 media keys. The player shell's Playlists
nav item is fully implemented (phase 4); a future polish pass could add
playlist artwork tiles beyond the first album's cover and drag-import of
tracks in the manager (the ↑/↓ buttons cover reordering today). A
renderer **motion pass** (animated menus/modals, hover transitions,
drill-in fades, fullscreen slide) landed on 2026-12-04, and releases
`3.0.0`/`4.0.0` are tagged.
**260/260 tests pass**; `npm audit` shows 7 advisories (6 moderate + 1
high) all in the `electron-builder` **dev** chain (`tar`/`minimatch`,
newly published upstream against the existing lockfile; the breaking
`electron-builder@25.1.0` downgrade remains deliberately not taken —
a lockfile-only `npm audit fix` did clear a critical `cross-spawn`
advisory in the same pass; runtime dependencies are unaffected); the
corpus harness (`node dev/spectral-validation/verify.js`) is green.
What remains, in suggested order:

1. ~~**Styling pass**~~ — **fully closed (2026-12-04)**: all six
   [report-styling.md](report-styling.md) findings fixed, plus the
   follow-system theme, themed scrollbars, keyboard focus ring, unified
   SVG icons and accent-color customization additions. The owner's
   **art-reactive background** is designed (report-styling.md §5) and
   **Stage 1 and Stage 2 are done** (static tricolor + panel layering +
   deeper fullscreen; art extraction with readability bands, per-slot
   injection, `@property` crossfade, settings — §5.7); owner decisions
   recorded in §5.8 (ambient on, washes over blur, deeper fullscreen,
   pale light themes); Stage 3 (accent-follows-art, popout relay,
   magma-lamp drift) next.
2. **Watch mode (§5.4 / C12)**: auto-rescan on filesystem events. The
   only remaining Tier A candidate — deferred in earlier passes because
   refresh storms against the app's own writes (art/lyrics/sidecar
   saves, renames) make it the riskiest item; debounce + ignore
   self-writes must be designed first.
3. **C02 moves (deliberately deferred)**: the duplicates report is
   intentionally read-only; file *moves* would need a reversible
   move-backup mechanism (current backups copy files, they do not
   record moves) — only on explicit owner request.
4. **Corpus growth**: `context/` holds one album (acloudyskye). More albums
   — dark masters, dynamic material, other MP3 encoders — would strengthen
   the spectral validation; the corpus's own `CONTEXT.md` instructs asking
   the user to add files if the samples prove insufficient.
5. **Polish**: the packaging icon (`build/icon.png`) is a placeholder —
   this is the owner's design choice, not something an agent should pick
   unilaterally.
6. **Do not** re-tune the spectral thresholds: `05 - Basin.wav` missing at
   −15.2 dB vs the −15.5 cut is a documented borderline
   (`SPECTRAL_RESEARCH.md §11`), not a regression.
7. **Known-benign stderr noise (investigated 2026-11-26, do not chase)**:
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
