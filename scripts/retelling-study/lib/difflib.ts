/**
 * Faithful port of Python's difflib.SequenceMatcher(None, a, b, autojunk=False).get_matching_blocks()
 * (CPython Lib/difflib.py): no junk function, no automatic junk, so b2j has an entry for every element of b
 * and the "popular" and "junk" extension loops of find_longest_match are no-ops. The longest match is
 * therefore the plain dynamic-programming one, with the same tie-breaks: among equally long matches the one
 * that starts earliest in a, and among those the one that starts earliest in b.
 *
 * Tests compare the result block for block with fixtures produced by running Python difflib itself
 * (tests/fixtures/make_difflib_fixtures.py).
 *
 * Elements can be any primitive (strings, numbers) compared with ===.
 */

export interface Block {
  /** start in a */
  i: number;
  /** start in b */
  j: number;
  /** length */
  size: number;
}

/** b2j: element -> ascending list of its indices in b. */
function indexB<T>(b: ArrayLike<T>): Map<T, number[]> {
  const b2j = new Map<T, number[]>();
  for (let j = 0; j < b.length; j++) {
    const list = b2j.get(b[j]);
    if (list) list.push(j); else b2j.set(b[j], [j]);
  }
  return b2j;
}

/**
 * find_longest_match(alo, ahi, blo, bhi) with no junk: the longest block a[i..i+k) == b[j..j+k) inside
 * a[alo..ahi) and b[blo..bhi); k = 0 gives (alo, blo, 0). Ties: smallest i, then smallest j.
 *
 * Python keeps j2len as a dict that is rebuilt for every i. Here two Int32Arrays (offset by one so index
 * j+1 holds the run length ending at b[j]) are swapped and only the touched cells are cleared, which is the
 * same computation without allocating a dict per element of a.
 */
function findLongestMatch<T>(
  a: ArrayLike<T>, b2j: Map<T, number[]>, alo: number, ahi: number, blo: number, bhi: number,
  prev: Int32Array, cur: Int32Array, touchedPrev: number[], touchedCur: number[],
): Block {
  let besti = alo, bestj = blo, bestsize = 0;
  touchedPrev.length = 0;
  for (let i = alo; i < ahi; i++) {
    const js = b2j.get(a[i]);
    touchedCur.length = 0;
    if (js) {
      for (let n = 0; n < js.length; n++) {
        const j = js[n];
        if (j < blo) continue;
        if (j >= bhi) break;
        const k = prev[j] + 1; // prev[j] is j2len[j-1] (cell j-1 stored at index j)
        cur[j + 1] = k;
        touchedCur.push(j + 1);
        if (k > bestsize) { besti = i - k + 1; bestj = j - k + 1; bestsize = k; }
      }
    }
    // j2len = newj2len: clear what the previous round touched, then swap
    for (let n = 0; n < touchedPrev.length; n++) prev[touchedPrev[n]] = 0;
    touchedPrev.length = 0;
    for (let n = 0; n < touchedCur.length; n++) touchedPrev.push(touchedCur[n]);
    const swap = prev; prev = cur; cur = swap;
  }
  // clear for the next call (the arrays are reused)
  for (let n = 0; n < touchedPrev.length; n++) prev[touchedPrev[n]] = 0;
  // Python then extends the match over junk/popular elements; with none of either those loops never run.
  return { i: besti, j: bestj, size: bestsize };
}

/**
 * The adjacent-block merge at the end of get_matching_blocks: consecutive blocks that touch in both
 * sequences become one. `blocks` must be sorted by (i, j). Does not add the (la, lb, 0) sentinel.
 */
export function mergeAdjacent(blocks: readonly Block[]): Block[] {
  let i1 = 0, j1 = 0, k1 = 0;
  const out: Block[] = [];
  for (const { i: i2, j: j2, size: k2 } of blocks) {
    if (i1 + k1 === i2 && j1 + k1 === j2) {
      k1 += k2;
    } else {
      if (k1) out.push({ i: i1, j: j1, size: k1 });
      i1 = i2; j1 = j2; k1 = k2;
    }
  }
  if (k1) out.push({ i: i1, j: j1, size: k1 });
  return out;
}

/**
 * get_matching_blocks(): non-overlapping in-order matching blocks, sorted, adjacent ones merged, followed by
 * the Python sentinel (a.length, b.length, 0) (kept so results can be compared with Python's output verbatim).
 */
export function matchingBlocks<T>(a: ArrayLike<T>, b: ArrayLike<T>): Block[] {
  const la = a.length, lb = b.length;
  const b2j = indexB(b);
  const prev = new Int32Array(lb + 2);
  const cur = new Int32Array(lb + 2);
  const tp: number[] = [], tc: number[] = [];
  const queue: Array<[number, number, number, number]> = [[0, la, 0, lb]];
  const found: Block[] = [];
  while (queue.length) {
    const [alo, ahi, blo, bhi] = queue.pop()!;
    const x = findLongestMatch(a, b2j, alo, ahi, blo, bhi, prev, cur, tp, tc);
    if (x.size) {
      found.push(x);
      if (alo < x.i && blo < x.j) queue.push([alo, x.i, blo, x.j]);
      if (x.i + x.size < ahi && x.j + x.size < bhi) queue.push([x.i + x.size, ahi, x.j + x.size, bhi]);
    }
  }
  found.sort((p, q) => p.i - q.i || p.j - q.j || p.size - q.size);
  const out = mergeAdjacent(found);
  out.push({ i: la, j: lb, size: 0 });
  return out;
}
