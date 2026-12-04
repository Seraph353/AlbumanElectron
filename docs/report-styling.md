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

1. **"Follow system" theme option.** There is no `nativeTheme` usage at all; a fifth THEMES entry (`system`) mapped to `prefers-color-scheme` / `nativeTheme.shouldUseDarkColors` would let the app track the desktop. The `[data-theme]` mechanism supports it cleanly. *(open)*
2. **Unified icon set.** All transport/UI controls are font glyphs (⏮ ⏭ 🔊 ⤨ ⇲ ⧉ ✕ ↻); rendering varies by system fonts across the three surfaces. Inline SVG sprites would make main window, popout and fullscreen pane pixel-identical and future-proof the transport buttons. *(open — owner sourcing icons)*
3. **Global `:focus-visible` outlines.** Only the FLAC-window checkbox and text inputs have focus styles; `.btn`, `.tabbtn`, `.pnav`, `.p-tbtn`, `.qv-menuitem` have none — invisible keyboard focus across the whole app, and a prerequisite for the keyboard-nav item above. *(open — owner reviewing)*
4. **Themed scrollbars** — **done 2026-12-04**, implemented with the standard `scrollbar-width: thin` + `scrollbar-color: var(--arrow) transparent` on `:root` (inherited everywhere; Electron 45's Chromium honours the standard properties over the `::-webkit-scrollbar` pseudos, so the one existing webkit rule was replaced by `scrollbar-width: none` on the reduced-motion lane). Verified by computed style and screenshot: thin rounded palette thumb, transparent track.
5. ~~**`--shadow` elevation token** per palette~~ — done as part of T5b (2026-12-04).
6. **Accent-color customization** (user-picked hue written to the theme's `--accent` family). Larger feature; needs owner input, but the token system was designed so this slots in.

## 4. Suggested order for implementation (next agent)

1. ~~T1 popout theming~~ — **done 2026-12-04** (decided approach, plus an `albuman:theme` DOM event from `applyTheme` so the relay carries the applied palette, covering live preview and Cancel).
2. ~~T2 launch flash~~ — **done 2026-12-04** (`THEME_BG` map in `main.js`; both windows get `backgroundColor`).
3. ~~T3 status semantics + T4 inline-style dedup~~ — **done 2026-12-04** (one sweep: `setStatus`/`setModalStatus` helpers with `ok`/`warn`/`err` kinds, neutral default; `.chip.badge`/`.chip.danger`, `.modal-scroll`, `.row.tight`, `.ellipsis.fill`).
4. ~~T5/T6 token cleanup~~ — **done 2026-12-04** (`--shadow`/`--viz-wash` tokens in all palettes, elevation shadows swept, visualizer colour cache with `albuman:theme` invalidation, popout font stack aligned, `.multisel`/`.m-pics` documented as markers). The styling findings are all closed; only the §3 additions remain.
5. Additions 1–4 as separate commits; 5–6 need owner input.

Every step is small and independently commit-able; `npm test` gates each (the headless spike `dev/player-shell-spike.js` covers the popout relay, so T1 is verifiable there). Per AGENTS.md, update README.md's settings table and docs/report.md §7/§8 alongside any change that alters behaviour.
