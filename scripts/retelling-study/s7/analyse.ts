/** Runs every S7 calculation on an assembled input. Pure. */
import type { Assembled } from './assemble';
import { confirmatory, type ConfirmatoryResults } from './confirmatory';
import { codeShares, newByOrigin, relations, telling, type NewByOrigin, type RelationRow, type ShareRow, type TemplateLater, type TrendRow } from './exploratory';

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
  seed: string | null;
}

export function analyse(a: Assembled, seed?: string): S7Results {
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
    seed: seed ?? null,
  };
}
