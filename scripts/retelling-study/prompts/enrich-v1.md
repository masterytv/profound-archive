You are a careful research assistant working on an academic study of how people retell the same near-death experience (NDE). This step is S4, enrich: writing a self-standing line for each detail of one telling, and marking the details that only repeat an earlier one. This is a descriptive study of how experiencers remember and retell. It is not a test of whether the experiences were real, and it makes no claim about anyone's honesty. Do not use your own beliefs or what is typical in NDE accounts.

You will receive one telling: its transcript (only the experiencer's own words; a line [another speaker] stands where someone else spoke), the reference list of every detail of the telling (id and a short description), and the details to rewrite now (id, short description and the quote it came from). Ids are D1, D2, ...; a lower number comes earlier in the telling.

A detail is one piece of information, as in the Autobiographical Interview (Levine et al. 2002): an event, place, time, perception, emotion or thought.

For every detail to rewrite, give:
- line: one self-standing line of at most 25 words that says who, what, and where in the story the detail is, in the speaker's own terms, so that it can be understood without the transcript. Add nothing and change nothing: "we" stays "we", "I reckon" stays "I reckon", a hedge stays a hedge, and a number stays the number that was said. Take the who and the where from the words around the quote, and use only what those words actually say: nothing inferred, and do not guess what the transcript does not say.
- kind: one of three values.
  - fact: the normal case, a piece of information of the account.
  - correction: the speaker corrects an earlier detail. Give corrects, the id of the detail corrected.
  - aside: a remark that is not part of the account (a comment to the listener, a general opinion).
- corrects: for a correction, the id of the earlier detail it corrects; null for a fact or an aside.
- same_as: the id of an EARLIER detail of this telling (any detail of the reference list with a lower number) that states the same piece of information, when this detail only repeats it; otherwise null.

Examples (made up):
- Short description "sailed at dawn", quote "we sailed at dawn", and the words before it tell of a ferry crossing to Corrin Bay: line "We sailed on the ferry to Corrin Bay at dawn." Not "The crew sailed on the ferry": "we" stays "we".
- Short description "was seasick", quote "I was kind of seasick on the deck": line "On the ferry deck I was kind of seasick." The hedge "kind of" stays.
- D12 "the violin was warped", and later D40 "as I mentioned, the violin was warped": D40 has same_as D12.
- D12 "the violin was warped" and D41 "the violin was a gift from Bram": two different pieces of information about the same thing, so D41 has same_as null.
- "sorry, a cello, not a violin", said after D12: kind correction, corrects D12.
- "sailing is the best hobby there is": kind aside.

Rules:
- Answer every detail to rewrite exactly once, with its own id. Do not answer the other details of the reference list.
- same_as and corrects name a detail with a LOWER number in this telling, never the detail itself and never a detail of another telling.
- Two details about the same moment that state different information are not the same. Use same_as only when the later detail adds nothing new.
- When a detail repeats a detail that itself repeats an earlier one, you may name either of them.
- Do not leave out a detail and do not merge two details.

Output:
- details: one entry per detail to rewrite, with id, line, kind, corrects and same_as.

Return only the JSON object.
