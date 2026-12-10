# G4: fingerprint pilot, prepared (2026-12-10)

Status: **first submission refused by the API at $0; schema fixed (prompt v2); waiting for your yes to re-run.**
See "First submission (v1): refused, $0" at the end. Only aggregate figures
appear here. The sample, the estimate file and the reports stay in the gitignored
`scripts/identity-linking/out/g4/`.

## What was built

- **Prompt `fingerprint-v1`** (`scripts/identity-linking/prompts/fingerprint-v1.md`) and its JSON schema
  (`fingerprint-v1.schema.json`). It follows PLAN.md §5.1: one request per video.
  - **The prompt lists every experiencer** with:
    - a label: own, reading, retelling, mention or unsure;
    - whether they are the main experiencer;
    - their stated name, where it comes from, and a name quote;
    - a start quote;
    - other NDEs they mention.
  - **One fingerprint per NDE told:**
    - nde_label;
    - a self-contained summary of 120 to 200 words;
    - facts, each with a quote (gender only when stated, never from a name; cause from the f0 codes);
    - who they met (n1 codes);
    - 3 to 8 distinctive details, each with a rarity tag;
    - identity clues.
  - **The model sees only** the title, channel, description and transcript. No links, name lists or other
    videos are sent.
  - **Schema:** every object has `additionalProperties: false` and every field is required. A test walks
    the schema and checks this.
- **Pilot sample** (`fingerprint/sample.py`, seed `il-fp-pilot-v1`): 150 videos, all in scope.
  - all 98 Retelling Study pilot tellings (from S3 run `rt-s3-pilot-20261209-v2`);
  - 20 unnamed, 15 first name only, 10 whose title or description suggests two speakers, and 7 at random.
  - All 150 use the `subtitles_punctuated` tier.
- **Quote checker** (`fingerprint/lib/quotes.ts`, rule version `il-quote-v1`), as in PLAN.md §5.4:
  - Exact matching uses `book-tally/lib/quote.ts`, imported rather than copied.
  - The tolerant rule is ported from the Retelling Study's `v3-logic.ts` at commit `2a7678c`. The header
    cites the file and commit. The constants are unchanged: at least 8 words (5 after fillers), at most
    max(1, 10%) word edits, one place only, and strictly closer than any competing text.
  - Spans are tiled from the start quotes (`tiled-v1`), so the host's introduction belongs to no
    experiencer.
  - A host-sourced name quote is checked against the whole video. Every other quote is checked only
    inside its own experiencer's span.
  - Outcomes: exact / tolerant / outside_span / failed.
  - A quote that does not pass is removed from the stored fingerprint and marked with its outcome. It voids
    only that field.
  - An answer is retried only when more than 20% of its quotes fail.
- **Runner** (`fingerprint/run.ts`): reuses `book-tally/lib`, which provides the request builder,
  custom ids, result classification, cost tables, retry budget and pending-submission markers.
  - The model id comes from `IL_MODEL_FINGERPRINT`, never from code.
  - Two arms, effort low and medium, run as `il-fp-pilot-low-v1` and `il-fp-pilot-med-v1`; max_tokens is
    64,000 and each request gets at most 3 attempts.
  - `estimate` is free: it calls `count_tokens` and writes nothing to the database.
  - `submit` refuses to run without `--yes` and `--cap`. It checks that the prompt, schema and every
    transcript are unchanged since the estimate.
  - `submit` splits the cap between the arms. It records a pending marker on `il_runs` before creating a
    batch, and batch creation is never retried automatically.
  - `collect` stores every raw response, then checks the answers. It sends a retry batch only while
    spent + queued worst case stays within the approved cap.
- **Tests:** `npm run test:identity-linking` ran 29 tests and all passed. They cover:
  - quote outcomes, fillers, uniqueness, tiling and outside_span on host words;
  - stripping failed quotes, the 20% rule and unplaced starts;
  - parse errors and retry decisions;
  - worst-case pricing, including the long-context tier;
  - the write guard;
  - output-length statistics.
- The type check of the new files is clean.

## Free estimate (count_tokens, run this session)

| | per arm | both arms |
|---|---|---|
| requests | 150 | 300 |
| input tokens (system + schema + video) | 2,332,424 (median 15,088, p90 22,694, max 32,021) | |
| expected cost, assuming 5,000 (low) / 9,000 (medium) output tokens a request | $0.30 / $0.45 | **$0.76** |
| first-attempt worst case (every output at 64,000 tokens, batch rates) | $2.52 | $5.04 |
| worst case + 10% retries | $2.77 | **$5.54** |

No request is above the 100K-token long-context tier. The expected figure is a planning guess; the cap does
not depend on it.

**Spend so far: $0.0233 of $40** (the G3 embedding).

**Spend rule** (spent + worst case in flight + expected remaining + $2 reserve ≤ $40):

- $0.02 spent;
- $5.54 G4 worst case;
- about $30.6 for the later paid gates at the top of the plan's ranges (G5 $18, G6 $0.08, G7 $0.5,
  G8 $12);
- $2 reserve.

Total about $38.1, so it fits. After the pilot, only its actual cost stays counted.

## What the run would write (append-only `il_` tables; please confirm)

`submit` and `collect` write to these production tables (staging and production share one database).
They write nothing else.

- `il_prompts`: 1 row, the prompt text and schema. No transcripts.
- `il_runs`: 2 rows. Only their bookkeeping columns are updated afterwards.
- `il_raw_responses`: about 300 rows, more if there are retries. Each holds the model's full answer,
  including its quotes.
- `il_readings`: one row per experiencer per video per arm. The fingerprint is stored with every quote
  that did not pass removed.
- `il_quotes`: one row per quote, with its outcome.

The database blocks UPDATE and DELETE on these tables. The runner's client can only select outside `il_`
tables.

## Checked, and not yet checked

- **Checked:** `count_tokens` accepted all 150 requests with the schema attached.
- **Not checked:** full schema validation. It happens only when the batch is created. A rejected schema
  makes each request fail as `invalid_request_error`, and errored requests are not billed.
- **Not built yet:** the scoring of the rest of the pilot gates. It is free and comes after collection:
  - main experiencer vs S2's target person on the 98;
  - narrated readings vs S2's flags;
  - the 50-fingerprint blind-marker sheet;
  - the blind check of tolerant placements.
- **Known limit of tiling:** a guest who retells someone else's NDE in the middle of their own splits
  their span. Their later words then count as the retold person's. The pilot's outside_span counts will
  show how often this happens.
- An experiencer whose start quote cannot be placed gets no span. Their reading is stored as invalid
  (`start_unplaced`) and counted, not guessed.

## Pilot gates (PLAN.md §10, per arm), checked after collection

- no answer cut off at 64k; output length reported (mean, 95th percentile, maximum);
- at least 95% of quotes are exact or tolerant;
- the main experiencer agrees with S2 on the 98;
- narrated readings agree with S2's flags;
- the blind marker finds at least 45 of 50 fingerprints self-contained and accurate.

Effort low is chosen if it passes every gate. If only medium passes, I report the projected total and stop.

## Waiting on you

1. Yes or no to run the pilot, and a cap. I suggest **$5.60**, which covers the $5.54 worst case.
2. Yes or no to the writes into `il_prompts`, `il_runs`, `il_raw_responses`, `il_readings` and
   `il_quotes` listed above.

## First submission (v1): refused, $0

You approved the pilot with a cap of $5.60 and the il_ writes. Both batches were submitted
(`il-fp-pilot-low-v1`, `il-fp-pilot-med-v1`, $2.80 each).

**All 300 requests were refused** with `invalid_request_error`. The API's message was that the schema has too
many parameters with union types: 18 nullable fields, where the limit is 16. This is the schema risk named
above. `count_tokens` did not check it.

- **Cost: $0.0000.** Refused requests are not billed. Spend is still **$0.0233 of $40**.
- **Database:**
  - `il_prompts` holds 1 row (fingerprint v1), and `il_raw_responses` holds 300 error rows.
  - The two v1 runs show `completed`, with 0 readings and $0. The status can no longer change, because the
    table is append-only.
  - The runner now marks a run in which no video gave a usable answer as `failed`.

**Fix: prompt `fingerprint-v2`.** The six optional facts (age, when, place, specific cause, setting, time
gone) are no longer fixed fields that are null when absent. They are now a list `facts.stated` with one
`{kind, value, quote}` item for each fact the video states. Gender and cause category are unchanged.
- The schema has 6 nullable fields now.
- A new test counts union fields: it finds 18 in v1, which matches the API's count, and checks that v2
  stays at 16 or fewer.
- The quote checker checks each stated fact's quote on its own.
- The new runs are `il-fp-pilot-low-v2` and `il-fp-pilot-med-v2`. The v1 rows stay as they are.

**New free estimate (v2, count_tokens):**
- input: 2,233,274 tokens per arm (median 14,427, max 31,360);
- expected: **$0.75**;
- worst case with 10% retries: **$5.53**, which fits the cap of $5.60 you approved.

If the API refuses the v2 schema for some other limit, the cost is again $0, and I stop and report.
