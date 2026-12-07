/**
 * Fetches caption text (and, unless --text-only, the timestamped captions) for a list of video ids. READ-ONLY on the
 * database (guarded client: select on nde_vids only). Needs NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.
 *
 *   npx ts-node --transpile-only --project scripts/tsconfig.json scripts/retelling-study/dupcheck/fetch.ts <ids.json> <out.json> [--text-only]
 *
 * ids.json is a JSON array of video ids. out.json maps video id to {title, channel, date, text[, ts]}, where text is the
 * first of subtitles_punctuated, subtitles_cleaned, subtitles that is non-empty and ts is raw_timestamped_subtitles.
 * The output holds transcript text: write it under WORK (gitignored), never into git.
 * (Replaces the two scratch scripts fetch.mjs, with timestamps, and fetch_text.mjs, text only.)
 */
import { readFileSync, writeFileSync } from 'fs';
import { createRtServiceClient } from '../lib/supabase';

async function main() {
  const args = process.argv.slice(2);
  const textOnly = args.includes('--text-only');
  const [idsFile, outFile] = args.filter((a) => !a.startsWith('--'));
  if (!idsFile || !outFile) throw new Error('usage: fetch.ts <ids.json> <out.json> [--text-only]');
  const ids: string[] = JSON.parse(readFileSync(idsFile, 'utf8'));
  const db = createRtServiceClient();
  const cols = ['videoId', 'title', 'channelName', 'date', 'subtitles_punctuated', 'subtitles_cleaned', 'subtitles', ...(textOnly ? [] : ['raw_timestamped_subtitles'])].join(',');
  const out: Record<string, Record<string, unknown>> = {};
  for (let i = 0; i < ids.length; i += 10) {
    const { data, error } = await db.from('nde_vids').select(cols).in('videoId', ids.slice(i, i + 10));
    if (error) throw error;
    for (const v of (data ?? []) as unknown as Array<Record<string, unknown>>) {
      out[v.videoId as string] = {
        title: v.title, channel: v.channelName, date: v.date,
        text: v.subtitles_punctuated || v.subtitles_cleaned || v.subtitles || '',
        ...(textOnly ? {} : { ts: v.raw_timestamped_subtitles }),
      };
    }
  }
  writeFileSync(outFile, JSON.stringify(out));
  console.log('fetched', Object.keys(out).length);
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
