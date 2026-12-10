/**
 * fingerprint-v1 and v2: request building and answer checking (PLAN.md §5.1, §5.4). Pure: no database, no API.
 *
 * One request per video. The answer lists experiencers (speaker_idx) with fingerprints; code then
 *  1. places each told experiencer's start quote (exact, else tolerant, unique in the video) and tiles spans (tiled-v1);
 *  2. checks every other quote on its own against that experiencer's span (exact / tolerant / outside_span / failed);
 *     a host-sourced name quote is checked against the whole video (the host says it);
 *  3. strips every quote that did not pass from the stored fingerprint (il_readings keeps no transcript text beyond
 *     checked quotes), marking the field with its outcome;
 *  4. calls the answer bad (retry) when it does not parse, or more than 20% of its quotes do not pass.
 */
import { createHash } from 'crypto';
import { checkQuote, prepare, tileSpans, type PreparedText, type QuoteMatch, type Span } from './quotes';

export const TOLD = new Set(['own', 'reading', 'retelling']);
export const BAD_QUOTE_SHARE = 0.2;

export interface VideoInput {
  videoId: string;
  title: string;
  channel: string;
  description: string;
  transcript: string;
  transcriptSource: 'subtitles_punctuated' | 'subtitles_cleaned' | 'subtitles';
}

export const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

/** The user message. Nothing about links, names lists or other videos is sent. */
export function userMessage(v: VideoInput): string {
  return [
    `Title: ${v.title}`,
    `Channel: ${v.channel}`,
    'Description:',
    v.description.trim() === '' ? '(none)' : v.description.trim(),
    '',
    'Transcript:',
    v.transcript,
  ].join('\n');
}

/** Whitespace collapsed, as the G3 cache and the duplicate rule read transcripts. */
export const collapse = (s: string) => s.replace(/\s+/g, ' ').trim();

export function pickTranscript(row: Record<string, unknown>): { text: string; source: VideoInput['transcriptSource'] } | null {
  for (const source of ['subtitles_punctuated', 'subtitles_cleaned', 'subtitles'] as const) {
    const v = row[source];
    if (typeof v === 'string' && v.trim() !== '') return { text: collapse(v), source };
  }
  return null;
}

// ---- answer types (fingerprint-v2.schema.json; v1 had fixed fact fields) ------------------------------------------------------------------------

type Quoted = { quote: string | null } & Record<string, unknown>;
export interface Fingerprint {
  nde_label: string;
  summary: string;
  facts: Record<string, Quoted | Quoted[] | string>;
  met: Quoted[];
  distinctive: Quoted[];
  identity_clues: Quoted[];
}
export interface Experiencer {
  speaker_idx: number;
  label: 'own' | 'reading' | 'retelling' | 'mention' | 'unsure';
  is_main: boolean;
  who: string;
  stated_name: string | null;
  name_source: 'self' | 'host' | 'title' | 'description' | 'none';
  name_quote: string | null;
  start_quote: string | null;
  other_ndes_mentioned: unknown;
  fingerprints: Fingerprint[];
}
export interface Answer { experiencers: Experiencer[] }

export interface CheckedQuote { field: string; quote: string; match: QuoteMatch; wordEdits: number | null; offset: number | null; reason?: string }

export interface CheckedReading {
  speakerIdx: number;
  label: Experiencer['label'];
  isMain: boolean;
  statedName: string | null;
  nameSource: Experiencer['name_source'];
  span: Span | null;
  startHow: QuoteMatch | 'not_tiled';
  /** The answer's fields for this experiencer with every quote that did not pass removed. */
  stored: Record<string, unknown>;
  quotes: CheckedQuote[];
  valid: boolean;
  error: string | null;
}

export interface CheckedAnswer {
  ok: boolean;
  error: string | null;
  readings: CheckedReading[];
  counts: Record<string, number>;
}

const passes = (m: QuoteMatch) => m === 'exact' || m === 'tolerant';

/** Parses the model's JSON text; structural problems the schema should already prevent are reported, not thrown. */
export function parseAnswer(text: string): { answer: Answer | null; error: string | null } {
  let a: unknown;
  try {
    a = JSON.parse(text);
  } catch {
    return { answer: null, error: 'invalid_json' };
  }
  const ex = (a as Answer | null)?.experiencers;
  if (!Array.isArray(ex)) return { answer: null, error: 'no_experiencers_list' };
  const idx = ex.map((e) => e?.speaker_idx);
  if (new Set(idx).size !== idx.length) return { answer: null, error: 'duplicate_speaker_idx' };
  if (ex.filter((e) => e?.is_main).length > 1) return { answer: null, error: 'more_than_one_main' };
  for (const e of ex) {
    if (!Array.isArray(e?.fingerprints)) return { answer: null, error: 'no_fingerprints_list' };
    if (!TOLD.has(e.label) && e.fingerprints.length > 0) return { answer: null, error: 'fingerprints_on_untold' };
  }
  return { answer: a as Answer, error: null };
}

/** Checks every quote of one parsed answer against the transcript. */
export function checkAnswer(answer: Answer, transcript: string | PreparedText): CheckedAnswer {
  const p = typeof transcript === 'string' ? prepare(transcript) : transcript;
  const whole: Span[] = [{ start: 0, endExcl: p.nt.normalized.length }];
  const told = answer.experiencers.filter((e) => TOLD.has(e.label));
  const { placements, spans } = tileSpans(told.map((e) => ({ speakerIdx: e.speaker_idx, quote: e.start_quote })), p);
  const placedHow = new Map(placements.map((x) => [x.speakerIdx, x.how]));
  const counts: Record<string, number> = {};
  const bump = (k: string) => { counts[k] = (counts[k] ?? 0) + 1; };

  const readings = answer.experiencers.map((e): CheckedReading => {
    const isTold = TOLD.has(e.label);
    const span = isTold ? spans.get(e.speaker_idx) ?? null : null;
    const quotes: CheckedQuote[] = [];
    // start quote: told ones were placed by tiling; untold ones are checked against the whole video
    let startHow: CheckedReading['startHow'];
    if (isTold) {
      startHow = placedHow.get(e.speaker_idx) ?? 'failed';
    } else {
      startHow = 'not_tiled';
    }
    const startCheck = isTold
      ? { match: startHow as QuoteMatch, offset: span?.start ?? null, wordEdits: null }
      : checkQuote(e.start_quote, p, whole);
    if (e.start_quote) quotes.push({ field: 'start_quote', quote: e.start_quote, match: startCheck.match, wordEdits: startCheck.wordEdits, offset: startCheck.offset });

    // evidence quotes: inside the span; with no span (start not placed) nothing can be attributed
    const evidenceSpans: Span[] = span ? [span] : [];
    const check = (field: string, quote: string | null | undefined, allowed: Span[]): Quoted['quote'] => {
      if (quote == null || quote.trim() === '') return null;
      const c = checkQuote(quote, p, allowed);
      quotes.push({ field, quote, match: c.match, wordEdits: c.wordEdits, offset: c.offset, ...(c.reason ? { reason: c.reason } : {}) });
      return passes(c.match) ? quote : null;
    };
    const status = (field: string) => quotes.find((q) => q.field === field)?.match ?? null;

    const nameAllowed = e.name_source === 'host' ? whole : evidenceSpans;
    const nameQuote = check('name_quote', e.name_quote, nameAllowed);

    const fps = (e.fingerprints ?? []).map((f, fi) => {
      const pre = `fingerprints[${fi}]`;
      const facts: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(f.facts ?? {}) as Array<[string, unknown]>) {
        if (Array.isArray(v)) { // v2: facts.stated, one item per fact the video states
          facts[k] = v.map((x: Quoted, i: number) => {
            const field = `${pre}.facts.${k}[${i}].quote`;
            const q = check(field, x?.quote, evidenceSpans);
            return { ...x, quote: q, quote_check: status(field) };
          });
          continue;
        }
        if (v === null || typeof v !== 'object' || !('quote' in v)) { facts[k] = v; continue; } // cause_category: a code, no quote
        const field = `${pre}.facts.${k}.quote`;
        const fact = v as Quoted;
        const q = check(field, fact.quote, evidenceSpans);
        facts[k] = { ...fact, quote: q, quote_check: status(field) };
      }
      const list = (name: 'met' | 'distinctive' | 'identity_clues') => (f[name] ?? []).map((x, i) => {
        const field = `${pre}.${name}[${i}].quote`;
        const q = check(field, x?.quote, evidenceSpans);
        return { ...x, quote: q, quote_check: status(field) };
      });
      return { nde_label: f.nde_label, summary: f.summary, facts, met: list('met'), distinctive: list('distinctive'), identity_clues: list('identity_clues') };
    });

    for (const q of quotes) bump(`quote.${q.match}`);
    let error: string | null = null;
    if (isTold && span === null) error = 'start_unplaced';
    return {
      speakerIdx: e.speaker_idx,
      label: e.label,
      isMain: e.is_main,
      statedName: e.stated_name,
      nameSource: e.name_source,
      span,
      startHow,
      stored: {
        who: e.who,
        name_quote: nameQuote,
        name_quote_check: status('name_quote'),
        start_quote: passes(startCheck.match) ? e.start_quote : null,
        start_quote_check: e.start_quote ? startCheck.match : null,
        other_ndes_mentioned: e.other_ndes_mentioned,
        fingerprints: fps,
      },
      quotes,
      valid: error === null,
      error,
    };
  });

  const all = readings.flatMap((r) => r.quotes);
  const bad = all.filter((q) => !passes(q.match)).length;
  for (const r of readings) bump(`reading.${r.label}`);
  const ok = all.length === 0 ? true : bad / all.length <= BAD_QUOTE_SHARE;
  return { ok, error: ok ? null : 'too_many_quotes_failed', readings, counts };
}
