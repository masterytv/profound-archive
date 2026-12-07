-- ============================================================
-- Book tally, Job 3: codebook-v2 answers (a new table; nothing existing is changed)
-- ============================================================
-- NOT APPLIED. A human applies it deliberately, after review.
-- Rollback: supabase/rollbacks/20261207_001_book_tally_codebook_v2_rollback.sql
--
-- Design: scripts/book-tally/codebook/codebook-v2.md (approved by the owner 2026-12-07).
--
-- WHY A NEW TABLE: bt_coded_answers (20261118_002) only accepts item keys q<N>[a-z] and f<N>
-- (CHECK item_key ~ '^(q...|f[0-9])$', and q-keys must carry a question_id). codebook-v2 items are
-- n1..n9 (n2a, n2b, n4a, n4b) with no question_id, so they cannot be stored there, and that table
-- is not altered.
--
-- NOTE: staging and production share one database, so running this IS a production change.
-- It only ADDS one bt_* table. No existing table, view, function or row is changed.
-- It depends on 20261118_001_book_tally.sql (bt_runs, bt_prompts, bt_raw_responses, and the function
-- public.bt_block_mutation()). A human applies it deliberately, after review.
--
-- Same shape and access model as bt_coded_answers: one row per (run, video, item, attempt); RLS on
-- with no policies (service role only), anon/authenticated revoked, UPDATE/DELETE/TRUNCATE blocked
-- by trigger; corrections are made by appending rows.
--   yn:  stance yes|no|mixed plus one quote.
--   mc:  choices = JSON array of 1..5 answers, each
--        {code, quote, other_text, quote_verified, quote_norm_offset, quote_check}.
--        The number of answers is limited per item by the codebook (1 = single choice); code enforces it.
-- ============================================================

BEGIN;

CREATE TABLE public.bt_coded_answers_v2 (
    id                 bigserial PRIMARY KEY,
    run_id             text NOT NULL REFERENCES public.bt_runs(id),
    video_id           text NOT NULL,
    item_key           text NOT NULL CHECK (item_key ~ '^n[0-9]{1,2}[a-z]?$'),
    question_id        integer CHECK (question_id IS NULL),   -- v2 items belong to no v1 question; kept so row shapes match v1
    kind               text NOT NULL CHECK (kind IN ('yn','mc')),
    attempt            integer NOT NULL DEFAULT 1 CHECK (attempt >= 1),
    addressed          boolean,
    stance             text CHECK (stance IS NULL OR stance IN ('yes','no','mixed')),
    quote              text,
    quote_verified     boolean NOT NULL DEFAULT false,
    quote_norm_offset  integer,
    choices            jsonb,
    confidence         integer CHECK (confidence IS NULL OR (confidence BETWEEN 0 AND 100)),
    transcript_source  text CHECK (transcript_source IS NULL OR transcript_source IN
                                   ('subtitles_punctuated','subtitles_cleaned','subtitles')),
    model              text NOT NULL,
    model_version      text,
    prompt_hash        text NOT NULL REFERENCES public.bt_prompts(prompt_hash),
    codebook_version   text NOT NULL CHECK (codebook_version = 'codebook-v2'),
    raw_response_id    bigint REFERENCES public.bt_raw_responses(id),
    valid              boolean NOT NULL DEFAULT true,
    error              text,
    created_at         timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT bt_coded_answers_v2_valid_complete CHECK (
        NOT valid OR (addressed IS NOT NULL AND confidence IS NOT NULL)
    ),
    CONSTRAINT bt_coded_answers_v2_invalid_empty CHECK (
        valid OR (addressed IS NULL AND stance IS NULL AND quote IS NULL AND choices IS NULL)
    ),
    CONSTRAINT bt_coded_answers_v2_not_addressed_empty CHECK (
        addressed IS DISTINCT FROM false OR (stance IS NULL AND quote IS NULL AND choices IS NULL)
    ),
    CONSTRAINT bt_coded_answers_v2_yn_shape CHECK (
        kind <> 'yn' OR addressed IS DISTINCT FROM true
        OR (stance IS NOT NULL AND quote IS NOT NULL AND length(btrim(quote)) > 0 AND choices IS NULL)
    ),
    CONSTRAINT bt_coded_answers_v2_mc_shape CHECK (
        kind <> 'mc' OR addressed IS DISTINCT FROM true
        OR (stance IS NULL AND quote IS NULL AND jsonb_typeof(choices) = 'array'
            AND jsonb_array_length(choices) BETWEEN 1 AND 5)
    ),
    CONSTRAINT bt_coded_answers_v2_verified_has_offset CHECK (
        kind <> 'yn' OR NOT quote_verified OR quote_norm_offset IS NOT NULL
    ),
    CONSTRAINT bt_coded_answers_v2_cell_key UNIQUE (run_id, video_id, item_key, attempt)
);
-- (run_id, video_id) lookups use the leading columns of bt_coded_answers_v2_cell_key.
CREATE INDEX bt_coded_answers_v2_item_idx  ON public.bt_coded_answers_v2 (item_key);
CREATE INDEX bt_coded_answers_v2_video_idx ON public.bt_coded_answers_v2 (video_id, item_key, id DESC);
CREATE INDEX bt_coded_answers_v2_raw_idx   ON public.bt_coded_answers_v2 (raw_response_id);

ALTER TABLE public.bt_coded_answers_v2 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.bt_coded_answers_v2 FROM anon, authenticated;
REVOKE ALL ON SEQUENCE public.bt_coded_answers_v2_id_seq FROM anon, authenticated;
CREATE TRIGGER bt_coded_answers_v2_no_update   BEFORE UPDATE   ON public.bt_coded_answers_v2 FOR EACH ROW       EXECUTE FUNCTION public.bt_block_mutation();
CREATE TRIGGER bt_coded_answers_v2_no_delete   BEFORE DELETE   ON public.bt_coded_answers_v2 FOR EACH ROW       EXECUTE FUNCTION public.bt_block_mutation();
CREATE TRIGGER bt_coded_answers_v2_no_truncate BEFORE TRUNCATE ON public.bt_coded_answers_v2 FOR EACH STATEMENT EXECUTE FUNCTION public.bt_block_mutation();

COMMIT;
