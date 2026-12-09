# S4 fix: design and estimate (draft for the owner, 2026-12-09)

Status: **proposal, not built, nothing spent.** Aggregate figures only; no person codes or pair ids.

## 1. What failed

The §8a pilot marking (AI marker, Fable 5.2, blind) put S4 (align-v2, Haiku 5.5) at 66/150 = 44.0% agreement
(Wilson 95%: 36.3% to 52.0%) against a gate of 85% with a lower bound of 80%. Three faults explain most of it:

| Fault | Evidence from the pilot |
| --- | --- |
| Missed matches | On 105 one-sided items the marker found the matching detail in the other telling 48 times. In run x2, 81% of all alignment rows (11,908 of 14,758) are unpaired details. |
| Too many CONTRADICTORY | 1 of 14 confirmed. Of the other 13: 5 compare different details, 6 are the same detail in other words, 1 is a caption artefact, 1 a preview clip. |
| OTHER misused | 0 of 13 sampled OTHER rows kept that code; 6 were missed matches. |

What does **not** explain it:

- **Pair size alone.** The missed-match rate rises only from 33% (pairs with 51 to 150 rows) to 44% (151 to 300 rows) and 50% (over 300 rows).
- **The model alone.** On the pairs aligned by both models, the Sonnet 5.5 recall run paired 16% of its rows (515 of 3,231) and Haiku paired 21% (563 of 2,694). This is a rough comparison: it was not filtered to one attempt per pair. One very long request per pair under-pairs on both models.

## 2. Design: align-v3, four steps per pair

The one request per pair becomes several small requests. Each detail is then compared against a short,
relevant list instead of hundreds of others. This also covers the agreed splitting of large pairs.

1. **Map (one request per pair).** Inputs are the experiencer-only transcripts (as in align-v2) and both
   detail lists in compact form (id and one-line description, no quotes). Outputs:
   - the same-event verdict and the two event quotes, as now; the pair stops here unless the verdict is yes;
   - an ordered list of story parts shared by both tellings (at most 25);
   - for each story part, whether telling A and telling B cover it;
   - every detail id assigned to exactly one story part.

   Code checks that every id is assigned once and that each part holds at most 40 details per side. An answer that fails is retried, as now.
2. **Align by part (one request per story part that has details on both sides).** Inputs are only that part's
   details from both tellings, each with its verified S3 quote and the sentence around it. The model pairs
   details that are the same piece of information, one to one, and codes the pairs CONSISTENT, SIMILAR (with
   subtype) or CONTRADICTORY. **Code, not the model, codes the unpaired details** from the coverage in step 1:
   ONLY_A or ONLY_B when the other telling covers the part, NOT_COVERED when it does not. A part with details on
   one side only needs no request.
3. **Match check (one request per pair).** Inputs are all details still unpaired after step 2, both tellings,
   compact form. The model lists pairs that are the same piece of information, however they were assigned
   to parts. This catches mistakes in step 1's assignment, the likely source of the remaining misses.
   Pairs found are coded as in step 2. A detail can be paired only once; code refuses conflicts.
4. **Contradiction check (one request per CONTRADICTORY pair, Sonnet 5.5).** Inputs are the two details with
   their quotes and two sentences of context each. Questions: is this the same detail of the same moment? If
   so, can both versions be true? Outcomes:
   - keep CONTRADICTORY;
   - recode as SIMILAR (with subtype) or CONSISTENT;
   - unpair, when it is not the same detail: both details return to step 2's unpaired coding.

   The owner still reviews every remaining CONTRADICTORY (§8b).

**OTHER (repetitions, self-corrections, asides).** In step 2 the model may give OTHER only with `repeats_id`, the id of
the detail in the **same** telling that it repeats or corrects. Code checks that the id exists in that telling;
otherwise the row is treated as unpaired. Asides with no detail to point to are not details, and S3 already excludes most of them.

**Kept from align-v2:** experiencer-only transcripts; A/B blinding (no part, order or date); quote
verification against merged experiencer spans; the retry allowance (10%); append-only `rt_*` rows;
the same-event flow counts. Prompts are new files (`map-v1`, `align-v3`, `match-v1`, `contra-v1`),
with JSON schemas. `rt_alignments` gains no columns: the step and the story-part label go in the
existing `story_part` field and the run params; no migration is needed (to be confirmed in review).

## 3. Re-pilot

- **Arm H (proposed):** steps 1 to 3 on Haiku 5.5 and step 4 on Sonnet 5.5, on the same 88 pairs of the split S3 run.
- **Recall check, §8a:** Sonnet 5.5 on 15 pairs (seed `rt-recall-v1`), with the same four steps.
- **Arm S (optional):** all four steps on Sonnet 5.5, on 30 of the 88 pairs drawn by seed. It shows whether the
  model or the method limits accuracy. It is only worth running if the owner would raise the budget for a
  Sonnet full run (section 5).
- **Marking:** a new blind sample of 150 S4 items per arm, same allocation rule and seeds with a new
  version suffix, marked by the AI marker (no API cost), plus every CONTRADICTORY and every recall
  disagreement. Gate 3 is unchanged: at least 85% and Wilson lower bound at least 80%.
- **Protocol:** the 2026-12-07 decision says "if Haiku fails, repeat the S4 pilot on Sonnet 5.5". Arm H departs
  from that and needs a dated §13 row with the owner's decision, written before any new S4 output is seen.

## 4. Estimate (re-pilot)

The per-request token figures come from the pilot runs:

| Run | Input per request | Output per request (mostly reasoning) |
| --- | --- | --- |
| x2, Haiku 5.5 | 41.6k tokens | 19.1k tokens |
| recall x2, Sonnet 5.5 | 38.6k tokens | 13.0k tokens |

Prices are batch rates per million tokens (input/output): Haiku $0.05/$0.25 and Sonnet $1/$5. The steps
sum to about 100k input and 34k output tokens per same-event-yes pair on Haiku. On Sonnet the figure is
about 25k output tokens, assuming shorter reasoning in small requests (not yet measured). Pairs that stop
at step 1 cost about a third of that.

| Item | Pairs | Estimate |
| --- | --- | --- |
| Arm H, steps 1 to 3 (Haiku) | 88 | $1.0 |
| Step 4, contradiction checks (Sonnet), about 15 | n/a | $0.2 |
| Recall check (Sonnet, four steps) | 15 | $3.0 |
| Retry allowance (10%) | n/a | $0.4 |
| **Arm H total** | | **about $4.6; proposed cap $7** |
| Arm S, optional (Sonnet, four steps) | 30 | $5.5; proposed cap $9 |

The tool's own `--estimate` replaces these figures once the code exists. The largest uncertainty is reasoning
length in the new small requests.

## 5. Budget check for the full run (projection, unverified)

- **Size:** the S1 cohort holds 618 people with 1,784 tellings, which gives 1,491 S4 pairs: 16.9 times the pilot's 88.
- **S2 and S3:** the runs that would carry forward (S2 $1.11; S3 pass 1 $0.47 and split $1.27) scale to about
  $17 and $32: **about $49**.
- **S4 with arm H:** about **$17**. With Sonnet for every step: about **$280**.
- **Not included:** the exploratory long-run analysis (52 people, all tellings) and the final audit.

| Line | Amount |
| --- | --- |
| Spent so far | $10.79 |
| Counted so far (one stopped run counts at its $5 cap) | $15.11 |
| Re-pilot cap, arm H | + $7 |
| Left of the $100 cap for the full run | about $78 |
| Full run (S2, S3, S4 arm H), projected | about $66, before the long-run analysis |

The full run fits on Haiku with little room. It does not fit on Sonnet.
