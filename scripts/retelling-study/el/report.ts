/**
 * Plain-text report of an elements analysis (aggregates only; PROTOCOL 11 and 12). Pure. Wording follows the study's reporting language:
 * "described again", "not mentioned", "added". No per-person figure, ranking or list, and none of the words the protocol bans.
 */
import type { Proportion } from '../../book-tally/lib/stats';
import { ANALYSIS } from './checklist';
import { PAIR_KINDS, SETS, type Analysis, type Cell, type Measure, type PairKind } from './analyze-logic';

export interface ReportMeta {
  runId: string;
  model: string | null;
  promptSha256: string | null;
  scope: string | null;
  s2RunId: string | null;
}

const pct = (x: number | null): string => (x === null ? 'n/a' : `${(x * 100).toFixed(1)}%`);
const interval = (lo: number | null, hi: number | null): string => (lo === null || hi === null ? 'n/a' : `${pct(lo)} to ${pct(hi)}`);
const prop = (p: Proportion): string => (p.n === 0 ? 'n/a (no elements)' : `${pct(p.p)} (${p.k}/${p.n}; Wilson ${interval(p.lo, p.hi)})`);
const meas = (m: Measure): string => (m.n === 0 ? 'n/a (no elements)' : `${pct(m.p)} (${m.k}/${m.n}; Wilson ${interval(m.lo, m.hi)}; people-bootstrap ${m.boot ? interval(m.boot.lo, m.boot.hi) : 'n/a'})`);

function cellRows(label: string, c: Cell): string[] {
  if (c.suppressed) return [`| ${label} | ${c.people} | ${c.pairs} | not shown (${HIDDEN}) | | |`];
  return [`| ${label} | ${c.people} | ${c.pairs} | ${meas(c.retention)} | ${meas(c.additionShare)} | ${meas(c.overlap)} |`];
}

/** Why a cell or figure is not shown. */
const HIDDEN = `fewer than ${ANALYSIS.minPeople} people behind it, or withheld so that a hidden figure cannot be worked out from the totals and the other rows`;
const HEAD = ['| group | people | pairs | described again (retention) | added (share of the later telling\'s described elements) | overlap (shared / either) |', '|---|---|---|---|---|---|'];

export function reportMarkdown(a: Analysis, meta: ReportMeta): string {
  const f = a.flow;
  const L: string[] = [];
  L.push(`# NDE elements study: group-level results (${meta.runId})`, '');
  L.push('Aggregates only. Elements "not mentioned" in a telling does not mean they did not happen. Intervals: Wilson 95% (treats elements as independent, so too narrow) and a 95% interval from resampling people (the one to read).', '');
  L.push(`Run ${meta.runId}${meta.scope ? ` (${meta.scope})` : ''}; model ${meta.model ?? 'n/a'}; prompt ${meta.promptSha256 ? meta.promptSha256.slice(0, 12) : 'n/a'}; S2 run for experiencer-only input: ${meta.s2RunId ?? 'none'}.`, '');
  L.push('## Flow', '');
  L.push(`- tellings in the plan: ${f.tellings}; with a usable answer: ${f.withAnswer}`);
  for (const [why, n] of Object.entries(f.withoutAnswer).sort()) L.push(`  - without a usable answer, ${why}: ${n === null ? 'fewer than 5' : n}`);
  L.push(`- people: ${f.people}; pairs: ${f.pairs.consecutive} consecutive, ${f.pairs.first_last} first-to-last (never pooled with each other)`);
  L.push(f.items ? `- item answers of the usable tellings (33 NDE elements each): described ${f.items.described}, not described ${f.items.not_described}, unclear ${f.items.unclear}, invalid (left out of the pairs) ${f.items.invalid}` : `- item answers of the usable tellings: not shown (${HIDDEN})`);
  L.push(`- years between tellings from: stated recording dates ${f.dateBasis.stated} pairs, upload dates ${f.dateBasis.upload} pairs; story length from: experiencer words ${f.lengthBasis.experiencer} pairs, transcript words ${f.lengthBasis.transcript} pairs`, '');
  const asked = (x: Analysis['askedShare'][string] | undefined): string => (x === undefined ? 'n/a (none described)' : 'suppressed' in x ? `not shown (${HIDDEN})` : prop(x));
  L.push(`Described answers that were only given in answer to a question that names the element: ${asked(a.askedShare.all)}.`);
  for (const [g, name] of [['greyson', 'Greyson topics'], ['other', 'other features'], ['distressing', 'distressing features']] as const) L.push(`- ${name}: ${asked(a.askedShare[g])}`);
  L.push('');
  for (const kind of PAIR_KINDS) {
    const name = kind === 'consecutive' ? 'consecutive pairs' : 'first-to-last pairs';
    L.push(`## ${name}`, '', '### By element group', '', ...HEAD);
    for (const s of SETS) L.push(...cellRows(s.label, a.byKindAndSet[kind][s.id]));
    L.push('', '### By years between the tellings (all 33 elements)', '', ...HEAD);
    for (const b of ANALYSIS.yearBands) L.push(...cellRows(b.label, a.byYears[kind][b.label]));
    L.push('', `### Length-matched pairs (story length within ${ANALYSIS.lengthMatchMaxShare * 100}%) against the rest (all 33 elements)`, '', ...HEAD);
    L.push(...cellRows('length-matched', a.byLength[kind].matched), ...cellRows('not length-matched', a.byLength[kind].other));
    L.push('', '### Volunteered elements only (an element the EARLIER telling gave only in answer to a question that names it is left out; a later mention counts as described again whether or not it was asked)', '', ...HEAD, ...cellRows('volunteered only', a.volunteered[kind]), '');
    const cc = a.contradictionCandidates[kind];
    L.push('### Element-level contradiction candidates (counts of pairs; each is to be reviewed by a person before it counts; "at least")', '');
    for (const k of Object.keys(cc.pairsCompared)) {
      L.push(cc.pairsCompared[k] === null ? `- ${k}: not shown (${HIDDEN})` : `- ${k}: ${cc.candidates[k]} candidate pair(s) of ${cc.pairsCompared[k]} compared`);
    }
    L.push('');
  }
  return L.join('\n');
}

export type { PairKind };
