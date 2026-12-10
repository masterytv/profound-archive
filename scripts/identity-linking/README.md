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
