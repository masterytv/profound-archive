# Audit question sheet (audit-v1)

You are checking existing links between YouTube videos and the people who tell a near-death
experience (NDE) in them. Each card is one item. Answer only from what the card shows. Do not look
anything up and do not open any other file.

Every card says which questions apply to it.

## Video cards (one video, and the person it is linked to)

**Q1. Who tells an NDE as their own in this video?**
- `one`: one person tells their own NDE.
- `two_plus`: two or more people each tell their own NDE.
- `retelling`: nobody tells their own; someone retells another person's NDE (host, relative, friend).
- `reading`: a written account is read aloud by someone else.
- `not_nde`: there is no NDE telling here.
- `cant_tell`.

**Q2. Is the main experiencer the linked person?** (only when the card names a linked person)
- `yes` / `no` / `cant_tell`.
- `q2_evidence`: what you used, any of `name_said` (the name is said in the video), `title`,
  `description`, `story` (the story matches the other tellings).

**Q3. Does the story fit the linked person's other tellings?** (only when the card shows some)
- `same_nde`: the same experience.
- `other_nde_same_person`: a different experience, but the speaker says they had more than one.
- `conflicts`: it looks like a different person (different facts that cannot both be true of one
  person, such as sex, the year or age of the event that cannot fit, or a different cause).
- `cant_tell`.

**Q4. Does anything in the video name this experiencer?** (unnamed video cards only)
- `q4_name`: the name as given, or `null` if none.
- `q4_where`: `said` (in the transcript), `title`, `description`, or `null`.

## Profile pair cards (two profiles that were merged into one person)

**Q5. Are the two profiles the same person?**
- `yes` / `no` / `cant_tell`. Compare names and the stories in the summaries.

## Answer format

One JSON object per item, one per line:

```
{"item": "i1a2b3c4d", "q1": "one", "q2": "yes", "q2_evidence": ["name_said", "title"], "q3": "same_nde", "q4_name": null, "q4_where": null, "q5": null, "note": "one short sentence"}
```

Use `null` for a question that does not apply. Keep `note` to one short sentence giving the reason
for any `no`, `conflicts`, `two_plus`, `retelling`, `reading`, `not_nde` or `cant_tell`. Do not copy
long passages of the transcript into the note.
