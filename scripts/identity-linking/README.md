# Identity and story linking

Plan: `research/identity-linking/PLAN.md`. Person-level output (cards, marks, vectors, review lists)
goes only to `scripts/identity-linking/out/`, which is gitignored. Reports in the repo are aggregates.

## Audit of existing links (PLAN.md §3), free

```bash
python3 scripts/identity-linking/audit/sample.py
python3 scripts/identity-linking/audit/score.py
python3 scripts/identity-linking/audit/score.py --user
python3 -m unittest discover -s scripts/identity-linking/audit -p "*_test.py"
```

- `sample.py` draws the seeded, stratified sample (seed `il-audit-v1`) of clear-NDE videos outside the
  deleted channel and writes blind cards to `out/audit-v1/cards/`, the item key to `out/audit-v1-key/`
  (never shown to a marker), the marker batches and the user's blind 20% page
  (`out/audit-v1/your-marking.html`, seed `il-audit-second-v1`).
- Markers answer `audit/QUESTIONS.md`, one JSON line per item, into `out/audit-v1/marks/ai/` and
  `out/audit-v1/marks/user/`.
- `score.py` prints per-stratum error rates with Wilson 95% intervals, the weighted rate over the link
  strata (Kish effective n), the stop rule for stratum A, and (with `--user`) agreement between the two
  markers: agreement, Cohen's kappa, Gwet's AC1, positive and negative agreement.

Everything here reads the database through PostgREST GETs only (`audit/common.py`).
Needs `NEXT_PUBLIC_SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`.

## Free candidate search (PLAN.md §4, gate G3)

```bash
python3 scripts/identity-linking/candidates/fetch.py --transcripts   # read-only GETs into out/g3/cache/
python3 scripts/identity-linking/candidates/build.py                 # free, local; about 5 minutes
python3 scripts/identity-linking/candidates/build.py --reuse-reuploads   # re-run after embed.py, keeps the re-upload result
python3 scripts/identity-linking/candidates/embed_estimate.py        # free token count (tiktoken)
python3 -m unittest discover -s scripts/identity-linking/candidates -p "*_test.py"
```

- `names.py` ports `book-tally/lib/names.ts` (checked identical on real names) and adds the cross-family
  nickname rule and first-name matching.
- `build.py` writes the candidate pairs, neighbour lists, re-upload pairs and `report.json` to the
  gitignored `out/g3/`. Re-uploads use the Retelling Study's duplicate rule (500-word skip, 27% coverage by
  5-word blocks, one 50-word run); its synthetic fixtures are in `candidates/fixtures/`.
- `embed.py` is **paid** (OpenAI embeddings): it needs `--yes` and `--cap`, reads the model id from
  `IL_EMBED_MODEL` and the key from `OPENAI_API_KEY`, and stops before the cap. Run only after the owner's
  yes at the gate.

## Fingerprint pilot (PLAN.md §5.1, §10, gate G4)

```bash
python3 scripts/identity-linking/fingerprint/sample.py      # free: draws the 150-video pilot sample into out/g4/
R="npx ts-node --transpile-only --project scripts/tsconfig.json scripts/identity-linking/fingerprint/run.ts"
IL_MODEL_FINGERPRINT=claude-haiku-5-5 $R estimate            # free: count_tokens; no database writes
IL_MODEL_FINGERPRINT=claude-haiku-5-5 $R submit --yes --cap <usd>   # PAID, only after the owner's yes
IL_MODEL_FINGERPRINT=claude-haiku-5-5 $R collect             # polls, stores, checks quotes, retries within the cap
npm run test:identity-linking
```

- Prompt and schema: `prompts/fingerprint-v1.md`, `prompts/fingerprint-v1.schema.json`.
- `fingerprint/lib/quotes.ts` is the quote checker (PLAN.md §5.4): exact via `book-tally/lib/quote.ts`, the
  tolerant rule ported from the Retelling Study (`v3-logic.ts` at `2a7678c`), spans tiled from start quotes.
- `fingerprint/lib/il-db.ts` is the write guard: select-only outside `il_` tables; inserts into `il_` tables;
  `il_runs` bookkeeping only as a compare-and-set on status.
- Transcripts go from the database to the API only; nothing under `out/g4/` holds transcript text.

## Migration (you run it; it is a production change)

`supabase/migrations/20261210_001_identity_linking.sql` adds the `il_*` tables and views (PLAN.md §2) and
touches nothing else. Rollback: `supabase/rollbacks/20261210_001_identity_linking_rollback.sql`
(destructive for `il_*` only). Tested on a throwaway local Postgres, never the real database:

```bash
PGBIN=/usr/lib/postgresql/16/bin PGRUN=/tmp/il-pg scripts/identity-linking/sql/run-local-pg.sh
```
