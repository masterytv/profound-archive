# S4 align-v4 ("look-up"): design and estimate (draft 2, after independent review, 2026-12-10)

Status: **approved by the owner (PROTOCOL §13, 2026-12-10), reviewed, changes taken in (section 8), not built, nothing
spent.**

- No migration is needed (section 2, "Storage").
- Aggregate figures only; no person codes, pair ids or transcript quotes. The examples below are made up.

This is the fallback fixed in PROTOCOL §13 (2026-12-09: "if align-v3 fails Gate 3, the next step is self-contained S3
summaries"), shaped by what the missed matches showed. Section 6 lists where it departs from that row.

## 1. Why align-v3 failed

Gate 3 for align-v3 (compose c2): 67/150 = 44.7% (Wilson 95%: 36.9% to 52.7%), against 85% with a lower bound of 80%.
The largest single error: **45 of 109 one-sided items were missed matches**. The other telling does say it.

**The AI marker is right about missed matches.** The owner checked 24 of the align-v2 missed-match cards by hand
(2026-12-10) and agreed with the marker on all 24 (Wilson 95%: 86.2% to 100%).

**Why the 45 were missed.** A read-only sort (2026-12-10, $0) checked each missed match against three things: the
other telling's alignment rows, its full S3 detail list and its transcript.

| Cause | Items | What happened |
| --- | --- | --- |
| Not a detail in the other telling | 19 | The other telling says it, but S3 never wrote it down as a detail there. 16 were never extracted, 2 exist only as a word-for-word repeated-passage row, 1 was extracted but stored invalid. |
| A duplicate of a fact already paired | 14 | The same fact was paired through a near-copy of this detail. 7 of these were coded OTHER (repeat); 7 were coded NEW or OMITTED. |
| A matching detail in a different story part | 9 | Both details exist, but they sat in story parts that were never compared. 3 of these were coded NOT_COVERED. |
| Same story part, not paired | 3 | Both details were in front of the model, and it did not pair them. |

The sort used keyword search and reading. A paraphrasing detail could have been missed, so 19 is approximate.

**What this shows.** The model's judgment is not the main problem:

- When it makes a pair, the pair is right: CONSISTENT was confirmed 18 times out of 19.
- Only 3 of the 45 were missed with both details in front of it.

**The problem is the unit and the search.** S4 compares detail lists, and a fact can't be paired when it is:

- missing from one list;
- split into near-copies;
- filed under another story part.

S3's Gates 1 and 2 check that each detail is real and correctly attributed. They do not check that every fact was
extracted.

## 2. Design

**Main idea:** check each fact against the other telling's text, not against its detail list. That is how the marker
found the 45.

S3 stays as it is. Its details, quotes, counts, and Gates 1 and 2 are unchanged.

Every step below:

- runs as its own step run, with one prompt and one model, under the align-v3 engine rules;
- stores its answers in `rt_raw_responses`;
- is re-parsed from there by the next step and by compose, because `rt_runs.params` cannot be updated after insert;
- feeds a code-only composed run, which s6, s7 and s8b read.

### Step 1. Same-event verdict

- Unchanged.
- **Pilot:** reuse the stored map-v2 answers of `rt-s4v3-pilot-1210-map` ($0). 86 of 88 are usable; the 2 excluded
  pairs stay out.
- **Full run:** map-v2 as built; its story parts are not used.

### Step 2. Enrich (one request per telling, chunks of 80 details; Haiku)

- **Keys:** request keys are per telling. A telling in several pairs is enriched once and shared by all its pairs.
- **Input:**
  - the telling's experiencer-only text;
  - **the S3 line and id of every detail of the telling**, as a reference list;
  - the chunk's details: id, S3 line, quote.
- **Not shown:** `segment_type` and `origin`.
- **Output, for every detail of the chunk:**
  - **`line`:** a self-standing line of at most 25 words. It says who, what, and where in the story, in the speaker's
    terms. It must add or change nothing: "we" stays "we", and a hedge stays a hedge.
  - **`kind`:** one of three values.
    - `fact`: the normal case.
    - `correction`: the speaker corrects an earlier detail. It carries `corrects`, the id of that detail.
    - `aside`: a remark that is not part of the account.
  - **`same_as`:** the id of an earlier detail **anywhere in the telling** (from the reference list) that states the
    same piece of information, or null.
- **Code checks:**
  - every chunk detail is answered exactly once;
  - each `same_as` and `corrects` names an earlier detail of the same telling;
  - a chain of `same_as` resolves to the first detail of its group, the **head**.
- **Answer handling:** an answer that fails the checks is bad and is retried. After the retries, the chunk's details
  become invalid rows (`enrich_failed`), are never coded, and their pair is flagged.
- **Downstream:** corrections and asides are stored as OTHER, with their kind, and are not looked up. Only heads are
  looked up; a repeat takes its head's result (step 4).

### Step 3. Look-up (both directions, chunks of 25 heads; Haiku)

**Input:**

- a chunk of telling A's heads, each with its self-standing line, its S3 quote and about 50 words of experiencer-only
  context either side;
- telling B's full experiencer-only text;
- then the same from B to A.

**Output, one answer per head:**

| Answer | Meaning | Quote required |
| --- | --- | --- |
| `same` | B states the same piece of information, perhaps in other words | B's passage, word for word |
| `changed` | Clearly the same detail, but B says it more strongly, more weakly or more precisely (`subtype`: B relative to the head) | B's passage |
| `contradicts` | B gives a different value for the same detail | B's passage |
| `not_said` | B tells **this part of the story** but does not state this | A B passage showing B tells that part |
| `not_reached` | B never tells this part of the story | none; reported per pair |

`same`, `changed` and `contradicts` also return `b_line`, a one-line description of B's passage. The prompt's
made-up examples separate `same` from a loosely related passage, which is `not_said`.

**Quote checks.** Each quote is verified against B's experiencer-only text:

- an exact match first;
- else the tolerant rule of map-v2, restated as "the only place within B's text".

**A quote that cannot be placed fails only its own head.** That head becomes an invalid row (`lookup_quote_unverified`),
never `not_said`. The whole chunk is retried only when more than 20% of its quotes fail. After the retries, the
remaining failures stay invalid and the pair is flagged.

**Linking a passage to B's details:**

- The verified passage is mapped to the B **heads** whose S3 quotes it overlaps; a repeat maps to its head.
- The link is the **one head with the largest overlap**.
  - A tie, or a passage whose words occur more than once in B, is **ambiguous**: it gets no link and is flagged.
  - With no overlap, the passage gets a **supplementary detail** (see Storage).
- **Links are one-to-one at head level.** A second A head that lands on a B head already paired goes to the code
  prompt. If the code prompt does not pair it, it gets a supplementary detail.

### Step 4. Reconcile (code), then the code prompt (Haiku, existing align-v3 code prompt)

**Directions.** A and B come from the recorded coin. One-sided codes map through earlier and later:

| Telling | Code |
| --- | --- |
| Only in the earlier telling | OMITTED |
| Only in the later telling | NEW |

A `changed` subtype from the B→A direction is **inverted** (MORE_SPECIFIC ↔ LESS_SPECIFIC) before any comparison
and before storage. Subtypes are always stored as B relative to A (rule of 2026-12-07).

**Final by code (no request):**

- **Both directions agree:** a→b and b→a, with the same answer and the same subtype.
- **One-sided:** a head with `not_said` or `not_reached` that no other head's look-up linked to.

**Sent to the code prompt (both quotes with context; it may answer "not the same detail"):**

- the two directions disagree on the code;
- **one-direction pairs:** the reverse answer is `not_said`, `not_reached` or missing;
- every pair with a supplementary detail;
- one-to-one conflicts from step 3.

A code-prompt "not the same detail" leaves both heads one-sided, using their own look-up answers.

**Repeats** take their head's final code and are stored as that code, with `repeat_of:<head id>` in `error` on a
valid row. A repeat of a paired head names the same partner.

**Counting is changed so that repeats cannot double-count** (section 6, item 2). S7 counts each distinct detail once
per code, which equals Dice when links are one-to-one. One owner ruling on a head's CONTRADICTORY applies to its
repeats.

### Step 5. Contradiction check (Sonnet, existing contra-v1 prompt)

- Unchanged.
- A supplementary side is given its `b_line` as "the one-line description".
- Every CONTRADICTORY goes to the owner's review with the check's answer shown. Only owner-confirmed contradictions
  count (C2).

### Storage (no migration)

**Supplementary details** hold the facts that S3 never extracted. They are new `rt_details` rows written by the
look-up run:

| Column | Value |
| --- | --- |
| `run_id` | the look-up run |
| `row_kind` | `detail` |
| `detail_text` | `b_line` |
| `quote` | the verified passage |
| `segment_id`, `segment_type` | the S2 segment that holds the passage |
| `origin` | `UNCLEAR` |
| model, prompt hash | from the look-up run |

- **Outside the compared parts:** a passage that falls outside an NDE or BACKSTORY segment gets an invalid row
  (`lookup_passage_outside_parts`), and its pair is flagged.
- **Why this works:**
  - `rt_alignments` stays as it is: both detail ids are set, and the review key `v3cx:<a>:<b>` works unchanged.
  - **S3's own counts never include these rows**, because S3 counts read the S3 run.
- **Scoring:** VOLUNTEERED-only scores leave out pairs with a supplementary side, and their number is reported.

**Composed rows:**

- `story_part` = `v4`;
- `covered` = true, except for NOT_COVERED;
- invalid rows carry typed `error` tags, each counted in the flow:
  - `enrich_failed`
  - `lookup_quote_unverified`
  - `lookup_passage_outside_parts`
  - `lookup_failed`

**Marks for the enrich checks** use `mark_kind` `s3_detail`, with their own `sample_id`s. Score-pilot filters them
out of Gates 1 and 2.

### Failure table

| Failure (after retries) | Result |
| --- | --- |
| Same-event step | The pair is excluded and counted |
| An enrich chunk | Its details become invalid `enrich_failed` rows; the pair stays in and is flagged |
| A look-up chunk | Its heads become invalid `lookup_failed` rows; the pair stays in and is flagged |
| A look-up head with an unplaced quote | An invalid `lookup_quote_unverified` row, never `not_said` |
| A code-prompt request | Its pairs stay one-sided by their own answers; the pair is flagged |
| Contra | CONTRADICTORY is kept and goes to review |

### Max output per request (first attempt; a truncation retry doubles it up to 64,000)

| Step | max_tokens |
| --- | --- |
| Enrich | 16,000 |
| Look-up (Haiku) | 16,000 |
| Look-up (Sonnet recall) | 12,000 |
| Code | 16,000 |
| Contra | 8,000 |

### Effort level (arm E, approved)

**Primary:** all Haiku steps run at effort medium.

**Arm E** re-runs the look-up at effort **high** on the same 75 pairs; reconcile and code are code-only or reused.

**How arm E is scored:**

- **Only on marked items whose mark decides arm E's answer for that detail.** For example, if arm E pairs `a` with a
  different `b`, the mark on (a, b) cannot score it.
- The number of items that cannot be scored is reported.
- The two arms are compared on the scorable items, paired (McNemar).

**Arm E is information only.** If the owner later wants arm E for the full run, it must first pass its own Gate 3
draw (§8a: prompts and settings are frozen after the gate).

## 3. Re-pilot and marking

**The run:**

- Same 88 pairs, same S3 run (`rt-s3x-pilot-20261209`).
- A new blind sample of 150 S4 items is drawn from the composed run, with the same allocation rule and a new seed
  suffix.
- **At most one row per repeat group:** the draw uses heads only, because repeats share their head's answer.
- The AI marker marks it under the §8a amendment. Gate 3 is unchanged.

**What a card shows:**

- **The detail side:** the S3 line, quote and context, as before. The enrich line is **not** shown, so the card does
  not show the model's own framing.
- **A supplementary side:** B's verified passage, with its context.

**Reported separately for Gate 3**, besides the overall figure, which is the gate:

- two-sided items;
- one-sided items;
- items with a supplementary side, because a passage card may be easier to agree with.

The `one_sided` flag is set from the code, not from a missing detail id.

**Enrich checks, both marked before Gate 3 is scored:**

| Check | Sample | Question | Threshold |
| --- | --- | --- | --- |
| Lines | 100 heads (seed `rt-mark8a-enrich-v1`) | Does this line say only what the speaker said, with nothing added or changed? | 97% |
| Repeat links | 100 `same_as` links (seed `rt-mark8a-sameas-v1`) | Do the two details state the same piece of information? | 95% |

- The marker sees the whole experiencer-only text.
- **If either check fails,** Gate 3 is not scored: the enrich prompt is revised and re-run first.

**Recall check:**

- **Run:** Sonnet 5.5, look-up only, on the same 15 pairs (seed `rt-recall-v1`).
- **Compared on:** raw head answers (per head and direction), against the primary's raw look-up answers, before
  reconcile and contra.
- **Same event:** the comparison comes from the existing Sonnet map run `rt-s4v3-recall-1210-map` ($0).
- **Limitation, stated:** the recall check reuses the primary's Haiku enrich lines and groups, so an enrich error
  that hides a match or a contradiction is shared by both.

**Scope:**

- **In-sample:** the design comes from faults found in these 88 pairs. The §8b audit of the full run is the
  out-of-sample check.
- **Comparability:** align-v4 rates are not comparable with align-v1 to v3 and are never pooled with them.

## 4. Estimate (re-pilot)

**Basis** (`rt_runs`, `rt_details`, read 2026-12-10):

- 98 tellings, 14,103 valid S3 details (144 per telling on average, at most 400);
- 75 of 88 pairs same-event, with 282 details per pair on average;
- about 9,500 tokens of experiencer-only text per telling (the map run averaged 20,600 input tokens a request, for
  two transcripts plus the prompt);
- batch prices per million tokens: Haiku 5.5 $0.05 in, $0.25 out; Sonnet 5.5 $1 in, $5 out.

**Request counts.**

- **Look-up:** counted per detail, not per head, so it can only come in lower.
- **Enrich:** each request also carries the telling's reference list, about 6,000 tokens, added to the expected
  input.

**Worst case and caps.**

- **Worst case:** priced as the engine's spend gate does. Every request is counted at its max_tokens, plus 10% of
  requests retried twice at doubled max_tokens, with the input paid again (`lib/estimate.ts`).
- **Caps:** the worst case rounded up. Each still needs the tool's own `--estimate` and the owner's yes at its run.

| Run | Requests | Expected | Worst case (gate) | Proposed cap |
| --- | --- | --- | --- | --- |
| Same-event (reuse stored map answers) | 0 | $0 | $0 | none |
| Enrich, Haiku | ~225 | $0.51 | ≈$1.8 | $2 |
| Look-up, Haiku | ~1,000 | $1.94 | ≈$7.5 | $8 |
| Code (disagreements, one-direction and supplementary pairs), Haiku | ~200 | $0.14 | ≈$1.4 | $1.5 |
| Contra, Sonnet | ~60 | $0.14 | ≈$4.0 | $4 |
| Recall look-up, Sonnet, 15 pairs | ~200 | $8.50 | ≈$23.4 | $24 |
| **Total** | | **about $11.2 ($12.3 with retries)** | **≈$38** | **$39.5** |
| Arm E: look-up at effort high | ~1,000 | ~$3 | ≈$7.5 | $8 |

**Notes:**

- The recall check is three quarters of the expected cost: Sonnet reads the whole other transcript for every chunk.
- The primary chain (Haiku plus contra) is about $2.7 expected; align-v3's cost $2.0 actual.
- **Budget:** $16.52 spent; $22.68 counted against the $100 limit (two stopped align runs count at their $5 and $2
  caps). That leaves $77.32. With arm E, all caps come to $47.5, which fits.

## 5. Full-run projection (errs high)

**Scaling basis** (as in `S4-FIX-DESIGN.md` §5):

- 1,491 pairs and 1,784 tellings;
- 85% of pairs same-event (75/88);
- the long-run analysis: about 700 pairs and 570 extra tellings;
- 10% retries.

| Item | Expected |
| --- | --- |
| S2 + S3 (unchanged from the earlier projection) | about $49 |
| S4 align-v4: same-event, enrich, look-up, code, contra | about $55 |
| Long-run analysis: S2/S3 about $16, S4 about $25 | about $41 |
| **Total** | **about $145** |

This is **about $68 over** what is left. The earlier $96 projection was already over, and its S4 line was low:
align-v3's actual pilot cost scales to about $34, not $23.

**Levers, measured in the re-pilot:**

- the look-up per head rather than per detail;
- look-up chunks of 50 heads, so the other transcript is sent half as often;
- prompt caching of the transcript, which would be a build change.

**This is an owner decision before the full run, not now:** raise the cap, defer or cut the long-run analysis, or both.

## 6. Owner decisions

Approved 2026-12-10 (PROTOCOL §13):

1. **Build align-v4.** S3 is not re-run; a new enrich step with its own checks takes the place of a Gate 1 re-mark.
2. **Repeats take the code of the fact they repeat.** OTHER is kept for corrections and asides.
3. **Quote-only pairs** are stored with a supplementary detail.
4. **Arm E** runs, as information only.

Recorded in the build's §13 row, as consequences of decisions 1 to 4:

- **Departure from AI-CONS.** §6 adopts AI-CONS for comparability with Wardell et al., and AI-CONS treats repeats as
  "other". Because of decision 2, S7 counts each distinct detail once per code. A sensitivity analysis recomputes the
  results with repeats as OTHER, at $0 because the links are stored.
- **The new enrich checks and their thresholds:** 97% for lines, 95% for links. Gate 3 is not scored until both pass.
- **Every one-direction pair and every supplementary pair is decided by the code prompt.** A verified quote alone
  never makes a pair.
- **`not_said` must show where B tells that part.** `not_reached` rates are reported per pair.
- **Arm E** can become the full-run setting only by passing its own Gate 3 draw.
- **The caps** are restated from the engine's worst-case formula: total $39.5, or $47.5 with arm E. Each run still
  needs the owner's yes on the tool's estimate.

## 7. Risks

- **Over-matching.** With a whole transcript to search, the model may call a loosely related passage `same`. Guards:
  - a verbatim quote;
  - one-to-one links at head level;
  - the code prompt on every pair with only one direction;
  - Gate 3's two-sided cards, reported separately.
- **The enrich step adding or changing facts, or linking wrong repeats.** The two enrich checks catch this before
  Gate 3 is scored.
- **`not_reached` hiding misses.** It removes items from every rate, so its rate per pair is reported and outliers are
  flagged.
- **Long tellings.** A request is about 17,500 input tokens, under the engine's 100,000-token guard. A 400-detail
  telling makes about 16 look-up requests per direction.
- **In-sample prompt examples.** A test checks that the made-up examples in the enrich and look-up prompts match none
  of the pilot lines or quotes, the 45 missed-match items included, as was done for extract-v2.

## 8. Review findings taken in (draft 1 → draft 2)

The independent review (read-only, 2026-12-10) found 4 blockers, 9 things to change and 3 nits.

| Finding | Answered in |
| --- | --- |
| B1: Quote-only pairs break `rt_alignments_code_shape`, the review key and contra | Supplementary detail rows (Storage), no migration |
| B2: Repeats and many-to-one links double-count in Dice and C2 | One-to-one links at head level; S7 counts each distinct detail once per code; one ruling per group; sensitivity analysis with repeats as OTHER; §13 note |
| B3: The rule linking a passage to details was unspecified and would over-match | Largest unique overlap with one head; ambiguous passages flagged; conflicts go to the code prompt |
| B4: One unplaced quote failed a whole chunk | Failures per head; chunk retry above 20%; tolerant rule restated |
| A verified quote overrode the other side's view | Every one-direction pair and supplementary pair goes to the code prompt |
| NOT_COVERED rested on an unchecked claim | `not_said` must quote where B tells that part; `not_reached` reported per pair |
| Coin mapping and subtype direction | Step 4 |
| Caps below the engine's worst case | Section 4, restated |
| Enrich gaps: repeats across chunks, corrections and asides, failure, storage, keys | Step 2: reference list, `kind`, failure rule, raw-response storage, keys per telling |
| The enrich check was too narrow | Lines and links both checked, heads only, marker sees the whole text, failure rule, mark storage |
| Gate 3 statistics: repeats, quote-only items, the `one_sided` flag | Section 3 |
| Arm E validity | Scorable items only, McNemar, needs its own Gate 3 draw for the full run |
| Recall independence and comparison point | Section 3 |
| Nits: blinding inputs, VOLUNTEERED-only scoring and parts, in-sample examples | Step 2 inputs; cards show the S3 line; Storage; Risks |

## Build notes (align-v4)

Built on branch `claude/intelligent-gates-9pfm8m`, 2026-12-10. No API call, no database write, no migration. The code is
`scripts/retelling-study/s4/v4-logic.ts` (pure), `s4/v4-stage.ts` (runs), `s4/align-v4.ts` (command line), prompts
`enrich-v1` and `lookup-v1`, and the readers in `s4/v3-review.ts`, `s6/` and `s7/`. align-v1 to v3 behave as before (their
tests pass unchanged).

**Runs and ids**

- Each step is its own `rt_runs` row (stage S4): `<base>-enrich`, `-lookup`, `-code`, `-contra`; arm E `<base>-lookupe`;
  composed runs `<base>-c<n>` (primary) and `<base>-e<n>` (arm E). The base is at most 24 characters (custom ids ≤ 64).
- Step 1 reuses a completed align-v3 map run, named with `--same-event-run`; the chain records its hash and refuses a
  changed one. A step with nothing to send records no run.
- Receipts are `rt_alignments` rows as in align-v3 (`story_part` `v3:<key>`); answers are re-parsed from `rt_raw_responses`.
- The composed run is code only ($0). `--estimate` records only its `rt_runs` row, with a fingerprint of its rows, review
  items, repeat links and supplementary details. `--resume` writes the supplementary details, then its rows in chunks of 500.
- A step's `--estimate` (not a dry run) refuses a missing `--budget-usd` before any token count, because a count is an API
  call.
- The enrich prompt's rule on context reads: take the who and the where from the words around the quote, and use only what
  those words actually say, nothing inferred (review of 2026-12-10; nothing had run on the earlier wording). The made-up
  examples were checked again against the pilot lines and quotes.

**Enrich**

- Keys `<video>-e<chunk>`; only placed details (an S3 quote found in the experiencer's text) are numbered D1..Dn.
- A bad answer: an unknown, duplicate or missing id; a link that is not to an earlier detail; a correction without a target;
  `corrects` on a non-correction. A `same_as` on a correction or aside is dropped and counted. A line over 25 words is
  counted, not refused.
- A link to a failed detail, a correction or an aside leaves the detail its own head (counted).
- A telling's enrich receipts sit on the first same-event pair that contains it.

**Look-up**

- Per-head failures: missing quote, missing `b_line`, subtype given without `changed` (or missing with it), duplicate or
  missing id, an unplaced quote. `not_said` needs a placed quote, else `lookup_quote_unverified`. More than 20% failed
  heads makes the answer bad; after the retries the last answer is used head by head. An engine failure makes every head
  of the chunk `lookup_failed`.
- A tolerant quote is stored as the transcript's normalised words at that place. The align-v3 clause "and the other
  telling has no place as close" is dropped (a passage is always the other telling's).
- Ambiguous: the exact passage occurs more than once in the searched text, or two heads tie for the largest overlap.
- **Deviation (new tag): `lookup_passage_on_unusable_detail`.** A passage that mostly overlaps a detail with no head
  (its enrich failed, or it is a correction or an aside) is not given a supplementary detail; the head becomes invalid
  with this tag, is counted in the flow and flags the pair (`passage_unusable`). Without it, a failed enrich in one
  telling would turn into supplementary details in the other.

**Reconcile and code**

- Final by code only for two heads that link to each other with the same answer and subtype (provenance: the look-up
  response of direction a). Every other component (a disagreement, a one-direction link, a supplementary passage, a
  conflict) goes to the code prompt whole (keys `p<idx>-q<n>`).
- **One-to-one conflicts (§2 step 3).** A head is conflicted when the head it links to is linked with more than one head.
  The conflict goes to the code prompt with only the conflicting proposals. Each conflicted head's own verified passage
  is a supplementary pair of its own, decided by the code prompt like every supplementary pair.
  - **Choice: one code step, two kinds of request.** That pair goes in a separate request of the same code step
    (keys `p<idx>-s<n>`). It is never in the request that holds the head's conflict, because the align-v3 parser drops an
    answer that uses one detail twice. So the two answers are independent, and the code step stays one round.
  - **Compose resolves:**
    - the conflict pairs the head: that pair is used, and its own supplementary pair is ignored (counted);
    - the conflict was answered and left the head unpaired: its own supplementary pair's answer decides:
      - paired: a pair with a supplementary detail;
      - not paired: one-sided (OMITTED / NEW), counted as overruled, as for every supplementary pair the code prompt
        rejects;
      - failed: invalid `code_failed`;
      - arm E with no answer: `arm_e_undecided`;
    - the conflict request failed, or left the head unaccounted for: invalid `code_failed`, whatever the supplementary
      answer (the conflict was not decided).
  - A conflicted head whose own passage is outside NDE / BACKSTORY gets no supplementary request. When the conflict leaves
    it unpaired it is invalid `lookup_passage_outside_parts` and its pair is flagged; it is never OMITTED / NEW.
  - The cost: a conflicted head's supplementary request is sent even when the conflict pairs it. Its answer is then unused
    (counted in the flow).
  - Two conflicted heads may each get a supplementary detail on nearly the same passage, when the conflict pairs neither.
- A head left unpaired is coded by its own answer:
  - `not_said` → OMITTED / NEW;
  - `not_reached` → NOT_COVERED (covered false);
  - an unconfirmed `same` / `changed` / `contradicts` → OMITTED / NEW, counted as overruled.
- **Failure table, "a code-prompt request" (changed in the build, review of 2026-12-10).** A head whose own answer was
  `same`, `changed` or `contradicts` (a verified passage) becomes an invalid `code_failed` row; it is counted in the
  flow and its pair is flagged. It never becomes OMITTED / NEW. A head whose own answer was `not_said` or `not_reached`
  keeps its one-sided code (OMITTED / NEW, or NOT_COVERED). The same applies to the heads a last answer left unaccounted
  for.
- Repeats copy their head's row with the head's id swapped for their own; `error` `repeat_of:<head id>`, or the head's
  tag when the head is invalid. Corrections are OTHER with `correction_of:<id>`, asides OTHER with `aside`.
- **Supplementary details** are the ones used by a final pair or a review item. They are `rt_details` rows of the look-up
  run, keyed by (video, seq).
  - `rt_runs` parameters cannot change after `--estimate` (`rt_runs_guard_update`). So the composed run's parameters
    name each supplementary detail by a **placeholder id**: negative, from its seq and its telling, and never from the
    database. These parameters are `params.v4.review` and `params.v4.supplementary`, which holds video, seq, placeholder
    and the row's sha256.
  - The fingerprint covers the rows, review items and repeat links (with placeholders), and each supplementary detail's
    video, seq and row content. It never depends on database ids, so `--resume` recomputes the same plan.
  - **`--estimate` records only the `rt_runs` row.** It reads the look-up run's rows already there and refuses a row at
    the same (video, seq) whose content differs, before recording anything.
  - **`--resume`** checks, in order: the run, its status, the fingerprint, the content of every supplementary row already
    there, and the rows already written. Only then does it insert the missing supplementary rows, then the rows (the
    placeholders replaced by the `rt_details` ids). So every refusal comes before the first insert, and no refusal can
    leave orphan rows (tested).
  - Rows of other compose versions in the look-up run are legitimate and left alone; only the rows this compose needs are
    checked.
  - The readers (S7 load, s6 marking) read the run through `resolveV4Run` (`s4/v3-review.ts`, SELECT only). It replaces
    the placeholders by the `rt_details` ids found by (video, seq) in the look-up run. The plain readers refuse a run with
    placeholders.

**Arm E**

- Look-up only, at effort high. The code and contra answers are the primary's, reused only for a byte-identical request
  (by the user message's sha256); any other request leaves its heads `arm_e_undecided`. Arm E is refused by S7.

**Recall check**

- Look-up only (max_tokens 12,000 on the first attempt), on the primary's enrich answers; the chain is created at the
  look-up step with `--recall-check --upstream-run <primary composed run> --same-event-run <the Sonnet map run>`.
- Compared on raw head answers keyed by (pair, head detail id); every head where exactly one run said `contradicts` is
  a recall ruling (target `v4rc:<recall look-up run>:<pair>:<head id>`), and every differing same-event verdict too.
- The recall chain stops at reconcile: it builds conflicted heads' supplementary candidates but sends no code request and
  composes nothing.

**Review and S7**

- Review keys keep `v3cx:<a>:<b>`; the composed run's parameters live under `params.v4`. One owner ruling on a head's
  CONTRADICTORY recodes its repeats with the same partner.
- S7 counts each distinct detail once per code for align-v4 rows only, adds `sensitivity_repeats_as_other.csv` and
  row-flow lines for supplementary and repeat rows. The VOLUNTEERED-only score leaves out every detail pair (row) with a
  supplementary side (its origin is UNCLEAR) and reports the number in the row flow; this is read as detail pairs, not
  whole tellings pairs.

**Marking and scoring (s6)**

- The blind draw takes heads only, seed `rt-mark8a-s4-v1-align-v4` (recorded as its `sample_id`); `one_sided` comes from
  the code; the key flags `supplementary`. A supplementary side shows the verified passage (as its line) with its context,
  never the model's `b_line`.
- The enrich checks are written to `enrich-checks.json` (with each sampled telling's experiencer-only text) and to
  `key.json` as `s3_detail` items with `check` `enrich_line` / `enrich_link`, `target_table` null, targets
  `v4el:<enrich run>:<detail id>` and `v4sl:<enrich run>:<detail id>:<named detail id>`; answer field `verdict`
  (yes / no / can't tell). They are not on the marking page (the AI marker gets them as cards). Score-pilot leaves them
  out of Gates 1 and 2 and shows Gate 3 as not scorable until both pass.
- Gate 3 is reported overall and split two-sided / one-sided / supplementary. Arm E (`--arm-e-run`) is scored only where
  arm E has a row for exactly the marked detail pair; the rest are counted as unscorable; exact McNemar on the discordant
  items.
- **The recall check and arm E are optional** (the recall check runs after Gate 3, PROTOCOL §13 2026-12-10).
  - Without `--recall-run`, the build has no `recall_ruling` items. The report says `recall: not run (after Gate 3,
    PROTOCOL §13 2026-12-10)`, and `key.recall` says `run: false`.
  - **Adding them later without drawing the sample again.** For align-v4, the build id leaves out the recall run, arm E
    and the recall refs, and no other item depends on them. So a second build of the same runs with `--recall-run`
    (and/or `--arm-e-run`) gives the same build id, and the same S2, S3, blind S4, enrich-check and review items with the
    same numbers. Arm E adds fields to the key only; the recall check adds `recall_ruling` items to `items-after.json`.
  - `main` writes the new files over the old ones without `--allow-new-sample` only in that case (`isRecallAppend`):
    the same build id, every earlier item and number unchanged, and only recall rulings added to a build that had none.
  - Marks already made keep their build id and import against the new key.

**Not built**

- The section 8b audit (`s8b/build-audit.ts`) refuses an align-v4 run (supplementary details and repeats need their own
  draw); `s4/recall.ts` and the align-v1/v2 stage refuse align-v4 runs.
- The marking page (`s6/pilot-marking.html`) is unchanged: it shows a supplementary side as an ordinary side and does not
  show the enrich checks.

## Build notes (in-session answers)

Built on branch `claude/intelligent-gates-9pfm8m`, 2026-12-11, for the owner's decision of that day (PROTOCOL §13, last
row): steps 3 (code) and 4 (contra) of the pilot chain `rt-s4v4-pilot-1210` are answered by Claude subagents in a Claude Code
session instead of the Batch API. No API call, no database write, no migration while building. Code:
`scripts/retelling-study/s4/v4-insession.ts` (export / import / status), `s4/v4-stage.ts` (the chain's choice of run), the
readers in `s6/build-pilot-marking.ts` and `s7/`; tests `tests/s4-v4-insession.test.ts` (the align-v4 test world moved to
`tests/v4-world.ts`, shared with `s4-v4-pipeline.test.ts`). The Batch API path of every step and chain behaves as before.

**Run ids and how the chain picks the run**

- `rt_runs` rows cannot change after they are written (`rt_runs_guard_update`: only status, usage, cost, batch ids,
  finished_at and model_version). The estimated `-code` row records Haiku, its cap and its params, so it cannot become the
  in-session run. An in-session step is therefore **its own run, `<base>-<step>i`** (`-codei`, `-contrai`; at most 32
  characters, since the base is at most 24 and `-contrai` is 8). Its params are those an API run of the step records
  (`params.v4.step`, the chain, `keys_sha256`, the prompt) plus `params.v4.answers = 'in_session'` and `params.v4.in_session`
  (the model and tool that answered, the API run it stands in for, the request-set fingerprint, a note on what is not
  controlled). The row: `model` = `--answered-by`, `effort` null, cost $0, `budget_usd` 0, no batch ids, `script`
  `s4/v4-insession.ts`.
- `resolveStepRunV4` (v4-stage.ts): the chain reads code and contra from `<base>-<step>i` when that run is recorded, else from
  `<base>-<step>`. It refuses a run under the `i` id that is not marked in session, and a step with answers from both: an API
  run "has answers" when it records a batch id or pending marker, or has a raw response. An API row that was only estimated
  has none, so the estimated `rt-s4v4-pilot-1210-code` stays untouched and blocks nothing.
- Once `<base>-<step>i` is recorded, the API path of that step refuses (`--estimate`, `--submit`, `--resume` of
  `s4/align-v4.ts`), and an in-session run is never submitted or collected. Once the in-session run row exists, the API path
  for that step is closed for that base (to use the API again, start a new base). In-session export and import refuse a step whose
  API run has answers.
- **Budget:** `runCommitmentUsd` counts nothing for an S2 to S4 run with no batch id and no unresolved pending marker,
  whatever its status. So the estimated-only `-code` row ($9 cap) commits $0, and so do the in-session runs. The budget logic
  is unchanged (checked on the real rows, read only: `-code` status `estimated`, 0 batch ids, commitment 0).

**Export (`--export`)**

- The requests are built by the stage's own `build()` from the chain's completed runs, exactly as for the API; the export
  refuses when an earlier step is not complete (contra before code). On the real chain it gives the 1,286 code requests of the
  estimate (the same `keys_sha256`).
- Files go to `scripts/retelling-study/out/insession/<run id>/` (gitignored by `scripts/retelling-study/.gitignore`):
  `packets/packet-NNN.json` (15 requests by default, `--packet-size`), `WORKER.md`, `answers/` (empty). The manifest is written
  outside the worker folder, to `<run id>.private/manifest.json` (see "Review fixes (in-session)").
- A packet holds only what the model sees: `system` (the prompt's system text), `output_schema`, `max_tokens`, `prompt_sha256`,
  and `requests: [{ key, user }]`. The system prompt, schema and max_tokens are shared by every request of a step, so they are
  given once per packet.
- **custom_id:** `<run>_<key>_<pass>_<attempt>`, with code keys `p<pair index>-q<n>` / `-s<n>` and contra keys `p<idx>-c<n>`.
  It holds the run id (the chain base) and the pair's index in the plan, never a pair id or a person code. Enrich keys
  would hold a video id. The model never sees a custom_id through the API, and the pair index lets a reader group the
  requests of one pair. So packets use **opaque keys** (since the review fixes, unique over the whole run). The mapping to custom_id, key and
  attempt lives only in the manifest, which the worker does not read. This is tested: no run id, pair id or person code in
  a packet.
- The manifest records the request-set fingerprint: sha256 of the run, step, prompt hash, system text hash, schema hash and
  every key with its user message's hash and max_tokens.
- `WORKER.md` tells the subagent to:
  - read only WORKER.md and its own packet: no other file, packet, answer, manifest, database, transcript or key; no web, no
    commands;
  - answer each request on its own, from its system prompt and user message only, as one JSON value valid against the
    schema;
  - not revise an answer after a later request;
  - write `answers/packet-NNN.answers.json` as `{ "packet": "packet-NNN", "answers": { "<key>": {...} } }` (`packet` required), and leave a key out rather
    than guess.

**Import (`--import --answered-by "<model id> (claude-code)"`)**

- Refusals, all before the first write:
  - no manifest, or a manifest of another run;
  - **a request-set fingerprint that no longer matches** (the steps before changed);
  - API answers for the step;
  - a recorded in-session run with other `keys_sha256` or another fingerprint;
  - **another `--answered-by` than the run's model** (one model per run).
- Each new answer becomes an `rt_raw_responses` row in the API message shape the engine reads:
  - `response` = `{ type: 'message', role: 'assistant', model, content: [{ type: 'text', text: <the answer JSON> }],
    stop_reason: 'end_turn', usage: null }`;
  - `result_type` 'succeeded', `batch_id` null, tokens null;
  - `model` and `model_version` = `--answered-by` (the model id comes from the flag, never from code);
  - `request` = the stage's request metadata plus `in_session: true` and the packet.
- Then the engine's own `storeInputsOf` and the stage's `store()` write the receipts. This is **the same check as an API
  answer**: `v3_ok`, or `v3_bad:<reason>`, reported per key.
- Idempotent and resumable:
  - an answer whose `(run, custom_id, attempt)` is stored already is skipped;
  - one that differs from the stored answer is reported, and the stored one stands;
  - packets without an answers file are just missing.
- No run row is written before the first answer.
- The run's status moves estimated → collecting → completed (cost 0, `actual_usage.in_session`, `model_version`). It
  completes when every key is accepted or finally bad.
- `--dry-run` checks and reports and writes nothing.

**Re-asking (`--export --reask`) follows the engine's retry rules**

- A missing key is asked again at the same attempt.
- A bad key is asked again at the next attempt (custom_id `_2`, `_3`), at most `RT_MAX_ATTEMPTS` (3). A bad answer at
  attempt 3 is final, and the chain uses it as it uses a final bad API answer.
- Re-asks stay within the run's retry allowance (`retryAllowanceFor`, 10% of the requests, recorded in the run's
  `estimate`). The allowed keys are chosen with `allocateRetries` and the same seed. Keys beyond the allowance get the
  `retry_allowance_exhausted` marker at import, as the engine marks them at collect.
- The allowance is decided only when every key has an answer, as the engine decides it only when no batch is running. So a
  bad key waits while other keys are missing.

**Downstream**

- Contra: once `-codei` completes, both `align-v4.ts --step contra --estimate` (the API) and the in-session contra export
  work from it (tested).
- Compose:
  - `params.v4.step_runs` names the run used for each step (`-codei`, `-contrai`);
  - a new `params.v4.answered_in_session` (`{ step: { run, model } }`) is written only when a step was answered in session,
    so the params of an all-API compose are unchanged;
  - the compose report has a line "steps answered in session (Claude Code subagents, not the Batch API ...)".
- Each composed row records the model of its own decision, so code rows carry the in-session model.
- s6: `key.align_v4.answered_in_session` and a report line; the build id is unchanged.
- s7: `meta.answered_in_session` and a row in the report's run table.

**Not built**

- Enrich and look-up in session. The export and import code is generic over the step, but `chainStateV4` reads enrich from
  `chain.enrich_run` and look-up from `<base>-lookup` directly. Those reads would first have to go through
  `resolveStepRunV4`, and `V4_IN_SESSION_STEPS` would need the step added.
- Throughput per usage window is not measured by the tool. The orchestrating session reports it.

**Review fixes (in-session)**

Independent review of `s4/v4-insession.ts`, fixed on the same branch:

- **Opaque keys (B1).** Every packet key is unique over the whole run (`k` + 12 hex of sha256(seed, counter), a key already
  in the manifest is skipped). The seeds (`key_seed`, `shuffle_seed`, a re-ask round r uses `<seed>|round-r`) are random,
  recorded in the manifest, and not derived from the custom_id. An answers file is taken whole or not at all: its `packet`
  field is required and must be its own packet, and a key that is not a key of that packet refuses the whole file (its keys
  stay missing). WORKER.md says so.
- **Pilot only (S2).** Every mode except `--pilot` is refused (PROTOCOL §13 covers the pilot).
- **No overwrite (S1).** A fresh `--export` refuses when `answers/` is not empty, when the run `<base>-<step>i` is recorded, or
  when `packets/` has files but no manifest. The manifest records each packet file's sha256; import and `--export --reask`
  (and `--status` as a warning) refuse a packet file that changed. `chain_sha256` is checked there too.
- **Shuffle (S3).** The requests are shuffled with the recorded seed before they are cut into packets (also in re-ask rounds).
- **Re-ask (S4).** `--export --reask` refuses while an answers file holds an answer that is not stored yet: run `--import`
  first.
- **Missing values (N1).** `null` or `""` is a missing answer, not a bad one.
- **Manifest outside the worker folder (N4).** The worker folder `<run id>/` holds only `WORKER.md`, `packets/` and
  `answers/`. The manifest is `<run id>.private/manifest.json` (format `rt-insession-manifest-v2`).
- **Error text (N3).** An incomplete in-session step run in the chain points to `s4/v4-insession.ts ... --import`.
- **Retry allowance (S5).** Tested: with more bad answers than `ceil(0.1 n)`, the surplus gets the
  `retry_allowance_exhausted` marker at the first import; the allowed ones are re-asked (a run with allowed bad answers stays
  `collecting`, the engine's rule) and the run completes once they are answered; a second import writes nothing.
