# Retelling Study: code (S0 snapshot, S1 prepare)

Code behind `research/retelling-study/PROTOCOL.md` (frozen 2026-12-07) and `PREREGISTRATION.md`.
This folder currently holds the two stages that need **no AI and no spend**:

| Stage | Script | What it does |
|---|---|---|
| S0 Snapshot | `s0/snapshot.ts` | Freezes the eligible video list, person keys and transcript SHA-256 hashes (PROTOCOL section 3) |
| S1 Prepare | `s1/prepare.ts` | 1,000-word minimum, duplicates, English check, people with 2 or more tellings, cap of 4, teller profile, stated recording dates (sections 4 and 5) |
| Duplicate-threshold check | `s1/dup-borderline.ts` | The same-person pairs nearest the two thresholds of the duplicate rule (coverage 0.27, 50-word run), for the by-hand check (section 4.2) |
| Duplicate-check marks | `s1/import-dup-marks.ts` | Imports the owner's round-1 and round-2 duplicate marks into `rt_marks` (dry run by default; `--write` appends) |
| Duplicate-check rounds 1 and 2 | `dupcheck/` | The scripts that chose the pairs the owner marked, with a README on how to rerun them (read-only) |
| Pilot sample | `s1/pilot-sample.ts` | 36 people, 12 per group (section 8a) |

S2 to S7 (segment, extract, align, hand checks, analysis) are not built yet. The migration already
holds the tables they need.

The pipeline follows the book-tally rules (`scripts/book-tally/README.md`, `SPEC.md`): append-only
tables, run ids, deterministic and resumable scripts, every number traceable. Shared code is
**imported from `../book-tally/lib/`** (transcript tier order, quote normaliser, env, CLI plumbing,
paging helpers), not copied.

## Safety rules built in

- **No model is called by anything here.** There is no Anthropic client code in S0 or S1. Model ids
  are never written in code: `RT_MODEL_SEGMENT` (S2, S3) and `RT_MODEL_ALIGN` (S4) are read from the
  environment by `lib/env.ts` and are required only when a stage is about to use them. A test fails
  if a model id appears in any source file.
- **Writes only to `rt_*` tables, only by INSERT.** `lib/supabase.ts` wraps the service-role client:
  every other table (and every `bt_*` table or view) is select-only; on `rt_*` only select and insert
  exist; `update` exists only for `rt_runs` bookkeeping columns; `upsert` and `delete` do not exist;
  `rpc` is unavailable. The database enforces the same by trigger (migration). Tests scan the source
  for any other write path.
- **`--dry-run` is the default** for S0. S1 writes to the database only with `--write`, and then only
  one `rt_runs` row. `--from-db-preview` never writes at all.
- **The migration is never applied by this code.** The owner applies
  `supabase/migrations/20261207_001_retelling_study.sql` after review. Staging and production share
  one database, so applying it is a production change (it only adds eight `rt_*` tables, one view and
  two `rt_*` trigger functions; it touches no existing object).
- **Transcript text is never printed or stored.** It is read, hashed or tokenised, and dropped. The
  only transcript-derived text written anywhere is the short shared excerpt in
  `out/dup_borderline_pairs.csv` (gitignored), which the owner needs for the by-hand check, and `s1/import-dup-marks.ts` never prints it.
- **S7 must NEVER publish anything per person keyed by `person_code`** (no per-person score, rank, count,
  example or table row; aggregates only, PROTOCOL section 11). The public manifest pairs each code with
  video ids, so a per-person figure keyed by code can be traced back to a named person through the video.
- **No names in public files.** `results/snapshot-manifest.csv` has video id, pseudonymous person
  code, transcript hash, word count and upload date only. Outputs in `out/` have person codes and
  video ids; the dup-borderline file also has titles, because the owner has to see them.

## Running (all read-only unless `--write`)

Environment: `NEXT_PUBLIC_SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` (or `SUPABASE_SERVICE_KEY`).

```bash
R="npx ts-node --transpile-only --project scripts/tsconfig.json scripts/retelling-study"

$R/s0/snapshot.ts --dry-run                 # counts + flow table; writes nothing (also the default)
$R/s1/prepare.ts --from-db-preview          # S1 on a read-only recomputation of the S0 eligibility
$R/s1/dup-borderline.ts --from-db-preview   # out/dup_borderline_pairs.csv
$R/s1/import-dup-marks.ts                   # dry run: what the two marks files would add to rt_marks (no database access)
$R/s1/pilot-sample.ts --from-db-preview     # out/pilot_sample.csv (prints the seed)
```

After the owner has applied the migration and approved the dry run:

```bash
$R/s0/snapshot.ts --write                   # rt_runs + rt_snapshot rows + results/snapshot-manifest.csv
$R/s1/prepare.ts --write                    # reads rt_snapshot, verifies every transcript hash; one rt_runs row
$R/s1/dup-borderline.ts                     # same, from the frozen snapshot
$R/s1/pilot-sample.ts
$R/s1/import-dup-marks.ts --write           # appends the duplicate-check marks to rt_marks (skips identical rows already there; refuses on a different answer)
```

Tests (no network, no database):

```bash
npm run test:retelling-study
# optional, needs a local Postgres server binary dir; runs the migration, its rollback and a behaviour
# test against a THROWAWAY cluster (never the real database). Postgres refuses to run as root:
runuser -u postgres -- env PGBIN=/usr/lib/postgresql/16/bin PGRUN=/var/lib/postgresql/rt-pg-scratch \
  bash scripts/retelling-study/tests/sql/run-local-pg.sh
```

## S0: what is frozen, and how

Eligibility, in this order, each step counted for the flow diagram:

0. `nde_analysis.experience_type = 'nde'`
1. has an `nde_vids` row
2a. `created_at` present and readable (missing or unparsable ones are counted in their own step)
2b. `nde_vids.created_at < CUTOFF_TS` (`2026-12-07T00:00:00Z`, `lib/config.ts`, PROTOCOL section 3). A
   video ingested exactly at the cutoff is out.
3. channel is not `Life After Life NDE` (exact match; PROTOCOL section 13, post-freeze clarification 1)
4. has an accepted person link in the person map at the cutoff (section 13, clarification 2); videos with
   no link are excluded, not linked and not treated as anonymous
5. has a transcript (book-tally order: punctuated, cleaned, raw)

**The person map is rebuilt as it stood at the cutoff** (`s0/personmap.ts`), not read from the live view.
`bt_*` tables are append-only, so rows created after the cutoff can never be removed, and a refuse-if-newer
guard would block S0 for good. Instead the script reads `bt_person_links`, `bt_link_decisions`,
`bt_merge_candidates` and `bt_merge_decisions` filtered to `created_at < CUTOFF_TS` and reproduces the logic of
the views `bt_latest_link_decision`, `bt_latest_merge_decision`, `bt_person_canonical` and
`bt_effective_person_map` (migration `20261118_001_book_tally.sql`) in TypeScript:

- the latest decision (highest id) per link or merge candidate wins; only `accept` links count; `merge`
  decisions are undirected edges and connected components are one person (transitive);
- a video with several accepted links takes the best source: `profile_video_ids` > `exact_name_match` >
  `transcript_self_name` > anything else, then the lowest link id;
- the canonical key of a merged group: `profile:` first (lowest numeric id), then `named:`, then `anon:`;
  ties lexicographic (JavaScript string order; the view uses the database collation, which can differ only
  for keys with unusual characters);
- a decision, link or candidate made at or after the cutoff does not exist for this purpose.

Every `--dry-run` and `--write` report prints the rebuilt map against the live `bt_effective_person_map` and how
many videos differ (expected 0 while nothing changed after the cutoff; a non-zero count is reported, not
refused, because the snapshot deliberately uses the rebuilt map). The counts are stored in
`rt_runs.params.person_map`. The TypeScript is tested against the view's rules with synthetic data; the live
comparison is the check against the real database.

Recorded per video: person key (`profile:<id>`, `named:<name>`, `anon:<video>`), pseudonymous person
code, transcript column, SHA-256 of the exact transcript text (UTF-8, untrimmed), word count
(whitespace-delimited tokens of that text), upload date (`nde_vids.date`), ingestion time, title,
channel, description, cutoff.

- **Person codes** `P0001`, `P0002`, ...: people are ordered by `sha256(seed NUL person_key)` and numbered.
  Deterministic for a given seed and set of people, independent of input order. The seed
  (`rt-snapshot-v1`, `--seed`) is stored in `rt_runs.params`. The code-to-key mapping exists only in
  `rt_snapshot`.
- **Idempotent, resumable.** The run id (`rt-s0-20261207`) is fixed. A re-run with identical inputs
  adds nothing. A crashed run is resumed by inserting only the missing rows. Different inputs under
  the same run id are refused (compared by the manifest hash). A second S0 run id is refused: the
  snapshot is frozen once. A published manifest that differs is never overwritten.
- **Incomplete snapshots are refused.** S1 (`readSnapshot()`) only uses an S0 run whose `rt_runs` row is
  `completed`, whose `rt_snapshot` row count equals `params.summary.videos`, and whose rows rebuild the recorded
  manifest SHA-256. Otherwise it stops with `IncompleteSnapshotError` listing every reason.
- **`verifySnapshotHash()`** (`lib/snapshot.ts`) is the check later stages call. It compares the
  current transcript's column and SHA-256 with the frozen ones and throws `SnapshotHashMismatchError`
  (naming video ids, never text). `fetchVerifiedTranscripts()` does the fetch and the check together
  and is the only way S1 reads transcripts in frozen mode.

## S1: steps, thresholds and rules

All constants are in `lib/config.ts` / `lib/language.ts` with their protocol section.

| # | Step | Rule |
|---|---|---|
| 1 | Group by frozen `person_key` | `anon:*` are one video each and never in the cohort |
| 1b | People with one video in the snapshot | dropped here so their transcripts are never read; identical outcome to step 4 for them |
| 1c | Minimum length | a telling with **fewer than 1,000 tokens** (`MIN_TELLING_WORDS`, whole transcript, the duplicate-rule tokenizer below) is excluded before the duplicate step and counted as its own flow step. Listed in `out/s1_short_tellings.csv`. |
| 2 | Duplicate recordings (rule of 2026-12-07, PROTOCOL sections 4.2 and 13) | Two tellings by the same person are the **same recording** when, on the tokens of each transcript with the **first 500 tokens skipped** (`DUP_SKIP_WORDS`), the in-order matching blocks of **5 or more** tokens (`DUP_MIN_BLOCK`) cover **>= 0.27** (`DUP_COVERAGE_MIN`) of the **shorter** skipped sequence **and** at least one matching block is **>= 50** tokens (`DUP_LONG_RUN_MIN`). Both limits inclusive. Matching blocks are those of Python `difflib.SequenceMatcher(None, a, b, autojunk=False).get_matching_blocks()`, ported in `lib/difflib.ts` and checked block for block against Python in `tests/fixtures/`. Tokenizer (`dupTokens` in `lib/text.ts`, the calibration's tokenization; it matches the calibration for the coverage figures, while the longest-run figures on the marking page were measured on timestamped caption words, see PROTOCOL section 13): NFKD, drop every non-ASCII character, lowercase, `[a-z0-9']+`. Same-recording pairs are grouped **transitively** (union-find over every pair that satisfies the rule): chains are one recording, so A~B and B~C make A, B and C one group even when A and C do not match (PROTOCOL section 13). Only the **earliest upload of each group** is kept (ties by video id); the rest are removed, independently of the order the videos are read in. `out/s1_duplicates_removed.csv` names, for every removed video, the kept video of its group, the group size and the evidence pair (`evidence_with`, with its coverage and longest run; `words_kept` is the length of the kept video, while `coverage` and `longest_run` belong to the evidence pair, so on indirect rows (`linked_via` not `direct`) the evidence pair is (`evidence_with`, removed) and `words_kept` is not one of its two lengths); `linked_via` is `direct` when the removed video matches the kept one itself, otherwise the videos that link it to the kept one (kept > ... > removed, e.g. `B` or `B > C`). The S1 log counts the groups, how many are chains (some pair of members does not match: A~B, B~C, A!~C) and how many removed videos match the kept video only through another member. A clip cut from a longer interview is the same recording. |
| 2' | Lossless pre-filter and reporting | A pair is only aligned if it passes a filter that is **necessary** for the rule: a 50-token common block holds 43 consecutive word 8-grams of the first transcript that all occur in the second, so a pair without 43 consecutive 8-gram hits cannot satisfy the rule (proof in the header of `lib/dedup.ts`; `tests/dup-rule.test.ts` checks it on random pairs). For **every pair that passes**, the S1 log and `out/dup_pairs_scored.csv` give coverage, longest run, both word counts and the decision; `out/s1_duplicates_removed.csv` has kept, removed, coverage, longest run, word counts, group size, evidence pair and `linked_via` (above). S1 aligns the **earlier upload first**, while the calibration aligned by **lower video id**; coverage differs by at most 0.001 on the overlapping pairs. The old Jaccard / containment rule and its files are gone. |
| 3 | English check | stop-word ratio (stop-word tokens / all tokens) **< 0.30** is excluded. List of 75 English function words in `lib/language.ts`, chosen to avoid words common in other languages ("a", "me", "no", "in", "an", "die", "son"). English text scores about 0.40 to 0.50 with it. **Not calibrated on the archive.** Every video within 0.05 of the cut, kept or excluded, is listed (console and `out/s1_language_flags.csv`) for the owner to look at. |
| 4 | People with >= 2 remaining tellings | |
| 5 | Cap of 4 | earliest, latest, and the two interior tellings closest to 1/3 and 2/3 of the time span, filled one after the other. Time is the upload date (`nde_vids.date`, falling back to ingestion time when missing). Ties (equal dates or equal distance) are broken by `sha256(cap-seed, person_key, video_id)`, seed `rt-cap-v1`, so the result does not depend on input order. |
| 6 | Teller profile | tellings in the snapshot; book / speaking-career mention by regex (`lib/profile.ts`) over `experiencer_profiles.bio`, `.summary`, `.offerings` (as JSON text) and the video descriptions, reported separately for profile and description text (descriptions are written by hosts and can promote the host's own book). Conservative phrase matching, not bare words ("my new book", "bestselling author", "keynote speaker", "speaking engagements"). |
| 7 | SET_PIECE | `lib/setpiece.ts` `findSetPieces()`: 12+ word runs identical (after normalisation) in at least two of a person's tellings; returns the runs, their word counts, the other tellings that share them and a per-telling share. **Not run in S1**: it must run on the experiencer's speech after S2, or interviewer boilerplate would count as rehearsal. One changed word breaks a run (conservative: can only under-count). |
| 8 | Stated recording date | regex only (`lib/dates.ts`): a recording cue ("recorded", "filmed", "interviewed on", "aired", "originally published", "live from", ...) followed within 40 characters by a date (ISO, "March 5, 2019", "5 March 2019", "March 2019", "05/06/2019", or a bare year). A bare year with no cue is **not** accepted (it may be the year of the NDE). A bracketed year in the title is reported as `inferred`. A date after the upload date, or before 1950, is rejected. The AI search of the opening minutes is out of scope here. |

Pairs (`lib/pairs.ts`): consecutive pairs in time order, plus first-to-last for 3 or more tellings.
`prepare.ts` prints how many pairs the selected tellings give.

Flow table columns: step, removed (videos), remaining (videos), people remaining, reason.

Pilot sample (`s1/pilot-sample.ts`): groups by the number of tellings after dedup and the English
check, before the cap (2; 3 to 5; 6 or more); within a group people are ranked by
`sha256(seed, person_code)` and the first 12 are taken (seed `rt-pilot-v1`, `--seed`). It refuses if a
group has fewer than 12 people unless `--allow-short`. The protocol draws the pilot from the final
cohort, which exists only after S2 event matching; this uses the S1 cohort as the frame.

The pilot script also writes `out/pilot_sample.json` (seed, frame sizes, the selected person codes per group;
deterministic bytes) and prints its SHA-256, so the S2 pilot run can record both in `rt_runs.params`.

An S1 run left `running` with identical outputs is finished (bookkeeping update to `completed`) on the next
`--write`; one with different outputs, or with status `failed`, is refused.

Duplicate check (`s1/dup-borderline.ts`): scores every pair of tellings (>= 1,000 words) of the same named person
(the pre-filter floor is lowered to a 30-word run so pairs just under the 50-word line are scored too) and writes, to
`out/dup_borderline_pairs.csv`, the 10 pairs nearest each threshold in four groups: `coverage_below` and
`coverage_at_or_above` (among pairs with a run >= 50) and `run_below` and `run_at_or_above` (among pairs with coverage
>= 0.27), each with coverage, longest run, word counts, titles and a short excerpt of the longest shared run.

**Limits of the `run_below` group:** the pre-filter floor (`DUP_BORDERLINE_RUN_FLOOR`, a 30-word run = 23 consecutive shared 8-grams) keeps every pair whose longest run is 30 words or more (difflib's longest block is the longest common substring), so no pair with a run of 30-49 is lost by it. Pairs with a longest run under 30 pass only by chance, so narrated readings (runs of 22-24 words) practically never appear in this file, which therefore cannot show how many such pairs exist. The group also shows only the `DUP_BORDERLINE_PER_GROUP` (10) longest runs under 50, so pairs with runs of 30 or more can also be cut by that cap. A transcript missing from the database is an error here, as in `s1/prepare.ts`, never an empty text.

Duplicate-check marks (`s1/import-dup-marks.ts`): reads `out/dup_marks_raw.jsonl` (round 1) and
`out/dup_marks2_raw.jsonl` (round 2), maps them onto `rt_marks` (`mark_kind` `dup_threshold`, `shown_ai_answer` false,
`sample_id` `dupcheck-r1` / `dupcheck-r2`) and prints counts by round and answer. The marker's name and the artifact's
platform user id are not stored: `marker_id` is a role code (`owner`; `second_checker_1`, `second_checker_2`, ...
numbered in order of first mark; a role with two distinct user ids is numbered too, `owner_1`, `owner_2`), and the
user id inside `fields.artifact_id` is replaced by that code. Round-1 marks get a note saying the page showed only each
video's opening ~130 words and that the marks were not used to set the rule. Round 2's `cannot_tell` answers are **not
imported**: `rt_marks_dup_target_shape` only allows `same_recording` and `different_recording` for this kind and the
migration is unchanged; they are counted and listed in the output (the raw export keeps them). If such a pair was
answered by the same marker in round 1, the round-1 row would stay the latest answer in `rt_latest_marks`; the script
prints that as `STALE ROUND 1` and `--write` refuses unless `--allow-stale-round1` is given. The narrated-reading flag
of round 2 is kept in `fields.narrated`. Only one pair was marked in both rounds (round-1 pair 18 is round-2 pair 18);
round-2 pair 15 is round-1 pair 46, which was never marked in round 1. Dry run by default (no database access;
`--check-db` adds a read-only check). `--write` inserts append-only, round 1 before round 2 (the latest row wins in
`rt_latest_marks`). **Re-imports are safe:** a row already present with the identical (round, marker, target, answer) is
skipped and counted; `--write` refuses only if an existing row for the same (round, marker, target) has a different
answer, if round-1 rows would be inserted for a marker (same `marker_id`) who already has round-2 rows (another marker's round 2 does not matter), on the stale round-1 case above, or if the `rt_*`
tables do not exist. `--marker-role owner|second_checker` imports one role's marks only (marker codes do not depend on the
filter; the round order is checked per marker, so the roles can be imported in either order), `--round 1|2` one round.

## Pending for S2 (not built)

**Narrated readings are excluded in S2.** The S2 output schema must include a boolean `narrated_reading`: true when
someone other than the experiencer reads or narrates the experiencer's written account (PROTOCOL section 13, 2026-12-07,
decision 3). Tellings with `narrated_reading` true **leave the study**, are **counted as their own step in the flow
diagram**, and a person left with **fewer than 2 tellings drops out**. S1 cannot see this (it needs the
segmentation of S2); the duplicate rule above therefore still counts a narrated reading as a telling when it decides
whether two videos are the same recording.

## Database objects

`supabase/migrations/20261207_001_retelling_study.sql` creates `rt_snapshot`, `rt_runs`,
`rt_prompts`, `rt_raw_responses`, `rt_segments`, `rt_details`, `rt_alignments`, `rt_marks` and the view
`rt_latest_marks`. Rollback: `supabase/rollbacks/20261207_001_retelling_study_rollback.sql`. Same
protections as `bt_*`: RLS on with no policies, anon and authenticated revoked, triggers block UPDATE,
DELETE and TRUNCATE on every table except the bookkeeping columns of `rt_runs` (`status`,
`actual_usage`, `actual_cost_usd`, `batch_ids`, `finished_at`, `model_version`). New `rt_*` trigger
functions only; `bt_block_mutation` is not reused. Code vocabularies (segment types, origins,
telling-level codes, change codes and subtypes, mark kinds) are CHECK constraints, plus row-shape
constraints (for example OMITTED has only the earlier detail, NOT_COVERED means "covered" is false,
blind mark kinds cannot be flagged as having shown the AI answer).

## Model settings (for S2 onward, not used yet)

Calls will go through the Message Batches API. The book-tally README (section 2) records that the 5.5
models reject any non-default sampling parameter, so **no temperature is sent** and outputs are not
bit-for-bit reproducible; reproducibility comes from the stored prompt (SHA-256 in `rt_prompts`), the
model version the API reports, the run parameters and every raw response. That rule must be re-checked
against the models set in `RT_MODEL_SEGMENT` / `RT_MODEL_ALIGN` before the first paid stage; nothing
in this folder has called an API, so it has not been re-checked here.

## Known limits

- The English threshold and the career regex are untested against real data; the borderline listing
  and the `desc_*` / `bio_*` columns are there so they can be eyeballed.
- Upload date is an upper bound on the recording date; spacing for the cap uses it because the AI
  date search does not exist yet.
- `from-db-preview` recomputes the S0 eligibility with the default seeds; the person codes it shows
  equal the ones S0 `--write` will assign only if the data and the seed are the same.
