/**
 * Quote verification for S2 to S4, on top of the book-tally rule (scripts/book-tally/lib/quote.ts, reused):
 * a quote verifies iff its normalisation (case, accents, punctuation and whitespace ignored) is a
 * contiguous run of whole tokens in the normalised transcript and has at least 5 tokens. No fuzzy matching.
 *
 * The additions here only restrict WHERE the run may be found, so a phrase that occurs twice in a transcript
 * is located where the stage means it (after the previous segment, inside the claimed segment).
 * Offsets are character offsets in the NORMALISED transcript (the same convention as verifyQuote).
 */
import {
  MIN_QUOTE_TOKENS, normalize, prepareTranscript, tokenize, verifyQuote,
  type NormalizedTranscript, type QuoteVerification,
} from '../../book-tally/lib/quote';

export { MIN_QUOTE_TOKENS, normalize, prepareTranscript, tokenize, verifyQuote };
export type { NormalizedTranscript, QuoteVerification };

/**
 * Verifies `quote` against `transcript`, looking only at normalised offsets [from, to). The quote must start at
 * or after `from` and end at or before `to`. With the default range this equals verifyQuote().
 */
export function verifyQuoteInRange(
  quote: string | null | undefined,
  transcript: NormalizedTranscript,
  from = 0,
  to: number = transcript.normalized.length,
): QuoteVerification {
  const whole = verifyQuote(quote, transcript);
  if (!whole.verified) return whole;
  const nt = transcript.normalized;
  const needle = ' ' + whole.normalizedQuote + ' ';
  const hay = ' ' + nt + ' ';
  // The needle starts with a space at padded index j, so the quote starts at normalised offset j.
  // The earliest match at or after `from` is the only candidate: a later one would end even later.
  const j = hay.indexOf(needle, Math.max(0, from));
  if (j >= 0 && j + whole.normalizedQuote.length <= to) return { ...whole, offset: j };
  return { ...whole, verified: false, reason: 'not_found', offset: null };
}

/** Exclusive end offset of a verified quote in the normalised transcript. */
export function quoteEnd(v: Pick<QuoteVerification, 'offset' | 'normalizedQuote'>): number {
  if (v.offset === null) throw new Error('quoteEnd: quote was not verified');
  return v.offset + v.normalizedQuote.length;
}
