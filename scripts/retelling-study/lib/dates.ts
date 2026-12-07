/**
 * Stated recording date from the title and description, by regex only (PROTOCOL section 4.5, code part;
 * the AI search of the opening minutes is a later stage).
 *
 * A date counts as "stated" only when a recording cue ("recorded", "filmed", "interviewed on", "aired",
 * "originally published", "live from", ...) is followed within 40 characters by a date. A bare year in a
 * title is NOT enough: "My NDE in 1998" gives the year of the NDE, not of the interview. A year in
 * brackets in the title, "Title (2019)", is returned as a weaker "inferred" candidate.
 *
 * A candidate later than the upload date is rejected (an interview cannot be recorded after it was
 * uploaded; one day of slack for time zones). Years before 1950 are rejected.
 * Precision is "day", "month" or "year". "05/06/2019" is day-precision only if it cannot be read both
 * ways (one number above 12); otherwise it is kept as year precision.
 */
const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6,
  jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10,
  nov: 11, november: 11, dec: 12, december: 12,
};
const MON = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const YEAR = '((?:19|20)\\d{2})';
const DAY = '(\\d{1,2})(?:st|nd|rd|th)?';

/** Recording cues. Order does not matter; the earliest cue-then-date pair wins. */
export const RECORDING_CUE_REGEX =
  /\b(?:recorded|filmed|taped|interviewed\s+(?:on|in)|interview\s+(?:on|from|dated|recorded)|(?:originally\s+)?(?:aired|broadcast|published|premiered)|live\s+(?:on|from|in)|streamed\s+(?:on|live)|episode\s+(?:from|dated|recorded))\b/gi;

type DatePattern = { re: RegExp; read: (m: RegExpExecArray) => { y: number; mo?: number; d?: number; ambiguous?: boolean } | null };

const PATTERNS: DatePattern[] = [
  { re: new RegExp(`\\b${YEAR}-(0[1-9]|1[0-2])-(0[1-9]|[12]\\d|3[01])\\b`, 'i'), read: (m) => ({ y: +m[1], mo: +m[2], d: +m[3] }) },
  { re: new RegExp(`\\b${MON}\\.?\\s+${DAY},?\\s+${YEAR}\\b`, 'i'), read: (m) => ({ y: +m[3], mo: MONTHS[m[1].toLowerCase()], d: +m[2] }) },
  { re: new RegExp(`\\b${DAY}\\s+(?:of\\s+)?${MON}\\.?,?\\s+${YEAR}\\b`, 'i'), read: (m) => ({ y: +m[3], mo: MONTHS[m[2].toLowerCase()], d: +m[1] }) },
  { re: new RegExp(`\\b${MON}\\.?,?\\s+${YEAR}\\b`, 'i'), read: (m) => ({ y: +m[2], mo: MONTHS[m[1].toLowerCase()] }) },
  {
    re: new RegExp(`\\b(\\d{1,2})[/.](\\d{1,2})[/.]${YEAR}\\b`),
    read: (m) => {
      const a = +m[1], b = +m[2], y = +m[3];
      if (a > 12 && b <= 12) return { y, mo: b, d: a };
      if (b > 12 && a <= 12) return { y, mo: a, d: b };
      if (a <= 12 && b <= 12 && a === b) return { y, mo: a, d: b };
      return { y, ambiguous: true };
    },
  },
  { re: new RegExp(`\\b${YEAR}\\b`), read: (m) => ({ y: +m[1] }) },
];

export type DatePrecision = 'day' | 'month' | 'year';

export interface StatedDate {
  /** "YYYY", "YYYY-MM" or "YYYY-MM-DD". */
  date: string;
  precision: DatePrecision;
  source: 'title' | 'description';
  /** The recording cue word(s) that preceded it, or "bracket". */
  cue: string;
  /** "stated" (cue + date) or "inferred" (bracketed year in the title only). */
  kind: 'stated' | 'inferred';
}

const CUE_WINDOW = 40;

function format(r: { y: number; mo?: number; d?: number }): { date: string; precision: DatePrecision } {
  if (r.mo && r.d) return { date: `${r.y}-${String(r.mo).padStart(2, '0')}-${String(r.d).padStart(2, '0')}`, precision: 'day' };
  if (r.mo) return { date: `${r.y}-${String(r.mo).padStart(2, '0')}`, precision: 'month' };
  return { date: String(r.y), precision: 'year' };
}

function plausible(r: { y: number; mo?: number; d?: number }, uploadMs: number | null): boolean {
  if (r.y < 1950) return false;
  if (r.mo !== undefined && (r.mo < 1 || r.mo > 12)) return false;
  if (r.d !== undefined && (r.d < 1 || r.d > 31)) return false;
  if (uploadMs === null || !Number.isFinite(uploadMs)) return true;
  const slack = 24 * 3600 * 1000;
  // Earliest instant the stated date could denote; it must not be after the upload.
  const earliest = Date.UTC(r.y, (r.mo ?? 1) - 1, r.d ?? 1);
  return earliest <= uploadMs + slack;
}

function fromCueText(text: string, source: 'title' | 'description', uploadMs: number | null): StatedDate | null {
  for (const cue of text.matchAll(RECORDING_CUE_REGEX)) {
    const after = text.slice(cue.index! + cue[0].length, cue.index! + cue[0].length + CUE_WINDOW + 16);
    let best: { pos: number; r: { y: number; mo?: number; d?: number; ambiguous?: boolean } } | null = null;
    for (const p of PATTERNS) {
      const m = p.re.exec(after);
      if (!m || m.index > CUE_WINDOW) continue;
      const r = p.read(m);
      if (!r || !plausible(r, uploadMs)) continue;
      // Prefer the earliest position; at the same position the more specific pattern (earlier in the list) wins.
      if (best === null || m.index < best.pos) best = { pos: m.index, r };
    }
    if (best) {
      const { date, precision } = format(best.r.ambiguous ? { y: best.r.y } : best.r);
      return { date, precision, source, cue: cue[0].toLowerCase().replace(/\s+/g, ' '), kind: 'stated' };
    }
  }
  return null;
}

const BRACKET_YEAR = /[(\[]\s*((?:19|20)\d{2})\s*[)\]]/;

/**
 * The stated recording date candidate for one video, or null (= "upload only"). Title is checked before
 * description. `uploadDate` is nde_vids.date (ISO) used only to reject impossible candidates.
 */
export function extractStatedDate(title: string | null | undefined, description: string | null | undefined, uploadDate?: string | null): StatedDate | null {
  const uploadMs = uploadDate ? Date.parse(uploadDate) : null;
  if (title) {
    const t = fromCueText(title, 'title', uploadMs);
    if (t) return t;
  }
  if (description) {
    const d = fromCueText(description, 'description', uploadMs);
    if (d) return d;
  }
  if (title) {
    const m = BRACKET_YEAR.exec(title);
    if (m && plausible({ y: +m[1] }, uploadMs)) return { date: m[1], precision: 'year', source: 'title', cue: 'bracket', kind: 'inferred' };
  }
  return null;
}
