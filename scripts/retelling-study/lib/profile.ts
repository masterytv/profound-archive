/**
 * Teller profile: does the person have a book or a speaking career? (PROTOCOL section 4.6; the
 * rehearsal measure alongside SET_PIECE.) Regex only, no AI.
 *
 * Text searched: experiencer_profiles.bio, .summary and .offerings (jsonb, searched as JSON text) for
 * `profile:<id>` people, plus the descriptions of the person's videos in the snapshot. Descriptions are
 * written by channels and hosts, who may promote their OWN book: that is a known source of false
 * positives, so profile text and description text are reported separately.
 *
 * Matching is deliberately conservative phrase matching ("my new book", "bestselling author",
 * "keynote speaker"), not bare words, so "I read a book" does not count. Case-insensitive.
 */
export const BOOK_REGEX = new RegExp(
  [
    String.raw`author\s+of\b`,
    String.raw`\b(?:my|his|her|their)\s+(?:(?:new|latest|first|second|third|best-?selling|upcoming|forthcoming)\s+){0,2}(?:books?|memoir)\b`,
    String.raw`\b(?:new|latest|upcoming|best-?selling|award-winning)\s+(?:book|memoir)\b`,
    String.raw`\b(?:best-?selling|published|award-winning)\s+author\b`,
    String.raw`\b(?:is|am|was)\s+(?:an?\s+)?(?:[a-z-]+\s+){0,2}author\b`,
    String.raw`\bwrote\s+(?:a|the|two|three|several)\s+books?\b`,
    String.raw`\bbooks?\s+(?:is|are)\s+available\b`,
    String.raw`\bavailable\s+(?:on|at|from)\s+amazon\b`,
    String.raw`\bamazon\.com/`,
    String.raw`\bbook\s+signing\b`,
    String.raw`\b(?:get|buy|order|read)\s+(?:the|my|his|her|their)\s+book\b`,
  ].join('|'),
  'i',
);

export const SPEAKING_REGEX = new RegExp(
  [
    String.raw`\bkeynote(?:\s+speaker)?\b`,
    String.raw`\b(?:public|motivational|inspirational|professional|international|guest|featured|conference)\s+speaker\b`,
    String.raw`\bspeaker\s+and\s+author\b`,
    String.raw`\bauthor\s+and\s+speaker\b`,
    String.raw`\bspeaking\s+(?:engagements?|tour|events?|schedule|career)\b`,
    String.raw`\b(?:speaks|speaking|lectures|lecturing)\s+(?:at|to|around|internationally|worldwide)\b`,
    String.raw`\bted\s*x?\s+talk\b`,
  ].join('|'),
  'i',
);

export interface CareerMention {
  book: boolean;
  speaking: boolean;
}

export function careerMention(texts: ReadonlyArray<string | null | undefined>): CareerMention {
  let book = false;
  let speaking = false;
  for (const t of texts) {
    if (!t) continue;
    if (!book && BOOK_REGEX.test(t)) book = true;
    if (!speaking && SPEAKING_REGEX.test(t)) speaking = true;
    if (book && speaking) break;
  }
  return { book, speaking };
}

export interface ProfileText {
  bio: string | null;
  summary: string | null;
  offerings: unknown;
}

/** Text of the profile fields to search; offerings (jsonb) is serialised. Empty offerings (null, [], {}) add nothing. */
export function profileTexts(p: ProfileText): string[] {
  const out: string[] = [];
  if (p.bio) out.push(p.bio);
  if (p.summary) out.push(p.summary);
  if (p.offerings != null) {
    const s = typeof p.offerings === 'string' ? p.offerings : JSON.stringify(p.offerings);
    if (s && s !== '[]' && s !== '{}' && s !== 'null' && s !== '""') out.push(s);
  }
  return out;
}

export function offeringsNonEmpty(offerings: unknown): boolean {
  if (offerings == null) return false;
  if (Array.isArray(offerings)) return offerings.length > 0;
  if (typeof offerings === 'object') return Object.keys(offerings as object).length > 0;
  return String(offerings).trim() !== '';
}
