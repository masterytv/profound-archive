-- ============================================================
-- Identity and story linking — il_* tables, views, RLS, immutability
-- ============================================================
-- Design: research/identity-linking/PLAN.md §2 (authoritative).
--
-- NOTE: staging and production share one database — running this IS a
-- production change. It only ADDS new il_* objects and touches no existing
-- table (no bt_*, no rt_*, no live table). There are deliberately NO foreign
-- keys from il_* to nde_vids or experiencer_profiles (they would add RI triggers
-- that block the live app's deletes); ids are checked in code. FKs among il_*
-- tables are kept. Tom runs it deliberately.
--
-- No view or trigger reads a live table: a version stores each telling's experience_type when it is
-- built, so a frozen version's counts never move when nde_analysis changes.
-- Rollback: supabase/rollbacks/20261210_001_identity_linking_rollback.sql
--
-- Access model (same as bt_*):
--   * Service role only. RLS is ENABLED on every il_ table with NO policies, and anon/authenticated
--     privileges are revoked. Views are security_invoker so they cannot read around RLS.
--   * Append-only. A trigger blocks UPDATE, DELETE and TRUNCATE on every il_ table; the one exception
--     is the bookkeeping columns of il_runs (status, actual_usage, actual_cost_usd, batch_ids,
--     finished_at). Corrections are APPENDED; il_latest_decision resolves to the newest row.
--   * A link version is frozen (or withdrawn) by APPENDING an il_version_events row; after either, a
--     trigger refuses new member rows for that version. The version row is locked while members are
--     inserted and while an event is added, so a freeze cannot interleave with a build.
--   * Version 0 (imported from bt_effective_person_map) and videos the fingerprint pass could not read
--     carry the label 'not_read': counted separately, never silently as own.
--   * Code conventions (not enforced here): 'pair:' keys put the lower reading id first; a failed or
--     canceled run is never resumed under the same id (a new run is started).
--   * The table owner can still DROP, ALTER or DISABLE TRIGGER (as for bt_*): append-only protects
--     against the service role, not the owner.
--   * Transcript text is never stored. Quotes (a sentence or two) and model outputs are; raw request
--     bodies are not (only their sha256).
-- ============================================================

BEGIN;

-- ── Runs ─────────────────────────────────────────────────────
CREATE TABLE public.il_runs (
    id                 text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]{1,32}$'),   -- embedded in batch custom_id
    step               text NOT NULL CHECK (step IN ('import','audit','candidates','embed','fingerprint',
                                                     'compare','compare_persons','evidence','cluster_check',
                                                     'link_version','other')),
    pass               text CHECK (pass IS NULL OR pass IN ('pilot','full','retry','tranche')),
    model              text,                                   -- NULL for code-only runs
    effort             text CHECK (effort IS NULL OR effort IN ('low','medium','high','xhigh','max')),
    status             text NOT NULL DEFAULT 'estimated'
                       CHECK (status IN ('estimated','submitting','submitted','collecting','completed','failed','canceled')),
    params             jsonb NOT NULL DEFAULT '{}'::jsonb,     -- seed, sample ids, max_tokens, tranche
    estimate           jsonb,                                  -- the free estimate shown at the gate
    estimated_cost_usd numeric(10,4),
    budget_usd         numeric(10,4),                          -- the cap you approved for this run
    actual_usage       jsonb,                                  -- bookkeeping
    actual_cost_usd    numeric(10,4),                          -- bookkeeping
    batch_ids          text[] NOT NULL DEFAULT '{}',           -- bookkeeping, recorded before polling
    script             text,
    git_sha            text,
    created_at         timestamptz NOT NULL DEFAULT now(),
    finished_at        timestamptz,
    CONSTRAINT il_runs_paid_needs_model CHECK (
        step IN ('import','audit','candidates','link_version','other') OR model IS NOT NULL)
);
CREATE INDEX il_runs_step_idx ON public.il_runs (step, created_at DESC);

-- ── Prompts ──────────────────────────────────────────────────
CREATE TABLE public.il_prompts (
    sha256         text PRIMARY KEY CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    name           text NOT NULL,                 -- e.g. fingerprint
    version        text NOT NULL,                 -- e.g. v1
    template       text NOT NULL,                 -- prompt file contents (no transcripts)
    output_schema  jsonb,
    created_at     timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT il_prompts_name_version_key UNIQUE (name, version)
);

-- ── Raw API responses (never the request body: it would copy the transcript) ──
CREATE TABLE public.il_raw_responses (
    id              bigserial PRIMARY KEY,
    run_id          text NOT NULL REFERENCES public.il_runs(id),
    custom_id       text NOT NULL,
    attempt         smallint NOT NULL DEFAULT 1 CHECK (attempt >= 1),
    batch_id        text,
    model           text,                       -- requested model
    model_version   text,                       -- response.model
    result_type     text NOT NULL CHECK (result_type IN ('succeeded','errored','canceled','expired')),
    response        jsonb NOT NULL,             -- message object (content + usage) or error
    input_tokens    integer,
    output_tokens   integer,
    request_sha256  text CHECK (request_sha256 IS NULL OR request_sha256 ~ '^[0-9a-f]{64}$'),
    created_at      timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT il_raw_responses_run_custom_attempt_key UNIQUE (run_id, custom_id, attempt)
);
CREATE INDEX il_raw_responses_batch_idx ON public.il_raw_responses (batch_id);

-- ── Readings: one experiencer found in one video by the fingerprint pass ──
-- label: own | reading (their own written account read aloud; counts) | retelling | mention | unsure
CREATE TABLE public.il_readings (
    id                       bigserial PRIMARY KEY,
    run_id                   text NOT NULL REFERENCES public.il_runs(id),
    video_id                 text NOT NULL,
    speaker_idx              smallint NOT NULL CHECK (speaker_idx >= 0),
    label                    text NOT NULL CHECK (label IN ('own','reading','retelling','mention','unsure')),
    is_main                  boolean NOT NULL DEFAULT false,
    n_experiencers_in_video  smallint CHECK (n_experiencers_in_video IS NULL OR n_experiencers_in_video >= 0),
    stated_name              text,
    name_source              text CHECK (name_source IS NULL OR name_source IN ('self','host','title','description','none')),
    span_start_norm          integer CHECK (span_start_norm IS NULL OR span_start_norm >= 0),
    span_end_norm            integer,
    fingerprint              jsonb,               -- PLAN.md §5.1; no transcript text beyond verified quotes
    transcript_source        text CHECK (transcript_source IS NULL OR transcript_source IN
                                         ('subtitles_punctuated','subtitles_cleaned','subtitles')),
    transcript_sha256        text CHECK (transcript_sha256 IS NULL OR transcript_sha256 ~ '^[0-9a-f]{64}$'),
    prompt_sha256            text REFERENCES public.il_prompts(sha256),
    raw_response_id          bigint REFERENCES public.il_raw_responses(id),
    valid                    boolean NOT NULL DEFAULT true,
    error                    text,
    created_at               timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT il_readings_span_order CHECK (span_end_norm IS NULL OR span_start_norm IS NULL OR span_end_norm >= span_start_norm)
);
-- One VALID reading per run/video/speaker; failed attempts stay as valid = false rows. Retries happen
-- inside the same run, so a version pins exactly one reading run.
CREATE UNIQUE INDEX il_readings_run_video_speaker_valid_key ON public.il_readings (run_id, video_id, speaker_idx) WHERE valid;
CREATE INDEX il_readings_video_idx ON public.il_readings (video_id, run_id);

-- Matches a reading in one run to the same experiencer in a later run (span overlap).
CREATE TABLE public.il_reading_lineage (
    id            bigserial PRIMARY KEY,
    from_reading  bigint NOT NULL REFERENCES public.il_readings(id),
    to_reading    bigint NOT NULL REFERENCES public.il_readings(id),
    overlap       real NOT NULL CHECK (overlap >= 0 AND overlap <= 1),
    created_at    timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT il_reading_lineage_distinct CHECK (from_reading <> to_reading),
    CONSTRAINT il_reading_lineage_key UNIQUE (from_reading, to_reading)
);

-- ── Candidates: pairs to compare (video level before readings exist, reading level after) ──
CREATE TABLE public.il_candidates (
    id          bigserial PRIMARY KEY,
    run_id      text NOT NULL REFERENCES public.il_runs(id),
    level       text NOT NULL CHECK (level IN ('video','reading')),
    video_a     text NOT NULL,
    video_b     text NOT NULL,
    reading_a   bigint REFERENCES public.il_readings(id),
    reading_b   bigint REFERENCES public.il_readings(id),
    sources     text[] NOT NULL CHECK (cardinality(sources) > 0 AND sources <@ ARRAY[
                    'name','nickname','metadata','merge_candidate','tfidf','embed_card','embed_summary',
                    'reupload','same_profile','within_person','story_rep','anchor_test','blocked_check']::text[]),
    features    jsonb NOT NULL DEFAULT '{}'::jsonb,   -- similarities, ranks, fact conflicts
    created_at  timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT il_candidates_level_shape CHECK (
        (level = 'video'   AND reading_a IS NULL AND reading_b IS NULL AND video_a < video_b) OR
        (level = 'reading' AND reading_a IS NOT NULL AND reading_b IS NOT NULL AND reading_a < reading_b))
);
CREATE UNIQUE INDEX il_candidates_video_key   ON public.il_candidates (run_id, video_a, video_b) WHERE level = 'video';
CREATE UNIQUE INDEX il_candidates_reading_key ON public.il_candidates (run_id, reading_a, reading_b) WHERE level = 'reading';
CREATE INDEX il_candidates_reading_a_idx ON public.il_candidates (reading_a);
CREATE INDEX il_candidates_reading_b_idx ON public.il_candidates (reading_b);

-- ── Model judgments on a pair, two persons, or an evidence re-check ──
CREATE TABLE public.il_judgments (
    id               bigserial PRIMARY KEY,
    run_id           text NOT NULL REFERENCES public.il_runs(id),
    kind             text NOT NULL CHECK (kind IN ('pair','persons','evidence')),
    candidate_id     bigint REFERENCES public.il_candidates(id),
    target           jsonb NOT NULL DEFAULT '{}'::jsonb,    -- for 'persons': reading ids on each side
    person_verdict   text CHECK (person_verdict IS NULL OR person_verdict IN ('same','different','unsure')),
    story_verdict    text CHECK (story_verdict IS NULL OR story_verdict IN ('same','different','unsure')),
    matched          jsonb,
    conflicts        jsonb,
    name_relation    text,
    reason           text,
    code_verdict     text CHECK (code_verdict IS NULL OR code_verdict IN ('same_person','different_person','unsure')),
    rule_version     text,
    prompt_sha256    text REFERENCES public.il_prompts(sha256),
    raw_response_id  bigint REFERENCES public.il_raw_responses(id),
    valid            boolean NOT NULL DEFAULT true,
    error            text,
    created_at       timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT il_judgments_pair_needs_candidate CHECK (kind = 'persons' OR candidate_id IS NOT NULL)
);
-- One judgment per model answer and code rule, so a later rule can re-rule the same answers.
CREATE UNIQUE INDEX il_judgments_raw_response_rule_key ON public.il_judgments (raw_response_id, COALESCE(rule_version, '')) WHERE raw_response_id IS NOT NULL;
CREATE INDEX il_judgments_candidate_idx ON public.il_judgments (candidate_id, id DESC);
CREATE INDEX il_judgments_run_idx ON public.il_judgments (run_id);

-- ── Quotes, each checked on its own (exact, then the tolerant rule; PLAN.md §5.4) ──
CREATE TABLE public.il_quotes (
    id            bigserial PRIMARY KEY,
    owner_table   text NOT NULL CHECK (owner_table IN ('il_readings','il_judgments','il_cluster_checks')),
    owner_id      bigint NOT NULL,
    field         text NOT NULL,                 -- path of the quote in the answer, e.g. distinctive[2].quote
    quote         text NOT NULL,
    match         text NOT NULL CHECK (match IN ('exact','tolerant','outside_span','failed')),
    word_edits    smallint CHECK (word_edits IS NULL OR word_edits >= 0),
    norm_offset   integer,
    rule_version  text NOT NULL,
    created_at    timestamptz NOT NULL DEFAULT now()
);
-- One check per quote and rule version, so a resumed run cannot double-count tolerant matches.
-- owner_id is checked in code (it points into one of three tables).
CREATE UNIQUE INDEX il_quotes_owner_field_rule_key ON public.il_quotes (owner_table, owner_id, field, rule_version);

-- ── Cluster checks on proposed components ──
CREATE TABLE public.il_cluster_checks (
    id               bigserial PRIMARY KEY,
    run_id           text NOT NULL REFERENCES public.il_runs(id),
    members          bigint[] NOT NULL CHECK (cardinality(members) >= 2),   -- reading ids (story representatives)
    verdict          text CHECK (verdict IS NULL OR verdict IN ('one_person','split','unsure')),
    split            jsonb,
    reason           text,
    prompt_sha256    text REFERENCES public.il_prompts(sha256),
    raw_response_id  bigint REFERENCES public.il_raw_responses(id),
    valid            boolean NOT NULL DEFAULT true,
    error            text,
    created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX il_cluster_checks_raw_response_key ON public.il_cluster_checks (raw_response_id) WHERE raw_response_id IS NOT NULL;

-- ── Decisions (latest per target wins; reversible by appending) ──
-- target_key: 'pair:<reading_a>:<reading_b>' (a < b, checked in code) | 'persons:<person_a>|<person_b>'
--             | 'reading:<id>' | 'cluster:<id>' | 'v0link:<video_id>'
CREATE TABLE public.il_decisions (
    id                bigserial PRIMARY KEY,
    target_key        text NOT NULL CHECK (target_key ~ '^(pair|persons|reading|cluster|v0link):.+'),
    decision          text NOT NULL CHECK (decision IN ('same_person','different_person','same_story',
                                                        'different_story','unsure','relabel','revert')),
    new_label         text CHECK (new_label IS NULL OR new_label IN ('own','reading','retelling','mention','unsure')),
    candidate_id      bigint REFERENCES public.il_candidates(id),
    judgment_id       bigint REFERENCES public.il_judgments(id),
    cluster_check_id  bigint REFERENCES public.il_cluster_checks(id),
    decided_by        text NOT NULL,             -- 'auto:rule-v1', 'human', 'ai-marker'
    note              text,
    created_at        timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT il_decisions_relabel_needs_label CHECK ((decision = 'relabel') = (new_label IS NOT NULL)),
    CONSTRAINT il_decisions_relabel_on_reading CHECK (decision <> 'relabel' OR target_key LIKE 'reading:%')
);
CREATE INDEX il_decisions_target_idx ON public.il_decisions (target_key, id DESC);

-- ── Audit and review marks ──
CREATE TABLE public.il_marks (
    id               bigserial PRIMARY KEY,
    sample_id        text NOT NULL,              -- e.g. audit-v1, final-v1, review-v1
    item             text NOT NULL,              -- blind item id
    target           jsonb NOT NULL DEFAULT '{}'::jsonb,
    marker_id        text NOT NULL,
    marker_role      text NOT NULL CHECK (marker_role IN ('ai','human','reviewer')),
    answers          jsonb NOT NULL,
    blind            boolean NOT NULL DEFAULT true,
    shown_ai_answer  boolean NOT NULL DEFAULT false,
    created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX il_marks_sample_idx ON public.il_marks (sample_id, item, id DESC);

-- ── Link versions ──
CREATE TABLE public.il_link_versions (
    id              text PRIMARY KEY CHECK (id ~ '^v[0-9]+(\.[0-9]+)?$'),
    parent_id       text REFERENCES public.il_link_versions(id),
    rule_version    text NOT NULL,
    reading_run_id  text REFERENCES public.il_runs(id),     -- the one fingerprint run it uses (NULL for v0)
    inputs          jsonb NOT NULL DEFAULT '{}'::jsonb,     -- run ids, max decision id
    note            text,
    created_at      timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT il_link_versions_reading_run CHECK (reading_run_id IS NOT NULL OR id = 'v0')
);

CREATE TABLE public.il_version_events (
    id          bigserial PRIMARY KEY,
    version_id  text NOT NULL REFERENCES public.il_link_versions(id),
    event       text NOT NULL CHECK (event IN ('frozen','withdrawn')),
    by          text NOT NULL,
    note        text,
    created_at  timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT il_version_events_once UNIQUE (version_id, event)
);

CREATE TABLE public.il_version_persons (
    version_id          text NOT NULL REFERENCES public.il_link_versions(id),
    person_id           text NOT NULL CHECK (person_id ~ '^(profile:[0-9]+|(named|anon|il):.+)$'),
    display_name        text,
    name_status         text NOT NULL CHECK (name_status IN ('full','first_only','unnamed')),
    source_keys         text[] NOT NULL DEFAULT '{}',   -- bt keys merged into this person
    n_own_tellings      integer NOT NULL DEFAULT 0 CHECK (n_own_tellings >= 0),
    n_reading_tellings  integer NOT NULL DEFAULT 0 CHECK (n_reading_tellings >= 0),
    n_not_read_tellings integer NOT NULL DEFAULT 0 CHECK (n_not_read_tellings >= 0),
    n_stories           integer NOT NULL DEFAULT 0 CHECK (n_stories >= 0),
    created_at          timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (version_id, person_id)
);

CREATE TABLE public.il_version_stories (
    version_id              text NOT NULL REFERENCES public.il_link_versions(id),
    story_id                text NOT NULL,              -- '<person_id>/s<n>'
    person_id               text NOT NULL,
    summary                 text,
    fingerprint             jsonb,
    representative_reading  bigint REFERENCES public.il_readings(id),
    created_at              timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (version_id, story_id),
    CONSTRAINT il_version_stories_person_key UNIQUE (version_id, story_id, person_id),
    FOREIGN KEY (version_id, person_id) REFERENCES public.il_version_persons(version_id, person_id),
    CONSTRAINT il_version_stories_id_shape CHECK (starts_with(story_id, person_id || '/s'))
);

CREATE TABLE public.il_version_tellings (
    version_id   text NOT NULL REFERENCES public.il_link_versions(id),
    telling_key  text NOT NULL,                 -- '<video_id>#<speaker_idx>'
    video_id     text NOT NULL,
    speaker_idx  smallint NOT NULL CHECK (speaker_idx >= 0),
    reading_id   bigint REFERENCES public.il_readings(id),   -- NULL for version 0 (no readings yet)
    person_id    text NOT NULL,
    story_id     text,
    label        text NOT NULL CHECK (label IN ('own','reading','retelling','mention','unsure','not_read')),
    experience_type text,                        -- copied from nde_analysis when the version is built
    evidence     jsonb NOT NULL DEFAULT '{}'::jsonb,         -- decision and judgment ids
    created_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (version_id, telling_key),
    FOREIGN KEY (version_id, person_id) REFERENCES public.il_version_persons(version_id, person_id),
    -- the story must belong to the telling's own person (not enforced when story_id is NULL)
    FOREIGN KEY (version_id, story_id, person_id) REFERENCES public.il_version_stories(version_id, story_id, person_id),
    CONSTRAINT il_version_tellings_key_shape CHECK (telling_key = video_id || '#' || speaker_idx::text),
    -- not_read exactly when there is no reading (version 0, or a video the fingerprint pass could not read)
    CONSTRAINT il_version_tellings_not_read_shape CHECK ((label = 'not_read') = (reading_id IS NULL))
);
CREATE INDEX il_version_tellings_person_idx ON public.il_version_tellings (version_id, person_id);
CREATE INDEX il_version_tellings_video_idx ON public.il_version_tellings (video_id);

-- ============================================================
-- Immutability: append-only, except il_runs bookkeeping columns; frozen versions take no new rows
-- ============================================================
CREATE FUNCTION public.il_block_mutation() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $fn$
BEGIN
    RAISE EXCEPTION 'il_* tables are append-only: % on % is not permitted; append a newer row instead',
        TG_OP, TG_TABLE_NAME
        USING ERRCODE = 'restrict_violation';
END;
$fn$;

CREATE FUNCTION public.il_runs_guard_update() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $fn$
BEGIN
    IF (to_jsonb(NEW) - ARRAY['status','actual_usage','actual_cost_usd','batch_ids','finished_at'])
       IS DISTINCT FROM
       (to_jsonb(OLD) - ARRAY['status','actual_usage','actual_cost_usd','batch_ids','finished_at']) THEN
        RAISE EXCEPTION 'il_runs: only status, actual_usage, actual_cost_usd, batch_ids and finished_at may be updated'
            USING ERRCODE = 'restrict_violation';
    END IF;
    IF NOT (NEW.batch_ids @> OLD.batch_ids) THEN
        RAISE EXCEPTION 'il_runs: batch_ids may only grow' USING ERRCODE = 'restrict_violation';
    END IF;
    IF OLD.status IN ('completed','failed','canceled') AND NEW.status IS DISTINCT FROM OLD.status THEN
        RAISE EXCEPTION 'il_runs: a % run cannot change status', OLD.status USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
END;
$fn$;

CREATE FUNCTION public.il_refuse_frozen_version() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $fn$
BEGIN
    -- Waits while a freeze or withdrawal of this version is in progress (FOR UPDATE below), then
    -- checks with a fresh snapshot, so a member row can never land after a committed freeze.
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'build link versions under READ COMMITTED (the freeze check needs a fresh snapshot)'
            USING ERRCODE = 'restrict_violation';
    END IF;
    PERFORM 1 FROM public.il_link_versions v WHERE v.id = NEW.version_id FOR KEY SHARE;
    IF EXISTS (SELECT 1 FROM public.il_version_events e WHERE e.version_id = NEW.version_id) THEN
        RAISE EXCEPTION 'link version % is frozen or withdrawn: % takes no new rows', NEW.version_id, TG_TABLE_NAME
            USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
END;
$fn$;

CREATE FUNCTION public.il_lock_version_for_event() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $fn$
BEGIN
    -- Waits for any open build of this version to commit before the event is recorded.
    PERFORM 1 FROM public.il_link_versions v WHERE v.id = NEW.version_id FOR UPDATE;
    RETURN NEW;
END;
$fn$;

DO $do$
DECLARE
    t   text;
    seq text;
BEGIN
    FOREACH t IN ARRAY ARRAY[
        'il_runs','il_prompts','il_raw_responses','il_readings','il_reading_lineage','il_candidates',
        'il_judgments','il_quotes','il_cluster_checks','il_decisions','il_marks','il_link_versions',
        'il_version_events','il_version_persons','il_version_stories','il_version_tellings'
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

        EXECUTE format(
            'CREATE TRIGGER %I BEFORE DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.il_block_mutation()',
            t || '_no_delete', t);
        EXECUTE format(
            'CREATE TRIGGER %I BEFORE TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION public.il_block_mutation()',
            t || '_no_truncate', t);
        IF t <> 'il_runs' THEN
            EXECUTE format(
                'CREATE TRIGGER %I BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.il_block_mutation()',
                t || '_no_update', t);
        END IF;
    END LOOP;

    FOREACH t IN ARRAY ARRAY['il_version_persons','il_version_stories','il_version_tellings'] LOOP
        EXECUTE format(
            'CREATE TRIGGER %I BEFORE INSERT ON public.%I FOR EACH ROW EXECUTE FUNCTION public.il_refuse_frozen_version()',
            t || '_not_frozen', t);
    END LOOP;
END
$do$;

CREATE TRIGGER il_version_events_lock_version
    BEFORE INSERT ON public.il_version_events
    FOR EACH ROW EXECUTE FUNCTION public.il_lock_version_for_event();

CREATE TRIGGER il_runs_bookkeeping_only
    BEFORE UPDATE ON public.il_runs
    FOR EACH ROW EXECUTE FUNCTION public.il_runs_guard_update();

-- ============================================================
-- Views (security_invoker: underlying RLS applies; service role only)
-- ============================================================
CREATE VIEW public.il_latest_decision WITH (security_invoker = true) AS
SELECT DISTINCT ON (d.target_key) d.*
FROM public.il_decisions d
ORDER BY d.target_key, d.id DESC;

-- Witness count per version (PLAN.md §1, §8): persons with an own or reading telling; also own only,
-- typed 'nde' (stored on the telling), by name status, and the not-read tellings kept apart.
-- Quote only a version whose `frozen` is true and `withdrawn` false.
CREATE VIEW public.il_version_counts WITH (security_invoker = true) AS
SELECT v.id AS version_id,
       EXISTS (SELECT 1 FROM public.il_version_events e WHERE e.version_id = v.id AND e.event = 'frozen')    AS frozen,
       EXISTS (SELECT 1 FROM public.il_version_events e WHERE e.version_id = v.id AND e.event = 'withdrawn') AS withdrawn,
       count(DISTINCT t.person_id) FILTER (WHERE t.label IN ('own','reading'))                                AS witnesses,
       count(DISTINCT t.person_id) FILTER (WHERE t.label = 'own')                                             AS witnesses_own_only,
       count(DISTINCT t.person_id) FILTER (WHERE t.label IN ('own','reading') AND t.experience_type = 'nde')  AS witnesses_typed_nde,
       count(t.telling_key) FILTER (WHERE t.label IN ('own','reading') AND t.experience_type IS NULL)          AS tellings_missing_experience_type,
       count(DISTINCT t.person_id) FILTER (WHERE t.label IN ('own','reading') AND p.name_status = 'full')       AS witnesses_full_name,
       count(DISTINCT t.person_id) FILTER (WHERE t.label IN ('own','reading') AND p.name_status = 'first_only') AS witnesses_first_name_only,
       count(DISTINCT t.person_id) FILTER (WHERE t.label IN ('own','reading') AND p.name_status = 'unnamed')    AS witnesses_unnamed,
       count(DISTINCT t.person_id) FILTER (WHERE t.label IN ('own','reading','not_read'))                     AS persons_incl_not_read,
       count(DISTINCT t.story_id)  FILTER (WHERE t.label IN ('own','reading'))                                AS stories,
       count(t.telling_key)                                                                                   AS tellings,
       count(t.telling_key) FILTER (WHERE t.label = 'own')                                                    AS own_tellings,
       count(t.telling_key) FILTER (WHERE t.label = 'reading')                                                AS reading_tellings,
       count(t.telling_key) FILTER (WHERE t.label = 'not_read')                                               AS not_read_tellings,
       count(t.telling_key) FILTER (WHERE t.label IN ('retelling','mention','unsure'))                        AS other_tellings,
       count(DISTINCT t.video_id)                                                                             AS videos
FROM public.il_link_versions v
LEFT JOIN public.il_version_tellings t ON t.version_id = v.id
LEFT JOIN public.il_version_persons p ON p.version_id = t.version_id AND p.person_id = t.person_id
GROUP BY v.id;

-- Page data per person (read by nothing in production until Tom says so).
CREATE VIEW public.il_page_feed WITH (security_invoker = true) AS
SELECT p.version_id,
       p.person_id,
       CASE WHEN p.person_id LIKE 'profile:%' THEN substr(p.person_id, 9)::bigint END AS profile_id,
       p.display_name,
       p.name_status,
       p.n_own_tellings,
       p.n_reading_tellings,
       p.n_not_read_tellings,
       p.n_stories,
       COALESCE((
           SELECT jsonb_agg(jsonb_build_object(
                      'story_id', s.story_id,
                      'summary', s.summary,
                      'tellings', COALESCE((
                          SELECT jsonb_agg(jsonb_build_object('video_id', t.video_id, 'speaker_idx', t.speaker_idx,
                                                              'label', t.label) ORDER BY t.video_id, t.speaker_idx)
                          FROM public.il_version_tellings t
                          WHERE t.version_id = s.version_id AND t.story_id = s.story_id), '[]'::jsonb))
                  ORDER BY s.story_id)
           FROM public.il_version_stories s
           WHERE s.version_id = p.version_id AND s.person_id = p.person_id), '[]'::jsonb) AS stories,
       COALESCE((
           SELECT jsonb_agg(jsonb_build_object('video_id', t.video_id, 'speaker_idx', t.speaker_idx, 'label', t.label)
                  ORDER BY t.video_id, t.speaker_idx)
           FROM public.il_version_tellings t
           WHERE t.version_id = p.version_id AND t.person_id = p.person_id AND t.story_id IS NULL), '[]'::jsonb)
           AS tellings_without_story
FROM public.il_version_persons p;

REVOKE ALL ON public.il_latest_decision, public.il_version_counts, public.il_page_feed
    FROM anon, authenticated;

COMMIT;
