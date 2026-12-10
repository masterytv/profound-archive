/** Runs every S7 calculation on an assembled input. Pure. */
import type { Assembled } from './assemble';
import { BOOTSTRAP_SEED } from './config';
import { confirmatory, type ConfirmatoryResults } from './confirmatory';
import { codeShares, newByOrigin, relations, telling, type NewByOrigin, type RelationRow, type ShareRow, type TemplateLater, type TrendRow } from './exploratory';
import { gateOf, type Gate } from './gate';
import { personsRepeatsAsOther } from './model';

export interface S7Results {
  assembled: Omit<Assembled, 'persons'> & { people: number };
  confirmatory: ConfirmatoryResults;
  /** People and pairs behind C1 / C2 (people with a pair that has volunteered details in both parts). */
  usable: { people: number; pairs: number };
  shares: ShareRow[];
  relations: RelationRow[];
  newByOrigin: NewByOrigin;
  trends: TrendRow[];
  templateLater: TemplateLater;
  /** The seed actually used. */
  seed: string;
  /**
   * align-v4 runs only (S4-LOOKUP-DESIGN.md §6, the departure from AI-CONS): the code shares and C1 / C2 again with every repeat read as
   * OTHER on its own side (AI-CONS's reading) instead of taking its head's code. $0: the repeat links are stored.
   */
  sensitivityRepeatsAsOther?: { shares: ShareRow[]; c1: ConfirmatoryResults['c1']; c2: ConfirmatoryResults['c2'] };
  /** Which decisions may be printed, and the labels the whole output carries. */
  gate: Gate;
}

export interface AnalyseOptions {
  /** Required, no default: whether the run is the full re-run (RunMeta.confirmatory). A pilot or long-run run is labelled and gets no decision. */
  confirmatoryRun: boolean;
  notConfirmatoryReason?: string | null;
  /** Bootstrap seed; default is the recorded preregistered one. Any other seed labels the output "not the preregistered analysis". */
  seed?: string;
}

export function analyse(a: Assembled, o: AnalyseOptions): S7Results {
  const seed = o.seed ?? BOOTSTRAP_SEED;
  const { results, people } = confirmatory(a.persons, seed);
  const { persons, ...rest } = a;
  const t = telling(persons, seed);
  return {
    assembled: { ...rest, people: persons.length },
    confirmatory: results,
    usable: { people: people.length, pairs: people.reduce((s, p) => s + p.pairs, 0) },
    shares: codeShares(persons, seed),
    relations: relations(persons, seed),
    newByOrigin: newByOrigin(persons, seed),
    trends: t.trends,
    templateLater: t.templateLater,
    seed,
    ...(persons.some((p) => p.pairs.some((pr) => pr.rows.some((r) => r.v4 !== undefined))) ? (() => {
      const other = personsRepeatsAsOther(persons);
      const conf = confirmatory(other, seed).results;
      return { sensitivityRepeatsAsOther: { shares: codeShares(other, seed), c1: conf.c1, c2: conf.c2 } };
    })() : {}),
    gate: gateOf({ confirmatoryRun: o.confirmatoryRun, notConfirmatoryReason: o.notConfirmatoryReason, seed, unreviewed: a.contradictions.unreviewed + (a.contradictions.v3?.unreviewedRecoded ?? 0) }),
  };
}
