/**
 * Versioned prompts for S2 to S4 (PROTOCOL section 7: "prompts are versioned files with a SHA-256 hash, never edited
 * in place"). Each prompt is prompts/<name>-<version>.md plus prompts/<name>-<version>.schema.json. The hash is
 * the book-tally one (lib/prompts.ts computePromptHash): sha256 over the template bytes, a NUL, the (null) question
 * list, a NUL and the output schema with sorted keys. The system prompt is static: no placeholders, so the hash covers
 * exactly what is sent as the system text; transcripts and detail lists travel only in the user message.
 */
import { readFileSync } from 'fs';
import path from 'path';
import { computePromptHash, loadPrompt, renderPrompt } from '../../book-tally/lib/prompts';
import { validateSchema, type JsonSchema } from '../../book-tally/job2/schema';
import { PROMPT_VERSION } from './config';
import { rtInsert, selectAll, type Db } from './supabase';

export { validateSchema };
export type { JsonSchema };

export const RT_PROMPTS_DIR = path.join(__dirname, '..', 'prompts');

export interface StagePrompt {
  name: string;
  version: string;
  /** Exact file text (stored in rt_prompts.template). */
  template: string;
  schema: JsonSchema;
  sha256: string;
  /** The system prompt sent to the model (the template, rendered with no variables). */
  system: string;
}

export function loadStagePrompt(name: string, version: string = PROMPT_VERSION, dir: string = RT_PROMPTS_DIR): StagePrompt {
  if (!/^v[0-9]+$/.test(version)) throw new Error(`invalid prompt version "${version}"`);
  const file = loadPrompt(`${name}-${version}`, dir);
  const schema = JSON.parse(readFileSync(path.join(dir, `${name}-${version}.schema.json`), 'utf8')) as JsonSchema;
  const system = renderPrompt(file.text, {});
  return {
    name, version, template: file.text, schema, system,
    sha256: computePromptHash({ templateBytes: file.bytes, outputSchema: schema }),
  };
}

/** Row for rt_prompts. */
export function promptRow(p: StagePrompt) {
  return { sha256: p.sha256, name: p.name, version: p.version, template: p.template, output_schema: p.schema };
}

/**
 * Inserts the prompt into rt_prompts when it is not there yet. Refuses (throws) when the table already has a
 * DIFFERENT hash under the same (name, version): a prompt must never be edited in place; make a -v2 file.
 */
export async function ensureStagePrompt(db: Db, p: StagePrompt): Promise<'inserted' | 'present'> {
  const rows = await selectAll<{ sha256: string; name: string; version: string }>(db, 'rt_prompts', 'sha256, name, version', {
    orderBy: 'sha256',
    filter: (q) => q.eq('name', p.name).eq('version', p.version),
  });
  if (rows.length > 0) {
    if (rows.some((r) => r.sha256 === p.sha256)) return 'present';
    throw new Error(
      `rt_prompts already holds ${p.name}-${p.version} with a different hash (${rows[0].sha256.slice(0, 12)} vs ${p.sha256.slice(0, 12)}); ` +
      'prompts are never edited in place: copy the file to -v2 and use that',
    );
  }
  await rtInsert(db, 'rt_prompts', promptRow(p), { validateRefs: false });
  return 'inserted';
}
