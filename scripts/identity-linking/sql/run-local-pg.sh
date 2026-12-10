#!/usr/bin/env bash
# Applies the identity-linking migration + rollback + behaviour test to a THROWAWAY local
# Postgres cluster (never the real database). Needs a Postgres server binary dir.
# Usage: PGBIN=/usr/lib/postgresql/16/bin PGRUN=<writable dir> scripts/identity-linking/sql/run-local-pg.sh
# Run as a non-root user (or via runuser -u postgres) if postgres refuses root.
set -euo pipefail
PGBIN=${PGBIN:?set PGBIN}; PGRUN=${PGRUN:?set PGRUN (scratch dir)}; PORT=${PGPORT:-54331}
HERE=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$HERE/../../.." && pwd)
MIG="$ROOT/supabase/migrations/20261210_001_identity_linking.sql"
RB="$ROOT/supabase/rollbacks/20261210_001_identity_linking_rollback.sql"
mkdir -p "$PGRUN"
[ -d "$PGRUN/data" ] || "$PGBIN/initdb" -D "$PGRUN/data" -A trust -U postgres >/dev/null
"$PGBIN/pg_ctl" -D "$PGRUN/data" -o "-p $PORT -k $PGRUN -c listen_addresses=''" -l "$PGRUN/log" -w start >/dev/null
trap '"$PGBIN/pg_ctl" -D "$PGRUN/data" -m fast stop >/dev/null' EXIT
P="psql -h $PGRUN -p $PORT -U postgres -v ON_ERROR_STOP=1 -q"
$P -c "DROP DATABASE IF EXISTS il_test" -c "CREATE DATABASE il_test"
P="$P -d il_test"
$P <<'SQL'
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
END $$;
CREATE TABLE public.nde_analysis(video_id text PRIMARY KEY, experience_type text);
INSERT INTO nde_analysis VALUES ('v1','nde'),('v2','nde'),('v3','obe'),('v4','ste');
-- A pre-existing table the migration must not touch.
CREATE TABLE public.bt_runs(id text PRIMARY KEY);
INSERT INTO bt_runs VALUES ('keep');
SQL
$P -f "$MIG"
$P -f "$RB"
$P -c "DO \$\$ BEGIN IF to_regclass('public.il_runs') IS NOT NULL OR to_regclass('public.bt_runs') IS NULL OR (SELECT count(*) FROM public.bt_runs) <> 1 THEN RAISE EXCEPTION 'rollback removed the wrong objects'; END IF; END \$\$"
$P -f "$MIG"
$P -t -f "$HERE/behavior.sql"
