-- ============================================================
-- Retelling Study research pipeline: rt_* tables, view, RLS, immutability
-- ============================================================
-- Design: research/retelling-study/PROTOCOL.md (frozen, approved 2026-12-07), sections 3 to 8 and 10.
--
-- NOTE: staging and production share one database, so running this IS a production
-- change. It only ADDS eight new rt_* tables, one view, and two new rt_* trigger
-- functions. It does not alter, read from, or reference any existing table, view or
-- function (bt_block_mutation and the bt_* tables are NOT used or changed). There are
-- deliberately NO foreign keys from rt_* to nde_vids, nde_analysis or experiencer_profiles
-- (they would add referential-integrity triggers on live tables); video ids are validated in
-- code at write time (scripts/retelling-study/lib/supabase.ts). FKs among rt_* tables are kept.
-- The owner runs it deliberately, after review.
-- Rollback: supabase/rollbacks/20261207_001_retelling_study_rollback.sql
--
-- Access model (the same as bt_*):
--   * Service role only. RLS is ENABLED on every rt_ table with NO policies, and anon /
--     authenticated privileges are revoked. The view is security_invoker.
--   * Append-only. A trigger blocks UPDATE, DELETE and TRUNCATE on every rt_ table; the one
--     exception is the bookkeeping columns of rt_runs (status, actual_usage, actual_cost_usd,
--     batch_ids, finished_at, and model_version, which is only known once the API has replied). Corrections are made by APPENDING a newer row (a newer hand mark
--     wins through the view rt_latest_marks).
--   * Transcript text is never stored here. rt_snapshot holds a SHA-256 of each transcript,
--     not the text. Quotes (a few sentences the model returned) and model outputs are stored;
--     rt_raw_responses.request holds request METADATA only (model, params, prompt hash, ids),
--     never the transcript sent to the API.
--   * Person codes (rt_snapshot.person_code) are pseudonymous. The mapping to person_key
--     (which can name a profile) lives only here, in the database, and in no public file.
--     NEVER publish anything per person keyed by person_code: the public manifest pairs codes with
--     video ids, so a per-person figure could be traced back to a named person. Aggregates only
--     (PROTOCOL section 11).
--
-- Table map (stage that writes it):
--   rt_snapshot       S0  frozen eligible-video list (PROTOCOL 3)
--   rt_runs           all one row per run (stage S0..S7, pilot or full)
--   rt_prompts        S2+ versioned prompts with SHA-256 (PROTOCOL 7)
--   rt_raw_responses  S2+ every raw API result
--   rt_segments       S2  speaker / segment-type / event spans (PROTOCOL 6b)
--   rt_details        S3  details (6a to 6c) and telling-level codes (6e)
--   rt_alignments     S4  per-pair change codes (6d)
--   rt_marks          S6  hand marks, incl. the duplicate-threshold check (PROTOCOL 4 and 8)
-- ============================================================

BEGIN;

-- ── Runs ─────────────────────────────────────────────────────
CREATE TABLE public.rt_runs (
    id                 text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]{1,32}$'),  -- embedded in batch custom_id (API: [A-Za-z0-9_-]{1,64})
    stage              text NOT NULL CHECK (stage IN ('S0','S1','S2','S3','S4','S5','S6','S7')),
    scope              text CHECK (scope IS NULL OR scope IN ('pilot','full')),
    snapshot_run_id    text REFERENCES public.rt_runs(id),     -- the S0 run this run reads; NULL for S0 itself
    status             text NOT NULL DEFAULT 'estimated'
                       CHECK (status IN ('estimated','running','submitting','submitted','collecting','completed','failed','canceled')),
    model              text,                                    -- as requested (from RT_MODEL_*); NULL for code-only stages
    model_version      text,                                    -- as reported by the API
    effort             text CHECK (effort IS NULL OR effort IN ('low','medium','high','xhigh','max')),
    params             jsonb NOT NULL DEFAULT '{}'::jsonb,      -- seeds, thresholds, prompt hashes, file hashes, flow counts
    estimate           jsonb,                                   -- printed pre-spend estimate
    estimated_cost_usd numeric,
    budget_usd         numeric,
    actual_usage       jsonb,                                   -- bookkeeping: summed usage
    actual_cost_usd    numeric,                                 -- bookkeeping
    batch_ids          text[] NOT NULL DEFAULT '{}',            -- recorded BEFORE polling
    script             text,
    git_sha            text,
    created_at         timestamptz NOT NULL DEFAULT now(),
    finished_at        timestamptz,
    CONSTRAINT rt_runs_snapshot_ref CHECK ((stage = 'S0') = (snapshot_run_id IS NULL))
);
CREATE INDEX rt_runs_stage_idx ON public.rt_runs (stage, scope, created_at DESC);

-- ── Frozen snapshot (S0; PROTOCOL 3) ─────────────────────────
-- One row per eligible video at the cutoff. person_key comes from bt_effective_person_map as it
-- stood at the cutoff (S0 rebuilds the map from bt_* rows created before the cutoff; see s0/personmap.ts).
CREATE TABLE public.rt_snapshot (
    id                bigserial PRIMARY KEY,
    run_id            text NOT NULL REFERENCES public.rt_runs(id),
    video_id          text NOT NULL,
    person_key        text NOT NULL CHECK (person_key ~ '^(profile|named|anon):.+'),
    person_code       text NOT NULL CHECK (person_code ~ '^P[0-9]{4,}$'),   -- pseudonymous
    transcript_column text NOT NULL CHECK (transcript_column IN ('subtitles_punctuated','subtitles_cleaned','subtitles')),
    transcript_sha256 text NOT NULL CHECK (transcript_sha256 ~ '^[0-9a-f]{64}$'),
    word_count        integer NOT NULL CHECK (word_count > 0),           -- whitespace-delimited tokens of the exact text
    upload_date       timestamptz,                                       -- nde_vids.date (upper bound on recording date)
    created_at_source timestamptz NOT NULL,                              -- nde_vids.created_at (ingestion time)
    title             text,
    channel_name      text,
    description       text,
    cutoff_ts         timestamptz NOT NULL,
    created_at        timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT rt_snapshot_run_video_key UNIQUE (run_id, video_id),
    CONSTRAINT rt_snapshot_before_cutoff CHECK (created_at_source < cutoff_ts)
);
CREATE INDEX rt_snapshot_person_idx ON public.rt_snapshot (run_id, person_key);
CREATE INDEX rt_snapshot_code_idx   ON public.rt_snapshot (run_id, person_code);

-- ── Prompts (inserted the first time a prompt is used) ───────
CREATE TABLE public.rt_prompts (
    sha256         text PRIMARY KEY CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    name           text NOT NULL,                                        -- e.g. segment
    version        text NOT NULL CHECK (version ~ '^v[0-9]+$'),          -- never edited in place; a change is -v2
    template       text NOT NULL,                                        -- prompt file contents (no transcripts)
    output_schema  jsonb,                                                -- JSON schema as hashed
    created_at     timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT rt_prompts_name_version_key UNIQUE (name, version)
);

-- ── Raw batch results (never the transcript) ─────────────────
CREATE TABLE public.rt_raw_responses (
    id            bigserial PRIMARY KEY,
    run_id        text NOT NULL REFERENCES public.rt_runs(id),
    custom_id     text NOT NULL,
    attempt       integer NOT NULL DEFAULT 1 CHECK (attempt >= 1),
    batch_id      text,
    model         text,                         -- requested model
    model_version text,                         -- response.model, as reported by the API
    result_type   text NOT NULL CHECK (result_type IN ('succeeded','errored','canceled','expired')),
    request       jsonb,                        -- request METADATA only (params, prompt hash, ids); no transcript text
    response      jsonb NOT NULL,               -- message object (content + usage) or error
    input_tokens  integer,
    output_tokens integer,
    created_at    timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT rt_raw_responses_run_custom_attempt_key UNIQUE (run_id, custom_id, attempt)
);
CREATE INDEX rt_raw_responses_batch_idx ON public.rt_raw_responses (batch_id);

-- ── S2: segments (PROTOCOL 6b, 7) ────────────────────────────
-- A span of one telling. Each span starts and ends on a verbatim quote that code checks against the
-- snapshot transcript. event_id labels which NDE event the span is about (people with more than one).
CREATE TABLE public.rt_segments (
    id                       bigserial PRIMARY KEY,
    run_id                   text NOT NULL REFERENCES public.rt_runs(id),
    snapshot_run_id          text NOT NULL,
    video_id                 text NOT NULL,
    attempt                  integer NOT NULL DEFAULT 1 CHECK (attempt >= 1),
    seq                      integer NOT NULL CHECK (seq >= 0),
    speaker                  text CHECK (speaker IS NULL OR speaker IN ('EXPERIENCER','INTERVIEWER','OTHER')),
    segment_type             text CHECK (segment_type IS NULL OR segment_type IN ('NDE','BACKSTORY','AFTER','OTHER')),
    event_id                 text,
    start_quote              text,
    end_quote                text,
    start_quote_verified     boolean NOT NULL DEFAULT false,
    end_quote_verified       boolean NOT NULL DEFAULT false,
    start_norm_offset        integer,
    end_norm_offset          integer,
    quote_verified           boolean NOT NULL DEFAULT false,         -- both quotes verified
    target_person_confident  boolean,                                -- multi-experiencer videos: is this the target person's speech?
    model                    text NOT NULL,
    model_version            text,
    prompt_hash              text NOT NULL REFERENCES public.rt_prompts(sha256),
    raw_response_id          bigint REFERENCES public.rt_raw_responses(id),
    valid                    boolean NOT NULL DEFAULT true,
    error                    text,
    created_at               timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT rt_segments_snapshot_fk FOREIGN KEY (snapshot_run_id, video_id)
        REFERENCES public.rt_snapshot (run_id, video_id),
    CONSTRAINT rt_segments_valid_complete CHECK (
        NOT valid OR (speaker IS NOT NULL AND segment_type IS NOT NULL
                      AND start_quote IS NOT NULL AND end_quote IS NOT NULL
                      AND length(btrim(start_quote)) > 0 AND length(btrim(end_quote)) > 0)
    ),
    CONSTRAINT rt_segments_quote_flag CHECK (quote_verified = (start_quote_verified AND end_quote_verified)),
    CONSTRAINT rt_segments_verified_has_offset CHECK (
        (NOT start_quote_verified OR start_norm_offset IS NOT NULL)
        AND (NOT end_quote_verified OR end_norm_offset IS NOT NULL)
    ),
    CONSTRAINT rt_segments_cell_key UNIQUE (run_id, video_id, seq, attempt),
    CONSTRAINT rt_segments_id_video_key UNIQUE (id, video_id)        -- target of rt_details' composite FK
);
CREATE INDEX rt_segments_video_idx ON public.rt_segments (snapshot_run_id, video_id, seq);
CREATE INDEX rt_segments_raw_idx   ON public.rt_segments (raw_response_id);

-- ── S3: details and telling-level codes (PROTOCOL 6a, 6c, 6e) ──
-- row_kind 'detail': one detail of the experiencer, with its verbatim quote and how it came up.
--   segment_type is NDE or BACKSTORY only (the compared parts). origin = VOLUNTEERED | SPECIFIC_Q |
--   INTERVIEWER | UNCLEAR. INTERVIEWER details are stored but never counted as the experiencer's.
-- row_kind 'telling_code': MEANING | CERTAINTY | TEMPLATE_TERM (AI) | SET_PIECE (code, no model).
CREATE TABLE public.rt_details (
    id                 bigserial PRIMARY KEY,
    run_id             text NOT NULL REFERENCES public.rt_runs(id),
    snapshot_run_id    text NOT NULL,
    video_id           text NOT NULL,
    attempt            integer NOT NULL DEFAULT 1 CHECK (attempt >= 1),
    seq                integer NOT NULL CHECK (seq >= 0),
    row_kind           text NOT NULL CHECK (row_kind IN ('detail','telling_code')),
    segment_id         bigint,
    segment_type       text CHECK (segment_type IS NULL OR segment_type IN ('NDE','BACKSTORY')),
    origin             text CHECK (origin IS NULL OR origin IN ('VOLUNTEERED','SPECIFIC_Q','INTERVIEWER','UNCLEAR')),
    telling_code       text CHECK (telling_code IS NULL OR telling_code IN ('MEANING','CERTAINTY','TEMPLATE_TERM','SET_PIECE')),
    term               text,                                         -- TEMPLATE_TERM: the term itself
    detail_text        text,                                         -- one-line description of the detail
    quote              text,
    quote_verified     boolean NOT NULL DEFAULT false,
    quote_norm_offset  integer,
    model              text,
    model_version      text,
    prompt_hash        text REFERENCES public.rt_prompts(sha256),
    raw_response_id    bigint REFERENCES public.rt_raw_responses(id),
    valid              boolean NOT NULL DEFAULT true,
    error              text,
    created_at         timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT rt_details_snapshot_fk FOREIGN KEY (snapshot_run_id, video_id)
        REFERENCES public.rt_snapshot (run_id, video_id),
    CONSTRAINT rt_details_segment_fk FOREIGN KEY (segment_id, video_id)
        REFERENCES public.rt_segments (id, video_id),               -- a detail cannot name a segment of another video
    CONSTRAINT rt_details_kind_shape CHECK (
        (row_kind = 'detail' AND telling_code IS NULL
            AND (NOT valid OR (segment_id IS NOT NULL AND segment_type IS NOT NULL AND origin IS NOT NULL
                               AND detail_text IS NOT NULL)))
        OR
        (row_kind = 'telling_code' AND segment_type IS NULL AND origin IS NULL
            AND (NOT valid OR telling_code IS NOT NULL))
    ),
    CONSTRAINT rt_details_valid_has_quote CHECK (NOT valid OR (quote IS NOT NULL AND length(btrim(quote)) > 0)),
    CONSTRAINT rt_details_term_needed CHECK (NOT valid OR telling_code IS DISTINCT FROM 'TEMPLATE_TERM' OR term IS NOT NULL),
    CONSTRAINT rt_details_verified_has_offset CHECK (NOT quote_verified OR quote_norm_offset IS NOT NULL),
    CONSTRAINT rt_details_model_needed CHECK (
        telling_code IS NOT DISTINCT FROM 'SET_PIECE' OR (model IS NOT NULL AND prompt_hash IS NOT NULL)   -- only SET_PIECE is made by code
    ),
    CONSTRAINT rt_details_cell_key UNIQUE (run_id, video_id, row_kind, seq, attempt),
    CONSTRAINT rt_details_id_video_key UNIQUE (id, video_id)         -- target of rt_alignments' composite FKs
);
CREATE INDEX rt_details_video_idx   ON public.rt_details (snapshot_run_id, video_id, row_kind, seq);
CREATE INDEX rt_details_segment_idx ON public.rt_details (segment_id);
CREATE INDEX rt_details_raw_idx     ON public.rt_details (raw_response_id);

-- ── S4: alignments, one row per aligned detail of a pair (PROTOCOL 6d, 7) ──
-- video_id_a is the earlier telling, video_id_b the later one. check_role 'recall_check' marks rows
-- from the second model's independent search for missed contradictions (PROTOCOL 8a).
--   CONSISTENT / SIMILAR / CONTRADICTORY: both detail ids (one in each telling).
--   OMITTED: only detail_id_a. NEW: only detail_id_b.
--   NOT_COVERED: exactly one detail id, and covered is false (the other telling did not cover that
--   part of the story, so it stays out of the rates). OTHER: at least one detail id.
CREATE TABLE public.rt_alignments (
    id                 bigserial PRIMARY KEY,
    run_id             text NOT NULL REFERENCES public.rt_runs(id),
    snapshot_run_id    text NOT NULL,
    check_role         text NOT NULL DEFAULT 'primary' CHECK (check_role IN ('primary','recall_check')),
    pair_id            text NOT NULL,                                -- <person_code>:<video_id_a>:<video_id_b>
    person_code        text NOT NULL CHECK (person_code ~ '^P[0-9]{4,}$'),
    pair_kind          text NOT NULL CHECK (pair_kind IN ('consecutive','first_last')),
    video_id_a         text NOT NULL,
    video_id_b         text NOT NULL,
    attempt            integer NOT NULL DEFAULT 1 CHECK (attempt >= 1),
    detail_id_a        bigint,
    detail_id_b        bigint,
    story_part         text,                                         -- the part of the story the detail belongs to
    covered            boolean,                                      -- did the other telling cover that part?
    change_code        text CHECK (change_code IS NULL OR change_code IN
                         ('CONSISTENT','SIMILAR','CONTRADICTORY','OMITTED','NEW','OTHER','NOT_COVERED')),
    similar_subtype    text CHECK (similar_subtype IS NULL OR similar_subtype IN ('MORE_SPECIFIC','LESS_SPECIFIC','OTHER_SHIFT')),
    quote_a            text,
    quote_b            text,
    quote_a_verified   boolean NOT NULL DEFAULT false,
    quote_b_verified   boolean NOT NULL DEFAULT false,
    quote_a_norm_offset integer,
    quote_b_norm_offset integer,
    model              text NOT NULL,
    model_version      text,
    prompt_hash        text NOT NULL REFERENCES public.rt_prompts(sha256),
    raw_response_id    bigint REFERENCES public.rt_raw_responses(id),
    valid              boolean NOT NULL DEFAULT true,
    error              text,
    created_at         timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT rt_alignments_a_snapshot_fk FOREIGN KEY (snapshot_run_id, video_id_a)
        REFERENCES public.rt_snapshot (run_id, video_id),
    CONSTRAINT rt_alignments_b_snapshot_fk FOREIGN KEY (snapshot_run_id, video_id_b)
        REFERENCES public.rt_snapshot (run_id, video_id),
    CONSTRAINT rt_alignments_a_detail_fk FOREIGN KEY (detail_id_a, video_id_a)
        REFERENCES public.rt_details (id, video_id),
    CONSTRAINT rt_alignments_b_detail_fk FOREIGN KEY (detail_id_b, video_id_b)
        REFERENCES public.rt_details (id, video_id),
    CONSTRAINT rt_alignments_distinct_videos CHECK (video_id_a <> video_id_b),
    CONSTRAINT rt_alignments_valid_complete CHECK (
        NOT valid OR (change_code IS NOT NULL AND story_part IS NOT NULL AND covered IS NOT NULL
                      AND (detail_id_a IS NOT NULL OR detail_id_b IS NOT NULL))
    ),
    CONSTRAINT rt_alignments_not_covered_flag CHECK (
        NOT valid OR ((change_code = 'NOT_COVERED') = (covered IS FALSE))
    ),
    CONSTRAINT rt_alignments_subtype CHECK (NOT valid OR ((similar_subtype IS NOT NULL) = (change_code IS NOT DISTINCT FROM 'SIMILAR'))),
    CONSTRAINT rt_alignments_code_shape CHECK (
        NOT valid OR CASE change_code
            WHEN 'CONSISTENT'    THEN detail_id_a IS NOT NULL AND detail_id_b IS NOT NULL
            WHEN 'SIMILAR'       THEN detail_id_a IS NOT NULL AND detail_id_b IS NOT NULL
            WHEN 'CONTRADICTORY' THEN detail_id_a IS NOT NULL AND detail_id_b IS NOT NULL
            WHEN 'OMITTED'       THEN detail_id_a IS NOT NULL AND detail_id_b IS NULL
            WHEN 'NEW'           THEN detail_id_a IS NULL AND detail_id_b IS NOT NULL
            WHEN 'NOT_COVERED'   THEN (detail_id_a IS NULL) <> (detail_id_b IS NULL)
            ELSE true
        END
    ),
    CONSTRAINT rt_alignments_quotes_present CHECK (
        NOT valid OR ((detail_id_a IS NULL OR quote_a IS NOT NULL) AND (detail_id_b IS NULL OR quote_b IS NOT NULL))
    ),
    CONSTRAINT rt_alignments_verified_has_offset CHECK (
        (NOT quote_a_verified OR quote_a_norm_offset IS NOT NULL)
        AND (NOT quote_b_verified OR quote_b_norm_offset IS NOT NULL)
    )
);
CREATE INDEX rt_alignments_pair_idx   ON public.rt_alignments (snapshot_run_id, pair_id, check_role, id DESC);
CREATE INDEX rt_alignments_code_idx   ON public.rt_alignments (change_code);
CREATE INDEX rt_alignments_detail_a_idx ON public.rt_alignments (detail_id_a);
CREATE INDEX rt_alignments_detail_b_idx ON public.rt_alignments (detail_id_b);
CREATE INDEX rt_alignments_raw_idx    ON public.rt_alignments (raw_response_id);

-- ── S6: hand marks (PROTOCOL 4, 8) ───────────────────────────
-- One row per answer given. The owner and a second checker are told apart by marker_id / marker_role,
-- so Cohen's kappa between people can be computed. Latest row wins per (kind, target, marker): see
-- rt_latest_marks. target_id is text because some targets are not rows (dup_threshold targets a
-- video pair, written '<video_id_a>|<video_id_b>'); for row targets it is the rt_* row id.
--   shown_ai_answer false means the marker did NOT see the AI's answer. It MUST be false for the
--   blind kinds (s4_change_blind, audit_change, dup_threshold).
--   answer holds the main answer (a change code for s4_change_blind; 'same_recording' or
--   'different_recording' for dup_threshold; 'correct'/'incorrect' for checks of an AI answer);
--   fields holds structured extras (speaker_right, type_right, quote_real, one_detail, ...).
CREATE TABLE public.rt_marks (
    id               bigserial PRIMARY KEY,
    run_id           text REFERENCES public.rt_runs(id),             -- the marking run, when there is one
    marker_id        text NOT NULL CHECK (length(btrim(marker_id)) > 0),
    marker_role      text NOT NULL CHECK (marker_role IN ('owner','second_checker')),
    mark_kind        text NOT NULL CHECK (mark_kind IN
                       ('dup_threshold','s2_span','s3_detail','s4_change_blind','s4_contradiction_review',
                        'recall_ruling','audit_change','audit_detail')),
    target_table     text CHECK (target_table IS NULL OR target_table IN
                       ('rt_segments','rt_details','rt_alignments','rt_snapshot')),
    target_id        text NOT NULL CHECK (length(btrim(target_id)) > 0),
    sample_id        text,                                           -- which sampling frame / seed the target came from
    answer           text NOT NULL,
    fields           jsonb NOT NULL DEFAULT '{}'::jsonb,
    shown_ai_answer  boolean NOT NULL DEFAULT false,
    note             text,
    presented_at     timestamptz,
    created_at       timestamptz NOT NULL DEFAULT now(),             -- when the answer was recorded
    CONSTRAINT rt_marks_blind_means_blind CHECK (
        mark_kind NOT IN ('s4_change_blind','audit_change','dup_threshold') OR shown_ai_answer IS FALSE
    ),
    CONSTRAINT rt_marks_dup_target_shape CHECK (
        mark_kind <> 'dup_threshold' OR (target_id ~ '^[^|]+\|[^|]+$' AND answer IN ('same_recording','different_recording'))
    )
);
CREATE INDEX rt_marks_target_idx ON public.rt_marks (mark_kind, target_id, marker_id, id DESC);

-- ============================================================
-- Immutability: append-only, except rt_runs bookkeeping columns
-- ============================================================
CREATE FUNCTION public.rt_block_mutation() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $fn$
BEGIN
    RAISE EXCEPTION 'rt_* tables are append-only: % on % is not permitted; append a newer row instead',
        TG_OP, TG_TABLE_NAME
        USING ERRCODE = 'restrict_violation';
END;
$fn$;

CREATE FUNCTION public.rt_runs_guard_update() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $fn$
BEGIN
    IF (to_jsonb(NEW) - ARRAY['status','actual_usage','actual_cost_usd','batch_ids','finished_at','model_version'])
       IS DISTINCT FROM
       (to_jsonb(OLD) - ARRAY['status','actual_usage','actual_cost_usd','batch_ids','finished_at','model_version']) THEN
        RAISE EXCEPTION 'rt_runs: only status, actual_usage, actual_cost_usd, batch_ids, finished_at and model_version may be updated'
            USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
END;
$fn$;

DO $do$
DECLARE
    t   text;
    seq text;
BEGIN
    FOREACH t IN ARRAY ARRAY[
        'rt_runs','rt_snapshot','rt_prompts','rt_raw_responses',
        'rt_segments','rt_details','rt_alignments','rt_marks'
    ] LOOP
        -- RLS on, no policies: only the service role (BYPASSRLS) can touch these.
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('REVOKE ALL ON public.%I FROM anon, authenticated', t);
        seq := NULL;
        IF EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = 'public' AND table_name = t AND column_name = 'id') THEN
            seq := pg_get_serial_sequence(format('public.%I', t), 'id');
        END IF;
        IF seq IS NOT NULL THEN
            EXECUTE format('REVOKE ALL ON SEQUENCE %s FROM anon, authenticated', seq);
        END IF;

        -- DELETE and TRUNCATE are blocked everywhere.
        EXECUTE format(
            'CREATE TRIGGER %I BEFORE DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.rt_block_mutation()',
            t || '_no_delete', t);
        EXECUTE format(
            'CREATE TRIGGER %I BEFORE TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION public.rt_block_mutation()',
            t || '_no_truncate', t);

        -- UPDATE is blocked everywhere except rt_runs (guarded by column).
        IF t <> 'rt_runs' THEN
            EXECUTE format(
                'CREATE TRIGGER %I BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.rt_block_mutation()',
                t || '_no_update', t);
        END IF;
    END LOOP;
END
$do$;

CREATE TRIGGER rt_runs_bookkeeping_only
    BEFORE UPDATE ON public.rt_runs
    FOR EACH ROW EXECUTE FUNCTION public.rt_runs_guard_update();

-- ============================================================
-- View (security_invoker: underlying RLS applies; service role only)
-- "Latest row wins" => a mark is corrected by appending a newer one.
-- One row per (mark_kind, target_id, marker_id), so the owner's and a second checker's marks of the
-- same target stay separate.
-- ============================================================
CREATE VIEW public.rt_latest_marks WITH (security_invoker = true) AS
SELECT DISTINCT ON (mark_kind, target_id, marker_id)
       id AS mark_id, run_id, marker_id, marker_role, mark_kind, target_table, target_id, sample_id,
       answer, fields, shown_ai_answer, note, presented_at, created_at
FROM public.rt_marks
ORDER BY mark_kind, target_id, marker_id, id DESC;

REVOKE ALL ON public.rt_latest_marks FROM anon, authenticated;

COMMIT;

-- ============================================================
-- Verification (read-only). Run these after applying; expected values in comments.
-- ============================================================
--   -- 8 tables exist, RLS on for all of them (8 rows, all true):
--   SELECT relname, relrowsecurity FROM pg_class
--    WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relname LIKE 'rt\_%' ORDER BY relname;
--   -- every table empty (all counts 0):
--   SELECT 'rt_runs' t, count(*) FROM public.rt_runs UNION ALL SELECT 'rt_snapshot', count(*) FROM public.rt_snapshot
--   UNION ALL SELECT 'rt_prompts', count(*) FROM public.rt_prompts UNION ALL SELECT 'rt_raw_responses', count(*) FROM public.rt_raw_responses
--   UNION ALL SELECT 'rt_segments', count(*) FROM public.rt_segments UNION ALL SELECT 'rt_details', count(*) FROM public.rt_details
--   UNION ALL SELECT 'rt_alignments', count(*) FROM public.rt_alignments UNION ALL SELECT 'rt_marks', count(*) FROM public.rt_marks;
--   -- triggers: 8 tables x (no_delete + no_truncate) + 7 no_update + 1 rt_runs_bookkeeping_only = 24:
--   SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
--    WHERE NOT t.tgisinternal AND c.relnamespace = 'public'::regnamespace AND c.relname LIKE 'rt\_%';
--   -- no policies on any rt_ table (0 rows):
--   SELECT tablename, policyname FROM pg_policies WHERE schemaname = 'public' AND tablename LIKE 'rt\_%';
--   -- anon / authenticated have no privileges on the rt_ tables (0 rows):
--   SELECT table_name, grantee, privilege_type FROM information_schema.role_table_grants
--    WHERE table_schema = 'public' AND table_name LIKE 'rt\_%' AND grantee IN ('anon','authenticated');
--   -- the view exists and is security_invoker (reloptions = {security_invoker=true}):
--   SELECT relname, reloptions FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relname = 'rt_latest_marks';
