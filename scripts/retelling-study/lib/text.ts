/**
 * Word-sequence helpers (PROTOCOL section 4.2).
 *
 * Two tokenisers, on purpose:
 *  - dupTokens(): the tokenizer of the duplicate rule and of the 1,000-word minimum, the same tokenization as the
 *    owner-checked calibration's (Python: re.findall(r"[a-z0-9']+", unicodedata.normalize('NFKD', t)
 *    .encode('ascii','ignore').decode().lower())). Apostrophes stay inside a token ("didn't" is one token, "'s" is
 *    its own token), every non-ASCII character is dropped (not replaced by a space), digits count.
 *    CAVEAT (PROTOCOL section 13): this matches the calibration for the COVERAGE figures only. The longest-run
 *    figures shown on the owner's marking page (runs of at most 35 and at least 57 words) were measured on the
 *    timestamped CAPTION words, not on transcript text; re-measured on transcript text with this tokenizer the
 *    smallest longest run among pairs the owner marked same (narrated readings apart) is 60 words in round 2 (across both
 *    rounds the smallest is 59, and 45 for a round-1 pair).
 *  - tokensOf(): the book-tally normaliser (Unicode letters kept, apostrophes deleted). Used by the English check
 *    and SET_PIECE, which are not part of the duplicate rule.
 */
import { normalize, tokenize } from '../../book-tally/lib/quote';

/**
 * NFKD, then every non-ASCII code point removed, then lowercase (the Python order), then /[a-z0-9']+/g.
 * Empty or token-less text gives [].
 */
export function dupTokens(text: string): string[] {
  const ascii = text.normalize('NFKD').replace(/[^\u0000-\u007f]/g, '').toLowerCase();
  return ascii.match(/[a-z0-9']+/g) ?? [];
}

export function tokensOf(text: string): string[] {
  return tokenize(normalize(text));
}
