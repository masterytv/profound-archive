/** Test helper of the NDE elements study: builds checklist answers (JSON text) for the fake model. Not a *.test.ts file. */
import { ELEMENT_CODES } from '../el/checklist';

export interface Item { code: string; status: 'described' | 'not_described' | 'unclear'; quote?: string | null; asked?: boolean; value?: string | null }

/** A full answer: every checklist item not_described (F01 / F02 "not said") except the ones given. */
export function answerJson(given: ReadonlyArray<Item>): string {
  const by = new Map(given.map((g) => [g.code, g]));
  return JSON.stringify({
    elements: ELEMENT_CODES.map((code) => {
      const g = by.get(code);
      if (g) return { code, status: g.status, quote: g.status === 'not_described' ? null : g.quote ?? null, asked: g.asked ?? false, value: g.value ?? (code === 'F01' || code === 'F02' ? 'not said' : null) };
      return { code, status: 'not_described', quote: null, asked: false, value: code === 'F01' || code === 'F02' ? 'not said' : null };
    }),
  });
}
