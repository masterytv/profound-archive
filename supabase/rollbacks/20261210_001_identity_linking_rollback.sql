-- Rollback for 20261210_001_identity_linking.sql.
-- DESTRUCTIVE: deletes every il_* research row (runs, raw responses, readings, judgments, decisions,
-- marks, link versions). Touches only il_* objects; bt_*, rt_* and live tables are untouched.
-- Export anything worth keeping first.

BEGIN;
DROP VIEW IF EXISTS public.il_page_feed;
DROP VIEW IF EXISTS public.il_version_counts;
DROP VIEW IF EXISTS public.il_latest_decision;

DROP TABLE IF EXISTS public.il_version_tellings;
DROP TABLE IF EXISTS public.il_version_stories;
DROP TABLE IF EXISTS public.il_version_persons;
DROP TABLE IF EXISTS public.il_version_events;
DROP TABLE IF EXISTS public.il_link_versions;
DROP TABLE IF EXISTS public.il_marks;
DROP TABLE IF EXISTS public.il_decisions;
DROP TABLE IF EXISTS public.il_cluster_checks;
DROP TABLE IF EXISTS public.il_quotes;
DROP TABLE IF EXISTS public.il_judgments;
DROP TABLE IF EXISTS public.il_candidates;
DROP TABLE IF EXISTS public.il_reading_lineage;
DROP TABLE IF EXISTS public.il_readings;
DROP TABLE IF EXISTS public.il_raw_responses;
DROP TABLE IF EXISTS public.il_prompts;
DROP TABLE IF EXISTS public.il_runs;

DROP FUNCTION IF EXISTS public.il_lock_version_for_event();
DROP FUNCTION IF EXISTS public.il_refuse_frozen_version();
DROP FUNCTION IF EXISTS public.il_runs_guard_update();
DROP FUNCTION IF EXISTS public.il_block_mutation();
COMMIT;
