/**
 * Generates prompts/elements-<version>.md and prompts/elements-<version>.schema.json from el/checklist.ts (the one place the checklist lives).
 * Offline: no database, no API. A prompt file is never edited in place: this refuses to overwrite an existing file whose content differs
 * (generate a new version instead), and --check only reports whether the committed files equal what the checklist generates.
 *
 *   npx tsx scripts/retelling-study/el/build-prompt.ts --version v2      # write elements-v2.md / .schema.json (new version only)
 *   npx tsx scripts/retelling-study/el/build-prompt.ts --check           # is the current version's committed file what checklist.ts generates?
 */
import { existsSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { ELEMENTS as ELEMENTS_SETTINGS } from '../lib/config';
import { CliError, isDirectRun, parseCli, runCli, str, type OptDef } from '../lib/cli';
import { RT_PROMPTS_DIR } from '../lib/rt-prompts';
import { buildPromptText, buildSchema } from './checklist';

export interface PromptFiles { md: string; schema: string }

/** The exact file contents for the current checklist. */
export function generatedFiles(): PromptFiles {
  return { md: buildPromptText(), schema: JSON.stringify(buildSchema(), null, 2) + '\n' };
}

export type WriteResult = 'written' | 'unchanged';

/** Writes the two files of `version` into `dir`; refuses to change an existing file. */
export function writePromptFiles(version: string, dir: string = RT_PROMPTS_DIR): WriteResult {
  if (!/^v[0-9]+$/.test(version)) throw new CliError(`invalid prompt version "${version}" (v1, v2, ...)`);
  const g = generatedFiles();
  const files: Array<[string, string]> = [
    [path.join(dir, `${ELEMENTS_SETTINGS.promptName}-${version}.md`), g.md],
    [path.join(dir, `${ELEMENTS_SETTINGS.promptName}-${version}.schema.json`), g.schema],
  ];
  let changed = false;
  for (const [file, content] of files) {
    if (existsSync(file)) {
      if (readFileSync(file, 'utf8') !== content) throw new CliError(`${path.basename(file)} exists and differs from what el/checklist.ts generates now; prompts are never edited in place: use a new --version`);
    } else changed = true;
  }
  if (!changed) return 'unchanged';
  for (const [file, content] of files) if (!existsSync(file)) writeFileSync(file, content);
  return 'written';
}

/** True when the committed files of `version` equal the generated ones. */
export function committedMatches(version: string, dir: string = RT_PROMPTS_DIR): boolean {
  const g = generatedFiles();
  try {
    return readFileSync(path.join(dir, `${ELEMENTS_SETTINGS.promptName}-${version}.md`), 'utf8') === g.md
      && readFileSync(path.join(dir, `${ELEMENTS_SETTINGS.promptName}-${version}.schema.json`), 'utf8') === g.schema;
  } catch { return false; }
}

const OPTIONS: Record<string, OptDef> = {
  version: { type: 'string', help: `prompt version to write (default ${ELEMENTS_SETTINGS.promptVersion})` },
  check: { type: 'boolean', help: 'only report whether the committed files of the version equal what the checklist generates' },
};

export async function main(argv: string[], deps: { log?: (l: string) => void; dir?: string } = {}): Promise<void> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const parsed = parseCli(argv, OPTIONS);
  const version = str(parsed.values.version) ?? ELEMENTS_SETTINGS.promptVersion;
  if (parsed.values.check === true) {
    const ok = committedMatches(version, deps.dir);
    log(ok ? `elements-${version}: the committed files equal what el/checklist.ts generates` : `elements-${version}: the committed files DIFFER from (or are missing for) what el/checklist.ts generates`);
    if (!ok) throw new CliError('prompt files out of date with the checklist; generate a new version');
    return;
  }
  log(`elements-${version}: ${writePromptFiles(version, deps.dir)}`);
}

if (isDirectRun('el/build-prompt') || isDirectRun('el\\build-prompt')) runCli(main);
