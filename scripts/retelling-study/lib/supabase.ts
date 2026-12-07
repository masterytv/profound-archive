/**
 * Supabase service-role client + guarded helpers for the retelling study.
 *
 * Same discipline as scripts/book-tally/lib/supabase.ts, for rt_ tables:
 *  - every table that is not rt_* is SELECT-only;
 *  - on rt_* tables only select and insert exist, plus update on rt_runs (bookkeeping columns only,
 *    enforced here and again by the database trigger). upsert and delete do not exist anywhere;
 *  - bt_* tables and views are read-only here (the person map is READ from bt_effective_person_map);
 *  - rpc() and every other client member are unavailable.
 * The database also blocks UPDATE/DELETE/TRUNCATE on rt_* (migration 20261207_001).
 * Reads, paging and id-existence helpers are reused from book-tally (they take any client).
 */
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { getSupabaseConfig, type Env } from './env';
import { findMissingIds, selectAll, selectAllKeyset, type Db } from '../../book-tally/lib/supabase';

export type { Db };
export { selectAll, selectAllKeyset, findMissingIds };

const RT_TABLE = /^rt_[a-z][a-z0-9_]*$/;
const NEVER = new Set(['upsert', 'delete']);

/** Bookkeeping columns of rt_runs, the only UPDATE the schema permits (matches rt_runs_guard_update). */
export const RT_RUN_BOOKKEEPING_COLUMNS = ['status', 'actual_usage', 'actual_cost_usd', 'batch_ids', 'finished_at', 'model_version'] as const;

export function assertRtTable(table: string): void {
  if (!RT_TABLE.test(table)) {
    throw new Error(`Refusing to write to "${table}": only tables starting with "rt_" may be written`);
  }
}

export function createRtGuardedClient(real: SupabaseClient): Db {
  const from = (table: string) => {
    const builder = real.from(table);
    const isRt = RT_TABLE.test(table);
    return new Proxy(builder, {
      get(target, prop) {
        if (prop === 'select') return target.select.bind(target);
        if (typeof prop === 'string' && NEVER.has(prop)) {
          return () => { throw new Error(`Refusing ${prop} on "${table}": rt_ tables are append-only (insert only)`); };
        }
        if (prop === 'insert') {
          if (!isRt) return () => { throw new Error(`Refusing insert on "${table}": only rt_ tables may be written`); };
          return target.insert.bind(target);
        }
        if (prop === 'update') {
          if (table !== 'rt_runs') return () => { throw new Error(`Refusing update on "${table}": only rt_runs bookkeeping columns are updatable`); };
          return target.update.bind(target);
        }
        if (typeof prop === 'symbol' || prop === 'then') return undefined;
        throw new Error(`"${String(prop)}" is not available on table "${table}" (select/insert only)`);
      },
    });
  };
  const rpc = (name: string) => { throw new Error(`rpc("${name}") is not available in the retelling-study client`); };
  return new Proxy({} as SupabaseClient, {
    get(_t, prop) {
      if (prop === 'from') return from;
      if (prop === 'rpc') return rpc;
      if (typeof prop === 'symbol' || prop === 'then') return undefined;
      throw new Error(`Supabase client member "${String(prop)}" is not available through the guarded client`);
    },
  });
}

/** Service-role client, always wrapped by the guard. The only place in this folder that builds a raw client. */
export function createRtServiceClient(env: Env = process.env): Db {
  const cfg = getSupabaseConfig(env);
  return createRtGuardedClient(
    createClient(cfg.url, cfg.serviceKey, { auth: { persistSession: false, autoRefreshToken: false } }),
  );
}

/**
 * Append rows to an rt_* table. Refuses non-rt_ tables, and (unless `validateRefs: false`) checks every
 * `video_id` / `video_id_a` / `video_id_b` exists in nde_vids BEFORE inserting anything (there are no DB
 * foreign keys to existing tables).
 */
export async function rtInsert<T extends Record<string, unknown>>(
  db: Db,
  table: string,
  rows: T | T[],
  opts: { chunkSize?: number; validateRefs?: boolean } = {},
): Promise<void> {
  assertRtTable(table);
  const list = Array.isArray(rows) ? rows : [rows];
  if (list.length === 0) return;
  if (opts.validateRefs !== false) {
    const ids = new Set<string>();
    for (const r of list) for (const k of ['video_id', 'video_id_a', 'video_id_b']) if (r[k] != null) ids.add(String(r[k]));
    const missing = await findMissingIds(db, 'nde_vids', 'videoId', ids);
    if (missing.length) {
      throw new Error(`${missing.length} video_id(s) not found in nde_vids.videoId: ${missing.slice(0, 10).join(', ')}${missing.length > 10 ? ', ...' : ''}`);
    }
  }
  const chunkSize = opts.chunkSize ?? 500;
  for (let i = 0; i < list.length; i += chunkSize) {
    const { error } = await db.from(table).insert(list.slice(i, i + chunkSize));
    if (error) throw new Error(`insert into ${table} failed: ${error.message}`);
  }
}

type RunPatch = Partial<Record<(typeof RT_RUN_BOOKKEEPING_COLUMNS)[number], unknown>>;

/** Updates only the bookkeeping columns of one rt_runs row. */
export async function rtUpdateRun(db: Db, runId: string, patch: RunPatch): Promise<void> {
  const keys = Object.keys(patch);
  const bad = keys.filter((k) => !(RT_RUN_BOOKKEEPING_COLUMNS as readonly string[]).includes(k));
  if (bad.length) throw new Error(`rt_runs: only ${RT_RUN_BOOKKEEPING_COLUMNS.join(', ')} are updatable (got ${bad.join(', ')})`);
  if (keys.length === 0) return;
  const { error } = await db.from('rt_runs').update(patch).eq('id', runId);
  if (error) throw new Error(`update rt_runs ${runId} failed: ${error.message}`);
}

/** True when the rt_* migration is applied (the table answers a read). Any other error is rethrown. */
export async function rtTablesExist(db: Db): Promise<boolean> {
  const { error } = await db.from('rt_runs').select('id').limit(1);
  if (!error) return true;
  if (/does not exist|schema cache|Could not find the table/i.test(error.message)) return false;
  throw new Error(`rt_runs probe failed: ${error.message}`);
}

/** Counts rows of `table` with created_at >= `ts` (read-only; head request, no rows returned). */
export async function countCreatedAtOrAfter(db: Db, table: string, ts: string): Promise<number> {
  const { count, error } = await db.from(table).select('id', { count: 'exact', head: true }).gte('created_at', ts);
  if (error) throw new Error(`count on ${table} failed: ${error.message}`);
  return count ?? 0;
}
