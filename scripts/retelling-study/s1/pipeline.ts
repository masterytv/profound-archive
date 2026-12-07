/**
 * S1 prepare, the pure core (PROTOCOL sections 4 and 5). Everything here is code: no AI, no database.
 * The scripts prepare.ts, dup-borderline.ts and pilot-sample.ts load a snapshot and a transcript loader
 * and call into this.
 *
 * Steps (each counted in the flow table):
 *   1  group by the frozen person_key; anon:* never enter the cohort
 *   1b people with a single video in the snapshot cannot have a second telling; dropped here so their
 *      transcripts are never read (the result is the same as step 4 would give for them)
 *   1c tellings with fewer than 1,000 tokens (whole transcript, lib/text.ts dupTokens) are excluded
 *   2  duplicate recordings (lib/dedup.ts): coverage of the shorter transcript by in-order matching blocks >= 0.27
 *      AND a matching block >= 50 tokens, after skipping the first 500 tokens; keep the earliest upload
 *   3  English check by stop-word ratio
 *   4  people with >= 2 remaining tellings
 *   5  cap of 4 tellings per person
 */
import {
  CAP_PER_PERSON, CAP_SEED, MIN_TELLING_WORDS, PILOT_GROUPS, PILOT_PER_GROUP, type PilotGroup,
} from '../lib/config';
import { selectCapped } from '../lib/cap';
import { DEFAULT_DUP_RULE, dedupPerson, type DupGroup, type DupRemoval, type DupRule, type ScoredPair } from '../lib/dedup';
import { csvText } from '../lib/csv';
import { FlowTable } from '../lib/flow';
import { checkLanguage, STOPWORD_RATIO_MIN } from '../lib/language';
import { compareStr, seedRank } from '../lib/hash';
import { effectiveDateMs, type SnapshotRow } from '../lib/snapshot';
import { dupTokens, tokensOf } from '../lib/text';

export interface PrepareInput {
  rows: readonly SnapshotRow[];
  /** Returns the transcript text for each requested video id. Must return every id asked for. */
  loadTexts: (videoIds: string[]) => Promise<Map<string, string>>;
  capSeed?: string;
  /** Overrides for tests only; the frozen values are the defaults. */
  dupRule?: Partial<DupRule>;
  minTellingWords?: number;
  stopWordMin?: number;
  /** Videos whose transcripts are read together (memory bound). */
  batchVideos?: number;
}

export interface DupLogEntry extends DupRemoval {
  person_code: string;
}

/** A group of tellings that are one recording (>= 2 videos; the earliest upload is kept). */
export interface DupGroupEntry extends DupGroup {
  person_code: string;
}

/** A same-person pair that passed the pre-filter, with its alignment (words_a / words_b are in ScoredPair). */
export interface DupPairEntry extends ScoredPair {
  upload_a: string | null;
  upload_b: string | null;
}

/** A telling under the minimum length. */
export interface ShortEntry {
  video_id: string;
  person_code: string;
  words: number;
}

export interface LanguageEntry {
  video_id: string;
  person_code: string;
  ratio: number;
  tokens: number;
  /** below the threshold: excluded */
  flagged: boolean;
  /** near the threshold: listed for the owner to eyeball */
  borderline: boolean;
}

export interface PersonOutcome {
  person_key: string;
  person_code: string;
  /** All videos of this person in the snapshot. */
  nSnapshot: number;
  /** Videos left after duplicate removal and the English check, in time order. */
  prepared: SnapshotRow[];
  /** The capped selection (<= 4), in time order. Empty when the person has < 2 prepared videos. */
  selected: SnapshotRow[];
}

export interface PrepareResult {
  flow: FlowTable;
  /** Tellings excluded for having fewer than the minimum number of tokens (before duplicate removal). */
  shortTellings: ShortEntry[];
  dupRemovals: DupLogEntry[];
  /** Duplicate groups (transitive; chains are one recording). Removals = sum of (members - 1). */
  dupGroups: DupGroupEntry[];
  /** Every same-person pair (among tellings long enough) that passed the lossless pre-filter, with coverage and longest run. */
  dupPairs: DupPairEntry[];
  /** Every checked video's ratio (so borderline cases on either side can be listed). */
  language: LanguageEntry[];
  /** People with >= 2 prepared tellings (the cohort candidates), ordered by person_code. */
  cohort: PersonOutcome[];
  thresholds: { dupSkipWords: number; dupMinBlock: number; dupCoverageMin: number; dupLongRunMin: number; minTellingWords: number; stopWordMin: number; capPerPerson: number; capSeed: string };
}

function asTelling(r: SnapshotRow) {
  return { video_id: r.video_id, date_ms: effectiveDateMs(r) };
}

export async function runPrepare(input: PrepareInput): Promise<PrepareResult> {
  const rule: DupRule = { ...DEFAULT_DUP_RULE, ...input.dupRule };
  const minWords = input.minTellingWords ?? MIN_TELLING_WORDS;
  const stopWordMin = input.stopWordMin ?? STOPWORD_RATIO_MIN;
  const capSeed = input.capSeed ?? CAP_SEED;
  const batchVideos = input.batchVideos ?? 40;
  const flow = new FlowTable();

  const byPerson = new Map<string, SnapshotRow[]>();
  for (const r of input.rows) {
    const l = byPerson.get(r.person_key);
    if (l) l.push(r); else byPerson.set(r.person_key, [r]);
  }
  flow.start('S0 snapshot', input.rows.length, 'frozen eligible videos', byPerson.size);

  const named = [...byPerson.entries()].filter(([k]) => !k.startsWith('anon:'));
  const namedVideos = named.reduce((n, [, v]) => n + v.length, 0);
  flow.step('1 anonymous speakers (anon:*)', namedVideos, 'one video each; never in the cohort', named.length);

  const multi = named.filter(([, v]) => v.length >= 2).sort((a, b) => compareStr(a[1][0].person_code, b[1][0].person_code));
  const multiVideos = multi.reduce((n, [, v]) => n + v.length, 0);
  flow.step('1b people with one video in the snapshot', multiVideos, 'no second telling is possible (transcripts not read)', multi.length);

  const shortTellings: ShortEntry[] = [];
  const dupRemovals: DupLogEntry[] = [];
  const dupGroups: DupGroupEntry[] = [];
  const dupPairs: DupPairEntry[] = [];
  const language: LanguageEntry[] = [];
  const preparedByKey = new Map<string, SnapshotRow[]>();
  let afterShort = 0;
  let peopleAfterShort = 0;
  let afterDup = 0;
  let afterLang = 0;

  for (let i = 0; i < multi.length; ) {
    // Group whole people into a batch of about batchVideos videos.
    const batch: Array<[string, SnapshotRow[]]> = [];
    let n = 0;
    while (i < multi.length && (batch.length === 0 || n + multi[i][1].length <= batchVideos)) {
      batch.push(multi[i]);
      n += multi[i][1].length;
      i++;
    }
    const ids = batch.flatMap(([, v]) => v.map((r) => r.video_id));
    const texts = await input.loadTexts(ids);
    for (const [key, vids] of batch) {
      const tokenLists = new Map<string, string[]>();
      const dupTok = new Map<string, string[]>();
      for (const r of vids) {
        const text = texts.get(r.video_id);
        if (text === undefined) throw new Error(`transcript not returned for ${r.video_id}`);
        tokenLists.set(r.video_id, tokensOf(text));
        dupTok.set(r.video_id, dupTokens(text));
      }
      const longEnough = vids.filter((r) => dupTok.get(r.video_id)!.length >= minWords);
      for (const r of vids) if (!longEnough.includes(r)) shortTellings.push({ video_id: r.video_id, person_code: r.person_code, words: dupTok.get(r.video_id)!.length });
      afterShort += longEnough.length;
      if (longEnough.length > 0) peopleAfterShort++;
      const { kept, removals, groups, pairs } = dedupPerson(
        longEnough.map((r) => ({ ...asTelling(r), tokens: dupTok.get(r.video_id)! })), rule, { personCode: vids[0].person_code },
      );
      const byVid = new Map(vids.map((r) => [r.video_id, r]));
      for (const p of pairs) dupPairs.push({ ...p, upload_a: byVid.get(p.a)!.upload_date, upload_b: byVid.get(p.b)!.upload_date });
      for (const d of removals) dupRemovals.push({ ...d, person_code: vids[0].person_code });
      for (const g of groups) dupGroups.push({ ...g, person_code: vids[0].person_code });
      afterDup += kept.length;
      const keptRows = vids.filter((r) => kept.includes(r.video_id));
      const english: SnapshotRow[] = [];
      for (const r of keptRows) {
        const c = checkLanguage(tokenLists.get(r.video_id)!, stopWordMin);
        language.push({ video_id: r.video_id, person_code: r.person_code, ratio: c.ratio, tokens: c.tokens, flagged: c.flagged, borderline: c.borderline });
        if (!c.flagged) english.push(r);
      }
      afterLang += english.length;
      preparedByKey.set(key, english.sort((x, y) => effectiveDateMs(x) - effectiveDateMs(y) || compareStr(x.video_id, y.video_id)));
    }
  }
  flow.step(`1c fewer than ${minWords} words`, afterShort, 'too short to compare (whole transcript, duplicate-rule tokenizer)', peopleAfterShort);
  flow.step(`2 duplicate recordings (>= ${rule.coverageMin} coverage and a ${rule.longRunMin}-word run)`, afterDup, 'same recording posted or cut down more than once; chains are one recording; earliest upload of each group kept', peopleAfterShort);
  flow.step(`3 not English (stop-word ratio < ${stopWordMin})`, afterLang, 'listed and excluded, not translated', [...preparedByKey.values()].filter((v) => v.length > 0).length);

  const cohortKeys = [...preparedByKey.entries()].filter(([, v]) => v.length >= 2);
  const cohortVideos = cohortKeys.reduce((n, [, v]) => n + v.length, 0);
  flow.step('4 people with >= 2 remaining tellings', cohortVideos, 'cannot be compared with a single telling', cohortKeys.length);

  const cohort: PersonOutcome[] = cohortKeys
    .map(([key, prepared]) => {
      const sel = selectCapped(prepared.map(asTelling), key, capSeed, CAP_PER_PERSON);
      const ids = new Set(sel.map((t) => t.video_id));
      return {
        person_key: key,
        person_code: prepared[0].person_code,
        nSnapshot: byPerson.get(key)!.length,
        prepared,
        selected: prepared.filter((r) => ids.has(r.video_id)),
      };
    })
    .sort((a, b) => compareStr(a.person_code, b.person_code));
  const selectedVideos = cohort.reduce((n, p) => n + p.selected.length, 0);
  flow.step(`5 cap of ${CAP_PER_PERSON} tellings per person`, selectedVideos, 'earliest, latest and the two closest to evenly spaced in time; ties by seed', cohort.length);

  language.sort((a, b) => compareStr(a.video_id, b.video_id));
  shortTellings.sort((a, b) => compareStr(a.video_id, b.video_id));
  dupGroups.sort((x, y) => compareStr(x.person_code, y.person_code) || compareStr(x.kept, y.kept));
  dupPairs.sort((x, y) => compareStr(x.person_code, y.person_code) || compareStr(x.a, y.a) || compareStr(x.b, y.b));
  return {
    flow, shortTellings, dupRemovals, dupGroups, dupPairs, language, cohort,
    thresholds: { dupSkipWords: rule.skipWords, dupMinBlock: rule.minBlock, dupCoverageMin: rule.coverageMin, dupLongRunMin: rule.longRunMin, minTellingWords: minWords, stopWordMin, capPerPerson: CAP_PER_PERSON, capSeed },
  };
}

/** Pilot group by number of distinct tellings after dedup and the English check (PROTOCOL section 8a). */
export function pilotGroup(nPrepared: number): PilotGroup | null {
  if (nPrepared < 2) return null;
  if (nPrepared === 2) return '2';
  return nPrepared <= 5 ? '3-5' : '6+';
}

export interface PilotPick {
  person_code: string;
  group: PilotGroup;
  /** Distinct tellings after dedup and the English check (before the cap of 4). */
  n_tellings: number;
}

/**
 * 36 people at random within three equal groups (PROTOCOL section 8a): within each group people are
 * ranked by seedRank(seed, person_code) and the first `perGroup` are taken. Deterministic for a seed and
 * independent of input order. `shortfall` lists groups with fewer eligible people than requested.
 */
export function samplePilot(
  cohort: ReadonlyArray<Pick<PersonOutcome, 'person_code' | 'prepared'>>,
  seed: string,
  perGroup: number = PILOT_PER_GROUP,
): { picks: PilotPick[]; available: Record<PilotGroup, number>; shortfall: Array<{ group: PilotGroup; available: number; wanted: number }> } {
  const byGroup: Record<PilotGroup, PilotPick[]> = { '2': [], '3-5': [], '6+': [] };
  for (const p of cohort) {
    const g = pilotGroup(p.prepared.length);
    if (g) byGroup[g].push({ person_code: p.person_code, group: g, n_tellings: p.prepared.length });
  }
  const picks: PilotPick[] = [];
  const shortfall: Array<{ group: PilotGroup; available: number; wanted: number }> = [];
  const available = { '2': 0, '3-5': 0, '6+': 0 } as Record<PilotGroup, number>;
  for (const g of PILOT_GROUPS) {
    const ranked = [...byGroup[g]].sort((a, b) => compareStr(seedRank(seed, a.person_code), seedRank(seed, b.person_code)) || compareStr(a.person_code, b.person_code));
    available[g] = ranked.length;
    if (ranked.length < perGroup) shortfall.push({ group: g, available: ranked.length, wanted: perGroup });
    picks.push(...ranked.slice(0, perGroup).sort((a, b) => compareStr(a.person_code, b.person_code)));
  }
  return { picks, available, shortfall };
}

export const DUP_PAIRS_HEADER = ['person_code', 'video_id_a', 'video_id_b', 'upload_date_a', 'upload_date_b', 'coverage', 'longest_run', 'words_a', 'words_b', 'same_recording'] as const;

/** out/dup_pairs_scored.csv: every pair that passed the pre-filter; ids, upload dates, coverage, longest run, word counts (no titles, no text). */
export function dupPairsCsv(entries: readonly DupPairEntry[]): string {
  return csvText(DUP_PAIRS_HEADER, entries.map((e) => [e.person_code, e.a, e.b, e.upload_a ?? '', e.upload_b ?? '', e.coverage.toFixed(4), e.longest_run, e.words_a, e.words_b, e.same]));
}

export const SHORT_HEADER = ['video_id', 'person_code', 'words'] as const;

/** out/s1_short_tellings.csv: tellings under the minimum length. */
export function shortTellingsCsv(entries: readonly ShortEntry[]): string {
  return csvText(SHORT_HEADER, entries.map((e) => [e.video_id, e.person_code, e.words]));
}
