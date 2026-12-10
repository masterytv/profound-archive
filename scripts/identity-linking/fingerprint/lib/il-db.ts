/**
 * Guarded database access for identity-linking runs (same pattern as scripts/book-tally/lib/supabase.ts, for il_ tables).
 *
 *  - Every non-il_ table is select-only through this client; insert/update/upsert/delete throw.
 *  - il_ tables: insert only, except il_runs bookkeeping (status, actual_usage, actual_cost_usd, batch_ids, finished_at),
 *    which is a compare-and-set on status. The database blocks every other UPDATE, DELETE and TRUNCATE on il_ tables
 *    (supabase/migrations/20261210_001_identity_linking.sql), so this is a second lock, not the only one.
 *  - rpc() and every other client member are unavailable.
 */
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { getSupabaseConfig, type Env } from '../../../book-tally/lib/env';

export type IlDb = SupabaseClient;

const IL_TABLE = /^il_[a-z][a-z0-9_]*$/;
const WRITE_OPS = new Set(['insert', 'update', 'upsert', 'delete']);
export const IL_RUN_BOOKKEEPING = ['status', 'actual_usage', 'actual_cost_usd', 'batch_ids', 'finished_at'] as const;

export function createIlGuardedClient(real: SupabaseClient): IlDb {
  const from = (table: string) => {
    const builder = real.from(table);
    const ilTable = IL_TABLE.test(table);
    return new Proxy(builder, {
      get(target, prop) {
        if (prop === 'select') return target.select.bind(target);
        if (prop === 'insert' && ilTable) return target.insert.bind(target);
        if (prop === 'update' && table === 'il_runs') return target.update.bind(target);
        if (typeof prop === 'string' && WRITE_OPS.has(prop)) {
          return () => {
            throw new Error(`Refusing ${prop} on "${table}": only inserts into il_ tables (and il_runs bookkeeping) are allowed`);
          };
        }
        if (typeof prop === 'symbol' || prop === 'then') return undefined;
        throw new Error(`"${String(prop)}" is not available on table "${table}" through the guarded client`);
      },
    });
  };
  return new Proxy({} as SupabaseClient, {
    get(_t, prop) {
      if (prop === 'from') return from;
      if (typeof prop === 'symbol' || prop === 'then') return undefined;
      throw new Error(`Supabase client member "${String(prop)}" is not available through the guarded client`);
    },
  });
}

export function createIlClient(env: Env = process.env): IlDb {
  const cfg = getSupabaseConfig(env);
  return createIlGuardedClient(createClient(cfg.url, cfg.serviceKey, { auth: { persistSession: false, autoRefreshToken: false } }));
}

export async function ilInsert<T extends Record<string, unknown>>(db: IlDb, table: string, rows: T | T[], o: { select?: string; chunkSize?: number } = {}): Promise<Record<string, unknown>[]> {
  if (!IL_TABLE.test(table)) throw new Error(`Refusing to write to "${table}": only il_ tables may be written`);
  const list = Array.isArray(rows) ? rows : [rows];
  const out: Record<string, unknown>[] = [];
  const size = o.chunkSize ?? 200;
  for (let i = 0; i < list.length; i += size) {
    const q = db.from(table).insert(list.slice(i, i + size));
    const { data, error } = o.select ? await q.select(o.select) : await q;
    if (error) throw new Error(`insert into ${table} failed: ${error.message}`);
    if (data) out.push(...(data as unknown as Record<string, unknown>[]));
  }
  return out;
}

export type RunPatch = Partial<Record<(typeof IL_RUN_BOOKKEEPING)[number], unknown>>;

/** UPDATE il_runs SET patch WHERE id = runId AND status = expected; returns rows updated (0 = not in that status). */
export async function ilUpdateRunIf(db: IlDb, runId: string, expected: string, patch: RunPatch): Promise<number> {
  const bad = Object.keys(patch).filter((k) => !(IL_RUN_BOOKKEEPING as readonly string[]).includes(k));
  if (bad.length) throw new Error(`il_runs: only ${IL_RUN_BOOKKEEPING.join(', ')} may be updated (got ${bad.join(', ')})`);
  if (Object.keys(patch).length === 0) throw new Error('ilUpdateRunIf: empty patch');
  const { data, error } = await db.from('il_runs').update(patch).eq('id', runId).eq('status', expected).select('id');
  if (error) throw new Error(`conditional update il_runs ${runId} failed: ${error.message}`);
  return (data ?? []).length;
}

export interface IlRunState { id: string; status: string; batch_ids: string[]; budget_usd: number | null; params: Record<string, unknown>; model: string | null; effort: string | null }

export async function readRun(db: IlDb, runId: string): Promise<IlRunState | null> {
  const { data, error } = await db.from('il_runs').select('id, status, batch_ids, budget_usd, params, model, effort').eq('id', runId);
  if (error) throw new Error(`read il_runs ${runId} failed: ${error.message}`);
  const r = (data ?? [])[0] as (IlRunState & { budget_usd: string | number | null }) | undefined;
  if (!r) return null;
  return { ...r, batch_ids: r.batch_ids ?? [], budget_usd: r.budget_usd === null ? null : Number(r.budget_usd) };
}

/** Paged select of every row matching `filter` (keyed on a unique, ordered column). */
export async function selectAllBy<T>(db: IlDb, table: string, cols: string, filter: (q: any) => any, order: string, page = 1000): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += page) {
    const { data, error } = await filter(db.from(table).select(cols)).order(order).range(from, from + page - 1);
    if (error) throw new Error(`select ${table} failed: ${error.message}`);
    if (!data || data.length === 0) break;
    out.push(...(data as T[]));
  }
  return out;
}
