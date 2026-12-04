# AGENTS.md — working guide for AI agents on this repository

Read this before making any change. It encodes the conventions the
existing history follows; when in doubt, imitate the code and commits
already here.

## What this repository is

Albuman (Electron port): a folder-based music library manager for
libraries laid out as `<root>/<Artist>/<Album>/`. It keeps tags, cover
art and lyrics honest, and includes a FLAC "honesty checker" that
detects lossy audio dressed up as lossless.

- **docs/BACKEND.md** — the behavioural spec the port implements.
- **docs/ARCHITECTURE.md** — process model, IPC trust boundary, module map,
  cache design, extension points. Read this first for orientation.
- **docs/report.md** — the living review document. §7 is a terse
  append-only fix log (commit messages and diffs carry the detail —
  entries stay short), §8 lists what remains, in suggested order, and
  what is deliberately left open. **Keep §7/§8 current when you fix a
  finding** — the next agent starts there. The frozen 2026-11-24
  baseline review (S/B/Q/A finding ids, feature-idea rationale) lives in
  **docs/report-findings.md**; the styling/theming audit (T1–T6) tracks
  in **docs/report-styling.md**.

## Environment

- Node.js ≥ 20; **ffmpeg + ffprobe on `PATH`** (required for non-MP3 tag
  writes, art conversion, remux, spectrograms); `flac` optional.
- `npm install`, then `npm test` (`node --test test/*.test.js`).
- Tests redirect `XDG_CONFIG_HOME` to a temp dir — never write real user
  config from a test.
- No secrets in the tree; the Last.fm key comes from the
  `LASTFM_API_KEY` environment variable. Keep it that way.
- `context/` is the owner's local ground-truth audio corpus: gitignored,
  never committed, never modified. The spectral harness is
  `node dev/spectral-validation/verify.js`.

## Hard rules

1. **Backend modules (`src/backend/*`) have no Electron imports.** They
   run unchanged in the worker thread, the CLI, and tests under plain
   `node`. Electron-bound work (dialogs, shell, trust checks) stays in
   `main.js`.
2. **The renderer is untrusted.** A new IPC channel needs all three:
   a handler in `src/backend-worker.js` (or `main.js` if it needs
   Electron), the channel name in `preload.js`'s allowlist, and — if it
   touches files — a trust rule in `main.js`'s `prepare` hook. See
   docs/ARCHITECTURE.md "IPC trust boundary" for the channel/rules table.
3. **`tags.js` is the only module that reads/writes tags.** Reuse its
   splicer; never re-parse ID3 elsewhere.
4. **Do not re-tune the spectral thresholds.** `05 - Basin.wav` missing
   at −15.2 dB vs the −15.5 cut is a documented borderline
   (docs/SPECTRAL_RESEARCH.md §11), not a regression.
5. **Settings writes go through `settings:merge`** (load-merge-save);
   never do whole-object get→modify→set — that race drops keys (B11).
   **`.lrc` paths come from `lyrics:lrcPath`**; never re-derive them in
   the renderer (B10).
6. **Tag writes must preserve non-canonical metadata** (REPLAYGAIN,
   custom comments, embedded lyrics) — this was the worst bug in the
   port's history (B1). If you touch a write path, run the B1
   regression test.

## Workflow

1. Start from **docs/report.md §8** — it lists the remaining work in
   suggested order and flags what is intentionally deferred (e.g.
   feature-sized items, the packaging icon which is the owner's design
   choice, corpus growth which needs the owner's files).
2. Make surgical, complete changes. Prefer the smallest validation
   command that covers the change, but run the **full `npm test`** before
   claiming any task done. `npm audit` should stay clean.
3. Update directly related documentation in the same change: README.md
   features/config tables, docs/ARCHITECTURE.md module map and flows,
   docs/BACKEND.md sections whose behaviour changed, and docs/report.md §7/§8.
4. Verify with evidence, not assumption: run the tests, and for
   network-facing features do a live smoke test where practical (e.g.
   the MusicBrainz fetch was checked against the real API).

## Commits — required after every completed task

Do not leave finished work uncommitted. One logical change set per
commit, message in the established format:

```
<type>: <short description> (<finding ids or scope>)

- bullet per meaningful change, referencing finding ids
  (B10, Q8, §5.1, …) the way the existing history does

Co-authored-by: GLM 5.3 (Z.ai) <noreply@z.ai>
```

- **Types used in this history:** `fix`, `perf`, `feat`, `docs`,
  `build`, `chore`, `test`.
- **Subject line:** imperative, lowercase type prefix, finding ids in
  parentheses — e.g.
  `fix: §8 followups — B10/B11, MusicBrainz album fill (§5.1), per-root cache (Q8)`.
- **Body:** wrapped bullets explaining what and why; include test
  counts when they changed (e.g. "61/61 pass").
- **Trailer:** always end with a `Co-authored-by:` line that names the
  LLM that actually did the work — use your real model name, never a
  vague vendor tag. Current example:
  `Co-authored-by: GLM 5.3 (Z.ai) <noreply@z.ai>`.
- **Push is performed by the user, not the agent.** The agent
  environment has no GitHub credentials (no `gh` CLI, SSH keys, or
  credential helper), so `git push` always fails there. Commit locally,
  then tell the user explicitly that `git push origin master` is needed
  from their authenticated terminal. Never attempt to work around
  missing credentials, and never rewrite commits that are already
  published — if local and `origin/master` diverge, realign with
  `git reset --hard origin/master` and re-apply any unfinished work as
  a new commit. Publication can be verified read-only via the GitHub
  API (latest commit on `master`).

This format is enforced mechanically, not just by this document:
[hooks/commit-msg](hooks/commit-msg) validates every commit (activated
by `npm install` via the `prepare` script setting `core.hooksPath`), and
the CI `lint-commits` job runs the same script over each pushed range —
bypassing the hook with `--no-verify` will still fail the build. Tag
pushes are skipped (their commits were already linted when pushed to
master). Merge commits, reverts and plain release-tag subjects
("2.0.0") are exempt.
