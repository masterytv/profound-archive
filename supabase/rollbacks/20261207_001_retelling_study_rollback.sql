-- Rollback for 20261207_001_retelling_study.sql.
-- DESTRUCTIVE: deletes every rt_* research row (snapshot, runs, prompts, raw responses, segments,
-- details, alignments, hand marks). Touches only rt_* objects; existing tables and every bt_*
-- object are untouched. Export anything worth keeping first (the public snapshot manifest
-- results/snapshot-manifest.csv is not affected).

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
