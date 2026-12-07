#!/usr/bin/env bash
# Applies the retelling-study migration + rollback + behaviour test to a THROWAWAY local Postgres
# cluster (never the real database). Needs a Postgres server binary dir. The migration depends on no
# existing table, so the scratch database only needs the anon / authenticated roles.
# Usage: PGBIN=/usr/lib/postgresql/16/bin PGRUN=<writable dir owned by a non-root user> \
#          scripts/retelling-study/tests/sql/run-local-pg.sh
# Postgres refuses to run as root: run this as that user (e.g. runuser -u postgres -- env ... bash <script>).
set -euo pipefail
PGBIN=${PGBIN:?set PGBIN}; PGRUN=${PGRUN:?set PGRUN (scratch dir)}; PORT=${PGPORT:-54331}
HERE=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$HERE/../../../.." && pwd)
mkdir -p "$PGRUN"
[ -d "$PGRUN/data" ] || "$PGBIN/initdb" -D "$PGRUN/data" -A trust >/dev/null
"$PGBIN/pg_ctl" -D "$PGRUN/data" -o "-p $PORT -k $PGRUN -c listen_addresses=''" -l "$PGRUN/log" -w start >/dev/null
trap '"$PGBIN/pg_ctl" -D "$PGRUN/data" -m fast stop >/dev/null' EXIT
P="$PGBIN/psql -h $PGRUN -p $PORT -U $(id -un) -v ON_ERROR_STOP=1 -q"
$P -d postgres -c "DROP DATABASE IF EXISTS rt_test" -c "CREATE DATABASE rt_test"
P="$P -d rt_test"
$P <<'SQL'
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
END $$;
-- Sentinels standing in for existing objects: the migration and its rollback must leave them alone.
CREATE TABLE public.nde_vids("videoId" text PRIMARY KEY);
INSERT INTO public.nde_vids VALUES ('v1'),('v2'),('v3');
CREATE FUNCTION public.bt_block_mutation() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RETURN NULL; END $f$;
CREATE TABLE public.bt_runs(id text PRIMARY KEY);
SQL
$P -f "$ROOT/supabase/migrations/20261207_001_retelling_study.sql"
$P -f "$ROOT/supabase/rollbacks/20261207_001_retelling_study_rollback.sql"
$P -c "DO \$\$ BEGIN
  IF (SELECT count(*) FROM pg_class WHERE relnamespace='public'::regnamespace AND relname LIKE 'rt\\_%') <> 0 THEN RAISE EXCEPTION 'rollback left rt_ objects'; END IF;
  IF to_regprocedure('public.rt_block_mutation()') IS NOT NULL OR to_regprocedure('public.rt_runs_guard_update()') IS NOT NULL THEN RAISE EXCEPTION 'rollback left rt_ functions'; END IF;
  IF to_regclass('public.nde_vids') IS NULL OR to_regclass('public.bt_runs') IS NULL OR to_regprocedure('public.bt_block_mutation()') IS NULL THEN RAISE EXCEPTION 'rollback removed a non-rt_ object'; END IF;
END \$\$"
$P -f "$ROOT/supabase/migrations/20261207_001_retelling_study.sql"
$P -t -f "$HERE/behavior.sql"
$P -c "DO \$\$ BEGIN
  IF (SELECT count(*) FROM public.nde_vids) <> 3 OR to_regclass('public.bt_runs') IS NULL THEN RAISE EXCEPTION 'a non-rt_ object changed'; END IF;
END \$\$"
echo "retelling-study SQL: migration, rollback, re-apply and behaviour test all passed"
