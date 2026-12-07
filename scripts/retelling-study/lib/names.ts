/**
 * The experiencer's display name for S2 (PROTOCOL 13, 2026-12-07 decision 3): given to the model so it can tell who the
 * experiencer is in a panel video. The names are those of public videos / public profiles. They go DB -> API only:
 * never logged, never stored in an rt_* table (rt_raw_responses.request holds metadata only), never in the plan.
 *
 * Source, in the order the snapshot's person key says: `profile:<id>` -> experiencer_profiles.full_name;
 * otherwise nde_vids.experiencerFullName of THAT video; `named:<key>` falls back to its key; `anon:` has no name.
 * All reads are SELECTs on existing tables.
 */
import { selectAll, type Db } from './supabase';
import type { SnapshotRow } from './snapshot';

const MAX_NAME_CHARS = 80;

/** One line, no control characters, bounded length; null when nothing usable is left. */
export function cleanDisplayName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/["\\]/g, '').replace(/\s+/g, ' ').trim();
  if (s.length < 2) return null;
  return s.slice(0, MAX_NAME_CHARS);
}

/** `named:<key>` keys are normalised names: use the key as a last resort ("jane-doe" -> "jane doe"). */
export function nameFromKey(personKey: string): string | null {
  if (!personKey.startsWith('named:')) return null;
  return cleanDisplayName(personKey.slice(6).replace(/[-_]+/g, ' '));
}

export async function loadDisplayNames(db: Db, rows: ReadonlyArray<Pick<SnapshotRow, 'video_id' | 'person_key'>>): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  const profileIds = [...new Set(rows.map((r) => /^profile:([0-9]+)$/.exec(r.person_key)?.[1]).filter((x): x is string => !!x))];
  const profileName = new Map<string, string | null>();
  if (profileIds.length) {
    const got = await selectAll<{ id: number | string; full_name: string | null }>(db, 'experiencer_profiles', 'id, full_name', {
      orderBy: 'id', filter: (q) => q.in('id', profileIds.map(Number)),
    });
    for (const g of got) profileName.set(String(g.id), cleanDisplayName(g.full_name));
  }
  const needVideo = rows.filter((r) => !(/^profile:([0-9]+)$/.exec(r.person_key) && profileName.get(/^profile:([0-9]+)$/.exec(r.person_key)![1])));
  const videoName = new Map<string, string | null>();
  if (needVideo.length) {
    const { data, error } = await db.from('nde_vids').select('videoId, experiencerFullName').in('videoId', needVideo.map((r) => r.video_id));
    if (error) throw new Error(`read nde_vids names failed: ${error.message}`);
    for (const d of (data ?? []) as unknown as Array<{ videoId: string; experiencerFullName: string | null }>) videoName.set(d.videoId, cleanDisplayName(d.experiencerFullName));
  }
  for (const r of rows) {
    const pid = /^profile:([0-9]+)$/.exec(r.person_key)?.[1];
    out.set(r.video_id, (pid ? profileName.get(pid) : null) ?? videoName.get(r.video_id) ?? nameFromKey(r.person_key));
  }
  return out;
}

/** First lines of every S2 user message: the name, or that it is not known. */
export function s2UserPrefix(name: string | null): string {
  return `Experiencer name (from the public video listing): ${name ?? 'not known'}\n\nTranscript:\n\n`;
}
