# S4 align-v4 ("look-up"): design and estimate (draft 1, 2026-12-10)

Status: **draft for the owner's decision. Not built, not reviewed, nothing spent.** Aggregate figures only; no person
codes, pair ids or transcript quotes. The examples below are made up.

This is the fallback fixed in PROTOCOL §13 (2026-12-09: "if align-v3 fails Gate 3, the next step is self-contained S3
summaries"), shaped by what the missed matches showed. Section 6 lists where it departs from that row.

## 1. Why align-v3 failed

Gate 3 for align-v3 (compose c2): 67/150 = 44.7% (Wilson 95%: 36.9% to 52.7%), against 85% with a lower bound of 80%.
The largest single error: **45 of 109 one-sided items were missed matches**. The other telling does say it.

**The AI marker is right about missed matches.** The owner checked 24 of the align-v2 missed-match cards by hand
(2026-12-10) and agreed with the marker on all 24 (Wilson 95%: 86.2% to 100%).

**Why the 45 were missed.** A read-only analysis (2026-12-10, $0) checked each missed match against the other telling's
alignment rows, its full S3 detail list and its transcript:

| Cause | Items | What happened |
| --- | --- | --- |
| Not a detail in the other telling | 19 | The other telling says it, but S3 never wrote it down as a detail there. 16 were not extracted at all, 2 exist only as a word-for-word repeated-passage row, and 1 was extracted but stored invalid. S4 had nothing to pair it with. |
| A duplicate of a fact already paired | 14 | The same fact was paired through a near-copy of this detail (S3 splits one sentence into several lines). 7 of these were coded OTHER (repeat), 7 were coded NEW or OMITTED. |
| A matching detail in a different story part | 9 | Both details exist, but the map put them in story parts that were never compared. 3 of these were coded NOT_COVERED. |
| Same story part, not paired | 3 | Both details were in front of the model, and it did not pair them. |

The sort is by keyword search and reading. A detail that paraphrases the fact could have been missed, so 19 is approximate.

**What this means:**

- **The model's judgment is not the main problem.** When pairs are made they are right (CONSISTENT 18/19), and only
  3 of 45 misses happened with both details in front of the model.
- **The unit and the search are the problem.** S4 compares detail lists. A fact missing from one list, split into
  copies, or filed under another story part can't be paired, however good the model.
- **S3's gates don't measure this.** Gate 1 (99/100) and Gate 2 check that each detail is real and rightly attributed.
  Nothing checks that every fact was extracted. That is fine for S3's own purpose, but S4 cannot depend on it.

## 2. Design

Main idea: **check each fact against the other telling's transcript, not against its detail list.** This is what the
marker did to find the 45.

S3 stays as it is. Its details, quotes, counts, and Gates 1 and 2 are unchanged.

### Step 1. Same-event verdict

- Unchanged from align-v3.
- **Pilot:** reuse the stored map-v2 answers of `rt-s4v3-pilot-1210-map`. No new request; 86 of 88 are usable.
- **Full run:** map-v2 as built. The story parts it returns are no longer used for pairing.

### Step 2. Enrich (one request per telling, chunks of 80 details; Haiku)

- **Input:** the telling's experiencer-only text, plus its S3 details (id, line, quote).
- **Output:** for every detail, two things:
  - **A self-standing line** (at most 25 words). It says who, what, and where in the story, in the speaker's terms. For
    example, S3's "The points were luminous" becomes "In the dark space after leaving the body, the speaker saw small
    luminous points far away".
  - **`same_as`:** the id of an earlier detail of the same telling that states the same piece of information, or null.
- **Code checks:**
  - every detail is answered exactly once;
  - every `same_as` names an earlier detail of the same telling;
  - a chain of repeats points to the first detail of its group.
- **What it changes:** nothing in S3's rows. The line and the repeat group are new fields stored on this step's run.
  A repeat group is looked up once, through its first detail.

### Step 3. Look-up (both directions, chunks of 25 groups; Haiku)

- **Input:** a chunk of telling A's repeat groups (the self-standing line, the quote and about 50 words of context
  either side), plus telling B's full experiencer-only text. The same is then done from B to A.
- **Output, for each group,** one of five answers:

  | Answer | Meaning |
  | --- | --- |
  | `same` | B states the same piece of information, perhaps in other words |
  | `changed` | Clearly the same detail, but B says it more strongly, more weakly or more precisely (SIMILAR subtypes) |
  | `contradicts` | B gives a different value for the same detail |
  | `not_said` | B tells this part of the story but does not state this |
  | `not_reached` | B never tells this part of the story |

  `same`, `changed` and `contradicts` must quote B's passage word for word. A loosely related passage is `not_said`;
  the prompt says so with made-up examples.
- **Code checks:**
  - The quote is verified against B's experiencer-only text, with the tolerant rule used for map-v2 start quotes.
  - A quote that cannot be placed makes the answer bad, and it is retried.
  - The verified passage is linked to B's S3 details whose quotes overlap it.
  - If no detail overlaps, the pair is kept with the quote alone. It is stored with an empty `detail_id` and
    `quote_b_verified` true; the column already allows this, but the build must check it against the schema.
  - This is how the 19 facts with no detail in the other telling get paired.

### Step 4. Reconcile (code only, $0)

- **Both directions agree** (A→B found a passage covering b, and B→A found a passage covering a, with the same
  answer): the pair and its code are final.
- **A verified quote beats `not_said` or `not_reached`.** A found passage is evidence; "not said" is absence. The pair
  is kept and the disagreement is counted.
- **The directions disagree on the code** (for example `same` against `changed`): the pair goes to the existing
  align-v3 **code** prompt (Haiku, both quotes with context), which decides.
- **One-sided codes:**

  | Answer | Code |
  | --- | --- |
  | `not_said` | OMITTED (only in A) or NEW (only in B) |
  | `not_reached` | NOT_COVERED |

- **Repeats** take the code of their group. A repeat is stored with a link to its first detail and counted in the flow.
- **OTHER** is kept only for corrections and asides, which the enrich step can flag.

### Step 5. Contradiction check (Sonnet, existing contra-v1 prompt)

- Unchanged from align-v3.
- Every CONTRADICTORY goes to the owner's review with the check's answer shown, and only owner-confirmed ones count (C2).

### What carries over from align-v3

These are unchanged:

- blinding: A and B by the recorded coin; no dates, titles, parts or order shown;
- step runs chained into one composed run that s6, s7 and s8b read;
- the failure table: a failed step never becomes a change code;
- the review of every contradiction;
- max_tokens doubling on a truncation retry.

Max output per request, first attempt:

| Step | max_tokens |
| --- | --- |
| Enrich | 16,000 |
| Look-up (Haiku) | 16,000 |
| Look-up (Sonnet recall) | 12,000 |
| Code | 16,000 |
| Contra | 8,000 |

### Effort level (optional arm E)

All Haiku steps run at effort medium, as before. Effort has never been tested in this study.

**Arm E**, if the owner wants it, re-runs only the look-up at effort high on the same 75 pairs. It is compared on the
same 150 marked items: for each item, what arm E answered for that detail. So both arms are scored against the same
marks.

**Rule, fixed now:** arm E informs the choice for the full run. It does not replace the primary for Gate 3.

## 3. Re-pilot and marking

- Same 88 pairs and the same S3 run (`rt-s3x-pilot-20261209`). A new blind sample of 150 S4 items is drawn from the
  composed run with the same allocation rule and a new seed suffix. The AI marker marks it under the §8a amendment.
  Gate 3 is unchanged.
- **A card for a quote-only pair** shows B's verified passage in place of a detail line.
- **New check of the enrich step:**
  - A sample of 100 self-standing lines (seed `rt-mark8a-enrich-v1`) is marked for one question: "does this line say
    only what the speaker said, with nothing added?"
  - Proposed threshold: 97%, as for Gate 1.
  - A line that adds a fact the speaker did not say could create false matches, so this is checked before Gate 3 is
    scored.
- **Recall check:** Sonnet 5.5 on the same 15 pairs (seed `rt-recall-v1`), look-up only. Its answers are compared
  with the primary's: pairs found by one model only, and contradictions found by one model only.
- **In-sample:** the design comes from faults found in these 88 pairs. The §8b audit of the full run is the
  out-of-sample check.
- **Comparability:** align-v4 rates are not comparable with align-v1 to v3 and are never pooled with them.

## 4. Estimate (re-pilot)

### Basis

Taken from the runs already done (`rt_runs`, `rt_details`, read 2026-12-10):

- **Tellings and details:** 98 tellings, 14,103 valid S3 details (144 per telling on average, at most 400).
- **Pairs:** 75 of 88 pairs have valid c2 rows (same-event yes), with 282 details per pair on average.
- **Transcript size:** about 9,500 tokens of experiencer-only text per telling. The map run averaged 20,600 input
  tokens per request, for both transcripts plus the prompt.
- **Batch prices per million tokens:** Haiku 5.5 $0.05 in, $0.25 out; Sonnet 5.5 $1 in, $5 out.

### Request counts and token assumptions

- **Enrich:** about 225 requests. Each has about 14,700 input tokens (transcript, 80 details, prompt) and about 4,800
  output tokens.
- **Look-up:** about 1,000 requests. Each has about 17,500 input tokens (the other transcript, 25 groups with context,
  prompt) and about 4,250 output tokens.
- **Conservative:** look-up is counted per detail, not per repeat group, so grouping can only lower it.
- **Worst case:** every request counted at its max_tokens, as the engine's spend gate does.

### Costs

| Run | Requests | Expected | Worst case | Proposed cap |
| --- | --- | --- | --- | --- |
| Same-event (reuse stored map answers) | 0 | $0 | $0 | none |
| Enrich, Haiku | ~225 | $0.44 | $1.07 | $1.2 |
| Look-up, Haiku | ~1,000 | $1.94 | $4.88 | $5.4 |
| Code (disagreements), Haiku | ~100 | $0.07 | $0.43 | $0.5 |
| Contra, Sonnet | ~60 | $0.14 | $2.50 | $2.8 |
| Recall look-up, Sonnet, 15 pairs | ~200 | $8.50 | $15.50 | $17.1 |
| **Total** | | **$11.1 ($12.2 with 10% retries)** | **$24.4** | **$27.0** |
| Optional arm E: look-up at effort high | ~1,000 | ~$3 | $4.9 | $5.4 |

**What drives the cost:**

- The recall check is three quarters of the expected cost, because Sonnet reads the whole other transcript for every
  chunk.
- The primary chain (Haiku plus the contra check) is about $2.6 expected. For comparison, align-v3's primary chain
  cost $2.0 actual.
- The tool's own `--estimate` replaces these figures once the code exists.

**Budget:**

| Line | Amount |
| --- | --- |
| Spent so far, all runs | $16.52 actual |
| Counted against the $100 limit | $22.68 (two stopped align runs count at their $5 and $2 caps) |
| Left | $77.32 |
| Re-pilot, with all caps | fits |

## 5. Full-run projection (errs high)

The scaling basis is the same as in `S4-FIX-DESIGN.md` §5:

- 1,491 pairs and 1,784 tellings;
- 85% of pairs same-event, as in this pilot (75/88);
- exploratory long-run analysis: about 700 pairs and 570 extra tellings;
- 10% retries.

| Item | Expected |
| --- | --- |
| S2 + S3 (unchanged from the earlier projection) | about $49 |
| S4 align-v4: same-event, enrich, look-up, code, contra | about $54 |
| Long-run analysis: S2/S3 about $16, S4 about $24 | about $40 |
| **Total** | **about $142** |

This is **about $65 over** what is left of the $100 cap. The earlier projection (about $96) was already over, and its
S4 line was low: align-v3's actual pilot cost scales to about $34, not $23.

Levers, each measured in the re-pilot before the full run:

- **Look-up per repeat group, not per detail.** It is counted per detail above.
- **Bigger look-up chunks, 50 groups instead of 25.** The other transcript, half the input, is then sent half as often.
- **Prompt caching** of the transcript across a pair's chunks. The engine does not use it yet, so this would be a
  build change.

**This is an owner decision before the full run, not now:** raise the cap, defer or cut the long-run analysis, or both.

## 6. Owner decisions needed

1. **Build align-v4 as above.** It departs from the §13 fallback row in two ways:
   - S3 is **not re-run**: its rows, Gate 1 and Gate 2 stand.
   - Self-standing lines are added by a new enrich step, with its own faithfulness check (proposed 97% on 100 lines),
     instead of re-marking Gate 1.
   - Recorded in a §13 row before any align-v4 output exists.
2. **Repeats take the code of the fact they repeat.** OTHER is kept only for corrections and asides. This narrows §6d
   further than the align-v3 rule.
3. **Quote-only pairs.** A fact found in the other telling's transcript with no S3 detail there is paired to that
   verified passage, not left one-sided.
4. **Disagreement rules:**
   - a verified quote beats "not said";
   - a code disagreement goes to the code prompt.
5. **Models and effort:**
   - Haiku 5.5 at effort medium for enrich, look-up and code (`RT_MODEL_ALIGN`);
   - Sonnet 5.5 for contra (`RT_MODEL_CONTRA`) and the recall check;
   - arm E (effort high) run or not.
6. **max_tokens and caps** as in sections 2 and 4. A spend still needs the tool's estimate and the owner's yes at each
   run.
7. **Before the full run:** the budget question in section 5.

## 7. Risks

- **Over-matching.** With a whole transcript to search, the model may call a loosely related passage `same`. Three
  things guard against this:
  - a verbatim quote is required;
  - the prompt's examples separate `same` from `not_said`;
  - Gate 3's two-sided cards measure it directly.
- **Enrich adding facts.** A self-standing line that adds context the speaker did not give could create a false
  match. The enrich check (section 3) catches this before Gate 3 is scored.
- **Long tellings.** The largest pilot telling has 400 details. Its look-up requests carry the same transcript
  repeatedly, which is costly but within Haiku's context.
- **Process:**
  - Next comes an independent review of this design, before the build.
  - The build is followed by a code review, as for align-v3.
  - No spend happens until the owner's yes on the tool's estimate.
