# Retelling Study: review log

On 2026-12-07 the first plan went to two independent AI reviewers, Gemini and ChatGPT. Each got
the same prompt and returned structured findings. Every claim that could be tested was then checked
against the database or the cited source before deciding. This file records what was adopted and
why, so a reader can see how the design was arrived at.

## Checks run on the reviewers' claims

| Claim | Check | Result |
|---|---|---|
| The AI-generated NDE Scale score depends on transcript length | Correlation within each person between score and log word count, across all NDE videos | Partly confirmed: r = 0.20 within a person. The score is now used only with a length control, and renamed (PROTOCOL §9) |
| Estimating minutes from word count misplaces videos | Compared against 1,591 videos with a real recorded duration | Confirmed: median 158 words a minute (middle 80%: 130–189); 12% of videos land on the wrong side of the 15- or 60-minute cutoffs. Length is now a continuous word count |
| The person count is inconsistent | Recounted with the current counting code | Reconciled 2026-12-07 (read-only SQL): both figures come from the same person map. 3,559 people is every mapped NDE video (6,054). 3,229 is `job3/book-rollup.ts`, which leaves out the deleted YouTube channel "Life After Life NDE" (531 videos); 330 people appear only in that channel. No error in either count. The book's 3,229 stands |
| van Lommel 2001 doesn't say "almost exactly" (ChatGPT) | Read the paper's text | Rejected. It says so for both the 2-year and 8-year follow-ups, without any measurement behind it |
| Hirst 2015 doesn't show stabilisation after year 1 (both reviewers) | Read the abstract | Rejected as stated: the abstract says forgetting "leveled off". Kept the reviewers' caution that it isn't a universal rule |
| Inconsistency is only a weak predictor (as the first plan said) | Stanley & Benjamin 2016 (cited by ChatGPT) | Adopted as a correction: inconsistency did predict lower accuracy in their experiments, and details added later were less accurate than consistent ones. The plan now presents both sides |
| Citations | Each checked against Crossref, PubMed or the publisher | ChatGPT's were accurate, apart from two wrong years. Two of Gemini's were unusable: "Brewer, Potter, Lusty & Nicholson 1999" mixes up the real authors, and "Granhag, Strömwall & Jonsson 2006, Psychology, Crime & Law" does not exist (the real paper is 2003, in the Journal of Applied Social Psychology) |

## Decisions

| Suggestion | Source | Decision | Where |
|---|---|---|---|
| Adopt the published AI-CONS scoring method (Wardell et al. 2025) instead of inventing a scheme | ChatGPT | **Adopted** | PROTOCOL §6 |
| Mark who said each detail, and whether it came after a question | Both | **Adopted**, inferred from the text (no audio is stored) | §6c, §7 |
| Call the AI-generated scale total a transcript score, not an NDE Scale score | ChatGPT | **Adopted** | §9 |
| Write predictions and falsifiers down before coding | Both | **Adopted** | PREREGISTRATION.md |
| Drop "how true memories are retold" as the framing | Both | **Adopted** | README, §1, §2 |
| Treat the sample as practised public tellers and measure rehearsal | Both | **Adopted**: cap per person, `SET_PIECE`, rehearsal split | §5, §6e, PREREGISTRATION |
| Add a baseline | Both | **Adapted**: the same person's medical backstory as the built-in comparison, plus Wardell's published figures as a reference. A new matched control set or a set of known fabricated stories was judged too costly for a one-off study | §6b, §9 |
| Separate meaning and interpretation from the details of the experience | ChatGPT | **Adopted** | §6e |
| One ID per NDE event; recording date separate from upload date; English first; channel and interviewer as factors | Both | **Adopted** | §4, §7 |
| Find duplicate recordings by comparing transcript text | Both | **Adopted** (audio fingerprinting rejected: no audio is stored) | §4 |
| Measure agreement on matching details and on labels separately | Both | **Adopted** | §8 |
| A pilot of 30–40 people instead of 20 | ChatGPT | **Adopted**: 36 | §8a |
| Two independent human coders | Both | **Partly adopted**: the owner checks blind, and a second checker on 20% is recommended but optional. The report states which was done | §8a |
| Freeze a snapshot because the database grows daily | Owner | **Adopted** | §3 |
| The "three thousand witnesses" title implies independent confirmation | ChatGPT | **Noted for the book**: it works as a literary image, not a statistical claim. An editorial decision for the owner | — |
| Audio-based speaker separation | ChatGPT | **Rejected**: the database holds captions, not audio | — |

## The prompt the reviewers received

The prompt was the full first plan (database counts, literature summary, coding scheme and steps)
plus a fixed output format. Each finding had to give a category, the claim, why it matters,
evidence (or "reasoning only"), how to check it, a suggested fix, the cost to adopt it, and the
reviewer's confidence. Unverified citations had to be labelled.
