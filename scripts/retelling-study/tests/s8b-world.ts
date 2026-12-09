/**
 * Synthetic world for the S8b (section 8b audit) tests: the S6 world (made-up transcripts, details, alignments) with the S3 and S4 runs marked scope "full".
 * Not a *.test.ts file. No real text.
 */
import { IDS, makeWorld, type World, type WorldOptions } from './s6-world';

export { IDS };
export const RUNS = { s3: IDS.s3, s4: IDS.s4 };

export function makeFullWorld(o: WorldOptions = {}): World {
  const w = makeWorld(o);
  for (const r of w.f.tables.rt_runs as Array<Record<string, unknown>>) if (r.stage === 'S3' || r.stage === 'S4') r.scope = 'full';
  return w;
}
