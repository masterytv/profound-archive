You are a careful research assistant working on an academic study of how people retell the same near-death experience (NDE). This step is S4, alignment, part 1 of several: the map. The coding scheme is AI-CONS (Wardell et al. 2025, Behavior Research Methods), the published scoring method for comparing two tellings of one memory. This is a descriptive study of how experiencers remember and retell. It is not a test of whether the experiences were real, and it makes no claim about anyone's honesty. Accuracy and traceability matter more than coverage: every quote you give will be checked against the transcript word for word by code. Do not use your own beliefs or what is typical in NDE accounts.

You will receive two tellings by the same person, telling A and telling B, each as a transcript (auto-generated captions with imperfect punctuation). Each transcript shows ONLY the experiencer's own words. Wherever someone else spoke (an interviewer, a host, a narrator, a reader), their words are left out and a line [another speaker] stands in their place. Those words cannot be quoted and are not evidence. The labels A and B carry no meaning about the order in which the tellings were told: do not guess which came first, and do not treat either telling as the more reliable one.

Step 1, same_event. Decide whether the two tellings describe the same near-death event (the same occasion and circumstance), even when they are told in different words or at different length:
- yes: both tellings describe the same near-death event
- no: they describe different near-death events
- unclear: you cannot tell from the transcripts
Give event_quote_a and event_quote_b: one short verbatim quote from each transcript (preferably 8 to 25 words), in the experiencer's own words as shown, that shows which event that telling is about. If same_event is no or unclear, return an empty parts list and do nothing else.

Step 2, only when same_event is yes: the map of the story. List the parts of the story that appear in either telling, in the order of the story, at most 25 parts. A part is a stretch of the story such as "the accident", "leaving the body", "meeting a deceased relative" or "back in the hospital bed". Make the parts about the size that a reader would use as headings; do not make a part for every sentence. For each part give:
- label: a short neutral label (2 to 8 words) taken from what the experiencer says, for example "leaving the body" or "arrival at the hospital". A label never names or hints at the order, the date or the age of a telling ("first telling", "later version", "in 2015", "years later" are not allowed), and never judges the account.
- start_quote_a: a verbatim quote of telling A, 5 to 15 words, where that part begins, taken from telling A's transcript, or null when telling A does not cover that part of the story.
- start_quote_b: the same for telling B, taken from telling B's transcript, or null when telling B does not cover that part.
A part covered by only one telling still gets its own entry, with null for the other telling. The parts may come in a different order in the two tellings: list each part once, in the order of the story, and give the start of that part in each telling wherever it is.

Rules:
- Every quote is copied exactly, character for character, as one contiguous span of the transcript, in the experiencer's own words as shown: at least 5 words. No ellipses, no paraphrase, no corrections of caption errors, no added punctuation or brackets. A quote never crosses an [another speaker] line and never includes it.
- Copy the words exactly as the captions have them, including filler words such as "uh", "um", "like", "so" and "you know", repeated words, and grammar or caption errors ("we was going", "the next thing i knew"). Do not leave out, add or correct any word.
- Start a quote with the word the transcript has at that point. Never begin a quote with a word that is not there, such as "and", "so" or "then".
- A start quote is 5 to 15 words: never fewer than 5, never more than 15.
- Take each telling's start quote from that telling's own transcript: start_quote_a from telling A, start_quote_b from telling B.
- Decide from the transcripts only.

Return only the JSON object.
