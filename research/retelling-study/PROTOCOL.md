# Retelling Study: protocol

Version 1.0, approved by the owner on 2026-12-07 and frozen together with `PREREGISTRATION.md`
(§12). Any later change is logged in §13 with the reason.

Frozen at commit: `39b9d9a4f95151ed33d07bfadb3526a28a5025bc` on `2026-12-07`.

---

## 1. The question

Some experiencers in the archive have told their NDE several times, to different interviewers, in
tellings from about 10 minutes to over an hour, sometimes across ten years or more. When the same
person tells it again:

1. **What stays the same, and what changes?** Details are repeated, reworded, dropped, added or
   contradicted.
2. **Is the NDE part of the story more or less stable than the ordinary part?** The ordinary part
   is the medical backstory in the same tellings.
3. **What predicts the changes?** Telling length, years between tellings, interviewer questions,
   and how practised the teller is.
4. **How does the meaning change?** Interpretation, certainty and vocabulary, coded separately
   from the details of the experience.

This is a descriptive study of how experiencers remember and retell. It is not a test of whether
the experiences were real.

## 2. What the study can and cannot claim

Every write-up (book chapter, web page, results report) keeps these limits.

**It can claim:**
- How much of each kind of change occurs, with counts and 95% intervals, and how accurate the AI
  coding was against hand checks.
- Whether NDE details are more, equally or less stable than backstory details from the same people
  in the same interviews.
- How the changes relate to telling length, time between tellings, questioning and rehearsal.
- How these patterns compare with published memory research. The research says all true memories
  change when retold; newly added details are normal; outright contradictions are the clearest
  warning sign of inaccurate recall, but still a weak one (Brewer et al. 1999; Stanley & Benjamin
  2016); and confidence and vividness don't prove accuracy (Talarico & Rubin 2003).

**It cannot claim:**
- That stability proves the experience was real or accurate. Rehearsed accounts, mistaken
  memories and invented stories can all be stable.
- That change proves invention.
- Anything about one named person's honesty. No per-person score is published (§11).
- That the sample stands for all NDErs. People interviewed more than once are a self-selected
  group of practised public tellers, often with books or speaking careers. The study measures
  this, and the write-up says so.
- That it is peer-reviewed. It is hand-checked and fully published, which is a different claim.

Even before the first recorded telling, the story may already have changed (Greyson 2007's own
caveat). The study can only describe change from the first telling it has.

## 3. The frozen snapshot

The database grows every day, so the study runs on a fixed snapshot.

- **Cutoff.** `CUTOFF_TS = 2026-12-07T00:00:00Z`, chosen by the owner on 2026-12-07. The next
  tally re-run with the new questions uses the same cutoff, so every number in the book comes from
  one snapshot. (The tally code has no cutoff filter yet; one must be added before that re-run.)
- **Eligible videos.**
  - `nde_vids.created_at < CUTOFF_TS` (ingested before the cutoff);
  - `nde_analysis.experience_type = 'nde'`;
  - the video has a transcript.
- **What is frozen** (stored once, then never changed):
  1. the video list;
  2. for each video: the person key from `bt_effective_person_map` at the cutoff;
  3. which transcript column was used (punctuated, then cleaned, then raw, the tally pipeline's
     order);
  4. a SHA-256 hash of that exact transcript text;
  5. the upload date, word count, title, channel and description.
- **Where it is stored:**
  - in a new append-only table `rt_snapshot` (see §10 on the migration);
  - as a public manifest, `results/snapshot-manifest.csv`, holding the video ID, a pseudonymous
    person code, the transcript hash, word count and upload date. Anyone can check that a later
    re-run used the same inputs.
- Later ingestion, transcript re-processing and person-matching changes don't affect the study.
  If a hash no longer matches, the code stops.

## 4. Data preparation (code only, no AI spend)

1. **Person grouping.** Use the frozen person keys. Anonymous speakers (`anon:<video>`) are one
   video each, so they are never in the cohort.
2. **Duplicate recordings.** The same interview is sometimes posted on several channels. Two
   videos of one person count as the same recording if their transcripts share at least 50% of
   their 8-word sequences (Jaccard similarity on word 8-grams). This threshold is checked by hand
   on 30 borderline pairs before freezing. Only the earliest upload is kept, and each removal is
   logged.
3. **Language.** The primary analysis is English only. A stop-word-ratio check flags non-English
   transcripts. Flagged ones are listed and excluded, not translated.
4. **Length.** The unit is the experiencer's word count, measured after stage S2 separates the
   speakers. Recorded video duration exists for only about a quarter of videos. A fixed
   words-per-minute rate misplaces about 12% of videos at 15- or 60-minute cutoffs (checked
   2026-12-07 on 1,591 videos with a real duration: median 158 words a minute, middle 80% between
   130 and 189). So length is analysed as a continuous word count, not as "short" or "long"
   categories.
5. **Dates.** Upload date is an upper bound on when the interview was recorded. Stage S1 looks for
   a stated recording date or year in the title, description and opening minutes. Each telling
   gets a date and a confidence (stated, inferred, or upload only). Time analyses are also run on
   tellings with a stated date only.
6. **Teller profile.** For each person, record their total number of tellings in the snapshot, and
   whether a book or speaking career is mentioned (from `experiencer_profiles` and the
   descriptions). This is the rehearsal measure.

## 5. Cohort

- **Eligible.** A person with **at least two distinct tellings of the same NDE event** after the
  steps in §4. Event matching is done in stage S2.
- **Cap per person.** A few people have 20 to 38 videos. So that they don't dominate, at most
  **4 tellings per person** are used: the earliest, the latest, and the two closest to evenly
  spaced between them. The rule is fixed in code with a recorded random seed for ties.
- **Pairs compared.** Consecutive pairs in time order (first to second, second to third, and so
  on). The first-to-last pair is added for anyone with 3 or more tellings, as the longest gap.
- **Expected size.** On 2026-12-07 (before deduplication, language filtering and event matching):
  - 753 people had 2 or more NDE videos;
  - 395 had 3 or more;
  - 123 had videos spread over 5 or more upload years;
  - 20 over 10 or more.

  The final numbers come from the snapshot and go in the report, with a flow diagram showing how
  many were removed at each step and why.

## 6. Coding scheme

The scheme adopts **AI-CONS**, the published scoring method for comparing two tellings of one
memory (Wardell et al. 2025, Behavior Research Methods). Its scoring manual is public at
https://osf.io/msc9n. It is used rather than a new scheme so the results can be compared with
published work.

### 6a. Units

A **detail** is one piece of information, as in the Autobiographical Interview (Levine et al.
2002): an event, place, time, perception, emotion or thought. Every detail carries the verbatim
quote it came from.

### 6b. Segment type for every detail

| Code | Meaning |
|---|---|
| `NDE` | The experience itself, from the first unusual perception to the return |
| `BACKSTORY` | The medical or physical circumstances: the illness or accident, treatment, hospital, people present. **This is the comparison condition.** |
| `AFTER` | Recovery and after-effects |
| `OTHER` | Teaching, opinions, life before the event, and anything else. Extracted but not compared |

### 6c. Who said it, and how it came up

| Code | Meaning |
|---|---|
| `VOLUNTEERED` | The experiencer said it unprompted, or after an open question ("tell us what happened") |
| `SPECIFIC_Q` | It came after a specific or leading question ("was there a tunnel?") |
| `INTERVIEWER` | The interviewer said it (a recap, a suggestion, or an assumption in a question). **Never counted as the experiencer's detail.** |
| `UNCLEAR` | Who said it is uncertain. Reported and excluded from the main analysis |

### 6d. Change codes for each aligned pair (AI-CONS)

| Code | Meaning |
|---|---|
| `CONSISTENT` | Nearly the same detail, in different words or the same |
| `SIMILAR` | Clearly the same detail, but changed in degree ("furious" against "annoyed"). Subtypes: `MORE_SPECIFIC`, `LESS_SPECIFIC`, `OTHER_SHIFT` |
| `CONTRADICTORY` | The two versions cannot both be true |
| `OMITTED` | In the earlier telling, not the later. Only counted when the later telling covered **that part of the story** (§7, stage S4); otherwise it is coded `NOT_COVERED` and left out of the rates |
| `NEW` | In the later telling, not the earlier, under the same coverage rule |
| `OTHER` | Repetitions, self-corrections and asides (AI-CONS "other") |

### 6e. Telling-level codes for meaning

These are coded on their own, so they never count as detail changes.

| Code | Meaning |
|---|---|
| `MEANING` | Statements of what the experience meant or why it happened ("I was sent back to…") |
| `CERTAINTY` | Hedges and certainty markers about the experience ("I think", "I know for a fact") |
| `TEMPLATE_TERM` | Shared community terms such as "life review", "the Light", "the veil", "download", noting whether the term first appears in a later telling |
| `SET_PIECE` | A passage of 12 or more words repeated almost word for word across the person's tellings. This is found by code (matching word sequences), not by AI, and it is the direct measure of rehearsal |

### 6f. Scores

Following AI-CONS, the scores are proportions of all details in a pair, using the Dice
coefficient:

- `consistency = 2 × consistent ÷ (details in telling 1 + details in telling 2)`;
- the same calculation for each other code;
- each is computed separately for the `NDE` and `BACKSTORY` segments, using only details the
  experiencer volunteered (`VOLUNTEERED`). Specific-question details are analysed separately.

## 7. Pipeline

The pipeline reuses the design rules of the book-tally pipeline (`scripts/book-tally/README.md`):

- prompts are versioned files with a SHA-256 hash, never edited in place;
- output must match a JSON schema;
- all calls go through the Message Batches API;
- every raw response is stored in append-only tables;
- every paid run starts with `--estimate --budget-usd <cap>` and needs the owner's yes before
  `--confirm-spend`;
- models are read from environment variables (`RT_MODEL_SEGMENT`, `RT_MODEL_ALIGN`), never written
  into the code, and the exact model version the API reports is recorded per call.

| Stage | Kind | What it does | Check |
|---|---|---|---|
| **S0 Snapshot** | code | Freezes the video list, person keys and transcript hashes (§3) | Hash check at every later stage |
| **S1 Prepare** | code, plus cheap AI for dates | Duplicates, language, cap per person, recording dates (§4, §5) | Duplicate threshold checked by hand on 30 pairs |
| **S2 Segment** | AI, per telling | Marks interviewer and experiencer speech, the segment types (§6b) and which NDE event it is (for people with more than one). Every span starts and ends on a verbatim quote | Code confirms every quote is in the transcript; the owner checks a sample (§8) |
| **S3 Extract** | AI, per telling | Lists the experiencer's details in `NDE` and `BACKSTORY`, each with its quote and how it came up (§6c), plus the telling-level codes (§6e) | Quote check in code; the owner checks a sample |
| **S4 Align** | AI, per pair, stronger model | Given both detail lists and both transcripts, decides for each detail which part of the story it belongs to, whether the other telling covered that part, and the change code (§6d), quoting both sides | Quote check in code; **every** `CONTRADICTORY` goes to the owner; the owner checks a sample of the rest |
| **S5 Text-similarity baseline** | code | Similarity between the `NDE` sections of each pair using a sentence-embedding model, as in Wardell et al. 2025 | Reported next to the S4 results as a cross-check |
| **S6 Hand checks** | owner | Interactive marking pages, like the tally gold set (§8) | — |
| **S7 Analysis** | code | Tables, intervals and charts for the report (§9) | Tests on the calculations |

**Model choice.** The cheap model (the tally's first-pass model) is the default for S2 and S3. A
stronger model is the default for S4, because judging contradictions is the hardest step. The pilot
(§8a) decides: if the cheap model passes the S4 thresholds, it is used.

**Speaker separation is text-only.** The database holds captions, not audio, so who is speaking is
inferred from the text. Videos with more than one experiencer (panels, conferences) are kept only
if S2 can find the target person's speech confidently; otherwise they are excluded and counted.

## 8. Hand checking

The standard is "AI-coded, hand-checked". The owner checks AI output by marking it, not by coding
everything from scratch. Each accuracy figure is reported with its n and a Wilson 95% interval,
like the tally's gold-set reports. For the change codes, the owner classifies **blind**: the page
shows the two quotes and asks for the code, without showing the AI's answer, so the AI's choice
can't sway the mark.

### 8a. Pilot gate (prompts are frozen after this)

- **Pilot cohort.** 36 people from the eligible cohort, chosen at random within three equal
  groups: 2 tellings, 3 to 5 tellings, and 6 or more. The seed is recorded.
- **Marking sample:**
  - S2 segmentation: 60 random spans (is the speaker right? is the segment type right?);
  - S3 details: 100 random details (is the quote real? is the speaker right? is it one detail?);
  - S4 change codes: 150 blind classifications, sampled to cover each code, plus every
    `CONTRADICTORY` in the pilot.
- **Recall check for contradictions.** On 15 random pilot pairs, a second, different model
  independently looks for contradictions the first one missed. The owner rules on every
  disagreement. This estimates how many contradictions the pipeline misses.
- **Pass thresholds** (written down now, before seeing results):
  - S3 quote validity at least 97% (the tally's quote checks are at 98% on 107 hand-checked
    moments, as reported by the owner);
  - speaker attribution at least 90%;
  - S4 agreement with the owner's blind code at least 85% overall, with a Wilson lower bound of
    at least 80%.
- **If the pilot fails.** Revise the prompts as `-v2`, run a fresh pilot sample, and record every
  attempt in §13.
- **Optional second checker.** A second person independently marks 20% of the same sample. Then
  agreement between people (Cohen's kappa) can be reported, not just AI against the owner.
  Recommended if a helper is available. Without one, the report says that one person did the
  checking.

### 8b. Full run

- After the pilot, everyone in the cohort is re-run with the frozen prompts, including the pilot
  people, so every result comes from the same prompts.
- **Every** AI-reported `CONTRADICTORY` goes to the owner. Only contradictions the owner confirms
  are counted. Contradictions are expected to be rare (1.4% of details in Wardell et al.), so this
  is manageable, and it is the category that matters most.
- **A final random audit:** 200 change codes and 100 details, to estimate full-run accuracy. These
  are the figures that get published.

### 8c. What the owner's time will be

The workload is estimated to be similar in size to the tally gold set, in one or two sittings
per gate. The real figure is recorded after the pilot.

## 9. Analysis

The unit is the **person**. A person's pairs are averaged first, so prolific tellers count once.
Intervals are 95% bootstrap intervals, resampling people (2,000 resamples, recorded seed). The
calculations stay simple enough to re-check by hand.

**Confirmatory results.** These are fixed in `PREREGISTRATION.md`. There are only two, to avoid
picking results after the fact.
1. Consistency in `NDE` against `BACKSTORY` (the paired difference within each person).
2. The confirmed contradiction rate in `NDE` against `BACKSTORY`.

**Exploratory results.** Reported as exploratory.
- How the share of each code relates to the length difference between tellings, the years between
  them (with stated-date tellings shown separately), how many tellings the person has, and the
  `SET_PIECE` rehearsal measure.
- `NEW` details after specific questions against volunteered ones.
- Changes over time in `MEANING`, `CERTAINTY` and `TEMPLATE_TERM`.
- The S5 text-similarity scores, and how they relate to the S4 consistency scores.
- A comparison with the published ordinary-memory baseline from Wardell et al. 2025: 33.6%
  consistent and 1.4% contradictory. Their memories were written, about everyday events, two
  weeks old and retold eight weeks apart, so this is a reference point, not a matched control.
- **A sanity check on the existing scores.** The existing AI-generated NDE Scale totals (filled in
  by AI from whole transcripts) are compared within and between people, controlling for transcript
  length. On 2026-12-07, before the snapshot: the typical spread within a person was 2.47 points
  against 3.74 between people. But for the same person, a longer transcript scored somewhat higher
  (correlation 0.20). So this is reported only with the length control, and called an
  "AI-generated transcript score", not an NDE Scale score.

## 10. Build, budget and approvals

- **Code:** `scripts/retelling-study/`, written by the builder agent and reviewed by the reviewer
  agent before anything runs, the same process as book-tally.
- **Migration.** New append-only tables (`rt_snapshot`, `rt_runs`, `rt_prompts`,
  `rt_raw_responses`, `rt_segments`, `rt_details`, `rt_alignments`, `rt_marks`). Staging and
  production share one database, so **the owner applies the migration**. It only adds new tables
  and touches no existing one.
- **Budget.** Precise estimates come from `--estimate` before each paid stage. The rough size, from
  the tally run's actual cost (the Haiku first pass read all 6,054 transcripts in full for $13.37):
  - S2 and S3 read about 2,000 to 2,500 transcripts twice, which is roughly $10 to $15 at the
    first-pass model's batch rates;
  - S4 is about 1,000 to 1,500 pairs on a stronger model, which is the largest cost, likely tens
    of dollars;
  - **A proposed cap of $100 for the whole study**, pilot included, for the owner to approve or
    change.

## 11. Ethics and how results are presented

- Results are published **in aggregate only**. No per-person consistency score, no ranking, and no
  list of who contradicted themselves.
- Examples in the book and on the site are anonymised ("a man interviewed in 2015 and again in
  2023") unless the person has given consent. The book can already quote people by name for what
  they experienced, but it never names someone next to a change or contradiction finding.
- Upload dates and video IDs are public information. The public manifest uses pseudonymous person
  codes, and the code-to-name mapping stays in the database.
- Wording: "changed", "added", "not mentioned". Never "embellished", "inconsistent witness" or
  "credible".

## 12. Freezing and publication

1. **Approve and freeze.** The owner approves `PROTOCOL.md` and `PREREGISTRATION.md`. They are
   committed. That commit hash and date go at the top of both files, before S2 runs on any data.
2. **Run** S0 to S7, in order, with the gates in §8.
3. **Results** go in `results/`:
   - `REPORT.md`: method summary, flow diagram counts, the two confirmatory results, exploratory
     results, accuracy figures with intervals, limitations, and the frozen-plan commit hash;
   - `tables/*.csv` and `snapshot-manifest.csv`;
   - `accuracy.md`: every hand-check figure with n and interval;
   - the prompt files and their hashes.
4. **The book.** A section of the "Why believe three thousand witnesses?" chapter, or a sidebar.
   It reports the findings in plain words and points to the methodology page.
5. **The website.** A "Retelling Study" section on `/research/methodology`, built after the book:
   - what was asked and why;
   - how it was done (snapshot, pipeline, hand checks);
   - the results with their intervals;
   - what it can and cannot show;
   - links to this folder and `results/` on GitHub.

   Labelled "hand-checked, not peer-reviewed". If it is later submitted to a journal, the label
   changes.

## 13. Change log

| Date | Change | Why |
|---|---|---|
| 2026-12-07 | v0.1 drafted | Based on a literature review, two independent AI reviews (see `REVIEW-LOG.md`) and database checks |
| 2026-12-07 | Owner decisions before freezing: (1) `CUTOFF_TS = 2026-12-07T00:00:00Z`, shared with the next tally re-run; (2) budget cap $100 for the whole study, pilot included; (3) `PROTOCOL.md` and `PREREGISTRATION.md` approved as written, confirmatory margins confirmed (C1: −5 points; C2: +1 point); (4) the person-count gap (3,559 by current code against 3,229 in the book outline) is reconciled now, read-only; (5) a second person independently marks 20% of the hand-check samples, so between-person agreement (Cohen's kappa) is reported; (6) models: `RT_MODEL_SEGMENT` = Claude Haiku 5.5 for S2 and S3, `RT_MODEL_ALIGN` = Claude Sonnet 5.5 for S4; the contradiction recall check (§8a) uses the other model; the pilot may still move S4 to Haiku if it passes the thresholds | Owner answers, recorded before any data is touched |
| 2026-12-07 | v1.0 frozen | Owner approval (§12) |
| 2026-12-07 | **After freezing, before any data was touched.** Two eligibility clarifications to §3, decided by the owner: (1) every video from the channel "Life After Life NDE" is excluded (the channel was deleted from YouTube; this matches `scripts/book-tally/job3/book-rollup.ts` and the book's 3,229 people); (2) NDE videos with no accepted person link in `bt_effective_person_map` at the cutoff (55 on 2026-12-07, ingested 2026-11-20 to 2026-12-06) are excluded, not linked or treated as anonymous. Both exclusions are counted as steps in the cohort flow diagram | The person-count reconciliation (`REVIEW-LOG.md`) showed the frozen §3 did not say how to treat either case. No confirmatory prediction, margin or analysis changes |
| 2026-12-07 | **After freezing, before any data was coded.** Owner decisions after the S0 dry-run and S1 preview: (1) the cap of 4 tellings per person (§5) stays for everything confirmatory and for the main cohort. A new **exploratory long-run analysis** is added: everyone with 10 or more tellings after S1 de-duplication and the language check (52 people in the preview) has **all** their tellings coded in S2 and S3, and all consecutive pairs aligned in S4, with the frozen prompts after the pilot. It looks at drift against a stable core across many tellings, which details survive every telling, `SET_PIECE` growth and `TEMPLATE_TERM` use by telling number, and change over time within one person. It is reported as exploratory and never pooled into C1 or C2; (2) the three videos the language check excluded with stop-word ratios of 0.19 to 0.22 (`SO2YU-o9isE`, `U0-6LEiJd7c`, `hRmCDZSwG1Q`) stay excluded, and the 0.30 threshold is confirmed; (3) the duplicate rule is hand-checked on 50 pairs (the 30 nearest the 0.50 Jaccard threshold, plus 20 drawn at random from the 236 same-person pairs with Jaccard below 0.50 but containment of 0.50 or more), marked blind, before S1 is written | §5's reason for the cap (so prolific tellers don't dominate) is already handled by averaging within each person (§9); the cap is kept for cost and for the frozen design. The long-run tellers are the only people who can show change across many tellings |
| 2026-12-07 | **After freezing, before any data was coded.** Duplicate-check round 1 (49 of 50 pairs marked blind by the owner) showed that the frozen rule (Jaccard on word 8-grams ≥ 0.50) agreed with the owner on 51% of pairs (95% CI 37–64%). Owner decisions: (1) a clip cut down from a longer interview is the **same recording**, not a separate telling; (2) a telling must have at least **1,000 transcript words** to enter S1 (shorter videos are excluded and counted in the flow diagram); (3) the 8-gram measure is replaced: duplicates are judged on **longer word sequences (about 30 words)** after **skipping the opening ~500 words** of each transcript, because many channels share the same intro. The exact sequence length, skip length and threshold(s) are chosen by agreement with the owner's blind marks from round 1 and a second round of about 20 pairs, and logged here before S1 is written | The frozen 8-gram rule was no better than chance near its threshold, and channel intros inflate overlap between different recordings |
| 2026-12-07 | **After freezing, before any data was coded.** Duplicate rule chosen after round 2. Round 1 was not used to set the rule: its page showed only each video's opening, where re-uploads and re-edits differ most, and the owner confirmed on listening that pair 26 (marked different) shares the same audio. Round 2 (26 pairs, seed `rt-dupcheck-v2`; 18 from the 20–70% band of ordered coverage among same-person pairs of selected tellings, 2 from 70–80%, 2 from 10–20%, 2 believed-different controls, round-1 pairs 18 and 46) showed aligned matching passages with links to each moment; the owner marked all 26 blind (2 "can't tell": video unavailable). Owner decisions: (1) **the duplicate rule**: two tellings by one person are the **same recording** when, after skipping the first 500 words of each transcript and counting only runs of 5 or more identical words matched in order (difflib SequenceMatcher, autojunk off), the matched words cover **at least 27% of the shorter transcript** **and** the two share **an unbroken run of 50 or more identical words**; the earlier upload is kept. This replaces word 8-gram Jaccard ≥ 0.50. Against the 24 decided round-2 marks a 27% cut-off agreed on 22 (95% CI 74–98%); a 50% cut-off on 13 (35–72%). Owner-marked different pairs had at most 25% coverage and runs of at most 35 words; same pairs at least 29% and (apart from narrated readings) runs of at least 57 words, so the margins are narrow and rest on 24 pairs; (2) the two remaining disagreements (round-2 pairs 13 and 18, a 13-minute video 95% contained in a 29-minute one and a 7-minute "Clip" 97% contained in a 64-minute interview) are cut-downs and count as the **same recording**, as decided for clips after round 1; (3) **narrated readings are excluded**: a video in which someone other than the experiencer reads or narrates their written account is not a telling by that person and leaves the study (flagged in S2, counted in the flow diagram; a person left with fewer than 2 tellings drops out). The second checker's 6 round-2 pairs are still to be marked; between-person agreement is reported when they are | Round 2 tested the boundary with the evidence a marker needs (the same words side by side, and the audio). Under the new rule about 100 of 2,033 same-person pairs of selected tellings are the same recording, all kept by the frozen rule; counting them as separate tellings would inflate consistency |
| 2026-12-07 | **After freezing, before any data was coded.** Two clarifications to the duplicate rule above, after code review: (1) **chains are one recording**: duplicate pairs are grouped transitively (if A is the same recording as B, and B as C, then A, B and C are one recording even when A and C do not match, e.g. two clips cut from different parts of one interview), and only the earliest upload in the group is kept. In the S1 preview, 19 of 311 duplicate groups were such chains; (2) **which words the margins were measured on**: S1 measures on the transcript text with the calibration tokenizer. The coverage figures above were measured that way; the longest-run figures (runs of at most 35 and at least 57 words) and the 95%/97% containment of pairs 13 and 18 were measured on the timestamped caption words shown on the marking page. Re-measured on transcript text, the smallest longest run among pairs the owner marked same (narrated readings apart) is 60 words; all 24 decided round-2 calls are unchanged | Owner decision on chains after review; consistent with the earlier decision that a clip is the same recording as the interview it is cut from. The run margin above 50 words is narrower than first stated |
| 2026-12-07 | **After freezing, before any data was coded.** Owner decisions after the S2–S4 code review: (1) **same-event check**: S4 first judges whether the two tellings describe the same NDE event (yes / no / unclear) and aligns details only when yes; pairs judged no or unclear are excluded from C1/C2, counted in the flow diagram, and a person left with no aligned pair drops out (this enforces §5's "at least two tellings of the same NDE event"); (2) **blinding in S4**: the S4 prompt does not show which part (NDE or BACKSTORY) a detail comes from, nor which telling is earlier or later; tellings are labelled A and B only, and the code keeps part and order; (3) S2 is given the experiencer's display name so it can identify them in panel videos (public videos; no effect on blinding); (4) the exploratory long-run analysis reuses the main run's S2/S3 output for people in both sets and codes only their extra tellings, with the same frozen prompts; (5) **S4 model**: the pilot runs S4 on Claude Haiku 5.5 (`RT_MODEL_ALIGN`), with the §8a recall check on Claude Sonnet 5.5; if Haiku meets every §8a threshold, the full run uses Haiku for S4; if not, the S4 pilot is repeated on Sonnet 5.5 before the full run. Smaller choices recorded here: SIMILAR subtypes describe telling B relative to telling A; reasoning effort `medium` for every stage; AFTER and OTHER details are extracted but not stored or compared (§6b says extracted but not compared; `rt_details` holds NDE and BACKSTORY only); a matched pair counts toward the VOLUNTEERED-only score only when both its details were volunteered; budget: the $100 cap counts every unfinished run at its cap, so runs cannot together exceed it | Code review found §5's same-event condition unenforced and the S4 prompt revealing condition and order; the full run may not fit $100 on Sonnet, so the cheaper model is tested in the pilot |
| 2026-12-07 | **After freezing, before any data was coded.** Implementation rules after the second S2–S4 review: (1) a same-event verdict counts only when its evidence quote from each telling is verified in that telling's experiencer speech; otherwise it is treated as an invalid answer, retried within the run's cap, and if still unverified the pair is excluded and counted as its own flow line; (2) no run may be cleared to spend beyond its recorded cap: a run is submitted only if its worst case, retries included, fits its cap and all caps together fit the $100; (3) in the long-run analysis SET_PIECE is recomputed over each person's full set of tellings; reused S2/S3 rows must come from the same prompt version and model; (4) the §8a recall check uses `RT_MODEL_RECALL`, set explicitly to Claude Sonnet 5.5 | Every reported number must trace to verified text; the budget cap must hold whatever the order of runs |
| 2026-12-08 | **During the S2 pilot, before any S2 output was analysed.** The S2 pilot run (`rt-s2-pilot-20261207`, Haiku 5.5, effort medium, 114 requests, $0.44) ended with 40 complete answers and 74 cut off at the 16,000-token output limit; 58 of the 74 had produced no answer text, because the model's reasoning used the whole allowance (complete answers averaged 7,083 output tokens, of which the visible answer was about 1,100). The 10% retry allowance covered 12 of the 74. Owner decision: (1) **S2's output limit is 64,000 tokens** for every S2 request from now on (pilot repair, full run, long-run mode); model, effort and prompt `segment-v1` are unchanged; (2) **one-time repair of the pilot**: the 74 cut-off requests are re-sent once each at 64,000 inside the same run, through the usual estimate and spend gates, so the 40 complete answers are kept and all 114 tellings sit in one run; a repair that is cut off again is excluded as `truncated_at_cap` and counted in the flow diagram; (3) no higher limit: Haiku 5.5 allows 128,000, but an answer that needs more than 64,000 (four times the longest complete answer) is more likely a loop than careful work. S2 output is mechanical segmentation, not an outcome measure, so this does not touch C1 or C2. | Pilot result; owner answer 2026-12-08 |
| 2026-12-08 | **After the S2 pilot, before any S3 estimate was recorded.** The repaired S2 answers used about 31,800 output tokens on average (almost all hidden reasoning), far above the 7,083 assumed. To avoid the same cut-off in S3, owner decision: **S3's output limit is 64,000 tokens** (was 24,000) for every S3 request; model, effort and prompt `extract-v1` are unchanged. S4 keeps 16,000 for now and will be reviewed with the S4 estimate. S2 pilot result for the record: 114 tellings in, 98 to S3 (3 narrated readings, 2 target not confident, 4 no NDE segment, 4 cut off at 64,000, 3 dropped with their person below two tellings); S2 pilot cost $1.11 ($0.44 first pass, $0.67 repair). | S2 pilot output lengths; owner answer 2026-12-08 |
| 2026-12-08 | **After the S3 pilot, before any S4 estimate was recorded.** S3 pilot (`rt-s3-pilot-20261207`, 98 requests, $0.34): all 98 finished; output averaged 11,100 tokens (95th percentile 22,900, longest 33,100), so the old 24,000 limit would have cut off at least one answer. Owner decision: **S4's output limit is 64,000 tokens** (was 16,000) for the primary run and the recall check; model, effort and prompt `align-v1` unchanged. S2, S3 and S4 runs now record the output model their requests were sized with, so a later change to the cost assumptions cannot alter a recorded run. | S3 pilot output lengths; owner answer 2026-12-08 |
| 2026-12-08 | **Before align-v1 was first stored or sent.** The first S4 estimate was refused by the API (400: an `enum` beside a `type` list in `similar_subtype`). The schema file was corrected in place by deleting that field's `type` line; the allowed values (`MORE_SPECIFIC`, `LESS_SPECIFIC`, `OTHER_SHIFT`, null) and the prompt text are unchanged. An in-place edit is allowed here because `rt_prompts` held no align row and no S4 run existed (checked by query), so no recorded hash changes. A test now refuses that schema shape in every stage. | API error `req_011Chpjvxan2fEL963wRm3EP`; `rt_prompts` and `rt_runs` queries 2026-12-08 |
| 2026-12-08 | **After the S4 pilot, before any outcome was analysed.** S4 pilot (`rt-s4-pilot-20261207`, $0.55): 88 pairs, of which 63 same event, 14 not, 1 unclear and 10 with the same-event evidence unverified. Of those 10, 6 failed only because the experiencer's own words lay in text that no valid S2 segment covered. Valid S2 spans covered a mean of 84.2% of each telling's transcript (median 91.3%, lowest 2.9%); pooled over all 98 tellings, 21.1% of transcript characters lay in no span; and S3 rejected 364 of 5,029 details as outside a segment (299 `quote_outside_segment`, 65 `quote_not_in_experiencer_segment`). The cause is how segments became spans: only fully valid S2 rows counted, each from its start quote to the end of its end quote, although the segment-v1 prompt asks for consecutive segments that tile the transcript (about 595 of 6,400 final-attempt rows are invalid, mostly `end_quote_too_short`, and small gaps remain between an end quote and the next start quote). Owner decision: the **tiled span rule**. A segment runs from its verified start quote to the start of the next segment, and the last one to the end of the normalised transcript; the end quote becomes a recorded check, not the boundary. Which rows start a segment: a valid row, and a row whose only error concerns its end quote (`end_quote_empty`, `end_quote_too_short`, `end_quote_not_found`, `end_quote_before_start`) provided its start offset is at or after S2's own cursor (replayed exactly as S2 kept it: it starts at 0 and moves only on a valid row, to the end of its end quote); an end-error row whose start offset lies before that cursor was found only by S2's out-of-order fallback and starts no segment. If a later valid row starts at or before a preceding end-error row, the valid row wins and the end-error row is dropped. A row whose start quote failed (`start_quote_not_found`, `start_quote_too_short`, `start_quote_out_of_order`) or that has any other error starts no segment, and its text joins the preceding segment, with one exception: when a row that starts no segment has a different speaker from the preceding segment, that segment ends at its own verified end quote (or, if its end quote failed, at the start of that row when known, else at the tiled boundary) and the text up to the next segment start is left out rather than joined to that span. Measured on the 98 S4-pilot tellings (`s3/span-coverage.ts`, read-only): under the tiled rule each transcript is covered on mean 99.1% (median 100.0%, lowest 48.5%), and 1.0% of pooled characters lie in no span; the speaker-change rule cut 31 segments at their own verified end, and in 10 cases (end quote unverified, other-speaker row without a start offset) the segment kept the tiled boundary, so that other speaker's text stays inside it. Text before the first start belongs to no segment. Narrated readings and truncated or segmentation-failed tellings are excluded as before. The rule is recorded per run as `span_rule` (`tiled-v1`; a run with none recorded uses the old rule `valid-quotes-v1`), so earlier runs rebuild unchanged; S4 uses the rule of its upstream S3 run. No S2 re-run (the start quotes are already stored). The S3 and S4 pilots are re-run under new run ids through the usual estimate and spend gates; the old runs are kept. | S4 pilot read-back and coverage measurement 2026-12-08 (`s3/span-coverage.ts`); owner answer 2026-12-08 |
| 2026-12-08 | **After the S3 pilot re-run, before any S4 output on it and before any outcome was analysed.** S3 pilot re-run on the tiled span rule (`rt-s3-pilot-20261207-t`, $0.35, 98 responses, all succeeded): 4,978 details valid and 266 rejected as `quote_outside_segment` (the quote verifies in the transcript but not inside the segment the model named). Of the 266, 175 lie wholly in an adjacent experiencer span of the same segment_type, 31 wholly in a non-adjacent experiencer span of the same type, 28 + 2 wholly in an experiencer span of another type, 29 straddle a boundary of the named span and 1 is elsewhere. Owner decision: the **detail segment rule** `reassign-v1` (legacy `named-v1`, which a run without a recorded rule uses). When a detail's quote is not inside the named segment but verifies in the transcript and lies wholly inside exactly one other span (occurrences of the same words in text that belongs to no span are not counted), the detail is judged against that span as if the model had named it: its segment, its segment_type (including `segment_type_not_compared`) and the origin / speaker check all come from that span. A quote that straddles a boundary, lies in no span or occurs in more than one span stays rejected as before. Only details are affected; telling codes already take the span that holds their quote and set pieces are made by code. The rule is recorded per run as `detail_segment_rule`. The stored raw responses of `-t` are not sent again: a new S3 run, `rt-s3-pilot-20261207-r`, derives its rows from them by re-parsing under the new rule, with no API call and no cost; it records the source run, the rule, the same `span_rule` (`tiled-v1`), the same plan and pilot sample hash, and the model's original segment id of every reassigned detail. S4 on this S3 run is estimated and run through the usual gates; the earlier S3 runs are kept. | S3 re-run read-back 2026-12-08; owner answer 2026-12-08 |
| 2026-12-09 | **Before any pilot mark was made.** How the §8a marking sample is drawn (code: `scripts/retelling-study/s6/build-pilot-marking.ts`; the page, import and scoring code sit beside it). Seeds, recorded in the build and in the `sample_id` of every mark: `rt-mark8a-s2-v1` (60 S2 spans), `rt-mark8a-s3-v1` (100 S3 details), `rt-mark8a-s4-v1` (150 S4 change codes), `rt-mark8a-second-v1` (which 20% of each kind the second checker marks), `rt-mark8a-order-v1` (the order items are shown in); each draw is the lowest sha256 rank of seed and row id, so it does not depend on row order. **S2:** every span (any speaker, any type) of the tellings in the plan of S3 run `rt-s3-pilot-20261207-r`, spans under `tiled-v1`. **S3:** the valid detail rows of that run's final attempt for each telling, whatever the origin; telling-code rows (MEANING, CERTAINTY, TEMPLATE_TERM, SET_PIECE) are not details and are not sampled. **S4 change codes, allocation:** the pool is every valid change-coded row of the final attempt of each pair of `rt-s4-pilot-20261207-r` (primary rows). Each of the seven codes first gets min(its count, 10); the remaining slots up to 150 are shared across the codes in proportion to what is left of each code (largest remainder, ties to the code earlier in the list CONSISTENT, SIMILAR, CONTRADICTORY, OMITTED, NEW, OTHER, NOT_COVERED); within a code the rows are the lowest seeded ranks. The sample therefore over-represents rare codes: the agreement PROTOCOL 8a words (marked rows agreeing with the AI, with its Wilson interval) is computed on the sample as drawn, and a population-weighted figure (weights = code pool size / code sample size) is reported beside it. **Every** `CONTRADICTORY` row of the run is also shown for review with the AI code visible, after the blind section; one that was also drawn into the blind 150 is marked blind first. The blind owner sees the tellings as the model saw them (A and B by the run's own recorded coin), without dates, titles or any AI code, and picks from the align-v1 codebook (A / B in place of earlier / later) plus two answers outside it, "not the same detail" and "can't tell". **Recall check:** the owner rules on every disagreement the recall run lists (a different same-event verdict, a recall-only and a primary-only `CONTRADICTORY`). **Blinding, as built.** The blind S4 items carry no story part (NDE or BACKSTORY, the confirmatory contrast, which decision 2 of 2026-12-07 hides from the S4 model), no segment type, no event label, no title, no date and no Listen or YouTube link by default (a YouTube page shows its upload date, which tells which telling is earlier; links are an opt-in build flag, `--blind-links`). **One-sided rows are only partly blind:** where one side has no detail (`present: false`), the present side settles which telling is A and which is B, and the model's pairing is shown, so the owner knows the AI paired these two; S4 agreement is printed for two-sided and one-sided rows separately, beside the overall figure, which stays the gate. **Scoring, fixed before any mark was made (pending the owner's confirmation, which is obtained before marking):** a "can't tell" counts as not correct and not in agreement (the figure among answered items is printed beside it); a pass or fail is printed only when the owner has marked every item of the sample, otherwise "pending". **Gate 1, quote validity:** the share of the 100 sampled S3 details (drawn only from details the code verified as valid) whose quote the owner marks as said in this video and supporting the detail; "can't tell" is not valid; at least 97%. This check on the page is stricter than the tally's verbatim check, which only shows the quote is in the transcript, not that it supports the detail. **Gate 2, speaker attribution:** passes only if the S2 span speaker accuracy and the S3 detail speaker accuracy are each at least 90%; the pooled figure and any other reading are printed for information only. **Gate 3, S4:** overall agreement of the owner's blind code with the AI code at least 85% with a Wilson lower bound of at least 80%. | Written before any pilot mark was made, so that the allocation, the seeds and the scoring policy cannot be chosen after seeing the marks |
| 2026-12-09 | **Before any pilot mark was made.** The owner confirmed the two gate definitions recorded in the row above, which were pending confirmation: (1) speaker attribution passes only if the S2 span speaker accuracy and the S3 detail speaker accuracy **each** reach 90% (the pooled figure is for information only); (2) S3 quote validity is the share of sampled details whose quote the owner marks as said in this video **and** supporting the detail, with "can't tell" counted as not valid, threshold 97%. The S4 gate is unchanged (at least 85% agreement with the owner's blind code, Wilson lower bound at least 80%). | Owner answer 2026-12-09 |
| 2026-12-09 | **Before any pilot mark was made.** The §8a marking page was rewritten in plain words at the owner's request, with a glossary of every term it uses and worked examples; the sampled items, their seeds, their numbering and the three gates are unchanged. **Time codes on every item:** the owner asked for a time code and a "Listen" link on every item, so the blind S4 cards now carry them too (`--no-blind-links` turns them off). A YouTube page shows its upload date, which would tell which telling is earlier, so every blind card says "Please don't look at it"; this relaxes the blinding recorded in the 2026-12-09 sampling row above, which had links off by default. **Approximate time codes:** where a passage's words are not found in the captions of a video that has caption times, the time code is the nearest matched caption line before the passage and is shown as "about"; only a video with no caption times has none. **Answers added:** a segment's speaker can be "more than one person" (counts as not right); after a No on "who said it" the owner names who (experiencer unprompted, experiencer answering a question, interviewer or host, someone else); after a No on a change code the owner can say the AI missed the match or that the two quotes are not the same detail, beside the codebook answers; a card offers only the answers that fit it. **Gate 2, S3 speaker figure, made precise:** scored on who spoke only, consistent with the owner's confirmed "is the speaker right": the AI's VOLUNTEERED or SPECIFIC_Q counts as right when the owner says the experiencer spoke, INTERVIEWER when the owner says the interviewer or host spoke; UNCLEAR is never right and "more than one person" is not right. The number of UNCLEAR labels is printed beside the figure. Whether the experiencer spoke unprompted or in answer to a question is reported separately, for information only. | Written before any pilot mark was made; records what changed on the page after the rows above, which stay as they were confirmed |
| 2026-12-09 | **During pilot marking, after the 60 S2 spans and 1 S3 detail were marked, before any S4 mark.** At the owner's request the S3 detail question "Is the AI right about who said it" was reworded to "Is the blue line above right on both counts: who said it, and whether they were asked about it?", with a note defining "asked about it" (the question just before named or hinted at this detail; an open question such as "tell us what happened" does not count). The question always referred to the AI's whole label (who spoke and how the detail came up: VOLUNTEERED, SPECIFIC_Q, INTERVIEWER), and a No always led to the owner choosing who spoke and how; the old wording named only "who". The stored fields, the answers offered and the scoring are unchanged: Gate 2 is scored on who spoke only, so the wording cannot change the gate; it affects only the information-only whole-label figure. The owner was asked to re-check the one detail already marked (a later mark replaces an earlier one). | The owner found the old wording unclear while marking; recorded before any further detail was marked |
| 2026-12-09 | **During pilot marking, still with 1 S3 detail marked, before any S4 mark.** At the owner's request the page's plain-word readings of the AI's origin labels were reworded so that "asked" always means asked about this detail: VOLUNTEERED now reads "said by the experiencer, who was not asked about this detail (they brought it up on their own, or while answering a broad question such as 'tell us what happened')", SPECIFIC_Q "in answer to a question about this detail", and the matching answer choices read "The experiencer, not asked about this detail" and "The experiencer, answering a question about this detail". This is the PROTOCOL 6c definition in plainer words; codes, stored fields and scoring are unchanged. | The owner read "without being asked" as "not asked anything"; recorded before any further detail was marked |
| 2026-12-09 | **During pilot marking, with the S2 spans and a few S3 details marked, before any S4 mark.** At the owner's request a "How to decide" box was added under the S3 question "Is this one single fact", spelling out the 6a unit (one piece of information, Levine et al. 2002) as the page applies it: judge the AI's detail line, not the quote; who did it, the action, who or what it was done to and what was said belong to one event; a description, a time, a reason, a place added on top, a feeling or thought, and a second event each count as a separate fact; words of emphasis ("very", "big", "soon") do not; quick test: remove the extra part and see whether a complete event is left. Examples are made up, not drawn from the sample. Field, answers and scoring are unchanged; this question is reported for information and is in no gate. **Open owner decision:** the owner is weighing whether the unit should instead be the whole event with its features; until the owner decides, the page shows the 6a rule as written. | The owner asked for the rule on the page while marking; the guidance states the existing 6a rule and changes no scoring |
| 2026-12-09 | **After 20 of the 100 pilot S3 details were marked, before any S3 re-run and before any S4 mark. Owner decisions.** (1) **Unit confirmed:** §6a as written, one piece of information (Levine et al. 2002) with features counting separately, which resolves the open owner decision in the row above. (2) **S3 prompt revised to `extract-v2`** (a new file; `extract-v1` is unchanged, stays registered, and every earlier run and re-parse keeps it). Reason: the owner marked 13 of the 20 v1 details "not one single fact" (65%, Wilson 95% interval 43% to 82%); the v1 prompt's one-sentence unit instruction let the AI bundle descriptions, times, reasons, extent, outcomes, list items and comparisons into one detail. v2 states the unit explicitly, the same nine separate-detail categories the marking page shows (a description of a thing; a time; a reason; a place that only says where it happened; how far, how long or how much; a feeling or thought; a second event or outcome; each list item; a comparison, as a description), with: who did it, the action, who or what it was done to, a destination, and what was said belonging to one event; emphasis words ("very", "really", "big" in "big issues", "soon") not split; no whole sentence listed beside its parts; each split part's line self-standing. Also in v2, listed separately: "asked" means asked about this detail (an open question is VOLUNTEERED; in an answer holding several details only the one asked about is SPECIFIC_Q), consistent with §6c and the page. Schema byte-identical; S2 and S4 prompts unchanged. All examples are made up and a test checks them against every pilot detail line and quote. A v2 output-size model (`s3-length-v2`) sizes estimates. (3) **Marking:** the 20 v1 detail marks are kept as the evidence for this change and are not scored for Gate 1 or 2; the S3 and S4 marking samples are redrawn from the v2 run (same seeds and rules), and the owner marks those. The 60 S2 span marks stand, since S2 is unchanged. **Limitation:** v2 is evaluated on the same pilot tellings whose v1 output motivated it, so its pilot figures are in-sample; the §8b full-run audit of 100 random details is the out-of-sample check. | The owner's marking showed v1 bundled facts; decided before any v2 output exists |
| 2026-12-09 | **After the v2 S3 and S4 pilot runs, before any v2 S3 or S4 mark.** The S4 recall check was re-run on the v2 S4 run (rt-s4-recall-20261209-v2, the same 15-pair seeded sample rule, seed rt-recall-v1, owner's yes with a $7 cap; actual $1.27); 2 pairs gave no verifiable same-event answer after the retry allowance and stay as disagreements for the owner's ruling. The §8a marking page was rebuilt from the v2 runs with the same seeds (new build b93b95e16aa2ffdd; S3, S4, review and recall samples redrawn) and republished at the same link. The 60 S2 items are byte-identical to the earlier build (f0ee8eac971ea9c9) in the page data and the key, so the owner's S2 marks carry over (carry_from in items.json and key.json, checked at build time); the earlier build's other records (the 20 v1 S3 marks, its unlock) are left out of the import and counted, not scored. |
| 2026-12-09 | **During v2 pilot marking, a few S3 details in, before any S4 mark. Clarification at the owner's request (no change to the rule).** Each S3 card shows one sampled detail and the marker cannot see the AI's other details, so the box now says to judge the line by its own words: a line that repeats the action and adds a feature ("The cat napped eight metres from the stove") holds two facts; a line that gives only the feature with its anchor ("The cat was eight metres from the stove") holds one. This is the quick test already in the box and matches extract-v2 (a split-off line "names what it is about, and does not repeat the rest of the sentence"). The new examples are made up and were checked against both the v1 and the v2 pilot samples; the contamination test now checks the v2 rule text against the v1 sample it was written from. |
| 2026-12-09 | **S3 model test run (owner's yes, cap $2), before any S3 decision; side test, outside the rt_* tables.** On the 20 passages of the owner's finished v2 S3 cards (the words each card showed), four models got the extract-v2 unit rule word for word (prompt mt-extract-v1, scripts/retelling-study/mt/): Haiku 5.5, GPT-5.4 nano, Gemini 3.1 Flash-Lite and Gemini 3.5 Flash-Lite ("3.2" was asked for; Google lists no such model). All 80 answers came back; actual cost $0.0424 at standard rates. 138 distinct lines went onto a blind page (no model named, lines that read the same shown once); the owner marks each for one single fact and for being said in the highlighted words. Short passages, so this compares the models on splitting only, not on reading a whole telling; any change of S3 model needs the S3/S4 pilots re-run and re-marked and its own row here. |
| 2026-12-09 | **S3 model test page, during the owner's marking (owner's requests).** (1) A per-passage question was added: each model's lines are shown again as an unlabelled set, and the owner answers whether the set leaves out a fact; scored per model as the share of passages with nothing left out. (2) Its wording became "leave out a fact, or part of one": a line that keeps a fact but drops part of it (for example who was there: "we saw" recorded as "the speaker saw") counts as leaving something out, because a later change in such a part must stay visible to S4. (3) "Said in the highlighted words" was spelled out as the same meaning, not word for word. Line answers given before these changes stand (same build); set answers given before (2) should be looked at again under the new wording. |
| 2026-12-09 | **S3 model test result (owner's blind marks, all 138 lines and 73 sets).** One single fact: Haiku 5.5 40/44 (91%, Wilson 79-96%), GPT-5.4 nano 34/39 (87%, 73-94%), Gemini 3.1 Flash-Lite 37/43 (86%, 73-93%), Gemini 3.5 Flash-Lite 32/39 (82%, 67-91%). Stated in the highlighted words: 84% / 97% / 77% / 87%. Set leaves nothing out: 18/20 / 18/20 / 16/20 / 16/20. Quotes found by code: 100% for all four. Cost $0.0424. The models do not differ beyond the intervals. On the same 20 passages, the owner's marks of the production v2 S3 cards (Haiku, whole telling) give one single fact 6/20 (30%, Wilson 15-52%): the same model with the same rule does far better on a short passage than on a whole telling. Owner decision pending. |
| 2026-12-09 | **Second marker on the S3 model test, then the owner's S3 decision.** The owner judged their own marks inconsistent (tiredness, rules half-remembered) and asked for a second, blind marking by Claude: a fresh Claude Opus 5.5 helper with no memory of the conversation and no access to the owner's answers, given only the page's instructions, its rules box and the clarifications already agreed (context only names who or what; a shared action is one fact; a line that repeats the action and adds a feature holds two facts). Agreement with the owner: one single fact 115/138 (83%, Cohen's kappa 0.39), said in the highlighted words 117/138 (85%, kappa 0.22), set leaves something out 61/73 (84%, kappa 0.44). Most disagreements were readings of three rules: a place added to an action ("softened in the seat"), names taken from the surrounding words ("the sister-in-law"), and close rewordings ("crashed" for "crush"). The owner adopted the helper's marks. Under them, the passages fully right (every line one fact and said, and nothing left out): Haiku 5.5 13/20 (65%, Wilson 43-82%), Gemini 3.1 Flash-Lite 11/20 (55%), GPT-5.4 nano 9/20 (45%), Gemini 3.5 Flash-Lite 9/20 (45%); paired exact sign tests, Haiku against GPT-5.4 nano p = 0.22, Gemini 3.1 Flash-Lite p = 0.69, Gemini 3.5 Flash-Lite p = 0.29 (no difference shown). **Owner's decision: keep Haiku 5.5 and make S3 two passes.** Pass 1 is extract-v2 unchanged (the whole telling: details, quotes, origin, telling codes). Pass 2, the split (s3/split.ts; lib/config.ts S3_SPLIT): each alignable pass-1 detail's quote, with about 60 words around it, is sent in its own request with prompt split-v1, which is byte-identical to the model test's mt-extract-v1 (sha256 1a88fcd7…); the details it lists replace that pass-1 detail. Segment, segment type and origin come from the parent detail. A line's quote must be whole words of the parent's quote; a quote shorter than the study's 5-word minimum is widened by code to 5 words of the parent's quote, so the quote rule of §7 holds unchanged. A failed request, an unusable answer or an empty list is one invalid row of the parent (counted, never dropped silently). All other final pass-1 rows (telling codes, SET_PIECE, details S4 does not align) are copied into the split run, which is a stage-S3 run that S4 and the marking tools read as their S3 run. Every row of a split run is stored as attempt 1 (rows are written only for a request's final answer), so "the final attempt of a telling" still picks every row. max_tokens floor 4,000 (the test's Haiku answers used at most 629 output tokens). |
| 2026-12-09 | **Split pilot run, then a blind S3 check by an AI marker (owner's yes, cap $12; owner's request for the marker).** The split pass (rt-s3x-pilot-20261209, Haiku 5.5, prompt split-v1) sent 6,487 passages; all succeeded; 14,015 lines, 14,004 valid (2.16 per passage); 7 passages returned no detail, so 7 pass-1 details (0.1%) leave S4; actual cost $1.27 (estimate $2.31, worst case $11.21). The full §8a page needs an S4 run on the split run, so it was not rebuilt; instead the §8a s3_detail sample (same rule, seed rt-mark8a-s3-v1, 100 each, 60 words of context) was drawn from the split run AND from pass 1 (rt-s3-pilot-20261209-v2; the same 100 cards as page build b93b95e16aa2ffdd), mixed in one seeded order under opaque ids (s6/s3-cards.ts), and marked blind by a Claude Fable 5.2 helper at high effort, given only the cards, the page's three questions and its rules box. **The owner chose an AI marker because their own marks were inconsistent; this is a departure from §8a, which asks for the owner's marks, and the §8a gates are not passed by it.** Results (Wilson 95%): quote backs the detail, split 99/100 (95-100%) vs pass 1 90/100 (83-94%), Fisher p = 0.010; who said it, 98/100 vs 98/100; one single fact, 96/100 (90-98%) vs 48/100 (38-58%), p < 0.001; all three, 93/100 (86-97%) vs 47/100 (38-57%). Check of the marker against the owner on the 20 pass-1 cards the owner finished: quote 20/20, speaker 20/20, one fact 18/20 agree (the 2 differences: the owner said two facts, the marker one). Caveat: the marker is a Claude model judging another Claude model's output. |
| 2026-12-09 | **Amendment to §8a: the owner accepts the AI marker (owner's decision).** The owner accepts the blind marks of the Claude Fable 5.2 helper (high effort, given only the cards, the page's three questions and its rules box) in place of the owner's own marks, for the S3 check above and for the rest of the §8a marking (the S4 sections and the recall check). This changes §8a; it is no longer a departure: the S3 result above counts toward the §8a gates, and the remaining sections will be marked the same way, blind and mixed, with n and Wilson 95% intervals reported. Reason given by the owner: their own marks were inconsistent (fatigue, rules forgotten). The caveat stands and goes into every report of these results: one higher-level Claude model is judging another's output (Fable 5.2 at high effort is judging Haiku 5.5), and the marker was checked against the owner's marks on only 20 cards (quote 20/20, speaker 20/20, one fact 18/20). The owner's assessment, in the owner's words: "The human judgement was inconsistent with the rules determined by the human himself and Fable 5.2 followed the rules with more consistency and accuracy. This is in fact, why AI is the right tool for this work and why humans are now the bottleneck in research like this." (Recorded as the owner's view. The 20-card check measures agreement, not which marker was right: the 2 differences were one-fact calls where the owner said two facts and the marker one.) The S2 marks already made by the owner carry over unchanged. |
| 2026-12-09 | **S4 pilot on the split S3 run, stopped; S4 prompt align-v2 (owner's decision, option B).** Run rt-s4-pilot-20261209-x (Haiku 5.5, align-v1, cap $5, cost $0.67): all 88 requests answered, but 25 pairs failed: 3 cut off at the 64,000-token output cap and 22 "same event" verdicts whose evidence quotes were not in the experiencer's own words (most quoted the host, narrator or introduction; the pass-1 S4 run had 10 of 100). 13 of these were beyond the retry allowance, so the run was stopped before its 9 retries and is not used. In addition, on the largest pairs (300 to 560 listed details, about twice as many as pass 1 because of the split) the model left many details unaligned: 1,188 rows in 12 pairs, against 133 in the pass-1 run. **Change:** new S4 runs use prompts/align-v2.md: (1) the model is shown only the experiencer's words, from the S2 experiencer spans, with a line "[another speaker]" wherever anyone else spoke, so it cannot quote the host; (2) it gives no quote per alignment: each row carries the detail's own verified S3 quote, which shortens the answer; (3) it is told to work through both lists to the end. Code: an align-v2 answer with same_event yes that leaves out more than 20% of the listed details is asked again within the retry allowance; if not retried, it keeps its partial rows and the pair stays in (marker "retry_allowance_exhausted_incomplete"). align-v1 runs are unchanged and rebuilt as they were sent. A recall check keeps its primary's prompt. After an independent review: quotes of an align-v2 answer are checked against the experiencer spans as shown, merged where they touch (e.g. backstory then NDE), which are still only the experiencer's words; a word that shares a caption chunk with another speaker is not shown; unverified answers get the retry allowance before incomplete ones (an unverified pair is excluded if not retried, an incomplete one stays); align-v2 is refused on the legacy span rule; the same-event flow now reports the aligned pairs kept incomplete (with the details left out over the details listed) and the pairs whose yes on an earlier attempt was lost on a retry. **Comparability:** under align-v2, "covered" means the experiencer covered that part of the story; a topic raised only by the host or narrator is now NOT_COVERED where align-v1 could code it OMITTED or NEW, so align-v1 and align-v2 rates are not directly comparable. Not done: splitting large pairs into several requests; the truncation risk for the full cohort is to be re-checked on the align-v2 pilot. |
| 2026-12-09 | **S4 pilot with align-v2, and its recall check (owner's yes; caps $5 and $8).** rt-s4-pilot-20261209-x2 (Haiku 5.5, align-v2, upstream the split S3 run): 88 pairs, 100 billed responses with retries, none cut off at the output cap; same event yes 66 (all aligned), no 18, unclear 3, evidence unverified after 3 attempts 1; 29 of 33 people keep at least one aligned pair; actual cost $0.69 (estimate $0.75). Evidence unverified on the first attempt: 8 of 88, against 22 with align-v1. Two very large pairs (about 420 listed details each) came back almost empty even after a retry (843 of 847 details left out); they are kept as aligned with their few valid rows. Output length did not fall (mean 20,439 output tokens, maximum 58,391 of 64,000): most of it is reasoning. Recall check rt-s4-recall-20261209-x2 (Sonnet 5.5, 15 pairs, seed rt-recall-v1, actual cost $1.86, estimate $2.49): CONTRADICTORY by both models 1, recall check only 1, primary only 2; same-event verdict differs on 3 pairs. **Owner's decision:** before the full run, large pairs are split into several S4 requests (design and review to follow, then a new estimate). |
| 2026-12-09 | **§8a pilot result on the split S3 run and S4 align-v2: S4 fails Gate 3.** Marking page build 4933b1dbfcc0a8bd (S3 run rt-s3x-pilot-20261209, S4 run rt-s4-pilot-20261209-x2, recall run rt-s4-recall-20261209-x2); the owner's own S2 marks carried over (the 60 S2 items are byte-identical); every other item marked by the AI marker under the amendment above (Fable 5.2, high effort, blind, without the key), no second checker. **Gate 1** (S3 quote real): 99/100 = 99.0% (Wilson 95%: 94.6% to 99.8%), pass. **Gate 2** (speaker): S2 spans 57/60 = 95.0% (86.3% to 98.3%), S3 details 100/100, pass. **Gate 3** (S4 blind agreement): 66/150 = 44.0% (36.3% to 52.0%), **fail**; two-sided items 26/45 = 57.8%, one-sided items 40/105 = 38.1%, of which 48 were marked a missed match (the other telling has the detail); population-weighted 47.8%. Every CONTRADICTORY reviewed with the AI code visible: 1/14 agreed (5 not the same detail, 6 SIMILAR, 1 CONSISTENT, 1 OTHER). Recall rulings: recall check right 5 of 6, the one recall-only contradiction not confirmed. No API cost for the marking. Per PROTOCOL 8a, align-v2 is not used for the full run; the fix is designed in `research/retelling-study/S4-FIX-DESIGN.md` and needs the owner's decision and its own row before any new S4 output is produced. | Scored by `s6/score-pilot.ts` on the marks of this session; the marks stay in the gitignored `out/` folder |
| 2026-12-09 | **Owner's decision: build S4 align-v3, arm H only, before any align-v3 output exists.** The owner approved building align-v3 as set out in `research/retelling-study/S4-FIX-DESIGN.md` (draft 2, after independent review), arm H only. **Steps:** map (story parts by start quotes, coverage per part), align by part, contradiction check, match check across neighbouring parts, and a second contradiction check. **Models:** steps 1 to 3 on Haiku 5.5 (`RT_MODEL_ALIGN`), the contradiction check on Sonnet 5.5 (new `RT_MODEL_CONTRA`). **Context:** each compared detail carries about 50 words of the experiencer's own words either side of its quote (the owner's point). This **departs from decision 5 of 2026-12-07** (repeat the S4 pilot on Sonnet if Haiku fails) and from one model per S4 run (§7), because on the same pairs Sonnet paired no more details than Haiku (16.1% against 19.8% of rows, final attempts). **OTHER (§6d)** now needs a kind: `repeat` or `correction`, with the id of the earlier detail in the same part and telling, or `aside`. An invalid OTHER is stored invalid and counted, never silently recoded. **Coverage** is decided per story part. **Every** CONTRADICTORY from align or match goes to the owner with the check's answer shown (§8b), including those the check recodes; only owner-confirmed contradictions count (C2). **Recall check:** Sonnet 5.5 on 15 pairs, steps 1 to 3 only. **Fallback, fixed now:** if align-v3 fails Gate 3, the next step is self-contained S3 summaries (re-running S3, with Gate 1 re-marked). **Comparability:** align-v3 rates are not comparable with align-v1 or v2 and are never pooled with them. **In-sample:** the re-pilot uses the same 88 pairs the faults were found in; the §8b audit is the out-of-sample check. **Still to confirm at the estimate gate:** max_tokens per step (proposed 16,000 for map and match-propose, 8,000 for the others) and the caps, which need the owner's yes with the tool's estimate before any spend. | Owner's message 2026-12-09 ("yes, build align-v3 with arm H only. If that doesn't work we'll go with summaries"); design review the same day |
| 2026-12-09 | **align-v3 as built, after an independent build review (no align-v3 output exists yet).** Where the build differs from the design (full list: build notes 1 to 24 in `research/retelling-study/S4-FIX-DESIGN.md`): **(1) step 4 recodes, and the owner still sees every contradiction.** Contra-2 answers keep (stays CONTRADICTORY), similar (becomes SIMILAR with its subtype), consistent (becomes CONSISTENT) or not the same detail (both details leave the pair and go to coverage coding, with no further match step). Every CONTRADICTORY from align or match goes to the owner's review with step 4's answer and the code it left shown, as the row above requires; the composed run lists them (`params.v3.review`). The owner's ruling is stored against the two details (`v3cx:<a>:<b>`), and S7 counts an owner-confirmed contradiction as CONTRADICTORY whatever step 4 made of it; recoded or unpaired items without a ruling keep C2 provisional. **(2) Each step is its own `rt_runs` row** with one prompt and one model; a code-only compose run (`<base>-c1`, $0) writes the rows S6, S7 and S8b read, all at attempt 1; they refuse a step run. A step with nothing to send records no run. **(3) Coverage comes only from a verified start quote**; an unverified start makes the map answer bad (retried); after the retry allowance the part is not covered and the pair is flagged. **(4) Every detail must be accounted for:** an align or code answer lists each detail it neither pairs nor puts under OTHER as unmatched; a detail missing from all lists makes the answer bad, and in a final answer becomes an invalid row (`detail_not_accounted`), never a change code. **(5)** A detail's context is taken at its own occurrence of its quote; a context not found is counted and its pair flagged. **(6)** Flagged pair ids (match step failed, start unverified, context not found) are recorded on the composed run. **(7)** Not done: an OTHER card does not show the earlier detail it repeats or corrects. **max_tokens (first attempt):** map 32,000; parts, propose and code 16,000; contra-1 and contra-2 8,000 (the design proposed 16,000 for map; raised to 32,000 by the review); a cut-off answer is retried at double, up to 64,000, within the 10% retry allowance. **Caps:** set per step with `--budget-usd` at that step's estimate, each needing the owner's yes. Free dry-run of step 1 (map, Haiku 5.5, 88 pairs, characters/3.5 token count): expected $0.28, worst case $1.10. Tests 969/969, typecheck clean. | Build commits c11168d to f37726c; build review the same day |
| 2026-12-10 | **align-v3 step 1 (map) first run stopped; map-v2 with a tolerant start-quote rule.** Run rt-s4v3-pilot-1209-map (Haiku 5.5, map-v1, cap $2, actual cost $0.17): all 88 answered, 40 bad (28 a start quote not found in the experiencer's words, 7 same-event evidence not found, 2 too many parts, 2 a label naming the order or a year, 1 no parts); 31 beyond the 10% retry allowance, so the run was stopped before its 9 retries and is **not used** (left unfinished, never composed). Read-only diagnosis: 74 of 2,435 start quotes (3%) failed, almost all small copying slips (a filler such as "uh" left out, a first word changed or added, one word changed); no code fault; with about 35 starts per answer, one slip failed the whole answer, and an answer used after the retry allowance would have coded each part with an unmatched start as not covered, which is a false absence. **Change (new runs only; map-v1 runs keep exact starts):** prompt map-v2 (copy fillers and caption errors exactly, no added first word, 5 to 15 words, each start from its own telling). A start quote that is not found exactly is placed if, after dropping a fixed filler list, it has at least 8 words (5 after fillers), at most max(1, 10% of its words) differ, the best place is unique within that telling's experiencer spans, and it is strictly closer there than anywhere in the other telling; every such placement is counted and reported. An answer is bad (retried) only if more than 20% of its starts stay unplaced. An unplaced start is **unknown**, not absent: its part is folded into the part before it in that telling (the first part starts at the telling's start), and the other telling's unpaired details in that part are stored as invalid `coverage_unknown` rows, never NOT_COVERED, OMITTED or NEW; counted in the flow and flagged. Same-event evidence quotes stay exact. Limit: details of a part with an unknown start can be coded against the part before it; only the match step can still pair them. Simulation on the stored map-v1 answers (not a run): usable 48 to 76 of 88; of 2,089 starts in the 60 same-event answers, 35 placed by the tolerant rule and 19 unknown. | Commits 2a7678c to 8e91c51; tests 974/974 |
| 2026-12-10 | **align-v3 re-pilot through step 6 and compose c1; match-proposal rule v2 (owner's yes to build).** Base rt-s4v3-pilot-1210 (map-v2), all with the owner's yes per step: map $0.27 (86 of 88 usable after retries; 2 excluded, evidence unverified), parts $0.68 (855 of 855 usable), contra-1 $0.07 (35), propose $0.81 (1,800), code $0.07 (113), contra-2 $0.01 (7); compose rt-s4v3-pilot-1210-c1 ($0): 75 pairs same event yes, 11 no; 42 CONTRADICTORY for review (step 4: keep 8, similar 17, consistent 4, not the same detail 13). Rows: CONSISTENT 1,749, SIMILAR 527, CONTRADICTORY 8, OTHER 1,365, NEW 6,510, OMITTED 6,430, NOT_COVERED 2,079, coverage unknown 7. A run id too long for a repair record is now treated as having none (it blocked the contra-1 submit; fixed before any spend). **Read-only diagnosis of the proposals:** exactly two requests can see a pair (one from each telling's side); rule v1 dropped every proposal of a detail with more than one partner, 2,600 in all, including 438 pairs both requests proposed; in c1, step 5 paired 59% of proposals both requests made and 11% of one-request proposals; 73 answers had the two ids in swapped fields. **Rule v2** (c2 and later; c1 is rebuilt unchanged with v1, verified identical): v1's proposals stay; a pair is added only if neither detail is in a v1 proposal and either both requests proposed it and neither detail has another such pair, or (as v1 treats any proposal) it has no rival at all, which also covers a swapped-field answer read back. The added proposals are decided by an extra code run (code2) and their CONTRADICTORY by contra3; c2 composes c1's answers plus these; every CONTRADICTORY still goes to the owner's review. Simulation on the stored answers: 432 proposals added, 80 code2 requests. Two thirds of the unpaired details were never proposed at all, so this is expected to reduce unpaired details by only about 2 to 3%. | Commits f94021e, 1997e5b; tests 981/981 |
