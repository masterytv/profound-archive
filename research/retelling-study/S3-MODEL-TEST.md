# S3 model test: which cheap model splits details best (design, 2026-12-09)

Status: **superseded by the owner's narrower test of 2026-12-09** (Haiku 5.5, GPT-5.4 nano, Gemini 3.1 and 3.5 Flash-Lite on the passages of the owner's 20 finished v2 S3 cards, marked blind by the owner; code in scripts/retelling-study/mt/, logged in PROTOCOL 13). The design below was not run as written.

## Why

During v2 pilot marking the owner marked "one single fact: No" on more than half of the first 10 S3 cards (Haiku 5.5, extract-v2).
Ten cards is too few to rely on: 5 wrong out of 10 gives a 95% Wilson interval of about 24-76% wrong. If the rate holds,
though, the full run would count facts inconsistently. Whether a line holds one fact is reported with n and an interval,
but it is not one of the three pass gates (PROTOCOL 8a).
The owner asked whether another cheap model does better. This test answers that on a small, fixed set before any
full-run decision.

## Prices (USD per million tokens; checked 2026-12-09 on the providers' own pages)

| Model | Batch input | Batch output | Notes |
|---|---|---|---|
| Claude Haiku 5.5 (current S3 model) | 0.05 | 0.25 | prompts up to 100K tokens; S3 prompts are about 14K |
| OpenAI GPT-5.4 nano | 0.10 | 0.625 | |
| OpenAI GPT-5 nano | 0.025 | 0.20 | older generation; a third-party page says it retires 2026-12-11 (not on OpenAI's page) |
| Google Gemini 3.1 Flash-Lite | 0.125 | 0.75 | read from a summary of Google's page, not verbatim |
| Google Gemini 2.5 Flash-Lite | 0.05 | 0.20 | older generation; read from a summary, not verbatim |
| Google Gemini 3.5 Flash-Lite | (not captured) | (not captured) | standard 0.30 / 2.50 |
| OpenAI GPT-5.4 mini | 0.375 | 2.25 | |
| Google Gemini 3.8 Flash | 0.375 -> 0.75 | 1.875 -> 3.75 | doubles on 2027-01-01 |
| Claude Sonnet 5.5 | 1.00 | 5.00 | |

Sources: aistudio.google.com/docs/pricing, developers.openai.com/api/docs/pricing, platform.claude.com/docs/en/about-claude/pricing.

### What a full S3 run would cost (rough)

S3 output is about 85% of its cost. Scaling the Haiku v2 pilot ($0.47 for 98 tellings, about 1.35M input and 1.6M output
tokens) to the other prices, then to the cohort (about 19 times the pilot):

| Model | Pilot (98 tellings) | Full run |
|---|---|---|
| Haiku 5.5 | $0.47 (actual) | about $9 |
| GPT-5.4 nano | about $1.10 | about $21 |
| Gemini 3.1 Flash-Lite | about $1.40 | about $26 |
| GPT-5.4 mini | about $4.10 | about $77 |
| Gemini 3.8 Flash (2027 price) | about $7 | about $130 |
| Sonnet 5.5 | $12.34 (estimate run here) | about $204 (estimate run here) |

These are projections. Models use different tokenizers and think for different lengths, so real costs can differ by a
factor of two either way. The study has about $94 left, and S4's full run is projected at about $52. **Only Haiku, GPT-5.4
nano and Gemini 3.1 Flash-Lite fit**, and Haiku with a second splitting pass (arm B below) probably does too.
Older-generation models are left out: they may retire before the study finishes, which would make the run impossible to repeat.

## Arms (each on the same 10 tellings)

| Arm | What | Why |
|---|---|---|
| A | Haiku 5.5, extract-v2: the existing v2 output, no new spend | the baseline |
| B | A, plus a second Haiku pass with a new prompt split-v1 that only splits: given one line and its quote, return the single facts, each naming what it is about | tests the owner's view that the model holds too many rules at once |
| C | GPT-5.4 nano, extract-v2 | cheapest current-generation model from another provider |
| D | Gemini 3.1 Flash-Lite, extract-v2 | the same, from Google |
| R | Sonnet 5.5, extract-v2 (reference only, too expensive for the full run) | shows whether a stronger model gets it right; if R also fails, the rule or the prompt is the problem, not the model |

The prompt text and the output schema are the same in A, C, D and R. The schema may need its unsupported keywords removed
for OpenAI and Gemini structured output; any such change is listed in the results.

## The 10 tellings

The 10 tellings are drawn by seeded rank (seed rt-s3-modeltest-v1) from the 98 pilot tellings. Each of the three age
groups (2, 3-5, 6+) gets at least two, and no long telling that S3 had to cut short is included.
The draw is fixed before any arm runs.

## Scoring

1. **Quote validity**, for every line of every arm: checked by code (the same check as S3), free.
2. **One fact, and names what it is about**: 100 lines per arm, drawn by seeded rank (seed rt-s3-modeltest-lines-v1).
   They are judged by Claude Opus 5.5 using the rules box on the marking page word for word. Each line is shown with its
   quote and its surrounding words, as on the page.
   - The judge does not know which arm a line came from: arms are shuffled, and the order in a batch is seeded.
   - It answers the page's question, "Is this one single fact?", plus "Does the line name what it is about?".
3. **The judge is checked against the owner first.** On the owner's completed v2 S3 marks (at least 30 lines), the judge's
   "one single fact" answers must agree with the owner's on at least 85%.
   - If it does: arms B to R are scored by the judge.
   - If it does not: the judge is not used, and the owner marks 30 lines per arm, blind to the arm.
   - The judge never sees the owner's answers. The owner sees no judge output before finishing the S3 section of the
     marking page.
4. **Coverage**, so a model can't score well by leaving things out: details per 1,000 transcript words for each arm,
   compared with R. An arm more than 25% below R is flagged.
5. **The owner's spot check of the winner**: 20 of its lines, blind, on a page like the marking page.

Every rate is reported with n and a Wilson 95% interval.

## Decision rule (fixed before any arm runs; the owner may change it now, not after)

Pick the **cheapest** arm that meets all of these:
1. one-fact rate of at least 85%, and its Wilson lower bound at least 75%;
2. quote validity of at least 97%, the same as Gate 1;
3. no coverage flag;
4. its one-fact rate is no more than 10 points below the best affordable arm.

If no arm passes, R's result decides the next step:
- if R passes, the unit can be learned, and the options are a stronger model on part of the data, or splitting S3 into more
  steps;
- if R fails too, the rule needs rethinking with the owner before any more spend.

If a new model or arm B is chosen, the S3 and S4 pilot runs are redone with it and the S3 and S4 sections of the marking page
are redrawn. Segment (S2) marks carry over again. A row is added to PROTOCOL 13.

## Cost of the test (estimate; exact numbers come from --estimate before each paid step)

| Step | Rough cost |
|---|---|
| A | $0 (existing output) |
| B: Haiku split pass on the 10 tellings | under $0.10 |
| C: GPT-5.4 nano | about $0.15 |
| D: Gemini 3.1 Flash-Lite | about $0.15 |
| R: Sonnet 5.5 | about $1.30 |
| Opus judge: about 500 lines plus about 50 for the check against the owner | about $3-4 |
| **Total** | **about $5-6** |

## What has to be built first (no spend)

1. **Model clients.** OpenAI and Gemini clients for S3 only, using the official SDKs, model ids from env, and an
   OpenAI-batch / Gemini-batch or plain synchronous path. Ten requests per arm is small enough to run synchronously.
   Outputs go to `scripts/retelling-study/out/model-test/` (gitignored), not to the rt_* tables, so the test needs no
   migration. Its runs and costs are listed in PROTOCOL 13.
2. **Keys and network.** An OpenAI API key and a Google AI API key, entered by the owner through the secure credential
   form (never in chat). The hosts api.openai.com and generativelanguage.googleapis.com must be reachable from this
   environment.
3. **New code.**
   - The split-v1 prompt and schema.
   - The judge prompt (judge-v1), which is the page's rules box plus the two questions.
   - The seeded draws, the scorer and the report.
   - Tests for all of it, including the made-up-examples check for any new example text.

## Order and gates

1. The owner approves this design and the decision rule. **(waiting)**
2. Build and test the code. Free.
3. The owner enters the two API keys.
4. Estimate every arm and the judge. Owner's yes, with a cap.
5. Run B, C, D and R, then check the judge against the owner's marks (needs at least 30 owner S3 marks), then the judge
   scores the arms.
6. Report the results: what was done, cost, what to check, what I'm waiting on.
