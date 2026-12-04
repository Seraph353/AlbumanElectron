# Albuman — Styling & Theming Consistency Audit

Audit date: 2026-12-04 · Scope: all renderer surfaces (`renderer/styles.css`, `renderer/index.html`, `renderer/queue-popout.html`, and the JS that paints markup: `renderer.js`, `player-ui.js`, `queue-view.js`, `queue-popout.js`, `visualizers.js`), plus the window chrome in `main.js`. No code was changed; this is a report only, kept separate from the main [report.md](report.md) so the styling workstream can be tracked on its own.

Overall: the 2026-12-03 theme pass (report.md §7) left the codebase in good shape — one shared stylesheet, all palette colors in CSS custom properties, four complete `[data-theme]` palettes. The findings below are one user-visible gap (the popout window ignores the theme), one launch-flash issue, and a set of polish-level drift items.

---

## 1. What is already consistent (verified, keep as-is)

- **Single stylesheet, two windows.** `renderer/styles.css` (1,086 lines) is linked by both `index.html` and `queue-popout.html`; the popout reuses the player shell's `.p-tbtn` / `.qv-*` / `.p-np-*` classes rather than re-styling its own.
- **Palette discipline.** Every theme color lives in a `:root` / `[data-theme]` custom property. The only raw hexes left in the file (`#000` at `styles.css:312,314,556-557`) are opaque mask-gradient stops, which are correct as-is.
- **Theme plumbing.** `theme` is a plain settings key committed through `settings:merge`; the Settings modal live-previews on change and reverts on Cancel; the theme is re-applied at startup (`renderer/renderer.js:312`, `:1755-1766`).
- **Visualizers are theme-aware.** All four built-ins take their color from the frame's `accent`, read from the computed `--accent` (`renderer/visualizers.js:148`).
- **Motion preferences.** `prefers-reduced-motion: reduce` is honored by the dedicated guards (flac-running ring, marquee, update pulse) *and* a global catch-all block (`styles.css:1078-1086`).

## 2. Findings

| # | Severity | Location | Finding |
|---|----------|----------|---------|
| T1 | 🟠 Medium — **fixed 2026-12-04** | [queue-popout.html:10](../renderer/queue-popout.html#L10), [queue-popout.js](../renderer/queue-popout.js) | **The queue popout window ignores the theme.** Neither `queue-popout.js` nor anything in `main.js` sets `data-theme` on the popout's `<html>`, so a user running Light/Paper sees the default dark palette in the popout, and a live theme change while the popout is open never reaches it. **Implemented as decided:** the popout calls the existing `settings:get` channel on load to apply its own theme, and the `popout:sync` snapshot carries a `theme` field; the main window's `applyTheme` fires an `albuman:theme` DOM event and player-ui re-syncs on it (covering live preview *and* Cancel-undo, even while paused). No new IPC channel, no preload allowlist change, no trust-rule impact. |
| T2 | 🟡 Low–Medium — **fixed 2026-12-04** | [main.js:49](../main.js#L49), [main.js:594](../main.js#L594); [renderer.js:312](../renderer/renderer.js#L312) | **Startup background flash.** Neither `BrowserWindow` sets `backgroundColor`, so the window paints the OS default (white) until the first CSS paint; `applyTheme` also runs only after the async settings IPC, so light/paper users see a dark→light (or dark→dark) flash at launch. **Implemented as decided:** main reads `settings.json` before window creation (`THEME_BG` map) and passes a solid stand-in for the theme's `--body-bg` (paper/paper-dark use their flat `--bg` value) as `backgroundColor` for both windows. |
| T3 | 🟡 Low — **fixed 2026-12-04** | [styles.css:602](../renderer/styles.css#L602); [renderer.js:137-228](../renderer/renderer.js) | **`.status` lines are always warning-gold** (`.status { color: var(--warn) }`) yet carry successes ("Created "x"."), errors and neutral text alike. ~7 status elements across tabs (`album-status`, `artist-status`, `lyrics-progress`, `lyrics-status`, `pl-status`, `tags-status`). **Implemented as decided, plus the modal status lines:** neutral default (`--muted`), `.status.ok` / `.status.warn` / `.status.err` colour modifiers; every writer swept through `setStatus(id, text, kind)` / `setModalStatus(m, sel, text, kind)` helpers (~75 sites, including `#m-err`/`#m-out`/`#mb-err` — with the base no longer gold, their errors needed the explicit class). The settings modal's `#s-err` span is `muted` by design and stays untouched. |
| T4 | 🟡 Low — **fixed 2026-12-04** | [renderer.js:543-3367](../renderer/renderer.js) | **Duplicated ad-hoc inline styles in modals** (~27 `style=` sites in `renderer.js`): the fake badge `style="border:1px solid currentColor;border-radius:8px;padding:0 6px"` is repeated 5×, `style="max-height:40vh;overflow:auto"` 5×, and `style="justify-content:flex-start;gap:8px"` 6× — re-inventions of the existing `.chip` / `.row` / card-scroll patterns. One site puts the button-only `.danger-ghost` class on a `<span>` (renderer.js:1708). **Implemented as decided:** added `.chip.badge` (outline chip inheriting the surrounding colour) and `.chip.danger` (the "missing" badge now actually renders danger-styled), `.modal-scroll` (+ `.tall` for the 45vh caps), `.row.tight`; the ellipsis `<code>` sites reuse the existing `.ellipsis` utility (gained `min-width:0` + a `.fill` modifier). Dynamic one-offs (`top:%` spectrogram marks, single-use margins) stay inline. |
| T5 | ⚪ Low — **fixed 2026-12-04** | `styles.css:227,1056`; `visualizers.js:149-150,175` | **Minor token drift:** (a) popout body font is `13px system-ui` vs the main body's `14px -apple-system,"Segoe UI",system-ui,Roboto` — align the stacks; (b) hardcoded `rgba(0,0,0,.4–.5)` elevation shadows on player cards/modals/menus read weakly on the light theme — introduce a `--shadow` token per palette; (c) the visualizer idle wash `rgba(0,0,0,.25)` and the `#1db954` accent fallback re-hardcode dark-theme values — move to tokens (or read the fallback from a var); (d) `accent()` calls `getComputedStyle` every animation frame — cache it and invalidate on theme change (micro-perf). **Implemented:** (a) popout uses the full main stack (13px size kept); (b) `--shadow` in all four palettes (dark/paper-dark `rgba(0,0,0,.5)`, light `rgba(0,0,0,.22)`, paper warm-ink `rgba(19,18,14,.22)`), the 7 elevation `box-shadow`s now use it (geometry unchanged, alpha normalized per palette); (c) new `--viz-wash` token per palette read by the frame loop (`--accent` unchanged); the `#1db954`/`rgba(0,0,0,.25)` literals remain only as no-CSS fallbacks (unit tests); (d) `themeColors()` caches accent+wash and is invalidated by the `albuman:theme` event applyTheme already fires — verified live (wash alpha 64→20 after a theme switch, same instance). |
| T6 | ⚪ Cosmetic — **fixed 2026-12-04** | `index.html:172,192`; `renderer.js:1251` | Unstyled semantic classes `.multisel` (tags/playlist lists) and `.m-pics` have no CSS rules — harmless hooks, but undocumented. Either document them as markers or drop them. **Implemented as "document":** both kept and documented as intentional unstyled markers in `styles.css` (`.multisel` marks ctrl/⌘-click multi-select lists — real behaviour on the tags list; `.m-pics` marks picture-row modal containers). |

## 3. Possible additions

### Already noted elsewhere

- **Watch mode** (report.md §8.2; report-findings.md §5.4) — the riskiest remaining item.
- **Drag-and-drop art** onto album cards (report-findings.md §5.11) — `art:writeFile` IPC already supports it.
- **Keyboard navigation** for the tree/album grid (report-findings.md §5.13) — the tree and grids are mouse-only today; note this pairs directly with item 3 below.
- **ReplayGain analysis** (report-findings.md §5.8) — ffmpeg loudnorm/replaygain filters already a dependency.
- **Packaging icon** (§8.4) — owner's design choice, deliberately deferred.

### Not noted anywhere — proposed by this audit

1. **"Follow system" theme option** — **done 2026-12-04, owner-designed shape**: a "Follow system light/dark" checkbox in Settings rather than a fifth theme entry. With `follow_system` on, the theme select reduces to the palette *families* — Default (`dark`/`light`) and Paper (`paper-dark`/`paper`) — and the light level resolves from the OS mode live: `prefers-color-scheme` (`matchMedia`) in the renderers with a `change` listener, `nativeTheme.shouldUseDarkColors` in main (launch `backgroundColor` only). The popout re-resolves on its own `matchMedia` and follows setting changes through the relay (the `popout:sync` snapshot gained a `followSystem` flag). Verified end-to-end against the real `main.js`: boot resolution, live flip in both windows, reduced modal choice.
2. **Unified icon set.** All transport/UI controls are font glyphs (⏮ ⏭ 🔊 ⤨ ⇲ ⧉ ✕ ↻); rendering varies by system fonts across the three surfaces. Inline SVG sprites would make main window, popout and fullscreen pane pixel-identical and future-proof the transport buttons. **done 2026-12-04 (owner-approved self-sourcing):** `renderer/icons.js` — an inline SVG registry whose path data is Lucide v0.469.0 (ISC), stroke-based, one swappable `ICON_PATHS` table; JS-painted icons go through `AlbumanIcons.svg(name)`, static HTML declares `data-icon` markers hydrated on load. Wired: transport (play/pause/prev/next/shuffle/repeat/repeat-one), volume/mute, queue chrome (popout, reattach, close, remove-row, rescan, collapse chevron), card/mini play buttons, the labelled "Play album/playlist"/"Player mode" buttons, and the manager/player nav pills (Home/Back/Lyrics/Tags/Playlists/Search/pencil) + the update pill and queue burger (owner follow-up: the remaining manager glyphs). Re-skinning later means editing the one table. *(The owner's art-reactive background idea is now designed in §5 below.)*
3. **Global `:focus-visible` outlines.** Only the FLAC-window checkbox and text inputs have focus styles; `.btn`, `.tabbtn`, `.pnav`, `.p-tbtn`, `.qv-menuitem` have none — invisible keyboard focus across the whole app, and a prerequisite for the keyboard-nav item above. *(open — owner reviewing)*
4. **Themed scrollbars** — **done 2026-12-04**, implemented with the standard `scrollbar-width: thin` + `scrollbar-color: var(--arrow) transparent` on `:root` (inherited everywhere; Electron 45's Chromium honours the standard properties over the `::-webkit-scrollbar` pseudos, so the one existing webkit rule was replaced by `scrollbar-width: none` on the reduced-motion lane). Verified by computed style and screenshot: thin rounded palette thumb, transparent track.
5. ~~**`--shadow` elevation token** per palette~~ — done as part of T5b (2026-12-04).
6. ~~**Accent-color customization**~~ — **done 2026-12-04** (owner chose: one accent across all themes): an optional `accent_color` picked in Settings (color input + "Theme default" reset, live preview/Cancel like the theme select). The other seven accent-family tokens are *derived, not picked* — `renderer/accent.js` computes hover/tip per the palette's direction (dark themes lighter, light darker), the alpha tokens (soft/line/glow/focus) reuse the palette's own alphas with the picked hue, and text ink is auto dark-or-light by WCAG relative luminance; injected as inline custom properties on `<html>` (they beat the `[data-theme]` values) and cleared on reset. The popout derives its own from the synced settings; the visualizers follow through their `--accent` read. Unit-tested (`test/accent.test.js`). Semantic tokens (`--ok` etc.) stay palette-owned by design. This machinery is the base the art-reactive background idea will plug into.

## 4. Suggested order for implementation (next agent)

1. ~~T1 popout theming~~ — **done 2026-12-04** (decided approach, plus an `albuman:theme` DOM event from `applyTheme` so the relay carries the applied palette, covering live preview and Cancel).
   *Additions also landed:* **follow-system theme** (§3.1, owner-designed checkbox + palette families, 2026-12-04) and **themed scrollbars** (§3.4, 2026-12-04).
2. ~~T2 launch flash~~ — **done 2026-12-04** (`THEME_BG` map in `main.js`; both windows get `backgroundColor`).
3. ~~T3 status semantics + T4 inline-style dedup~~ — **done 2026-12-04** (one sweep: `setStatus`/`setModalStatus` helpers with `ok`/`warn`/`err` kinds, neutral default; `.chip.badge`/`.chip.danger`, `.modal-scroll`, `.row.tight`, `.ellipsis.fill`).
4. ~~T5/T6 token cleanup~~ — **done 2026-12-04** (`--shadow`/`--viz-wash` tokens in all palettes, elevation shadows swept, visualizer colour cache with `albuman:theme` invalidation, popout font stack aligned, `.multisel`/`.m-pics` documented as markers). **All findings and agent-sized additions are closed** — only the art-reactive background concept (owner idea, needs its own design pass) remains, plus follow-system/accent work landed under their items above.
5. Additions 1–4 as separate commits; 5–6 need owner input.

Every step is small and independently commit-able; `npm test` gates each (the headless spike `dev/player-shell-spike.js` covers the popout relay, so T1 is verifiable there). Per AGENTS.md, update README.md's settings table and docs/report.md §7/§8 alongside any change that alters behaviour.

---

## 5. Art-reactive theming — design (2026-12-04, owner-directed; not yet implemented)

Owner brief: give the app the paper themes' **tricolor frosted background
everywhere** (all menus/surfaces layer over it with varying opacity instead
of their current flat solids), **derive the three colors from the playing
track's album art** with smooth transitions, let the **user choose how many
colors to derive** (1–3), **hardcode fallback colors** for when nothing is
playing, and offer — **default off** — an *accent follows art* mode, since
that is more intrusive. Owner explicitly wants a design pass before code.

### 5.1 Current shape (inventory)

- `body` paints `--body-bg` — flat for dark/light, the only tricolor
  gradients today are paper/paper-dark (2 radials + 1 linear).
- Solid `--bg-deep` panels that will become layered washes: `#sidebar`,
  `#p-nav` (player nav), `#qs-panel`/`#qs-collapsed` (now-playing rail),
  `#statusbar`, the `#p-np` bar (891), `#p-full-queue` rail (1029) and
  `body.popout-body`. `#p-queue` drawer (936) and `.qv-menu` use
  `--card-2`; modals `--card-2`. Cards use `--card` (translucent in paper).

### 5.2 Token architecture

1. Every theme gains `--ambient-1/2/3` (the fallback tricolor — paper
   themes reuse their existing gradient stops; dark/light get new curated
   triples tuned from each palette's hue family).
2. `--body-bg` becomes one shared formula consuming the tokens:
   `radial-gradient(circle at 80% 15%, var(--ambient-1), transparent 45%),
   radial-gradient(circle at 5% 60%, var(--ambient-2), transparent 35%),
   linear-gradient(160deg, var(--ambient-3), <theme base>)` — the exact
   shape paper uses today, generalized.
3. Panels stop being opaque and take `background: var(--panel-wash)` — a
   translucent gradient of the same ambient tokens, with **per-surface
   wash levels** simulating layering: side navs ≈ 55–60% opacity,
   queue drawer / popout / now-playing rail ≈ 65–70%, status/player bars ≈
   80–85%. The window gradient shows through beneath — the frosted look —
   without `backdrop-filter` (deliberately avoided: the app forces
   software rendering, and per-pixel blur there is a real perf risk).
   Borders stay as-is, so panels keep their definition.
4. **Smooth transitions**: register `--ambient-1/2/3` (and `--accent` when
   accent-follow is on) via `@property { syntax: '<color>' }` and put a
   ~1.2s transition on `:root` — then swapping the inline values
   crossfades the gradients natively; no two-layer dance. Reduced-motion:
   transitions off (instant swap). Fallback if `@property` is missing:
   instant swap (graceful).
5. **Fullscreen player leans in (owner decision)**: `#p-full` gets a
   deeper treatment — the ambient radials at larger radii/higher alpha
   over the deep base, so the playing art's colors dominate that view
   while the manager shell keeps the subtler wash.
6. **Magma-lamp drift (owner idea, optional, default off)**: the ambient
   radial positions slowly wander around the background. Implementation:
   register the gradient positions as `@property { syntax:
   '<percentage>' }` tokens and move them in **slow eased waves — a few
   seconds of drift every ~10s, driven by a JS interval nudging the
   custom properties** (the registered-property transition smooths each
   nudge). Deliberately *not* continuous keyframe animation: continuous
   full-window gradient repaints are exactly the per-frame cost the
   software-rendering path can't afford; burst-drift keeps the lava-lamp
   feel at a fraction of the repaint budget. Respect `prefers-reduced-
   motion` (off) and the existing `ambient` toggle.

### 5.3 Extraction (`renderer/ambient.js`, pure + testable)

- Input: the art `data:` URL already cached by the card/bar art loaders.
  Decode to a 32×32 canvas, histogram-quantize (4 bits/channel), merge
  near-duplicates, score by count × saturation boost, pick top-N clusters
  with a minimum hue distance (avoid three shades of one color).
- Pure core takes ImageData-like `{data,width,height}` so unit tests feed
  synthetic arrays without a canvas.
- **Two-band clamping** (owner follow-up 2026-12-04: the first pass
  clamped *everything* into the base readability band, which crushed the
  radial colours into near-invisibility): the two radial picks keep the
  art's character — visible colour (dark themes s 30–85% / l 20–38%,
  alphas .45/.35; light/paper lighter bands with .30/.25 alphas) — while
  the base pick carries the strict readability band (dark l 6–14%, light
  pale) so `--fg` stays readable. Grayscale art keeps its neutrality;
  padding pads with desaturated variants of the first pick.
- The cache stores **family-independent raw picks**; clamping happens at
  injection against the **applied** theme id (not the stored setting — a
  live theme preview applies before commit, and clamping against the
  stored value re-injected the previous family, breaking light themes
  mid-playback). `applyTheme` passes the applied id to the re-clamp hook.
- **Boot flash** (owner report 2026-12-04: light mode "starts partially
  dark then fades to light" — the page's first paint rendered the
  default dark palette's fallback tricolor until the async settings IPC
  applied the real theme, and Stage 2's `@property` transition turned
  the palette switch into a visible fade). Fix: main resolves the
  concrete palette id (follow-system aware) and passes it as a query
  parameter on both `loadFile` calls; `renderer/boot-theme.js` (loaded
  before the stylesheet) pins `[data-theme]` synchronously, so the
  first paint is already correct and the renderer's later `applyTheme`
  sets the same id — no transition, no flash. Verified: at dom-ready
  the computed ambient is already the light fallback.
- Padding: if fewer distinct colors are found than the user's count, pad
  with neutralized (desaturated, band-clamped) variants of the first pick
  rather than theme defaults — keeps the set feeling coherent.
- Cache `Map` keyed by art path (like `artCache`), cleared on library
  reload. Sample **once per track change** (hook at `paintBarArt`'s
  track-change point), never per time event.
- Application: inject `--ambient-1/2/3` (+ optionally `--accent`) as
  inline custom properties on `<html>` — the exact mechanism
  `applyAccent` already uses (§3.6); idle (nothing playing) = remove the
  injection so the theme's hardcoded fallback shows.

### 5.4 Settings

| key | type | default | meaning |
|---|---|---|---|
| `ambient` | bool | **true** (owner decision) | art-reactive background on |
| `ambient_colors` | 1–3 | 3 | how many colors to derive from the art |
| `accent_follows_art` | bool | **false** | accent takes the art's dominant color |
| `ambient_motion` | bool | **false** (owner idea) | magma-lamp drift of the gradient positions |

Accent precedence: manual `accent_color` > `accent_follows_art` > palette
default. Settings UI: one Appearance row — toggle + count select + the
accent-follow toggle (+ the drift toggle); live preview/Cancel like the
theme/accent controls.

### 5.5 Popout

The main window relays the derived triple (and accent) on `popout:sync`;
the popout applies the same inline tokens — one extraction path, no
duplicate sampling. Its washes come from the same token changes.

### 5.6 Verification plan

- Unit: extractor on synthetic ImageData (known dominant hues), clamp
  bands, padding rule, hue-distance selection.
- Headless driver (real app): known art (build/icon.png) → expected hue
  family in the inline tokens; track change → tokens swap + transition;
  nothing playing → fallback tokens; accent-follow off by default and
  manual `accent_color` wins over it; popout parity.
- Screenshots: dark/light/paper with a colorful album and idle.

### 5.7 Staged rollout (each independently commit-able)

1. **Stage 1 — static tricolor everywhere** — **done 2026-12-04**:
   `--ambient-1/2/3/4` tokens in all four themes (paper/paper-dark keep
   their exact existing stops; dark and light gain curated subtle
   triples), the shared generalized `--body-bg` formula, translucent
   panel washes via `color-mix` (side navs 55%, now-playing/queue rails
   and popout 62%, bars 78%; the popout body paints the gradient as its
   root surface), and the deeper fullscreen treatment on `#p-full`
   (larger radials; still opaque so the slide covers the library
   overlay). The queue drawer, context menus and modals stay opaque —
   they float over *content*, not over the gradient, so translucency
   there would ghost it through; they are the surfaces a future opt-in
   `backdrop-filter` frost would apply to (owner: washes now, frost
   later if wanted). Verified by computed tokens and screenshots in all
   four themes.
2. **Stage 2 — extraction + transitions** — **done 2026-12-04**:
   `renderer/ambient.js` (pure core: quantized histogram → distinct-hue
   greedy picks at ≥30° hue distance → band clamp per theme, grayscale
   art keeps its neutrality, padding pads with desaturated variants of
   the first pick); injected per-slot by `applyAmbient` (count controls
   how many slots go inline; session end/no art clears to the theme's
   fallback); sampled once per track change in player-ui's engine hook
   with a race guard and a per-art cache, also re-clamped on theme
   changes (`updateAmbientForTheme`); smooth crossfade via four
   registered `@property { syntax: '<color>' }` tokens transitioning on
   `html` (instant under reduced-motion). Settings: the Appearance
   block gains the ambient toggle (default on) + a colours-to-derive
   select (1–3, default 3), same live-preview/Cancel flow. 7 unit
   tests; end-to-end verified against the real app with a real temp
   library (tokens injected on play with the art's hue family, cleared
   on stop, count honoured, toggle honoured, transition registered).
3. **Stage 3 — accent-follows-art** (default off), popout relay of the
   derived triple, and the optional magma-lamp drift.

### 5.8 Owner decisions (2026-12-04)

1. **Blur**: owner asked for the difference (recorded above: washes show
   the gradient through in focus; `backdrop-filter` frosts content
   *behind* panels at a real SwiftShader cost — only visibly different
   where content slides under floating surfaces). Default remains the
   washes; true blur may be added later as an opt-in, measured first.
2. **Default state**: `ambient` **on**.
3. **Fullscreen player**: treated specially — deeper ambient wash, plus
   the optional magma-lamp drift (§5.2.6), default off.
4. **Light themes**: keep the desaturated/pale clamping — readability
   wins (owner decision).
