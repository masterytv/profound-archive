/**
 * A client that can only select. S7 never writes; this makes it impossible rather than merely unused: every query builder it hands out
 * throws on insert, update, upsert and delete, and rpc throws. (The guarded client of lib/supabase.ts already limits writes to rt_*
 * tables; this goes further for the analysis.)
 */
import type { Db } from '../lib/supabase';

const WRITE_VERBS = new Set(['insert', 'update', 'upsert', 'delete']);

export function readOnlyDb(real: Db): Db {
  const from = (table: string) => {
    const builder = (real as unknown as { from: (t: string) => Record<string | symbol, unknown> }).from(table);
    return new Proxy(builder, {
      get(target, prop) {
        if (typeof prop === 'string' && WRITE_VERBS.has(prop)) return () => { throw new Error(`S7 is read-only: ${prop} on "${table}" is refused`); };
        const v = target[prop];
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
  };
  const rpc = (name: string) => { throw new Error(`S7 is read-only: rpc("${name}") is refused`); };
  return new Proxy({} as Db, {
    get(_t, prop) {
      if (prop === 'from') return from;
      if (prop === 'rpc') return rpc;
      if (typeof prop === 'symbol' || prop === 'then') return undefined;
      throw new Error(`S7 is read-only: client member "${String(prop)}" is not available`);
    },
  });
}
