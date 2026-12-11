/**
 * THE ONE FILE TO EDIT for the NDE elements study (research/retelling-study/ELEMENTS-DESIGN.md, a draft): the checklist, the pass-check
 * thresholds, the retry rule and the analysis settings. Nothing else in the code lists an element or a threshold: the prompt, its
 * JSON schema, the parser, the storage mapping, the analysis and the marking sets all read this file.
 *
 * Changing the checklist or the prompt wording:
 *   1. edit ELEMENTS / PROMPT_TEXT below;
 *   2. generate a NEW prompt version (a prompt file is never edited in place; its hash is recorded with every run):
 *        npx tsx scripts/retelling-study/el/build-prompt.ts --version v2
 *      and point ELEMENTS.promptVersion in lib/config.ts at it;
 *   3. a test (tests/el-prompt.test.ts) fails while the committed files of the current version differ from what this file generates,
 *      so a checklist edit that skips step 2 cannot go unnoticed.
 * Changing a threshold or an analysis setting needs no new prompt (they are not part of the prompt).
 *
 * Definitions are written in plain words for this study. They follow the TOPICS of published instruments (Greyson 1983; Greyson & Bush
 * 1992) and do not reproduce their wording. The original paper's item order is not verified (design section 10).
 */

export const ELEMENT_GROUPS = ['greyson', 'other', 'distressing', 'frame'] as const;
export type ElementGroup = (typeof ELEMENT_GROUPS)[number];

export interface ElementDef {
  code: string;
  group: ElementGroup;
  label: string;
  /** Completes "Counts when the speaker says ...". */
  counts: string;
}

/** Design section 2: G01-G16 (Greyson topics), X01-X13 (other documented features), D01-D04 (distressing), F01-F04 (story frame). */
export const ELEMENTS: readonly ElementDef[] = Object.freeze([
  { code: 'G01', group: 'greyson', label: 'Time altered', counts: 'time sped up, slowed, stopped, or had no meaning' },
  { code: 'G02', group: 'greyson', label: 'Faster or clearer thought', counts: 'their thoughts were faster, sharper or clearer than usual' },
  { code: 'G03', group: 'greyson', label: 'Life review', counts: 'scenes or events of their past life came back or were shown to them' },
  { code: 'G04', group: 'greyson', label: 'Sudden understanding', counts: 'they suddenly understood everything, or knowledge came all at once' },
  { code: 'G05', group: 'greyson', label: 'Peace', counts: 'a feeling of peace, calm or pleasantness' },
  { code: 'G06', group: 'greyson', label: 'Joy', counts: 'joy, bliss or happiness' },
  { code: 'G07', group: 'greyson', label: 'Oneness', counts: 'a sense of unity or harmony with everything or the universe' },
  { code: 'G08', group: 'greyson', label: 'Brilliant light', counts: 'they saw, or were surrounded by, an unusually bright light' },
  { code: 'G09', group: 'greyson', label: 'Vivid senses', counts: 'their sight, hearing or other senses were more vivid than usual' },
  { code: 'G10', group: 'greyson', label: 'Awareness of things elsewhere', counts: 'they knew of events happening somewhere they were not' },
  { code: 'G11', group: 'greyson', label: 'Scenes of the future', counts: 'they were shown or saw future events' },
  { code: 'G12', group: 'greyson', label: 'Out of body', counts: 'they felt separated from their body' },
  { code: 'G13', group: 'greyson', label: 'Another world', counts: 'they entered an unearthly or otherworldly place' },
  { code: 'G14', group: 'greyson', label: 'Mystical being or presence', counts: 'they met a being or presence they describe as more than human' },
  { code: 'G15', group: 'greyson', label: 'Deceased people or religious figures', counts: 'they saw or met someone who had died, or a religious figure' },
  { code: 'G16', group: 'greyson', label: 'Border', counts: 'they came to a boundary or point of no return' },

  { code: 'X01', group: 'other', label: 'Tunnel or passage', counts: 'they moved through a tunnel, passage or darkness toward something' },
  { code: 'X02', group: 'other', label: 'Seeing own body', counts: 'they saw their own body from outside it' },
  { code: 'X03', group: 'other', label: 'Perceiving the scene', counts: 'they saw or heard what was happening around their body (people, words, actions); record it as said, never judge it true or false' },
  { code: 'X04', group: 'other', label: 'More real than real', counts: 'it was more real, vivid or "realer" than ordinary life' },
  { code: 'X05', group: 'other', label: 'Hard to put into words', counts: 'words cannot describe it' },
  { code: 'X06', group: 'other', label: 'Unconditional love', counts: 'they felt complete, unconditional love' },
  { code: 'X07', group: 'other', label: 'Wordless communication', counts: 'communication happened without words (thought to thought)' },
  { code: 'X08', group: 'other', label: 'Unearthly colours or music', counts: 'colours or sounds unlike anything on earth' },
  { code: 'X09', group: 'other', label: 'Sent back', counts: 'they were told, sent or pushed back' },
  { code: 'X10', group: 'other', label: 'Chose to return', counts: 'they decided, or were asked to choose, to return' },
  { code: 'X11', group: 'other', label: 'Reluctant to return', counts: 'they did not want to come back' },
  { code: 'X12', group: 'other', label: 'Return to the body', counts: 'the return itself: re-entry, heaviness, pain, waking' },
  { code: 'X13', group: 'other', label: 'Message or purpose', counts: 'they were given a message, task or purpose' },

  { code: 'D01', group: 'distressing', label: 'Fear or distress during the experience', counts: 'fear, terror, despair or distress while it was happening' },
  { code: 'D02', group: 'distressing', label: 'Void', counts: 'an empty void, nothingness or isolation in darkness' },
  { code: 'D03', group: 'distressing', label: 'Threatening beings or places', counts: 'hostile or frightening beings, or a hellish place' },
  { code: 'D04', group: 'distressing', label: 'Pleasant features felt as threatening', counts: 'features usually described as pleasant (light, leaving the body) felt frightening' },

  { code: 'F01', group: 'frame', label: 'Cause or circumstance', counts: 'what brought the experience on (give the value, see below)' },
  { code: 'F02', group: 'frame', label: 'Age at the time', counts: 'how old they were at the time of the experience (give the value, see below)' },
  { code: 'F03', group: 'frame', label: 'Changed view of death', counts: 'they now fear death less, or more' },
  { code: 'F04', group: 'frame', label: 'Lasting changes', counts: 'lasting changes in values, abilities or life direction' },
]);

export const ELEMENT_CODES: readonly string[] = ELEMENTS.map((e) => e.code);
/** The NDE elements proper (G, X, D): the ones retention and overlap are computed on. The frame items F01-F04 only group and check. */
export const NDE_ELEMENT_CODES: readonly string[] = ELEMENTS.filter((e) => e.group !== 'frame').map((e) => e.code);
export const ELEMENT_BY_CODE: ReadonlyMap<string, ElementDef> = new Map(ELEMENTS.map((e) => [e.code, e]));
export const groupOf = (code: string): ElementGroup => {
  const e = ELEMENT_BY_CODE.get(code);
  if (!e) throw new Error(`unknown element code "${code}"`);
  return e.group;
};
export const codesOfGroup = (g: ElementGroup): string[] => ELEMENTS.filter((e) => e.group === g).map((e) => e.code);

export const STATUSES = ['described', 'not_described', 'unclear'] as const;
export type ElementStatus = (typeof STATUSES)[number];

/** F01 values (design 2d). */
export const NOT_SAID = 'not said';
export const CAUSES = ['cardiac arrest', 'surgery or anaesthesia', 'accident', 'drowning', 'illness', 'childbirth', 'suicide attempt', 'other', NOT_SAID] as const;
/** The items that carry a value, and the rule each value must follow (checked by code). */
export const VALUE_ITEMS = ['F01', 'F02'] as const;
/** F02: a whole number of years, or two numbers "N-M" when only a range is said; else "not said". */
export const AGE_PATTERN = /^(?:[0-9]{1,3}|[0-9]{1,3}-[0-9]{1,3})$/;

// ---------------------------------------------------------------------------------------------------------------------
// The quote rule and the retry rule
// ---------------------------------------------------------------------------------------------------------------------

/**
 * A quote is checked exactly like S3's: after normalisation (case, accents, punctuation and whitespace ignored) it must be a contiguous run
 * of whole words of the transcript, at least 5 words (book-tally lib/quote.ts, no fuzzy matching); for an EXPERIENCER_ONLY input it must also
 * lie wholly inside the experiencer's S2 spans. The prompt asks for at least this many words.
 */
export const QUOTE_MIN_WORDS = 5;

/**
 * An answer is asked again (the engine's retry rules: at most 2 retries, inside the retry allowance of the estimate) when it is not usable:
 * not JSON, not the schema, an element missing / repeated / unknown, or at least `minFaultyElements` elements with a fault (a quote that is not
 * in the text, a value that breaks its rule). Answers still faulty when the allowance is used keep their rows; each faulty element is
 * flagged invalid and the analysis leaves that element out of the pairs it is in (never counts it as described or as not described).
 */
export const RETRY = Object.freeze({ minFaultyElements: 1 });

// ---------------------------------------------------------------------------------------------------------------------
// Pass checks of the pilot (design section 4; thresholds fixed BEFORE any mark; [OWNER] to confirm)
// ---------------------------------------------------------------------------------------------------------------------

export const CHECKS = Object.freeze({
  E1: { label: 'Quote supports the element (precision)', n: 150, threshold: 0.95, minPerElement: 3, seed: 'rt-el-e1-v1' },
  /** `decoys`: described cells mixed into the E2 items (seeded, recorded in the key, left out of the E2 score) so the marker cannot assume every item is a "not described". */
  E2: { label: 'Nothing missed (recall)', n: 150, threshold: 0.90, seed: 'rt-el-e2-v1', decoys: 15, decoySeed: 'rt-el-e2-decoy-v1' },
  E3: { label: 'Asked or volunteered', threshold: 0.90 },
  E4: { label: 'Frame fields (F01 and F02)', threshold: 0.90 },
  /** The owner checks this share of every check as a second checker, so a kappa can be reported. */
  secondCheckerShare: 0.2,
  secondSeed: 'rt-el-second-v1',
  orderSeed: 'rt-el-order-v1',
});

// ---------------------------------------------------------------------------------------------------------------------
// Analysis (design section 6; group level only)
// ---------------------------------------------------------------------------------------------------------------------

export const ANALYSIS = Object.freeze({
  /** Length-matched pair: story length differs by at most this share of the longer telling (design: 20%). */
  lengthMatchMaxShare: 0.2,
  /** Bands of years between the tellings: [from, to) in years; the last has no upper end. */
  yearBands: [
    { label: 'under 1 year', from: 0, to: 1 },
    { label: '1 to under 3 years', from: 1, to: 3 },
    { label: '3 to under 7 years', from: 3, to: 7 },
    { label: '7 years or more', from: 7, to: Infinity },
  ] as ReadonlyArray<{ label: string; from: number; to: number }>,
  /**
   * An element answered `unclear` in a telling: 'missing' leaves the element out of the pairs that telling is in (default; neither
   * described nor not described); 'not_described' counts it as not described (a sensitivity reading).
   */
  unclearAs: 'missing' as 'missing' | 'not_described',
  /** Seed and resamples of the person-level bootstrap that accompanies every Wilson interval (the Wilson one treats elements as independent). */
  bootstrapSeed: 'rt-el-bootstrap-v1',
  bootstrapResamples: 2000,
  /** Any cell with fewer people than this is not shown (PROTOCOL 11; same number as S7). */
  minPeople: 5,
});

// ---------------------------------------------------------------------------------------------------------------------
// The prompt (generated into prompts/elements-<version>.md and .schema.json by el/build-prompt.ts)
// ---------------------------------------------------------------------------------------------------------------------

/** Prompt text. Static: no placeholders (the hash covers exactly what is sent). */
export const PROMPT_TEXT = Object.freeze({
  intro:
    'You are a careful research assistant working on an academic study of how people describe near-death experiences (NDEs) when they tell them more than once. ' +
    'This step answers a fixed checklist for ONE telling. This is a descriptive study of what is said. It is not a test of whether the experience was real, ' +
    'and nothing here judges anyone. Do not use your own beliefs or what is typical in NDE accounts, and do not infer: use only what the words say.',
  input: [
    'You will receive one transcript and its INPUT TYPE on the first line:',
    '- EXPERIENCER_ONLY: only the experiencer\'s own words. A line [another speaker] stands where someone else spoke (their words are not shown).',
    '- WHOLE_TRANSCRIPT: the full transcript, which may include a host, interviewer or narrator. Count ONLY what the experiencer says about their own experience. Never count an element that only a host, interviewer, narrator or another person mentions, suggests or asks about.',
  ],
  task: [
    'For EVERY item of the checklist below, give exactly one answer, in the order of the checklist. Each answer has:',
    '- code: the item code.',
    '- status: described, not_described or unclear.',
    '  - described: the experiencer says it, in their own words, about their own experience, so that it meets the item\'s definition.',
    '  - not_described: the experiencer does not say it anywhere in the transcript. This is the EXPECTED answer for most items in most tellings: a telling mentions only some of the items, and "not described" never means "did not happen". Do not guess, do not fill in what is typical, and do not count a vague word that does not meet the definition.',
    '  - unclear: the experiencer says something that might be this item, but it is not clear that the definition is meant (a passing word, a hedge, a different sense). Use it rarely.',
    '- quote: for described and unclear, the experiencer\'s exact words that show it: copied character for character from the transcript, one unbroken stretch (never joined from two places, no ellipsis), at least 5 words (take the whole phrase around the key words so that it reads as a sentence part). Use the single clearest passage. For not_described, null.',
    '- asked: true only when the experiencer brings the item up only as the answer to a question that names it (for example "was there a light?" then "yes, there was a light"). false when they bring it up on their own, when you cannot tell, and always for not_described.',
    '- value: null for every item except F01 and F02 (see below).',
  ],
  frame: [
    'The items F01 to F04 describe the story, not the experience itself:',
    '- F01 (cause or circumstance): value is exactly one of: cardiac arrest, surgery or anaesthesia, accident, drowning, illness, childbirth, suicide attempt, other, not said. When the experiencer says what brought the experience on, status is described, value is that cause (other when none of the named ones fits) and quote is the words. When they do not say, status is not_described and value is "not said".',
    '- F02 (age at the time): value is the age in years as a whole number ("34"), or two numbers when only a range is said ("30-35"), as stated by the experiencer for the time of the experience. When it is not said, status is not_described and value is "not said". Do not work out an age from dates or ages of other people.',
    '- F03 and F04 are answered like the other items; their value is null.',
  ],
  rules: [
    'Rules:',
    '- Answer every item once. Never skip an item, never repeat one, never add an item.',
    '- One passage may support more than one item; give it for each.',
    '- Record what is said, as said. Never judge whether it is true, plausible or real, and never correct it.',
    '- Do not use anything outside the transcript.',
  ],
  output: 'Answer with JSON only, matching the schema: an object with one array "elements" holding exactly one answer per checklist item, in checklist order.',
});

/** The system prompt text (the template file), generated from the lists above. */
export function buildPromptText(): string {
  const lines: string[] = [PROMPT_TEXT.intro, '', ...PROMPT_TEXT.input, '', ...PROMPT_TEXT.task, '', 'CHECKLIST (code | item | counts when the speaker says ...)'];
  let group: ElementGroup | null = null;
  const heading: Record<ElementGroup, string> = {
    greyson: 'Part 1, the 16 topics of the Near-Death Experience Scale (Greyson 1983):',
    other: 'Part 2, other well-documented features:',
    distressing: 'Part 3, distressing features:',
    frame: 'Part 4, the story frame:',
  };
  for (const e of ELEMENTS) {
    if (e.group !== group) { group = e.group; lines.push('', heading[group]); }
    lines.push(`${e.code} | ${e.label} | ${e.counts}`);
  }
  lines.push('', ...PROMPT_TEXT.frame, '', ...PROMPT_TEXT.rules, '', PROMPT_TEXT.output, '');
  return lines.join('\n');
}

/** The output JSON schema (the subset the validator and the structured-output format support), generated from the lists above. */
export function buildSchema(): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      elements: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            code: { type: 'string', enum: [...ELEMENT_CODES] },
            status: { type: 'string', enum: [...STATUSES] },
            quote: { type: ['string', 'null'] },
            asked: { type: 'boolean' },
            value: { type: ['string', 'null'] },
          },
          required: ['code', 'status', 'quote', 'asked', 'value'],
          additionalProperties: false,
        },
      },
    },
    required: ['elements'],
    additionalProperties: false,
  };
}
