# Identity and story linking: plan (draft 4, 2026-12-10: audit-gate decisions recorded)

Status: **plan only. Nothing built, nothing written to the database, nothing spent.**
Aggregate figures only; no names, no transcripts, no person-level rows in this repo.
Draft 1 was reviewed by an independent read-only reviewer (verdict: changes required). This draft takes
in every finding; §14 lists them and where each is answered. Draft 3 records your answers of
2026-12-10 (§13) and the quote rule to copy from the Retelling Study (§5.4).

**Working rules this plan runs under** (from the brief and `CLAUDE.md`):

- Only the session branch. Draft PR into `staging`; never merged by me; never `main`.
- No destructive SQL. I write migrations; you run them. Staging and production share one database.
- No spend without your yes at each gate, after a free estimate: `count_tokens`, worst case with
  retries, and a cap.
- Every gate report has four parts: what was done; what it cost (spent / committed / left of the
  $40); what you need to check; what I am waiting on. Then I stop.
- Model ids come from env variables. Prompts are versioned. Tables are append-only. Raw responses
  are stored.
- Person-level files go only in the gitignored `scripts/identity-linking/out/`: vectors, marking
  pages, audit cards, review lists. The build PR adds that ignore rule before any file is written.

Goal: a versioned, append-only layer that links every **telling** (one experiencer speaking in one
video) to the right **person** and the right **story** (one NDE), so that we get an exact witness
count with its uncertainty, and data to attach first-name-only and unnamed tellings to each
experiencer's page.

Sources read for this plan: `CLAUDE.md`, `FABLE5_IMPROVEMENT_PROMPTS.md`, `sources/DRIVE_SOURCES.md`,
`scripts/book-tally/README.md`, `supabase/migrations/20261118_001_book_tally.sql`, and from the
unmerged branch `claude/intelligent-gates-9pfm8m` (the Retelling Study is not on `staging` yet):
`research/retelling-study/PROTOCOL.md` §13, `S4-FIX-DESIGN.md`, `scripts/retelling-study/` (read only).
Every number below comes from a read-only query or command run on 2026-12-10, unless marked
*estimate* or *not verified*.

---

## 0. Counts re-checked (2026-12-10) and where they differ from the brief

| Item | Brief | Found | Note |
|---|---|---|---|
| `nde_vids` by `isNde` | clear 6,555 / possible 533 / not 2,732 / insufficient 245 / unclassified 1,255 | same | |
| Clear-NDE transcript characters | ~199M | 199,296,961 | |
| Clear-NDE tokens | ~57M | **~62.3M** | free `count_tokens` on 60 seeded transcripts (seed `link-calib-v1`): 3.20 characters per token pooled (median 3.24), not 3.5; mean 9,250 tokens per transcript, largest in sample 27,377; longest transcript 319,636 characters (about 100k tokens, at the edge of Haiku's 100k-token price tier) |
| `analysis_nde_summary` (clear) | 6,553 | 6,553 (mean 974 characters) | |
| `subtitles_embedding` (clear) | 1,824 | 1,824 | it embeds **only the first 8,000 characters** of a transcript (METHODOLOGY §8.1), which is mostly introductions |
| `experience_fingerprint` (clear) | 1,820 | 1,813 | it is a **27-number phenomenology score vector**, not a text embedding (METHODOLOGY §8.1). It measures exactly the shared NDE features that cannot tell people apart. **Not usable for identity.** |
| People | 3,036 (911 unnamed, 242 first-name-only) | **not reproduced** | closest: 3,039 people with at least one clear-NDE video outside the deleted "Life After Life NDE" channel: 988 unnamed (`anon:`), 13 named without profile, 2,038 profiles, of which 216 have a one-word name. The 3,039 matches the in-scope set (§0 scope) |
| People in the current map (all videos) | | 3,559 (6,054 videos) | `bt_effective_person_map`; the book's 3,229 excludes the deleted channel |
| Clear-NDE tellings by name | | full name 5,016 (4,428 profile, 29 named, 559 not linked); first name only 883 (326 profile, 465 unnamed, 92 not linked); no name 656 (605 unnamed, 2 profile, 49 not linked) | name = `experiencerFullName`, titles stripped |
| Clear-NDE videos with **no link at all** | | **700** | the link map's NDE set is `nde_analysis.experience_type = 'nde'`, not `isNde`. Of the 700: 639 typed obe 187, sde 179, ste 143, adc 77, other 39, analysis_failed 13, meditation 1; 61 typed nde but not linked (most were ingested after the job-1 run) |
| `not_nde` videos that **are** linked | | 198 | typed `nde` by `nde_analysis` but `not_nde` by `isNde`. The two NDE flags disagree on 837 videos |
| `possible_nde` linked | | 0 of 533 | |
| Link sources (clear NDE) | profile auto-accept / exact / core / unnamed | profile 4,293 videos (2,038 people); exact name 461 (374 people; **377 of the 461 are from the deleted channel**); baseline 1,101 (1,070 unnamed, 29 named, 2 profile); **core: 0 links**; self-stated names: 8 links pending, none accepted | |
| `bt_merge_candidates` | 224 open + 45 near-identical | **318 open** (no decision); 155 merged (154 by Haiku and Sonnet, 1 by hand); 1 kept separate | open ones by latest verdicts: both unsure 239; Haiku unsure and Sonnet same 45; Haiku same and Sonnet unsure 33; Haiku unsure and Sonnet different 1. The 45 may be your "near-identical" group (not verified) |
| Existing codes | f0, n9, n1 | f0 (cause): 6,054 videos coded, 5,344 addressed; n1 (who they met): 5,578 coded, 5,110 addressed; n9 (age): 5,578 coded, 2,452 addressed | `bt_coded_answers` (v1) and `bt_coded_answers_v2` |
| Within-person load | | 753 people have 2 or more clear-NDE tellings (3,239 tellings, max 38 for one person, 66 people with 10 or more); 11,202 within-person pairs | |
| Retelling Study pilot | 98 tellings, 33 people | S2: of the tellings that reached S3, 0 had the target not confident (2 of 114 were excluded at S2 for it); composed align-v3 run `rt-s4v3-pilot-1210-c1`: same event yes 75, **no 11**, evidence unverified 2, of 88 pairs | the 11 are audit leads |
| Retelling Study spend so far | | $12.87 actual over all `rt_runs` | separate budget, untouched here |
| Study frozen snapshot | 618 people, 1,784 tellings | S0 `rt-s0-20261207`: 5,523 videos, 3,229 people; S1 cohort 618 / 1,784 (from `S4-FIX-DESIGN.md` §5, not re-queried) | |

**Scope (decided 2026-12-10).**

1. **In:** every `isNde = clear_nde` video **outside the deleted channel "Life After Life NDE"**:
   **5,940 videos**, 186.2M characters (about 58.3M tokens at 3.2 characters a token). Each telling
   carries `nde_analysis.experience_type`, and the witness count is reported for all of them and for the
   subset typed `nde`.
2. **Out:** the 533 `possible_nde` videos.
3. **Out:** the deleted channel's 615 clear-NDE videos (531 linked today, 84 not linked). Their
   version-0 links are left exactly as they are and get no new work. The witness count covers the
   5,940 only.
4. The 198 `not_nde` videos already linked keep their version-0 link and get no new work.

In-scope link sources today (clear NDE, outside the deleted channel): profile video lists 4,237 videos
(2,038 people); exact name 84 videos (43 people); baseline 1,003 (988 unnamed, 13 named, 2 profile);
not linked 616.

---

## 1. Units and definitions

- **Telling** = (video, speaker): one person telling an NDE in one video. A video can hold 0, 1 or
  several tellings (a panel, a couple, a host retelling someone else's story).
- **Telling label** (decided 2026-12-10 after the audit):
  - `own`: the experiencer tells their own NDE;
  - `reading`: someone reads the experiencer's own first-person written account aloud. **It counts as
    that experiencer's testimony**, and every count is reported with and without readings;
  - `retelling`: someone else tells it in their own words (host, relative, friend). It never counts as a
    witness by itself;
  - `mention`: the NDE is mentioned but not told. The video stays on the person's page, but it is not
    a telling of a story and does not count;
  - `unsure`.
  A retelling or a mention is still attached to the story it concerns, so it can appear on that person's
  page.
- **Person** = one human being. **Story** = one NDE of one person. A person can have several stories.
- **Witness count** = number of distinct persons with at least one `own` or `reading` telling of at
  least one story (also reported with `own` only), in a frozen link version, reported with its uncertainty (§8).
- **Link version** = a frozen, numbered set of (telling → story → person) assignments plus the rules
  and run ids that produced it. Version 0 is today's `bt_effective_person_map`, imported by code.

---

## 2. Table design (migration written later; you run it)

Prefix `il_` ("identity links"). Same rules as `bt_*` and `rt_*`: append-only (a trigger blocks
UPDATE, DELETE, TRUNCATE except `il_runs` bookkeeping columns), RLS on with no policies, service
role only, no foreign keys to live tables (ids checked in code), latest decision wins so every
decision can be reversed by appending. Transcript text is never stored; quotes (a sentence or two) are.

| Table | One row per | Key columns |
|---|---|---|
| `il_runs` | run (paid or code-only) | id, step, status, model, effort, params, estimate, estimated_cost_usd, budget_usd, actual_cost_usd, batch_ids, git_sha. Bookkeeping columns updatable only |
| `il_prompts` | prompt version | sha256, name, version, template, output_schema |
| `il_raw_responses` | API response | run_id, custom_id, attempt, batch_id, model, model_version, result_type, response, input_tokens, output_tokens, `request_sha256` (no request body: it would copy the transcript) |
| `il_readings` | experiencer found in one video by the fingerprint pass | run_id, video_id, speaker_idx, label (own / reading / retelling / mention / unsure), is_main, n_experiencers_in_video, stated_name, name_source (self / host / title / description / none), fingerprint jsonb (§5.1), transcript_sha256, raw_response_id, valid, error |
| `il_quotes` | quote in a reading or a comparison | owner table + id, field, quote, verified, match (exact / tolerant / failed), word_edits, norm_offset. Checked **one at a time** (§5.4) |
| `il_candidates` | candidate pair of readings | reading_a < reading_b, sources text[] (name, nickname, metadata, merge_candidate, tfidf, embed_card, embed_summary, reupload, same_profile), features jsonb (similarities, ranks, fact conflicts), run_id |
| `il_judgments` | model answer on a pair | candidate_id, run_id, person_verdict, story_verdict, matched jsonb, conflicts jsonb, name_relation, code_verdict (after the code rule, §6), raw_response_id, valid, error |
| `il_cluster_checks` | model answer on a proposed cluster | run_id, members, verdict, split proposal, raw_response_id |
| `il_decisions` | decision on a pair or cluster | target, decision (same_person / different / same_story / different_story / unsure / revert), decided_by (auto:rule-v1, human, ai-marker), note |
| `il_marks` | audit or review mark | marker_id, marker_role, sample_id, target, answers jsonb, blind, shown_ai_answer |
| `il_link_versions` | version | id, parent_id, rule_version, `reading_run_id` (the one fingerprint run whose readings this version uses), inputs jsonb (all run ids, max decision id), created_at |
| `il_version_events` | state change of a version | version_id, event (`frozen` / `withdrawn`), by, note. Freezing is an **appended row**, never an UPDATE; a version with a `frozen` event refuses new member rows (trigger) |
| `il_version_persons` | person in a version | version_id, person_id, display_name, name_status (full / first_only / unnamed), source_keys text[] (the `bt` keys it came from), n_own_tellings, n_stories. Unique (version_id, person_id) |
| `il_version_stories` | story in a version | version_id, story_id, person_id, summary, fingerprint jsonb, representative reading. Unique (version_id, story_id) |
| `il_version_tellings` | telling in a version | version_id, telling_key, video_id, speaker_idx, person_id, story_id, label, evidence jsonb (decision ids, judgment ids). **Unique (version_id, telling_key)** |

Views: `il_latest_decision`, `il_version_counts` (witness count per version, by NDE flag), `il_page_feed` (per person: profile id if any, display name, stories
with summary and tellings, labels and name status, for experiencer pages; read by nothing in
production until you say so).

**Stable ids** (so the Retelling Study can freeze a version and follow it later):

- **Telling key.** `video_id` plus the experiencer's index *in the reading run the version pins*. A
  later re-read can number speakers differently, so a new reading run means a new version, and
  readings are matched across runs by the overlap of their spans in the transcript (recorded in a
  lineage table, `il_reading_lineage`).
- **Person id.** Deterministic:
  - `profile:<id>` when the cluster holds exactly one curated profile;
  - else the lowest existing `bt` key in it (`named:` or `anon:`);
  - else `il:<lowest telling key>`.
  The same members always give the same id. `source_keys` records every earlier key merged in, so
  version-to-version diffs and the study's frozen keys can be followed.
- **Story id.** `<person id>/s<n>`, numbered by the earliest upload date of each story's tellings.

**Reuse.**

| Existing | Used for | How |
|---|---|---|
| `bt_effective_person_map`, `bt_person_links`, `bt_link_decisions` | version 0; audit strata; prior links | read only |
| `bt_merge_candidates`, `bt_merge_judgments` | candidate source; earlier verdicts as features | read only |
| `bt_name_extractions` | self-stated names | read only |
| `bt_coded_answers(_v2)` f0, n1, n9 | free blocking features (cause, who met, age) and how common each answer is | read only |
| `nde_vids` | transcripts (punctuated, then cleaned, then raw, as `book-tally/lib/transcript.ts`), title, channel, description, date, `experiencerFullName`, `analysis_nde_summary` | read only |
| `nde_analysis` | `experience_type`, `trigger_category` | read only; `experience_fingerprint` **not** used (above) |
| `experiencer_profiles` | names, curated video lists | read only |
| `rt_segments`, `rt_details`, `rt_alignments`, `rt_snapshot` | pilot checks: S2 speakers and narrated-reading flags; S4 same-event verdicts on 88 pairs; cohort diff | read only, never written |
| `scripts/book-tally/lib` | batch, cost, estimate and spend gates, quote normaliser, names, nicknames, transcript tiers, env, write guard | imported |
| `scripts/retelling-study/lib` | engine with per-run caps and retries; tolerant quote rule (`S4V3.startTolerance`) | **only after that branch is merged into `staging`**; otherwise I port the tolerant rule (one small module) |

Version 0 adds no table rows beyond the import; nothing in `bt_*` changes.

---

## 3. Audit of existing links (goal 1, before any paid step)

**Unit.** A link = (clear-NDE video, the person it is linked to). For a merge, the unit is the merged
pair of profiles.

**Strata and sample sizes** (seeded draw, lowest sha256 rank of seed + id, seed `il-audit-v1`):

| Stratum | Population (clear NDE) | Sample | Wilson 95% upper bound if 0 / 1 / 2 errors |
|---|---|---|---|
| A. Profile video list, auto-accepted | 4,237 | 60 | 6.0% / 8.9% / 11.4% |
| B. Exact name match | 84 | 40 (the weighted overall uses the Kish effective n) | 8.8% / 12.9% / 16.5% (no finite-population correction, so on the safe side) |
| C. Named baseline (full name, no profile) | 13 | 13 (all: a census, so its error count is exact, with no sampling interval) | – |
| D. Unnamed baseline (`anon:`) | 988 | 40 | 8.8% / 12.9% / 16.5% |
| E. Automatic profile merges (Haiku and Sonnet) | up to 154 (those whose merged person has an in-scope video; counted at sampling) | 40 | 8.8% / 12.9% / 16.5% |
| **Total** | | **193** | |

Core-name links: none exist, so there is no stratum. The 8 pending self-name links are not accepted and
not sampled. The 11 same-event "no" pairs from the Retelling Study pilot are marked as well, but as
**leads**, outside the random sample, and never pooled into its rates.

**What the marker sees (blind).** Title, channel, description, the transcript, the linked person's name,
and the existing summaries (`analysis_nde_summary`) of up to 3 of that person's other tellings. Not
shown: the link source, the stratum, any model verdict. For E: both profiles' names and up to 3
summaries each. Items from all strata are mixed in one seeded order.

**Where the blinding leaks:**
- an unnamed item (D) is obvious.

This is stated as a limit; the questions do not depend on knowing the stratum.

**Questions.**

1. Who tells an NDE as their own in this video? one person / two or more / nobody: someone retells
   another's NDE / a written account read aloud / not an NDE telling / can't tell.
2. Is the main experiencer the linked person? yes / no / can't tell, with the evidence used (name said,
   title, description, story).
3. Does the story fit the person's other tellings? same NDE / another NDE of the same person (they
   mention more than one) / conflicts: looks like a different person / can't tell.
4. (D only) Does anything in the video name this experiencer? name and where; then, free code check:
   is that name an existing person (a missed link)?
5. (E only) Are the two profiles the same person? yes / no / can't tell.

**Error types reported (count, rate, Wilson 95%, per stratum and weighted overall).**
W1 wrong person; W2 a retelling or reading linked as the person's own; W3 two or more experiencers,
link covers one; W4 story conflicts with the person's other tellings (wrong link or second NDE: kept
separate); W5 not an NDE telling; W6 same name, different person; W7 wrong merge. For D: M1 missed
link (names an existing person), M2 several experiencers. "Wrong link" = W1 + W2 + W6 + W7.

**Who marks (decided 2026-12-10: the recommendation below).**

- **My recommendation:** a blind AI marker plus your spot-check.
  - The marker is a fresh Claude Fable 5.2 helper at high effort inside a Claude Code session, given
    only the cards and this question sheet. This is the arrangement you accepted for the study's §8a
    marking (PROTOCOL §13, row "Amendment to §8a", 2026-12-09).
  - You mark a seeded 20% blind (39 items, seed `il-audit-second-v1`).
  - Reported: agreement, Cohen's kappa, Gwet's AC1, and positive and negative agreement separately.
    With errors near 2%, kappa alone is unstable.
  - Caveat in every report: an AI model is doing the judging.
  - The marker runs inside the session, not through the project's API key, so I do not count it
    against the budget (agreed).

**What the audit decides (bars fixed before sampling).** One bar is used everywhere in this plan:
**a wrong-link or false-merge rate of at most 2%, with a Wilson upper bound of at most 6%.** The same
bar applies to the final audit of the automatic decisions (§9). At this stage the samples are too
small to *pass* that bound (60 items give 6.0% even at 0 errors), so the audit does not let any old
link skip a check:

- **Every old link is checked again by the new pipeline.**
  - Each telling of a multi-telling profile is compared with its nearest same-person telling (§4.1).
  - Each single-telling link is checked against the stated name, title and description by code, with
    a compare when they disagree.
  - An old link survives only through a "same person" verdict under the same code rule as a new merge
    (§5.2).
  - "Unsure" on an old within-profile pair goes to the evidence check (§5.3), then to your review. It
    never passes by default.
- **Old links whose telling has no pair to compare** (one-video profiles that name-check cleanly) are
  carried forward. They are the "carried" stratum of the final audit (§9). Their audited error rate
  feeds the witness interval (§8).
- **If stratum A's wrong-link rate is above 5%** (more than 3 of 60), I stop and report before any paid
  step, because then the profile lists themselves need review, and the cost plan assumes they are
  mostly right.
- **D is not a wrong-link test.** An unnamed video is trivially "its own person". D measures missed
  links (M1) and multi-speaker videos (M2). Every unnamed telling is a candidate anyway.

---

## 4. Candidates (goal 4: free rules first, then the shortlist)

Comparing every pair is impossible (5,940 videos give about 17.6 million pairs). Candidates come from
these sources, each recorded on the pair (`il_candidates.sources`).

**Free, before any spend:**

1. **Same profile today** (within-person pairs, for story grouping and to check old links). Instead of
   all 11,202 pairs: each telling is compared with its most similar other telling of the same person,
   and with each story representative already formed for that person (§6). Expected about 3,200 to 3,800
   pairs (*estimate*: 3,239 tellings, a few people with more than one story).
2. **Names, nickname-tolerant.** The `book-tally/lib/names.ts` rules, plus: first-name-only and unnamed
   tellings whose stated name (title, description, `experiencerFullName`, self-introduction) matches the
   first name of an existing person; and a **cross-family nickname rule** (two names whose nickname
   families share a form or a stem: Roberta → Bobbie/Bobbi and Robert → Bob/Bobby share "bob").
   The checked-in list has Roberta → Bobbie, Bobbi but not Bob, so today the brief's "Roberta" and "Bob"
   example would never pair; this rule fixes that. A name match only makes a candidate, never a link.
3. **Metadata.** Same channel and a shared name token or rare title words; the description names an
   existing person; the same video id inside another video's description; titles that announce a retelling
   ("the story of", "read by", "narrated") are flagged for the speaker step.
4. **`bt_merge_candidates`**: the 318 open pairs, with their earlier verdicts as features. They are only a
   free candidate source here; the merge work itself is redone in the Retelling Study after version 1
   exists (your answer of 2026-12-10).
5. **Re-uploads.** The same recording uploaded twice is the same telling. Free text check over all
   clear-NDE transcripts: MinHash on 8-word shingles after skipping the first 500 words to find
   candidate pairs, then the Retelling Study's duplicate rule (runs of 5+ identical words cover at least
   27% of the shorter transcript **and** one unbroken run of 50+ words). That rule was calibrated only on
   same-person pairs, so every cross-person re-upload it finds goes to the AI marker before it counts.
   A re-upload group is read **once** by the fingerprint pass, which also cuts the cost.
6. **TF-IDF over the existing summaries** (`analysis_nde_summary`, local code, no API). Each telling's 20
   nearest neighbours. Common NDE words weigh little, so this already leans toward distinctive wording.
   Used mainly to measure the shortlist (below) before anything is paid for.

**After the fingerprint pass (embeddings: §7):**

7. **Embedding shortlist.** Each telling's 15 nearest neighbours on an embedding of its *identity
   card* (hard facts, distinctive details and identity clues, with common NDE features left out), and
   its 15 nearest on an embedding of its self-contained summary. **Embeddings only narrow the field;
   nothing ever merges on a score.**

**Neighbours are de-duplicated by current person:** at most 2 of a telling's k neighbours may belong
to one version-0 person. Otherwise one 38-telling profile could fill a whole list.

**Free blocking before any paid compare. Person facts and story facts are kept apart.** One person
with two NDEs looks exactly like two people on story facts, so those must not block a person match.

- **Blocks the whole pair** (person-invariant facts, both stated with verified quotes):
  - stated gender differs;
  - birth year differs by more than 10 years (derived: NDE year minus age at the NDE, used only when
    both are stated);
  - two different self-stated full names, with no sign of a name change.
- **Blocks only "same story", not "same person":** age at the NDE more than 10 years apart; NDE year
  more than 5 years apart; incompatible specific causes.

The pairs blocked are counted, and a seeded 50 of them go to the AI marker to check that blocking
loses nothing.

**Which pairs go to Haiku** (cross-person; *estimates* until the free counts exist; k is set at the
candidate gate from the recall curve and the cost):

- every telling whose identity is uncertain: first name only 883, no name 656, full name but not linked
  559, so about 2,100 tellings, each against its shortlist after blocking, with k set by the recall
  curve below; *estimate* 4,000 to 6,000 pairs;
- full-named people against each other only when a name rule, a metadata rule or a merge candidate
  fires, or when the pair is a mutual top-3 neighbour above the similarity that 95% of known same-person
  pairs reach (name changes, married names); *estimate* 500 to 1,000 pairs.

**What the shortlist misses: estimated before any paid step, then again after the fingerprints.
Always stratified by name status (full / first name only / none), and always counted in missed
*persons* (clusters), not missed pairs.** A missed pair inside a cluster that is joined anyway costs
nothing.

1. **Anchor test with the names held out (main estimate).**
   - Take tellings whose identity we know from a name: a one-word name or a self-introduction that
     matches one existing person, or a title or description that names them.
   - Hide every name from the shortlist inputs.
   - Measure how often a telling of that person is among the k neighbours.
   - This is the closest stand-in for an unnamed telling, and it is measured on the stratum that
     matters.
2. **Recall on known positives, different channels only.** Known same-person pairs (linked tellings of
   one person) on *different* channels. Same-channel pairs are reported too, but they flatter recall.
3. **Before any spend**, both run on the free TF-IDF neighbours of the existing summaries, and on a
   `text-embedding-3-small` embedding of the same summaries (about $0.03; yes given 2026-12-10).
   That shows the shortlist method working before the fingerprint pass is paid for.
4. **After the fingerprints**, both are repeated on the real shortlist.
5. **Capture-recapture is secondary only.**
   - Name rules and the shortlist both catch the easy pairs (same name, same channel), so it
     underestimates misses.
   - It is undefined for unnamed tellings, which no name rule catches.
   - It is reported for full-named tellings only, as a lower bound on misses.

The miss estimate enters the witness interval (§8) as a rate of missed *persons*.

---

## 5. Paid steps and prompt outlines

All Haiku 5.5 work goes through the Batches API, with the model read from env variables
(`IL_MODEL_FINGERPRINT`, `IL_MODEL_COMPARE`), never written in code. The prompts are versioned files
in `scripts/identity-linking/prompts/` with JSON-schema outputs, and every raw response is stored.
Every run starts with `--estimate`, which uses the free `count_tokens` endpoint and prints the
expected cost, the worst case (every request at max_tokens plus 10% retries) and the proposed cap.
Then I stop and ask. A run submits only after your yes, with a dollar cap.

### 5.1 Fingerprint pass (`fingerprint-v1`), one request per video, read once

**Input:** the whole transcript, title, channel and description. No existing link or name list is
given, so the reading stays independent of the links being checked.

**Output:**

- `experiencers[]`: everyone in the video who tells an NDE (their own or someone else's). For each:
  - `label` (own / reading / retelling / mention / unsure, as defined in §1), `is_main`;
  - `stated_name` with source (self-introduction / host / title / description / none) and a quote
    when spoken;
  - `start_quote`, where their account begins.
- Per experiencer, one `fingerprint` per NDE told (a person who describes two NDEs gets two):
  - `summary`: 120 to 200 words, third person, **self-contained**: every person, place and object is
    named or described. "Saw people in the place" fails; "saw deceased relatives, including her
    grandmother, on the other side" passes.
  - `facts`: gender (only if stated), age at the NDE, year or decade, country/city/hospital, cause in
    the f0 categories plus the specific cause, setting, how long they were gone if stated. Each has a
    quote or `null`. Nothing is guessed.
  - `met`: who they met, with relation and name if given, in the n1 categories.
  - `distinctive`: 3 to 8 details unlikely to appear in other NDE accounts, each a self-contained
    sentence with a quote and a rarity tag (common / uncommon / rare). The prompt lists features that
    are **common** and never count as distinctive unless their content is specific: light, tunnel,
    peace, life review, leaving the body, seeing the body, deceased relatives in general, being told to
    go back, a border. Examples are made up and checked against the pilot sample (as in the study).
  - `identity_clues`: profession, books, organisations, family members named, earlier media, each with
    a quote. Used for linking; shown on no page.
  - `other_ndes_mentioned`: count and a one-line description.

**Settings, sized from the study's evidence, not hoped for.** In the study, S2 at 16,000 max_tokens had
74 of 114 answers cut off (58 with no answer text), and the 10% retry allowance covered 12. S3's 95th
percentile was 22,900 output tokens, its longest 33,100. So:

- **The pilot runs at max_tokens 64,000**, so nothing is cut off and the true output length is
  measured.
- **Default arm: effort low**, with a compact output schema (the limits above: 3 to 8 details, 120 to
  200 words). The pilot also runs **effort medium** for comparison.
- **The full run's max_tokens** is set from the pilot: the maximum it saw, × 1.5, rounded up, at most
  64,000. A cut-off answer is retried once at 64,000. A cut-off answer is counted as a failure; it is
  never used as an answer.
- **Errored or expired batch items** are retried within the retry allowance. What is left after the
  retries is counted as "not read" in the flow table. Those videos keep their version-0 link and are
  flagged; nothing is dropped silently.

### 5.2 Compare (`compare-v1`), one request per candidate pair

**Input:** fingerprints A and B (order from a recorded coin), each with detail ids and stated names
with their sources, plus how common each coded fact is in the corpus, computed by code (for example,
"met a grandmother: n% of tellings").

**Output:**

- `story_verdict`: same story / different story / unsure;
- `person_verdict`: same person / different person / unsure;
- `matched`: pairs of detail ids, A to B, each with a one-line note;
- `conflicts`: field, A value, B value, hard or soft;
- `name_relation`: same / variant / different / absent;
- `reason`: at most 60 words.

The model cites detail ids whose quotes were already verified, so a comparison adds no new quotes.

**Rules in the prompt:**

- weigh distinctive details over common ones: a car-crash NDE where she meets her grandmother is common;
- a name match alone is never enough;
- a different name is not proof against: nicknames, married names, a host's mistake;
- when in doubt, answer unsure.

**Code rule on the answer (lean toward not merging):** "same person" stands only if there are at least
2 matched details, each with a verified quote on **both** sides and tagged uncommon or rare by at least
one side, and no hard conflict. Otherwise it becomes unsure. "Same story" also needs "same person".

**Settings:** effort low by default; max_tokens 16,000 in the pilot. For the full run it is set like
the fingerprint pass, from the pilot's maximum × 1.5, with one retry at double.

### 5.2b Person-against-person compare (`compare-persons-v1`)

Used when one telling is proposed for two persons (§6, step 4), and for joining two groups (§6,
step 3).

- **Input:** up to 3 story representatives of each person: fingerprints, names and their sources.
- **Output:** the same fields as §5.2, at the person level. The same code rule applies (2 or more
  matched uncommon details, quoted on both sides; no person-level hard conflict).

### 5.3 Evidence check for unsure pairs (`compare-evidence-v1`)

The same question, plus about 150 words of transcript around each cited quote on both sides. Any new
quote is checked one at a time (§5.4). Only pairs that are still unsure after this go to you.

### 5.4 Quote checking (lesson: about 3% of quotes are slightly misquoted)

**Copied from the Retelling Study** (your note of 2026-12-10). Sources: the exact matcher
`scripts/book-tally/lib/quote.ts` (on `staging`: checked, it is there) and the tolerant rule in
`scripts/retelling-study/s4/v3-logic.ts` at commit `2a7678c` on `claude/intelligent-gates-9pfm8m`
(checked: the commit exists there and is not on `staging`). The port is one small module that cites
that file and commit in its header, so the two copies can be compared later.

- **Each quote is checked on its own.** One bad quote never fails a whole answer.
- **Exact first**, with the `quote.ts` normalisation.
- **Otherwise the tolerant rule:**
  - drop a fixed list of fillers from both sides: uh, um, like, so, then, just, literally, now,
    you know, I mean;
  - then accept the quote only if **all** of these hold:
    - it is at least 8 words, and at least 5 after the fillers are dropped;
    - at most max(1, 10% of its words) differ;
    - the best match is the only one in that speaker's own words;
    - it matches its own telling strictly better than any other text it could be confused with. In a
      reading, that is the other speakers' words in the same video; in a compare, the other video
      of the pair.
- **Every tolerant match is recorded and counted** (`il_quotes.match = 'tolerant'`, with the word edits).
- **The study used that rule only for start quotes** and kept evidence quotes exact. Here it would also
  apply to detail and name quotes, so it is calibrated in the fingerprint pilot first: every tolerant
  placement among the pilot's quotes (expected 30 to 60) goes to the blind marker, who asks "is this
  the same passage, saying the same thing?" The rule is used for evidence quotes only if at least
  95% pass. Otherwise evidence quotes stay exact, and the tolerant rule is kept for start quotes only.
- **Attribution: a quote must lie inside its own experiencer's span.**
  - Spans are tiled from the `start_quote`s, as in the study's `tiled-v1` rule: one experiencer's span
    runs from their start to the next experiencer's start.
  - A quote found only outside its span (the host, the other guest) fails as `outside_span`. The host's
    words never count as the experiencer's evidence.
  - In a one-experiencer video the span starts at that experiencer's start quote, so the host's
    introduction is not inside it.
- Each quote is recorded in `il_quotes`: exact / tolerant / outside_span / failed.
- A failed quote voids only its own field. The detail stops counting as evidence and is counted, but
  the rest of the answer stands.
- An answer is retried only when more than 20% of its quotes fail.

### 5.5 Cluster check (`cluster-check-v1`)

Any proposed cluster that the rule in §6 cannot settle by itself. The check runs on **story
representatives**, not on every telling: a 38-telling profile with 2 stories sends 2 fingerprints. So
the whole cluster is seen at once, at most 12 representatives. Over 12 goes straight to your review.
The answer either confirms the cluster or proposes a split. Disagreement goes to you.

---

## 6. Cluster rule (goal 5: matching is a cluster problem)

**Nodes** are readings: one per experiencer per video, whatever their label. An `own` or `reading` node
carries the experiencer's own words and can join a person. A `retelling` or `mention` node can attach to
the story it concerns; it never counts as a witness and never joins a person by itself.

**Groups.** Version 0 enters as *groups*, not as edges: each version-0 person is one group. A group is
a starting point, not a verdict (§3: every old link is re-checked).

**Positive edges:**
- a code-ruled "same person" (§5.2 or §5.2b);
- a confirmed re-upload.

**Negative edges (cannot link):**
- "different person";
- two **distinct experiencers in the same video**, each `own` or `reading` (two written accounts read in
  one video are two people; a host's retelling in that video is not blocked from the guest's story);
- a **person-invariant** conflict with verified quotes on both sides: stated gender, derived birth year
  more than 10 years apart, two different self-stated full names with no sign of a name change.
  Age and year at the NDE never make a person-level cannot-link; they only block "same story" (§4).

**Steps:**

1. **Split check inside each version-0 group.**
   - A member with a "different person" verdict to its nearest same-group telling, or a person-level
     conflict, leaves the group as unsure and goes to review.
   - An "unsure" verdict goes to the evidence check (§5.3), then to review if still unsure.
   - A member is never moved silently.
2. **Joining.** Two groups, or a group and a lone telling, join only if all of these hold:
   - (a) **no negative edge** between them;
   - (b) either **at least 2 positive edges** that use different tellings on **both** sides, or a
     **person-against-person check (§5.2b) that says "same person"**;
   - (c) no group is joined through a single telling that is the only link: no bridges. Two triangles
     tied by one edge do not join.
   This is checked between groups, after each round of joins, until nothing changes. So a chain
   A–B–C never joins A and C unless A's group and C's group meet the rule themselves, through B's group.
3. **Conflict check on every proposed component:** any negative edge between members means it is
   **not** merged and **not** chained. The whole component goes to review, with the conflicting edges
   shown.
4. **One telling proposed for two persons:** the two persons get a person-against-person check (§5.2b).
   - If it says "same person" and step 2 holds, they join.
   - Otherwise the telling goes to review as unsure.
   - It is never given to both, and never dropped.
5. **Nothing silently dropped.** Every proposal is recorded with its outcome (joined / review / not
   joined because of a conflict / not joined because of a bridge), and the counts go in a flow table.
   The brief notes that the Retelling Study's S4 step 4 dropped about 2,600 proposals by an unrecorded
   conflict rule; here every one is counted.
6. **Size limit to your review:** any component that
   - (a) brings together 3 or more version-0 groups,
   - (b) joins two curated profiles with different full names, or
   - (c) adds more than 8 tellings to a group.
   Expected about 30 to 80 (*estimate*, set from the pilot).
7. **Stories within a person:** the same rule, run only inside one person, on story verdicts. Story
   representatives are the story's most central reading. "Another NDE mentioned" makes a second story
   possible, but only a "different story" verdict creates one. Age and year conflicts apply here.
8. A telling that joins nobody stays its own person (as today's unnamed baseline).
9. **Version 1** = version 0 + the accepted decisions. A diff table counts:
   - joins and splits;
   - relinks;
   - tellings relabelled as retellings or readings;
   - tellings not read.

## 7. Embedding choice

**Chosen (2026-12-10): OpenAI `text-embedding-3-small`** (1,536 dimensions), the model this app already uses for
search (`src/lib/pipeline/intake.ts`, `src/lib/ai/pricing.ts`: $0.02 per million tokens). The id comes
from env `IL_EMBED_MODEL` and the key from `OPENAI_API_KEY` (already set). Two embeddings per reading
(identity card about 400 tokens, summary about 250), so about 3.9M tokens: **about $0.08**, worst case
$0.20. The neighbour search runs locally (5,940 × 5,940 cosine is small); the vectors are kept in the
gitignored output folder, with the model id and file hash recorded on the run.

**What it sends to a second provider:** the derived identity cards and summaries of public videos (no
transcripts). **Anthropic has no embedding model.**

---

## 8. Witness count and its uncertainty (goal 7)

For a frozen version:

- **Point count:** persons with at least one `own` or `reading` telling (§1); also given with `own`
  only. Tellings that could not be read keep their version-0 link under the label `not_read` and are
  reported apart, never counted silently as `own`.
- **Bounds from unresolved review items:** the lower bound merges every unsure same-person pair still
  open; the upper bound merges none.
- **Error-adjusted 95% interval** (bootstrap over each audit sample, all sources together):
  - false joins, from the final audit of the automatic joins (each one hides a witness);
  - wrong carried-forward links, from the final audit's "carried" stratum (a wrong link can hide a
    witness or invent one);
  - missed persons, from the anchor test with names held out (§4): an unnamed telling that belongs to an
    existing person but stays its own person adds one witness too many. This is counted per person,
    not per pair.
- **Breakdowns:** by NDE flag; and named, first-name-only and
  unnamed persons separately.
- **Story count:** reported alongside, with the same treatment.

---

## 9. Review and the final audit (goal 6)

- **You review:** pairs still unsure after §5.3, conflict components, and components over the size
  limit (§6, step 6), on a local marking page built like the study's s6 pages, with quotes and time
  codes. *Estimate:* 150 to 400 items. The pilot gives a firmer figure.
- **Blind audit of the decisions:** seeded samples, marked by the same blind-marker arrangement as §3
  (your choice there carries over), with your 20% spot-check. Q2 is split in two (decided 2026-12-10):
  "Does the linked person tell their own NDE here?" (a "no" is a wrong link) and "Is the linked person
  the main experiencer?" (reported, not an error in a compilation or panel).
- **You review more than first estimated:** the interim audit found readings, panels, compilations
  and mentions in about 1 in 5 linked videos, so the label check and your review list will be larger.
- **Pass bars (agreed 2026-12-10).** One bar for every identity error: **at most 2%, with
  a Wilson upper bound of at most 6%.**

| Check | Sample | Pass if |
|---|---|---|
| False join (automatic "same person" that is not) | 150 | at most 3 errors (2.0%; Wilson upper 5.7%) |
| Carried-forward old links (no pair to compare, name-checked only) | 60 | 0 errors (Wilson upper 6.0%) |
| Story grouping (two NDEs merged or one split) among automatic "same story" | 100 | at most 5 errors (Wilson upper 11.2%) |
| Telling label (own / reading / retelling / mention) | 100 | at least 91 right (Wilson lower 83.8%) |
| Speaker found (every experiencer in the video found) | 60 videos, enriched for panels and couples | at least 54 right (Wilson lower 79.9%) |
| Missed persons | from §4 | estimated and reported, not a gate |

**Pilot first.** The compare pilot is 300 seeded pairs.

- **Bar:** at least 50 automatic joins are marked; the false-join Wilson upper bound is at most 10.5%
  (0 or 1 error of 50).
- **If the 300 give fewer than 50 automatic joins:** I add seeded pairs, up to 600 in all, within the
  pilot's cap. If that is still under 50, I report and ask before going on.
- **Then:** the full compare runs only if the pilot passes. If it fails, I stop and report. I don't
  tune toward the marks.

---

## 10. Steps, counts, cost and time (goal 3)

**Prices.** Haiku 5.5 batch: $0.05 per million input tokens and $0.25 per million output tokens (half
the standard $0.10 / $0.50).

**Hidden reasoning is the main unknown.** It is billed as output. The study's Haiku runs at effort
medium, measured as output over input on whole tellings:

| Study step | Output / input |
|---|---|
| S3 | about 0.7 to 1.0 (11,300 and 15,800 output tokens on long tellings of about 15,000 to 16,000 input tokens) |
| S2 | about 1.6 (21,100 output) |
| align-v3 map | about 0.33 |

The corpus mean transcript is 9,250 tokens.

**Fingerprint cost** (5,940 videos, about 58.3M transcript tokens): input $3.7, plus output by ratio:

| Output / transcript | Total |
|---|---|
| 0.4 | $9.5 |
| 0.7 | $13.9 |
| 1.0 | $18.2 |
| 1.75 | $29.1 |

**The brief's $5 to $15 holds only if effort low keeps the output under about 0.7 times the input.**
The pilot measures exactly this.

| Step | Count | Expected | Worst case (all at max_tokens + 10% retries) | Cap asked at its gate | Time |
|---|---|---|---|---|---|
| G1 Audit sample and marking | 193 links | $0 | $0 | – | 1 to 2 days of marking |
| G2 Migration (you run it), build, tests | – | $0 | $0 | – | build in session |
| G3 Free candidates (names, metadata, re-uploads, TF-IDF); miss estimate; summary embedding | 5,940 | $0.03 | $0.05 | $0.1 | hours |
| G4 Fingerprint **pilot**, effort low and medium, max_tokens 64k | 2 × 150 | $0.6 to $1.2 | $5.5 | $5.5 (only the actual cost stays counted afterwards) | a few hours |
| G5 Fingerprint **full**, arm chosen at the pilot | about 5,800 to 5,940 | **$9.5 to $18** (ratio 0.4 to 1.0) | tranche of 1,000 at max_tokens 16k / 24k / 32k: $5.1 / $7.3 / $9.5 | per tranche, under the spend rule | 5 to 7 batches |
| G6 Embeddings | about 11,900 texts, 3.9M tokens | $0.08 | $0.2 | $0.3 | minutes |
| G7 Compare **pilot** | 300 (up to 600) pairs | $0.25 to $0.5 | $1.4 to $2.8 | $2.8 | an hour |
| G8 Compare **full** + person checks + evidence + cluster checks | *estimate* 9,000 pairs + about 1,100 checks | $6.5 to $12 (1,500 to 4,000 output tokens a pair) | per tranche | per tranche | hours |
| G9 Your review; blind audit | 150 to 400 items; 470 audit items | $0 | $0 | – | days of marking |
| G10 Link version 1, counts, page data, study diff | – | $0 | $0 | – | hours |
| Reserve (retries, re-runs of failed items) | | $2 | | | |
| **Total** | | **$19 to $34** | | **$40 hard** (raised from $30 on 2026-12-10) | |

**Reading:** with the budget at $40, the plan fits at every measured output ratio up to about 1.0
(S3-like output at effort medium) with the compare at up to 4,000 output tokens a pair. At an S2-like
ratio of 1.6 or more it is tight. The pilot settles this before the large spend.

**Spend rule (every gate):** spent + the worst case of every run in flight + the *expected* cost of
every required step still to come + a $2 reserve must be at most $40. A tranche that would break it
is refused, so the fingerprint pass can never use up the money the compare step needs. Every gate
report shows spent, committed, expected remaining and left.

**Tranches.** max_tokens for the full fingerprint run = the pilot's maximum × 1.5. Tranches are sized
so each one's worst case fits the spend rule (about 1,000 tellings each at 24k). One yes from you
can cover all the tranches of a step, under one total cap. The code stops between tranches if the
projection breaks the rule.

**Stop rule after the pilot:** if the measured pilot projects the whole plan (every step expected +
reserve) above $40, I stop and offer these levers, cheapest first:

- a smaller output schema;
- smaller shortlists (fewer compares, at the recall cost shown by the miss estimate);
- leave out the obe/sde/ste/adc-typed clear-NDE videos (639);
- raise the budget.

**Fingerprint pilot sample (150):**

- all 98 Retelling Study pilot tellings (their S2 speaker spans and narrated-reading flags check the
  speaker step; their S4 same-event verdicts give a first check of the compare prompt);
- 52 more, seeded, all in scope: 20 unnamed, 15 first name only, 10 whose title or description suggests
  two speakers, 7 at random.

**Pilot gates for the fingerprint (per arm):**

- **no answer cut off at 64k;** output length reported (mean, 95th percentile, maximum);
- quotes verified: at least 95% per quote, exact or tolerant. Tolerant placements are calibrated as in
  §5.4;
- the main experiencer agrees with S2's target person on the 98;
- the narrated readings agree with S2's flags;
- a blind-marker check of 50 fingerprints: self-contained and accurate in at least 45.

**Choosing the arm:** effort low if it passes every gate. If only medium passes, I report the
projected total against the $40 and stop.

---

## 11. Impact on the Retelling Study

- **Nothing changes in `rt_*`.** This project reads `rt_snapshot`, `rt_segments`, `rt_details` and
  `rt_alignments` only, to check its own pilot.
- **Cohort.** The study's cohort is frozen from version-0 links (5,523 videos, 3,229 people; S1
  618 people, 1,784 tellings). When version 1 exists, a free diff report gives, for cohort people only
  and as aggregates:
  - tellings that version 1 links to someone else (wrong links);
  - cohort people merged with each other or with others;
  - people who gain tellings (unnamed → named), which could change the cap-of-4 selection;
  - tellings relabelled as retellings or readings;
  - people with two or more stories (pairs across stories are not the same event).
- **Snapshot: your decision then, not now.**
  - Option A (recommended): keep the frozen cohort for the confirmatory analysis and use version 1 only
    to exclude tellings it shows are wrong links or retellings, logged in a §13 row.
  - Option B: re-snapshot on version 1. This is a protocol change that redoes S0/S1, and S2 to S4 for
    changed people, at the study's cost.
  - I recommend B only if more than 2% of cohort tellings change person.
- **Budget.** Separate. This project spends nothing from the study's $100, and the study's runs are
  not reused as paid work here.
- **Hold.** The study's full run stays on hold until version 1 is frozen. *Estimate:* about 1 to 2 weeks
  of calendar time, most of it marking and review.
- **Leads.** The 11 same-event "no" pairs are marked in the audit (§3) as leads. If any is a wrong link,
  I report it before acting, because it touches the frozen cohort.

---

## 12. Risks and how the plan meets them

| Risk | What could happen | Mitigation |
|---|---|---|
| False merge | two people with similar stories become one, and the count drops | embeddings only shortlist; the code rule needs 2 or more matched uncommon details with verified quotes on both sides and no hard conflict; a join needs 2 or more positive edges through different tellings, or a person-vs-person "same", and no bridges (§6); conflict checks; size limit to review; audit bar at most 3 of 150 |
| Two experiences of one person | a second NDE is merged into the first story, or split into a new person | one fingerprint per NDE told; `other_ndes_mentioned`; story verdict separate from person verdict; "different story" never splits a person |
| Same name, different person | exact-name links join strangers (most exact links were in the deleted channel, now out of scope) | stratum B audited (40 of the 84 in scope); a name match is never enough; person-invariant conflicts (gender, birth year more than 10 years apart, different self-stated full names) block a pair; age at the event, year and cause block only "same story" |
| Different names, same person | nickname across families (the Roberta/Bob example), married name, a misspelling | cross-family nickname rule; name variants are not cannot-links; mutual-neighbour rule for full-named pairs |
| Retellings | a host or relative telling someone's NDE is counted as a witness | `label` per experiencer; the speaker gate in the pilot; only `own` and `reading` count, and counts are also given with `own` only |
| Two experiencers in one video | one link covers two people, or both are merged | `experiencers[]` per video; two distinct `own` tellers in one video is a negative edge (a host retelling is not); speaker check with panels oversampled |
| Tellings the shortlist misses | real links never compared, so the count runs high | several sources (names, metadata, re-uploads, TF-IDF, two embeddings); neighbours de-duplicated per person; the anchor test with names held out, counted in missed persons and by name status, run on free sources before any spend and again after fingerprints; capture-recapture only as a secondary lower bound; missed persons enter the count's interval (§8) |
| Haiku misquotes (about 3%) | good answers thrown away, or false absences | per-quote check, exact then tolerant (both conditions); attribution must fall in the speaker's span; tolerant use on evidence calibrated in the pilot; a failed quote voids one field only |
| Cut-off answers | a long reading stops at max_tokens and loses data (the S2 failure) | pilot at 64k; full run at the pilot's maximum × 1.5; one retry at 64k; anything still cut off counts as "not read" and keeps its version-0 link |
| Carried-forward old links | an old link no pair ever re-checks stays wrong | a "carried" stratum in the final audit (0 errors of 60) and in the count's interval |
| Pairwise conflicts dropped | true matches lost silently (as in S4 step 4) | every proposal has a recorded outcome; conflicts go to review, never dropped |
| Cost overrun from reasoning tokens | the fingerprint pass alone takes most of the budget | two-arm pilot at max_tokens 64k measures the output ratio first; the spend rule reserves the expected cost of every remaining step; tranches with worst-case caps; stop and offer levers if the projected total passes $40 (§10) |
| Long transcripts | about 100k tokens crosses Haiku's higher price tier | counted per request at the estimate; at most a handful (*not verified*) |
| The marker is an AI | a Claude model judging Claude output | your blind 20% spot-check with kappa; caveat in every report |
| Privacy | linking unnamed tellings to named people | in scope by your decision (a public telling of the same story); identity clues are stored in the database, never in the repo; reports are aggregates; no production page changes without your go |

---

## 13. Your decisions (2026-12-10)

1. Scope: all clear NDEs, `possible_nde` out, the deleted channel out (§0).
2. Merge pairs: not a question for this project; they are redone in the Retelling Study after
   version 1. The open pairs stay a free candidate source only (§4).
3. Marking: the blind AI marker plus your blind 20%; it does not count against the budget (§3).
4. Pass bars in §3 and §9: agreed, so they are fixed before any sample is drawn.
5. Embeddings: OpenAI `text-embedding-3-small` (§7).
6. The Retelling Study branch is not on `staging`: I copy the quote rule, citing its source (§5.4).
7. Budget: **$40**.
8. The $0.03 summary embedding before the large spend: yes (§4).

**After the audit gate (interim AI-marker results in `AUDIT-v1-interim.md`):**

9. The stop rule fired (stratum A: 6 wrong links in 60). Go ahead: the pipeline re-checks every old
   link and labels every telling, which covers what the audit found.
10. Readings of the experiencer's own written account count as witnesses (§1).
11. The final audit (§9) splits Q2 into "Does the linked person tell their own NDE here?" and "Is the
    linked person the main experiencer?", so compilations and panels are not scored as wrong links.
12. A `mention` label for videos that only mention an NDE (§1).

**Not verified in this session:**

- how many transcripts cross the 100k-token tier (the 60-transcript sample's maximum was 27,377 tokens;
  the longest transcript, 319,636 characters, is about 100k tokens at the measured 3.2 characters a
  token);
- the effort-low output ratio for Haiku 5.5 (no measurement yet; the study only ran medium);
- the re-upload count;
- every count marked *estimate*.

---

## 14. Review findings and where each is answered

The reviewer marked 5 findings as blocking, 9 as should-fix and 2 as nits. Two points were disputed
with evidence and the wording was tightened instead.

| # | Finding | Kind | Where answered |
|---|---|---|---|
| 1 | 16k max_tokens repeats the S2 cut-off failure; budget optimistic | blocking | §5.1 settings, §10 (pilot at 64k, ×1.5 rule, measured-ratio cost table), §12 |
| 2 | The spend rule must reserve the cost of the steps still to come | blocking | §10 spend rule |
| 3 | Age and year must not block a person | blocking | §4 blocking split, §6 negative edges, §12 |
| 4 | Old links trusted without a check (loophole) | blocking | §3 (every old link re-checked), §9 carried stratum, §8 interval |
| 5 | The anti-chaining rule still chains through bridges | blocking | §6 step 2 (two positive edges via different tellings, no bridges), steps 3 and 4 |
| 6 | Large profiles vs the 12-member cluster check | should-fix | §5.5 story representatives, §6 step 6 size limit |
| 7 | The same-video negative edge only between `own` tellers | should-fix | §6 negative edges, §12 |
| 8 | Capture-recapture misapplied | should-fix | §4 miss estimate (anchor test first, stratified, per person, before spend; neighbours de-duplicated; capture-recapture secondary), §8 |
| 9 | Tolerant rule needs "and"; attribution spans | should-fix | §5.4 |
| 10 | Stratum B effective n; C as a census; kappa instability; blinding leaks | should-fix | §3 |
| 11 | Pilot bar when there are fewer than 50 automatic joins | should-fix | §9 pilot rule |
| 12 | Compare cost optimistic | should-fix | §10 (1,500 to 4,000 output tokens a pair; $6.5 to $12) |
| 13 | Stable ids; freezing as an appended row; uniqueness | should-fix | §2 |
| 14 | Person-level output path must be gitignored | should-fix | header, §2 |
| 15 | Claims: the 2,600 figure; §8a acceptance; ratios | nit | 2,600 is from your brief (§6 step 5 says so); §8a acceptance is the PROTOCOL §13 row "Amendment to §8a", 2026-12-09 (§3); ratios corrected to about 0.7 to 1.0 for S3 and 0.33 for the map (§10) |
| 16 | Missing rule statements; gate report format; errored batch items | nit | header working rules; §5.1 (errored and expired items) |
