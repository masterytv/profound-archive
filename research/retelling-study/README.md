# Retelling Study: how near-death accounts change when the same person tells them again

Status: **PLAN, not yet run** (drafted 2026-12-07). Nothing in this folder is a result yet.

This is a one-off research study for the book *Three Thousand Witnesses*. Many experiencers in the
Project Profound archive have told their near-death experience (NDE) on camera more than once,
sometimes over ten years or more. The study compares those tellings and reports what stays the same,
what changes, and what predicts the changes.

The study runs once, against a frozen snapshot of the database. It is checked by hand, written up
for the book, and later published on the site under `/research/methodology`. It is **not
peer-reviewed**, and every published figure says so. What it offers instead is full transparency:
the frozen list of videos, the versioned prompts, the code, every raw model answer, the
hand-checking marks, and the accuracy figures that come from them.

## Files

| File | What it is |
|---|---|
| [`PROTOCOL.md`](PROTOCOL.md) | The full plan: question, snapshot, cohort rules, coding scheme, pipeline, hand checks, analysis, budget, publication |
| [`PREREGISTRATION.md`](PREREGISTRATION.md) | The predictions, and what would count against them. Written **before** any data is coded, and frozen by a git commit |
| [`REFERENCES.md`](REFERENCES.md) | The literature the design rests on, each source checked against its publisher, PubMed or Crossref record |
| [`REVIEW-LOG.md`](REVIEW-LOG.md) | The independent reviews of the plan (Gemini, ChatGPT), what was checked, and what was adopted or rejected |
| `results/` | Created after the run: the report, tables, accuracy figures and the snapshot manifest |

## One-paragraph summary

At a fixed cutoff, the database is frozen. A person qualifies if they have at least two distinct
tellings of the same NDE in English. An AI pipeline splits each transcript into the experiencer's
speech and the interviewer's speech. It separates the NDE itself from the medical backstory (the
accident, the surgery, the hospital), and pulls out each detail with a verbatim quote that code
checks against the transcript. Then it lines up each detail across tellings using the published
AI-CONS categories (Wardell et al., 2025): consistent, similar, contradictory, omitted, new and
other. The owner hand-checks a random sample blind, and checks **every** contradiction the AI
reports. The medical backstory is the built-in comparison: it is the same person, interview and
rehearsal history, but an ordinary memory. The headline question is whether the NDE part of the
story is more or less stable than the ordinary part of the same story.

## What this study will not claim

- It does not test whether NDEs are real, or whether anything seen during one was accurate.
- It does not score any individual's honesty, credibility or authenticity, and no per-person
  score is published.
- Stability does not prove truth: a rehearsed or mistaken story can also be stable. Change does
  not prove invention: true memories change when retold. See `PROTOCOL.md` §2.
