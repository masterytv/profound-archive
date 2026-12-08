# Using the research data on the website: plan

Status: **draft for the owner, 2026-12-08.** Nothing here is built. Each step needs the owner's go-ahead.
Every new table is a migration on the database staging and production share, so the owner applies it.

## The idea in one paragraph

The book tally (`bt_*` tables) and the Retelling Study (`rt_*` tables) already live in the same
Supabase database as the website. They hold paid-for work: one record per person, which videos are the
same recording, where in each video the experience is told, and coded answers with exact quotes.
The website reads none of it yet. This plan adds a thin **publish layer**: a few website tables,
refreshed from the research tables on purpose, which the site reads. The research tables stay frozen
and append-only, so the book's numbers stay reproducible. The website gets one clean, current answer
per video and per person.

## What exists today (checked 2026-12-08)

| Data | Where | State |
|---|---|---|
| People and merges | `bt_person_links`, `bt_person_canonical`, `bt_effective_person_map`, merge decisions | 3,229 people after 153 Sonnet-checked merges and one owner merge. The Next coding pass tab in the book lists more duplicate keys, not yet merged |
| Coded answers (v1) | `bt_coded_answers`, `bt_final_stances` | 89 items and facts, quotes checked word for word by code |
| Coded answers (v2) | `bt_coded_answers_v2` | 9 questions coded Dec 7 (run cost $7.44); not yet tallied |
| Frozen video set | `rt_snapshot` | 5,523 videos, transcript hashes |
| Same-recording groups | S1 output (`rt_runs` rt-s1-20261207, files under `scripts/retelling-study/out/`) | Calibrated duplicate rule (PROTOCOL §13) |
| Parts of each video | `rt_segments` | S2 pilot under way; full run later |
| Website video and person tables | `nde_vids`, `experiencer_profiles`, `nde_chatbot_chunks`, `nde_punctuated_embeddings`, `nde_questions`, `nde_analysis` | What the site reads now |

Not checked yet: how the site's own experiencer profiles map to the tally's person keys
(`profile:<n>` keys look like `experiencer_profiles` ids, but this needs confirming), and the full
path a new video takes through import.

## Ground rules

1. **The research tables never change for the website.** The publish step only reads them.
2. **No per-person results from the Retelling Study on the site.** Only totals (PROTOCOL §11). No
   consistency or "accuracy" score for anyone, ever, and none of the words §11 rules out.
3. **Quotes first, codes second.** Where the site shows a coded answer, it shows the person's own
   quote with a link to the minute, and labels the code as machine-coded. Some codes are loose (for
   example Q59 "Stayed themselves": 18 of 40 sampled rows were wrong).
4. **Book text stays out.** The website gets data about public videos, never the book's prose.
5. **Staging first.** Every site feature is tested on staging; promotion to main is the owner's PR.

## Step 1: publish tables (small)

One migration (owner applies it) and one refresh script that only reads research tables.

| Table | One row per | Holds |
|---|---|---|
| `pub_people` | person | display name, the site's profile id, list of video ids, chosen "main" video |
| `pub_video_groups` | video | the recording group it belongs to (same recording re-uploaded or cut down) and the group's kept video |
| `pub_video_parts` | part of a video | speaker (experiencer, interviewer, other), part type (experience, backstory, after, other), start and end time |
| `pub_answers` | person × question | answer code, quote, video id, timestamp, codebook version, "machine-coded" flag |
| `pub_refresh_log` | refresh | which research runs fed it, row counts, when |

Refresh is a script run on purpose (not a trigger), after a research run is checked. It writes a
whole new version and switches over, so the site never sees half a refresh.

Before building: fold in the duplicate keys already listed in the book's Next coding pass tab
(rows 4, 5, 7–12), so the first publish does not show known duplicate people.

## Step 2: website features (medium, each separate)

In the order I'd do them, easiest and most visible first:

1. **One page per person.** Experiencer pages read `pub_people`, so a person with three profiles and
   five uploads gets one page listing every telling. Duplicate uploads collapse under the kept video.
2. **Jump to the experience.** Video pages read `pub_video_parts` and show "the experience starts
   at 12:40", with the backstory and after parts marked.
3. **Search and chatbot on the experiencer's own words.** Rebuild `nde_chatbot_chunks` and the
   embeddings from experiencer speech in the experience part only, leaving out host chatter, intros
   and sponsor reads. Probably the biggest quality gain, and the biggest of these four jobs. Needs an
   embedding cost estimate before it runs.
4. **Browse by question.** "People who met a deceased relative", "people who were told it wasn't
   their time": lists built from `pub_answers`, each entry with its quote and minute link.

## Step 3: import changes (largest)

So the site stays current, new videos go through the same steps when they arrive:

1. **Transcript check.** Reject or flag a transcript that is a dubbed language instead of the
   original (41 Arabic dubs were found on Nov 20; Spanish, Portuguese and Hindi not yet checked).
2. **Person match.** Match the speaker to an existing person, or create one (the book tally's Job 1).
3. **Same-recording check.** The S1 duplicate rule against existing videos (code only, no cost).
4. **Parts.** S2 on the new video (Haiku; about half a cent per video, from the pilot's real cost).
5. **Coding.** The book's codebook on the new video (Dec 7's v2 run was about $0.0013 per video).
6. **Publish.** Add the results to the publish tables.

This turns the research scripts from one-off batch runs into a step that runs on every new video, with
its own spend cap and a daily report. It should wait until steps 1 and 2 have shown the data is useful
on the site.

## What does not change

- The Retelling Study finishes exactly as preregistered. Its outputs are stored by video id, so they
  can be published afterward without re-running anything.
- The book keeps reading the research tables and the frozen snapshot, not the publish tables.

## Decisions for the owner

1. Go ahead with step 1 (publish tables), and when: now, or after the Retelling Study's full run.
2. Which step 2 feature first. My suggestion: one page per person, then jump to the experience.
3. Whether coded answers appear on the site at all (step 2.4), or only quotes found through search.
4. Whether to merge the known duplicate keys from the Next coding pass tab before the first publish.
