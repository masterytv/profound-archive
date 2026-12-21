/**
 * openAIChatParams(): request shape per OpenAI model. gpt-6-luna (the default
 * from 2026-12) rejects `max_tokens` and rejects a non-default temperature
 * unless reasoning_effort is 'none' — both verified by live 400s on
 * 2026-12-21. The legacy gpt-4o family takes the opposite shape.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_OPENAI_MODEL, isLegacyOpenAIModel, openAIChatParams, openAIModel } from '@/lib/ai/openai-model';

afterEach(() => {
    delete process.env.OPENAI_MODEL;
});

describe('openAIModel', () => {
    it('defaults to gpt-6-luna', () => {
        expect(DEFAULT_OPENAI_MODEL).toBe('gpt-6-luna');
        expect(openAIModel()).toBe('gpt-6-luna');
    });

    it('honors OPENAI_MODEL, read at call time', () => {
        process.env.OPENAI_MODEL = ' gpt-5.6-terra ';
        expect(openAIModel()).toBe('gpt-5.6-terra');
        expect(openAIChatParams().model).toBe('gpt-5.6-terra');
    });
});

describe('openAIChatParams on gpt-6-luna', () => {
    it('sends reasoning_effort none, keeps temperature, caps with max_completion_tokens', () => {
        expect(openAIChatParams({ temperature: 0.1, maxTokens: 500 })).toEqual({
            model: 'gpt-6-luna',
            reasoning_effort: 'none',
            temperature: 0.1,
            max_completion_tokens: 500,
        });
    });

    it('keeps temperature 0', () => {
        expect(openAIChatParams({ temperature: 0 }).temperature).toBe(0);
    });

    it('drops temperature when real reasoning is asked for (the model would 400)', () => {
        const p = openAIChatParams({ temperature: 0.2, reasoningEffort: 'low', maxTokens: 900 });
        expect(p).toEqual({ model: 'gpt-6-luna', reasoning_effort: 'low', max_completion_tokens: 900 });
    });

    it('never sends max_tokens', () => {
        expect(openAIChatParams({ maxTokens: 3 })).not.toHaveProperty('max_tokens');
    });
});

describe('openAIChatParams on a legacy model', () => {
    it.each(['gpt-4o-mini', 'gpt-4o', 'gpt-4o-2024-08-06', 'gpt-4.1', 'gpt-4.1-mini'])('%s keeps the old shape', (model) => {
        expect(isLegacyOpenAIModel(model)).toBe(true);
        expect(openAIChatParams({ model, temperature: 0.3, maxTokens: 200 })).toEqual({
            model,
            temperature: 0.3,
            max_tokens: 200,
        });
    });

    it.each(['gpt-6-luna', 'gpt-5.6-luna', 'gpt-5-mini'])('%s is not legacy', (model) => {
        expect(isLegacyOpenAIModel(model)).toBe(false);
    });
});
