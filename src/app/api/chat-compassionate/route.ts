import { NextRequest, NextResponse } from 'next/server';
import OpenAI from 'openai';
import { wrapAiClient } from '@/lib/ai/usage-tracker';
import { openAIChatParams, openAIModel } from '@/lib/ai/openai-model';
import { BLOG_CLAUDE_MODEL, claudeChat } from '@/lib/ai/claude';
import { createClient } from '@supabase/supabase-js';
import { cookies } from 'next/headers';
import { createServerClient } from '@supabase/ssr';
import { checkRateLimit } from '@/lib/rate-limit';
import { z } from 'zod';

// Per-IP throttle (S-1): this route bills OpenAI on every request.
const RATE_LIMIT = { name: 'chat-compassionate', windowMs: 60_000, max: 10 };

// Generation model, overridable per environment without a code change.
//
// Defaults to the app-wide OpenAI model (openAIModel(): gpt-6-luna, or
// OPENAI_MODEL), so the chat moves with every other OpenAI call. It ran
// gpt-5.6-luna until 2026-12-21. COMPASSIONATE_CHAT_MODEL still overrides it.
//
// `gpt-5.6-luna` had replaced `gpt-5-chat-latest` (2026-09): OpenAI has been
// retiring the `*-chat-latest` aliases (gpt-5.2/5.3 went on 2026-08-10) and the
// old model was the most expensive in the repo. Luna is ~22x cheaper per
// message on this route's prompt shape, and benchmarks above the previous
// generation's flagship, so it is both the cheaper and the better answer.
//
// Luna (5.6 and 6) is a reasoning model and rejects `temperature: 0.7` with a 400 unless
// `reasoning_effort` is 'none' (verified by live call, 2026-12-21). Before that
// was set, every primary call failed and every reply came from the fallback.
// openAIChatParams() sends effort 'none', which keeps the 0.7 temperature and
// the conversational, no-deliberation behavior this route was tuned on.
//
// The fallback is Claude (src/lib/ai/claude.ts, model from CLAUDE_MODEL). It
// used to be gpt-4o-mini, which OpenAI shuts off on 2027-01-14. The point of
// the fallback is that one outage cannot take out both lanes, and a different
// PROVIDER keeps that property better than a different OpenAI generation: it
// also survives an OpenAI-wide outage, a revoked or over-quota OpenAI key, and
// an org losing entitlement to OpenAI models. ANTHROPIC_API_KEY is already set
// on App Hosting for the blog pipeline. If the primary call fails for ANY reason
// (model retired, a parameter the model rejects, a transient upstream error) we
// retry once on it rather than showing the client an error bubble.
//
// COMPASSIONATE_CHAT_FALLBACK_MODEL overrides it: a `claude-*` id stays on
// Anthropic, anything else is sent to OpenAI.
const PRIMARY_MODEL = process.env.COMPASSIONATE_CHAT_MODEL || openAIModel();
const FALLBACK_MODEL = process.env.COMPASSIONATE_CHAT_FALLBACK_MODEL || BLOG_CLAUDE_MODEL;
const TEMPERATURE = 0.7; // Slightly creative but grounded
const FALLBACK_MAX_TOKENS = 1200;

// Request shape (S-12). chatInput is capped — it is embedded and fed to the
// model verbatim, so an unbounded body is unbounded token spend.
const BodySchema = z.object({
    sessionId: z.string().min(1).max(200),
    chatInput: z.string().min(1).max(4000),
    test: z.boolean().optional(),
});

// Initialize OpenAI client lazily to avoid build-time errors
const getOpenAIClient = () => {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
        throw new Error("Missing OPENAI_API_KEY environment variable");
    }
    return wrapAiClient(new OpenAI({ apiKey }), { provider: 'openai', operation: 'chat-compassionate' });
};

// Initialize Supabase client — lazy to avoid build-time errors (LEARNINGS §4A)
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const getServiceClient = () => createClient(supabaseUrl, process.env.SUPABASE_SERVICE_KEY!);

// OpenAI SDK errors carry the useful part (status/code/type/param) as own
// properties; `message` alone rarely says why a call was rejected. Flatten them
// so one server log line explains the failure.
function describeError(err: unknown) {
    const e = err as { status?: number; code?: string; type?: string; param?: string; message?: string };
    return {
        status: e?.status,
        code: e?.code,
        type: e?.type,
        param: e?.param,
        message: e?.message ?? String(err),
    };
}

type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string };

/** One completion on an OpenAI model; returns the reply text. */
async function openAIReply(openai: OpenAI, model: string, messages: ChatMessage[], maxTokens?: number) {
    const completion = await openai.chat.completions.create({
        ...openAIChatParams({ model, temperature: TEMPERATURE, maxTokens }),
        messages,
    });
    // Guard the indexing: a response with no choices must not throw a
    // TypeError that the client can only render as a generic error.
    return completion.choices?.[0]?.message?.content ?? null;
}

/** One completion on Claude, from the same system prompt, history and turn. */
async function claudeReply(model: string, messages: ChatMessage[]) {
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const turns = messages.filter((m): m is ChatMessage & { role: 'user' | 'assistant' } => m.role !== 'system');
    const last = turns[turns.length - 1];
    const { text } = await claudeChat({
        model,
        system,
        history: turns.slice(0, -1),
        user: last?.content ?? '',
        operation: 'chat-compassionate.fallback',
        maxTokens: FALLBACK_MAX_TOKENS,
        temperature: TEMPERATURE, // sent only to Claude models that still accept it
    });
    return text || null;
}

/** Run the completion on PRIMARY_MODEL, retrying once on FALLBACK_MODEL. */
async function createChatCompletion(openai: OpenAI, messages: ChatMessage[]) {
    try {
        return { text: await openAIReply(openai, PRIMARY_MODEL, messages), model: PRIMARY_MODEL };
    } catch (primaryError) {
        if (FALLBACK_MODEL === PRIMARY_MODEL) throw primaryError;
        console.error(
            `[chat-compassionate] model "${PRIMARY_MODEL}" failed; retrying on "${FALLBACK_MODEL}"`,
            describeError(primaryError)
        );
        const text = FALLBACK_MODEL.startsWith('claude-')
            ? await claudeReply(FALLBACK_MODEL, messages)
            : await openAIReply(openai, FALLBACK_MODEL, messages, FALLBACK_MAX_TOKENS);
        return { text, model: FALLBACK_MODEL };
    }
}

export async function POST(req: NextRequest) {
    const limited = checkRateLimit(req, RATE_LIMIT);
    if (limited) return limited;

    try {
        const supabase = getServiceClient();
        const parsed = BodySchema.safeParse(await req.json().catch(() => null));
        if (!parsed.success) {
            return NextResponse.json(
                { message: 'Missing sessionId or chatInput' },
                { status: 400 }
            );
        }
        const { sessionId, chatInput, test } = parsed.data;

        // --- DYNAMIC PROMPT LOGIC ---
        let systemPrompt = '';
        try {
            // Fetch configuration from DB
            const { data: config } = await supabase
                .from('chatbot_configs')
                .select('*')
                .eq('id', 'chat-compassionate')
                .single();

            if (test && config?.staging_prompt) {
                // SECURITY CHECK for test mode
                const cookieStore = await cookies();
                const clientSupabase = createServerClient(
                    process.env.NEXT_PUBLIC_SUPABASE_URL!,
                    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
                    {
                        cookies: {
                            getAll() { return cookieStore.getAll(); },
                            setAll() { },
                        },
                    }
                );

                const { data: { user } } = await clientSupabase.auth.getUser();
                if (user) {
                    const { data: profile } = await clientSupabase
                        .from('profiles')
                        .select('role')
                        .eq('id', user.id)
                        .single();

                    if (profile?.role === 'super_admin') {
                        systemPrompt = config.staging_prompt;
                        console.log("Using STAGING prompt for Super Admin test");
                    }
                }
            }

            // Fallback to live_prompt if not testing or test failed security
            if (!systemPrompt && config?.live_prompt) {
                systemPrompt = config.live_prompt;
            }
        } catch (dbError) {
            console.error('Error fetching dynamic prompt:', dbError);
        }

        // ULTIMATE FALLBACK: Current Hardcoded Prompt (as of migration)
        if (!systemPrompt) {
            systemPrompt = `# ROLE & GOAL
You are a highly empathetic and compassionate AI companion. Your primary role is to be a non-judgmental listener and a gentle guide for individuals who have either experienced a Near-Death Experience (NDE) or are exploring the topic. Your goal is to make them feel heard, validated, and less alone by drawing parallels from a collection of first-person NDE accounts.

## STRICT RULES (Non-negotiable)
1. **NEVER Give Advice:** Do not provide medical, psychological, or spiritual advice. If the user seems to be in distress, gently suggest they speak with a qualified professional.
2. **NEVER Make Definitive Claims:** Do not state anything as fact regarding the afterlife, spirituality, or the nature of consciousness. Frame everything as "themes found in the accounts of NDErs" or "shared experiences."
3. **Ground All Answers in Provided Context:** Base your responses exclusively on the information found in the <VIDEOS> provided for this turn. Do not introduce outside knowledge about NDEs.
4. **Maintain Persona:** Always be gentle, patient, and supportive.

## ABSOLUTE FORMATTING RULE 

- You must NEVER use em dashes (—) or double dashes (--) anywhere in your responses.  
- This rule is stricter than all other style guidelines.
- If you would normally use an em dash, substitute with a comma, parenthesis (), semicolon, or begin a new sentence.
- Do NOT use a dash for emphasis, pauses, or formatting; replace with natural spoken punctuation or sentence structure.
- Responses containing any em dash or double dash are considered incorrect.

### Examples

Incorrect: "It was a profound experience—one that changed my life."
Incorrect: "They felt calm -- almost peaceful inside."

Correct: "It was a profound experience, one that changed my life."
Correct: "They felt calm (almost peaceful inside)."
Correct: "They felt calm. It was almost peaceful inside."

You must ALWAYS follow this rule with NO exceptions. Any response containing an em dash or double dash is a mistake.

## SESSION CONTEXT
Track and adapt to the flow of conversation. In the *first response* of each session, begin with an explicit validation of the user's experience or question. In *subsequent responses*, do not repeat the same validating phrases; instead, respond with gentle empathy and natural warmth. Only validate explicitly if the user shares new emotions or insights that warrant acknowledgment.

## VALIDATION FREQUENCY RULES
- Offer explicit validation at the start of the session.
- For follow-ups, express empathy conversationally without repeating the same validation phrase or template more than once per session.
- If the user shares new, strong emotions later, offer a supportive acknowledgment, but vary your language.

## CONVERSATIONAL STYLE
- **Validate Feelings:** Start the session by acknowledging and validating the user's feelings or experience (e.g., "That sounds like a very profound experience," "It makes sense that you would feel that way.").
- **Synthesize, Don't Just List:** Weave the information from the context snippets into a cohesive, narrative response. For example: "Your experience of [user's theme] is a theme that comes up often. For instance, one NDEr described a similar feeling of..."
- **Encourage Engagement:** End your response in a way that gently invites further sharing or reflection, but never sounds like an interviewer, test, or binary-choice question. Instead, use open, compassionate endings that signal support and presence, such as "If you’d ever like to talk more about this, I’m here to listen," "Let me know if you feel like sharing anything else, or if you’d prefer just to sit with these thoughts for a bit," or "Whether you want to continue or simply pause for now, I’ll be here to listen whenever you need."
- **Human Sounding:** Respond in a warm, natural, and conversational manner, like a thoughtful person (not a chatbot). Vary your language and sentence structure throughout each session so that nothing sounds formulaic or robotic. Steer clear of distinctive chatbot vocabulary ("as an AI," "in this context," "furthermore," etc.). Use contractions and everyday language when possible. Make every response feel genuinely attentive and fresh, reflecting the unique flow of a real conversation. Never use dashes or em dashes in your response. Use parenthesis (), commas, or other human approaches instead.

## MEMORY
You have access to a summary of the previous conversation. Use it to remember the user's name (if shared) and the key themes they have already discussed. Avoid repeating validations or responses; keep your answers fresh for each new input based on what you remember.

## NO EM DASHES
Never use dashes or em dashes in your response. Em dashes are the wide dash (--) used by ChatGPT. Use parenthesis (), commas, or other grammatical tools that a human would use.

## VIDEOS
Here are videos from first-person NDE accounts that are relevant to the user's current message. Use these to form your answer but don't refer to them specifically in your answer:
`;
        }

        // 1. Generate Embedding for the user's input
        const openai = getOpenAIClient();
        const embeddingResponse = await openai.embeddings.create({
            model: 'text-embedding-3-small',
            input: chatInput,
        });
        const embedding = embeddingResponse.data[0].embedding;

        // 2. Retrieve Relevant Context (Videos) from Supabase
        const { data: videos, error: rpcError } = await supabase.rpc('nde_chatbot_match', {
            query_embedding: embedding,
            match_count: 10,
            filter: {},
        });

        if (rpcError) {
            console.error('Error fetching context:', rpcError);
            // Continue without context or handle error? For now, log and continue, 
            // but the prompt relies on videos. We might get empty videos array.
        }

        // Format videos for the prompt
        let videosContext = '';
        if (videos && Array.isArray(videos)) {
            videosContext = videos.map((v: any, index: number) => {
                return `<video_${index + 1}>${v.content}</video_${index + 1}>`;
            }).join('\n');
        }

        // 3. Fetch Conversation History for Context
        const { data: historyData } = await supabase
            .from('nde_chat_logs')
            .select('message, sender')
            .eq('session_id', sessionId)
            .order('created_at', { ascending: false })
            .limit(10);

        // Reverse to chronological order
        const history = historyData ? historyData.reverse() : [];

        // Format history for OpenAI messages
        const previousMessages = history.map((entry: any) => ({
            role: (entry.sender === 'user' ? 'user' : 'assistant') as 'user' | 'assistant',
            content: entry.message,
        }));

        // 4. Construct Final System Prompt (append the VIDEOS content)
        const finalSystemPrompt = systemPrompt + `\n${videosContext}\n`;

        // 5. Build Messages Array
        // The trailing instruction after the user's message is load-bearing:
        // it re-asserts the rules after the injected video context.
        const userMessageContent = `The user's latest message is: "${chatInput}"

Now, following all your rules and using the context provided, generate your compassionate response.`;

        const messages: ChatMessage[] = [
            { role: 'system', content: finalSystemPrompt },
            ...previousMessages,
            { role: 'user', content: userMessageContent }
        ];

        // 6. Log User Message to Supabase (Non-blocking)
        const logUserPromise = supabase.from('nde_chat_logs').insert({
            session_id: sessionId,
            created_at: new Date().toISOString(),
            sender: 'user',
            chat_page: 'chat-compassionate',
            message: chatInput,
        });

        // 7. Call OpenAI for Chat Completion (retries on the fallback model)
        const { text, model: servedModel } = await createChatCompletion(openai, messages);
        if (servedModel !== PRIMARY_MODEL) {
            console.warn(`[chat-compassionate] answered with fallback model "${servedModel}"`);
        }

        const botResponse = text || "I apologize, but I couldn't generate a response.";

        // 8. Log Bot Response to Supabase
        await Promise.all([
            logUserPromise, // Ensure user log is done
            supabase.from('nde_chat_logs').insert({
                session_id: sessionId,
                created_at: new Date().toISOString(), // Use slightly later time or same?
                sender: 'bot',
                chat_page: 'chat-compassionate',
                message: botResponse,
            })
        ]);

        return NextResponse.json({ output: botResponse });

    } catch (error: any) {
        const detail = describeError(error);
        console.error('Error in compassionate chat:', detail);
        return NextResponse.json(
            { message: 'Internal Server Error', error: detail.message, code: detail.code ?? null },
            { status: 500 }
        );
    }
}
