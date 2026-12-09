/** Runs every S7 calculation on an assembled input. Pure. */
import type { Assembled } from './assemble';
import { BOOTSTRAP_SEED } from './config';
import { confirmatory, type ConfirmatoryResults } from './confirmatory';
import { codeShares, newByOrigin, relations, telling, type NewByOrigin, type RelationRow, type ShareRow, type TemplateLater, type TrendRow } from './exploratory';
import { gateOf, type Gate } from './gate';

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
    gate: gateOf({ confirmatoryRun: o.confirmatoryRun, notConfirmatoryReason: o.notConfirmatoryReason, seed, unreviewed: a.contradictions.unreviewed + (a.contradictions.v3?.unreviewedRecoded ?? 0) }),
  };
}
