# Book-tally codebook, v2 (supplement)

Status: **approved by the owner on 2026-12-07.** The machine-readable copy the coding uses is
`codebook-v2.json`. Any change makes a new version (v3), never an edit to v2. Codebook v1
(`codebook-v1.md`) stays exactly as approved on 2026-11-18.

v2 is a small supplement: nine new questions put to the same NDE videos. It does not repeat any of
v1's 89 items or facts, and it has no facts section of its own (the facts list is empty). It is coded by
the same pipeline as v1, with its own prompt (`prompts/codebook-v2.md`) and its own results table, so
v1's numbers and files are never touched.

## How every question is coded

For each video and each question, the reader (Haiku) answers in this order:

1. **Addressed?** Does the experiencer speak to this question in this account? *Yes* needs a quote
   copied word for word from the transcript. Code checks every quote. *No* (not addressed) needs
   no quote. Silence never counts as an answer.
2. **The answer.** What it looks like depends on the question's type:
   - **Yes/no**: *yes*, *no* or *mixed*, with a quote. "Yes means" below says exactly what *yes*
     stands for.
   - **Multiple choice**: one or more answers from the question's list, each with its own quote, up
     to the limit shown for that question ("up to 3", and so on). *Other* (with a quote and a few
     words) catches anything not on the list.
   - **Single choice**: a multiple-choice question whose limit is one answer, so the reader picks the
     single best-supported answer per video. *Other* is still available. A person with several videos
     can still end up with more than one answer, because answers are combined per person.
3. **People, not videos.** Answers are combined per person across all their videos, as in v1.
   Where one person can give several answers, **the shares add up to more than 100%**. Each share
   reads "X% of those who addressed it mention this".

**What counts as an answer.** An answer counts when it is what the experiencer experienced, or
learned from their NDE, either during it or afterward through the understanding or connection it gave
them. It does not matter when in the account they say it. These don't count:
- beliefs they say they held only before the NDE (for example "I was raised Catholic");
- things that only an interviewer or host says;
- other people's accounts.

**Which videos.** The same NDE videos as v1, except those from the channel "Life After Life NDE"
(deleted from YouTube), so v2 covers the book's videos only. Two follow-up questions are coded
only on the videos where v1 found the topic addressed: n4a and n4b on the videos where v1's Q22
or Q23 (suicide) was addressed.

## The 9 questions


### N1. Who met them on the other side?

Type: **MC, up to 4**.

Coding note: Count only beings the experiencer met on the other side during the NDE. Do NOT count people at the bedside or anyone in this world; a doctor, nurse or relative at the bedside is not an answer.

| Code | Answer |
|---|---|
| `deceased_loved_one` | A deceased relative or friend |
| `pet_animal` | A pet or animal they knew |
| `jesus` | Jesus |
| `god` | God (named, or felt as God) |
| `angel` | An angel |
| `other_religious_figure` | Another religious or spiritual figure (Mary, a saint, Buddha, Krishna, a prophet) |
| `unnamed_light_being` | A being of light they did not name |
| `unknown_guide` | A guide or helper they did not know |
| `presence_unseen` | A presence felt but not seen |
| `no_one` | No one; they were alone |
| `other` | Anything not on the list (with a quote and a few words) |

### N2A. Did they see or hear something while out of the body that was later confirmed by someone else?

Type: **Y/N**.

| Answer | Means |
|---|---|
| Yes | confirmed by someone else |
| No | they say it was never confirmed, or was shown wrong |
| Mixed | some of it was confirmed and some was not, or it was only partly confirmed |

### N2B. Who or what confirmed it?

Type: **MC, up to 2**.

| Code | Answer |
|---|---|
| `medical_staff` | Medical staff |
| `family_friends` | Family or friends |
| `other_witness` | A stranger or other witness |
| `records_investigation` | Records or a later investigation |
| `other` | Anything not on the list (with a quote and a few words) |

### N3. What did they say about hell?

Type: **MC, up to 2**.

| Code | Answer |
|---|---|
| `saw_hell_themselves` | Saw, or was in, a hellish place themselves |
| `shown_told_exists` | Was shown or told in the NDE that hell exists |
| `shown_told_no_hell` | Was shown or told in the NDE that there is no hell, or that it is a state of mind |
| `own_belief` | Their own belief, not something from the NDE |
| `other` | Anything not on the list (with a quote and a few words) |

### N4A. Does the account say whether suicide is unforgivable, or that God or the other side understands the person's despair?

Type: **Y/N**.

| Answer | Means |
|---|---|
| Yes | understood and forgiven, not unforgivable |
| No | unforgivable |
| Mixed | both, or a qualified answer that is neither |

### N4B. Where does that view come from?

Type: **Single choice**.

| Code | Answer |
|---|---|
| `told_shown` | Told or shown in their NDE |
| `saw_happen` | Saw it happen to someone in their NDE |
| `own_belief` | Their own belief or later conclusion |
| `others_account` | Someone else's account |
| `other` | Anything not on the list (with a quote and a few words) |

### N5. Did they keep their own identity, or lose it in oneness?

Type: **MC, up to 3**.

Coding note: Choose "stayed_themselves" only if they say explicitly that they kept their own identity or sense of self; feeling connected or loved alone does NOT count. Choose "merged_no_self" only if they say explicitly that they had no separate self; connection alone does NOT count. Choose "both" only if they say both: one with everything and still themselves.

| Code | Answer |
|---|---|
| `stayed_themselves` | Stayed themselves |
| `merged_no_self` | Merged into oneness, no separate self |
| `both` | Both at once: one with everything and still themselves |
| `larger_self` | Became a larger, higher self |
| `other` | Anything not on the list (with a quote and a few words) |

### N6. How did the NDE change them afterward?

Type: **MC, up to 3**.

| Code | Answer |
|---|---|
| `lost_fear_death` | Lost their fear of death |
| `values_priorities` | Values or priorities changed |
| `relationships` | Relationships changed or ended |
| `faith_deeper` | New or deeper faith or spirituality |
| `left_religion` | Left organized religion |
| `struggled` | Struggled afterward: depression, isolation, missing the other side |
| `sensitivities` | New sensitivities or abilities (intuition, electrical effects) |
| `work_calling` | Changed their work or calling |
| `health` | Health changes |
| `other` | Anything not on the list (with a quote and a few words) |

### N7. Did they or others get stuck, or not realize they had died?

Type: **MC, up to 2**.

| Code | Answer |
|---|---|
| `did_not_realize` | Did not realize at first that they had died |
| `stuck_themselves` | Got stuck or lingered themselves |
| `saw_stuck_souls` | Saw or met other souls who were stuck |
| `told_about_stuck` | Was told about stuck souls |
| `other` | Anything not on the list (with a quote and a few words) |

### N8. What was the overall emotional tone of the NDE?

Type: **Single choice**.

| Code | Answer |
|---|---|
| `all_positive` | All positive |
| `mostly_positive` | Mostly positive |
| `equally_mixed` | About equally mixed |
| `mostly_negative` | Mostly negative |
| `all_negative` | All negative |
| `other` | Anything not on the list (with a quote and a few words) |

### N9. How old were they at the time of the NDE?

Type: **Single choice**.

Coding note: Answer only when the experiencer says how old they were at the time of the NDE (or gives a clear marker such as "I was seven"). Not stated means not addressed. "Adult" means 20 or older.

| Code | Answer |
|---|---|
| `under_6` | Under 6 |
| `age_6_12` | 6 to 12 |
| `teen` | 13 to 19 |
| `adult` | Adult |
| `other` | Anything not on the list (with a quote and a few words) |

## Decisions recorded (owner, 2026-12-07)

1. v2 is a supplement to v1, not a replacement. It repeats none of v1's items or facts.
2. The nine questions, their wording and their answer lists above are approved.
3. Each multiple-choice question has its own answer limit (shown above); one answer is a single
   choice. v1's limit of three stays the default for any question that does not set its own.
4. n5 is a stricter re-ask of v1 Q59: connection or love alone is not enough for "stayed themselves"
   or for "merged"; the person has to say it.
5. n1 counts only beings met on the other side, never people at the bedside or in this world.
6. n4a and n4b are coded only on videos where v1 found Q22 or Q23 addressed.
7. Videos from the channel "Life After Life NDE" are not coded.
