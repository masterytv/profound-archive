/**
 * English check by stop-word ratio (PROTOCOL section 4.3). Flagged transcripts are listed and
 * excluded, never translated.
 *
 * ratio = (tokens that are English stop words) / (all tokens), tokens from the book-tally normaliser.
 * Ordinary English running text, including auto-captions, lands around 0.40 to 0.50 with this list.
 * Spanish, French, German and Portuguese land well below 0.15.
 *
 * The list avoids words that are also very common in other languages ("a", "me", "no", "in", "an",
 * "die", "son", "see"), so a foreign transcript does not score as English by accident. It has NOT
 * been calibrated against the archive: the S1 script lists every video within BORDERLINE_BAND of the
 * threshold so the owner can look at them before the cut is accepted.
 */
export const STOPWORD_RATIO_MIN = 0.3;
export const STOPWORD_BORDERLINE_BAND = 0.05;

export const ENGLISH_STOP_WORDS: ReadonlySet<string> = new Set([
  'the', 'and', 'of', 'to', 'that', 'it', 'is', 'was', 'i', 'you', 'he', 'she', 'they', 'we', 'for',
  'with', 'but', 'on', 'this', 'have', 'had', 'not', 'are', 'be', 'as', 'at', 'so', 'there', 'my',
  'what', 'just', 'like', 'about', 'then', 'were', 'would', 'when', 'from', 'one', 'all', 'out',
  'up', 'do', 'if', 'or', 'can', 'because', 'been', 'going', 'know', 'think', 'really', 'said',
  'your', 'their', 'them', 'his', 'her', 'who', 'which', 'how', 'could', 'did', 'has', 'its',
  'dont', 'thats', 'im', 'ive', 'am', 'will', 'into', 'than', 'some', 'very',
]);

export interface LanguageCheck {
  tokens: number;
  stopWords: number;
  ratio: number;
  /** ratio below STOPWORD_RATIO_MIN: excluded as not English. */
  flagged: boolean;
  /** within STOPWORD_BORDERLINE_BAND of the threshold, either side: listed for the owner to eyeball. */
  borderline: boolean;
}

export function checkLanguage(tokens: readonly string[], min = STOPWORD_RATIO_MIN, band = STOPWORD_BORDERLINE_BAND): LanguageCheck {
  let stop = 0;
  for (const t of tokens) if (ENGLISH_STOP_WORDS.has(t)) stop++;
  const ratio = tokens.length === 0 ? 0 : stop / tokens.length;
  return { tokens: tokens.length, stopWords: stop, ratio, flagged: ratio < min, borderline: Math.abs(ratio - min) < band };
}
