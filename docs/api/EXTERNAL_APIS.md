# External API Integrations

> This document lists third-party services integrated into the project.

## OpenAI
- **Service:** OpenAI API (Models & Embeddings)
- **Purpose:** Generates embeddings for search/RAG and powers the Compassionate Chatbot.
- **Auth:** API Key (`OPENAI_API_KEY` env var).
- **Models Used:**
  - Compassionate chat: `gpt-5.6-luna` (override with `COMPASSIONATE_CHAT_MODEL`), retried once on
    Claude (`CLAUDE_MODEL`, override with `COMPASSIONATE_CHAT_FALLBACK_MODEL`) if the primary call fails.
    Replaced `gpt-5-chat-latest` in 2026-09 — see `src/lib/ai/pricing.ts` for rates
  - Everything else (analysis passes, UAP chat, HyDE, blog SEO / fact-check, entity summaries):
    `gpt-6-luna` from 2026-12 (was `gpt-4o-mini`, and `gpt-4o` for UAP classification, HyDE and the
    blog link check; OpenAI shuts those off 2027-01-14). One place: `src/lib/ai/openai-model.ts`,
    override with `OPENAI_MODEL`. Send parameters through `openAIChatParams()`: gpt-6-luna rejects
    `max_tokens` and rejects a non-default `temperature` unless `reasoning_effort` is `none`.
  - Embeddings: `text-embedding-3-small`
- **Key Locations:**
  - `src/app/api/chat-compassionate/route.ts`

## Supabase
- **Service:** Supabase (Database, Auth, Vector Store)
- **Purpose:** Primary backend.
- **Auth:**
  - Public: `NEXT_PUBLIC_SUPABASE_URL` + `NEXT_PUBLIC_SUPABASE_ANON_KEY`
  - Admin/Server: `SUPABASE_SERVICE_KEY` (Used in API routes for privileged actions).
- **Key Locations:**
  - `src/lib/supabase/client.ts`
  - `src/lib/supabase/server.ts`
