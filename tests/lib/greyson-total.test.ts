/**
 * The Greyson total is the sum of its 16 items. The model's own total_score
 * often disagrees with its breakdown, so analyzeGreysonScore() recomputes it.
 */
import { describe, expect, it } from 'vitest';
import { classifyGreysonScore, reconcileGreysonTotal, type GreysonAnalysisResult } from '@/lib/ai/greyson';

function result(scores: number[], total: number, classification = 'Deep NDE'): GreysonAnalysisResult {
    const it = (i: number) => ({ score: scores[i] as 0 | 1 | 2, reasoning: '' });
    return {
        total_score: total,
        classification,
        breakdown: {
            cognitive: { time_distortion: it(0), thought_speed: it(1), life_review: it(2), sudden_understanding: it(3) },
            affective: { peace_pleasantness: it(4), joy: it(5), cosmic_unity: it(6), brilliant_light: it(7) },
            paranormal: { enhanced_senses: it(8), esp: it(9), precognition: it(10), out_of_body: it(11) },
            transcendental: { unearthly_world: it(12), mystical_being: it(13), spirits_deceased: it(14), border_point_no_return: it(15) },
        },
    };
}

describe('reconcileGreysonTotal', () => {
    it('replaces a wrong model total with the item sum, and re-bands it', () => {
        // A stored gpt-4o-mini row: total 24, items summing to 6.
        const r = reconcileGreysonTotal(result([2, 2, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 24));
        expect(r.total_score).toBe(6);
        expect(r.classification).toBe('Not NDE');
    });

    it('leaves a consistent result unchanged', () => {
        const r = reconcileGreysonTotal(result(Array(16).fill(1), 16, 'Moderate NDE'));
        expect(r.total_score).toBe(16);
        expect(r.classification).toBe('Moderate NDE');
    });

    it('keeps the model values when the breakdown is incomplete or malformed', () => {
        const bad = result(Array(16).fill(2), 30);
        (bad.breakdown.cognitive as any).time_distortion = { score: 'two', reasoning: '' };
        expect(reconcileGreysonTotal(bad).total_score).toBe(30);
        const missing = result(Array(16).fill(2), 30);
        delete (missing.breakdown as any).paranormal;
        expect(reconcileGreysonTotal(missing).total_score).toBe(30);
    });
});

describe('classifyGreysonScore', () => {
    it.each([[0, 'Not NDE'], [6, 'Not NDE'], [7, 'Mild NDE'], [12, 'Mild NDE'], [13, 'Moderate NDE'], [20, 'Moderate NDE'], [21, 'Deep NDE'], [32, 'Deep NDE']])(
        '%i -> %s', (n, band) => expect(classifyGreysonScore(n)).toBe(band),
    );
});
