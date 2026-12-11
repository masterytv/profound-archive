/**
 * The align-v4 test world (shared by s4-v4-pipeline.test.ts and s4-v4-insession.test.ts): the v3 world up to S3, an align-v3 chain whose map
 * run gives the same-event verdicts, and an answerer for every align-v4 step. Not a *.test.ts file, so vitest does not collect it.
 */
import { expect } from 'vitest';
import { planCompose, planV3Step, recordCompose, writeCompose, V3NoRequests } from '../s4/v3-stage';
import type { StepName } from '../s4/v3-logic';
import { planV4Step, V4NoRequests, type V4Step } from '../s4/v4-stage';
import { alignAnswer, ENV, HAIKU, SHAFILE, worldUpToS3, type Answerer } from './v3-world';

export const SE = 'rt-v4se';
export const BASE = 'rt-v4-t';
export const RECALL_SE = 'rt-v4ser';
export const RECALL = 'rt-v4-r';
export const START_BACK = 'So the accident happened on a rainy night';
export const START_NDE = 'The doctors said my heart stopped on the table';
export const Q1 = 'the accident happened on a rainy night in March';
export const Q2 = 'The doctors said my heart stopped on the table';
export const FLOATED = 'Then I floated above my body and saw them working';
export const mapYes = JSON.stringify({
  same_event: 'yes', event_quote_a: START_NDE, event_quote_b: START_NDE,
  parts: [{ label: 'the accident', start_quote_a: START_BACK, start_quote_b: START_BACK }, { label: 'heart and tunnel', start_quote_a: START_NDE, start_quote_b: START_NDE }],
});

export const idsOf = (user: string, re: RegExp) => [...user.matchAll(re)].map((m) => m[1]);
export const ans = (id: string, answer: string, quote: string | null, subtype: string | null = null, bLine: string | null = 'b line') => ({ id, answer, subtype, quote, b_line: answer === 'not_said' || answer === 'not_reached' ? null : bLine });

/**
 * enrich: D3 repeats D2 in every telling; telling c1's answer never parses (enrich_failed). Look-up, by pair index:
 *   p0  D2 contradicts both ways (final by code; contra keeps it)
 *   p1  A's D1 finds a passage no detail covers (a supplementary candidate, decided by the code prompt); D2 same / changed (disagree)
 *   p2  A's D1 not_said, B's not_reached; A's D2 quote is not in the transcript (1 of 2 heads failed: a bad answer, used head by head after
 *       the retries), B's D2 not_said
 *   other pairs: D1 same both ways (final), D2 same / changed MORE_SPECIFIC (to the code prompt)
 * The world's pairs: p0 a1-a2, p1 c1-c2, p2 c2-c3, p3 c1-c3 (c1's enrich fails: passages that land on its details cannot be linked).
 * arm E: as the primary, except p0's B -> A D2 changed (a disagreement the primary's code run never decided: arm_e_undecided).
 */
export function v4Answers(armE = false): Answerer {
  return (pass, key, _attempt, user) => {
    switch (pass) {
      case 's4m': return mapYes;
      case 's4a': return alignAnswer(user, []);
      case 's4q': return JSON.stringify({ proposals: [] });
      case 's4n': {
        if (key.startsWith('c1-')) return 'not json';
        const now = user.slice(user.indexOf('Details to rewrite now'));
        return JSON.stringify({ details: idsOf(now, /"id":"(D\d+)"/g).map((id) => ({ id, line: `line of ${id}`, kind: 'fact', corrects: null, same_as: id === 'D3' ? 'D2' : null })) });
      }
      case 's4l': case 's4h': {
        const [p, dir] = [Number(/^p(\d+)-/.exec(key)![1]), key.split('-')[1][0]];
        const ids = idsOf(user.slice(0, user.indexOf('Telling B, transcript')), /"id":"(D\d+)"/g);
        return JSON.stringify({ answers: ids.map((id) => {
          if (id === 'D1') {
            if (p === 1 && dir === 'a') return ans(id, 'same', FLOATED, null, 'floated above the body');
            if (p === 2) return dir === 'a' ? ans(id, 'not_said', Q1) : ans(id, 'not_reached', null);
            return ans(id, 'same', Q1);
          }
          if (p === 0) return armE && dir === 'b' ? ans(id, 'changed', Q2, 'LESS_SPECIFIC') : ans(id, 'contradicts', Q2);
          if (p === 2) return dir === 'a' ? ans(id, 'same', 'words that are nowhere in this transcript at all') : ans(id, 'not_said', Q2);
          return dir === 'a' ? ans(id, 'same', Q2) : ans(id, 'changed', Q2, 'MORE_SPECIFIC');
        }) });
      }
      case 's4o': {
        // pairs listed one by one: a supplementary side (its description is the b_line) is CONSISTENT, anything else SIMILAR
        const listed = [...user.matchAll(/^- (A\d+) and (B\d+)$/gm)].map((m) => [m[1], m[2]]);
        const desc = (id: string) => (new RegExp(`"id":"${id}","description":"([^"]*)"`).exec(user) ?? [])[1] ?? '';
        const used = new Set<string>();
        const pairs: Array<Record<string, unknown>> = [];
        for (const [a, b] of [...listed].sort((x, y) => Number(desc(y[1]).includes('floated')) - Number(desc(x[1]).includes('floated')))) {
          if (used.has(a) || used.has(b)) continue;
          used.add(a); used.add(b);
          pairs.push(desc(b).includes('floated') ? { a_id: a, b_id: b, change_code: 'CONSISTENT', similar_subtype: null } : { a_id: a, b_id: b, change_code: 'SIMILAR', similar_subtype: 'MORE_SPECIFIC' });
        }
        return alignAnswer(user, pairs as never);
      }
      case 's4x': return JSON.stringify({ answer: 'keep', similar_subtype: null, reason: 'x' });
      default: throw new Error(`pass ${pass}`);
    }
  };
}

export async function runV3(w: Awaited<ReturnType<typeof worldUpToS3>>, base: string, steps: StepName[], o: { recall?: boolean; upstream?: string; env?: Record<string, string>; sampleSize?: number; compose?: boolean }) {
  for (const step of steps) {
    try {
      const p = await planV3Step(w.ctx, { step, mode: 'pilot', base, upstream: step === 'map' ? o.upstream : undefined, recall: o.recall === true, pilotShaFile: SHAFILE, env: o.env ?? ENV, sampleSize: o.sampleSize });
      expect(await w.cycle(p.def, p.params)).toBe('completed');
    } catch (e) { if (!(e instanceof V3NoRequests)) throw e; }
  }
  if (o.compose) { const c = await planCompose(w.ctx, { mode: 'pilot', base, recall: false, env: o.env ?? ENV }); await recordCompose(w.ctx, c, { script: 't', gitSha: null }); await writeCompose(w.ctx, c); }
}

export async function runV4(w: Awaited<ReturnType<typeof worldUpToS3>>, base: string, steps: V4Step[], o: { sameEventRun?: string; recall?: boolean; upstream?: string; arm?: 'e'; env?: Record<string, string>; sampleSize?: number }) {
  const skipped: V4Step[] = [];
  for (const [i, step] of steps.entries()) {
    try {
      const p = await planV4Step(w.ctx, { step, mode: 'pilot', base, sameEventRun: i === 0 ? o.sameEventRun : undefined, upstream: o.upstream, recall: o.recall === true, arm: o.arm, pilotShaFile: SHAFILE, env: o.env ?? ENV, sampleSize: o.sampleSize });
      expect(await w.cycle(p.def, p.params)).toBe('completed');
    } catch (e) { if (!(e instanceof V4NoRequests)) throw e; skipped.push(step); }
  }
  return skipped;
}

export const RECALL_ENV = { ...ENV, RT_MODEL_RECALL: HAIKU };

export async function world(answerer: Answerer = v4Answers()) {
  const w = await worldUpToS3(answerer);
  // the same-event step: a completed align-v3 chain (its map run is what align-v4 reuses), and a v3 recall check of it for the recall map
  await runV3(w, SE, ['map', 'parts', 'contra1', 'propose', 'code', 'contra2'], { upstream: w.s3RunId, compose: true });
  return w;
}

/** A world with two code requests: pair p0 is looked up like an ordinary pair (D2 same / changed, to the code prompt) instead of contradicting both ways. */
export const twoCodeRequests: Answerer = (pass, key, attempt, user) => v4Answers()(pass, pass === 's4l' || pass === 's4h' ? key.replace(/^p0-/, 'p9-') : key, attempt, user);
