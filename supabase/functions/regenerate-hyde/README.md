# regenerate-hyde (Supabase Edge Function)

Rewrites the HyDE passage (`nde_questions.ai_query`) for active questions in an
id range. Deployed on the Project Profound Supabase project; this folder is its
source, pulled from deployed version 5 on 2026-12-21 and then changed:

- Model: `gpt-4o` → `gpt-6-luna` (OpenAI shuts gpt-4o off on 2027-01-14). Same
  model and parameters as `generateHyde()` in `src/lib/questions/question-utils.ts`:
  `reasoning_effort: "none"` (gpt-6-luna only accepts `temperature: 0.85` at
  effort `none`), `temperature: 0.85`, `max_completion_tokens: 200`
  (gpt-6-luna rejects `max_tokens`). Override with the `OPENAI_MODEL` function secret.
- Auth: version 5 runs with `verify_jwt = false` and no check of its own, so
  anyone with the URL could rewrite every question's HyDE text on the project's
  OpenAI key. The function now requires `Authorization: Bearer <key>`, where the
  key is the legacy service_role JWT or a new-style secret key (`sb_secret_…`).
  A secret key is vetted against Supabase Auth's admin endpoint, because the
  function runtime's `SUPABASE_SERVICE_ROLE_KEY` holds only the legacy JWT.

Deployed as version 7 on 2026-12-21 (version 6 accepted only the legacy JWT).
Verified: no auth and a bogus key get 401, GET gets 405, and the secret key gets
past the check. To redeploy, `--no-verify-jwt` keeps the gateway setting it has
had; the function checks the key itself:

```bash
supabase functions deploy regenerate-hyde --project-ref vnycavclrndjwmpaugju --no-verify-jwt
```

Call:

```bash
curl -X POST "https://vnycavclrndjwmpaugju.supabase.co/functions/v1/regenerate-hyde?from_id=1&to_id=50" -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" -H "x-openai-key: $OPENAI_API_KEY"
```

No `OPENAI_API_KEY` function secret is set, so pass the OpenAI key in the
`x-openai-key` header (as with version 5), or the call returns
`400 Missing OpenAI key`. The call rewrites live rows (the database is shared by
staging and production) and costs one gpt-6-luna call per question.

This directory is Deno code: it is excluded from the app's `tsconfig.json`.
