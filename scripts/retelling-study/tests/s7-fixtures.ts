/**
 * Hand-made fixtures for the S7 tests: tiny people and pairs whose numbers can be worked out on paper. Not a *.test.ts file. No real data.
 */
import type { AlignedRow, PairData, PersonData, Part, Ruling } from '../s7/model';

/**
 * Mini-notation for the rows of one part of one pair. Letters give the code and how many rows of it:
 *   C consistent, S similar, K contradictory confirmed by the owner, k contradictory rejected by the owner, U contradictory not yet ruled on,
 *   O omitted (a detail in the earlier telling only), N new (a detail in the later telling only), T other (two details).
 * Every detail is volunteered. Two-detail rows hold 2 details, O and N hold 1.
 */
export type Spec = Partial<Record<'C' | 'S' | 'K' | 'k' | 'U' | 'O' | 'N' | 'T', number>>;

const TWO = (code: AlignedRow['code'], part: Part, ruling: Ruling | null = null): AlignedRow => ({ code, hasA: true, hasB: true, part, originA: 'VOLUNTEERED', originB: 'VOLUNTEERED', ruling });

export function rowsOf(part: Part, spec: Spec): AlignedRow[] {
  const out: AlignedRow[] = [];
  const rep = (n: number | undefined, f: () => AlignedRow) => { for (let i = 0; i < (n ?? 0); i++) out.push(f()); };
  rep(spec.C, () => TWO('CONSISTENT', part));
  rep(spec.S, () => TWO('SIMILAR', part));
  rep(spec.K, () => TWO('CONTRADICTORY', part, 'confirmed'));
  rep(spec.k, () => TWO('CONTRADICTORY', part, 'rejected'));
  rep(spec.U, () => TWO('CONTRADICTORY', part, 'unreviewed'));
  rep(spec.O, () => ({ code: 'OMITTED', hasA: true, hasB: false, part, originA: 'VOLUNTEERED', originB: null, ruling: null }));
  rep(spec.N, () => ({ code: 'NEW', hasA: false, hasB: true, part, originA: null, originB: 'VOLUNTEERED', ruling: null }));
  rep(spec.T, () => TWO('OTHER', part));
  return out;
}

export function pair(nde: Spec, bs: Spec, extra: Partial<PairData> = {}): PairData {
  return { kind: 'consecutive', rows: [...rowsOf('NDE', nde), ...rowsOf('BACKSTORY', bs)], yearsAll: null, yearsStated: null, lengthDiffWords: null, ...extra };
}

export function person(key: string, pairs: PairData[], extra: Partial<PersonData> = {}): PersonData {
  return { key, snapshotVideos: 2, setPieceShare: null, pairs, tellings: [], ...extra };
}
