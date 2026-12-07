/**
 * Scope of a codebook run (pure): which items are coded (--items) and which videos (--only-addressed).
 * run-codebook records the choices in the estimated run's params, so --confirm-spend submits exactly
 * what was estimated.
 */

/** The completed codebook-v1 runs whose answers decide --only-addressed. */
export const V1_COMPLETED_RUNS = ['j3c-20261118191643', 'j3c-20261118192758'] as const;

/** "q22, q23,q22" -> ['q22', 'q23'] (trimmed, deduplicated, order kept); null when empty or absent. */
export function parseKeyList(v: string | undefined): string[] | null {
  if (!v) return null;
  const keys = [...new Set(v.split(',').map((s) => s.trim()).filter(Boolean))];
  return keys.length ? keys : null;
}

export interface AddressedRow {
  id: number;
  video_id: string;
  item_key: string;
  addressed: boolean | null;
  quote_verified: boolean;
  valid: boolean;
}

/**
 * Videos where, for at least one of `keys`, the LATEST row (highest id, across all the given rows)
 * says addressed = true, quote_verified = true and valid = true. Rows of other items are ignored.
 */
export function addressedVideos(rows: Iterable<AddressedRow>, keys: readonly string[]): Set<string> {
  const want = new Set(keys);
  const latest = new Map<string, AddressedRow>();
  for (const r of rows) {
    if (!want.has(r.item_key)) continue;
    const k = `${r.video_id}\u0000${r.item_key}`;
    const cur = latest.get(k);
    if (!cur || r.id > cur.id) latest.set(k, r);
  }
  const out = new Set<string>();
  for (const r of latest.values()) if (r.addressed === true && r.quote_verified === true && r.valid === true) out.add(r.video_id);
  return out;
}
