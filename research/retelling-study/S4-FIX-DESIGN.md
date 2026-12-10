# S4 fix: design and estimate (draft 2, after independent review, 2026-12-09)

Status: **built (arm H, 2026-12-09), review fixes in, not run, nothing spent.** Code: `scripts/retelling-study/s4/align-v3.ts`; deviations in "Build notes" at the end. Aggregate figures only; no person codes or pair ids.
Draft 1 was reviewed and found to need changes; this draft takes in every finding (section 7).

## 1. What failed

The §8a pilot marking (AI marker, Fable 5.2, blind; PROTOCOL §13 row 2026-12-09) put S4 (align-v2, Haiku 5.5) at
66/150 = 44.0% agreement (Wilson 95%: 36.3% to 52.0%) against a gate of 85% with a lower bound of 80%. With
n = 150, passing needs at least 130 agreements (86.7%).

| Fault | Evidence from the pilot |
| --- | --- |
| Missed matches | On 105 one-sided items the marker found the matching detail in the other telling 48 times. In run x2, 81% of all alignment rows (11,908 of 14,758) are unpaired details. |
| Too many CONTRADICTORY | 1 of 14 confirmed. Of the other 13: 5 compare different details, 6 are the same detail in other words, 1 is a caption artefact, 1 a preview clip. |
| OTHER misused | 0 of 13 sampled OTHER rows kept that code; 6 were missed matches. |

What does **not** explain it:

- **Pair size alone.** The missed-match rate rises only from 4 of 12 (pairs with 51 to 150 rows) to 18 of 41 (151 to 300 rows) and 26 of 52 (over 300 rows).
- **The model alone.** On the pairs aligned by both models, final attempts only, Sonnet 5.5 (the recall run) paired 16.1% of its rows (512 of 3,189) and Haiku paired 19.8% (564 of 2,852). One very long request per pair under-pairs on both models.

## 2. Design: align-v3

The one request per pair becomes small requests in chained runs. A detail is compared against a short, relevant list instead of hundreds. This covers the agreed splitting of large pairs.

### Steps (order 1 → 2 → 4 → 3 → 4)

1. **Map (one request per pair).**
   - *Input:* the experiencer-only transcripts, exactly as in align-v2; no detail lists.
   - *Output:* the same-event verdict and two event quotes, as now. When the verdict is yes, also an
     ordered list of story parts found in either telling (at most 25). Each part has a short neutral label
     and a verified **start quote** in each telling, or null when that telling does not cover the part.
   - *Code:* assigns each detail to a part by its S3 quote offset, between one part's start and the next part's start in that telling.
   - A part with more than 40 details on one side is split by code at a quote offset, never by segment type, because that would break blinding.
   - The model never lists detail ids, so large pairs cannot come back half empty as in x2 (843 of 847 details left out on the two largest pairs).
2. **Align by part (one request per part with details on both sides).**
   - *Input:* that part's details from both tellings, each with its verified S3 quote and about 50 words either side of it, so a summary such as "could see people in the place" carries what the place is (the owner's point, 2026-12-09).
     The words are taken from the experiencer-only text, never the raw transcript.
   - *Output:* one-to-one pairs of details that are the same piece of information, coded CONSISTENT,
     SIMILAR (with subtype) or CONTRADICTORY, and OTHER where it applies (below).
   - *Code:* codes the unpaired details from step 1's coverage. ONLY_A or ONLY_B when the other telling covers that part; NOT_COVERED when it does not.
3. **Match check.**
   - *Propose:* the model sees the details still unpaired in part k of one telling against parts k−1, k and k+1 of
     the other, each with its quote and the same context as step 2 (chunked at 30 details). It proposes possible matches only.
   - *Code:* each proposal is coded by a step-2 request that has the quotes.
   - *Conflicts:* a step-2 pair always wins. Conflicting proposals are dropped and counted.
   - *Label:* a pair found this way takes the story part of the earlier telling's detail.
4. **Contradiction check (one request per CONTRADICTORY, model from `RT_MODEL_CONTRA`).**
   - *Input:* the two details with quotes and about 50 words of experiencer-only context either side.
   - *Answer:* keep, recode as SIMILAR or CONSISTENT, or not the same detail. "Not the same detail" unpairs the two
     details, and they go into step 3.
   - **This is a second opinion for review, not a filter.** Every CONTRADICTORY that step 2 or 3 produces goes to the
     owner (§8b) with step 4's answer shown, including those step 4 recodes. Only the owner's confirmation counts (C2).
     Step-4 outcomes are reported by segment, with n.

### Codes and blinding

- **OTHER (§6d: repetitions, self-corrections, asides).**
  - The model gives OTHER with a kind: `repeat` or `correction`, each with the id of the earlier detail in the
    same part and telling (code checks it), or `aside`, with no id.
  - An OTHER whose id is invalid is stored as an invalid row with its own marker. It is never silently recoded.
  - Every OTHER and every invalid OTHER is counted in the flow. Marking cards show the repeated detail.
- **Blinding (decision 2 of 2026-12-07) is kept.** Labels A and B follow the same recorded coin for all steps of a
  pair. No part (NDE or BACKSTORY), order or date is shown. Part labels are written by the model from the
  experiencer's words only, and the map prompt forbids labels that name the telling's order or date.

### Runs and storage

The reviewer found that the engine allows one prompt and one model per run, and that every reader takes the highest attempt per pair. So align-v3 is built as:

- **Step runs, chained:** map, parts, contra-1, match-propose, match-code and contra-2, each with one prompt and one model.
  A run's request keys are fixed from the finished run before it. Keys use an index per pair; batch ids are limited to 64 characters.
- **A code-only "composed" S4 run** writes the final rows, all as attempt 1. s6 marking, s7 assembly, the flow and
  the recall comparison read only that run. Each composed row records where it came from: `raw_response_id`,
  `prompt_hash` and `model` of the step that decided it. `story_part` holds only the part label.
  - The step trail is kept in the step runs' raw responses: which step paired a detail, step 4's answer, an OTHER's
    repeated id. The s6 build reads it from there.
  - On this basis no migration is needed. That still has to be checked against the schema during the build
    (`supabase/migrations/20261207_001_retelling_study.sql`, `rt_alignments`).

### When a step fails

A failed step never turns into "changed". Each case has its own flow line.

| Failure (after retries) | Result |
| --- | --- |
| Step 1 | The pair is excluded and counted, like an unverified same-event verdict |
| A step-2 part request | That part's details are invalid `detail_not_aligned` rows, never ONLY_A or ONLY_B; the pair stays in |
| Step 3 | The pair keeps its step-2 rows, is flagged and counted |
| Step 4 | CONTRADICTORY is kept and goes to review, which it does anyway |

### Models

- **Arm H (proposed):** steps 1 to 3 on Haiku 5.5 (`RT_MODEL_ALIGN`) and step 4 on Sonnet 5.5 (`RT_MODEL_CONTRA`).
- **Recall check (§8a):** Sonnet 5.5 on 15 pairs (seed `rt-recall-v1`), steps 1 to 3 only. Step 4 is left out so the check stays independent of step 4's model. The remaining overlap is stated in the §13 row: Sonnet answers step 4 in arm H and is also the recall model.
- **Arm S (optional, only if the owner would fund a Sonnet full run):**
  - steps 1 to 3 on Sonnet, 30 of the 88 pairs drawn by seed;
  - its recall check would be on Haiku (decision 6, "the other model").
  - The rule is fixed now, before any marks: **if arm H passes Gate 3, it is used; arm S only informs the budget.**

### Max output per request

These are new max_tokens values, set by the owner in a §13 row. The engine's spend gate counts every
request at its max_tokens, so these values set the worst case.

| Step | max_tokens |
| --- | --- |
| Map | 16,000 |
| Match propose | 16,000 |
| Parts | 8,000 |
| Match code | 8,000 |
| Contra | 8,000 |

A request cut off at its max_tokens is a failure under the table above. x2 averaged 19,100 output tokens for a **whole** pair, mostly reasoning. A part request handles about a tenth of the details. The re-pilot measures whether these values are enough.

## 3. Re-pilot

- Arm H runs on the same 88 pairs of the split S3 run. A new blind sample of 150 S4 items is drawn from the composed run,
  with the same allocation rule and a new seed suffix. The AI marker marks it, plus every CONTRADICTORY with step 4's answer and every recall disagreement. Gate 3 is unchanged.
- **In-sample limitation:** the design was built on faults seen in these 88 pairs and is re-piloted on them.
  The §8b final audit (200 change codes, full run) is the out-of-sample check, as for extract-v2.
- **Comparability:** align-v3 rates are not comparable with align-v1 or v2 and are never pooled with them.

## 4. Estimate (re-pilot, arm H)

Expected cost is built up from these assumptions:

- 66 of 88 pairs pass the same-event step, as in x2.
- About 10 parts per pair with details on both sides, so about 660 part requests.
- Inputs:
  - map request: about 35k tokens (transcripts and prompt);
  - part request: about 5k tokens (40 to 50 details with context, plus a 1.5k prompt repeated in each);
  - match requests: about 10k tokens per pair in total.
- Outputs: 9k tokens per map request, 2k per part request, 5k per pair for the match steps.

That gives per yes-pair about 95k input and 34k output tokens. Prices are batch rates per million tokens: Haiku $0.05 in, $0.25 out; Sonnet $1 in, $5 out.

The worst case counts every request at its max_tokens, as the engine's spend gate does.

| Run | Requests | Expected | Worst case (gate) | Proposed cap |
| --- | --- | --- | --- | --- |
| Map, Haiku | 88 | $0.35 | $0.51 | $0.6 |
| Parts, Haiku | about 660 | $0.50 | $1.49 | $1.7 |
| Match (propose + code), Haiku | about 200 | $0.15 | $0.70 | $0.8 |
| Contra 1 + 2, Sonnet | about 25 | $0.35 | $1.15 | $1.3 |
| Recall check, Sonnet, steps 1 to 3 | 15 pairs, about 140 | $3.20 | $9.00 | $9.9 |
| **Total** | | **about $4.6 (about $5 with retries)** | **about $12.9** | **$14.3 (10% retries included)** |

Notes:

- The caps count against the $100 limit until each run finishes; then only the actual cost counts.
- The tool's own `--estimate` replaces these figures once the code exists.
- The part count per pair and reasoning length in small requests are the largest unknowns.
- Arm S (optional, Sonnet steps 1 to 3 on 30 pairs): expected about $6.5, worst case about $18, cap $20; its Haiku recall check adds under $1.

## 5. Budget check for the full run (projection; errs high)

**Size.** The S1 cohort holds 618 people with 1,784 tellings. That is 1,491 S4 pairs, counted **before** S2's
same-event exclusions; the pilot's 88 are after them. Scaling factors: S2 by tellings
(1,784/114), S3 by tellings (1,784/98), S4 by pairs (1,491/88 = 16.9).

**Costs so far,** from the `rt_runs` table, queried 2026-12-09:

| Line | Amount |
| --- | --- |
| Spent, every pilot run | $10.79 |
| Counted (one stopped run counts at its $5 cap) | $15.11 |
| The runs that would carry forward: S2, S3 pass 1, S3 split | $1.11, $0.47, $1.27 |

**Full-run projection:**

| Item | Expected |
| --- | --- |
| S2 + S3 | about $49 |
| S4 arm H, all steps and retries | about $23 |
| Exploratory long-run analysis, approved 2026-12-07 (about 570 extra tellings, about 700 pairs) | about $24 |
| **Total** | **about $96** |

**Against the cap:** $100 − $15.11 spent and counted − about $5 expected re-pilot ≈ **$80 left**. The projection is
about **$16 over** before any worst-case caps. The spend gate needs each run's worst case to fit, so the full run
must also be split into several runs.

**This is an owner decision before the full run, not now:** raise the $100 cap, or defer or cut the long-run
analysis, or both. The re-pilot itself fits.

## 6. Owner decisions needed

1. Build align-v3 as above, with arm H. This departs from decision 5 of 2026-12-07 ("repeat the S4 pilot on Sonnet") and from one model per S4 run (§7, "Model choice"). It is recorded in a §13 row before any new S4 output exists.
2. Approve the narrowed OTHER rule (kinds repeat, correction, aside, with an id check) and coverage decided per story part.
3. Approve the max_tokens values and the new env variable `RT_MODEL_CONTRA`.
4. Arm S: run it or not (cap $20).
5. Before the full run: the budget question in section 5.

## 7. Review findings taken in (draft 1 → draft 2)

The independent review (read-only, 2026-12-09) required changes. Each finding and where this draft answers it:

| Finding | Answered in |
| --- | --- |
| Caps below the engine's worst case | max_tokens values; worst-case column; per-run caps |
| Several requests per pair against the one-attempt readers | Chained step runs and the composed run |
| A failed step coded as change | Failure table |
| Step 1 listing every id | Start quotes; code assigns by offset |
| Step 3 as one long list without quotes | Neighbouring parts, chunks, coding with quotes, conflict rule, order 2 → 4 → 3 → 4 |
| Step 4 lowering CONTRADICTORY outside §8b | Every CONTRADICTORY still goes to the owner |
| Recall independence and model settings | `RT_MODEL_CONTRA`; recall without step 4; arm S recall on Haiku |
| OTHER narrowed | Rule, counts and §13 row |
| §13 content (gate failure logged, comparability, in-sample limitation, arm rule) | Logged in the §13 row of 2026-12-09; the rest in sections 3, 6 and the arm rule |
| Estimate gaps: step 4 and retries, long-run analysis, derivation, n, final attempts, scaling basis, sources | Sections 1, 4 and 5 |
| Nits | Part wording, key length, context in words, story part of a step-3 pair, one coin for all steps |

## Build notes (2026-12-09): where the build differs from this draft

1. Step runs store one receipt row per response in `rt_alignments` (story_part `v3:<key>`, valid false); answers are
   re-parsed from the stored raw responses. No migration was needed.
2. Step 4 RECODES the pair (owner's §13 rule): `keep` stays CONTRADICTORY, `similar` becomes SIMILAR with its subtype,
   `consistent` becomes CONSISTENT, `not_same` unpairs the two details (coded by coverage; step 3 may not pair them again).
   EVERY step-2 / step-3 CONTRADICTORY still goes to the owner's review with step 4's answer and the code it left: the
   composed run records them in `params.v3.review`, and s6, s8b and s7 read them from there, not from the composed rows.
3. OTHER rows are stored with covered true, as the table's constraint requires.
4. OTHER entries in a step-3 (code) answer are dropped and counted.
5. A part over 40 details is cut on both sides into the same number of equal slices, in quote order.
6. Each step-3 propose request shows the other side's unpaired details from the neighbouring parts (k-1 to k+1).
7. The marking pages (s6, s8b) show step 4's answer and the code it left on every review card, including pairs it
   unpaired. Still not done: an OTHER card does not show the earlier detail it repeats or corrects (that id is not stored
   on the composed row).
8. The v3 CLI does not print the pilot's projected full-run cost.
9. Map expected output stays at 9,000 tokens; max_tokens is fixed per step (new `fixedMaxTokens` engine option).
10. A contra-2 `not_same` sends both details to coverage coding; there is no further step 3.

### After the build review (2026-12-09)

11. A review ruling is keyed by the detail pair (`rt_marks.target_id` `v3cx:<detail a>:<detail b>`, target_table null),
    not by a composed row id. In S7 an owner-confirmed contradiction counts as CONTRADICTORY whatever step 4 made of it
    (a recoded row is set back; an unpaired pair's two one-sided rows become one CONTRADICTORY row). Recoded or unpaired
    items without a ruling keep C2 provisional, as unreviewed rows do.
12. The composed run is `<base>-c1`; `--compose-version c2, ...` composes the same completed step runs again under a new
    run id (code only, $0), so a change to the compose rules never means paying for a step again. The compose write goes
    in chunks of 500 rows, and `--resume` continues after the chunks already written (checked row for row).
13. Coverage comes only from a VERIFIED start quote. A start that does not verify makes the map answer bad (retried
    within the allowance); the last answer after the retries is used with that part not covered in that telling. The
    pair is flagged.
14. The parts and code answers list every detail they do not pair or put under others in `unmatched`. A detail in none of
    the three makes the answer bad (retried); in the last answer it becomes an invalid `detail_not_accounted` row, never a
    change code.
15. The code step lists each proposal ("A3 and B5") and asks the model to decide each one.
16. max_tokens of the FIRST attempt: map 32,000; parts, propose and code 16,000; contra 8,000. A retry after a truncation
    doubles it (up to 64,000), as in every other stage.
17. s6, s7 and s8b refuse a step run; they take the composed run.
18. A detail's context is taken at its own occurrence of its quote (its S3 offset), not the first. A context that cannot
    be located is left empty, counted, and its pair flagged.
19. The composed run records the flagged pair ids in `params.v3.flags`: step 3 failed, start quotes unverified, contexts
    not located. They are ids for a sensitivity analysis, never shown in a report.
20. One conflict rule in step 3: a detail proposed with more than one partner, in one answer or across answers, has every
    proposal dropped, counted.
21. A part label that names a year or the order of the tellings ("first telling", "later version") makes the map answer
    bad. The marking pages show a free-text part label without an empty "()".
22. The v3 recall check re-checks the committed pilot-sample hash, as align-v2 does, and is compared with the primary's
    step-2 / step-3 view (the recall check has no step 4).
23. Contra-1 and contra-2 have their own pass tags (`s4c`, `s4d`). Step-4 results by segment report pairs whose details are
    in different segments as MIXED.
24. A step with nothing to send (no CONTRADICTORY to check, nothing to propose) records no run; the command line says so
    and names the next step.

### After the first map run (2026-12-10)

The first map run (`rt-s4v3-pilot-1209-map`, map-v1, Haiku 5.5) had 40 bad answers of 88, 28 of them for start quotes
that did not verify. A read-only diagnosis found the model at fault, not the matching: about 3% of start quotes drop a
filler word, change the first word or swap one word, and with about 35 start quotes an answer, one such slip failed the
whole answer. Answers used after the retry allowance turned each such slip into a "not covered" part.

25. **map-v2** (`prompts/map-v2.md`, same schema; new chains use it, a map-v1 run keeps its rules, decided by the prompt
    its map run recorded):
    - The prompt asks for fillers and caption errors to be copied exactly, no added first word, 5 to 15 words as a hard
      limit, and each start quote from its own telling.
    - **Tolerant start match** (start quotes only; event-evidence quotes stay exact; `S4V3.startTolerance`): an exact
      match first; else, with the fillers (uh, um, like, so, then, just, literally, now, you know, i mean) dropped from both
      sides, a quote of at least 8 words (5 after the fillers) is placed where it differs by at most max(1, 10% of its
      words) words (word edit distance), when that place is the only one in its telling's experiencer spans (overlapping
      windows count as one place) and the other telling has no place as close. Counted per pair (`map.start_tolerant`)
      and recorded in `params.v3.flags.start_tolerant`.
    - **Softer gate:** an answer is bad (retried) only when more than 20% of the start quotes it gives stay unplaced.
    - **Unknown, not "not covered":** a start that stays unplaced (in an accepted answer, or in the last answer after the
      retries) makes that telling's coverage of the part UNKNOWN. Its details fall in the part before (the telling's
      first part with a start given, if unknown, begins at the telling's start); the other telling's unpaired details in
      that part are invalid `coverage_unknown` rows, never NOT_COVERED / OMITTED / NEW. Counted, and the pair is flagged
      (`params.v3.flags.start_unverified`). Limit: details of the unknown part that land in the part before can be coded
      OMITTED / NEW against that part; the match step (neighbouring parts) is what can still pair them.
    - Simulation on the stored map-v1 answers with the new rules (no API call): 76 of 88 usable (against 48); of 2,089
      start quotes in the 60 same-event answers, 35 placed by the tolerant rule (22 pairs) and 19 unknown (14 pairs,
      16 of 1,028 units). The 12 still bad: 7 event-evidence quotes not found, 2 labels naming the order or a year,
      2 with too many parts, 1 with no parts.

### After the first propose run (2026-12-10)

A read-only replay of `rt-s4v3-pilot-1210-propose` found the one conflict rule of note 20 too blunt: 2,600 proposals
dropped as conflicts against 786 kept, many of them pairs that both requests able to see the pair had proposed. 76
proposals named an unknown id, 73 of them with `id` and `candidate_id` the wrong way round.

26. **Propose rule v2** (owner decision 2026-12-10; supersedes note 20 for rule v2 only). The propose rule is versioned and
    chosen per compose version (`S4V3.proposeRules`: `c1` uses v1; any other version uses `S4V3.proposeRuleDefault`, v2).
    The composed run records it in `params.v3.propose_rule`.
    - **v1** is note 20 unchanged: a detail proposed with more than one partner has every proposal dropped. `c1` rebuilds
      byte-identically under v1 (checked read-only on the real base: same 18,763 rows and fingerprint).
    - **v2 is v1 plus additions**. v1's proposals stay as they are and are decided by the existing `code` run, so its chunk
      keys do not move. v2 then adds pairs v1 dropped:
      - A pair proposed by **both** requests that can see it (the A-side and B-side requests) is added when neither detail
        has another pair proposed by both requests (`both_requests`). A detail with two such partners has both dropped
        (`both_requests_but_another`). A pair from one request only, in a conflict, stays dropped
        (`one_request_in_conflict`).
      - **Swapped ids** are read back: `id` is a candidate-list detail and `candidate_id` a first-list detail of the same
        request. Such a pair is added when it has no rival (`swapped_read_back`). It is still counted as
        `proposal_unknown_id` in v1's counts.
      - An addition never touches a detail of a v1 proposal (`touches_v1_proposal`), so every detail keeps at most one
        partner.
      - `not_same` from contra-1 still removes a pair under both rules.
    - **Two extra step runs**, own run ids and chunk keys, same engine, estimate / cap / retry rules:
      - `<base>-code2` is step 3 (code; prompt align-v3, `RT_MODEL_ALIGN`, pass tag `s4r`) on v2's additions only, in
        chunks of 10 as the code step does (keys `p<n>-q<k>` in the code2 run).
      - `<base>-contra3` is step 4 (prompt contra-v1, `RT_MODEL_CONTRA`, pass tag `s4e`) on code2's CONTRADICTORY.
      - A step with nothing to send records no run, as note 24 says. A recall chain (no contra steps) has code2 but not
        contra3.
    - **Compose `c2`** composes the c1 step answers plus code2 / contra3 under v2. Every CONTRADICTORY, code2's included,
      goes to the owner's review in `params.v3.review` with step 4's answer. A failed code2 request flags the pair, as a
      failed code request does. s6, s7 and s8b read c2 like any composed run. The flow adds lines for the v2 rule, code2
      and contra3.
    - Simulation on the stored answers (read-only, the built code, no API call): v2 adds 432 pairs across 69 pairs of
      tellings (420 `both_requests`, 12 `swapped_read_back`). It drops 2,156 `one_request_in_conflict`, 30
      `both_requests_but_another` and 18 `touches_v1_proposal`. That is 80 code2 requests against 113 in the code run.
      The contra3 count depends on code2's answers.
