# Spectral band-limiting heuristic — research log and decision record

> Historical research record from the original Python implementation. The
> rule lives on in this port (`src/backend/flaccheck.js`) — but the port
> shipped it broken until 2026-11; see §11 for the errata, the re-validation
> on the in-tree `context/` corpus, and the alternative methodologies that
> were tested and rejected. Corpus and harness paths below refer to the
> Python-era repository, not this tree.

Everything this investigation tried, the numbers each attempt produced, and why the
current rule is what it is. Written so a future session can continue the work without
re-deriving any of it. The rule is **implemented and locked** (originally in the
Python-era `albuman/flaccheck.py`, now in this port's `src/backend/flaccheck.js`);
this file is the receipts.

Validation harness lives in `dev/spectral-validation/` (see §8). Corpus paths below are
literal to this machine.

---

## 1. Goal

`--deep` should flag FLACs whose audio already went through a lossy codec. A lossy source
leaves a permanent hole in the spectrum above its cutoff; re-encoding that hole to FLAC
produces a structurally perfect file of damaged music. The task is to recognise the shape
of that hole — particularly on **dark masters**, which fool naive "does it end below 20 kHz"
tests because their whole band sits far below 0 dBFS.

Design constraints: stdlib only in `albuman/flaccheck.py` (no numpy — pure-Python FFT),
one WARNING only, message must carry a caveat, and the verdict must never be a guess
disguised as a measurement (return `None`, not a number, when unmeasurable).

---

## 2. Ground truth corpus

| group | role | n | location |
|---|---|---|---|
| FAKE | must fire | 9 | `/home/ele/Desktop/Outputs/acloudyskye/This Won't Be The Last Time/` — MP3→FLAC conversions of the real album |
| SEW | must fire | 9 | `/home/ele/drive/secondary/FLAC/Sewerslvt/Draining Love Story/` — flag file: "Sound cut directly at 20kHz, most likely re-encoded to flac from mp3" |
| VSC | must fire | 10 | `/home/ele/drive/secondary/FLAC/Vancouver Sleep Clinic/Fallen Paradise/` — flag file: "Sound cut near directly at 20kHz, most likely re-encoded to flac from mp3" |
| NOVOB | must fire | 10 | `/home/ele/drive/secondary/FLAC/Novo Amor/Birthplace/` — flag file `Encode Quality Bad.txt` is **empty** (claimed bad but unsubstantiated) |
| NOVOH | unsure | 11 | `/home/ele/drive/secondary/FLAC/Novo Amor/Heiress/` — flag file **empty**; ignored for scoring |
| REAL | must pass | 9 | `/home/ele/drive/secondary/FLAC/Acloudyskye/This Won't Be The Last Time/` — the genuine versions of the FAKE files |
| CC | must pass | 12 | `/home/ele/drive/secondary/FLAC/Crystal Castles/(III)/` |
| AF | must pass | 10 | `/home/ele/drive/secondary/FLAC/Arcade Fire/Funeral/` |
| EDEN | must pass | 13 | `/home/ele/drive/secondary/FLAC/EDEN/vertigo/` |
| PORTER | must pass | 14 | `/home/ele/drive/secondary/FLAC/Porter Robinson/Nurture/` |

Also used as a sensitivity reference: the real MP3s at
`/home/ele/Music/Acloudyskye/This Won't Be The Last Time/` (not FLAC, so the deep check
never runs on them — but they say what the detector *should* see on a genuine codec file).

Scoring: **38** must-fire, **58** must-pass, **11** unsure. Total 116 FLACs.

---

## 3. Measurement pipeline (what every attempt shares)

1. Require ffmpeg; else `None`.
2. Resample every window to 44.1 kHz mono, slice a 4096-sample (≈93 ms) Hann window
   (`_SPECTRAL_RATE`/`_SPECTRAL_WINDOW`). 10.77 Hz/bin.
3. Spread `windows` windows across the track, one per equal slice. **16 windows** are used
   in production (validated, §4.4); the library default is 4.
4. Per window: read–1–4 kHz reference (max magnitude), convert to dB relative to it.
5. Quiet gate: drop windows more than `_WINDOW_DROP_DB` (20 dB) below the loudest window —
   every threshold is relative, so a quiet passage would else measure its noise floor.
   Require ≥ 2 usable, else `None`.
6. Median of window dB curves, then **peak-hold smooth** over ±`_SMOOTH_HZ` (200 Hz) —
   music is a comb of tones; a point-wise spectrum measures the gaps, not the band.
7. Measure the shape on that smoothed median (the exact rule evolved, §4).

Constants in code (all fitted by this investigation; do not re-tune casually):

| constant | value | meaning |
|---|---|---|
| `_SPECTRAL_RATE` | 44100 | resample target |
| `_SPECTRAL_WINDOW` | 4096 | FFT size (power of two; 10.77 Hz/bin) |
| `_SPECTRAL_FLOOR_HZ` / `_CEILING_HZ` | 8000 / 21900 | analysis band (below floor = old/filtered master not codec; ceiling stops before Nyquist transition) |
| `_ROLLOFF_DB` | −60 | a bin "carries energy" down to here |
| `_WINDOW_DROP_DB` | −20 | quiet-window gate |
| `_CUTOFF_HZ_LIMIT` | 20900 | "band ends this low" reporting + per-window agreement |
| `_EDGE_SPAN_HZ` | 600 | the width of the step that counts as a cliff |
| `_EDGE_HZ_LIMIT` | 20700 | cliff location must be at or below this |
| `_WALL_DB` | −15.5 | cliff depth threshold |
| `_WALL_REACH_HZ` / `_WALL_SPAN_HZ` | 700 / 400 | plateau [edge−700, edge−300] vs floor [edge+300, edge+700] |
| `_SMOOTH_HZ` | 200 | peak-hold radius |

---

## 4. Chronology of attempts (failed first — do not re-litigate these)

### 4.1 Goertzel fixed-frequency probes — abandoned

`_PROBE_HZ` + `_goertzel_magnitude`: sample the band with a handful of probe tones against
the 1–4 kHz reference. **Rejected before field testing**: you cannot localise an arbitrary
cutoff (which can sit anywhere 8–21 kHz) with a fixed set of points, and per-probe
references complicate everything. Replaced by a full FFT magnitude spectrum
(`_fft`, iterative radix-2; `_magnitude_spectrum`, scale `|X|/n`, so an amplitude-A sine on
an exact bin reads `A/4` under the Hann window — verified: a 2153.3 Hz tone reads 0.2 at
its bin, ~1.5e-17 at 9 kHz).

### 4.2 Rule v2: wall measured at the −60 dB crossing — FAILED on dark masters

Rule: `likely_lossy` = no content above 8 kHz, **or** `rolloff_hz` (first −60 crossing)
≤ 20900 **and** wall between [cutoff−700,−300] and [cutoff+300,+700] ≤ −25 dB.

Field run #1 (`dev/spectral-validation/validate_spectral.py`, 4 windows):

| result | detail |
|---|---|
| FAKE | 2/3 fired — `05 - Basin` missed, wall −23.8 (just inside −25) |
| REAL triad | all passed |
| FLAGGED (SEW/VSC/NOVO) | **all missed** — walls −0.5 … −23.1 |
| controls | all passed (CC `Pale Flesh` closest at −24.4) |

**Root cause** (`dump_spectra.py`): on dark material the −60 dB crossing lands *below* the
real codec cutoff. Sewerslvt `01` crosses −60 at ~14.9 kHz (a hole in the music) while the
band only truly ends at ~20 kHz. Measuring the wall at the wrong place sees a partial
descent, not the cliff. The crossing is useless as a cliff anchor on dark masters.

### 4.3 The pivot: the steepest-drop "edge"

`edge_survey.py` measured, per file, the −60 crossing (`e60`) and the maximum drop over
600 Hz / 1000 Hz (`e600`/`e1000` location, `d600`/`d1000` depth) on the smoothed median
(16 windows). Decisive split:

| group | e600 | d600 |
|---|---|---|
| FAKE (MP3→FLAC) | 19757–20069 | 21.5–48.9 |
| REAL flac | scattered 8032–21447 | 5.0–11.2 |
| REAL mp3 (sensitivity ref) | 19703–20015 (mostly) | 30.2–47.8 (but `01 - Shoots` 5.7, `03 - Bones` 9.9 — quiet tracks, see §6) |

The edge detector finds the codec wall even when the plateau sits at −70..−80 dB relative
— i.e. exactly what the −60-crossing approach could not. **This is the core insight the
final rule builds on.**

### 4.4 Parameter sweep — how the thresholds were chosen

`threshold_sweep.py` recomputed, per file, for spans 400–1200 Hz at window counts 4/8/16:
the max-drop location `h{span}`, depth `d{span}`, and band wall `w{span}` (plateau/floor,
same geometry as §4.2 but centred on the edge). `score_sweep.py` then swept location
limits (20500/20700/20900/21100) × thresholds, scoring detections vs false fires.

Findings that shaped the lock-in:

- **Band wall beats depth.** Wall (`w600`) scored 36/38 without a floor gate; depth
  (`d600`) topped out at 36/38 with span 1200 but with the same single false fire — the
  wall keeps detection while being less sensitive to how far the transition runs.
- **16 windows are required.** wc=4: 32/38 with 4 false fires (EDEN06/08, PORTER06/11);
  wc=8: 34/38 with 2 (EDEN06, PORTER06); wc=16: 36/38 with 1. The median converges.
- **Location gate at 20.7 kHz is doing real work.** Edges above it include genuinely deep
  walls that are master tails, not codecs: PORTER 02/03/11 (walls −27.9..−32.7 at
  21.36–21.45 kHz), NOVOH (walls to −28.3 at 20.9–21.4 kHz), CC 04/01 (−16.4/−15.5 at
  21.1–21.4 kHz), AF 01/06 (−23.5/−19.9 at 21.1 kHz / 20.887 kHz). At loc ≤ 20900, AF 04
  `Power Out` and 08 `Haiti` start false-firing too; at ≤ 20700 they are excluded. MP3/AAC
  cannot cut above ~20.6 kHz, so > 20700 is safe to call genuine.
- **Span 600 is the sweet spot.** Wider spans dilute genuine codec walls (span 700 drops
  to 30/38, span 800 to 28/38, and pulls FAKE Basin/renascence/Spill under threshold).

### 4.5 Floor-level gating — REJECTED

Extra condition: the absolute floor after the cliff must sit ≤ −65/−70/−75 dB relative.
Numbers: at −70 it removes the PORTER06 false fire but **kills bright fakes** — FAKE
`01 - Shoots` (floor band ≈ −55 because its edge sits at the top of its passband) and
`08 - Innards`, plus VSC `02 - Love You Like I Do`. At −65 it adds an EDEN06 false fire.
Net worse than the three-parameter rule it would replace; abandoned.

### 4.6 "Nothing comes back past the cliff" gate — ADDED

While validating the sweep on synthetic tones a bug surfaced: `_shape_from_db` found a
cliff at the *gap* between two tones (19 kHz and 21 kHz content with a deep hollow
between) — the steepest drop by a mile, though the band demonstrably continues above it.
Real codec cuts never restart. Fix (in `_shape_from_db`): after the edge, everything up to
the ceiling must stay below `_ROLLOFF_DB`, else `wall_hz = 0 / wall_db = None` (no cliff).
This is what makes the unit-test suite honest (a two-tone "full band" window no longer
reads lossy) and matches reality: the post-cliff floor of every genuine codec file sits
−75…−100 dB, far below the −60 gate.

### 4.7 Lock-in

Rule as shipped:

```
likely_lossy = (nothing above 8 kHz)
            or (steepest 600 Hz step at edge ≤ 20700
                and its band wall ≤ −15.5 dB
                and nothing ≥ −60 dB returns between edge+1100 and the ceiling)
```

`rolloff_hz` (the −60 crossing) is now **reporting only**; the verdict is the edge+wall.
`matching_windows` = how many usable windows are independently band-limited (own
`rolloff_hz` ≤ 20900), for the "M of W windows agree" caveat in the message.

---

## 5. Results on the final rule (16 windows, actual `spectral_facts`)

Re-run end-to-end via `dev/spectral-validation/verify_engine.py`:

| group | fire | note |
|---|---|---|
| FAKE | **9/9** | all edges 19.8–20.1 kHz |
| SEW | **8/9** | miss `01 - Love Is a Mighty Big Word` |
| VSC | **10/10** | darkest corpus walls −16.7…−42.0 |
| NOVOB | **9/10** | miss `06 - 13494` |
| NOVOH | 0/11 | all edges > 20.7 kHz → genuine-looking ends |
| REAL | 0/9 | shallowest walls ≤ −5.3 |
| CC | 0/12 | deepest valid-edge wall −16.4 but at 21.1 kHz |
| AF | 0/10 | deepest −23.5 but at 21.1 kHz |
| EDEN | 0/13 | `06 - lost__found` just misses at −14.8 |
| PORTER | **1/14** | the single false fire |

**Score: 36/38 known-bad detected, 1/48 known-good flagged, 0/11 unsure, full-band 44.1
kHz never fires.**

### The one false fire: PORTER `06 - do-re-mi-fa-so-la-ti-do`

Edge 19197 Hz, flat floor −80 dB for 1.5 kHz after a ~700 Hz transition. This is
indistinguishable from a low-bitrate codec cut at the file level — its own master has a
filter with exactly a codec's shape (or the track genuinely is lossy-sourced; the album's
other deep walls sit at 21.4 kHz where no codec reaches). Accepted: the tool cannot see
the difference, and the message says so ("heuristic, not proof").

### The two misses, why

- SEW `01` — spectrum wanders −60…−93 above 17 kHz; its steepest drop is a *gap* with a
  return, and the nothing-above gate plus a wall of +1.2 dB neutralize it. The album's
  other 8 files fire; the flag's "20 kHz" claim is probably from one of those.
- NOVOB `06 - 13494` — legitimately borderline: wall −13.4 vs threshold −15.5. Adjacent
  tracks fire at −25.4…−31.0. Not worth loosening the threshold; it is the closest miss.

---

## 6. Accepted blind spots (heuristic limits)

- **Dark/quiet masters can dodge detection.** The real MP3s `01 - Shoots` (d600 5.7) and
  `03 - Bones` (d600 9.9) of the same album would not be caught — an MP3 from them
  transcoded to FLAC would read "not measurable" or "shallow". Nothing to do; this is the
  floor of the physics.
- **A steep master-side filter can false-fire** (PORTER 06). WARNING + caveat is the
  agreed mitigation; never an ERROR.
- **Unmeasurable ≠ clean**: ffmpeg absent, shorter than a window, or < 2 loud windows
  returns `None` and the report says *not measurable*.
- **Spectral analysis is capped at 22.05 kHz** (resampled to 44.1 kHz); on a 96 kHz file
  the note says so — content 22–48 kHz is simply not examined.

---

## 7. Rejected ideas — do not resurrect

- Goertzel fixed-probe sampling (§4.1).
- Cliff measurement anchored to the −60 dB crossing (§4.2) — fails dark masters.
- Absolute floor-level gating after the cliff (§4.5) — costs bright fakes.
- Cliff spans > 600 Hz (§4.4) — dilutes real codec walls.
- Window counts < 16 (§4.4) — unstable medians, 2–4 false fires.
- Location limits > 20.7 kHz (§4.4) — pulls AF/EDEN genuine ends in.
- (Earlier, pre-FFT era) frame-rate line at 38.3 Hz and HF-flicker metrics — not
  persistable through re-encode; never built.

---

## 8. Reusable harness (`dev/spectral-validation/`)

All scripts run `python3` (stdlib), take the corpus paths in §2, and were used to produce
the tables above. `sweep.json` (the 319-row raw sweep) is kept here too.

| script | what it does |
|---|---|
| `threshold_sweep.py` | recompute span/location/wall metrics for the whole corpus at wc 4/8/16 → `sweep.json` |
| `score_sweep.py` | score candidate rules off `sweep.json` (detections / false fires / unsure) |
| `focus_configs.py` | per-file fire/no-fire grid around the winning configs |
| `verify_engine.py` | end-to-end: run the *actual* `spectral_facts`/`likely_lossy` per file (16 windows) — this is the number that counts |
| `validate_spectral.py` | the original 4-window wall-at-crossing run that failed (§4.2) |
| `dump_spectra.py` | median dB spectrum (Hz → dB) for one file |
| `edge_survey.py` | e60/e600/d600/d1000 per file |
| `edge_zoom.py` | fine-grained ℀–line profile around a file's edge |

**Re-running the lock-in test:** `python3 dev/spectral-validation/verify_engine.py` →
expect `detected 36/38, false 1/48, novoh 0/11`. If the engine's thresholds or windows
ever change, re-run that before trusting anything else.

---

## 9. Source-cutoff hints in the warning (`_source_hint`)

Published codec cutoff tables (SoniqTools, "how to tell if flac is real"):

| cutoff | hint |
|---|---|
| 0 (nothing ≥ 8 kHz) | very low-bitrate source |
| ≤ 16.5 kHz | usual signature of 128 kbps MP3 / low-bitrate stream |
| ≤ 19.5 kHz | 192–256 kbps MP3 or AAC |
| else (≤ ~20.6) | 320 kbps MP3 or good AAC |

---

## 10. What is left (cut work for the next session)

1. **GUI spectrogram viewer** (`albuman/flaccheck_gui.py`): a **Spectrogram…** button →
   `_show_spectrogram` Toplevel rendering `render_spectrogram()`'s PNG via
   `tk.PhotoImage`, a green 20.9 kHz mark line, run in the existing worker/`_busy`
   convention, and the new `Toplevel` ref added to `_dispose` teardown. `render_spectrogram`
   itself is implemented (720×360, log 30–22050 Hz, 45 s middle-of-track span, 90 dB
   range, batched 64 columns/ffmpeg spawn, pure-`zlib` PNG, green mark row).
2. **Tests**: unit tests for `_fft`/`_magnitude_spectrum`/`_max_hold` invariants; a PNG
   round-trip for `_encode_png`; `render_spectrogram` returns bytes / silent columns on
   decode failure; and ffmpeg-gated field tests (brickwall vs gradual vs full-band FLAC
   synthesized in `tests/support.py`, plus an MP3→FLAC transcode fixture) asserting the
   `likely_lossy` classification. Note the quick noise-detector note is appended to
   `tests/test_flaccheck.py`, gated like the existing ffmpeg class there.
3. **Docs**: ARCHITECTURE.md paragraph on the spectrogram picture; README.md/`main.py`
   `--deep` wording mentioning the picture and the heuristic tables of §5.
4. **Verify**: `python3 -m unittest tests.test_flaccheck -q` (40 green), then the full
   suite (`python3 -m unittest discover -s tests -t . -q`), then
   `verify_engine.py` at §8.

Known-good current numbers to protect: 36/38 · 1/48 · 0/11 · full-band never · 40/40 unit.

---

## 11. Port errata (2026-11) — the Electron port shipped the rule broken

The header claim that "the rule is unchanged and lives on in this port" was **false
until 2026-11**. The JS port (`src/backend/flaccheck.js`) had inverted the wall
subtraction: `wall_db` came out **positive** for a cliff while the verdict compared it
against −15.5, so the edge+wall path could never fire — only the `rolloff == 0` path
survived. The in-tree ground-truth corpus (`context/`: 9 MP3→FLAC fakes + their WAV
transcodes, 9 genuine FLACs, 9 real MP3s of the same album) proved it: **0/9 fakes
fired**. BACKEND.md §9.4 carried the same ambiguity ("plateau minus floor" next to
"wall_db ≤ −15.5"), which is likely where the port inherited the bug.

Fixes, all re-validated on the `context/` corpus:

| fix | detail |
|---|---|
| wall sign | `wall_db` is now floor − plateau (negative for a cliff), matching §4.7 and BACKEND.md §9.4 |
| `matching_windows` | counted windows the quiet gate had dropped — could exceed `windows` ("11 of 6 agree"); now survivors only, as BACKEND.md always specified |
| notch gate bound | scanned to 22050 Hz instead of the documented 21900 ceiling; aligned to `_CEILING_HZ` |
| dead code | removed the unused, broken `fftMag` left over from the port |

Post-fix numbers on the `context/` corpus (16 windows, `node dev/spectral-validation/verify.js`):

| group | result |
|---|---|
| FAKE flac | **9/9 fire** — edges 19.75–20.06 kHz, walls −18.5…−38.4 dB |
| FAKE wav | 8/9 — `05 - Basin.wav` misses at wall −15.2 vs −15.5: its edge lands ~80 Hz lower than its FLAC twin's and the floor band catches the peak-hold shelf right after the cliff. Same class of accepted borderline miss as NOVOB `06` (§5); not worth loosening the threshold for. |
| REAL flac | **0/9** false fires |
| REAL mp3 (sensitivity ref) | 9/9 fire — including `01 - Shoots` and `03 - Bones`, which §6 had counted as blind-spot material at 4-window depth; at 16 windows they read −32.0/−27.8 dB walls |

New blind spot found while testing synthetics: a lossy transcode of **unmaskable
broadband noise** (white noise @ 128 kbps MP3) keeps a quantization-noise shelf around
−35 dB above its cut; the airtight gate reads the shelf as "content returns" and the
file passes. Pink-noise transcodes (closer to music) fire normally at 128 and 320 kbps.
Do **not** weaken the airtight gate for this — it is what kills the classic false
positives (§4.6).

### 11.1 Alternative methodologies — tested and rejected as replacements

Two candidate replacements for the edge+wall rule were prototyped against the
`context/` corpus in 2026-11; both were rejected on evidence, which is itself the
argument for keeping the edge+wall rule as the active system:

- **Inter-channel HF coherence** (joint/intensity stereo collapses stereo structure
  at HF; level-independent, so attractive for dark masters). Measured L/R spectral
  coherence in 8–14k / 14–19k / 19–21.9k: fake ≈ genuine ≈ source MP3 per track
  (e.g. 0.780 / 0.791 / 0.780). 320 kbps joint-stereo LAME codes the side channel
  properly — there is no intensity-stereo collapse to find. It would only fire on
  low-bitrate sources, the easy case the wall test already catches.
- **Re-encode stability** (double-compression detection: a file that already went
  through MP3 changes less when re-encoded through the same codec). Below-cutoff
  distances after a 320k re-encode: fakes 0.33–0.83 dB vs reals 0.34–1.25 dB —
  overlapping distributions; the idempotence effect is too weak. The only separating
  metric (19–21.9k after re-encode: fakes 1.2–5.4 vs reals 12.4–26.6) is just the
  cutoff test in disguise, at three extra encodes per file.

### 11.2 Album-context corroboration — added as a fallback layer

The two failure classes §5 accepted are album-solvable, and a deep scan already
computes the needed facts, so `annotate_album_context` (BACKEND.md §9.4) was added as
an annotation-only layer — it never creates or raises a finding:

- a firing track with firing mates gains "N of M tracks in this folder show the same
  shape" (corroboration);
- a **lone cliff** whose every mate runs full-band gains "the only cliff in this
  folder — the other tracks' bands extend past X kHz, so a master-side filter can
  produce this same shape" — the PORTER 06 class, now explained instead of bare;
- a **borderline non-firing track** among firing mates gains a note ("worth a manual
  look") — the NOVOB 06 class, now surfaced instead of silent;
- an unmeasurable track among firing mates gains the same note — the SEW 01 class.

Harness for this port: `dev/spectral-validation/verify.js` (end-to-end corpus score)
and `dump.js` (smoothed-median spectrum around a boundary file). Unit guard:
`test/flaccheck-spectral.test.js` — FFT invariants (exact-bin sine reads A/4,
leakage < 1e-9, DC = windowed mean), album-context rules, synthetic field tests
(full-band and gradual-slope must pass; 128/320 kbps MP3 transcodes must fire), and
corpus smoke tests including a `check_paths` corroboration pass. The sign regression
is asserted directly (`wall_db < 0` on a known fake).

Flagged, unverifiable without the Python-era corpus: §5's "1/48 known-good flagged"
does not match §2's 58 must-pass files (9 + 12 + 10 + 13 + 14); CASE_STUDY's "42/42
unit suite" contradicts §10's "40 green". And the methodology's main weakness stands:
every threshold was fitted on the same 116 files it was scored on — no holdout — which
is why "do not re-tune casually" remains the right instruction.