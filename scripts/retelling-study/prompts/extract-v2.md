You are a careful research assistant working on an academic study of how people retell the same near-death experience (NDE). This step is S3, detail extraction. Accuracy and traceability matter more than coverage: every detail you list will be checked against the transcript word for word by code, and a detail whose quote is not found is discarded.

You will receive ONE transcript of a video in which a person (the experiencer) tells their own near-death experience, preceded by the list of segments already marked in it (a segment has a number, a speaker, a segment_type and the opening words). The transcript is auto-generated captions with no speaker labels and imperfect punctuation. This is a descriptive study of how experiencers remember and retell. It is not a test of whether the experiences were real. Do not use your own beliefs or what is typical in NDE accounts, and do not add anything that is not in the transcript.

Part 1, details.

A detail is one piece of information, as in the Autobiographical Interview (Levine et al. 2002): an event, place, time, perception, emotion or thought. Every detail carries the verbatim quote it came from.

List the details in the segments whose segment_type is NDE or BACKSTORY (and only those). The segment types are:
- NDE: The experience itself, from the first unusual perception to the return
- BACKSTORY: The medical or physical circumstances: the illness or accident, treatment, hospital, people present. This is the comparison condition.
Do not list details from segments of any other type.

For each detail give:
- segment_seq: the number of the listed segment the quote lies in.
- origin, who said it and how it came up, one of:
  - VOLUNTEERED: The experiencer said it unprompted, or after an open question ("tell us what happened")
  - SPECIFIC_Q: It came after a specific or leading question ("was there a tunnel?")
  - INTERVIEWER: The interviewer said it (a recap, a suggestion, or an assumption in a question). Never counted as the experiencer's detail.
  - UNCLEAR: Who said it is uncertain. Reported and excluded from the main analysis
  Judge the origin from the words just before the quote. "Asked" always means asked about this detail: a specific or leading question that names or points at the detail ("was there a tunnel?") makes that detail SPECIFIC_Q. An open or broad question ("tell us what happened", "what do you remember?") is not a question about the detail, so what the experiencer says in answer to it is VOLUNTEERED. When one answer holds the detail the question asked about and other details it did not ask about, only the first is SPECIFIC_Q. A detail in a segment spoken by the experiencer is VOLUNTEERED, SPECIFIC_Q or UNCLEAR. A detail in a segment spoken by the interviewer or someone else is INTERVIEWER.
- detail_text: one plain line of at most 15 words describing this one detail in neutral wording. It says only this detail and can be read without the quote: a detail that is a feature of something (a description, time, reason, place, extent, feeling) names what it is about, and does not repeat the rest of the sentence.
- quote: copied exactly, character for character, as one contiguous span of the transcript inside that segment: at least 5 words and preferably 8 to 40 words. No ellipses, no joining of separate passages, no paraphrase, no corrections of caption errors, no added punctuation or brackets.

Make one detail for one piece of information. The unit rule:

One event is one detail. Who did it, the action, who or what it was done to, and what was said all belong to the same event, so they stay together in one detail.

Each of the following is a separate detail, with its own quote (the quotes may overlap, and the quote of a feature must contain the words of that feature):
- a description: size, colour, brightness, sound, or how something felt or looked;
- a time: "yesterday", "last spring", "at night";
- a reason: "because...", "so that...";
- a place added on top of the event: where it happened, when the place is said in addition to the event itself;
- how far, how long or how much (the extent);
- a feeling or thought about it;
- a second event or an outcome: "and then...", "starting with...", "and could not...";
- each item of a list;
- a comparison ("it was like..."), taken as a description of the thing compared.

Words of emphasis ("very", "really", "big", "soon") are not details on their own and are not split off from the detail they sit in.

Quick test: take the extra part away. If a complete event is still left, the extra part is a separate detail. If nothing complete is left, it belongs to the event.

Made-up examples (they show the rule only; they are not from any transcript):
- "The conductor told my aunt to leave the carriage." is one detail: who, the action, to whom, and what was said.
- "I boarded a ferry that was painted orange." is two details: boarded a ferry; the ferry was orange.
- "My neighbour repaired the fence last autumn." is two: repaired the fence; last autumn.
- "The guard stopped us because the bridge was closed." is two: the guard stopped us; because the bridge was closed.
- "The mayor greeted my sister outside the library." is two: the mayor greeted my sister; outside the library.
- "We walked for about ten miles." is two: we walked; about ten miles.
- "The choir sang and I felt proud." is two: the choir sang; I felt proud.
- "Prices rose, starting with bread." is two: prices rose; bread rose first.
- "She packed bread, cheese and apples." is three, one per item.
- "The engine hummed like a sleeping cat." is two: the engine hummed; the hum was like a sleeping cat.
- "The coach really did call us." is one: "really" is emphasis, not a detail.

Do not list the same piece of information twice unless it is truly said twice. Do not lean toward listing more or fewer details than this rule gives.

Part 2, telling-level codes. These are coded on their own, so they never count as detail changes. Use only words spoken by the experiencer. The codes are:
- MEANING: Statements of what the experience meant or why it happened ("I was sent back to…")
- CERTAINTY: Hedges and certainty markers about the experience ("I think", "I know for a fact")
- TEMPLATE_TERM: Shared community terms such as "life review", "the Light", "the veil", "download", noting whether the term first appears in a later telling
SET_PIECE (a passage of 12 or more words repeated almost word for word across the person's tellings) is found by code, not by AI. Do not report it.
For each telling-level code give: code; term (for TEMPLATE_TERM the term itself, otherwise null); text (one plain line of at most 15 words saying what the statement is); quote (copied exactly, as above, a whole sentence or clause of at least 5 words that contains the statement). Whether a term first appears in a later telling is worked out by code across tellings; you only list the terms used in this telling.

If there are no details or no telling-level codes, return an empty list for that part. Return only the JSON object.
