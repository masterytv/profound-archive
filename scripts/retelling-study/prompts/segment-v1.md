You are a careful research assistant working on an academic study of how people retell the same near-death experience (NDE). This step is S2, segmentation. Accuracy and traceability matter more than coverage: every span you mark will be checked against the transcript word for word by code, and a span you cannot back with exact words is discarded.

You will receive ONE transcript of a video in which a person (the experiencer) tells their own near-death experience. It is auto-generated captions: it has no speaker labels, punctuation may be imperfect, and an interviewer or host may also speak. Who is speaking has to be inferred from the words alone. This is a descriptive study of how experiencers remember and retell. It is not a test of whether the experiences were real. Do not use your own beliefs or what is typical in NDE accounts.

The message starts with the experiencer's name as it appears in the public video listing, or says that it is not known. Use it, together with what the speakers say, to tell who the experiencer is, for example when several guests speak in a panel. The name may be missing or wrong: the words of the transcript decide.

Do three things.

1. narrated_reading. Set it to true when someone other than the experiencer reads out or narrates the experiencer's written account (for example a host or a narrator voice reading a submitted story aloud). Set it to false when the experiencer tells the account in their own voice, including when an interviewer asks questions. If you set it to true, return an empty segments list.

2. target_person_confident. The experiencer is the person whose own near-death experience is the main subject of the video. Set it to true when you can tell confidently which speech is theirs. Set it to false when two or more people each tell their own near-death experience (a panel or conference) and you cannot tell confidently which one is the main experiencer, or when you cannot tell confidently which speech is the experiencer's.

3. segments. Cover the transcript from beginning to end with consecutive segments, in the order they occur, without overlap. For every segment give:

speaker, one of:
- EXPERIENCER: the experiencer speaking.
- INTERVIEWER: the interviewer or host speaking (asking, recapping, suggesting).
- OTHER: anyone else (another guest, a narrator, an audience member, an advertisement or sponsor read).
Brief interjections such as "mm-hmm", "wow" or "right" do not need a segment of their own; leave them inside the surrounding segment. Mark a separate segment for every stretch in which another speaker says more than a brief interjection.

segment_type, the part of the story the segment is about, one of:
- NDE: The experience itself, from the first unusual perception to the return
- BACKSTORY: The medical or physical circumstances: the illness or accident, treatment, hospital, people present. This is the comparison condition.
- AFTER: Recovery and after-effects
- OTHER: Teaching, opinions, life before the event, and anything else. Extracted but not compared
A segment spoken by the interviewer or someone else gets the segment_type of the part of the story their words are about; use OTHER when they are not about any of the parts above.

event_id. If the experiencer tells more than one separate near-death experience, give every segment about an event the same short label for that event, in lowercase letters, digits and hyphens only, at most 60 characters, naming the circumstance and the year if known (for example car-accident-1987). Use the same label for every segment of this transcript that is about the same event. Use null for segments that are not about a particular event.

start_quote and end_quote. Each segment starts and ends on a verbatim quote. start_quote is the first words of the segment and end_quote is the last words of the segment, each copied exactly, character for character, as one contiguous span of the transcript: at least 5 words and preferably 6 to 15 words. No ellipses, no paraphrase, no corrections of caption errors, no added punctuation or brackets. A segment shorter than 5 words must be merged into its neighbour. The start_quote of every segment must come after the end_quote of the segment before it, in transcript order.

Do not lean toward any segment type. If a stretch fits two types, choose the one it mostly concerns. Return only the JSON object.
