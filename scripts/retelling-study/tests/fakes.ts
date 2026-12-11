/**
 * In-memory Supabase-like client for the retelling-study tests (the query-builder subset the scripts
 * use). No network, no real database. Not a *.test.ts file, so vitest does not collect it.
 */
import type { Db } from '../lib/supabase';

export type Row = Record<string, unknown>;
type Err = { message: string } | null;
type Result = { data: Row[] | null; error: Err; count?: number | null };

const UNIQUE: Record<string, string[]> = {
  rt_runs: ['id'],
  rt_snapshot: ['run_id', 'video_id'],
  rt_prompts: ['sha256'],
  rt_raw_responses: ['run_id', 'custom_id', 'attempt'],
  rt_segments: ['run_id', 'video_id', 'seq', 'attempt'],
  rt_details: ['run_id', 'video_id', 'row_kind', 'seq', 'attempt'],
  rt_elements: ['run_id', 'video_id', 'row_kind', 'seq', 'attempt'],
};
const NO_AUTO_ID = new Set(['rt_runs', 'rt_prompts']);

export interface FakeDb {
  db: Db;
  tables: Record<string, Row[]>;
  ops: Array<{ table: string; op: 'select' | 'insert' | 'update'; n: number }>;
  /** Make a table answer "does not exist" (migration not applied). */
  missing: Set<string>;
}

export interface FakeOpts {
  /** Called for every inserted row (before it is stored); a returned string makes the INSERT fail like a violated constraint. */
  validate?: (table: string, row: Row, tables: Record<string, Row[]>) => string | null;
}

export function fakeDb(seed: Record<string, Row[]> = {}, opts: FakeOpts = {}): FakeDb {
  const tables: Record<string, Row[]> = Object.fromEntries(Object.entries(seed).map(([k, v]) => [k, v.map((r) => ({ ...r }))]));
  const ops: FakeDb['ops'] = [];
  const missing = new Set<string>();
  const nextId: Record<string, number> = {};

  class Q implements PromiseLike<Result> {
    private op: 'select' | 'insert' | 'update' = 'select';
    private cols = '*';
    private head = false;
    private wantCount = false;
    private rows: Row[] = [];
    private returning = false;
    private patch: Row = {};
    private filters: Array<(r: Row) => boolean> = [];
    private orderBy: { col: string; asc: boolean } | null = null;
    private from_ = 0;
    private to_ = Infinity;
    constructor(private table: string) {}
    select(cols = '*', o: { count?: string; head?: boolean } = {}) {
      if (this.op !== 'select') this.returning = true;
      this.cols = cols; this.head = o.head === true; this.wantCount = o.count !== undefined;
      return this;
    }
    insert(rows: Row | Row[]) { this.op = 'insert'; this.rows = Array.isArray(rows) ? rows : [rows]; return this; }
    update(patch: Row) { this.op = 'update'; this.patch = patch; return this; }
    eq(col: string, val: unknown) { this.filters.push((r) => r[col] === val); return this; }
    in(col: string, vals: unknown[]) { this.filters.push((r) => vals.includes(r[col])); return this; }
    gte(col: string, val: string) { this.filters.push((r) => r[col] != null && Date.parse(String(r[col])) >= Date.parse(val)); return this; }
    lt(col: string, val: string) { this.filters.push((r) => r[col] != null && Date.parse(String(r[col])) < Date.parse(val)); return this; }
    gt(col: string, val: unknown) { this.filters.push((r) => (r[col] as string) > (val as string)); return this; }
    order(col: string, o: { ascending?: boolean } = {}) { this.orderBy = { col, asc: o.ascending !== false }; return this; }
    range(a: number, b: number) { this.from_ = a; this.to_ = b; return this; }
    limit(n: number) { this.from_ = 0; this.to_ = n - 1; return this; }
    private project(r: Row): Row {
      if (this.cols === '*') return { ...r };
      // supports `alias:col->>key->sub` JSON-path selects like PostgREST (enough for the stage bookkeeping reads)
      return Object.fromEntries(this.cols.split(',').map((c) => c.trim()).map((c) => {
        const m = /^(\w+):(.+)$/.exec(c);
        if (!m) return [c, r[c]];
        const [col, ...path] = m[2].split(/->>|->/);
        let v: unknown = r[col];
        for (const k of path) v = v == null ? undefined : (v as Row)[k];
        return [m[1], v === undefined ? null : v];
      }));
    }
    private run(): Result {
      const t = this.table;
      if (missing.has(t)) return { data: null, error: { message: `Could not find the table 'public.${t}' in the schema cache` } };
      const store = (tables[t] ??= []);
      if (this.op === 'insert') {
        const added: Row[] = [];
        for (const raw of this.rows) {
          const row = { ...raw };
          const bad = opts.validate?.(t, row, tables);
          if (bad) return { data: null, error: { message: `new row for relation "${t}" violates check constraint: ${bad}` } };
          const u = UNIQUE[t];
          if (u && [...store, ...added].some((x) => u.every((c) => x[c] === row[c]))) return { data: null, error: { message: `duplicate key value violates unique constraint on ${t}` } };
          if (!NO_AUTO_ID.has(t) && row.id === undefined) { nextId[t] = (nextId[t] ?? store.reduce((m, r) => Math.max(m, Number(r.id ?? 0)), 0)) + 1; row.id = nextId[t]; }
          added.push(row);
        }
        store.push(...added);
        ops.push({ table: t, op: 'insert', n: added.length });
        return { data: this.returning ? added.map((r) => this.project(r)) : null, error: null };
      }
      let rows = store.filter((r) => this.filters.every((f) => f(r)));
      if (this.op === 'update') {
        rows.forEach((r) => Object.assign(r, this.patch));
        ops.push({ table: t, op: 'update', n: rows.length });
        return { data: this.returning ? rows.map((r) => this.project(r)) : null, error: null };
      }
      if (this.orderBy) {
        const { col, asc } = this.orderBy;
        rows = [...rows].sort((a, b) => (a[col]! < b[col]! ? -1 : a[col]! > b[col]! ? 1 : 0) * (asc ? 1 : -1));
      }
      const total = rows.length;
      rows = rows.slice(this.from_, this.to_ + 1);
      ops.push({ table: t, op: 'select', n: rows.length });
      if (this.head) return { data: null, error: null, count: this.wantCount ? total : null };
      return { data: rows.map((r) => this.project(r)), error: null, count: this.wantCount ? total : null };
    }
    then<A, B>(ok?: ((v: Result) => A | PromiseLike<A>) | null, bad?: ((e: unknown) => B | PromiseLike<B>) | null): PromiseLike<A | B> {
      return Promise.resolve().then(() => this.run()).then(ok, bad);
    }
  }
  const db = { from: (table: string) => new Q(table) } as unknown as Db;
  return { db, tables, ops, missing };
}

/** Number of rows inserted into a table (from the op log). */
export function insertedInto(f: FakeDb, table: string): number {
  return f.ops.filter((o) => o.table === table && o.op === 'insert').reduce((n, o) => n + o.n, 0);
}
export function updateCount(f: FakeDb): number {
  return f.ops.filter((o) => o.op === 'update').length;
}
export function writeCount(f: FakeDb): number {
  return f.ops.filter((o) => o.op !== 'select').length;
}

// ---- a small synthetic world for S0 / S1 tests -----------------------------------------

export const CUTOFF = '2026-12-07T00:00:00Z';

export interface Vid {
  id: string;
  /** person_key in the map; null/undefined = no accepted link. */
  person?: string | null;
  created?: string | null;
  date?: string | null;
  channel?: string;
  /** nde_analysis experience_type = 'nde' (default true). */
  nde?: boolean;
  /** subtitles_punctuated */
  text?: string | null;
  cleaned?: string | null;
  raw?: string | null;
  title?: string;
  description?: string | null;
}

export function world(vids: Vid[], extra: Record<string, Row[]> = {}): Record<string, Row[]> {
  return {
    nde_analysis: vids.map((v) => ({ video_id: v.id, experience_type: v.nde === false ? 'ste' : 'nde' })),
    nde_vids: vids.map((v) => ({
      videoId: v.id,
      created_at: v.created === undefined ? '2026-06-01T00:00:00Z' : v.created,
      date: v.date === undefined ? '2020-01-01T00:00:00Z' : v.date,
      title: v.title ?? `Title ${v.id}`,
      channelName: v.channel ?? 'Some Channel',
      description: v.description ?? null,
      subtitles_punctuated: v.text === undefined ? 'the and of to that it is was i you he she they we for' : v.text,
      subtitles_cleaned: v.cleaned ?? null,
      subtitles: v.raw ?? null,
    })),
    // the live view and the tables it is built from (all created well before the cutoff)
    bt_effective_person_map: vids.filter((v) => v.person).map((v) => ({ video_id: v.id, person_key: v.person })),
    bt_person_links: vids.filter((v) => v.person).map((v, i) => ({ id: i + 1, video_id: v.id, person_key: v.person, source: 'profile_video_ids', created_at: '2026-01-01T00:00:00Z' })),
    bt_link_decisions: vids.filter((v) => v.person).map((_v, i) => ({ id: i + 1, link_id: i + 1, decision: 'accept', created_at: '2026-01-02T00:00:00Z' })),
    bt_merge_candidates: [],
    bt_merge_decisions: [],
    ...extra,
  };
}

/** n distinct filler words with a prefix, deterministic. */
export function words(prefix: string, n: number, start = 0): string {
  return Array.from({ length: n }, (_, i) => `${prefix}${start + i}`).join(' ');
}

/** English-looking filler: stop words plus distinct content words. */
export function english(prefix: string, n: number, start = 0): string {
  const stops = ['the', 'and', 'of', 'to', 'that', 'it', 'was', 'i'];
  return Array.from({ length: n }, (_, i) => (i % 2 === 0 ? stops[(i / 2) % stops.length] : `${prefix}${start + i}`)).join(' ');
}
