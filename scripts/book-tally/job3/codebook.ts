/**
 * Job 3: codebook coding. Loads an approved codebook (codebook/codebook-v1.json by default, or
 * codebook-v2.json, a small supplement with 9 new questions), checks its shape, and renders the
 * prompt and schema sent with every request. Pure apart from reading the files.
 *
 * Every video gets ONE request. It lists the facts (v1: f0..f6; v2 has none) and every codebook
 * item (or only the chosen subset, see selectItems), and the model answers each one: addressed or
 * not, then yes/no/mixed (a "yn" item) or 1..max_choices listed answers (an "mc" item; v1 allows 3
 * for all, v2 sets it per item, 1 = single choice), always with a verbatim quote.
 * See codebook/codebook-v1.md and codebook-v2.md.
 */
import { readFileSync } from 'fs';
import path from 'path';
import { computePromptHash, loadPrompt, promptRow, renderPrompt, PROMPTS_DIR, type PromptFile } from '../lib/prompts';
import type { JsonSchema } from '../job1/schema';

export const CODEBOOK_DIR = path.join(__dirname, '..', 'codebook');
/** The default (and frozen) codebook. */
export const CODEBOOK_VERSION = 'codebook-v1';
export const PROMPT_NAME = 'codebook-v1';
/** Every codebook version the scripts accept for --codebook. Each has codebook/<v>.json and prompts/<v>.md + .schema.json. */
export const CODEBOOK_VERSIONS = ['codebook-v1', 'codebook-v2'] as const;
/** Channels whose videos are left out of the book's numbers (the channel was deleted from YouTube). */
export const EXCLUDED_CHANNELS = ['Life After Life NDE'] as const;

export function assertKnownVersion(version: string): string {
  if (!(CODEBOOK_VERSIONS as readonly string[]).includes(version)) throw new Error(`unknown codebook "${version}"; expected one of ${CODEBOOK_VERSIONS.join(', ')}`);
  return version;
}

/** Table that holds the coded answers of a codebook: v1 keeps its original table; later versions get their own (new migration). */
export function codedTable(version: string): string {
  assertKnownVersion(version);
  return version === CODEBOOK_VERSION ? 'bt_coded_answers' : `bt_coded_answers_${version.replace(/^codebook-/, '')}`;
}

/** Suffix for output file names, so a later codebook never overwrites v1's files ('' for v1, '_v2' for codebook-v2). */
export function outputSuffix(version: string): string {
  assertKnownVersion(version);
  return version === CODEBOOK_VERSION ? '' : `_${version.replace(/^codebook-/, '')}`;
}
/** The answer code every multiple-choice item accepts in addition to its own list. */
export const OTHER = 'other';

export type ItemType = 'yn' | 'mc';

export interface Choice { code: string; label: string }

export interface Subgroup {
  /** A fact key, e.g. "f0" or "f2". */
  fact: string;
  /** For a multiple-choice fact (f0): the choice that defines the subgroup. */
  choice?: string;
}

export interface CodeItem {
  /** "q38", "q2a", "f0", "n4b", ... */
  key: string;
  type: ItemType;
  /** What the model is asked. */
  ask: string;
  yes_means?: string | null;
  no_means?: string | null;
  mixed_means?: string | null;
  choices?: Choice[];
  /** Multiple choice only: answers allowed for this item, overriding the codebook's max_choices (1 = single choice). */
  max_choices?: number;
  /** Coding note shown to the model with the item (what does and does not count). */
  note?: string;
  /** v1 questions only; null/absent for facts and for v2 items. */
  question_id?: number | null;
  question?: string;
  part?: string | null;
  subgroup?: Subgroup;
  first_run_addressed?: number;
}

export interface Codebook {
  version: string;
  approved: string;
  /** Default answer limit of a multiple-choice item; an item's own max_choices overrides it. */
  max_choices: number;
  counts_as_answer: string;
  /** May be empty (codebook-v2 has none). */
  facts: CodeItem[];
  items: CodeItem[];
  /** Merged question keys, e.g. { q24: "q22" }. */
  merged: Record<string, string>;
  /** True: videos from EXCLUDED_CHANNELS are not coded (the book's videos only). v1 does not set it. */
  skip_excluded_channels?: boolean;
}

/** Answers allowed for one item: its own max_choices, else the codebook's. */
export function itemMax(cb: Pick<Codebook, 'max_choices'>, it: Pick<CodeItem, 'max_choices'>): number {
  return it.max_choices ?? cb.max_choices;
}

const KEY_RE = /^(q[0-9]{1,3}[a-z]?|f[0-9]|n[0-9]{1,2}[a-z]?)$/;
const CODE_RE = /^[a-z0-9_]{1,40}$/;

/** Throws a clear error for any shape problem, so a broken codebook can never be sent. */
export function checkCodebook(cb: Codebook, expectedVersion: string = CODEBOOK_VERSION): Codebook {
  const problems: string[] = [];
  if (cb.version !== expectedVersion) problems.push(`version is ${cb.version}, expected ${expectedVersion}`);
  if (!(cb.max_choices >= 1 && cb.max_choices <= 5)) problems.push('max_choices must be 1..5');
  const keys = new Set<string>();
  if (!Array.isArray(cb.items) || cb.items.length === 0) problems.push('no items');
  const all = [...(cb.facts ?? []), ...(cb.items ?? [])];
  for (const it of all) {
    const at = `item ${it.key}`;
    if (!KEY_RE.test(it.key ?? '')) problems.push(`${at}: bad key`);
    if (keys.has(it.key)) problems.push(`${at}: duplicate key`);
    keys.add(it.key);
    if (it.type !== 'yn' && it.type !== 'mc') problems.push(`${at}: type must be yn or mc`);
    if (!it.ask?.trim()) problems.push(`${at}: empty ask`);
    if (it.type === 'yn' && !it.yes_means?.trim()) problems.push(`${at}: yn item without yes_means`);
    if (it.note !== undefined && !String(it.note).trim()) problems.push(`${at}: empty note`);
    if (it.max_choices !== undefined) {
      if (it.type !== 'mc') problems.push(`${at}: max_choices on a yn item`);
      else if (!Number.isInteger(it.max_choices) || it.max_choices < 1 || it.max_choices > 5) problems.push(`${at}: max_choices must be an integer 1..5`);
      else if (it.choices && it.max_choices > it.choices.length + 1) problems.push(`${at}: max_choices exceeds the number of answers`);
    }
    if (it.type === 'mc') {
      const codes = new Set<string>();
      if (!it.choices?.length) problems.push(`${at}: mc item without choices`);
      for (const c of it.choices ?? []) {
        if (!CODE_RE.test(c.code)) problems.push(`${at}: bad choice code ${c.code}`);
        if (c.code === OTHER) problems.push(`${at}: "${OTHER}" is implicit and must not be listed`);
        if (codes.has(c.code)) problems.push(`${at}: duplicate choice ${c.code}`);
        codes.add(c.code);
        if (!c.label?.trim()) problems.push(`${at}: empty label for ${c.code}`);
      }
    } else if (it.choices?.length) problems.push(`${at}: yn item with choices`);
    if (it.key.startsWith('q') && !Number.isInteger(it.question_id)) problems.push(`${at}: question item without question_id`);
    if (it.key.startsWith('f') && it.question_id != null) problems.push(`${at}: fact with question_id`);
    if (it.key.startsWith('n') && it.question_id != null) problems.push(`${at}: new (n) item with question_id`);
  }
  const facts = new Map((cb.facts ?? []).map((f) => [f.key, f]));
  for (const it of cb.items ?? []) {
    if (!it.subgroup) continue;
    const f = facts.get(it.subgroup.fact);
    if (!f) problems.push(`item ${it.key}: subgroup fact ${it.subgroup.fact} does not exist`);
    else if (f.type === 'mc' && !f.choices?.some((c) => c.code === it.subgroup!.choice)) problems.push(`item ${it.key}: subgroup choice ${it.subgroup.choice} is not a choice of ${f.key}`);
    else if (f.type === 'yn' && it.subgroup.choice !== undefined) problems.push(`item ${it.key}: a yes/no fact takes no subgroup choice`);
  }
  for (const [from, to] of Object.entries(cb.merged ?? {})) {
    if (keys.has(from)) problems.push(`merged ${from} is still coded`);
    if (!keys.has(to)) problems.push(`merged ${from} points at missing ${to}`);
  }
  if (problems.length) throw new Error(`codebook ${cb.version} is not valid:\n- ${problems.join('\n- ')}`);
  return cb;
}

/** Loads and checks codebook/<version>.json. A missing "facts" section (or an empty one) is fine. */
export function loadCodebook(dir = CODEBOOK_DIR, version: string = CODEBOOK_VERSION): Codebook {
  assertKnownVersion(version);
  const raw = JSON.parse(readFileSync(path.join(dir, `${version}.json`), 'utf8')) as Codebook;
  return checkCodebook({ ...raw, facts: raw.facts ?? [], merged: raw.merged ?? {} }, version);
}

/**
 * The codebook restricted to the chosen item keys (facts or items; order stays the codebook's).
 * Used by --items: the prompt, validation and prompt hash all see only these items. Throws on an unknown key.
 */
export function selectItems(cb: Codebook, keys: readonly string[] | null | undefined): Codebook {
  if (!keys || keys.length === 0) return cb;
  const known = new Set(allItems(cb).map((i) => i.key));
  const unknown = keys.filter((k) => !known.has(k));
  if (unknown.length) throw new Error(`unknown item key(s) for ${cb.version}: ${unknown.join(', ')}; known: ${[...known].join(', ')}`);
  const want = new Set(keys);
  return { ...cb, facts: cb.facts.filter((f) => want.has(f.key)), items: cb.items.filter((i) => want.has(i.key)) };
}

/** The item whose stored row marks "this video's response was stored": the first item coded (f0 in the full v1 codebook). */
export function sentinelKey(cb: Codebook): string {
  return allItems(cb)[0].key;
}

/** Facts first (they set the scene), then the items in codebook order. */
export function allItems(cb: Codebook): CodeItem[] {
  return [...cb.facts, ...cb.items];
}

/** The wire form of one item in the prompt. Stable key order (JSON.stringify of a literal). */
export function renderItem(it: CodeItem): Record<string, unknown> {
  const note = it.note ? { note: it.note } : {};
  if (it.type === 'yn') {
    return {
      key: it.key, type: 'yes_no', ask: it.ask, ...note, yes_means: it.yes_means,
      ...(it.no_means ? { no_means: it.no_means } : {}),
      ...(it.mixed_means ? { mixed_means: it.mixed_means } : {}),
    };
  }
  const choices: Record<string, string> = {};
  for (const c of it.choices!) choices[c.code] = c.label;
  choices[OTHER] = 'Other (describe it in other_text)';
  return { key: it.key, type: 'multiple_choice', ask: it.ask, ...note, ...(it.max_choices !== undefined ? { max_choices: it.max_choices } : {}), choices };
}

export function renderItemsJson(cb: Codebook): string {
  return allItems(cb).map((it) => JSON.stringify(renderItem(it))).join('\n');
}

export interface CodebookPrompt {
  codebook: Codebook;
  prompt: PromptFile;
  /** The full system prompt with the item list filled in. */
  system: string;
  schema: JsonSchema;
  /** sha256 over the template bytes, the rendered item list and the output schema. */
  promptHash: string;
  /** bt_prompts row (inserted the first time the prompt is used). */
  row: ReturnType<typeof promptRow>;
}

export interface CodebookPromptOptions {
  /** Codebook version (default codebook-v1). The prompt and schema files carry the same name. */
  version?: string;
  /** Code only these item keys (--items); the prompt lists only them, so the prompt hash differs from the full codebook's. */
  items?: readonly string[] | null;
}

export function loadCodebookPrompt(promptsDir = PROMPTS_DIR, codebookDir = CODEBOOK_DIR, opts: CodebookPromptOptions = {}): CodebookPrompt {
  const version = opts.version ?? CODEBOOK_VERSION;
  const codebook = selectItems(loadCodebook(codebookDir, version), opts.items);
  const prompt = loadPrompt(version, promptsDir);
  const schema = JSON.parse(readFileSync(path.join(promptsDir, `${version}.schema.json`), 'utf8')) as JsonSchema;
  const items = allItems(codebook).map(renderItem);
  const system = renderPrompt(prompt.text, { ITEMS_JSON: renderItemsJson(codebook), MAX_CHOICES: String(codebook.max_choices) });
  const hashInput = { questionList: { max_choices: codebook.max_choices, items }, outputSchema: schema };
  return {
    codebook, prompt, system, schema,
    promptHash: computePromptHash({ templateBytes: prompt.bytes, ...hashInput }),
    row: promptRow(prompt, hashInput),
  };
}
