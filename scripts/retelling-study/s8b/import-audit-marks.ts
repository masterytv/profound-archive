/**
 * Imports the section 8b audit marks into rt_marks. This is the pilot importer (s6/import-pilot-marks.ts) with the audit's profile: same rules, same
 * dry run by default, same role codes (names and platform user ids are never stored), same append-only INSERT, same refusals, same blind-order check
 * (a marker's contradiction rulings, which show AI answers, must come after all the blind change codes they were given).
 *
 *   s8b/import-audit-marks.ts <export.jsonl> [--key out/audit-8b/key.json] [--check-db] [--write] [--marker-role owner|second_checker]
 *
 * Input: the export of the page's collection "marks8b" (one JSON object per line). Mapping to rt_marks (see audit-config.ts):
 *   audit_detail             rt_details      answer correct | incorrect | cannot_tell (fields: quote_real, speaker_right, one_detail, correct_origin)
 *   audit_change             rt_alignments   the code in the STORED labelling (OMITTED / NEW from ONLY_A / ONLY_B by the pair's recorded coin); shown_ai_answer false
 *   s4_contradiction_review  rt_alignments   agree | disagree | cannot_tell (the rows s7/load.ts reads: target_id = the full S4 run's rt_alignments id;
 *                            for an align-v3 composed run, target_table null and target_id 'v3cx:<detail a>:<detail b>', s4/v3-review.ts)
 * sample_id is the seed (rt-audit8b-s3-v1, rt-audit8b-s4-v1; rt-audit8b-contra-v1 for the census).
 */
import path from 'path';
import { runImport, type Deps } from '../s6/import-pilot-marks';
import { runCli, isDirectRun } from '../lib/cli';
import { AUDIT_DIR } from './build-audit';
import { AUDIT_PROFILE } from './audit-config';

export async function main(argv: string[], deps: Deps = {}): Promise<void> {
  return runImport(argv, deps, {
    profile: AUDIT_PROFILE, script: 's8b/import-audit-marks.ts', summary: 'Import the section 8b audit marks into rt_marks; dry run by default.',
    keyFile: path.join(AUDIT_DIR, 'key.json'), buildHint: 's8b/build-audit.ts', label: 'audit 8b',
  });
}

if (isDirectRun('s8b/import-audit-marks') || isDirectRun('s8b\\import-audit-marks')) runCli(main);
