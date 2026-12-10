# Audit of existing links, v1: interim (AI marker only), 2026-12-10

Status: **interim.** Blind AI marker (Claude Fable 5.2, high effort, 7 batches, in session), plus your
blind 20% (39 items, seed `il-audit-second-v1`), scored in "Your blind marks" below.
Aggregates only. Method: `PLAN.md` §3; code: `scripts/identity-linking/audit/`. Cost: $0.

Checks on the marking itself: 193 of 193 items marked, no format problems; every marker read all of
its cards in full (the one card over 2,000 lines in parts) and opened no other file, no key and no web
page (counted from the marker transcripts).

## Results by stratum (clear-NDE videos outside the deleted channel)

"Wrong link" = W1 + W2 + W6 as fixed in §3 before sampling. Intervals are Wilson 95%.

| Stratum | Population | Marked | Wrong link | Rate (95%) | Unresolved | Bar (≤ 2%, upper ≤ 6%) |
|---|---|---|---|---|---|---|
| A. Profile video list | 4,237 | 60 | 6 | 10.0% (4.7 to 20.1%) | 3 | not met |
| B. Exact name | 84 | 40 | 2 | 5.0% (1.4 to 16.5%) | 0 | not met |
| C. Named, no profile (census) | 13 | 13 | 1 | 1 of 13 (exact) | 0 | not met |
| E. Automatic profile merges | 149 | 40 | 0 | 0% (0 to 8.8%) | 1 | not met (sample too small to pass) |
| A + B + C weighted (Kish n = 62.7) | | | | 9.9% (4.7 to 19.8%) | | |

**Stop rule (§3): triggered.** Stratum A has 6 wrong links in 60; the limit was 3.

## What the errors are (A, B, C: 113 items)

| Error type | A | B | C |
|---|---|---|---|
| W1 / W6 linked person is not the main experiencer | 4 | 1 | 0 |
| W2 a reading or retelling linked as the person's own | 4 | 2 | 1 |
| W3 two or more experiencers in the video | 6 | 2 | 0 |
| W4 story conflicts with the person's other tellings | 3 | 1 | 0 |
| W5 the NDE is mentioned but not told | 2 | 3 | 1 |

(One item can carry several types.)

My reading of the marker's reasons for stratum A's 6 wrong links (not blind; to be checked against your
marks):

- **3 are the wrong person:** a narrator reads accounts by other people; the host of a compilation is
  linked instead of the people who speak; an interviewee relays her father's NDE and only mentions a
  brief one of her own. **Wrong person in A: 3 of 60, 5.0% (1.7 to 13.7%).**
- **2 are the right person, but the account is read aloud by a narrator** (a written first-person
  account).
- **1 is the right person in a compilation of many speakers.** The marker answered "no" to "is the main
  experiencer the linked person?" because no one is the main experiencer. This is a weakness of the
  question's wording, not a wrong link.

So most of what fails is the **kind of telling** (readings, panels, compilations, mentions), which the
plan already labels per experiencer (`own` / `retelling` / `reading`, several experiencers per video),
rather than the **person**.

Signs of wrong videos elsewhere in profile lists: in about 5 of the 75 A and B items that showed other
tellings, the marker noted that one or more of the person's *other* tellings looked like a different
person. The audit did not measure this; the plan's within-person compare (§4.1) checks every one.

## Unnamed videos (D, 988; 40 marked)

| Finding | Count | Rate (95%) |
|---|---|---|
| A narrated reading of a written account | 11 | 27.5% (16.1 to 42.8%) |
| Not an own telling at all (reading, retelling or no NDE) | 13 | 32.5% (20.1 to 48.0%) |
| The video gives the experiencer's name | 23 | (said 9, description 9, title 5) |
| M1: that full name already belongs to an existing person (exact match) | 9 | 22.5% (12.3 to 37.5%) |
| First name only, not checkable by code | 12 | |
| M2: several experiencers | 1 | 2.5% |

M1 is an exact normalised full-name match against profile names and named keys. A match may still be a
different person with the same name; the pipeline checks each one by content.

## Merges (E)

39 of 40 judged the same person, 1 can't tell, 0 wrong (upper bound 8.8%).

## Your blind marks (39 items, marked 2026-12-10)

You marked 38 of 39 items; one video is no longer on YouTube, so it was left unmarked. The 39 items
were 12 in A, 7 in B, 3 in C, 7 in D and 10 in E. You marked from the shortened cards and the videos
themselves; the AI marker read the full transcripts. Two typed answers were mapped to allowed values:
one "yes, with challenges" to `yes`, and one "partial_conflict", whose note says one person had two
NDEs, to `other_nde_same_person`.

**Agreement on the error flag** (wrong link, or several experiencers on an unnamed card), n = 38:

| Both error | Both fine | AI only | You only | Agreement | Cohen's kappa | Gwet's AC1 | Positive / negative agreement |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 2 | 34 | 1 | 1 | 94.7% | 0.64 | 0.94 | 0.67 / 0.97 |

**Agreement by question:** Q1 21 of 28, Q2 21 of 21, Q3 11 of 13, Q5 9 of 10. On the 7 unnamed cards
you and the AI agreed on whether a name is given for 6; the seventh is a compilation, which you both
marked as several experiencers (you listed its names, the AI gave none).

What the differences show:

- **Q1 `two_plus` was read two ways.** In 5 of the 7 Q1 differences you chose `two_plus` for one person
  telling two or more of their own NDEs. The sheet meant two or more people. The other 2 are a narrated
  reading of two people's accounts (AI `reading`, you `two_plus`) and a two-speaker panel (AI
  `two_plus`, you `one`). Neither reading changes the
  error flag for linked videos. The final audit's sheet must split the two.
- **The one AI-only error** is a narrated reading (W2) that you marked as the linked person's telling.
  Since readings now count as witnesses, the final audit splits "wrong person" from "reading" (decision 3),
  and this item is then not a wrong person.
- **The one you-only error** is a merge (W7). You found that one profile's only telling is a clip of a
  different person, which the summaries did not show. The AI marked the pair the same person.
- **Notes found one more wrong link the questions did not ask about:** in a merge you judged correct,
  one telling under one profile is the host's own NDE, not the guest's. Telling-level checks inside
  merged profiles belong in the pipeline's cluster check, not only the merge question.

E (merges) on your 10: 1 wrong (W7). With the AI's 0 of 40, the evidence for merges is no longer zero
errors; the final audit should re-check merged profiles telling by telling.

## Limits

- One AI marker; your 20% gives the agreement figures above, with kappa unstable at 3 errors in 38.
- You and the AI saw different material (videos versus full transcripts).
- The marker could see an unnamed card was unnamed (stated in §3).
- Q2 ("is the main experiencer the linked person?") reads badly for compilations and panels.
