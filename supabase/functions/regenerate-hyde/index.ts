// Supabase Edge Function: regenerate-hyde
//
// Rewrites nde_questions.ai_query (the HyDE passage embedded for question search)
// for active questions in an id range. Source of deployed version 5, pulled
// 2026-12-21, with two changes (see README.md in this folder):
//   1. gpt-4o -> gpt-6-luna (gpt-4o shuts off 2027-01-14), same parameters as
//      generateHyde() in src/lib/questions/question-utils.ts.
//   2. A service-role bearer check: v5 ran with verify_jwt = false and no check
//      of its own, so the URL alone could rewrite every row on our OpenAI key.
//      Accepts the legacy service_role JWT or a new-style sb_secret_ key.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import OpenAI from "https://esm.sh/openai@4";

const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  SERVICE_ROLE_KEY
);

// Same model as the app (src/lib/ai/openai-model.ts). OPENAI_MODEL, if set as a
// function secret, overrides it.
const MODEL = Deno.env.get('OPENAI_MODEL')?.trim() || 'gpt-6-luna';

// gpt-6-luna is a reasoning model: it rejects max_tokens (max_completion_tokens
// instead) and rejects temperature 0.85 unless reasoning_effort is 'none'
// (live 400s, 2026-12-21). Effort 'none' also spends no reasoning tokens, so the
// 200-token cap still covers the 3-4 sentence passage as it did on gpt-4o.
// The legacy gpt-4o family takes the old shape.
function modelParams() {
  if (/^(gpt-4o|gpt-4\.1)/.test(MODEL)) {
    return { model: MODEL, temperature: 0.85, max_tokens: 200 };
  }
  return { model: MODEL, reasoning_effort: 'none', temperature: 0.85, max_completion_tokens: 200 };
}

/** Constant-time string comparison for the bearer check. */
function safeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/**
 * True when the bearer token is this project's service-role key: the legacy JWT
 * in SUPABASE_SERVICE_ROLE_KEY, or a new-style secret key (sb_secret_...), which
 * the runtime env may not hold. A secret key is vetted by Supabase Auth's admin
 * endpoint, which only a secret / service-role key can read.
 */
async function isServiceKey(token: string): Promise<boolean> {
  if (!token) return false;
  if (SERVICE_ROLE_KEY && safeEqual(token, SERVICE_ROLE_KEY)) return true;
  if (!token.startsWith('sb_secret_')) return false;
  const res = await fetch(`${Deno.env.get('SUPABASE_URL')}/auth/v1/admin/users?per_page=1`, {
    headers: { apikey: token, Authorization: `Bearer ${token}` },
  });
  await res.body?.cancel();
  return res.ok;
}

async function generateHyde(openai: OpenAI, question: string): Promise<string> {
  // `as any`: openai@4's types predate reasoning_effort 'none' and gpt-6-luna.
  const response = await openai.chat.completions.create({
    ...modelParams(),
    messages: [
      {
        role: 'system',
        content:
          'You write realistic NDE (near-death experience) testimony for semantic search indexing.\n\n' +
          'Given a question, write 3-4 short sentences that sound like they were ACTUALLY SPOKEN by a regular person in a casual YouTube interview or podcast after their NDE. This is NOT creative writing.\n\n' +
          'VOICE RULES:\n' +
          '- Plain, everyday spoken language — how a regular person talks, not how a writer writes\n' +
          '- Short sentences, 8-18 words each. No compound sentences joined by semicolons or em dashes.\n' +
          '- Lowercase is fine if it sounds more natural and conversational\n' +
          '- No metaphors, no poetic imagery, no scene-setting language\n' +
          '- Sounds unrehearsed, honest, slightly imperfect — like a real person recounting their experience\n\n' +
          'CONTENT RULES:\n' +
          '- Directly address what the question is asking — if it\'s about an abuser, say "my dad" or "my ex" was there\n' +
          '- If about pets: say the type of animal (my cat, my dog)\n' +
          '- If about children: say "my baby" or "my son"\n' +
          '- Each sentence hits the question from a slightly different angle (what they saw, what they felt, what they understood)\n' +
          '- No: "shimmering", "ethereal", "luminous", "expanse", "radiant", "enveloped", "profound"\n\n' +
          'EXAMPLE for "What if someone who hurt me is waiting on the other side?"\n' +
          'BAD: "The shimmering expanse of color was interrupted by a familiar, yet complicated face who radiated remorse..."\n' +
          'GOOD: "my dad was there. the man who hurt me my whole life was standing right there. but he wasn\'t the same person. i understood everything in an instant and i forgave him."\n\n' +
          'Output ONLY the sentences — no labels, no preamble, no quotation marks.',
      },
      { role: 'user', content: question },
    ],
  // deno-lint-ignore no-explicit-any
  } as any);

  const passage = response.choices[0]?.message?.content?.trim();
  if (!passage || passage.length < 20) throw new Error(`Short/empty passage for: ${question}`);
  return passage;
}

Deno.serve(async (req: Request) => {
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });

  const auth = req.headers.get('authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!(await isServiceKey(token))) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
  }

  const openaiKey = req.headers.get('x-openai-key') || Deno.env.get('OPENAI_API_KEY');
  if (!openaiKey) return new Response(JSON.stringify({ error: 'Missing OpenAI key' }), { status: 400 });

  const openai = new OpenAI({ apiKey: openaiKey });

  const url = new URL(req.url);
  const fromId = parseInt(url.searchParams.get('from_id') || '1');
  const toId   = parseInt(url.searchParams.get('to_id')   || '9999');

  const { data: questions, error } = await supabase
    .from('nde_questions')
    .select('id, consumer_question')
    .eq('is_active', true)
    .gte('id', fromId)
    .lte('id', toId)
    .order('id');

  if (error) return new Response(JSON.stringify({ error: error.message }), { status: 500 });
  if (!questions?.length) return new Response(JSON.stringify({ message: 'No questions in range' }));

  const results: Array<{ id: number; status: string; preview?: string; error?: string }> = [];

  for (const q of questions) {
    try {
      const newHyde = await generateHyde(openai, q.consumer_question);

      const { error: updateError } = await supabase
        .from('nde_questions')
        .update({ ai_query: newHyde })
        .eq('id', q.id);

      if (updateError) throw new Error(updateError.message);

      results.push({ id: q.id, status: 'updated', preview: newHyde.slice(0, 150) });

      await new Promise(r => setTimeout(r, 1500));
    } catch (err) {
      results.push({ id: q.id, status: 'failed', error: String(err) });
    }
  }

  const updated = results.filter(r => r.status === 'updated').length;
  const failed  = results.filter(r => r.status === 'failed').length;

  return new Response(
    JSON.stringify({ range: `${fromId}-${toId}`, summary: { total: questions.length, updated, failed }, results }),
    { headers: { 'Content-Type': 'application/json' } }
  );
});
