# G4: fingerprint pilot results (2026-12-10)

**Status: both arms ran; neither passes every gate as written. Waiting for your decision.**

- Prompt `fingerprint-v2`, Haiku 5.5 through the Batches API.
- 150 videos per arm; max_tokens 64,000; at most 3 attempts per video.
- Runs `il-fp-pilot-low-v2` and `il-fp-pilot-med-v2`.
- Aggregate figures only. Answers are in the `il_` tables. Reports are in the gitignored
  `scripts/identity-linking/out/g4/` (`<run>.report.json`, `score.json`).
- Every figure below is from the collect log, `score.py` or read-only SQL run in this session.

## Cost

| Run | Requests (incl. retries) | Cost |
|---|---|---|
| `il-fp-pilot-low-v2` | 189 (150 + 25 + 14) | $0.1923 |
| `il-fp-pilot-med-v2` | 176 (150 + 17 + 9) | $0.2967 |
| v1 (refused by the API, schema) | 300 | $0.0000 |
| **G4 total** | | **$0.4890** of the $5.60 cap |

**Project spend: $0.5123 of $40.**

## Pilot gates (PLAN.md §10)

| Gate | Low | Medium |
|---|---|---|
| No answer cut off at 64k | **pass**: 0 cut off. Output per response: mean 1,938, p95 3,964, max 9,953 | **fail**: 1 cut off at 64,000. Mean 4,592, p95 9,661 |
| At least 95% of quotes exact or tolerant | **fail**: 91.9% (2,059 exact, 50 tolerant, 108 outside span, 79 failed) | **fail, just under**: 94.97% (2,337 / 43 / 81 / 45) |
| Main experiencer agrees with S2 on the 98 | 91 of 98 agree | 92 of 98 agree |
| Narrated readings agree with S2 | 0 disagree | 0 disagree |
| Blind marker, 50 fingerprints, at least 45 good | not yet marked | not yet marked |

**Main experiencer vs S2.** A video agrees when:
- the answer marks a main experiencer;
- that person is labelled `own`;
- at least half of S2's experiencer text lies inside their span.

The median coverage is 99.7%.

| Disagreements | Low | Medium |
|---|---|---|
| Span disagrees | 3 | 4 |
| Main labelled `mention` | 2 | 1 |
| No main marked | 1 | 0 |
| Start quote not placed | 1 | 0 |
| No answer (the cut-off one) | 0 | 1 |

The plan sets no numeric bar for this gate.

**Narrated readings.** S2 excluded narrated readings before S3, so this sample can only show false "reading"
labels, not missed ones.

## Where the quotes fail

| Quote kind | Low: pass share | Medium: pass share |
|---|---|---|
| start | 97.9% | 98.6% |
| distinctive details | 97.7% (8 outside span, 8 failed) | 99.0% |
| who they met | 96.1% | 97.9% |
| facts | 90.3% (37 outside span, 29 failed) | 94.9% |
| identity clues | 78.3% (38 outside span, 21 failed) | 84.6% |
| name | 75.2% | 78.2% |

- **Every outside-span name quote has `name_source = self`:** 19 in the low arm, 18 in medium.
- **Most outside-span evidence quotes are in one-experiencer videos:** 68 of 89 (low) and 50 of 63 (medium).
  In such a video, "outside span" means the text before the start quote.
- **Reading:**
  - The model places the start quote where the **NDE story** begins.
  - People usually say their name, profession and backstory before that point.
  - The tiled span therefore leaves out the introduction, where identity clues and many facts are stated.
  - This is a problem in my span rule, more than misquoting: the NDE-content quotes pass at 96–99%.
- **Not verified:** how many of those outside-span quotes are really the host's words. That needs the
  transcript, read by a person.

## Other results

- **Labels:**

  | | Low | Medium |
  |---|---|---|
  | own | 138 | 136 |
  | reading | 19 | 25 |
  | retelling | 3 | 3 |
  | mention | 32 | 24 |
  | unsure | 2 | 22 |

- **Experiencers per video:**
  - low: 1 in 112 videos, 2 in 32, more than 2 in 5;
  - medium: 1 in 115, 2 in 25, and one video with 20.
- **Retries:**
  - low: 25 then 14, for too many failed quotes or a repeated speaker number;
  - medium: 17 then 9.
  - Answers still over the 20% failed-quote line after 3 attempts: 7 (low) and 4 (medium). They are stored
    as invalid.
- **Names (goal 3):** the main experiencer has a stated name in:

  | Videos | Low | Medium |
  |---|---|---|
  | unnamed (20) | 10 | 11 |
  | first name only (15) | 13 | 14 |

  These names are not yet checked against anything.
- **Projected full run (G5), from the pilot's actual cost per video including retries:**
  - low: about $7.6;
  - medium: about $11.7.

  The pilot videos are longer than the average video (median input 14.4K tokens), so these are upper-side
  figures. Both fit the spend rule.

## Options

1. **Recommended: fix the span rule in the prompt (`fingerprint-v3`).** The start quote becomes the first
   words this person speaks in the video, introduction included. For a reading or retelling, it stays where
   that reading or retelling starts. Then re-run both arms on the same 150.
   - Expected about $0.5.
   - The cap must still cover the first-attempt worst case (every answer at 64k), so it stays at $5.60.
2. **Keep v2 and change only the gate.** Gate on the NDE-content quotes (start, distinctive, met: 96–99%).
   Report identity clues and names separately, and keep their outside-span quotes out as evidence. This
   costs nothing, but it drops many of the identity clues the linking needs.
3. **Check names and identity clues against the whole video** instead of the speaker's span, and accept
   that some will be the host's words. This costs nothing, but it goes against PLAN.md §5.4 ("the host's
   words never count as the experiencer's evidence").

Under every option, the blind check of 50 fingerprints and the blind check of the tolerant placements
(50 low, 43 medium) are still to be marked.
