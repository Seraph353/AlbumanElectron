# Case study — telling a real FLAC from a lossy one by the shape of its spectrum

> Historical research record from the original Python implementation. The
> heuristic lives on in this port (`src/backend/flaccheck.js`) — but the port
> shipped it broken until 2026-11 (an inverted wall sign meant the verdict
> could never fire); see the errata note below and SPECTRAL_RESEARCH.md §11.
> Corpus and harness paths below refer to the Python-era repository, not
> this tree.

A narrative write-up of the work recorded in `SPECTRAL_RESEARCH.md`: the problem, the
failed first solution, the pivot, and what the numbers teach. Written for whoever picks
this up next — including future agents who will not have read this session's messages.
Where the repo has since drifted (parallel work on lyrics/art bulk actions by another
agent), the spectral engine itself is unchanged and the numbers below were re-verified
against the code as it stands today.

**Status: rule shipped, validated, and locked.** Detection **36/38** known-bad files,
false-fire **1/48** known-good files, **0/11** on an ambiguous "unsure" album, full-band
44.1 kHz masters never fire, and the heuristic's own unit suite is 42/42 green.

> **Port errata (2026-11):** the numbers above describe the Python engine. The
> Electron port shipped the rule broken — an inverted wall subtraction made
> `wall_db` positive, so the edge+wall verdict could never fire (0/9 on the
> MP3→FLAC fakes in `context/`). Found and fixed in a 2026-11 review, along with
> a `matching_windows` overcount and a notch-gate bound drift; re-validated on
> the in-tree corpus at **9/9 fake FLAC, 8/9 fake WAV (one −15.2 dB borderline),
> 0/9 genuine false-fires**, with all 9 real MP3s firing as a sensitivity
> reference. Two candidate replacement methodologies (inter-channel HF
> coherence, re-encode stability) were prototyped and rejected on evidence —
> see SPECTRAL_RESEARCH.md §11.1. An **album-context corroboration layer** was
> added as a fallback (§11.2): it rewords lone-cliff warnings and notes
> borderline tracks among firing mates, resolving the PORTER 06 / NOVOB 06
> failure classes accepted in §4–5 without ever creating a finding on its own.
> The guard that would have caught the port bug is
> `test/flaccheck-spectral.test.js`.

---

## 1. The problem

Albuman audits a FLAC library. One of the real-world rot it must catch is the **MP3 → FLAC
transcode**: a perfectly legal re-encode in which the *container* is lossless but the
*music* is not. No header, checksum, or decoder complaint exposes it. The only lasting
trace of the crime is in the spectrum — a lossy codec discards everything above its cutoff
frequency, and that hole survives every subsequent re-encode.

So `--deep` was born: decode a few windows, look at the shape of the band, and raise a
caveated WARNING when the shape is "a codec's doing" rather than "a master's doing".

Constraints that shaped everything that follows:

- **Stdlib only** in the engine — no numpy, so the FFT is hand-rolled pure Python.
- **WARNING, never ERROR** — a heuristic cannot be a verdict, and the message must say so.
- **Never guess.** If the audio is too quiet, too short, or ffmpeg is missing, report
  "not measurable", not a fabricated number.
- **Per-file evidence only.** No album cross-referencing, no streaming the whole track.
- **Fast enough to batch.** 16 × 4096-point FFTs ≈ 1.2 s/file is fine for an opt-in flag.

## 2. The trap: dark masters

The naive detector is "does the music stop ringing suspiciously low?" For a 44.1 kHz
master, a codec's cutoff lands at ~16–20.6 kHz. A genuine master should still carry energy
near 21 kHz. But *"near 21 kHz"* is a level question, and level is exactly what dark
masters do not do. A breakcore or ambient record mastered very quietly has its 1–4 kHz
band at, say, −40 dBFS and everything above that is a whisper. Point-wise level thresholds
read that whisper as "already cut" — and they read it **before** the real cutoff, wherever
the music happens to have a hole.

## 3. What we tried, and what each attempt taught

### 3.1 First hypothesis: a wall at the −60 dB crossing — failed in the field

Rule (v2): measure the −60 dB crossing ("the band ends here"), require it ≤ 20.9 kHz,
then measure a "wall" — how much the band falls between 300–700 Hz below that point and
300–700 Hz above it — and require ≤ −25 dB.

It sailed through synthetic tests. The field validated it: **every flagged album missed.**
Measured walls on the known-bad corpus were −0.5 … −23.1 dB against a −25 threshold; one
fake file (`Basin`) squeaked in at −23.8 but its neighbour was fine. The known-good files
did pass — which is precisely why it passed muster until it met real audio.

**Lesson: synthetic spectra are truth; real spectra are noise. The heuristic had never
seen a dark master until it met one, and it quietly failed on every one of them.**

### 3.2 Root cause: the crossing lies below the true cutoff

Full-spectrum dumps of the failures showed it immediately. Sewerslvt `01` crosses −60 dB at
~14.9 kHz — there is a hole in the music there. The band does not actually end until
~20 kHz, where the *codec* wall is. Measuring around the crossing measures a partial
descent, not the cliff. The crossing frequency is a poor anchor on dark material.

**Lesson: don't anchor on a point estimate of a noisy curve. Anchor on the *shape* — the
steepest transition — which exists wherever the master's loudness happened to be.**

### 3.3 Pivot: the steepest 600 Hz step ("the edge")

Instead of "where does it cross −60", ask "where is the sharpest fall over the last stretch
of the band" — a codec empties out within a few hundred hertz; a master's rolloff keeps
sliding. An early survey over the corpus split fakes from real files cleanly:

| group | steepest-drop location | 600 Hz drop depth |
|---|---|---|
| MP3→FLAC fakes | 19.8–20.1 kHz | 21.5–48.9 dB |
| genuine FLACs | scattered (8.0–21.4 kHz) | 5.0–11.2 dB |
| genuine MP3s (sensitivity ref) | ≈19.7–20.0 kHz | mostly 30–48 dB |

The edge test found the codec wall even when the plateau sat 70–80 dB below the reference —
exactly what the crossing-based rule could not do.

### 3.4 The parameter sweep

A 116-file corpus was fixed first (9 known-fake, 29 flagged, 11 unsure, 58 known-good)
with the genuine/lossy *same-album* triad as ground truth for the fakes. Then a grid
sweep fitted the free parameters: cliff span 400–1200 Hz, location limits
20.5/20.7/20.9/21.1 kHz, and three metric styles (raw drop depth, plateau-vs-floor "wall",
wall plus an absolute floor gate), at window counts 4/8/16.

Decisive findings:

- **The band wall beats raw drop depth** and the **16-window median is necessary** — at
  4 windows the detector was unstable (32/38 with 4 false fires); at 16 it converged to
  36/38 with 1.
- **A 600 Hz span is the sweet spot**; wider spans (700–1200 Hz) diluted genuine codec
  walls back below threshold (30/38, 28/38).
- **The location gate at 20.7 kHz does real work**: master tails with *deep* walls exist
  very close to Nyquist (Porter at 21.4 kHz, −32 dB wall; Arcade Fire at 21.1 kHz, −23 dB),
  and no lossy codec cuts above ~20.6 kHz. Those are genuine, and the gate keeps them out.
- **An absolute floor gate was tried and rejected**: requiring the post-cliff floor to sit
  at ≤ −65/−70 dB removed the one false fire but *cost bright fakes* (their floors sit
  around −55). Net worse; abandoned.

### 3.5 A synthetic-tone bug that taught a physical invariant

While validating, a two-tone spectrum exposed a flaw: content at 19 kHz and 21 kHz with a
deep hollow between them produced the "steepest drop in the corpus" — a phantom cliff, of
course, since the band visibly continues above it. Real codec cuts never restart; a
mid-band gap with energy above it is a notch in the music, not a codec signature.

The fix became the most physically principled part of the rule: **nothing audible may come
back past the cliff, all the way to the ceiling.** Every genuine codec file's post-cliff
floor sat at −75…−100 dB, far beyond the −60 gate. This single invariant is what makes
the detector refuse the classic false positives (notches, verse-drop quiet passages,
filters with shoulders) without any extra parameter.

### 3.6 The locked rule

```
likely_lossy = (nothing audible above 8 kHz)
            or (steepest 600 Hz step sits at ≤ 20.7 kHz
                and its plateau-to-floor wall ≥ 15.5 dB  (wall_db ≤ −15.5)
                and nothing ≥ −60 dB returns between the cliff and 21.9 kHz)
```

The −60 crossing survives only as a reported `rolloff_hz` for the human message; the
verdict is the edge + wall + airtight gate. `matching_windows` (windows independently
band-limited) supplies the "M of W windows agree" caveat in the wording.

## 4. Evidence

Final end-to-end numbers, produced by running the actual shipped function over all 116
files (16 windows) — **the checkbox that must survive any future threshold change:**

| group | fire | note |
|---|---|---|
| FAKE (MP3→FLAC) | 9/9 | edges 19.8–20.1 kHz |
| Sewerslvt / VSC / Novo-Birthplace | 36/38 | misses: SEW `01` (gap-wandering spectrum), NOVOB `06` (wall −13.4, adjacent tracks −25.4…−31.0) |
| Novo-Heiress (empty flag files) | 0/11 | all edges ≥ 20.9 kHz → genuine-looking |
| Genuine + 4 control albums | 1/48 | the single false fire below |
| Full-band 44.1 kHz masters | never | by construction |

**The one false fire** — Porter `06 - do-re-mi-fa-so-la-ti-do` — has a 19.2 kHz filter
whose shape (≈700 Hz transition into a flat −80 dB floor) is *indistinguishable from a
low-bitrate codec cut at the file level*. Its album-mates' deep walls sit at 21.4 kHz where
no codec reaches, which is why 13/14 of the rest pass. The heuristic cannot see the
difference and says so in the message ("heuristic, not proof").

## 5. Lessons that generalise past this project

1. **Build the ground-truth corpus before the detector.** The whole arc — a rule that
   looked great, died in the field, then got fixed — was only possible because fakes,
   flagged, genuine, and control albums were fixed up front.
2. **Point thresholds on noisy signals mislead; relative geometry survives.** "Switched
   relative to its own 1–4 kHz reference", "plateau vs floor", "step ≤ N Hz wide" are
   comparisons; "crosses −60 dB" is an absolute verdict on a moving target.
3. **The median across windows, not the loudest, not any single one.** One odd window
   must not decide a file's fate; quiet windows are gated relative to the loudest.
4. **Peak-hold smoothing is not optional.** Music is a comb of tones; without it the
   detector measures the gaps between notes, not the band.
5. **Physical invariants beat clever features.** "A codec cut never restarts" eliminated
   an entire class of false positives for free. Reach for invariants before metrics.
6. **Sweep globally, then re-check narrowly.** Fit on aggregate scores, then verify every
   boundary file by hand — the outliers (PORT, AF, EDEN, PORTER `06`) are where the
   meaningful decisions hide.
7. **A heuristic must say it's a heuristic.** WARNING + caveat + "go back to a lossless
   rip" advice; never an ERROR, never silence-as-clean (missing measurement = "not
   measurable").
8. **Record the dead ends for the next person.** The rejected paths (crossing-anchored
   wall, floor gates, and the number of dead configurations swept) are the hard-won part.

## 6. Where this landed in the product

- `albuman/flaccheck.py` — `SpectralFacts` / `spectral_facts()` / `_judge_spectral()` /
  `_source_hint()` (≤16.5 kHz → 128 kbps, ≤19.5 → 192–256 kbps, else → 320/AAC, per
  published codec cutoff tables). `--deep` runs 16 windows ≈ 1.2 s/file.
- A bonus `render_spectrogram()` (pure-`zlib` PNG, 720×360, log-frequency axis, a 45 s
  middle-of-track span) is implemented, with a non-blocking **Spectrogram...** button in the
  checker window. The picture is evidence for investigating a warning, not a second verdict.

## 7. Artifacts

- `SPECTRAL_RESEARCH.md` — raw receipts: corpus inventory, every attempt with its numbers,
  the exact constants, reproducibility runbook.
- `dev/spectral-validation/` — the harness (sweep + scorer + end-to-end verify + dumps).
  **Re-run `python3 dev/spectral-validation/verify_engine.py` and expect
  `detected 36/38, false 1/48, novoh 0/11`** before ever trusting a threshold change again.
- The unit suite guarding the maths: `tests/test_flaccheck.py` (currently 42 tests, green).

*Final word: repo was mid-flight when this was written — the flaccheck engine and its
tests are self-contained and unchanged; surrounding modules were being modified in
parallel for lyrics/art bulk actions.*