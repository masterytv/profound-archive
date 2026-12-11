-- ============================================================
-- Retelling Study, NDE elements study: one new table, rt_elements
-- ============================================================
-- Design: research/retelling-study/ELEMENTS-DESIGN.md (draft); code: scripts/retelling-study/el/.
-- WRITTEN, NOT APPLIED. The owner applies it deliberately, after review. Staging and production share ONE database,
-- so applying it IS a production change. It only ADDS one new table (and its indexes and triggers). It does not alter,
-- read from or reference any existing table except the three rt_* tables it points at by foreign key (rt_runs, rt_snapshot,
-- rt_raw_responses, rt_prompts), and it reuses the existing trigger function public.rt_block_mutation() (created by
-- 20261207_001_retelling_study.sql, which must be applied first). No existing table is altered, including question_answers.
-- Rollback: supabase/rollbacks/20261211_001_retelling_elements_rollback.sql
--
-- WHY A NEW TABLE (no existing table can hold the answers): rt_details has CHECK constraints that allow only row_kind
-- 'detail' | 'telling_code' and, for a valid row, a segment_id into rt_segments (which exists only for S2-coded tellings, so
-- never for the full cohort) or one of the four telling codes. rt_marks / rt_alignments have their own fixed vocabularies.
-- A valid element answer fits none of them without reusing a column for a meaning it does not have.
--
-- Same access model as the other rt_ tables: service role only (RLS on, no policies, anon/authenticated revoked) and append-only
-- (UPDATE, DELETE and TRUNCATE are blocked by trigger). Corrections are made by appending a newer attempt.
--
-- Rows: per model answer, ONE 'answer' row (seq 0; valid = the answer was accepted, error = why not; input_kind = what the model was shown)
-- and, when the answer parsed, one 'element' row per checklist item (seq = the item's place in the checklist, item_code G01..F04).
-- A "not retried" marker of a stored answer is a second 'answer' row (seq 1). Quotes are the experiencer's words (a few sentences).
-- Transcript text is never stored here.
-- ============================================================

BEGIN;

CREATE TABLE public.rt_elements (
    id                 bigserial PRIMARY KEY,
    run_id             text NOT NULL REFERENCES public.rt_runs(id),
    snapshot_run_id    text NOT NULL,
    video_id           text NOT NULL,
    attempt            integer NOT NULL DEFAULT 1 CHECK (attempt >= 1),
    seq                integer NOT NULL CHECK (seq >= 0),
    row_kind           text NOT NULL CHECK (row_kind IN ('answer','element')),
    item_code          text CHECK (item_code IS NULL OR item_code ~ '^[A-Z][0-9]{2}$'),     -- G01..G16, X01..X13, D01..D04, F01..F04
    item_group         text CHECK (item_group IS NULL OR item_group IN ('greyson','other','distressing','frame')),
    status             text CHECK (status IS NULL OR status IN ('described','not_described','unclear')),
    quote              text,
    asked              boolean NOT NULL DEFAULT false,         -- brought up only in answer to a question that names it
    value              text,                                    -- F01 cause, F02 age; null for every other item
    quote_verified     boolean NOT NULL DEFAULT false,
    quote_norm_offset  integer,
    input_kind         text CHECK (input_kind IS NULL OR input_kind IN ('experiencer','whole')),   -- 'answer' rows only
    model              text NOT NULL,
    model_version      text,
    prompt_hash        text NOT NULL REFERENCES public.rt_prompts(sha256),
    raw_response_id    bigint REFERENCES public.rt_raw_responses(id),
    valid              boolean NOT NULL DEFAULT true,
    error              text,
    created_at         timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT rt_elements_snapshot_fk FOREIGN KEY (snapshot_run_id, video_id)
        REFERENCES public.rt_snapshot (run_id, video_id),
    CONSTRAINT rt_elements_kind_shape CHECK (
        (row_kind = 'answer' AND item_code IS NULL AND item_group IS NULL AND status IS NULL AND quote IS NULL AND value IS NULL)
        OR
        (row_kind = 'element' AND item_code IS NOT NULL AND item_group IS NOT NULL AND status IS NOT NULL AND input_kind IS NULL)
    ),
    CONSTRAINT rt_elements_invalid_says_why CHECK (valid OR error IS NOT NULL),
    CONSTRAINT rt_elements_valid_has_quote CHECK (
        NOT valid OR row_kind <> 'element' OR status = 'not_described'
        OR (quote IS NOT NULL AND length(btrim(quote)) > 0 AND quote_verified)
    ),
    CONSTRAINT rt_elements_not_described_plain CHECK (status IS DISTINCT FROM 'not_described' OR (quote IS NULL AND NOT asked)),
    CONSTRAINT rt_elements_verified_has_offset CHECK (NOT quote_verified OR quote_norm_offset IS NOT NULL),
    CONSTRAINT rt_elements_cell_key UNIQUE (run_id, video_id, row_kind, seq, attempt)
);
CREATE INDEX rt_elements_video_idx ON public.rt_elements (snapshot_run_id, video_id, row_kind, seq);
CREATE INDEX rt_elements_raw_idx   ON public.rt_elements (raw_response_id);
CREATE INDEX rt_elements_run_idx   ON public.rt_elements (run_id, id);

-- Access and immutability, as for the other rt_ tables.
ALTER TABLE public.rt_elements ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.rt_elements FROM anon, authenticated;
REVOKE ALL ON SEQUENCE public.rt_elements_id_seq FROM anon, authenticated;

CREATE TRIGGER rt_elements_no_delete   BEFORE DELETE   ON public.rt_elements FOR EACH ROW       EXECUTE FUNCTION public.rt_block_mutation();
CREATE TRIGGER rt_elements_no_truncate BEFORE TRUNCATE ON public.rt_elements FOR EACH STATEMENT EXECUTE FUNCTION public.rt_block_mutation();
CREATE TRIGGER rt_elements_no_update   BEFORE UPDATE   ON public.rt_elements FOR EACH ROW       EXECUTE FUNCTION public.rt_block_mutation();

COMMIT;

-- ============================================================
-- Verification (read-only). Run these after applying; expected values in comments.
-- ============================================================
--   -- the table exists, RLS on (1 row, true):
--   SELECT relname, relrowsecurity FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relname = 'rt_elements';
--   -- empty (0):
--   SELECT count(*) FROM public.rt_elements;
--   -- 3 triggers (no_delete, no_truncate, no_update):
--   SELECT tgname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE NOT t.tgisinternal AND c.relname = 'rt_elements';
--   -- no policies and no anon / authenticated privileges (0 rows each):
--   SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'rt_elements';
--   SELECT grantee, privilege_type FROM information_schema.role_table_grants WHERE table_schema = 'public' AND table_name = 'rt_elements' AND grantee IN ('anon','authenticated');
