-- Rollback for 20261207_001_retelling_study.sql.
-- DESTRUCTIVE: deletes every rt_* research row (snapshot, runs, prompts, raw responses, segments,
-- details, alignments, hand marks). Touches only rt_* objects; existing tables and every bt_*
-- object are untouched. Export anything worth keeping first (the public snapshot manifest
-- results/snapshot-manifest.csv is not affected).
-- If supabase/migrations/20261211_001_retelling_elements.sql was applied, run supabase/rollbacks/20261211_001_retelling_elements_rollback.sql FIRST:
-- rt_elements points at rt_runs, rt_snapshot, rt_prompts and rt_raw_responses, so they cannot be dropped while it exists.

BEGIN;
DROP VIEW IF EXISTS public.rt_latest_marks;

DROP TABLE IF EXISTS public.rt_marks;
DROP TABLE IF EXISTS public.rt_alignments;
DROP TABLE IF EXISTS public.rt_details;
DROP TABLE IF EXISTS public.rt_segments;
DROP TABLE IF EXISTS public.rt_raw_responses;
DROP TABLE IF EXISTS public.rt_prompts;
DROP TABLE IF EXISTS public.rt_snapshot;
DROP TABLE IF EXISTS public.rt_runs;

DROP FUNCTION IF EXISTS public.rt_runs_guard_update();
DROP FUNCTION IF EXISTS public.rt_block_mutation();
COMMIT;
