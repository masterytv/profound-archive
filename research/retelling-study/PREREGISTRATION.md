# Retelling Study: predictions, written before the data is coded

Status: **DRAFT, not frozen.** When the owner approves, this file is committed and the commit hash
is written here. Nothing below may then change without a dated entry in `PROTOCOL.md` §13 that says
the change was made after freezing.

Frozen at commit: `____________` on `__________` (to be filled in at approval).

Definitions (codes, scores, cohort, the unit of analysis) are in `PROTOCOL.md` §5 to §9.

---

## Why write this first

Both independent reviewers raised the same risk. If stability is read as "real memory", and change
is also read as "real memory, because memories change", then no result could ever count against the
hoped-for conclusion. Writing the predictions and their falsifiers down first, and publishing them
with the results, closes that gap. Whatever the data shows gets reported, including results that
cut against the book's argument.

## Confirmatory predictions (only these two)

Both compare `NDE` details with `BACKSTORY` details from the **same people, in the same pairs of
tellings**. Only details the experiencer volunteered (`VOLUNTEERED`) are used. Each person's
difference is averaged over their pairs. The result is the mean difference across people, with a 95%
bootstrap interval.

**C1. Consistency.** Is the NDE part of the story at least as stable as the ordinary part?
- *Hypothesis (H1):* NDE consistency minus backstory consistency is greater than −5 percentage
  points (non-inferiority, margin 5 points).
- *Counts against H1:* the whole 95% interval for the difference lies below −5 points.
- *Inconclusive:* the interval includes −5 points.
- *Report in every case:* the estimate, its interval, and n (people and pairs).

**C2. Contradictions.** Are contradictions confirmed by hand rarer in the NDE part than in the
ordinary part, or equally rare?
- *Hypothesis (H2):* NDE contradiction rate minus backstory contradiction rate is at most +1
  percentage point (non-inferiority, margin 1 point; the published baseline for everyday memories
  is 1.4% of details).
- *Counts against H2:* the whole 95% interval lies above +1 point.
- *Inconclusive:* the interval includes +1 point.

**Why these margins.** 5 points of consistency and 1 point of contradiction are fixed here as the
smallest differences the book would treat as meaningful. They are judgement calls, stated before
seeing any data.

**Rival explanation that must be reported alongside C1 and C2.** NDE details may be more stable
simply because the NDE is the part people rehearse most. So both C1 and C2 are also reported
separately for people below and above the median `SET_PIECE` rehearsal measure. If the NDE
advantage exists only among heavy rehearsers, the report says so plainly.

## Expected direction for the exploratory results (not tests)

These are written down so readers can see what was expected and what was a surprise. They are
reported as exploratory, with no claim of statistical confirmation.

| ID | Expectation from the memory literature | What would surprise us |
|---|---|---|
| E1 | Most differences between tellings are `OMITTED` and `NEW`, not `CONTRADICTORY` | Contradictions are a large share of changes |
| E2 | The bigger the length difference between two tellings, the more `OMITTED` and `NEW` (the short telling keeps the gist), but contradictions don't rise with it | Contradictions rise with length difference |
| E3 | `NEW` details are more common after specific questions than in volunteered speech | No difference |
| E4 | Consistency falls slightly as the years between tellings grow, more for backstory than for NDE details | A steep fall in NDE consistency over time |
| E5 | `MEANING` statements and `TEMPLATE_TERM` use grow in later tellings | No change, or a decline |
| E6 | `SET_PIECE` repetition grows with the number of tellings | No relation |
| E7 | The text-similarity scores correlate only moderately with the hand-checked consistency scores (r about .2 to .5, as in Wardell et al. 2025) | Very high or near-zero correlation |

## Commitments

- Both confirmatory results are reported whichever way they come out, in the book and on the site.
- Any analysis not listed here is labelled "added after seeing the data".
- Accuracy figures from the hand checks are published next to the results, including any that
  missed the thresholds in `PROTOCOL.md` §8a.
