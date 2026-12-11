# Retelling Study: code (S0 snapshot, S1 prepare, S2 segment, S3 extract, S4 align)

Code behind `research/retelling-study/PROTOCOL.md` (frozen 2026-12-07) and `PREREGISTRATION.md`.
This folder holds the two stages that need **no AI and no spend** (S0, S1) and the three that **spend money** (S2, S3, S4):

| Stage | Script | What it does |
|---|---|---|
| S0 Snapshot | `s0/snapshot.ts` | Freezes the eligible video list, person keys and transcript SHA-256 hashes (PROTOCOL section 3) |
| S1 Prepare | `s1/prepare.ts` | 1,000-word minimum, duplicates, English check, people with 2 or more tellings, cap of 4, teller profile, stated recording dates (sections 4 and 5) |
| Duplicate-threshold check | `s1/dup-borderline.ts` | The same-person pairs nearest the two thresholds of the duplicate rule (coverage 0.27, 50-word run), for the by-hand check (section 4.2) |
| Duplicate-check marks | `s1/import-dup-marks.ts` | Imports the owner's round-1 and round-2 duplicate marks into `rt_marks` (dry run by default; `--write` appends) |
| Duplicate-check rounds 1 and 2 | `dupcheck/` | The scripts that chose the pairs the owner marked, with a README on how to rerun them (read-only) |
| Pilot sample | `s1/pilot-sample.ts` | 36 people, 12 per group (section 8a) |
| S2 Segment | `s2/segment.ts` | Speaker and segment type per span, the narrated-reading flag, who the target person is (sections 6b, 7). **Paid** |
| S3 Extract | `s3/extract.ts` | Details with origin codes, telling-level codes, SET_PIECE by code (sections 6a, 6c, 6e, 7). **Paid** |
| S4 Align | `s4/align.ts` | Change codes for each pair of tellings, with the coverage rule (sections 5, 6d, 7). **Paid** |
| S6 Pilot marking | `s6/` | The section 8a pilot gate: build the marking sample and page data, the page itself, import of the marks, scoring. **No API call; read-only except the one reviewed import** |
| S7 Analysis | `s7/` | Section 9 and PREREGISTRATION: the two confirmatory results, the exploratory results, a REPORT.md and CSV tables. **Read-only (select only), no API call, aggregates only** |

S5 (text baseline) is not built yet; S7 (analysis, see "S7 analysis" below) is built but has not been run on real data; the pilot part of S6 (hand checks) is built (see "§8a pilot marking (S6)" below). The migration already holds the tables they need.

The pipeline follows the book-tally rules (`scripts/book-tally/README.md`, `SPEC.md`): append-only
tables, run ids, deterministic and resumable scripts, every number traceable. Shared code is
**imported from `../book-tally/lib/`** (transcript tier order, quote normaliser, env, CLI plumbing,
paging helpers), not copied.

## Safety rules built in

- **S0 and S1 call no model.** S2 to S4 do, only after an explicit `--submit` with a dollar cap (see
  "S2 to S4" below). Model ids are never written in code or prompts: `RT_MODEL_SEGMENT` (S2, S3) and
  `RT_MODEL_ALIGN` (S4) are read from the environment and are required only when a stage is about to
  use them. A test fails if a model id appears in any source file or prompt.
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
# optional: load the rows the S2 -> S3 -> S4 tests produce into a THROWAWAY Postgres that holds only the migration, so they
# meet the REAL constraints (tests/rt-checks.ts is a mirror). See the header of tests/sql/run-row-shapes.sh.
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

## S2 to S4 (paid stages)

### Commands, per stage, for the pilot

`R` is the same prefix as above. The pilot is the 36 people of `out/pilot_sample.json` and nothing else. The committed file
`research/retelling-study/results/pilot-sample.sha256` (two lines, `sha256: <64 hex>` and `seed: <seed>`) records that sample:
every pilot run **refuses** unless `out/pilot_sample.json` hashes to it and carries its seed, **whatever `--run-id` is used**
(a missing file refuses too). S3 and S4 pilot runs also refuse an upstream run made with another sample. `--pilot-sha`, and the
hash an earlier pilot S2 run recorded, are extra checks on top of that file. Set `RT_MODEL_SEGMENT` (S2, S3) and `RT_MODEL_ALIGN`
(S4) first; `RT_MODEL_RECALL` is the model of the recall check and is **required** for it (no fallback; it must differ from the primary model).

```bash
# 1. ESTIMATE. Counts the real input tokens of every request with the free countTokens endpoint (no spend), prints the
#    expected cost, the first-attempt worst case, the retry allowance, the TOTAL WORST CASE, the cap, what is left of the $100 study
#    budget and (pilot) the projected cost of the full cohort. Refuses (and records nothing) if the expected cost or the
#    worst case is over the cap. Records an 'estimated' rt_runs row.
$R/s2/segment.ts --pilot --pilot-sha <sha256> --estimate --budget-usd 5
#    add --dry-run for characters/3.5 instead of countTokens, and no database write at all.

# 2. SUBMIT: the only command that spends. The cap must equal the estimate's. One Message Batches batch.
#    The flag is --submit (PROTOCOL section 7 calls it --confirm-spend, accepted as an alias).
$R/s2/segment.ts --pilot --submit --budget-usd 5          # refused unless the worst case fits the cap; no flag changes that

# 3. RESUME: waits for the batch, stores every raw response FIRST, then parses and writes rows, then records actual usage and cost.
$R/s2/segment.ts --pilot --resume                          # --no-wait: do not wait. Safe to repeat: it never stores twice.

# S3 reads the COMPLETED S2 run of the same mode; S4 reads the completed S3 run (--upstream-run overrides). Same three steps:
$R/s3/extract.ts --pilot --estimate --budget-usd 20      # then --submit --budget-usd 20, then --resume
$R/s4/align.ts   --pilot --estimate --budget-usd 20      # then --submit --budget-usd 20, then --resume

# PROTOCOL 8a recall check (pilot only, after the primary S4 pilot run completed): a SEPARATE rt_runs row, its own estimate and cap.
$R/s4/align.ts   --pilot --recall-check --estimate --budget-usd 5     # then --submit --budget-usd 5, then --resume
$R/s4/align.ts   --pilot --recall-report                              # read-only: the disagreements the owner rules on (ids only)
```

`--full` is the whole S1 cohort (cap of 4 tellings per person; first-to-last pair added for 3 or more). `--long-run` is the
exploratory set (everyone with 10 or more tellings after S1, all their tellings, all consecutive pairs, never pooled with
the main analysis). Each mode is its own `rt_runs` row: `rt-s2-pilot-20261207`, `rt-s2-full-20261207`, `rt-s2-long-20261207`
(and `s3`, `s4`). `rt_runs.params` records the prompt hash, `model_env`, effort, `max_tokens`, the snapshot run
(`rt-s0-20261207`), the S1 run (`rt-s1-20261207`), the seeds, the pilot sample hash and the whole plan with its hash.
A recorded plan is never changed: a different request set or cap under the same run id is refused (use a new `--run-id`).

### Spending rules

- **The study budget is $100 including the pilot, and every unfinished run counts at its CAP.** `lib/estimate.ts`
  `runCommitmentUsd`: an S2 to S4 run that holds real batch ids counts `max(cap, actual so far)` while it is not completed
  (submitted, collecting with retries pending, failed, and also a run voided back to `estimated` or `canceled` that holds billed
  batches) and its actual cost once completed; only a run with no real batch id counts nothing (an unresolved `pending:` marker
  counts: it may hide a created batch). S1 runs that recorded an `actual_cost_usd` count that. Two runs with caps 60 + 60 can
  therefore never both stand against $100: the second estimate is refused, and so is the second submit.
- **The worst case must fit the cap; there is no flag to accept more.** The `--accept-worst-case` and `--confirm-retries` flags
  were removed. A run's **worst case** (`totalWorstUsd`, recorded as `estimate.total_worst_usd`) is **every first attempt at its
  `max_tokens` (input + the whole max output) + a retry allowance**: at most `RETRY_SHARE_MAX` = 10% of the run's requests (rounded
  up, so a small run may retry one request; `estimate.retry_allowance_requests`) may be retried, up to 2 retries each, each retry
  costed at its doubled `max_tokens` (never above 64,000) with the input paid again; the worst case takes the most expensive requests
  for the allowance. `--estimate` prints all of it (expected, first-attempt worst, retry allowance, total worst), refuses and records
  nothing when the total is above the cap, and `--submit` refuses again (`assertSubmitGate`) unless (1) the cap equals the recorded
  cap, (2) total worst case <= cap, and (3) cap + every other run's commitment <= $100. So the worst cases of all runs that hold
  batches sum to at most $100. If the worst case is over the cap the operator re-estimates with a larger cap (a new `--run-id`: a
  recorded run is never changed) or splits the run.
- **Retry allowance: which failures use it.** It counts requests (`allocateRetries`), not attempts, and only **billed** failures
  use it: a truncation at `max_tokens`, or an S4 answer the stage marks retryable (same-event evidence unverified). A request is on
  the allowance once it has an attempt after its first billed one; it then keeps going (up to 2 retries). **Unbilled** attempts
  (expired, canceled, errored without usage) cost nothing: they are retried freely, never use the allowance, and never raise
  `max_tokens`. A hard cap of `RT_MAX_UNBILLED_ATTEMPTS` = 5 attempts in all stops loops: after that the request fails with
  `error = unbilled_attempts_exhausted` (an ordinary failure, like any other).
- **Retry allowance exhausted: not retried.** First failures that need room on the allowance get it in a **seeded order**
  (`RETRY_ORDER_SEED`, recorded in `rt_runs.params.retry_order_seed` and `estimate.retry_order_seed`; ranked by sha256 of
  seed + key, not key order), so no part of the study is favoured by its ids. Failures beyond the allowance are **not retried and
  not asked again**: `--resume` marks them with `error = retry_allowance_exhausted` (a failed row for an API-level failure; the
  stage's own marker row for a stored S4 answer), logs their ids and counts them as resolved (`allowanceExhausted`). They are
  **excluded and counted in the flow** under their own reason, never under another failure: S2 `not retried: retry allowance used`
  (not `segmentation_failed`), S3 and S4 the same (not `details_failed`), and the S4 same-event flow line `not retried: retry
  allowance used` (not `no_answer`). There is no subset or follow-up run. If many are excluded, **stop and report to the owner
  before anything else**.
- **No answer from the API.** A request whose 5 tries all gave no answer (`unbilled_attempts_exhausted`; nothing was billed) has its
  own exclusion reason and flow line in S2, S3 and S4: `API gave no answer after 5 tries` (not `segmentation_failed`, not
  `details_failed`, not `no_answer`).
- **Retry refused by the cap.** Before a retry is sent, the cumulative check (`assertRetryBudget`: spent so far + the retries
  queued + this one against the run's own cap, and the study budget with the other runs) must pass. If billed input came in above
  what was counted, a retry the allowance allowed may no longer fit: it is **not sent**; the request is marked failed with
  `error = retry_refused_by_cap` (own exclusion reason and flow line `not retried: retry refused by the cap`) so the run can
  always complete. A run is never left unable to complete.
- **Estimate over cap: refused.** Expected cost = counted input tokens + an assumed output size (`OUTPUT_ASSUMPTION` in
  `lib/config.ts`; output includes reasoning tokens), at **batch prices** (50% of `src/lib/ai/pricing.ts`). The
  first-attempt worst case (every response at its own `max_tokens`) is printed too, next to the retry allowance and the total worst case.
- **One submit at a time.** Before every batch is created, `--submit` refuses when ANOTHER run holds an unresolved `pending:` marker
  younger than 15 minutes (`SUBMIT_LOCK_WINDOW_MS`: a creation is in flight or its response was lost), and re-reads the study
  commitments. This is a guard, not a lock: two submits started within the same few milliseconds could still both pass, so run
  one `--submit` at a time and wait for it to print its batch id (then `--resume` settles anything lost).
- **max_tokens is sized per request** (`requestMaxTokens`): twice the request's expected output, never below the stage floor
  (`STAGE_SETTINGS`, `--max-tokens` changes the floor) and never above `MAX_TOKENS_CAP` = 64,000 (Haiku 5.5 and Sonnet 5.5 document
  128K output; requests above about 16K must be streamed or batched, and all of these are batched; 64K is the cap book-tally's
  retry doubling also uses). The modelled output is clamped to max_tokens, so the expected cost never exceeds the worst case.
  A request whose expected output is above the 64,000 cap is **flagged in the estimate** (it is expected to be truncated; its output
  is counted at the cap).
- **No price row, no estimate.** Prices come only from `src/lib/ai/pricing.ts`. If the model has no row the estimate stops
  (it never guesses or borrows another model's price). A prompt over 100,000 tokens also stops the estimate (the table has
  no long-context tier).
- **Submit** re-checks the cap, the study budget, every pending marker, that earlier batches are fully collected, and that the
  rebuilt requests have the same fingerprint as the estimate (transcripts, prompt, model, settings). A durable
  `pending:<time>:<n>:<hash>` marker is written before `batches.create`, so a lost response can be adopted (`--adopt-batch`)
  or, after 30 minutes and a fresh batch listing, voided (`--void-pending <marker>`) and the run is never submitted twice.
- **Retries** after a billed failure (truncation at `max_tokens`, with `max_tokens` doubled up to the cap) are at most two per request and only for the retry allowance (10% of the requests); unbilled failures (expired, canceled, errored without usage) are retried freely up to 5 attempts in all. Retries are priced
  on their own counted tokens, and must fit the run's OWN recorded cap together with what was already spent (and the study budget
  together with the other runs); nothing lifts that. A request truncated when it already had the 64,000-token output cap is **not**
  retried (the same truncation would be paid for again): it fails with `error = truncated_at_output_cap_64000`. An S4 answer whose
  same-event evidence is unverified (below) is retried the same way, inside the cap and the retry allowance, at most 3 billed attempts in all. The S4 flow reports how
  many attempts such pairs really had (`unverified after N billed attempt(s): X pairs`: billed attempts, truncated ones included, read from `rt_raw_responses`; unbilled tries do not count), never "after all attempts".
- **Transcript hashes are verified against `rt_snapshot` before any text is sent** (every estimate, every submit, every
  parse). A changed transcript stops the run with no API call.
- Token counting uses the **free `countTokens` endpoint** (as in book-tally) except under `--dry-run`.

### What each stage stores

Every stage first stores the raw API response in `rt_raw_responses` (append-only, request metadata without text), then parses.
Everything the model returns is checked against the stage's JSON schema (`prompts/*.schema.json`) in code, and **every quote
is checked against the transcript** after the book-tally normalisation (case, punctuation, accents, apostrophes and whitespace
ignored; whole words, in order, contiguous; at least 5 words). Nothing is dropped: a row that fails any check is **kept with
`valid = false` and the reason in `error`**, and is never counted. A response that cannot be parsed at all is one invalid row.

| Stage | Table | One row is | Notes |
|---|---|---|---|
| S2 | `rt_segments` | a span with speaker, `segment_type`, `event_id`, start and end quote with offsets | a narrated reading is **one invalid row, `error = narrated_reading`**; the S2 schema also has `target_person_confident` |
| S3 | `rt_details` | a detail (`row_kind = detail`: segment, origin, text, quote) or a telling-level code (`MEANING`, `CERTAINTY`, `TEMPLATE_TERM`) | `SET_PIECE` rows are made by code (`seq` from 1,000,000, no model, no prompt hash), found only inside the experiencer's own segments |
| S4 | `rt_alignments` | an alignment of one detail of the earlier telling (a) with one of the later (b) (or an unpaired one) with story part, covered flag, change code, subtype, both quotes | one **same-event judgement row** per answer (below); every listed detail the model leaves out becomes an invalid `detail_not_aligned` row |

A detail's quote must lie inside the S2 segment the model named; origin must fit that segment's speaker (INTERVIEWER only in
an interviewer segment); S3 keeps only details of NDE and BACKSTORY segments. S4 sees only **valid, quote-verified details
the experiencer said** (VOLUNTEERED or SPECIFIC_Q): INTERVIEWER and UNCLEAR details are stored by S3 but never aligned.
`similar_subtype` is stored as the later telling relative to the earlier (`MORE_SPECIFIC` = the later is more specific).
Quotes of an alignment (`quote_a`, `quote_b`) are verified **only inside the S2 segments of that telling in which the
experiencer is speaking**; a phrase elsewhere in the transcript (an interviewer's words) is `quote_a_not_in_experiencer_segment`.

**S4: same-event check and blinding (PROTOCOL 13, 2026-12-07 decisions 1 and 2).** The model first answers `same_event`
(yes / no / unclear) with one verbatim quote from each telling, and aligns details only when it says yes. The tellings are shown
as A and B only; which of them is the earlier one is drawn per pair from a recorded seed (`ALIGN_ORDER_SEED`, in
`rt_runs.params.order_seed`; the recall check uses its own seed) and mapped back in code, and a detail's part (NDE or BACKSTORY)
is never shown. To keep that blinding the prompt cannot say "earlier" and "later", so **OMITTED and NEW are asked for as `ONLY_A` and
`ONLY_B`** (same wording as the protocol's rows with A and B for earlier and later, and the same coverage rule), and code stores
OMITTED or NEW depending on which telling the model saw as A; the SIMILAR subtype is mirrored the same way; error names that name a
side (`quote_a_...`, `unknown_b_id`, `only_a_needs_only_a` / `only_b_needs_only_b`) follow the stored side. Every other code row is the protocol's, word for word.
Storage without a migration change: every parsed answer writes **one judgement row** (`valid = false`, `error` =
`same_event_yes` / `same_event_no` / `same_event_unclear`, the evidence quotes in `quote_a` / `quote_b` with their verification flags,
no detail ids, no change code). It is a judgement, not a failure. A pair judged no or unclear gets only that row; its raw
response is stored as always. `s4/flow.ts` turns the rows into the flow lines (printed when an S4 run completes): pairs yes / no /
unclear / no usable answer; pairs aligned (yes with at least one valid alignment row); people left with no aligned pair, who drop
out. **S7 must apply the same rule** (only pairs with same event yes and valid alignment rows count toward C1/C2).
**Unverified evidence is an invalid answer.** If either evidence quote of the verdict (yes, no or unclear) is not found in that telling's
experiencer segments, the answer is invalid: it is stored as one judgement row with `error = same_event_evidence_unverified` (no alignment
rows), the engine asks again like for any retryable failure (inside the cap, at most 3 attempts), and if it is still unverified after the last
attempt the pair gets its own flow line, `same-event evidence unverified`, and is excluded; it is counted as neither yes, no nor unclear.

**S2 and the experiencer's name (decision 3).** Every S2 message starts with `Experiencer name (from the public video listing): <name>`
or `... not known`: `experiencer_profiles.full_name` for `profile:<id>` persons, else `nde_vids.experiencerFullName` of that video, else the
`named:` key (`anon:` persons have none). Read-only SELECTs; the name goes to the API only (never logged, never in an rt_ table, never in
a plan).

**Long run reuses the full run (decision 4).** `--long-run` S2 and S3 plans look up the completed full-mode runs
(`rt-s2-full-20261207`, `rt-s3-full-20261207`; `--upstream-run` is not used for this, they are refused if missing) and code only the
extra tellings of people the full run already coded; `plan.reuse` records which tellings come from which run, and later stages read each
telling from the run that holds it. `params.mode` tells the runs apart. S4 of the long run aligns all consecutive pairs afresh.
Reuse is refused unless the full run used the **identical prompt sha256 and model id** as the long run would (S2 and S3 plans). The S3
reuse covers only the tellings the **full S3 run actually extracted** (present in its plan); a telling the full S2 run coded but the full
S3 run did not (for example its person was dropped there) is extracted by the long S3 run, with its segments still read from the full S2
run (`reuse.s2_videos`). `SET_PIECE` of the long run is recomputed by code over ALL tellings of each person in the long S3 finalize;
readers of a reused telling drop the full run's `SET_PIECE` rows and read the long run's.

**The recall check (PROTOCOL 8a).** `s4/align.ts --pilot --recall-check` is a separate S4 run (`rt-s4-recall-20261207`, params
`recall_check`, its own estimate and cap) that re-aligns a seeded sample of 15 pairs of the completed primary pilot run (`RECALL_SEED`;
`--upstream-run` = the primary S4 run) with **a different model than the primary used**: `RT_MODEL_RECALL`, which must be set explicitly and
must differ from the primary run's model (there is no fallback to the other configured models; no model id is in the code). In pilot mode the
committed `pilot-sample.sha256` record is required for the S3, S4 and recall plans, not optional. It uses the primary run's own prompt and writes
`rt_alignments` rows with `check_role = 'recall_check'`. When it completes (and with `--recall-report`, read-only) it prints the
disagreements for the owner, ids only: CONTRADICTORY detail pairs found only by the recall check (possible misses), found only by the
primary run, and pairs on which the same-event verdicts differ. The owner rules on each (S6); the miss rate is computed from the rulings.

**No double inserts.** `rt_alignments` has no unique key (one answer makes several rows), so two overlapping `--resume` processes could
insert the same response twice. S4 checks for rows of the response (`run_id`, `raw_response_id`) before inserting and again afterwards;
a second writer is detected and stops with an error. A check-then-insert is narrower than a lock, not equal to one: **run one `--resume`
at a time**. A real guarantee needs a unique key or advisory lock, which is a migration (not made here).

**Narrated readings and drop-outs.** S3 plans from the completed S2 run: tellings flagged `narrated_reading`, tellings whose
target person was not found confidently, tellings whose segmentation failed, tellings whose experiencer NDE segment failed quote
verification (`nde_quote_unverified`) and tellings with no experiencer NDE segment (`no_nde_segment`) leave
the study, each as its own line of the flow table; a person left with **fewer than 2 tellings drops out** (PROTOCOL section 13,
2026-12-07, decision 3). S4 repeats this for tellings with no alignable detail. (S1 cannot see narrated readings, so its duplicate rule
still counts them as tellings; this is the "Pending for S2" item of the earlier README, now done.)

### Prompts

`prompts/segment-v1.md`, `extract-v1.md`, `align-v1.md` with a `.schema.json` each. The hash is the book-tally one
(template bytes, a NUL, the schema with sorted keys) and is written to `rt_prompts` the first time a prompt is used. A prompt
is never edited: a change is a `-v2` file; the code refuses to register a different hash under an existing name and version.
The code definitions are the PROTOCOL tables (6b to 6e) word for word, minus markdown and the protocol's own
cross-reference; a test compares them against PROTOCOL.md. The one exception is the align prompt's OMITTED and NEW rows, which say
ONLY_A / ONLY_B so the prompt does not reveal which telling is earlier (see the blinding paragraph); the test checks that
wording and that the prompt never says earlier, later, BACKSTORY or NDE-or. The prompts contain no model id. The v1 prompts were edited
in place on 2026-12-07 for the owner decisions (same-event, blinding, the name line) because they had not been registered in `rt_prompts`
yet; from the first registration they are frozen.

**Prompt versions.**

| Prompt | Version in use | Used by | Changed from the previous version |
|---|---|---|---|
| `segment` | v1 | S2 | |
| `extract` | v1 | S3 runs planned before 2026-12-09 (`rt-s3-pilot-20261207`, `rt-s3-pilot-20261207-t`) and their re-parses | |
| `extract` | **v2** | every new S3 plan | the detail unit rule (below) and a clarification of "asked" in the origin definitions |
| `align` | v1 | S4 | |

`extract-v2.md` (owner decision 2026-12-09, after the pilot marking found that the v1 prompt bundled several facts into one detail;
PROTOCOL 6a, one piece of information, Levine et al. 2002, features counting separately) replaces v1's one-sentence unit instruction with an explicit rule: one
event (who did it, the action, who or what it was done to, what was said) is one detail; a description, a time, a reason, a place added on
top, how far / extent, a feeling or thought, a second event or outcome, each item of a list and a comparison are each a separate detail with its own
quote (the quotes may overlap); words of emphasis are not split off; the quick test (take the extra part away; a complete event left means a
separate detail). `detail_text` must now say only its own detail and be readable without the quote. The prompt's examples are made up and
are tested against the pilot's AI detail lines so that none is repeated (the v2 run is re-evaluated on the same pilot tellings). The second
change, listed on its own: the origin definitions say that "asked" always means asked about this detail (PROTOCOL 6c); an open or broad question
("tell us what happened") gives VOLUNTEERED, a specific or leading one SPECIFIC_Q. The PROTOCOL 6c rows themselves are still word for word.
The segment types, origin codes and their definitions, telling-level codes, quote rules and output format are unchanged, and
`extract-v2.schema.json` is byte-identical to `extract-v1.schema.json` (a test checks it), so S3 parsing, S4 and S6/S7 need no change.

How a version is chosen and recorded. `lib/config.ts` `S3_PROMPT_VERSION = 'v2'` is what `planS3` loads for a new S3 run (option
`promptVersion` overrides it, for tests or to reproduce a v1 plan); `PROMPT_VERSION = 'v1'` remains the default of `loadStagePrompt` and the
fallback for a run that recorded no version, and S2 and S4 still use it. The run's `params.prompt` records `{ name, version, sha256 }`.
Every later step (`--submit`, `--resume`, `--collect`, repair, and the `--reparse-from` re-parse) rebuilds the prompt from the **recorded**
version through `promptOfRun` and refuses if the file's hash differs from the recorded one, so v1 runs stay reproducible with v1 and a
re-parse of a v1 run copies its prompt record and uses v1. **Long run:** reuse needs the identical prompt hash, so a long-run S3 plan
(now on v2) is refused against a full S3 run made on v1; the full S3 run has to be made on v2 first. Switching S3 to v2 changes the number of
details per telling (about 2.5 times as many, smaller details), so a plan on extract-v2 is estimated with its own output model,
`S3_V2_OUTPUT_MODEL` in `lib/config.ts` (id `s3-length-v2`: 2,500 thinking tokens + 70 per detail, one detail per 8 words of NDE and BACKSTORY
text, against v1's one per 20), chosen by `s3OutputModelFor(prompt.version)` and recorded in `params.output_model` like v1's (`s3-length-v1`,
unchanged for v1 runs). Under v2 a telling of about 7,000 compared words is expected to need more than the 64,000-token cap, so `--estimate`'s
over-cap warning can fire for long tellings (under v1 it needed about 17,600 words). Both are assumed numbers: replace them with the pilot's
actual tokens after the first v2 run.

Review changes to the v2 text before any run used it (so the file was edited, not versioned): the worked examples give each split part as
a self-standing line; a description is "of a thing" (size, colour, brightness, sound), a bare weight word ("very", "really", "big" in "big issues",
"soon") is emphasis, and a vague time word ("soon", "then", "now") is not a time; a place that only says where it happened is separate, a
destination or object of the action stays in the event; a split sentence is not also listed whole; in a mixed answer only the detail the question
asked about is SPECIFIC_Q. The page's "How to decide" box (`s6/pilot-marking.html`, `ONE_FACT_RULES`) lists the same nine categories and the same
emphasis rule; `tests/extract-v2.test.ts` compares the two. The made-up examples of both are checked against every S3 detail line and quote of
`out/pilot-marking/items.json` when that private file exists (skipped with a message otherwise).

### Model settings

Calls go through the Message Batches API with the official `@anthropic-ai/sdk` (the helpers of book-tally `lib/batch.ts`).
Reasoning effort is `medium` for all three stages (`STAGE_SETTINGS` in `lib/config.ts`; a choice, not in the protocol).
The book-tally README (section 2) records that the 5.5 models reject any non-default sampling parameter, so **no
temperature is sent** (a test fails if `temperature`, `top_p` or `top_k` appears in the code) and outputs are not
bit-for-bit reproducible; reproducibility comes from the stored prompt (SHA-256), the model version the API reports, the run
parameters and every raw response. Nothing in this folder has called an API, so that rule has **not** been re-checked against
the live models set in `RT_MODEL_SEGMENT` / `RT_MODEL_ALIGN`; the first paid call will show it.

### Points the protocol leaves open (decided in code, listed for review)

1. **Haiku and the price table.** `src/lib/ai/pricing.ts` has a `claude-haiku-5-5` row at $0.10 / $0.50 per million tokens (up to
   100K input tokens; above that the price is $0.50 / $2.50, which is why the estimator refuses prompts over 100K).
2. **No long-context tier in the price table**, so any prompt over 100,000 tokens stops the estimate.
3. **No narrated flag column.** `rt_segments` has none; the flag is stored as the invalid sentinel row above.
4. **Event matching across tellings** is not a separate step. S2 gives each NDE span an `event_id` slug and S4 shows the
   labels to the model; S4's coverage rule is applied by the model with the transcripts in front of it.
5. **AFTER and OTHER details are not stored** (`rt_details.segment_type` allows only NDE and BACKSTORY).
6. **The SIMILAR subtype direction**: the model reads it as B relative to A; stored, it is the later telling relative to the earlier.
7. **Long-run first-to-last pair.** The change log says "all consecutive pairs"; no first-to-last pair is added. The long-run
   runs have `scope` NULL (the column allows only pilot or full). Long-run people who are also in the main cohort are coded
   twice (extra cost); the runs are separate.
8. **Target person in a panel** is identified from the transcript and the experiencer's display name (decision 3 above).
9. **Output-token sizes in the estimate are assumptions** until the pilot gives real ones; the pilot S2 run is the first
   real measurement and the full-cohort projection uses it.
10. **The "recorded" pilot hash** is the one in the `params` of an earlier pilot S2 run (no other place stores it).
11. **TEMPLATE_TERM "first appears in a later telling"** is not computed here: each telling's terms are stored (with
   the `term` text), so S7 can derive it from the per-telling rows.
12. **Total worst case** (first attempts + the 10% retry allowance) must fit the cap or the run is neither recorded nor submitted; there is no flag to accept it (stricter than book-tally). Failures beyond the allowance are not retried (own exclusion reason, counted in the flow); unbilled attempts do not use it; allowance order is seeded.

## S2 at max_tokens 64,000 and the one-time repair of the S2 pilot (2026-12-08)

**What happened.** The S2 pilot (`rt-s2-pilot-20261207`, Haiku 5.5, effort medium, prompt `segment-v1` unchanged) asked every request for
`max_tokens` 16,000. 40 of 114 answers finished (stored 806 segment rows; they averaged 7,083 output tokens, longest 15,711, mostly hidden
reasoning); 74 were cut off at 16,000. The retry allowance (10%, 12 requests) was never used up by a resubmit: 62 were excluded as
`retry_allowance_exhausted` and 12 wait for a retry. Cost $0.4406.

**Owner decision.**
1. **S2's floor is 64,000** (`STAGE_SETTINGS.S2.maxTokens = MAX_TOKENS_CAP`, `lib/config.ts`): every S2 first attempt (pilot, full, long-run) is
   sent at 64,000. `MAX_TOKENS_CAP` is not raised. S4 (16,000) is unchanged; S3 was raised to 64,000 too (see the S3 note below). A request cut off even at 64,000 is not retried
   (a retry could not help); it is stored with `error = truncated_at_output_cap_64000` and excluded as `truncated_at_cap` (its own flow line).
2. **The estimate.** `OUTPUT_ASSUMPTION.S2` is now a flat 7,083 output tokens per request (`thinking: 7083, perUnit: 0`), the pilot's mean of the
   finished answers. That mean leaves out the 74 answers that needed more than 16,000, so the **expected** cost is an under-estimate; the
   worst case (every response at 64,000 + its input, batch prices) is what the cap is checked against. Because a request already at the cap is
   never retried for truncation, `estimateItems` adds no retry for it in a stage WITHOUT content retries (S2, S3: the allowance then adds $0 at
   the cap). A stage with content retries (S4: `retryableAnswers`, an answer whose evidence does not verify is asked again) still prices every
   retry at its `max_tokens`, even at the cap (`estimateItems(..., contentRetries)`, the default and the conservative one).
   **The output model is recorded with the run** (`params.output_model`, id `flat-pilot-mean-v1` for new S2 estimates): a request's `max_tokens`, and so
   the fingerprint, depends on it, so a stored run is always rebuilt with the model it was estimated under (`s2FromRun`); a run that records none
   (the S2 pilot) is the legacy length-based model (`S2_LEGACY_OUTPUT_MODEL`, never to be edited). The pilot sized some tellings above 16,000 under it.
3. **The repair (`--repair-truncated`, S2 `--pilot` only, once).** Re-submits, as NEW attempts of the same run id, only the requests whose
   **latest** attempt ended `stop_reason = max_tokens` with a `max_tokens` below 64,000 (a cut-off response used exactly its max_tokens, so billed
   output below 64,000 means a smaller max_tokens), each at 64,000, **once**. Never anything else: not a finished answer, not a request cut off
   at the cap, not one that already has a repair attempt, not one with 3 billed attempts. The 12 waiting for a retry are included and are NOT also
   retried the ordinary way (a recorded repair *claims* them: ordinary `--submit` skips them and `--resume` neither retries nor marks them).
   There is no override flag and `--max-tokens` is refused with it.
   - **Recording.** An `rt_runs` estimate cannot be changed, so the repair's estimate and cap are their own row `rt-s2-pilot-20261207-repair`
     (`params.repair.keys` = the requests, `estimate.total_worst_usd` = every repair response at 64,000 + its input, no retries). It holds the repair
     batch ids once submitted, so the money in flight counts as committed (`runCommitmentUsd`), and is closed (`completed`, `actual_cost_usd` 0,
     `actual_usage.repair_cost_usd`) once collected: the repair's spend is in the **run's** own `actual_cost_usd` (it sums every raw response of the
     run), so it is never counted twice. While the repair row is open, the run row itself still counts at `max(its cap, actual)`: conservative.
   - **Gates.** `--estimate`: transcripts re-verified, fingerprint of all requests equal to the run's, worst case within the cap, cap within the
     $100 study budget with every other run's commitment (the run itself included). `--submit`: the cap equal to the recorded cap, worst case within
     it, cap + others within $100, no other submit in flight, pending markers settled, every earlier batch collected, same fingerprints, and the
     requests to repair NOW equal to the recorded ones (so a second repair is impossible: after the first one they carry a repair attempt). Same
     `submitGuarded` pending marker, same raw-response-before-parse storage, same seeded order of everything else.
   - **Crash safety.** Before every repair batch is created the record gets its own `pending:` marker and status `submitting`, so a crash right after
     `batches.create` still counts the repair's cap as committed. `--resume` (and any submit) reconciles it from the run's own markers (same request
     count and hash): the batch id is copied after the record's marker; a marker with no counterpart on the run and older than 15 minutes means
     nothing was created and is voided. The free retry of an expired repair attempt is gated against the REPAIR record's cap and its own spend, not the
     run's. The record closes when every claimed request's last response is final or already has a row.
   - **Cancel.** `--repair-truncated --cancel` sets the record to `canceled` (final) only while it holds no batch and no pending marker; it releases the claim
     on the waiting requests (they are retried the ordinary way again) and commits nothing. The repair is for a pilot-scope run only.
   - **Recognising a repair attempt.** Its `custom_id` pass is `s2r` (`<run>_<video>_s2r_<attempt>`), and its stored `request` has
     `repair_truncated: true`. Raw responses are append-only; earlier attempt rows are never touched.
   - **After the repair.** The run is read by the latest attempt per telling: a good repair replaces `retry_allowance_exhausted`; a repair cut off
     again stays excluded as `truncated_at_cap` and is not retried (there is no third attempt). An unbilled repair attempt (expired) is re-sent as a
     repair attempt at 64,000 by the ordinary `--submit`. A repair attempt is not counted on the retry allowance.

Commands (`R="npx ts-node --transpile-only --project scripts/tsconfig.json scripts/retelling-study"`; cap `<CAP>` in USD, the same in both steps):

```
$R/s2/segment.ts --pilot --repair-truncated --estimate --dry-run --budget-usd <CAP>   # offline: no API call, no write
$R/s2/segment.ts --pilot --repair-truncated --estimate --budget-usd <CAP>             # free countTokens; records rt-s2-pilot-20261207-repair
$R/s2/segment.ts --pilot --repair-truncated --submit   --budget-usd <CAP>             # SPENDS MONEY (the cap must equal the estimate's)
$R/s2/segment.ts --pilot --resume                                                      # collects, stores raw first, then rows; settles the repair record
$R/s2/segment.ts --pilot --repair-truncated --cancel                                   # abandons a recorded repair that was never submitted
```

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

## Known limits

- The English threshold and the career regex are untested against real data; the borderline listing
  and the `desc_*` / `bio_*` columns are there so they can be eyeballed.
- Upload date is an upper bound on the recording date; spacing for the cap uses it because the AI
  date search does not exist yet.
- `from-db-preview` recomputes the S0 eligibility with the default seeds; the person codes it shows
  equal the ones S0 `--write` will assign only if the data and the seed are the same.

## jsonb comparisons

Postgres `jsonb` returns object keys in its own order, so a value read back from a jsonb column (`rt_runs.params`, `estimate`,
S1 thresholds and flow, file hashes, plans) is **never** compared or hashed with a plain `JSON.stringify`. Use `sameJson` /
`canonicalJson` (`lib/hash.ts`: keys sorted recursively, arrays in order); `planSha256` uses it. `tests/canonical-json.test.ts`
scans the sources for the old pattern.

### S3 floor 64,000 and a recorded output model (owner decision 2026-12-08)

After the S2 pilot (repaired answers averaged about 31,800 output tokens, almost all hidden reasoning), S3's floor was raised from 24,000
to 64,000 (`STAGE_SETTINGS.S3.maxTokens`) before any S3 run was recorded. Every S3 first attempt is sent at 64,000; a request cut off even
then is excluded as `truncated_at_cap`, and S3 prices no truncation retries (it has no content retries). Like S2, an S3 estimate records
the output model its requests were sized with in `params.output_model` (id `s3-length-v1`), and `s3FromRun` rebuilds a stored run with it
(none recorded = `S3_LEGACY_OUTPUT_MODEL`), so a later change to `OUTPUT_ASSUMPTION.S3` cannot break a recorded S3 run's
fingerprints. `OUTPUT_ASSUMPTION.S3` (2,500 + 70 per 20 words) is not updated from S2: S3's own pilot supplies its actual output sizes, and
the expected cost it prints is likely an under-estimate (the cap is checked against the worst case, not the expected cost).

### S4 floor 64,000 and a recorded output model (owner decision 2026-12-08)

After the S3 pilot (answers averaged 11,100 output tokens, 95th percentile 22,900, longest 33,100), S4's floor was raised from 16,000 to
64,000 (`STAGE_SETTINGS.S4.maxTokens`) before any S4 run was recorded. The primary S4 run and the recall check record their output model in
`params.output_model` (id `s4-rows-v1`), and `s4FromRun` rebuilds a stored run with it (none recorded = `S4_LEGACY_OUTPUT_MODEL`). S4 keeps
its content retry (a same-event answer whose evidence quote is not verified), so its estimate still prices the retry allowance at the cap.

### S2 spans: tiled rule (owner decision 2026-12-08)

**Why.** S2 segments are meant to tile the transcript (the segment-v1 prompt says: cover it from beginning to end with consecutive segments,
without overlap), but the old rule turned only fully valid rows into spans, each from its start quote to the end of its END quote. In the S2
pilot about 595 of 6,400 final-attempt rows are invalid (mostly `end_quote_too_short`) and small gaps remain between an end quote and the next
start quote: valid spans covered a mean of 84.2% of each telling's transcript (median 91.3%, lowest 2.9%); pooled over all 98 tellings, 21.1% of
transcript characters lay in no span. S3 then rejected details as `quote_outside_segment` / `quote_not_in_experiencer_segment`, and S4 rejected
same-event evidence quotes that are the experiencer's own words in uncovered text.

**The rule, `tiled-v1`** (`tiledSpans` / `segInfos` in `s3/stage.ts`; the final attempt's rows of one video, in seq order; needs the length of the
normalised transcript for the last span):

1. **Which rows start a span.** A row with `valid = true` (a valid row), and a row whose error is only an END-quote problem
   (`END_QUOTE_ONLY_ERRORS`: `end_quote_empty`, `end_quote_too_short`, `end_quote_not_found`, `end_quote_before_start`) and that has a speaker,
   a segment_type and a start offset **at or after S2's cursor**. The cursor is replayed exactly as `parseSegmentation` keeps it: it starts at 0
   and moves only on a valid row, to the end of its end quote. S2 assigns `end_quote_*` before `start_quote_out_of_order`, so an end-error row can
   carry a start offset that S2 found only through its out-of-order fallback (before the cursor); such a row starts no span (`behindCursor`).
2. **Rows that start no span.** A row with a start-quote problem (`start_quote_not_found`, `start_quote_too_short`, `start_quote_out_of_order`),
   `bad_event_id` or any other error, or an end-error row left out by item 1 or 4: its text stays in the preceding span, except by item 5.
   Text before the first span start belongs to no span.
3. **Spans.** Span *i* = `[start_i, start_{i+1})`; the last ends at the end of the normalised transcript. The end quote is **not** the boundary: it
   stays in `rt_segments` as a recorded check. A span keeps its row's id, seq, speaker, segment_type, event_id and start quote, so S3's detail
   checks, the NDE/BACKSTORY size used for the output estimate, the SET_PIECE experiencer spans and S4's experiencer spans work unchanged.
4. **Collisions.** An end-error row does not move the cursor, so a later valid row N can start at or before it. N passed every S2 check and wins:
   the end-error rows at or after N's start are dropped (`collisionDropped`). Between end-error rows alone, a row whose start is not after the
   previous kept start is dropped (`notAfterPrevious`). This is possible in real S2 output, and a test pins it.
5. **Speaker change.** If a row that starts no span has a speaker (not null) different from the preceding kept span's speaker, the span would
   contain another speaker's words. It then ends at its own verified end (`segmentSpanEnd` of its end quote, never beyond the tiled boundary;
   `cutAtVerifiedEnd`) and the text from there to the next span start is in no span. If the span's end quote is unverified (an end-error row), it ends
   at the start offset of the first such other-speaker row when that offset is known and lies inside (span start, tiled boundary]
   (`cutAtRowStart`); otherwise it keeps the tiled boundary (`keptTiledBoundary`). `tiledSpans` returns these counts so they can be measured on real data.
6. Narrated readings and truncated or segmentation-failed tellings are excluded exactly as before (`classifyTelling` is untouched).

Measured on the 98 S4-pilot tellings (`s3/span-coverage.ts`, read-only; S2 run `rt-s2-pilot-20261207`): covered share of each transcript
under `valid-quotes-v1` mean 84.2%, median 91.3%, lowest 2.9%, pooled 21.1% of characters in no span; under `tiled-v1` mean 99.1%, median 100.0%,
lowest 48.5%, pooled 1.0% in no span. Branch counts under `tiled-v1`: 5,926 spans; the speaker-change rule cut 31 spans at their own verified end
(`cutAtVerifiedEnd`) and 0 at a row start (`cutAtRowStart`); in 10 cases the span's own end quote was unverified and the other-speaker row had no
start offset, so the span kept the tiled boundary (`keptTiledBoundary`) and that other speaker's text stays inside it; 2 end-error rows were
behind the cursor and 2 were dropped in a collision with a valid row.

**Reproducibility.** The rule is recorded per run in `rt_runs.params.span_rule`, like `params.output_model`. Every new S3 plan, S4 plan and
S4 recall plan records its rule. S3 records `tiled-v1` by default. S4 does not choose its own: it takes the rule of its upstream S3 run (the
recall check, of its primary S4 run) and throws if a rule passed explicitly differs. `s3FromRun` / `s4FromRun` rebuild a stored run with
`spanRuleOfRun(run.params)` (`lib/config.ts`): a run that records none is the legacy rule `valid-quotes-v1` (rt-s3-pilot-20261207,
rt-s4-pilot-20261207 and anything else planned before this change), an unknown value throws. The plan, its hash and the S2 rows are unchanged, so
those runs still rebuild identically. A long-run S3 plan refuses to reuse a full S3 run recorded under another span rule. Because a non-default S4
`--run-id` without `--upstream-run` would read the default (old, legacy) S3 run, S4 and the recall check refuse that combination.

**Re-running the pilot on the tiled rule.** No S2 re-run (the start quotes are already stored). The old S3 and S4 pilot runs stay
(append-only). The new runs use new run ids; the study-wide budget gate (`committedSpendUsd`) sums every other `rt_runs` row, so the old runs'
spend still counts against the $100. S3 reads the same completed S2 pilot run (the repaired answers are rows of that run id), so its pilot
sample sha check is the same; S4 inherits the sha from the new S3 run. A non-default run id has to be repeated on every later command
(the printed `To submit` and `Collect with` lines now include `--run-id`).

```bash
R="npx ts-node --transpile-only --project scripts/tsconfig.json scripts/retelling-study"
# S3 pilot on the tiled rule (reads S2 run rt-s2-pilot-20261207, the default upstream of the pilot)
$R/s3/extract.ts --pilot --run-id rt-s3-pilot-20261207-t --estimate --dry-run --budget-usd <CAP>     # offline check: no API call, no DB write
$R/s3/extract.ts --pilot --run-id rt-s3-pilot-20261207-t --estimate --budget-usd <CAP>               # counts tokens (free endpoint), records the estimate
# after that run is submitted and completed: S4 pilot reading it
$R/s4/align.ts --pilot --run-id rt-s4-pilot-20261207-t --upstream-run rt-s3-pilot-20261207-t --estimate --budget-usd <CAP>
# optional recall check of the new S4 run (its own run id)
$R/s4/align.ts --pilot --recall-check --run-id rt-s4-recall-20261207-t --upstream-run rt-s4-pilot-20261207-t --estimate --budget-usd <CAP>
```

### S3 detail segment rule: reassign-v1, and the re-parse run (owner decision 2026-12-08)

**Why.** On the tiled S3 pilot (`rt-s3-pilot-20261207-t`, tiled-v1, 98 responses, all succeeded) 4,978 details were valid and 266 were rejected as
`quote_outside_segment`: the quote is in the transcript but not inside the segment the model named. Of the 266, 175 lie wholly in an adjacent
EXPERIENCER span of the same segment_type, 31 wholly in a non-adjacent EXPERIENCER span of the same type, 28 + 2 wholly in an EXPERIENCER span of
another type, 29 straddle a boundary of the named span and 1 is elsewhere.

**The rule, `reassign-v1`** (`detail_segment_rule`; the legacy rule is `named-v1`; `parseExtraction` in `s3/logic.ts`). When a detail's quote is not
inside the named segment but verifies in the transcript and lies wholly inside **exactly one** other span, the detail is judged against THAT span as
if the model had named it: `segment_id`, `segment_type` (so `segment_type_not_compared` for AFTER / OTHER spans), and the origin / speaker check
(`origin_speaker_mismatch`, against the speaker of that span) all come from it. Not reassigned, still `quote_outside_segment`: a quote that straddles a
boundary, lies in no span, or occurs in more than one span (a repeated phrase is ambiguous). "Exactly one span" counts only occurrences inside spans: the
same words occurring in text that belongs to no span (before the first span start, or left out by the speaker rule) are ignored. A quote inside its
named segment is never reassigned.
Only DETAIL rows are affected. TELLING_CODE rows never name a segment: their segment is already the span that holds the quote (and must be the
experiencer's), so the same issue does not exist there; SET_PIECE rows are made by code from the experiencer spans.

**Recorded per run** in `params.detail_segment_rule`, like `span_rule`: every new S3 plan records `reassign-v1` (option `detailRule` for a legacy plan);
`s3FromRun` rebuilds a stored run with `detailSegmentRuleOfRun(run.params)` (none recorded = `named-v1`, so rt-s3-pilot-20261207 and
rt-s3-pilot-20261207-t rebuild identically; an unknown value throws). A long-run S3 plan refuses to reuse a full S3 run recorded under another rule.
S4 does **not** depend on the detail rule: it reads stored rt_details rows (valid, alignable) and takes only the span rule from its upstream S3 run.

**Where the model's original segment is kept.** `rt_details` has no column for it and a schema change would be a migration, so there is none. The
original is recoverable two ways: (1) from the raw response: `rt_details.raw_response_id` plus `seq` give the model's own `segment_seq`; (2) the new run's
`params.reassigned_details` lists every changed detail as `[video_id, detail seq, original segment id, new segment id]`, and `params.reparse_of` has the
counts.

**The re-parse run** (`s3/reparse.ts`, `reparseRun` in `lib/engine.ts`, CLI `--reparse-from`). The stored raw responses of the `-t` run must not be sent
again. A NEW S3 run (`rt-s3-pilot-20261207-r`) derives its rows from them under the new rule:

- Nothing is sent and **nothing is written to or copied in `rt_raw_responses`**: the new `rt_details` rows reference the source's raw responses. That
  breaks no invariant: `rt_details.raw_response_id` has only a foreign key to `rt_raw_responses.id` (no run check), and `rt_details_cell_key` is
  unique per `run_id`.
- `--estimate` first parses every stored response read-only under the SOURCE's own rule and refuses unless that reproduces every stored source row
  that came from a response exactly (compared: valid, error, attempt, segment_id, segment_type, origin, telling_code, term, detail_text, quote,
  quote_verified, quote_norm_offset; a stored row that no response accounts for is a difference too; SET_PIECE rows are not compared, they are made
  again by code), then parses under the new rule and prints the counts (valid before and after, reassigned by type,
  `quote_outside_segment` before and after). It records the run row (status `estimated`, cost and cap $0) with the source's params unchanged (plan,
  `plan_sha256`, pilot sample sha, prompt, `span_rule`) plus `detail_segment_rule`, `reparse_of` and `reassigned_details`. `--dry-run` records nothing.
- `--resume` is the write step: the run goes `estimated` -> `collecting` (the crash marker) -> `completed` (actual cost $0). Every response is one atomic
  INSERT and a response that already has rows is skipped, so an interrupted run is finished by running `--resume` again without duplicates. SET_PIECE
  rows (by code) are written for the new run at the end, as for any S3 run.
- A request the source did NOT retry (`retry_allowance_exhausted` / `retry_refused_by_cap`) has a failure row stored against a response that is not a
  parsable answer: the re-parse copies that failure row for the same key, attempt and response (any other stored row that no input accounts for is
  refused at `--estimate`).
- At the end of `--resume`, before the run is completed, the parse is made again and compared with what `--estimate` recorded in the run's params
  (`reassigned_details`, the `reparse_of` counts, and the number of valid detail rows written). A difference throws and leaves the run `collecting`.
- A re-parse run accepts nothing but `--reparse-from <source> --estimate / --resume`: plain `--resume`, `--submit`, `--cancel`, `--void-pending`,
  a new `--estimate` or a repair on it are refused (also inside `submitRun`, `collectRun` and the repair functions).
- No `--submit`, `--budget-usd`, API client or model environment variable is involved; a run without real batch ids commits nothing of the study budget.
- Refused: same run id as the source, a source that is itself a re-parse or already used the rule, a pilot without the committed sample record or from
  another sample, and a source that is not completed.

```bash
R="npx ts-node --transpile-only --project scripts/tsconfig.json scripts/retelling-study"
$R/s3/extract.ts --pilot --reparse-from rt-s3-pilot-20261207-t --run-id rt-s3-pilot-20261207-r --estimate --dry-run   # parse and print counts; writes nothing
$R/s3/extract.ts --pilot --reparse-from rt-s3-pilot-20261207-t --run-id rt-s3-pilot-20261207-r --estimate             # records the $0 run row
$R/s3/extract.ts --pilot --reparse-from rt-s3-pilot-20261207-t --run-id rt-s3-pilot-20261207-r --resume               # writes the rows, completes the run
# then S4 on it (S4 takes the span rule of its upstream S3 run; a non-default --run-id needs --upstream-run)
$R/s4/align.ts --pilot --run-id rt-s4-pilot-20261207-r --upstream-run rt-s3-pilot-20261207-r --estimate --budget-usd <CAP>
```

## S4 align-v3, arm H (owner decision 2026-12-09; built, not run)

Design: `research/retelling-study/S4-FIX-DESIGN.md`. Code: `s4/align-v3.ts` (CLI), `s4/v3-stage.ts`, `s4/v3-logic.ts`;
prompts `map-v2` (a chain whose map run used `map-v1` keeps that prompt's rules), `align-v3`, `match-v1`, `contra-v1`. Each step is its own `rt_runs` row with one prompt and one model,
run id `<base>-<step>` (base at most 24 characters). Each step can only be estimated once the step before it has completed.
A step with no requests (for example no CONTRADICTORY pair) is skipped: `--estimate` says "has no requests", records nothing,
spends nothing and names the next step. Every max_tokens in `lib/config.ts` S4V3 is the FIRST attempt's (map 32,000; parts,
propose, code 16,000; contra 8,000); a retry after a truncation doubles it.
`compose` is code only ($0): it writes the final S4 rows, all at attempt 1, in chunks of 500 (a `--resume` continues after the
chunks already written), under the run id `<base>-c1`; `--compose-version c2, ...` composes the same step runs again under new
rules without paying for any step. s6, s7, s8b, the flow report and the recall comparison read the composed run like any S4
run and refuse a step run. `s4/align.ts` refuses align-v3 runs.

Propose rule (build note 26): the rule that turns step-3 proposals into pairs is chosen per compose version
(`S4V3.proposeRules`). `c1` uses v1: a detail with more than one partner has every proposal dropped. `c2` uses v2, which
keeps v1's proposals and adds two kinds of pair. The first is a pair both requests able to see it proposed, when neither
detail has another such pair. The second is a pair whose `id` / `candidate_id` came back swapped, when it has no rival.
v2's additions are decided by two extra step runs, `<base>-code2` (step 3 on the additions only; the code step's model: `RT_MODEL_ALIGN`, or `RT_MODEL_RECALL` in a recall check) and
`<base>-contra3` (step 4 on code2's CONTRADICTORY; `RT_MODEL_CONTRA`). Existing step runs are not touched, and c1 still
rebuilds the same rows. `params.v3.propose_rule` records the rule of a composed run.

Map start quotes (map-v2, build note 25 of the design): exact first, else a recorded tolerant match (`S4V3.startTolerance`: at
least 8 words, fillers dropped, at most max(1, 10%) words different, one place only, closer than in the other telling). An
answer is retried only when more than 20% of its starts stay unplaced; a start that stays unplaced makes that part's coverage
UNKNOWN in that telling (the other telling's unpaired details there are invalid `coverage_unknown` rows, never NOT_COVERED).
The flow reports starts given, placed by the tolerant rule and not placed; `params.v3.flags` lists `start_tolerant` and
`start_unverified` pairs.

Step 4 recodes (keep / SIMILAR / CONSISTENT / unpaired), and EVERY step-2 / step-3 CONTRADICTORY still goes to the owner's
review with step 4's answer: the composed run records them in `params.v3.review` (with the flagged pair ids in
`params.v3.flags`). The review cards' `rt_marks.target_id` is the detail pair, `v3cx:<detail a>:<detail b>` (`s4/v3-review.ts`);
S7 counts an owner-confirmed one as CONTRADICTORY whatever step 4 made of it.

Step runs store one receipt row per response (story_part `v3:<key>`, valid false); their answers are re-parsed from the
raw responses. Models: `RT_MODEL_ALIGN` (map, parts, propose, code, code2), `RT_MODEL_CONTRA` (contra1, contra2, contra3), `RT_MODEL_RECALL`
for the recall check (steps map, parts, propose, code, and code2 for a c2; no contra steps).

```bash
R="npx ts-node --transpile-only --project scripts/tsconfig.json scripts/retelling-study"
B=<base>   # e.g. rt-s4v3-pilot-1209
# per paid step, in this order: map, parts, contra1, propose, code, contra2
$R/s4/align-v3.ts --pilot --run-id $B --step map --upstream-run <S3 run> --estimate --budget-usd <CAP>   # add --dry-run: no API call, no write
$R/s4/align-v3.ts --pilot --run-id $B --step map --submit --budget-usd <CAP>
$R/s4/align-v3.ts --pilot --run-id $B --step map --resume
# ... the same three commands for parts, contra1, propose, code, contra2 (no --upstream-run)
$R/s4/align-v3.ts --pilot --run-id $B --step compose --estimate   # records the $0 run
$R/s4/align-v3.ts --pilot --run-id $B --step compose --resume     # writes the rows, prints the flow
# propose rule v2 (build note 26): two extra paid steps on the same base, then compose c2
$R/s4/align-v3.ts --pilot --run-id $B --step code2 --estimate --budget-usd <CAP>     # then --submit --budget-usd <CAP>, then --resume
$R/s4/align-v3.ts --pilot --run-id $B --step contra3 --estimate --budget-usd <CAP>   # then --submit --budget-usd <CAP>, then --resume
$R/s4/align-v3.ts --pilot --run-id $B --step compose --compose-version c2 --estimate
$R/s4/align-v3.ts --pilot --run-id $B --step compose --compose-version c2 --resume
# recall check (own base): steps map, parts, propose, code, compose; map reads the primary composed run
$R/s4/align-v3.ts --pilot --recall-check --run-id <recall base> --step map --upstream-run $B-c1 --estimate --budget-usd <CAP>
```

## §8a pilot marking (S6)

The pilot gate of PROTOCOL 8a asks the owner to mark a sample of the pilot's AI output. This folder (`s6/`) builds the sample and the page, imports the marks into `rt_marks` and scores the gate. **None of it calls a model, and the only database write is `s6/import-pilot-marks.ts --write` (INSERT into `rt_marks`, run by a human after a dry run).** Everything that holds transcript text, quotes, titles, person codes or the answer key is written under `out/pilot-marking/` (gitignored); `s6/` holds code and the page only (a test fails otherwise).

| File | Does |
|---|---|
| `s6/build-pilot-marking.ts` | Read-only. Draws the sample with fixed seeds and writes `items.json`, `items-after.json`, `transcripts.json` and `key.json` |
| `s6/pilot-marking.html` | The marking page (code only; loads the json files from its own folder) |
| `s6/import-pilot-marks.ts` | Maps the page's exported marks to `rt_marks` rows; dry run by default, `--write` appends |
| `s6/score-pilot.ts` | Read-only. Each section 8a figure with n, a Wilson 95% interval and pass / fail |
| `s6/pilot-config.ts`, `sampling.ts`, `text-view.ts` | Shared constants and answer checks; seeded sampling and the S4 allocation; readable text and listen times |

### The sample

Runs (defaults, each can be overridden): S2 `rt-s2-pilot-20261207`, S3 `rt-s3-pilot-20261207-r` (span rule `tiled-v1`, detail rule `reassign-v1`), S4 `rt-s4-pilot-20261207-r`, recall `rt-s4-recall-20261207-r`. The builder refuses a run that is not completed, a different span or detail rule, an S4 run that read another S3 run, or a recall run that checked another primary run.

| Kind | Items | Drawn from |
|---|---|---|
| `s2_span` | 60 | every span (any speaker, any type) of every telling in the S3 run's plan, spans made by `spansOfTelling` under `tiled-v1` from each telling's final S2 attempt. Seed `rt-mark8a-s2-v1`. Target: `rt_segments.id` |
| `s3_detail` | 100 | the **valid** `row_kind = 'detail'` rows of the final attempt of each telling in the S3 run, **whatever the origin** (VOLUNTEERED, SPECIFIC_Q, INTERVIEWER, UNCLEAR). Telling-code rows (MEANING, CERTAINTY, TEMPLATE_TERM, SET_PIECE) are not details and are not sampled; neither are invalid rows. Seed `rt-mark8a-s3-v1`. Target: `rt_details.id` |
| `s4_change_blind` | 150 | the valid change-coded rows (`valid`, a `change_code`, not a same-event judgement row) of the final attempt of each pair of the primary S4 run, stratified (below). Seed `rt-mark8a-s4-v1`. Target: `rt_alignments.id` |
| `s4_contradiction_review` | all | every valid `CONTRADICTORY` row of that run. A row that was also drawn into the blind 150 is marked blind first |
| `recall_ruling` | all disagreements | what `compareRecall` (`s4/recall.ts`, the function behind `s4/align.ts --recall-report`) lists: pairs whose same-event verdict differs, `CONTRADICTORY` in the recall run only, `CONTRADICTORY` in the primary run only |

Draws use `seedRank` (`lib/hash.ts`: sha256 of seed and id, smallest first), so a draw depends only on the seed and the ids, not on the order rows came back in. The order items are shown in is the same rank under `rt-mark8a-order-v1:<kind>`. The **second checker** gets 20% (rounded up) of each kind, ranked under `rt-mark8a-second-v1:<kind>`, flagged `second_checker` in the items; 12 / 20 / 30 of S2 / S3 / S4 blind.

**S4 allocation.** Pool counts per code `n_c`, total 150, k = 10 (`S4_MIN_PER_CODE`): every code first gets `min(n_c, 10)`; the remaining slots are shared across the codes in proportion to `n_c - min(n_c, 10)`, by largest remainder (ties to the earlier of CONSISTENT, SIMILAR, CONTRADICTORY, OMITTED, NEW, OTHER, NOT_COVERED); a code never gets more than it has; if the whole pool is 150 or fewer, all of it is taken. Within a code, the rows with the lowest seeded ranks. The pool counts, the floor, the extra, the take and the per-code weights (`n_c / take_c`) are in `key.json` under `s4_sampling`. The sample over-represents rare codes, so the **unweighted** agreement (the figure PROTOCOL 8a words) and a **population-weighted** agreement are both scored. Recorded in PROTOCOL section 13, 2026-12-09.

### What the owner sees, and blinding

**The page was rewritten in plain words (2026-12-09) after the owner could not use the first version.** It never says "span", "ref", "build", "origin", "kind", "segment_type" or "S2/S3/S4" where a person reads it (a test lexes the page's strings and checks). A glossary "Words used on this page" (open on a first visit) defines telling, Telling A and B, AI, transcript, segment, detail, quote, time code, experiencer, interviewer or host, someone else, story part (NDE, BACKSTORY, AFTER, OTHER, one line each) and change code. Every section starts with "What you do here" in numbered steps and one made-up example card, labelled "Example (made up, not part of the marking)", with a filled-in answer and a one-line reason (the blind section has two: a two-sided and a one-sided match). Questions are literal:

| Section | What the owner answers | Stored (as before unless noted) |
|---|---|---|
| 1 Segments (`s2_span`) | "Who is talking for this whole segment?" The experiencer / The interviewer or host / Someone else / **More than one person** / Can't tell. "Which part of the story is this segment about?" NDE / BACKSTORY / AFTER / OTHER (each with its one-line definition) / Can't tell. A note says this is about who talks, not spelling (the words are YouTube's automatic captions) | `speaker_right` (the answer equals the AI's label; "more than one person" is not right; can't tell is `cannot_tell`) and `correct_speaker` (**now may be `MIXED`**); `type_right` and `correct_type` likewise |
| 2 Details (`s3_detail`) | "Are the highlighted words in the video, and do they back up the detail as the AI wrote it?" Yes / No / Can't tell. "Is the AI right about who said it?" (the AI's label in plain words, from `prompts/extract-v1.md`: said by the experiencer without being asked / in answer to a specific question / by the interviewer or host / unclear); if No, who: the experiencer without being asked / the experiencer answering a question / the interviewer or host / someone else. "Is this one single fact?" | `quote_real`, `speaker_right`, **`correct_origin`** (`VOLUNTEERED`, `SPECIFIC_Q`, `INTERVIEWER`, `OTHER_PERSON`; required after a No, must differ from the AI's label), `one_detail`. The stored `speaker_right` is the owner's answer about the AI's whole label; **Gate 2 does not use it alone**: the scorer maps labels to speakers (below) |
| 3 Compare two tellings, blind (`s4_change_blind`) | See below | the code in the stored labelling; **new answer `MISSED_MATCH`** |
| 4 Contradictions | "Do you agree that these two details cannot both be true?" Yes / No / Can't tell; if No, how to describe the pair instead (same / changed in degree / not the same detail / repetition) | as before, but only the four two-sided codes are offered |
| 5 Second AI | "Which AI is right?" The first AI / The second AI / Both are wrong / Can't tell; "second AI" is defined as a different, larger AI model asked the same question on the recall pairs, and a "ruling" as the owner's decision about which AI is right | `primary_right` / `recall_right` / `both_wrong` / `cannot_tell` |

**Section 3 offers only the answers that fit the card.** A two-sided card (a detail from both tellings): "Same, maybe in different words" (CONSISTENT); "Same detail, but changed in degree or exactness" (SIMILAR) then "How does B differ from A?" (B is more specific / less specific / changes it another way); "They cannot both be true" (CONTRADICTORY); "Not the same detail: the AI matched two different things" (NOT_SAME_DETAIL); "A repetition, self-correction or aside, not a real detail" (OTHER); Can't tell. A one-sided card (a detail from one telling, no match in the other; says so plainly and points to the other telling's transcript, search box and time codes): "Telling X covers this part of the story but never mentions this detail" (ONLY_A, or ONLY_B when B has the detail), "Telling X does not cover this part of the story at all" (NOT_COVERED), "Telling X does mention it: the AI missed the match" (**MISSED_MATCH**, never equal to an AI code, so always a disagreement; the scorer prints how often it was chosen), repetition or aside (OTHER), Can't tell. `shown_sides` in `key.json` records which sides a card shows, and the importer refuses an answer the card did not offer. "Part of the story" is explained without naming NDE or BACKSTORY. `items.json` holds the segments, the details and the blind items. **A blind item holds no AI code, no subtype, no pair id, no person code, no title, no date, no `story_part`, no segment type, no event label and not the stored earlier / later order** (a test checks every key and value of the 150). The story part (NDE or BACKSTORY) is the confirmatory contrast and PROTOCOL section 13 (2026-12-07, decision 2) hides it from the S4 model, so it stays in `key.json` and on the review and recall items only. **One-sided rows are only partly blind:** where a side has no detail (`present: false`) the present side settles which telling is A and which is B, and the model's pairing is shown. The scorer prints S4 agreement for two-sided and one-sided rows beside the overall figure (the overall stays the gate). A and B are as the model saw them, by the run's recorded coin (`params.order_seed`, `assignmentSwapped`), not earlier and later. The codes are in `pilot-config.ts` `CODEBOOK`; `ONLY_A` / `ONLY_B` stand where the stored codes say OMITTED / NEW.

**Time codes on every card (owner's request, 2026-12-09).** Every card side that has text shows "at m:ss" (h:mm:ss over an hour) as visible text plus a "Listen" link that opens YouTube at that second, **in the blind section too**. Segments show "from 12:40 to 15:05" (start from the first words, end from the caption line holding the last words, `listenEndSeconds`); details show the time of their quote. The time is the start of the caption line holding the first 6 words, minus 3 seconds (as round 2 did, `dupcheck/build.py`); when those words occur more than once the occurrence nearest to where the passage sits in the transcript is used (`text-view.ts` `listenSeconds`). Where a video has no caption times the card says "No time codes for this video: use the transcript below." (and, when only the words were not found, a message to search the transcript). The build prints the number of videos without caption times and, per section, how many items are affected (`missingTimeReport`); the first real run is the only place this can be counted. **A YouTube page shows each video's upload date, which would tell the owner which telling came first:** every blind card says "Please don't look at it". `build-pilot-marking.ts --no-blind-links` leaves the time codes and links off the blind section (on by default now). Every card also offers the **full transcript** ("Show the full transcript of Telling A", from `transcripts.json`, which now holds the videos of every card): a time code at the start of each paragraph (about every 30 seconds, each a link; paragraphs are placed by matching the first words of a caption line against the transcript, going forward only, and a line that does not match is skipped, so no time is guessed; `transcriptMarks`), a find box that highlights matches (case, punctuation and spacing between words do not matter; "Next match"), and the quote or segment highlighted. An open transcript stays open and keeps its search when an answer is clicked. **Approximate time codes.** When a passage's own words are not found in the captions of a video that has caption times (the first real dry run: segments 15 of 60, details 11 of 100, blind 28 of 150, review 5 of 13, recall 2 of 8), the time is the nearest matched caption line **before** the passage (the same anchors that place the transcript paragraphs; `approxStartSeconds`), minus the 3 seconds of lead-in, so the link always lands before the passage and the passage starts at most one anchor gap (about 30 seconds, more where lines were skipped) after it. A segment's end is the start of the first anchor after it, else the end of the captions (`approxEndSeconds`). The card says "at about 12:37" with "(approximate: the exact words were not found in the captions, so the link starts a little before them)"; the data has `t_approx` / `end_approx`. Only a video with no caption times has no time code (it keeps the transcript message). The build report prints, per section, cards with exact / approximate / no time codes. These time codes have only been tested on synthetic captions.

**How the sections lock.** `items-after.json` holds the contradiction review and the recall rulings, which show AI answers. The page does not fetch it until the marker has pressed "Open sections 4 and 5" in the lock panel, which is offered only when every blind item that marker was given is answered completely (the owner: all 150; a second checker: their 30). Pressing it writes an unlock record (`kind: '_unlock'`, with the time), after which the page makes the blind answers read-only. The importer checks the same order from the export: it refuses review or recall marks from a marker who has no unlock record, who had not answered every blind item when unlocking, or who changed a blind answer after unlocking (`--allow-blind-order-violations` imports them anyway, tagged `fields.blind_order_violation`). The lock is a courtesy of the page, not a security boundary: `items-after.json` is reachable by URL, so a person who opens it by hand can read it; the real controls are the unlock record and the importer's order check, which makes a breach visible. Also, every page reads the whole `marks8a` collection, so a second checker could see the owner's marks (never the AI answers on the blind items, which are not in any mark).

**Readable text.** The pipeline works in the normalised transcript (lower case, no punctuation). The builder keeps the original whitespace-separated words and maps each normalised token to its word, so spans and quotes are shown as spoken with punctuation; the mapping is checked against the normalised transcript and, if it does not match for a video, that video is shown in normalised form (the build says so). Offsets are the pipeline's stored ones (`start` / `endExcl` of `tiledSpans`, `quote_norm_offset`), trusted only when the quote really sits there.

### Marks in `rt_marks`

| kind | target_table | answer | `shown_ai_answer` |
|---|---|---|---|
| `s2_span` | `rt_segments` | `correct` / `incorrect` / `cannot_tell` (fields: `speaker_right`, `type_right`, `correct_speaker` (may be `MIXED`: more than one person), `correct_type`) | true |
| `s3_detail` | `rt_details` | same (fields: `quote_real`, `speaker_right`, `correct_origin` after a No, `one_detail`) | true |
| `s4_change_blind` | `rt_alignments` | the code in the **stored** labelling (CONSISTENT, SIMILAR, CONTRADICTORY, OMITTED, NEW, OTHER, NOT_COVERED), `NOT_SAME_DETAIL`, `MISSED_MATCH` or `cannot_tell`; fields keep the code as marked and the model's A / B order | **false** |
| `s4_contradiction_review` | `rt_alignments` | `agree` / `disagree` / `cannot_tell` (+ `owner_code` on a disagreement) | true |
| `recall_ruling` | `rt_alignments` (a same-event difference: null, `same_event:<pair_id>`) | `primary_right` / `recall_right` / `both_wrong` / `cannot_tell` | true |

`sample_id` is the seed (`rt-mark8a-s2-v1`, `-s3-v1`, `-s4-v1`; `rt-mark8a-s4-contra-v1` and `rt-mark8a-recall-v1` for the two censuses). `marker_id` is a role code (`owner`, `second_checker_1`, ...), numbered by `markerCodes` of `s1/import-dup-marks.ts` over the marks of the file given; names and platform user ids are not stored (a test checks the rows). If a second checker marked in the duplicate check too, check that the numbering gives the same code before importing.

### Scoring (`s6/score-pilot.ts`)

Owner marks only (the latest row per target from `rt_latest_marks`), each figure with n and a Wilson 95% interval. **Policy:** a "can't tell" counts as not correct and not in agreement and stays in the denominator (the figure among answered items is printed beside it); unmarked items are left out of the denominator, and **a pass or fail is printed only when the owner has marked every item of the sample, otherwise the line says "pending"**. Scoring one owner only: if the owner marked under two platform user ids the marker ids come out as `owner_1`, `owner_2` and the scorer refuses (import the marks of one id, or ask for a decision).

**THE gate lines** (definitions fixed before any mark was made, PROTOCOL section 13 row 2026-12-09, pending the owner's confirmation; `score-pilot.ts` prints them first as GATE 1 to 3):

- **Gate 1, quote validity:** the share of the sampled S3 details (drawn only from details the code verified as valid) whose quote the owner marks as said in this video **and** supporting the detail (`quote_real = yes`); "can't tell" is not valid; at least 97%. This is stricter than the tally's verbatim check, which only shows the quote is in the transcript.
- **Gate 2, speaker attribution:** passes only if the S2 span speaker accuracy **and** the S3 detail speaker accuracy are each at least 90%, **scored on who spoke only** (the owner's definition of "is the speaker right"). S3: the AI's origin label maps to a speaker (`VOLUNTEERED` and `SPECIFIC_Q`: the experiencer; `INTERVIEWER`: the interviewer; `UNCLEAR`: none). The detail's speaker is right when the owner says the label is right, **or** says No but names an origin (`correct_origin`) whose speaker equals the label's speaker (the AI said "unprompted", the owner says "answering a question": the speaker is still right). `UNCLEAR` is never right; can't tell is not right (the conservative rule). The stricter whole-label agreement (the owner's own Yes, so unprompted-vs-asked counts) is printed "for information" beside it, with no threshold. If one has failed on a complete sample the gate is FAIL even while the other is pending. The pooled figure is printed "for information" with no threshold.
- **Gate 3, S4:** agreement of the owner's blind code with the AI code (stored labelling), overall: at least 85% **and** a Wilson lower bound of at least 80%. Printed beside it, for information: agreement for two-sided and one-sided rows (a side with no detail), per AI code, the confusion matrix, SIMILAR subtype agreement and the population-weighted figure.
- Contradiction review: how often the owner agrees; the code they gave when not. Recall rulings: counts by type and ruling, and how many recall-only items the owner ruled "recall right" (contradictions the primary run missed).
- Cohen's kappa between the owner and each second checker per question (S2, S3, S4 code, review, rulings) when second-checker marks exist; otherwise the report says one person did the checking.

### Commands, in order

```bash
R="npx ts-node --transpile-only --project scripts/tsconfig.json scripts/retelling-study"
# needs NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (read-only use)
$R/s4/align.ts --pilot --recall-report --run-id rt-s4-recall-20261207-r      # (existing) the disagreement list the builder also derives
# 1. build: reads the database (select only), writes out/pilot-marking/{items,items-after,transcripts,key}.json
$R/s6/build-pilot-marking.ts --dry-run                                        # counts, the S4 allocation, time codes missing per section, and whether the sample
                                                                              # is IDENTICAL to the files already in out/pilot-marking (it must be: same refs, numbers, flags)
$R/s6/build-pilot-marking.ts
# 2. publish pilot-marking.html together with items.json, items-after.json and transcripts.json (NOT key.json) in one folder
#    scripts/retelling-study/s6/pilot-marking.html and scripts/retelling-study/out/pilot-marking/*.json
# 3. the owner (and optionally a second checker, role "Second checker") marks; export the collection marks8a as JSONL to
#    scripts/retelling-study/out/pilot-marking/marks8a_raw.jsonl
# 4. import: dry run, then conflict check against rt_marks, then the write (needs the migration applied)
$R/s6/import-pilot-marks.ts scripts/retelling-study/out/pilot-marking/marks8a_raw.jsonl
$R/s6/import-pilot-marks.ts scripts/retelling-study/out/pilot-marking/marks8a_raw.jsonl --check-db
$R/s6/import-pilot-marks.ts scripts/retelling-study/out/pilot-marking/marks8a_raw.jsonl --write
# 5. score (read-only)
$R/s6/score-pilot.ts
```

**The sample is fixed once published:** the build compares the sampled refs, their numbers and second-checker flags with `items.json` / `items-after.json` already in the output folder (or `--previous <folder>`), prints "sample: IDENTICAL" or "DIFFERENT", and refuses to write on a difference unless `--allow-new-sample` is given. The format is now `rt-pilot-marking-v2`, so `build_id` changes and marks made on the old page are refused by the importer (none exist). Re-running the build on the same database gives byte-identical files and the same `build_id`; marks made on another build are refused by the importer. A re-import is safe: rows already in `rt_marks` with the same answer are skipped, a different answer for the same marker and target is refused (rows are append-only; a correction is a newer row, added by hand after review).

## §8b full-run hand check, the "audit" (S8b)

PROTOCOL 8b asks for two things after the full run: **(1)** every AI-reported `CONTRADICTORY` of the full S4 run goes to the owner, and only the ones the owner confirms are counted in the analysis; **(2)** a final random audit of **200 change codes and 100 details** to estimate full-run accuracy, the figures that are published (each with n and a Wilson 95% interval). `s8b/` builds, imports and scores both, reusing the pilot marking system of `s6/`. **None of it calls a model; the only database write is `s8b/import-audit-marks.ts --write` (INSERT into `rt_marks`, run by a human after a dry run); no migration is needed** (`audit_change` and `audit_detail` are already in the `mark_kind` list of the base migration). It has only been tested on synthetic data: the full S3 and S4 runs do not exist yet, and there are no default run ids. Everything that holds transcript text, quotes, titles, person codes or the answer key goes under `out/audit-8b/` (gitignored); `s8b/` holds code and the page only (a test fails otherwise).

| File | Does |
|---|---|
| `s8b/build-audit.ts` | Read-only. `--s3-run <id> --s4-run <id>` (both required, both `scope = full`, completed). Draws the samples with fixed seeds and writes `items.json`, `items-after.json`, `transcripts.json` (only the videos behind the cards) and `key.json` |
| `s8b/audit-marking.html` | The marking page (code only), a sibling of `s6/pilot-marking.html`: same look, saving and transcript view; three sections instead of five; collection `marks8b` |
| `s8b/import-audit-marks.ts` | The pilot importer with the audit's profile (`runImport` in `s6/import-pilot-marks.ts`): dry run by default, role codes, append-only INSERT |
| `s8b/score-audit.ts` | Read-only. The published figures with n and Wilson 95% intervals; no pass / fail (8b sets no threshold) |
| `s8b/audit-config.ts` | Kinds, seeds, sample sizes, the answer checks (`auditCheckFields`) and the importer profile |

**What was generalised, not copied.** The pilot importer now takes a `MarkProfile` (kinds, blind kinds, after-blind kinds, shown-AI flags, collection, key format, answer check, answer shape); its default is the pilot, so `s6/import-pilot-marks.ts` behaves as before (its tests pass unchanged apart from one cast). The per-video time code logic is `makeTimeCoder` in `s6/text-view.ts`, now used by both builders; `missingTimeReport` takes the name of the blind kind; `score-pilot.ts` exports `metric`, `marksOf`, `pct`, `prop`. Sampling (`rankSample`, `shuffled`, `secondCheckerIds`), the quote view, the codebook and the stats (`book-tally/lib/stats.ts` Wilson, kappa, confusion matrix) are the pilot's. The page is a trimmed sibling of the pilot page (the pilot page was left untouched because the owner marks on it); a test runs both pages' checking code against the TypeScript checks.

### The samples (PROTOCOL 13 row to be committed before any audit mark is made)

| Kind | Items | Drawn from |
|---|---|---|
| `audit_detail` | 100 | a **simple random sample** (seed `rt-audit8b-s3-v1`) of the valid `row_kind = 'detail'` rows of the final attempt of each telling of the full S3 run, whatever the origin; telling-code rows and invalid rows are not details. Target `rt_details.id` |
| `audit_change` | 200 | a **simple random sample, no stratification** (seed `rt-audit8b-s4-v1`) of the valid change-coded rows of the final attempt of each pair of the full primary S4 run **whose same-event verdict is yes** (the pairs `s7/assemble.ts` aligns), all seven codes. Target `rt_alignments.id`. **Blind** |
| `s4_contradiction_review` | all | **every** valid `CONTRADICTORY` row of those rows (a census, with the AI code shown, after the blind section). A row also drawn into the 200 is marked blind first and is flagged `also_in_blind_sample` in `key.json`; the sample stays simple random. Target `rt_alignments.id`, **the full S4 run's ids, the convention `s7/load.ts` reads** |

Order, second checker: items are shown in the lowest-rank order under `rt-audit8b-order-v1:<kind>`; a seeded 20% (rounded up) of each kind, ranked under `rt-audit8b-second-v1:<kind>`, is flagged `second_checker` (owner decision 2026-12-07, item 5: a second person marks 20% of the hand-check samples); 20 / 40 of the details / change codes. Draws use `seedRank` (sha256 of seed and id, smallest first), so they depend only on the seed and the ids.

**Why simple random for the 200 (the pilot stratified).** The pilot needed enough rows of every code to test the prompt. The audit's job is to estimate the accuracy of the full run, and PROTOCOL 8b says "random audit ... to estimate full-run accuracy". A simple random sample estimates that directly, with the Wilson interval valid as is, with no weights; and any subset of it (one AI code, two-sided pairs, rows that enter the rates) is itself a simple random sample of that subset of the run, so the per-code and per-kind figures printed beside the overall one are valid too. **Cost:** a rare code gets few rows (CONTRADICTORY is about 1% of rows, so about 2 of 200), so its own accuracy has a very wide interval; the contradiction census covers that code completely (the share the owner confirms is a full-population figure, not an estimate). Stratification is not needed for the published overall figure; if the owner wants a tighter per-code figure for OMITTED / NEW (the codes behind the "not mentioned" rates), the right tool is a separate, pre-registered top-up sample of that code, not a change to this draw. The key records the pool size and the sample size of every code.

The pool for the change codes is the same one S7 uses (final attempt, valid, coded, same-event yes), including `NOT_COVERED` rows, which S7 leaves out of the rates (the audit checks the coverage decision too; the scorer prints the agreement over the rows that enter the rates beside the overall figure). A run that is not completed, not `scope = full`, a long-run (`reuse`) S3 run, an S4 run that read another S3 run, a recall-check run, or a span / detail rule other than `tiled-v1` / `reassign-v1` is refused (`--allow-pilot-scope` accepts pilot-scope runs for a rehearsal). The sample is fixed once published: re-running the build compares refs, numbers and flags with the files in the output folder and refuses to overwrite on a difference unless `--allow-new-sample`.

### What the owner sees

The page follows the owner's feedback on the pilot page: plain words (a test lexes the page's strings and rejects "span", "ref", "build", "origin", "kind", "S2/S3/S4/S8"), numbered "What you do here" steps and a made-up worked example in every section, and a glossary "Words used on this page" (telling, Telling A and B, AI, transcript, detail, quote, time code, **upload date**, experiencer, interviewer or host, someone else, story part, change code), open on a first visit. Three sections, in order:

1. **Details** (`audit_detail`). Three questions per card: are the highlighted words in the video and do they back up the detail; **"Who is talking in the highlighted words?"** (the experiencer without being asked / the experiencer answering a specific question / the interviewer or host / someone else / **more than one person** / can't tell, each with a one-line definition; the AI's own label sits in the tinted line above); is it one single fact. Stored as the pilot's `s3_detail` fields, with `correct_origin` now able to be `MIXED`.
2. **Compare two tellings, blind** (`audit_change`). The pilot's blind card: A and B as the model saw them (the run's recorded coin), the answers that fit the card, one-sided cards pointing to the other transcript. **A blind item holds no AI code, no subtype, no pair id, no person code, no title, no channel, no date, no story part, no event label, no segment type and no origin label** (a test checks every key and value of the 200). It carries a time code and a Listen link on every present side (`--no-blind-links` turns them off), and every blind card says "The YouTube page shows each video's upload date. Please don't look at the upload date: it would tell you which telling came first." One-sided cards are only partly blind (the present side settles which telling is A or B), as in the pilot.
3. **Contradictions** (`s4_contradiction_review`). Locked until every blind card the marker was given is answered; the unlock record, the importer's order check (`blind_incomplete_at_unlock`, `blind_changed_after_unlock`, `no_unlock_record`) and the read-only blind answers are the pilot's. The card says the AI called the pair contradictory, and that only the pairs the owner agrees with are counted.

**Time codes on every card** (owner's request): "at m:ss" and a "Listen" link on each side with text; "at about m:ss" with the approximate-time explanation when the words were not found in the captions (the nearest matched caption line before the passage); "No time codes for this video: use the transcript below." for a video without caption times. The build report counts exact / approximate / none per section. Every card also offers the full transcript with paragraph time codes and a search box. These time codes have only been tested on synthetic captions.

### Marks in `rt_marks`

| kind | target_table | answer | `shown_ai_answer` |
|---|---|---|---|
| `audit_detail` | `rt_details` | `correct` / `incorrect` / `cannot_tell` (fields: `quote_real`, `speaker_right`, `correct_origin` after a No (may be `MIXED`), `one_detail`) | true |
| `audit_change` | `rt_alignments` | the code in the **stored** labelling (CONSISTENT, SIMILAR, CONTRADICTORY, OMITTED, NEW, OTHER, NOT_COVERED), `NOT_SAME_DETAIL`, `MISSED_MATCH` or `cannot_tell`; fields keep the code as marked and the model's A / B order | **false** (the schema forces it) |
| `s4_contradiction_review` | `rt_alignments` | `agree` / `disagree` / `cannot_tell` (+ `owner_code` on a disagreement) | true |

`sample_id` is the seed (`rt-audit8b-s3-v1`, `rt-audit8b-s4-v1`; `rt-audit8b-contra-v1` for the census). `marker_id` is a role code (`owner`, `second_checker_1`, ...) from `markerCodes`, numbered over the marks of the file given; names and platform user ids are not stored. The audit kinds are new kinds, so a pilot `s3_detail` or `s4_change_blind` mark can never be mistaken for an audit mark. The rulings keep the pilot's kind and target convention, which `s7/load.ts` reads (`rt_latest_marks`, kind `s4_contradiction_review`, latest owner mark per alignment id; only `agree` counts). If the owner marked the pilot under one platform user id and the audit under the same one, both imports give the marker id `owner`, which `s7/load.ts` needs (it refuses more than one owner id).

### Scoring (`s8b/score-audit.ts`)

Owner marks only (latest row per target from `rt_latest_marks`). **Policy (the pilot's):** "can't tell" counts as not correct and not in agreement and stays in the denominator (the figure among answered items is printed beside it); unmarked items are not in the denominator, every figure is tagged PARTIAL, and the report says NOT FINAL, until the owner has marked every item of every section. No pass / fail line: 8b sets no threshold.

- **Details:** quote real (said in the video and supports the detail); speaker right **scored on who spoke** (the AI's origin label maps to a speaker: VOLUNTEERED and SPECIFIC_Q the experiencer, INTERVIEWER the interviewer; right when the owner says the label is right or names an origin with the same speaker; UNCLEAR is never right; "more than one person" and can't tell are not right); one single fact; and every question yes (strictest). The whole-label figure (unprompted against asked) is printed for information.
- **Change codes:** agreement of the owner's blind code (stored labelling) with the AI code over the whole sample, the headline figure; for information: rows that enter the rates (all but NOT_COVERED), two-sided and one-sided pairs, per AI code with pool and sample size, SIMILAR subtype agreement, the confusion matrix, how often the owner said MISSED_MATCH.
- **Contradiction census:** how many of every AI-reported CONTRADICTORY the owner confirmed, disagreed with (and the code they gave), could not tell, or has not ruled yet. The confirmed share is a precision figure (how many reported contradictions are real), not a recall; the recall check was a pilot instrument (8a).
- Cohen's kappa between the owner and each second checker per question; otherwise the report says one person did the checking.
- **Limits.** The Wilson interval treats rows as independent; rows of one person or pair are clustered, so the interval is a little too narrow. The pools are large against the samples, so no finite-population correction is applied. S2 segmentation is not audited (8b names change codes and details only).

### Commands, in order

```bash
R="npx ts-node --transpile-only --project scripts/tsconfig.json scripts/retelling-study"
# needs NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (read-only use); only after the full S3 and S4 runs are completed
$R/s8b/build-audit.ts --s3-run <full S3 run id> --s4-run <full primary S4 run id> --dry-run   # counts, pool sizes, time codes per section, sample IDENTICAL / DIFFERENT
$R/s8b/build-audit.ts --s3-run <full S3 run id> --s4-run <full primary S4 run id>             # writes out/audit-8b/{items,items-after,transcripts,key}.json
# publish audit-marking.html together with items.json, items-after.json and transcripts.json (NOT key.json) in one folder
# the owner (and optionally a second checker) marks; export the collection marks8b as JSONL to out/audit-8b/marks8b_raw.jsonl
$R/s8b/import-audit-marks.ts scripts/retelling-study/out/audit-8b/marks8b_raw.jsonl            # dry run
$R/s8b/import-audit-marks.ts scripts/retelling-study/out/audit-8b/marks8b_raw.jsonl --check-db
$R/s8b/import-audit-marks.ts scripts/retelling-study/out/audit-8b/marks8b_raw.jsonl --write
$R/s8b/score-audit.ts [--json out/audit-8b/score.json]                                          # read-only
```

## S7 analysis (`s7/`)

Implements PROTOCOL section 9 and `PREREGISTRATION.md` (frozen 2026-12-07 at `39b9d9a4f95151ed33d07bfadb3526a28a5025bc`). **Read-only: it selects from `rt_*` tables (and from `nde_vids` only to count words) and writes files. No model call, no database write, no migration.** It has not been run on real data; the tests use small made-up fixtures only.

| File | Does |
|---|---|
| `s7/config.ts` | Margins (C1 -5 points, C2 +1 point), 2,000 resamples, the bootstrap seed, the Wardell et al. 2025 reference, the frozen-plan commit |
| `s7/stats.ts` | Mean, median, percentile bootstrap over people (seeded, `mulberry32` from `book-tally/job2/sampling.ts`), Spearman |
| `s7/model.ts` | Types and the pair calculation (PROTOCOL 6f), volunteered details only, person values |
| `s7/confirmatory.ts` | C1, C2, their decision rules, the SET_PIECE rehearsal split |
| `s7/exploratory.ts` | Code shares (E1), relations (E2, E4, E6 and the rest), NEW by origin (E3), telling codes over time (E5) |
| `s7/assemble.ts` | Pure: raw rows to the model (same-event rule, final attempt, parts, rulings, dates, word counts) |
| `s7/load.ts` | The READ-ONLY loader for one S4 run id |
| `s7/readonly.ts`, `s7/gate.ts` | A client that can only select (insert, update, upsert, delete and rpc throw); when a C1 / C2 decision may be printed |
| `s7/analyse.ts`, `s7/report.ts`, `s7/run.ts` | All calculations; the Markdown and CSV writer; the command |

```bash
R="npx ts-node --transpile-only --project scripts/tsconfig.json scripts/retelling-study"
# needs NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (used for select only)
$R/s7/run.ts --s4-run <completed primary S4 run id> [--out scripts/retelling-study/out/s7] [--seed <string>]
```

**When a decision is printed (`s7/gate.ts`).** (1) Only the run that is the full re-run (`rt_runs.scope = 'full'`, `params.mode` not `long_run`, no `plan.reuse`) is the confirmatory analysis (PROTOCOL 8b; PROTOCOL 13, 2026-12-07 decision 1: the long run is never pooled into C1 or C2). For any other run the report and every table are labelled "NOT the confirmatory analysis (pilot / long-run data)" and no decision is printed. (2) The preregistered analysis uses the recorded seed; with `--seed X` every output is labelled "not the preregistered analysis (seed X)" and no decision is printed. (3) While any AI-reported CONTRADICTORY has no owner ruling, the report and the CLI log print "PROVISIONAL: no decision until every contradiction has a ruling (n unreviewed)" instead of a C2 decision; C1 is unaffected. Every CSV table ends with an `analysis_status` column carrying the label that applies.

**Small cells (PROTOCOL 11).** Any cell, group or relation with fewer than 5 people (the overall C1 / C2, the rehearsal groups, code shares, relations, E3, each telling number, the reference table, flow rows) shows "fewer than 5 people" (`<5` in the CSVs) instead of its figures, and no decision. **Complementary suppression:** the all-people row is shown, and all people = below + above + unknown share, so when either rehearsal group, or a non-zero count of people with an unknown share, is under 5, BOTH rehearsal groups are hidden (people counts and figures, in REPORT.md and `confirmatory.csv`) and the unknown count is shown only as "fewer than 5 people"; otherwise the small group could be got back by subtraction. The run log prints only the all-people results. **Resamples.** Each correlation shows how many of the 2,000 bootstrap resamples were defined; its interval is not shown when fewer than 1,900 were.

Output goes to `<out>/<run id>/REPORT.md` and `<out>/<run id>/tables/*.csv` (`flow`, `row_flow`, `confirmatory`, `code_shares`, `relations`, `new_by_origin`, `telling_codes`, `reference_wardell`, `contradiction_review`). The default folder is gitignored. **Aggregates only (PROTOCOL 11):** no per-person or per-pair line, no person code, no video id; the writer refuses to write any file that contains an identifier of the input (a test checks it). The report carries the "hand-checked, not peer-reviewed" label, the frozen-plan commit (read from `PROTOCOL.md` and `PREREGISTRATION.md`, which must agree), n and a 95% interval on every figure, and the flow counts.

### What the loader reads

| Table | Used for |
|---|---|
| `rt_runs` | the S4 run (must be `completed`, stage S4, not a recall-check run; its stored plan must still hash to `plan_sha256`), its recorded model, prompt hash and span rule |
| `rt_alignments` | `check_role = 'primary'` rows of that run, every attempt |
| `rt_details` | details (segment type, origin) and telling codes of the S3 run the plan names (and the reused run of a long run), through `readS3DetailsFor` |
| `rt_snapshot` | upload dates, titles and descriptions (stated recording dates by `lib/dates.ts`, regex only), and each person's number of videos in the frozen snapshot (before de-duplication; one recording posted on several channels counts more than once) (their raw rows; PROTOCOL 4.6; nothing from S1 is needed). A telling with no upload date is dated from `created_at_source`: labelled, and counted in the report |
| `rt_segments` | S2 spans, to measure each telling's experiencer words (the tiled span rule the run recorded) |
| `rt_latest_marks` | the owner's `s4_contradiction_review` rulings, only for this run's own CONTRADICTORY `rt_alignments.id`s (read in chunks of ids), by id: `agree` confirmed, `disagree` rejected, `cannot_tell`, no mark = unreviewed. More than one owner marker id is refused |
| `nde_vids` | transcripts, **only** to count the experiencer's words; each page is checked against the frozen SHA-256 first, nothing is stored or printed |

### Rules (where the protocol leaves room, what the code does)

- **Unit and intervals.** Pairs are averaged within a person first; intervals are 95% percentile bootstrap intervals (quantiles 2.5 and 97.5, linear interpolation) resampling people, 2,000 resamples, seed `rt-s7-bootstrap-v1`. Each analysis draws its own stream (seed + analysis name), so analyses do not share draws. People are sorted by key before resampling, so row order never matters.
- **Telling codes.** The final attempt of a telling is taken over the model's rows only; SET_PIECE rows are made by code and always stored as attempt 1, so every valid SET_PIECE row is kept (the long run's reused tellings already carry the long run's own SET_PIECE rows). Experiencer words and set-piece words use the same tokenizer (`tokensOf`).
- **Videos in the snapshot (E6)** is the person's number of videos in the frozen snapshot (before de-duplication; one recording posted on several channels counts more than once): raw `rt_snapshot` rows, counted before de-duplication, the language check and the 1,000-word minimum, so it counts videos, not tellings, and not the (capped) number coded. S1's post-preparation count (what is left after those steps) exists only in S1's CSV, not in the database, so S7 cannot use it.
- **Invalid rows** (`detail_not_aligned`, unverified quotes) are counted by part (NDE, BACKSTORY, neither or unknown) in the `row_flow` table, with the other row exclusions.
- **Aligned pairs.** `s4/flow.ts` `sameEventFlow` decides, as its header says S7 must: only "same event yes" pairs with a valid row are used. The rows of a pair are those of its highest attempt.
- **Part of a row** = `segment_type` of its detail(s), kept by code (the model never saw it). A row whose two details differ in part is in neither part and is counted.
- **Volunteered only.** A row counts toward a part's score only when every detail in it was `VOLUNTEERED` (the 2026-12-07 row of PROTOCOL 13). A matched pair with a specific-question detail is out of the score, counted as "not volunteered", and used only in E3.
- **Score** of a code in a pair and part = details in rows with that code / details in all counted rows. For two-detail codes this is exactly the Dice coefficient of PROTOCOL 6f (2 x matches / (details in telling 1 + details in telling 2)); for OMITTED and NEW, which have one detail per row, it is the share of the pair's details (a literal "2 x omitted" would double-count), so all shares add to 1. `NOT_COVERED` rows are left out of every rate (6d); `OTHER` rows stay in the denominator.
- **Confirmatory person value** = mean over the person's pairs of (NDE score minus BACKSTORY score), over pairs that have volunteered details in both parts (consecutive pairs and the first-to-last pair, as PROTOCOL 5 defines "their pairs"). A pair missing a part gives no difference and is left out (counted in the flow); a person with no such pair is out of C1 and C2.
- **C1 / C2 decision rules**, as `PREREGISTRATION.md` words them. C1 (H1: difference greater than -5 points): counts against when the whole interval is below -5; inconclusive when it includes -5; the remaining case, the whole interval above -5, is reported as "supports H1". C2 (H2: at most +1 point): counts against when the whole interval is above +1; inconclusive when it includes +1; whole interval below +1 is "supports H2". An interval that touches the margin counts as including it.
- **C2 counts only owner-confirmed contradictions (PROTOCOL 8b).** An AI-reported contradiction that is rejected, "can't tell" or has no ruling yet stays among the pair's details (denominator) and in no numerator but `CONTRADICTORY_NOT_CONFIRMED`. It is never turned into CONSISTENT: the owner's replacement code is not used. If any AI-reported contradiction has no ruling the report says C2 is provisional. The recall-check rows (`check_role = 'recall_check'`) are not read.
- **Rehearsal split.** The SET_PIECE measure of a person = words in SET_PIECE runs over the person's tellings / experiencer words over the same tellings (tellings with no word count are left out of both). Median among the people in C1 and C2; "below" = at or below the median, "above" = above it (with many people at 0 this is none against some). Both results are shown again per group; these are the same two measures by group, not extra tests.
- **Exploratory.** E1 code shares by part (mean per person, interval). Relations are Spearman correlations across people (each person: mean over their pairs where both variables exist), interval by bootstrap over people (resamples with a constant variable have no correlation and are not counted; `valid_resamples` is in the CSV). Length difference = absolute difference of experiencer words; years between tellings from upload dates, and separately from stated dates only when both tellings have a stated one (a year-only date is read at 2 July, a month at the 16th). E3: share of the later telling's details that are NEW, among volunteered ones and among specific-question ones, both parts pooled, paired within people who have both. E5: MEANING, CERTAINTY and TEMPLATE_TERM per 1,000 experiencer words (valid rows, not limited to volunteered speech), last minus first telling, by telling number, and the share of a person's distinct template terms first used after the first telling. The Wardell et al. 2025 figures (33.6% consistent, 1.4% contradictory) are shown beside the study's own as a reference, never as a control.
- **Numbers are not graded.** The report does not say whether E1 to E7 were met; it prints the figures with their expectation ids.

### Not built (clearly marked in the report and the code)

- **TODO(S5), E7.** The S5 text-similarity scores and their correlation with the S4 consistency scores. No `rt_*` table holds S5 output yet (`rt_runs` allows stage `S5`, nothing stores a similarity score), so there is nothing to read.
- **TODO, AI-generated transcript score.** The sanity check on the existing AI NDE Scale totals (within against between people, with a transcript-length control). Those totals live in `nde_analysis`, which is not an `rt_*` table; S7 reads `rt_*` only.
- `accuracy.md` (the hand-check figures with intervals) is not produced by S7.

## NDE elements study (`el/`)

Design (a draft): `research/retelling-study/ELEMENTS-DESIGN.md`; its "Build notes" section lists the commands and what the owner decides.
One request per telling to the Batch API; the model answers a fixed checklist (G01-G16, X01-X13, D01-D04, F01-F04), each item `described`,
`not_described` or `unclear`, with a quote, an `asked` flag and, for F01 and F02, a value. The study has its own prompt, run rows and table;
the S1 to S7 stages are untouched.

- **One file to edit.** `el/checklist.ts` holds the checklist, the prompt text, the pass-check sizes and thresholds, the analysis settings (length
  match 20%, year bands, how `unclear` counts) and the retry rule. The prompt files are generated from it, never edited by hand:
  `npx tsx scripts/retelling-study/el/build-prompt.ts --version v2` writes `prompts/elements-v2.md` and `.schema.json` (it refuses to change an
  existing file; a test fails when the committed v1 differs from what the checklist generates). A new version is used with `--prompt-version v2`.
- **Model.** Read from `RT_MODEL_ELEMENTS` (no model id in code); it needs a price row in `src/lib/ai/pricing.ts`. **No temperature is sent**: the
  5.5 models reject sampling parameters (see the book-tally README), and the same test that guards the other stages fails if one appears. Output
  is validated against the schema in code; effort `medium`.
- **Input.** The default is the WHOLE transcript (`INPUT TYPE: WHOLE_TRANSCRIPT`; the prompt says to count only the experiencer's words), so the
  pilot tests the full run's condition and E1 measures interviewer-word leakage. `--s2-run <pilot S2 run>` makes the pilot exactly the S2 to S4
  sample (sha record checked; tellings S2 excluded leave and a person left with one telling drops out, as in S3), still shown whole.
  `--input experiencer` (needs `--s2-run`) shows the experiencer's own words only (S2 spans, `[another speaker]` where anyone else spoke; first
  line `INPUT TYPE: EXPERIENCER_ONLY`). Without `--s2-run` the pilot is every telling of the pilot people from S1; full: the whole cohort from S1.
- **Checks.** A quote must be a contiguous run of at least 5 whole words of the text the model saw, after the S3 normalisation (case, accents,
  punctuation, apostrophes ignored); for experiencer-only input it must lie in the experiencer's spans. An answer is asked again (the engine's
  retry rules: allowance 10% of the requests, at most 3 attempts) when it is not JSON, breaks the schema, misses or repeats an item, or has an item with
  an unverified quote or a bad F01 / F02 value. What is still faulty after that stays stored, flagged invalid, and the analysis leaves that
  item out of the pairs it is in (never counted as described or not described). `unclear` is also left out by default.
- **Storage.** A new table `rt_elements` (`supabase/migrations/20261211_001_retelling_elements.sql`, rollback in `supabase/rollbacks/`).
  **Written for review, not applied by any script.** No existing table can hold the answers (`rt_details`, `rt_alignments` and `rt_marks` have fixed
  vocabularies and a segment foreign key). Until it is applied `--estimate` and all tests work; `--submit` and `--resume` refuse with a message.
  `rt_runs.stage` allows only S0 to S7, so the runs use stage `S3` with `params.elements` set (run ids `rt-el-pilot-20261211`, `rt-el-full-20261211`,
  never an S3 id); every reader of an S3 run (S3 upstream checks, S4 planning, S3 cards, pilot marking, the audit builder) refuses such a run. Raw responses go to `rt_raw_responses` and the prompt to `rt_prompts`, as for every paid stage.
- **Analysis** (`el/analyze.ts`, read-only, aggregates only): retention = described in both / described in the earlier one; additions = described only in
  the later / described in the later; overlap = both / either. Each with a Wilson 95% interval (treats elements as independent) and a seeded
  person-level bootstrap interval. Consecutive and first-last pairs are never pooled. By element group (Greyson 16, other, distressing), by years
  between (stated dates when both tellings have one, else upload dates), length-matched (within 20%, experiencer words when both have them) against
  the rest, and volunteered-only (an element the earlier telling gave only when asked leaves the pair; a later mention counts as retained whether or
  not it was asked). **Small cells (shown whole or not at all).** A cell is blanked whole (all three measures and additions per pair)
  when ANY of its measures has 1 to 4 people behind its denominator (the three measures give each other away); a cell with fewer than 5 people
  holding a pair is blanked outright. No pooled counts (DD, DN, ND, NN, missing) are published: the measures carry k and n. **Complementary
  suppression**, per pair kind and per partition of the "all elements" cell: element groups (G / X / D), year bands, length-matched / other, and
  volunteered / asked slice (the volunteered-only cell is "all" minus the elements the earlier telling gave only when asked; that slice is never
  published, so it is always a hidden row). The people behind the hidden rows are counted PER MEASURE (retention: DD+DN, additions: DD+ND,
  overlap: DD+DN+ND): for every measure they must be none or at least 5 in total. Otherwise the fewest shown siblings that repair it are
  blanked too (among those with people behind a failing measure; ties: fewest people hidden, then earlier rows); if none can repair it all of
  them are blanked. Repeated until stable. The total is treated as always known (any fully shown partition rebuilds it). The asked share per
  element group gets the same distinct-people test and pass; the overall asked share and the flow's item totals are shown only with at least 5
  people; a without-answer reason with 1 to 4 tellings is merged into "other reasons"; while that is still 1 to 4 the smallest shown reason is folded in too, so it cannot be got back as tellings minus answered minus the shown reasons. Contradiction candidate
  counts: 1 to 4 people, blanked. Element-level contradiction candidates (F01, F02, X09 / X10) are only
  counted; the pairs with their quotes go to a review file under `out/`.
- **OpenAI model (`lib/openai-batch.ts`).** The same stage, plan, prompt, schema, `max_tokens` sizing, effort (`medium`), retry rules, parser (`el/logic.ts`) and
  storage run on OpenAI's Batch API when `RT_MODEL_ELEMENTS` is an OpenAI id (prefix `gpt-`, `o<digit>`, `chatgpt-`; or `--provider openai` on `--estimate`; the choice is
  recorded in `rt_runs.params.provider` and a stored run keeps it). The shared engine is untouched: `lib/openai-batch.ts` implements the four calls it makes on the
  Anthropic client (`messages.batches.create / retrieve / list / results`) over OpenAI files + batches (`/v1/responses`), so the pending markers, the guarded submit,
  custom ids, the retry allowance (10%, up to 2 retries at doubled max output, input paid again), raw responses (`rt_raw_responses`, Anthropic-shaped message plus
  `usage.reasoning_tokens`; no migration) and cost accounting are the same code. `status: incomplete` with `max_output_tokens` is stored as `stop_reason: max_tokens`
  (retried at doubled size); an expired or cancelled request is unbilled and retried freely. Prices are the gpt-6 rows of `src/lib/ai/pricing.ts` (standard rate, halved for
  the Batch API like every batch; the cached-input rate is its own field, `cachedInputPerM`). The estimate counts input as characters / 3.5 (OpenAI has no free count call
  here) and says so. Differences that cannot be removed: OpenAI caches a shared prompt prefix automatically (the Anthropic run sent `cacheSystem: false`), so the real cost can
  only be lower than estimated; `effort: medium` is each provider's own setting of how much reasoning is spent (reasoning tokens bill as output and count against the max
  output); OpenAI's strict structured output is constrained decoding with the same schema (it is already strict-shaped, so nothing is derived: `toStrictSchema` is the identity
  on it, proved in `tests/openai-batch.test.ts`); no sampling parameter is sent. Commands (pilot, the same 98 tellings):
  `RT_MODEL_ELEMENTS=<id> npx tsx scripts/retelling-study/el/elements.ts --pilot --run-id <new id> --s2-run rt-s2-pilot-20261207 --estimate --dry-run --budget-usd <cap>`, then without
  `--dry-run`, then `--submit --budget-usd <cap>` and `--resume` (each with `--pilot --run-id <new id>`). `analyze.ts` and `marking.ts --build` take the new run id unchanged.
- **Marking** (`el/marking.ts`): builds the pilot checks E1 to E4 under `out/el/<run>/marking/` (gitignored): `items.json` (E1, E2, E4; E2 and E4 carry
  nothing of the model's answers; neutral labels; E1 shows the quote with the words around it; E2 also holds 15 described cells as decoys; E4 lists
  the cause vocabulary and the age format), `items-after.json` (E3, to be shown after E1), `key.json` (never given to a marker), `transcripts.json`
  (the WHOLE transcript by opaque telling reference, the experiencer's S2 passages between `<<` and `>>`; `--s2-run` names the S2 run when the
  plan used none, and is refused unless its snapshot and mode are the elements run's (planning checks the mode in both modes too); the span rule is the one the S2 run records, else the plan's).
  E2 decoys are never E1 cells: with fewer than 15 other described cells there are fewer decoys, and the build says so. Fixed seeds in `CHECKS`. `--out` of `analyze.ts` and `marking.ts` must lie inside `scripts/retelling-study/out/`. `--score --marks <file>` scores a marks file (JSON array of
  `{item, marker_id, marker_role: 'ai_marker'|'owner', answer, fields?}`) against the key with Wilson intervals, the thresholds and the
  agreement and kappa of the second checker on their 20% (for E4, between the two markers' own readings). A marks file with an unknown item, a
  second mark of one role for an item, an unknown role or an invalid answer is refused. A model F01 / F02 value outside the vocabulary counts as not
  confirmed. These marks live in files; nothing is written to `rt_marks`.

Commands (`T="npx tsx scripts/retelling-study/el"`; `<CAP>` in USD, the same in estimate and submit):

```
RT_MODEL_ELEMENTS=<model> $T/elements.ts --pilot --estimate --dry-run --budget-usd <CAP>   # whole transcripts; no API call, no write (add --s2-run rt-s2-pilot-20261207 for the S2 to S4 sample)
RT_MODEL_ELEMENTS=<model> $T/elements.ts --pilot --estimate --budget-usd <CAP>             # free token count, records rt_runs
RT_MODEL_ELEMENTS=<model> $T/elements.ts --pilot --submit --budget-usd <CAP>                                            # SPENDS; needs the migration
RT_MODEL_ELEMENTS=<model> $T/elements.ts --pilot --resume                                                               # collect, parse, store; retries via --submit again
$T/analyze.ts --run-id rt-el-pilot-20261211
$T/marking.ts --build --run-id rt-el-pilot-20261211        # then: $T/marking.ts --score --run-id rt-el-pilot-20261211 --marks <file>
```

| File | What |
|---|---|
| `el/checklist.ts` | the checklist, prompt text, schema, thresholds, analysis settings (edit here) |
| `el/build-prompt.ts` | writes `prompts/elements-<version>.md` and `.schema.json` from the checklist |
| `el/logic.ts` | parser and checker, rows for `rt_elements`, the final answer of a telling |
| `el/stage.ts`, `el/elements.ts` | plan, requests, storage, retries; the command line |
| `el/analyze-logic.ts`, `report.ts`, `load.ts`, `analyze.ts` | the group-level analysis, its report, the read-only loader, the command line |
| `el/marking-logic.ts`, `marking.ts` | pilot checks E1 to E4: samples, items, key, scoring |
