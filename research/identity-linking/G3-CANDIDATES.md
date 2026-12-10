# G3: free candidate search and first miss estimate (2026-12-10)

Status: **done.** Free part merged in PR 131. The summary embedding ran after your yes (cap $0.10) at
**$0.0233**; results in the section "Summary embedding" below. Aggregate figures only. Every pair, neighbour list, vector and the full
`report.json` stay in the gitignored `scripts/identity-linking/out/g3/`.

Code: `scripts/identity-linking/candidates/` (`fetch.py` reads, `build.py` builds, `embed_estimate.py`
counts tokens for free, `embed.py` is the paid step and refuses to run without `--yes` and a cap).
Tests: `python3 -m unittest discover -s scripts/identity-linking/candidates -p "*_test.py"` (15 pass).

## What ran

- **Read only:** PostgREST GETs into a local cache: 5,940 in-scope clear-NDE videos with their
  transcripts (186.6M characters), the version-0 person map, profiles, the merge candidates with their
  decisions and verdicts, and the self-introduced names.
- **Units:** at this gate a telling is a video. Readings and speakers come from the fingerprint pass.
- **Version-0 persons:** 3,039 linked persons. The 616 unlinked tellings each count as their own person, so
  3,655 in all; 692 have 2 or more in-scope tellings.
- **Name status** (`experiencerFullName` with titles stripped; "null", "Unknown" and similar count as
  no name):

  | Name status | Tellings |
  |---|---|
  | full name | 4,496 |
  | first name only | 807 |
  | no name | 637 |

  The plan's §0 counts (5,016 / 883 / 656) included the deleted channel.

**Name rules:** ported line by line from `book-tally/lib/names.ts`, with the same `nicknames.json`.
Checked against the TypeScript original on 3,230 real names and 4,257 pairs: 0 differences in parsing,
in the rule that fires, in Jaro-Winkler and in the canonical first name. The added cross-family rule
now pairs Roberta Smith with Bob Smith; `names.ts` does not.

**Duplicate rule:** the Retelling Study's rule, ported to Python:
- skip the first 500 words;
- difflib blocks of at least 5 words cover at least 27% of the shorter transcript;
- one run of at least 50 words.

Checked against the study's 13 synthetic rule fixtures: identical coverage, longest run and verdict.

## Candidate sources

| Source (PLAN §4) | Pairs | Note |
|---|---|---|
| 1. Within-person (each telling's most similar other telling of the same person) | 2,055 | Plan estimate 3,200–3,800. The plan counted one per telling; mutual nearest pairs collapse to one pair. |
| 2. Full-name rules (`names.ts` + cross-family) | 676 person pairs | last + first similar 573, first + last similar 100, cross-family 11 (9 of them found only by the new rule) |
| 2. First-name-only tellings × every compatible person | 13,362 | 832 tellings; median 10 compatible persons each (90th percentile 43, max 66). Ranked by summary similarity: top 1 767, top 3 2,142, top 5 3,341, top 10 5,790 pairs |
| 3. Metadata | 8,913 rule hits | same channel and a shared name token 3,192; same channel and 2+ rare title words 55; description names a person 3,325 (71 people named in more than 20 descriptions, hosts mostly, left out); video id in another description 2,341 |
| 3. Titles that announce a retelling | 8 videos | flagged for the speaker step |
| 4. Open `bt_merge_candidates` | 186 pairs | 318 open; 132 have no in-scope video on one side; 16 are already one person today |
| 5. Re-uploads (duplicate rule) | 913 pairs | see below |
| 6. TF-IDF, 20 neighbours, at most 2 per person | 84,391 | over `analysis_nde_summary` |
| **Union of the free sources** | **101,066 pairs** | 97,620 cross-person, 3,446 within-person |
| 7 (early). Summary embedding, 20 neighbours, at most 2 per person (after your yes) | 103,739 | union with the free sources: 190,920 pairs |

## Finding: re-uploads that sit under two persons today

- **Funnel:**
  - 5,726 transcripts are long enough to check (214 are under 550 words);
  - a sampled 8-word index gives 77,855 pairs;
  - 9,970 pass the study's pre-filter;
  - 925 can still reach 27% coverage;
  - **913 meet the rule.** They form 505 groups covering 1,272 videos.
- **Same person or not:**
  - 398 of the 913 pairs are the same version-0 person, as expected;
  - **515 are two different persons** (453 distinct person pairs; 227 of them on the same channel).
  - Their median coverage is 0.94, about the same as the same-person pairs (0.95). So most look like one
    recording filed under two persons, and version 0 would then count some people twice.
- **Key types of the 515:**

  | Persons | Pairs |
  |---|---|
  | profile–profile | 186 |
  | unnamed–profile | 168 |
  | unnamed–unnamed | 86 |
  | other | 75 |

- **Large groups:** the largest group has 30 videos from 26 persons on 8 channels. That shape suggests a
  compilation or a shared segment, not a re-upload.
- **Not verified.** The rule was calibrated on same-person pairs only, so, as the plan says, every
  cross-person re-upload goes to the AI marker before it counts.
- **Retelling Study:** among persons with 2 or more tellings of at least 1,000 words in its S0 snapshot
  (683, a superset of the frozen 618), 58 person pairs are joined by such a re-upload. **This could change
  the frozen cohort** (one person counted as two) once checked. Not verified; reported as the rules ask.

## Miss estimate on the free TF-IDF neighbours (before any spend)

These figures are counted in missed persons: a telling with no same-person telling among its k neighbours
(either direction) would become one extra person.

**Anchor test, names held out.** Every capitalised word that is a known name is removed from every summary,
then neighbours are recomputed.

| Anchors (identity known from a name) | Missed at k = 5 | k = 10 | k = 20 |
|---|---|---|---|
| Full name (title or description names them), 2,605 | 12.5% (11.3–13.8) | 10.4% (9.3–11.7) | 8.9% (7.9–10.1) |
| First name only (agrees with the linked person's name), 158 | 69.0% (61.4–75.7) | 66.5% (58.8–73.3) | 65.2% (57.5–72.2) |
| No name | 1 anchor: not measurable | | |

**First name plus similarity works far better than similarity alone.** For the same 158 first-name anchors,
rank every person whose name is compatible by summary similarity (names hidden). Their own person is found:

| Top 1 | Top 3 | Top 5 | Top 10 |
|---|---|---|---|
| 39.2% | 63.3% | 75.3% | 87.3% (81.3–91.7) |

**Recall on known positives, different channels only** (a same-person telling on another channel among the
k neighbours):

| | k = 5 | k = 10 | k = 20 |
|---|---|---|---|
| Names hidden, full name (2,451) | 89.6% | 91.8% | 92.9% (91.9–93.9) |
| Names hidden, first name only (117) | 24.8% | 26.5% | 26.5% (19.3–35.1) |
| With names, full name | 92.0% | 93.6% | 94.6% |
| With names, first name only | 35.0% | 41.9% | 47.9% |

The no-name stratum has only 7 known positives, so it is not measurable. The names-hidden full-name
stratum is its stand-in.

**In persons**, names hidden, at k = 20: 197 of the 692 persons with 2 or more tellings are not held
together by neighbour links alone. That is 274 extra persons if nothing else joined them. Name rules,
metadata and the later embedding shortlist are meant to close this gap. Some splits may be different NDEs
of one person, or version-0 link errors.

**Possible lead, not verified.** First-name tellings sit mostly in the 216 one-word-name profiles, and their
summaries rarely resemble the person's other tellings. That fits shorter, different content, and it also
fits one-word profiles that hold more than one person. The final audit should sample them.

## Summary embedding (paid, $0.0233, run 2026-12-10 after your yes)

- **Input:** the names-hidden summaries, 5,938 texts (2 tellings have no summary).
- **Run:** `text-embedding-3-small` through `IL_EMBED_MODEL`, in 24 requests.
- **Size and cost:** 1,165,088 tokens, exactly the free count; no retries. Vectors are in the gitignored
  `out/g3/embed/`.
- **Method:** the anchor test and the recall test were repeated on the embedding neighbours (at most 2 per
  person), and on the union of embedding and TF-IDF neighbours (a pair counts when it is in the top k of
  either list).

**Anchor test, names hidden, missed:**

| | k = 5 | k = 10 | k = 20 |
|---|---|---|---|
| Full name, TF-IDF | 12.5% | 10.4% | 8.9% (7.9–10.1) |
| Full name, embedding | 16.8% | 14.7% | 12.1% (10.9–13.4) |
| Full name, union | 9.8% | 8.2% | **6.9%** (6.0–7.9) |
| First name only, TF-IDF | 69.0% | 66.5% | 65.2% |
| First name only, embedding | 69.6% | 65.2% | 63.9% |
| First name only, union | 63.9% | 61.4% | 61.4% (53.6–68.6) |

**Recall on known positives, different channels, names hidden:**

| | k = 5 | k = 10 | k = 20 |
|---|---|---|---|
| Full name, TF-IDF | 89.6% | 91.8% | 92.9% |
| Full name, embedding | 85.8% | 87.8% | 90.0% |
| Full name, union | 92.0% | 93.5% | 94.7% (93.7–95.5) |
| First name only, any method | 23.9–26.5% | 24.8–26.5% | 26.5% |

**Persons left split at k = 20** (of 692 with 2 or more tellings):

| Neighbours | Persons split | Extra persons |
|---|---|---|
| TF-IDF | 197 | 274 |
| Embedding | 250 | 344 |
| Union | 156 | 218 |

**First name + similarity rank (158 first-name anchors):** the embedding finds the right person in the
top 5 for 73.4% and the top 10 for 89.2% (TF-IDF: 75.3% and 87.3%). No real difference between the two.

**Reading:**
- On these generic summaries, a general-purpose embedding is a little *worse* than TF-IDF, which rewards
  rare words.
- The two together are better than either: at k = 10 the union misses fewer full-name anchors (8.2%)
  than TF-IDF at k = 20 (8.9%), for about the same number of pairs (union k = 10: 32,183 neighbour pairs
  of uncertain tellings; TF-IDF k = 20: 33,603).
- For first-name tellings neither similarity list helps. The first name with similarity ranking does
  (about 87–89% within the top 10 compatible persons).
- This supports the plan's choice to embed an *identity card* (hard facts and distinctive details, common
  NDE features left out) at G6 rather than the summaries. Whether it does better is measured at G6 with
  the same tests.

## What this means for the paid compare (an early look, not the G8 number)

- **Uncertain tellings:** 1,927 (first name only, no name, or full name but not linked).
- **Against their k TF-IDF neighbours:**

  | k | Pairs |
  |---|---|
  | 5 | 8,381 |
  | 10 | 16,697 |
  | 20 | 33,603 |

- **Cross-person rule pairs from today's free sources:** 19,447, mostly first-name pairs with every
  compatible person.
- **Plan estimate:** 4,500 to 7,000 compare pairs.
  - Taken at face value, these free lists are several times that.
  - Two levers are already measured: first names limited to the top m similar compatible persons (top 5:
    3,341 pairs at 75% recall); and the metadata rules tightened.
- **The real shortlist** is the identity-card embedding after the fingerprint pass (§4 item 7). The pair
  count and k are set at the candidate gate after G6, from its recall curve and the spend rule, as the plan
  says.

## Not done at this gate

- **Free blocking:** it needs stated gender, birth year and self-stated full names with verified quotes.
  Those come from the fingerprint pass, and no such fields exist in the database.
- **Capture-recapture:** secondary, after the fingerprints (PLAN §4).
- **Story representatives (§6):** not formed yet, so within-person pairs are nearest-telling pairs only.
- **Re-upload method:** it differs from the plan's wording. Instead of MinHash it uses a sampled 8-word
  index (every 8-word sequence whose hash is 0 mod 8), the study's own lossless pre-filter, and a lossless
  coverage bound. The index can miss a pair only when none of its 43+ consecutive shared 8-word sequences is
  sampled (about 0.3% for a pair at the 50-word minimum; near zero at 27% coverage). Both later filters are
  lossless; the coverage bound is checked by a unit test against the exact rule.
- **`il_candidates`:** nothing written to the database.

## Cost

| | USD |
|---|---|
| G3 free steps | 0.00 |
| G3 summary embedding, estimated / worst case / cap | 0.023 / 0.026 / 0.10 |
| G3 summary embedding, **actual** (1,165,088 tokens × $0.02 per million, list price) | **0.0233** |
| **Spent on this project so far** | **0.0233 of 40** |

**Spend rule:**
- inputs: spent $0.02; in flight $0; expected remaining about $34 (PLAN §10, top of range); reserve $2;
- total about $36.0, at most $40: passes.

The actual figure is the tokens the API reported times the published list price. OpenAI's usage page is
the final word.
