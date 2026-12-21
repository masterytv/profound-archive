/**
 * The one place the OpenAI chat model is chosen.
 *
 * OpenAI shuts off gpt-4o, gpt-4o-mini, gpt-4.1 and gpt-4.1-mini (and their
 * dated snapshots) on 2027-01-14 and names gpt-6-luna as the replacement for
 * all four. Every OpenAI chat call in the app and the scripts reads its model
 * from here, so the next swap is one line (DEFAULT_OPENAI_MODEL) or one env
 * change (OPENAI_MODEL).
 *
 * gpt-6-luna is a reasoning model, and its Chat Completions surface differs
 * from gpt-4o-mini's in three ways, each confirmed by live calls (2026-12-21):
 *
 *   - `max_tokens` is rejected (400 unsupported_parameter); the cap is
 *     `max_completion_tokens`, and reasoning tokens count against it.
 *   - A non-default `temperature` is rejected (400 unsupported_value: "Only
 *     the default (1) value is supported") at every reasoning effort EXCEPT
 *     `none`. With `reasoning_effort: 'none'` it accepts temperature (and
 *     top_p) and spends zero reasoning tokens.
 *   - `response_format: {type: 'json_object'}` is accepted, as is json_schema.
 *
 * openAIChatParams() absorbs all three. By default it sends
 * `reasoning_effort: 'none'` so the analysis passes keep their calibrated
 * temperatures and their output caps mean what they meant on gpt-4o-mini
 * (no reasoning tokens eating into them). A call that asks for real reasoning
 * gets `low`/`medium`/... and loses its temperature, since the model rejects it.
 *
 * Research integrity: the corpus scored before this change was scored by
 * gpt-4o-mini (UAP classification by gpt-4o). Write the model the API actually
 * served (`completion.model`, or openAIModel()) into analysis_model-style
 * columns; never relabel old rows.
 */

import type { ReasoningEffort } from 'openai/resources/shared';

/** Default OpenAI chat model for every analysis, blog and chat call. */
export const DEFAULT_OPENAI_MODEL = 'gpt-6-luna';

/**
 * The OpenAI chat model in use: OPENAI_MODEL if set, else DEFAULT_OPENAI_MODEL.
 * Read at call time, not import time, so scripts that load .env.local after
 * their imports (dotenv.config() runs after hoisted imports) still see it.
 */
export function openAIModel(): string {
    return process.env.OPENAI_MODEL?.trim() || DEFAULT_OPENAI_MODEL;
}

export type OpenAIReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/**
 * Models that predate reasoning: they take `max_tokens` and any temperature,
 * and reject `reasoning_effort`. Kept so an OPENAI_MODEL override (or a
 * historical re-run) back to one of them still works.
 */
const LEGACY_MODEL = /^(openai\/)?(gpt-4o|gpt-4\.1|gpt-4-|gpt-4$|gpt-3\.5)/;

export function isLegacyOpenAIModel(model: string): boolean {
    return LEGACY_MODEL.test(model);
}

export interface OpenAIChatParamsArgs {
    /** Defaults to openAIModel(). */
    model?: string;
    temperature?: number;
    /** Output cap. Sent as max_completion_tokens (max_tokens on legacy models). */
    maxTokens?: number;
    /** Defaults to 'none': no reasoning tokens, temperature honored. */
    reasoningEffort?: OpenAIReasoningEffort;
}

export interface OpenAIChatParams {
    model: string;
    temperature?: number;
    max_tokens?: number;
    max_completion_tokens?: number;
    // The SDK's ReasoningEffort type (openai 6.21) predates 'max'; typed as the
    // SDK's union so the object spreads into create() without a cast.
    reasoning_effort?: ReasoningEffort;
}

/**
 * Model + sampling + cap parameters for chat.completions.create(), shaped for
 * whichever model is in use. Spread it into the call:
 *
 *     openai.chat.completions.create({
 *         ...openAIChatParams({ temperature: 0.1 }),
 *         messages,
 *         response_format: { type: 'json_object' },
 *     })
 */
export function openAIChatParams(args: OpenAIChatParamsArgs = {}): OpenAIChatParams {
    const model = args.model ?? openAIModel();

    if (isLegacyOpenAIModel(model)) {
        return {
            model,
            ...(args.temperature !== undefined ? { temperature: args.temperature } : {}),
            ...(args.maxTokens !== undefined ? { max_tokens: args.maxTokens } : {}),
        };
    }

    const effort = args.reasoningEffort ?? 'none';
    return {
        model,
        reasoning_effort: effort as ReasoningEffort,
        // Reasoning models reject a non-default temperature unless effort is 'none'.
        ...(args.temperature !== undefined && effort === 'none' ? { temperature: args.temperature } : {}),
        ...(args.maxTokens !== undefined ? { max_completion_tokens: args.maxTokens } : {}),
    };
}
