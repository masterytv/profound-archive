/**
 * The person map AS IT STOOD AT THE CUTOFF (PROTOCOL section 3).
 *
 * bt_effective_person_map is a live view; bt_* tables are append-only, so rows created after the cutoff
 * can never be removed. Instead of refusing to run when such rows exist, this rebuilds the map from only
 * the rows created before CUTOFF_TS and reproduces the logic of the four views in
 * supabase/migrations/20261118_001_book_tally.sql (bt_latest_link_decision, bt_latest_merge_decision,
 * bt_person_canonical, bt_effective_person_map):
 *
 *  1. Rows (links, link decisions, merge candidates, merge decisions) with created_at >= cutoff are ignored.
 *     A decision made after the cutoff therefore does not exist for this purpose; the link or merge goes back
 *     to the state the earlier decisions left it in (or to pending).
 *  2. Latest decision per link (resp. merge candidate) wins: highest decision id. Only 'accept' links count.
 *  3. A video with several accepted links takes the best by source precedence
 *     profile_video_ids > exact_name_match > transcript_self_name > anything else, then the lowest link id.
 *  4. Merge candidates whose latest decision is 'merge' are undirected edges; connected components are one
 *     person (transitive: A~B and B~C puts A, B, C together).
 *  5. The canonical key of a component: profile: first (lowest NUMERIC id among profile:<digits>, then
 *     non-numeric profile: keys), then named:, then anything else (anon:); ties lexicographic (JavaScript
 *     string order; the view uses the database collation, which can differ only for keys with unusual
 *     characters).
 *  6. effective person_key = canonical key of the linked key when it is in a merge component, else the key.
 */

export interface LinkRow { id: number; video_id: string; person_key: string; source: string; created_at: string }
export interface LinkDecisionRow { id: number; link_id: number; decision: string; created_at: string }
export interface CandidateRow { id: number; key_a: string; key_b: string; created_at: string }
export interface MergeDecisionRow { id: number; candidate_id: number; decision: string; created_at: string }

export interface PersonMapInputs {
  links: readonly LinkRow[];
  linkDecisions: readonly LinkDecisionRow[];
  candidates: readonly CandidateRow[];
  mergeDecisions: readonly MergeDecisionRow[];
}

const SOURCE_RANK: Record<string, number> = { profile_video_ids: 1, exact_name_match: 2, transcript_self_name: 3 };
const sourceRank = (s: string) => SOURCE_RANK[s] ?? 4;

const before = (created_at: string, cutoffMs: number) => {
  const t = Date.parse(created_at);
  return Number.isFinite(t) && t < cutoffMs;
};

/** Latest row (highest id) per key. */
function latestBy<T extends { id: number }>(rows: readonly T[], key: (r: T) => number): Map<number, T> {
  const out = new Map<number, T>();
  for (const r of rows) {
    const k = key(r);
    const prev = out.get(k);
    if (!prev || r.id > prev.id) out.set(k, r);
  }
  return out;
}

/** bt_person_canonical's ORDER BY: kind rank, numeric profile id (non-numeric last), then key. */
export function compareCanonical(a: string, b: string): number {
  const kind = (k: string) => { const p = k.split(':')[0]; return p === 'profile' ? 1 : p === 'named' ? 2 : 3; };
  // numeric id as a digit string without leading zeros (bigint-safe without BigInt)
  const num = (k: string) => (/^profile:[0-9]+$/.test(k) ? k.slice(8).replace(/^0+(?=\d)/, '') : null);
  const ka = kind(a), kb = kind(b);
  if (ka !== kb) return ka - kb;
  const na = num(a), nb = num(b);
  if (na !== null && nb !== null && na !== nb) return na.length !== nb.length ? na.length - nb.length : na < nb ? -1 : 1;
  if (na !== null && nb === null) return -1;
  if (na === null && nb !== null) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Connected components of the 'merge' edges -> canonical key per member key. */
export function canonicalKeys(edges: ReadonlyArray<readonly [string, string]>): Map<string, string> {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r)!;
    let c = x;
    while (parent.get(c) !== r) { const n = parent.get(c)!; parent.set(c, r); c = n; }
    return r;
  };
  for (const [a, b] of edges) {
    if (!parent.has(a)) parent.set(a, a);
    if (!parent.has(b)) parent.set(b, b);
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  }
  const members = new Map<string, string[]>();
  for (const k of parent.keys()) {
    const r = find(k);
    const l = members.get(r);
    if (l) l.push(k); else members.set(r, [k]);
  }
  const out = new Map<string, string>();
  for (const list of members.values()) {
    const canon = [...list].sort(compareCanonical)[0];
    for (const k of list) out.set(k, canon);
  }
  return out;
}

/** video_id -> effective person_key as of `cutoffTs`. */
export function rebuildPersonMap(input: PersonMapInputs, cutoffTs: string): Map<string, string> {
  const cutoffMs = Date.parse(cutoffTs);
  if (!Number.isFinite(cutoffMs)) throw new Error(`bad cutoff ${cutoffTs}`);

  // links accepted by their latest (pre-cutoff) decision
  const links = input.links.filter((l) => before(l.created_at, cutoffMs));
  const linkIds = new Set(links.map((l) => l.id));
  const latestLinkDecision = latestBy(input.linkDecisions.filter((d) => before(d.created_at, cutoffMs) && linkIds.has(d.link_id)), (d) => d.link_id);
  const accepted = links.filter((l) => latestLinkDecision.get(l.id)?.decision === 'accept');
  const chosen = new Map<string, LinkRow>();
  for (const l of accepted) {
    const cur = chosen.get(l.video_id);
    if (!cur || sourceRank(l.source) < sourceRank(cur.source) || (sourceRank(l.source) === sourceRank(cur.source) && l.id < cur.id)) chosen.set(l.video_id, l);
  }

  // merge components
  const cands = input.candidates.filter((c) => before(c.created_at, cutoffMs));
  const candById = new Map(cands.map((c) => [c.id, c]));
  const latestMerge = latestBy(input.mergeDecisions.filter((d) => before(d.created_at, cutoffMs) && candById.has(d.candidate_id)), (d) => d.candidate_id);
  const edges: Array<[string, string]> = [];
  for (const [cid, d] of latestMerge) if (d.decision === 'merge') edges.push([candById.get(cid)!.key_a, candById.get(cid)!.key_b]);
  const canon = canonicalKeys(edges);

  const out = new Map<string, string>();
  for (const [video, l] of chosen) out.set(video, canon.get(l.person_key) ?? l.person_key);
  return out;
}

export interface MapComparison {
  rebuilt: number;
  live: number;
  /** Videos in either map whose person_key differs, or that are in only one of them. */
  differing: number;
  onlyInRebuilt: number;
  onlyInLive: number;
  differentKey: number;
}

/** How far the live view has drifted from the rebuilt map (expected 0 while nothing changed after the cutoff). */
export function compareMaps(rebuilt: ReadonlyMap<string, string>, live: ReadonlyMap<string, string>): MapComparison {
  let onlyInRebuilt = 0, onlyInLive = 0, differentKey = 0;
  for (const [v, k] of rebuilt) {
    const l = live.get(v);
    if (l === undefined) onlyInRebuilt++; else if (l !== k) differentKey++;
  }
  for (const v of live.keys()) if (!rebuilt.has(v)) onlyInLive++;
  return { rebuilt: rebuilt.size, live: live.size, differing: onlyInRebuilt + onlyInLive + differentKey, onlyInRebuilt, onlyInLive, differentKey };
}
