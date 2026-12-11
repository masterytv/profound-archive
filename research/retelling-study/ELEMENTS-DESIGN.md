# NDE elements study: design (draft for the owner's review)

Status: **DRAFT, 2026-12-11.** Nothing here has been run. Every item marked **[OWNER]** needs the owner's
decision before the pilot runs. No transcript text, person codes or results appear in this file (the repo is
public).

## 1. Why this study

The detail-level alignment (S4, align-v2 to align-v4) did not reach the §8a Gate 3 threshold (85%): the best
build reached 62.7% agreement with the blind marker (PROTOCOL §13, 2026-12-11). The steps that worked are the
ones that read **one telling at a time**: finding who speaks (95%), extracting details with a real quote (99%),
naming the speaker (100%). The step that failed is fine-grained matching **across** tellings.

This study keeps the reliable kind of task. For each telling, the model answers a fixed checklist of NDE
elements ("is this element described, and where?"), with a supporting quote. Comparing tellings is then plain
code (element in telling 1, element in telling 2), with no model judging "sameness".

It answers, at group level only (§2 and §11 of the PROTOCOL still apply):

- How many of the elements named in a first telling are named again in a later telling (retention), and how
  many are new (additions).
- Whether retention depends on the years between tellings and on telling length (length-matched pairs).
- Whether distressing elements behave differently from pleasant ones.
- How the figures compare with published element-checklist research (Greyson 1983; Greyson 2007).

It cannot claim that stability shows an experience was real, or anything about one person (PROTOCOL §2).
"Not mentioned" in a telling never means "did not happen".

## 2. The checklist

Definitions are written for this study in plain words. They follow the topics of published instruments but do
not reproduce their wording. (The NDE-C scale, Martial et al. 2020, may not be reproduced without permission;
it is used here only as a pointer to topics such as ineffability and negative emotion.) **[OWNER]** approve,
remove or add elements; each one added costs little (one answer more per telling) but each needs to be
checkable from words alone.

### 2a. The 16 Greyson NDE Scale topics (Greyson 1983)

The topics match the app's existing list in `src/lib/ai/greyson.ts`; the original paper was not reachable to
confirm item order (see §10).

| Code | Element | Counts when the speaker says... |
|---|---|---|
| G01 | Time altered | time sped up, slowed, stopped, or had no meaning |
| G02 | Faster or clearer thought | thoughts were faster, sharper or clearer than usual |
| G03 | Life review | scenes or events of their past life came back or were shown |
| G04 | Sudden understanding | they suddenly understood everything, or knowledge came all at once |
| G05 | Peace | a feeling of peace, calm or pleasantness |
| G06 | Joy | joy, bliss or happiness |
| G07 | Oneness | a sense of unity or harmony with everything or the universe |
| G08 | Brilliant light | they saw, or were surrounded by, an unusually bright light |
| G09 | Vivid senses | sight, hearing or other senses were more vivid than usual |
| G10 | Awareness of things elsewhere | they knew of events happening somewhere they were not |
| G11 | Scenes of the future | they were shown or saw future events |
| G12 | Out of body | they felt separated from their body |
| G13 | Another world | they entered an unearthly or otherworldly place |
| G14 | Mystical being or presence | they met a being or presence they describe as more than human |
| G15 | Deceased people or religious figures | they saw or met someone who had died, or a religious figure |
| G16 | Border | they came to a boundary or point of no return |

### 2b. Other well-documented features

| Code | Element | Counts when the speaker says... |
|---|---|---|
| X01 | Tunnel or passage | they moved through a tunnel, passage or darkness toward something |
| X02 | Seeing own body | they saw their own body from outside it |
| X03 | Perceiving the scene | they saw or heard what was happening around their body (people, words, actions). Recorded as said; never judged true or false |
| X04 | More real than real | it was more real, vivid or "realer" than ordinary life |
| X05 | Hard to put into words | they say words cannot describe it |
| X06 | Unconditional love | they felt complete, unconditional love |
| X07 | Wordless communication | communication happened without words (thought to thought) |
| X08 | Unearthly colours or music | colours or sounds unlike anything on earth |
| X09 | Sent back | they were told, sent or pushed back |
| X10 | Chose to return | they decided or were asked to choose to return |
| X11 | Reluctant to return | they did not want to come back |
| X12 | Return to the body | the return itself: re-entry, heaviness, pain, waking |
| X13 | Message or purpose | they were given a message, task or purpose |

X09 and X10 can both be present; a telling with one and a later telling with the other is a candidate for the
element-level contradiction check (§6).

### 2c. Distressing features (Greyson & Bush 1992; Bush & Greyson 2014)

| Code | Element | Counts when the speaker says... |
|---|---|---|
| D01 | Fear or distress during the experience | fear, terror, despair or distress while it was happening |
| D02 | Void | an empty void, nothingness or isolation in darkness |
| D03 | Threatening beings or places | hostile or frightening beings, or a hellish place |
| D04 | Pleasant features felt as threatening | features usually described as pleasant (light, leaving the body) felt frightening |

### 2d. Story frame (not NDE elements; used for grouping, not for retention)

| Code | Item | Answer |
|---|---|---|
| F01 | Cause or circumstance | one of: cardiac arrest, surgery or anaesthesia, accident, drowning, illness, childbirth, suicide attempt, other, not said |
| F02 | Age at the time | the age if stated, else "not said" |
| F03 | Changed view of death | they now fear death less, or more |
| F04 | Lasting changes | lasting changes in values, abilities or life direction |

F01 and F02 also give the element-level contradiction check two concrete fields (§6).

## 3. What the model answers per telling

One request per telling. Input: the telling's transcript (the experiencer's own speech when an S2 run exists for
it; otherwise the whole transcript with the instruction to count only what the experiencer says about their own
experience; see §8). Output, schema-checked, for every element:

- `status`: `described` | `not_described` | `unclear` (mentioned, but it is not clear the element is meant).
- `quote`: the speaker's exact words (required for `described` and `unclear`); checked by code to occur in the
  transcript, as S3's quotes are.
- `asked`: true when the speaker brings it up only in answer to a question that names it ("was there a light?").
  Prompted elements are reported separately, because a question can create a mention.
- For F01 and F02: the value.

The prompt tells the model that "not described" is the expected answer for most elements in most tellings.

## 4. Pilot and pass checks (§8a style; thresholds fixed before any mark)

Pilot: the 98 pilot tellings (the same pilot sample as S2 to S4). Marked by the AI marker (Fable 5.2, blind,
without the model's answers for the recall check), with the owner checking 20% as a second checker so a kappa
can be reported. **[OWNER]** confirm thresholds.

| Check | Sample | Question | Proposed threshold |
|---|---|---|---|
| E1 Quote supports the element (precision) | 150 `described` answers, stratified by element | Do these words, said by the experiencer, describe this element? | 95% |
| E2 Nothing missed (recall) | 150 `not_described` answers, weighted to common elements | Is this element described anywhere in the telling? (the marker searches the whole text) | 90% |
| E3 Asked or volunteered | the `described` answers of E1 | Is `asked` right? | 90% |
| E4 Frame fields | all 98 tellings | Are F01 and F02 right? | 90% |

If E1 or E2 fails, the prompt is revised once and the pilot re-run; a second failure stops the study for the
owner's decision.

## 5. Full run

All tellings of the cohort (1,784 tellings, 618 people), Batch API, one model. Estimated before the run with
`--estimate --budget-usd` (token counts from the free counting endpoint) and run only with the owner's yes.
**[OWNER]** model choice; proposal: Haiku 5.5, because it did well on reading-one-telling tasks; the pilot decides.

Rough size, to be replaced by the estimate: about 1,784 requests; the transcript is most of each request.

## 6. Analysis (group level only)

For each pair of tellings by the same person (consecutive pairs, and first-to-last):

- **Retention**: of the elements described in the earlier telling, the share described again in the later one.
- **Additions**: elements described in the later telling but not the earlier one.
- **Overlap**: shared elements over all elements described in either.
- Each figure with 95% intervals, for all elements, the Greyson 16, the other features, and the distressing ones.

Then:

- **By years between tellings** (upload dates; stated recording dates where given), in bands.
- **Length-matched pairs**: pairs whose experiencer story time differs by at most 20% (from S2 where it exists, else
  transcript length), against pairs where it differs more. This is the "given the same time to tell it" figure.
- **Asked versus volunteered**: retention of volunteered elements alone, because questions can create mentions. Built
  as: an element enters this figure only when the EARLIER telling gave it without a question naming it; a later
  mention counts as described again whether or not it was asked (build note 11: excluding later-asked mentions would
  filter on the outcome and push retention down).
- **Element-level contradictions**: only for fields with a value: F01 cause, F02 age, X09 sent back against X10
  chose. Every candidate is reviewed by a person before it counts; reported as "at least N", because the check
  cannot measure what it misses.

Reporting language follows §11: "described again", "not mentioned", "added". No per-person figure, ranking or
list.

## 7. Existing app analyses (found 2026-12-11)

Every snapshot video (5,523) already has, in the app's `nde_analysis` table, a `core_elements` list (15 elements:
present, confidence, quote) and a `greyson_breakdown` (16 items, 0 to 2, with reasoning). They were made by the
app's own pipeline, not by this study.

- **Use:** a free cross-check of this study's pilot answers, and a quick first look.
- **Not used as study data:** the model and prompt versions are not recorded per row, there are no raw responses,
  the quotes are short (17 to 57 characters on average) and not checked against the transcript, and the app can
  overwrite them. They do not meet PROTOCOL §7 (frozen prompts, raw responses kept).
- Their present-rates are high for some elements (peace 94%, out of body 87%, choice to return 83% of
  videos), which may mean over-calling; the pilot's E1 and E2 marks will show how they compare.

## 8. Open questions for the owner

1. **[OWNER]** Approve the checklist (§2): remove, merge or add elements.
2. **[OWNER]** Thresholds (§4).
3. **[OWNER]** Input text for tellings without an S2 run: S2 exists only for the pilot. Options: (a) run the
   elements prompt on the whole transcript and ask it to count only the experiencer's own words (cheapest);
   (b) run S2 on the full cohort first (more reliable speaker split; S2's own projected cost was the largest
   single item of the old full-run estimate). Proposal: (a), with E1 measuring whether interviewer words leak in.
   **Build decision (2026-12-11, review):** the pilot is therefore run on WHOLE transcripts (the default of
   `elements.ts`; `--s2-run` then only fixes the sample, the same tellings as S2 to S4, and `--input experiencer` is
   the option), so that the pilot tests the condition the full run would use, and E1 and E2 measure interviewer-word
   leakage and missed passages in that condition. A whole-transcript quote cannot be checked against the experiencer's
   spans by code, so the marker sees each quote in its surrounding words with the experiencer's S2 passages marked in
   the whole transcript, and judges "said by the experiencer"; the key also records mechanically whether the quote
   lies inside the S2 spans (reported as "E1 quotes outside the spans"). The [OWNER] decision remains: (a) whole
   transcript for the full run, or (b) S2 on the full cohort first.
4. **[OWNER]** Model for the pilot and the full run (§5).
5. **[OWNER]** Whether to add a PROTOCOL §13 row adopting this study as the replacement for the detail-level
   alignment, or as an additional study alongside a smaller detail-level study (see §9).

## 9. The smaller detail-level study (for later)

The detail-level alignment can still be useful on a small, deep sample answered by a stronger model in session,
with simpler codes. Proposed simplified codes (merges of the current ones, so old marks can be mapped):

| New code | Replaces | Meaning |
|---|---|---|
| SAME | CONSISTENT, SIMILAR with a small shift | both tellings say the same thing, allowing different wording or emphasis |
| CHANGED | SIMILAR with a clear shift in strength or precision | the same detail, told with a clear change |
| ONE_TELLING_ONLY | OMITTED, NEW (direction kept) | the detail is in one telling, and the other telling covers that part of the story |
| NOT_COVERED | NOT_COVERED | the other telling skips that part of the story |
| CONTRADICTS | CONTRADICTORY | both cannot be true of the same moment; every one is reviewed by a person |
| NOT_A_DETAIL | OTHER | a repetition, self-correction or side remark |

Before any run, the owner marks one calibration set by hand (one person, internal, never published) to see
whether these codes are clear to a person; the models are then measured against those marks.

## 10. Sources and what was checked

- Greyson, B. (1983). The Near-Death Experience Scale (REFERENCES.md). The 16 topics were cross-checked against
  the app's prompt and secondary sources on 2026-12-11; the paper itself could not be fetched (dead links), so
  item order and wording are **not verified against the original**.
- Greyson, B., & Bush, N. E. (1992). Distressing near-death experiences. *Psychiatry*. Three types (inverse,
  void, hellish) confirmed from the Psi Encyclopedia article on distressing NDEs; the paper itself not read.
- Martial, C., et al. (2020). The Near-Death Experience Content (NDE-C) scale. *Consciousness and Cognition*.
  Copyright notice forbids reproduction without permission; only its topics guided §2b and §2c.
- Greyson, B. (2007), already in REFERENCES.md: accounts compared over about two decades.

## 11. Build notes (2026-12-11)

Code: `scripts/retelling-study/el/` (README section "NDE elements study"). Nothing was run against the database or the API: the build is
tested on an in-memory database and a fake client only. The checklist (§2), thresholds (§4) and analysis settings (§6) all live in
`el/checklist.ts`; the prompt files `prompts/elements-v1.md` and `.schema.json` are generated from it (`el/build-prompt.ts`), so a change of the
draft means editing that one file and generating `v2`, never editing a committed prompt.

**Files.** `el/checklist.ts` (checklist, prompt text, schema, thresholds), `el/build-prompt.ts`, `el/logic.ts` (parser, quote check, rows),
`el/stage.ts` and `el/elements.ts` (plan, requests, storage, retries; command line with `--pilot`/`--full`, `--estimate`, `--budget-usd`, `--submit`,
`--resume`, `--s2-run`), `el/analyze-logic.ts`, `report.ts`, `load.ts`, `analyze.ts` (§6, read-only), `el/marking-logic.ts` and `marking.ts` (§4,
E1 to E4), the migration and its rollback, and the tests `tests/el-*.test.ts`.

**Commands** (`RT_MODEL_ELEMENTS` is the model; it needs a price row in `src/lib/ai/pricing.ts`):

```
T="npx tsx scripts/retelling-study/el"
# whole-transcript input is the default; add --s2-run rt-s2-pilot-20261207 for exactly the S2 to S4 sample (S2 exclusions applied, text still whole),
# and --input experiencer (with --s2-run) for the experiencer's own words only
RT_MODEL_ELEMENTS=<model> $T/elements.ts --pilot --estimate --dry-run --budget-usd <CAP>
RT_MODEL_ELEMENTS=<model> $T/elements.ts --pilot --estimate --budget-usd <CAP>
RT_MODEL_ELEMENTS=<model> $T/elements.ts --pilot --submit --budget-usd <CAP>
RT_MODEL_ELEMENTS=<model> $T/elements.ts --pilot --resume
$T/analyze.ts --run-id rt-el-pilot-20261211
$T/marking.ts --build --run-id rt-el-pilot-20261211
$T/marking.ts --score --run-id rt-el-pilot-20261211 --marks <marks.json>
RT_MODEL_ELEMENTS=<model> $T/elements.ts --full --estimate --budget-usd <CAP>        # only after the pilot checks pass
```

**Storage.** A migration was unavoidable: `rt_details` accepts only `detail` and `telling_code` rows (and a detail needs a segment, which the
full cohort does not have), and `rt_alignments` and `rt_marks` have fixed vocabularies. The new table is `rt_elements`
(`supabase/migrations/20261211_001_retelling_elements.sql`, rollback `supabase/rollbacks/20261211_001_retelling_elements_rollback.sql`). **The
migration is written and NOT applied.** Applying it is a production change (shared database) and is the owner's step. `--estimate` and `--dry-run`
work without it; `--submit` and `--resume` refuse until it exists. The runs are stored in `rt_runs` as stage `S3` with `params.elements` (the stage
check allows only S0 to S7), with their own run ids.

**What the owner decides or runs before the pilot.**

1. Approve the checklist wording, the thresholds (E1 95%, E2 90%, E3 90%, E4 90%), the sample sizes (150, 150) and the analysis settings, or change
   them in `el/checklist.ts` (then generate a new prompt version, and the tests for the committed v1 file will point at it).
2. Choose the model: set `RT_MODEL_ELEMENTS`, add its price row. No temperature is sent (the 5.5 models reject sampling parameters).
3. Apply the migration (after review), then run the estimate, set the cap, submit, resume (§8 open questions 1 to 4 still apply).
4. Marking: the AI marker and the owner mark `items.json` (E1, E2, E4) and then `items-after.json` (E3); the marks go to a JSON file, not to
   `rt_marks`, and `marking.ts --score` reports the checks.

**Known limits.**

- Only in the optional `--input experiencer` mode does the model not see the interviewer's questions, so `asked` can only be inferred from the `[another speaker]`
  markers and the experiencer's own wording (the default whole-transcript input shows the questions). E3 measures how well `asked` is answered.
- Only the pilot has an S2 run, so the full cohort is shown whole, and so is the pilot by default (the prompt tells the model to count only the
  experiencer's words; a quote from a host cannot be told apart by code, so E1 measures it). Running S2 over the full cohort first would give it
  experiencer-only input everywhere (§8 Q3).
- A quote must be at least 5 words (the S3 rule), so very short evidence ("I was 34") is asked for as a longer stretch of the sentence.
- Items with a faulty quote or value after the retries are left out of the pair they are in (not counted either way); `unclear` is left out too.
  The analysis flow reports how many.
- The Wilson interval treats elements as independent; the person-level bootstrap interval beside it does not. Report both.

**Review changes (2026-12-11).**

- **Small cells (second and third review).** Suppression is on the number of distinct people behind each measure's denominator
  (retention: described in the earlier telling; additions: described in the later one; overlap: described in either), not on the people
  who have a pair. A cell is shown whole or not at all: if any of its three measures has 1 to 4 people, the whole cell (measures, additions
  per pair) is blanked, because overlap, additions and retention can be computed from one another; a cell with fewer than 5 people holding a
  pair is blanked outright. No pooled counts (including NN and missing) are published. **Complementary suppression**, per pair kind and per
  partition of the "all elements" row: element groups G / X / D, year bands, length-matched / other, and volunteered / asked slice (the
  volunteered cell is "all" minus the elements the earlier telling gave only when asked; the slice is never published, so it is always a
  hidden row and 1 to 4 people behind it for any measure blank the volunteered cell). The people behind the hidden rows are counted per
  measure, because the hidden sum is worked out per measure: for retention, additions and overlap each, they must be none or at least 5 in
  total. If not, the fewest shown siblings that repair it are blanked too (ties: fewest people hidden, then earlier rows); if no set repairs
  it, every sibling with people behind a failing measure is blanked; repeated until stable. The total is not blanked by this pass (any fully
  shown partition rebuilds it). The same applies to the asked share per element group; the overall asked share and the flow item totals
  need at least 5 people; a without-answer reason with 1 to 4 tellings is merged into "other reasons"; while that is still 1 to 4 the smallest shown reason is folded in too, so it cannot be got back as tellings minus answered minus the shown reasons.
  Contradiction candidate counts are blanked at 1 to 4 people. Deviation from "blank the total when one sibling is left": blanking a
  total that another shown partition can rebuild hides nothing and would remove almost everything at pilot scale.
- **Volunteered only.** Conditions on the earlier telling only (see §6 above); additions and overlap in that cell use the
  same restriction.
- **Marker's view.** `transcripts.json` is the whole transcript with the experiencer's S2 passages between `<<` and `>>`
  (unmarked where no S2 run covers a telling); E1 and E3 items carry the words around the quote; E2 holds 15 described
  cells as decoys (seeded, in the key, not scored; the score line says how many the marker found); item files carry
  neutral labels and no seeds.
- **E4.** The items list the F01 causes and the age format; marks outside them are refused; a model F01 / F02 value
  outside the vocabulary (or with an unverified quote) is recorded as invalid and never counts as confirmed. The E4
  kappa is between the two markers' own readings.
- **Marks files** are refused for an unknown item, a second mark of one role for an item, an unknown role, an answer
  outside the item's answers. `--out` of the analysis and marking scripts must lie under `scripts/retelling-study/out/`.
- **Elements runs are not S3 runs.** Every reader that takes an S3 run (S3 upstream checks, S4 planning, the S3 cards,
  the pilot marking and the full-run audit builders) refuses a run marked `params.elements`.

**OpenAI run of the same pilot (2026-12-11).** Only the model changes: the same plan (98 tellings, whole transcripts, `--s2-run`), prompt, schema, max-output sizing,
effort and retry rules, through the OpenAI Batch API (`lib/openai-batch.ts`; README "OpenAI model"). Not removable: OpenAI's own prompt caching (cost can only be lower than
estimated), the provider-specific meaning of `effort: medium`, and the estimate's characters / 3.5 token count (no free count call on that path). A model difference in E1 to E4
or in the analysis is therefore a model difference, not a pipeline difference.
