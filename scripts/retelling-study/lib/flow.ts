/**
 * Flow table for the cohort flow diagram (PROTOCOL sections 5 and 12): every step prints
 * step | removed | remaining | people | reason.
 */
export interface FlowRow {
  step: string;
  /** Items (videos unless the reason says otherwise) removed at this step; null for the starting row. */
  removed: number | null;
  remaining: number;
  /** Distinct people among the remaining items, when known. */
  people: number | null;
  reason: string;
}

export class FlowTable {
  readonly rows: FlowRow[] = [];

  start(step: string, remaining: number, reason: string, people: number | null = null): this {
    this.rows.push({ step, removed: null, remaining, people, reason });
    return this;
  }

  /** Records the remaining count after a step; `removed` is derived so the table always adds up. */
  step(step: string, remaining: number, reason: string, people: number | null = null): this {
    const prev = this.rows[this.rows.length - 1];
    if (!prev) throw new Error('FlowTable.step before start');
    if (remaining > prev.remaining) throw new Error(`flow step "${step}" cannot increase the count (${prev.remaining} -> ${remaining})`);
    this.rows.push({ step, removed: prev.remaining - remaining, remaining, people, reason });
    return this;
  }

  toString(): string {
    const head = ['step', 'removed', 'remaining', 'people', 'reason'];
    const body = this.rows.map((r) => [
      r.step, r.removed === null ? '-' : String(r.removed), String(r.remaining), r.people === null ? '-' : String(r.people), r.reason,
    ]);
    const widths = head.map((h, i) => Math.max(h.length, ...body.map((b) => b[i].length)));
    const fmt = (cells: string[]) => cells.map((c, i) => (i >= 1 && i <= 3 ? c.padStart(widths[i]) : c.padEnd(widths[i]))).join('  ');
    return [fmt(head), widths.map((w) => '-'.repeat(w)).join('  '), ...body.map(fmt)].join('\n');
  }

  toJSON(): FlowRow[] {
    return this.rows;
  }
}
