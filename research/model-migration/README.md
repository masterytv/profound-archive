# gpt-4o-mini → gpt-6-luna: score comparison (2026-12-21)

OpenAI shuts off gpt-4o, gpt-4o-mini, gpt-4.1 and gpt-4.1-mini on 2027-01-14 and names
gpt-6-luna as the replacement. Before switching the analysis passes, already-scored videos
were re-scored with both models. Nothing was written back to the video tables.

- Script: `scripts/model-migration/compare-gpt-6-luna.ts` (how to run is in its header).
- `comparison-summary.json` / `comparison-rows.json`: its output, 20 NDE + 20 UAP videos.
- `effort-experiment.json`: the same 20 NDE videos with gpt-6-luna at reasoning effort
  none / low / medium, plus gpt-4o-mini, with each model's stated total and its item sum.

Sample: deterministic (hash of the video id). NDE: rows whose Greyson and cvNDE scores were
written by gpt-4o-mini. UAP: 8 tier-1, 7 tier-2, 5 tier-3 videos with a stored classification.
gpt-6-luna ran exactly as the app now calls it: reasoning effort `none`, same prompts and
temperatures. The legacy model was re-run today as a control, to separate the model change
from run-to-run variance.

## Greyson NDE Scale (0–32)

| Scorer | Mean | r vs stored | Mean abs. diff vs stored | Stated total = item sum |
| --- | --- | --- | --- | --- |
| Stored (gpt-4o-mini) | 26.1 | | | 3 of 20 |
| gpt-4o-mini, re-run | 26.2 | 0.94–0.97 | 0.6–0.8 | 2 of 20 |
| gpt-6-luna, effort none (item sum) | 15.6 | 0.81 | 10.5 | 5 of 20 |
| gpt-6-luna, effort low (item sum) | 15.3 | 0.71 | 10.7 | 17 of 20 |
| gpt-6-luna, effort medium (item sum) | 15.6 | 0.75 | 10.4 | 20 of 20 |

- gpt-6-luna scores about 10 points lower, at every reasoning effort, so more reasoning does
  not close the gap. Rank order is mostly kept: gpt-6-luna (none) vs gpt-4o-mini item sums,
  r = 0.94.
- Bands: stored, 19 of 20 are "Deep NDE"; gpt-6-luna (none), 3 Deep, 9 Moderate, 6 Mild, 2 Not NDE.
- The model's stated `total_score` often disagrees with its own 16 items (one stored row: 24
  stated, items sum to 6). `greyson.ts` stored the stated total; from this change it stores the
  item sum and its band, as `cvnde.ts` already did.

## cvNDE (7 criteria)

| Scorer | Mean | r vs stored | Mean abs. diff |
| --- | --- | --- | --- |
| Stored (gpt-4o-mini) | 9.85 | | |
| gpt-4o-mini, re-run | 10.1 | 0.99 | 0.25 |
| gpt-6-luna, effort none | 9.5 | 0.74 | 2.25 |
| gpt-6-luna, effort low | 10.0 | 0.77 | 2.4 |

No level shift; more per-video disagreement. Level (band) agreement with stored: 14 of 20.

## UAP classification (classify-uap)

| | tier | track | content_type | source_type |
| --- | --- | --- | --- | --- |
| gpt-6-luna vs stored | 16/20 | 16/20 | 11/20 | 12/20 |
| gpt-4o re-run vs stored | 14/20 | 16/20 | 15/20 | 17/20 |
| gpt-6-luna vs gpt-4o re-run | 18/20 | | 11/20 | |

Tier agrees as well as gpt-4o re-run does; the fine-grained `content_type` / `source_type`
labels move more (for example interview ↔ first_person, program_disclosure ↔ research_analysis).

## Cost and latency per call (api_usage_log, same 20 videos)

| Pass | gpt-6-luna | legacy |
| --- | --- | --- |
| Greyson | ~7.5K in / 700 out, $0.0013 | gpt-4o-mini $0.0015 |
| cvNDE | ~7.8K in / 470 out, $0.0011 | gpt-4o-mini $0.0014 |
| classify-uap | ~4.6K in / 220 out (max 262), $0.0005 | gpt-4o $0.013 |

gpt-6-luna logs include its cache-write charge ($0.125/M). Effort `none` spends no reasoning
tokens; effort low/medium add about 280/700 reasoning tokens to a Greyson call. Mean latency
for a Greyson + cvNDE pair was 5.7 s on gpt-6-luna and 9.2 s on gpt-4o-mini.

## Caveats

20 videos per domain is a small sample, there is no human-scored reference to say which
model is closer to the truth, and the stored NDE sample is skewed toward high scorers
(gpt-4o-mini put 19 of 20 in the top band).

## Decision (2026-12-21)

No corpus re-score: Tom decided it costs too much. The corpus stays in two cohorts, told apart
by the model columns (`nde_vids.analysis_ai_model_used`, `uap_analysis.analysis_model`,
`uap_vids.classifier_model`). Rows scored before the switch keep their gpt-4o-mini / gpt-4o
scores and labels; rows scored after carry `gpt-6-luna`. Any analysis that pools Greyson totals
or bands across the switch should group or adjust by that column.
