-- Rollback for 20261211_001_retelling_elements.sql.
-- DESTRUCTIVE: deletes every rt_elements row (the parsed element answers; the raw responses stay in rt_raw_responses and the
-- answers can be re-parsed from them). Touches only the rt_elements table; no existing table is changed.
-- Run this BEFORE supabase/rollbacks/20261207_001_retelling_study_rollback.sql (rt_elements points at rt_runs, rt_snapshot, rt_prompts
-- and rt_raw_responses, so those cannot be dropped while it exists).

BEGIN;
DROP TABLE IF EXISTS public.rt_elements;
COMMIT;
