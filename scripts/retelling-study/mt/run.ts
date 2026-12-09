/**
 * S3 model test CLI (see core.ts). Everything it writes stays under out/model-test/ (gitignored); nothing touches the database.
 *
 *   passages     pick the passages: the owner's complete S3 marks on the v2 page (--owner-marks, an export of the marks8a
 *                collection) and the words those cards showed (out/pilot-marking/items.json)
 *   estimate     expected and worst-case cost of the answers not yet collected; needs --budget-usd; spends nothing
 *   run          asks each model for each passage not yet answered; refuses when the worst case exceeds --budget-usd and stops
 *                before any call that could take the actual spend over it
 *   build-page   the blind marking page data (out/model-test/page/) and its key (out/model-test/key.json, never published)
 *   score        per model: one fact, stated in the marked words, both, quote validity, lines per passage, cost (--export)
 *
 * Model ids: MT_MODEL_ANTHROPIC, MT_MODEL_OPENAI, MT_MODEL_GEMINI, MT_MODEL_GEMINI_B.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { CliError, helpText, isDirectRun, parseCli, runCli, str, type OptDef } from '../lib/cli';
import { sha256Hex } from '../lib/hash';
import { parseJsonLine } from '../s1/import-dup-marks';
import { ARMS, ARM_ENV, MT_SOURCE_BUILD, buildPage, costUsd, estimate, marksOf, setMarksOf, ownerS3Refs, passagesOf, priceOf, score, systemPrompt, userMessage, type Arm, type Passage, type Raw } from './core';
import { CALLERS, type Caller } from './providers';

const ROOT = path.join(__dirname, '..');
export const MT_DIR = path.join(ROOT, 'out', 'model-test');
const EXTRACT_V2 = path.join(ROOT, 'prompts', 'extract-v2.md');
const PAGE_HTML = path.join(__dirname, 'model-test-marking.html');
const PILOT_PAGE_HTML = path.join(ROOT, 's6', 'pilot-marking.html');

const OPTIONS: Record<string, OptDef> = {
  'owner-marks': { type: 'string', help: 'passages: export of the marks8a collection (JSON lines) holding the owner\'s S3 marks' },
  'budget-usd': { type: 'string', help: 'estimate / run: the cap in US dollars (the owner\'s yes)' },
  export: { type: 'string', help: 'score: export of the mtmarks collection (JSON lines)' },
  'owner-uid': { type: 'string', help: 'score: count only this marker\'s answers (default: all answers on the page; the owner is the only marker)' },
  dir: { type: 'string', help: `working folder (default ${MT_DIR}; keep it under out/)` },
};

const readLines = (file: string): unknown[] => readFileSync(file, 'utf8').split(/\r?\n/).map((l) => parseJsonLine(l)).filter((x) => x !== null);
export const modelsFromEnv = (env: NodeJS.ProcessEnv = process.env): Record<Arm, string> => Object.fromEntries(ARMS.map((a) => {
  const v = env[ARM_ENV[a]];
  if (!v) throw new CliError(`${ARM_ENV[a]} is not set (the model id of the ${a} arm)`);
  priceOf(v);
  return [a, v];
})) as Record<Arm, string>;

export function readRaws(dir: string): Raw[] {
  const f = path.join(dir, 'raw.jsonl');
  return existsSync(f) ? readLines(f) as Raw[] : [];
}
const answered = (raws: readonly Raw[], arm: Arm, model: string, ref: string) => raws.some((r) => r.arm === arm && r.model === model && r.ref === ref && !r.error);
const budgetOf = (v: string | boolean | undefined): number => {
  const b = Number(str(v));
  if (!Number.isFinite(b) || b <= 0) throw new CliError('--budget-usd <dollars> is required');
  return b;
};

export interface Deps { log?: (l: string) => void; callers?: Record<Arm, Caller>; env?: NodeJS.ProcessEnv }

export async function main(argv: string[], deps: Deps = {}): Promise<void> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const [cmd, ...rest] = argv;
  const parsed = parseCli(rest, OPTIONS);
  if (!cmd || parsed.help || !['passages', 'estimate', 'run', 'build-page', 'score'].includes(cmd)) {
    log(helpText('mt/run.ts <passages|estimate|run|build-page|score>', 'S3 model test: three cheap models on the passages of the owner\'s finished S3 cards.', OPTIONS));
    return;
  }
  const dir = path.resolve(str(parsed.values.dir) ?? MT_DIR);
  mkdirSync(dir, { recursive: true });
  const passagesFile = path.join(dir, 'passages.json');

  if (cmd === 'passages') {
    const marks = str(parsed.values['owner-marks']);
    if (!marks) throw new CliError('--owner-marks <file> is required');
    const refs = ownerS3Refs(readLines(marks));
    if (refs.length === 0) throw new CliError(`no complete owner S3 marks on build ${MT_SOURCE_BUILD} in ${marks}`);
    const items = JSON.parse(readFileSync(path.join(ROOT, 'out', 'pilot-marking', 'items.json'), 'utf8')) as { build_id?: string; items: unknown[] };
    const ps = passagesOf(items, refs);
    writeFileSync(passagesFile, JSON.stringify(ps));
    log(`${ps.length} passages (the owner's complete S3 cards on build ${MT_SOURCE_BUILD}); mean marked words ${(ps.reduce((s, p) => s + p.quote.split(/\s+/).length, 0) / ps.length).toFixed(1)}; written to ${passagesFile}`);
    return;
  }

  if (!existsSync(passagesFile)) throw new CliError(`${passagesFile} not found: run "passages" first`);
  const passages = JSON.parse(readFileSync(passagesFile, 'utf8')) as Passage[];
  const system = systemPrompt(readFileSync(EXTRACT_V2, 'utf8'));
  const promptSha = sha256Hex(system);

  if (cmd === 'estimate' || cmd === 'run') {
    const models = modelsFromEnv(deps.env);
    const budget = budgetOf(parsed.values['budget-usd']);
    const raws = readRaws(dir);
    const spent = raws.reduce((s, r) => s + r.cost_usd, 0);
    const e = estimate(system, passages, models, (arm, ref) => !answered(raws, arm, models[arm], ref));
    log(`MODEL TEST ${cmd}: prompt sha256 ${promptSha.slice(0, 12)}, ${passages.length} passages, spent so far $${spent.toFixed(4)}`);
    for (const a of e.perArm) log(`  ${a.arm} (${a.model}): ${a.requests} requests to go; expected $${a.expectedUsd.toFixed(4)} (2,000 output tokens each, reasoning included); worst case $${a.worstUsd.toFixed(4)} (every answer at max tokens)`);
    log(`  TOTAL expected $${e.expectedUsd.toFixed(4)}, worst case $${e.worstUsd.toFixed(4)}; cap $${budget.toFixed(2)}`);
    if (spent + e.worstUsd > budget) throw new CliError(`the worst case ($${(spent + e.worstUsd).toFixed(4)} including what is spent) exceeds the cap $${budget.toFixed(2)}; nothing was sent`);
    if (cmd === 'estimate') { log('estimate only: nothing was sent'); return; }
    const callers = deps.callers ?? CALLERS;
    let total = spent;
    for (const arm of ARMS) {
      const model = models[arm];
      for (const p of passages) {
        if (answered(readRaws(dir), arm, model, p.ref)) continue;
        const worst = costUsd(model, Math.ceil((system.length + userMessage(p).length) / 3.5) + 500, 8000);
        if (total + worst > budget) throw new CliError(`stopping: the next call could take the spend ($${total.toFixed(4)}) over the cap`);
        const row: Raw = { ref: p.ref, arm, model, prompt_sha256: promptSha, text: '', input_tokens: 0, output_tokens: 0, cost_usd: 0 };
        try {
          const a = await callers[arm](model, system, userMessage(p));
          Object.assign(row, a, { cost_usd: costUsd(model, a.input_tokens, a.output_tokens) });
        } catch (err) {
          row.error = String((err as Error).message ?? err).slice(0, 300);
        }
        total += row.cost_usd;
        appendFileSync(path.join(dir, 'raw.jsonl'), JSON.stringify(row) + '\n');
        log(`  ${arm} ${p.ref}: ${row.error ? `ERROR ${row.error}` : `${row.input_tokens} in, ${row.output_tokens} out, $${row.cost_usd.toFixed(5)}`}`);
      }
    }
    const after = readRaws(dir);
    const failedNow = ARMS.flatMap((a) => passages.filter((p) => !answered(after, a, models[a], p.ref)).map((p) => `${a} ${p.ref}`));
    log(`done: actual spend $${total.toFixed(4)} (from each response's usage at the shared price-table rates)${failedNow.length ? `; without an answer: ${failedNow.join(', ')} (run again to retry them)` : ''}`);
    return;
  }

  if (cmd === 'build-page') {
    const models = modelsFromEnv(deps.env);
    const b = buildPage(passages, readRaws(dir), models);
    for (const l of b.report) log(l);
    const pageDir = path.join(dir, 'page');
    mkdirSync(pageDir, { recursive: true });
    const pilot = readFileSync(PILOT_PAGE_HTML, 'utf8');
    const box = /const ONE_FACT_RULES=`([\s\S]*?)`;/.exec(pilot);
    if (!box) throw new CliError('the rules box was not found in s6/pilot-marking.html');
    const html = readFileSync(PAGE_HTML, 'utf8').replace('/*ONE_FACT_RULES*/``', '`' + box[1] + '`');
    if (html === readFileSync(PAGE_HTML, 'utf8')) throw new CliError('the page has no rules-box placeholder');
    writeFileSync(path.join(pageDir, 'index.html'), html);
    writeFileSync(path.join(pageDir, 'items.json'), JSON.stringify(b.items));
    writeFileSync(path.join(dir, 'key.json'), JSON.stringify(b.key));
    log(`wrote ${pageDir}/index.html and items.json (publish these two) and ${dir}/key.json (never published)`);
    return;
  }

  // score
  const exp = str(parsed.values.export);
  if (!exp) throw new CliError('--export <file> is required');
  const key = JSON.parse(readFileSync(path.join(dir, 'key.json'), 'utf8'));
  const marks = marksOf(readLines(exp), key.build_id, str(parsed.values['owner-uid']));
  const setMarks = setMarksOf(readLines(exp), key.build_id, str(parsed.values['owner-uid']));
  const s = score(key, marks, readRaws(dir), setMarks);
  const pct = (x: number) => `${(100 * x).toFixed(0)}%`;
  log(`MODEL TEST SCORE, build ${key.build_id}: ${marks.length} of ${Object.keys(key.lines).length} lines and ${setMarks.length} of ${Object.keys(key.sets ?? {}).length} sets marked; "can't tell" counts as not yes`);
  for (const a of s) {
    log(`  ${a.arm} (${a.model}): ${a.lines} lines (${a.linesPerPassage.toFixed(1)} per passage), ${a.marked} marked`);
    log(`    one single fact: ${a.oneFact.yes}/${a.oneFact.n} = ${pct(a.oneFact.rate)} (95% ${pct(a.oneFact.ci[0])}-${pct(a.oneFact.ci[1])})`);
    log(`    stated in the marked words: ${a.stated.yes}/${a.stated.n} = ${pct(a.stated.rate)} (95% ${pct(a.stated.ci[0])}-${pct(a.stated.ci[1])})`);
    log(`    both: ${a.bothYes.yes}/${a.bothYes.n} = ${pct(a.bothYes.rate)} (95% ${pct(a.bothYes.ci[0])}-${pct(a.bothYes.ci[1])})`);
    log(`    leaves out nothing (per passage, its set of lines): ${a.complete.yes}/${a.complete.n} = ${pct(a.complete.rate)} (95% ${pct(a.complete.ci[0])}-${pct(a.complete.ci[1])})`);
    log(`    quote found in the marked words (code): ${a.quoteValid.yes}/${a.quoteValid.n} = ${pct(a.quoteValid.rate)}; cost $${a.costUsd.toFixed(4)}`);
  }
}

if (isDirectRun('mt/run') || isDirectRun('mt\\run')) runCli(main);
