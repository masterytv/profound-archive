#!/usr/bin/env bash
# Loads the rows the S2 -> S3 -> S4 tests produce into a THROWAWAY local Postgres cluster whose only content is the
# retelling-study migration, so the rows meet the REAL CHECK / FOREIGN KEY constraints (tests/rt-checks.ts is only a mirror).
# Never touches the real database. Steps:
#   1. RT_DUMP_FAKE_DB=<dir>/main.json npx vitest run --config scripts/retelling-study/vitest.config.ts pipeline
#      (also writes <dir>/main-flawed.json: the run with flawed model output)
#   2. PGBIN=/usr/lib/postgresql/16/bin PGRUN=<scratch dir owned by a non-root user> DUMP=<dir> \
#        runuser -u postgres -- bash scripts/retelling-study/tests/sql/run-row-shapes.sh
set -euo pipefail
PGBIN=${PGBIN:?set PGBIN}; PGRUN=${PGRUN:?set PGRUN (scratch dir)}; DUMP=${DUMP:?set DUMP (dir holding main.json and main-flawed.json)}
PORT=${PGPORT:-54377}
HERE=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$HERE/../../../.." && pwd)
mkdir -p "$PGRUN"
[ -d "$PGRUN/data" ] || "$PGBIN/initdb" -D "$PGRUN/data" -A trust > /dev/null
"$PGBIN/pg_ctl" -D "$PGRUN/data" -o "-p $PORT -k $PGRUN -c listen_addresses=''" -l "$PGRUN/log" -w start > /dev/null
trap '"$PGBIN/pg_ctl" -D "$PGRUN/data" -m fast stop > /dev/null' EXIT
P="$PGBIN/psql -h $PGRUN -p $PORT -U $(id -un) -v ON_ERROR_STOP=1 -q"
for DB in rt_main rt_flawed; do
  $P -d postgres -c "DROP DATABASE IF EXISTS $DB" -c "CREATE DATABASE $DB"
  $P -d "$DB" -c "DO \$\$ BEGIN CREATE ROLE anon NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END \$\$" -c "DO \$\$ BEGIN CREATE ROLE authenticated NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END \$\$"
  $P -d "$DB" -f "$ROOT/supabase/migrations/20261207_001_retelling_study.sql"
done
$P -d rt_main -At -c "select json_object_agg(table_name, cols) from (select table_name, json_agg(column_name) cols from information_schema.columns where table_schema='public' and table_name like 'rt\_%' group by table_name) x" > "$PGRUN/cols.json"
cp "$DUMP/main.json" "$DUMP/main-flawed.json" "$PGRUN/"
cp "$HERE/load-dump.js" "$PGRUN/gen.js"
node "$PGRUN/gen.js" "$PGRUN/cols.json"
echo "--- main chain (valid rows)"; $P -d rt_main -f "$PGRUN/load-main.sql"
echo "--- flawed chain (invalid rows kept, flagged)"; $P -d rt_flawed -f "$PGRUN/load-main-flawed.sql"
echo "retelling-study row shapes: both chains satisfied the migration's CHECK and FK constraints"
