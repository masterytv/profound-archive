-- Behaviour test for 20261207_001_retelling_study.sql, run against a THROWAWAY local Postgres
-- (see run-local-pg.sh). Synthetic data only. Never run against the real DB.
\set ON_ERROR_STOP on

CREATE OR REPLACE FUNCTION pg_temp.expect(cond boolean, msg text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF cond IS NOT TRUE THEN RAISE EXCEPTION 'ASSERT FAILED: %', msg; END IF; END $$;

-- expects the statement to fail with the given SQLSTATE
CREATE OR REPLACE FUNCTION pg_temp.expect_fail(stmt text, state text, msg text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE stmt;
  EXCEPTION WHEN OTHERS THEN
    IF SQLSTATE = state THEN RETURN; END IF;
    RAISE EXCEPTION 'ASSERT FAILED: % (got SQLSTATE % %)', msg, SQLSTATE, SQLERRM;
  END;
  RAISE EXCEPTION 'ASSERT FAILED: % (statement succeeded)', msg;
END $$;

-- like expect_fail, for statements that Postgres may reject for either of two reasons
CREATE OR REPLACE FUNCTION pg_temp.expect_fail_any(stmt text, states text[], msg text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE stmt;
  EXCEPTION WHEN OTHERS THEN
    IF SQLSTATE = ANY(states) THEN RETURN; END IF;
    RAISE EXCEPTION 'ASSERT FAILED: % (got SQLSTATE % %)', msg, SQLSTATE, SQLERRM;
  END;
  RAISE EXCEPTION 'ASSERT FAILED: % (statement succeeded)', msg;
END $$;

-- ---------- runs ----------
INSERT INTO public.rt_runs (id, stage, status, params) VALUES ('s0','S0','running','{"seed":"x"}');
SELECT pg_temp.expect_fail($$INSERT INTO public.rt_runs (id, stage) VALUES ('s1x','S1')$$, '23514', 'a non-S0 run needs snapshot_run_id');
SELECT pg_temp.expect_fail($$INSERT INTO public.rt_runs (id, stage, snapshot_run_id) VALUES ('s0b','S0','s0')$$, '23514', 'S0 has no snapshot_run_id');
SELECT pg_temp.expect_fail($$INSERT INTO public.rt_runs (id, stage, snapshot_run_id) VALUES ('s9','S9','s0')$$, '23514', 'unknown stage rejected');
SELECT pg_temp.expect_fail($$INSERT INTO public.rt_runs (id, stage, snapshot_run_id, status) VALUES ('s1y','S1','s0','bogus')$$, '23514', 'unknown status rejected');
SELECT pg_temp.expect_fail($$INSERT INTO public.rt_runs (id, stage, snapshot_run_id) VALUES ('bad id!','S1','s0')$$, '23514', 'run id charset');
SELECT pg_temp.expect_fail($$INSERT INTO public.rt_runs (id, stage, snapshot_run_id) VALUES ('s1z','S1','nope')$$, '23503', 'snapshot_run_id must exist');
INSERT INTO public.rt_runs (id, stage, scope, snapshot_run_id, model, params) VALUES ('s2p','S2','pilot','s0','some-model','{}');

-- rt_runs: only bookkeeping columns may change
DO $$ DECLARE n int; BEGIN
  UPDATE public.rt_runs SET status='completed', finished_at=now(), actual_usage='{"in":1}'::jsonb, actual_cost_usd=1.5, batch_ids=ARRAY['b1'], model_version='reported-1' WHERE id='s2p';
  PERFORM pg_temp.expect((SELECT status FROM public.rt_runs WHERE id='s2p')='completed','bookkeeping update allowed');
  WITH u AS (UPDATE public.rt_runs SET status='failed' WHERE id='s2p' AND status='running' RETURNING id) SELECT count(*) INTO n FROM u;
  PERFORM pg_temp.expect(n=0,'conditional update with the wrong expected status touches 0 rows');
END $$;
SELECT pg_temp.expect_fail($$UPDATE public.rt_runs SET model='x' WHERE id='s2p'$$, '23001', 'rt_runs model update blocked');
SELECT pg_temp.expect_fail($$UPDATE public.rt_runs SET params='{"a":1}' WHERE id='s0'$$, '23001', 'rt_runs params update blocked');
SELECT pg_temp.expect_fail($$UPDATE public.rt_runs SET stage='S1' WHERE id='s0'$$, '23001', 'rt_runs stage update blocked');
SELECT pg_temp.expect_fail($$UPDATE public.rt_runs SET estimated_cost_usd=1 WHERE id='s0'$$, '23001', 'rt_runs estimate update blocked');
SELECT pg_temp.expect_fail($$UPDATE public.rt_runs SET id='zzz' WHERE id='s0'$$, '23001', 'rt_runs id update blocked');
SELECT pg_temp.expect_fail($$DELETE FROM public.rt_runs WHERE id='s0'$$, '23001', 'rt_runs delete blocked');

-- ---------- snapshot ----------
INSERT INTO public.rt_snapshot (run_id, video_id, person_key, person_code, transcript_column, transcript_sha256, word_count, upload_date, created_at_source, title, channel_name, cutoff_ts)
VALUES ('s0','v1','profile:1','P0001','subtitles_punctuated',repeat('a',64),100,'2020-01-01','2026-06-01','t','c','2026-12-07T00:00:00Z'),
       ('s0','v2','profile:1','P0001','subtitles_cleaned',repeat('b',64),90,NULL,'2026-06-02','t','c','2026-12-07T00:00:00Z'),
       ('s0','v3','anon:v3','P0002','subtitles',repeat('c',64),80,NULL,'2026-06-03',NULL,NULL,'2026-12-07T00:00:00Z');
CREATE OR REPLACE FUNCTION pg_temp.snap(p_vid text, p_key text, p_code text, p_col text, p_sha text, p_words int, p_created timestamptz) RETURNS text LANGUAGE sql AS $f$
  SELECT format($q$INSERT INTO public.rt_snapshot (run_id, video_id, person_key, person_code, transcript_column, transcript_sha256, word_count, created_at_source, cutoff_ts)
  VALUES ('s0', %L, %L, %L, %L, %L, %s, %L, '2026-12-07T00:00:00Z')$q$, p_vid, p_key, p_code, p_col, p_sha, p_words, p_created) $f$;
SELECT pg_temp.expect_fail(pg_temp.snap('v1','profile:1','P0001','subtitles',repeat('a',64),1,'2026-06-01'), '23505', 'snapshot (run, video) unique');
SELECT pg_temp.expect_fail(pg_temp.snap('x1','profile:1','P0001','subtitles','short',1,'2026-06-01'), '23514', 'sha256 must be 64 hex');
SELECT pg_temp.expect_fail(pg_temp.snap('x1','profile:1','P0001','subtitles',repeat('A',64),1,'2026-06-01'), '23514', 'sha256 lowercase hex only');
SELECT pg_temp.expect_fail(pg_temp.snap('x1','profile:1','P0001','subtitles',repeat('a',64),0,'2026-06-01'), '23514', 'word_count > 0');
SELECT pg_temp.expect_fail(pg_temp.snap('x1','profile:1','P0001','transcript',repeat('a',64),1,'2026-06-01'), '23514', 'transcript column vocabulary');
SELECT pg_temp.expect_fail(pg_temp.snap('x1','bob smith','P0001','subtitles',repeat('a',64),1,'2026-06-01'), '23514', 'person_key format');
SELECT pg_temp.expect_fail(pg_temp.snap('x1','profile:1','Bob','subtitles',repeat('a',64),1,'2026-06-01'), '23514', 'person_code is a pseudonymous code');
SELECT pg_temp.expect_fail(pg_temp.snap('x1','profile:1','P0001','subtitles',repeat('a',64),1,'2026-12-07T00:00:00Z'), '23514', 'ingested at the cutoff is not eligible');
SELECT pg_temp.expect_fail(pg_temp.snap('x1','profile:1','P0001','subtitles',repeat('a',64),1,'2026-12-08'), '23514', 'ingested after the cutoff is not eligible');
SELECT pg_temp.expect_fail($$INSERT INTO public.rt_snapshot (run_id, video_id, person_key, person_code, transcript_column, transcript_sha256, word_count, created_at_source, cutoff_ts)
  VALUES ('nope','x1','profile:1','P0001','subtitles',repeat('a',64),1,'2026-06-01','2026-12-07')$$, '23503', 'snapshot run must exist');
SELECT pg_temp.expect_fail($$UPDATE public.rt_snapshot SET word_count = 5$$, '23001', 'snapshot update blocked');
SELECT pg_temp.expect_fail($$DELETE FROM public.rt_snapshot$$, '23001', 'snapshot delete blocked');

-- ---------- prompts / raw responses ----------
INSERT INTO public.rt_prompts (sha256, name, version, template, output_schema) VALUES (repeat('a',64),'segment','v1','tmpl','{"type":"object"}');
SELECT pg_temp.expect_fail($$INSERT INTO public.rt_prompts (sha256, name, version, template) VALUES (repeat('b',64),'segment','v1','other')$$, '23505', 'name+version unique: a prompt is never edited in place');
SELECT pg_temp.expect_fail($$INSERT INTO public.rt_prompts (sha256, name, version, template) VALUES (repeat('b',64),'segment','2','x')$$, '23514', 'version format v<number>');
SELECT pg_temp.expect_fail($$UPDATE public.rt_prompts SET template='edited'$$, '23001', 'prompt update blocked');
SELECT pg_temp.expect_fail($$DELETE FROM public.rt_prompts$$, '23001', 'prompt delete blocked');
INSERT INTO public.rt_raw_responses (run_id, custom_id, result_type, response, request) VALUES ('s2p','c1','succeeded','{"usage":{}}','{"model":"m"}');
SELECT pg_temp.expect_fail($$INSERT INTO public.rt_raw_responses (run_id, custom_id, result_type, response) VALUES ('s2p','c1','succeeded','{}')$$, '23505', 'raw response (run, custom_id, attempt) unique');
INSERT INTO public.rt_raw_responses (run_id, custom_id, attempt, result_type, response) VALUES ('s2p','c1',2,'succeeded','{}');
SELECT pg_temp.expect_fail($$INSERT INTO public.rt_raw_responses (run_id, custom_id, result_type, response) VALUES ('s2p','c2','weird','{}')$$, '23514', 'result type vocabulary');
SELECT pg_temp.expect_fail($$UPDATE public.rt_raw_responses SET custom_id='x'$$, '23001', 'raw response update blocked');

-- ---------- segments ----------
CREATE OR REPLACE FUNCTION pg_temp.seg(p_vid text, p_seq int, p_speaker text, p_type text, p_sq text, p_eq text, p_sv boolean, p_ev boolean, p_so int, p_eo int, p_valid boolean DEFAULT true) RETURNS text LANGUAGE sql AS $f$
  SELECT format($q$INSERT INTO public.rt_segments (run_id, snapshot_run_id, video_id, seq, speaker, segment_type, start_quote, end_quote, start_quote_verified, end_quote_verified, start_norm_offset, end_norm_offset, quote_verified, model, prompt_hash, valid)
  VALUES ('s2p','s0',%L,%s,%L,%L,%L,%L,%L,%L,%L,%L,%L,'m',repeat('a',64),%L)$q$, p_vid, p_seq, p_speaker, p_type, p_sq, p_eq, p_sv, p_ev, p_so, p_eo, (p_sv AND p_ev), p_valid) $f$;
SELECT pg_temp.seg('v1',0,'EXPERIENCER','NDE','a b c','d e f',true,true,0,10) AS q \gset
:q;
SELECT pg_temp.seg('v1',1,'EXPERIENCER','BACKSTORY','a b c','d e f',true,false,0,NULL) AS q \gset
:q;
SELECT pg_temp.expect_fail(pg_temp.seg('v1',0,'EXPERIENCER','NDE','a','b',true,true,0,1), '23505', 'segment (run, video, seq, attempt) unique');
SELECT pg_temp.expect_fail(pg_temp.seg('ghost',0,'EXPERIENCER','NDE','a','b',true,true,0,1), '23503', 'segment video must be in the snapshot');
SELECT pg_temp.expect_fail(pg_temp.seg('v2',0,'HOST','NDE','a','b',true,true,0,1), '23514', 'speaker vocabulary');
SELECT pg_temp.expect_fail(pg_temp.seg('v2',0,'EXPERIENCER','TEACHING','a','b',true,true,0,1), '23514', 'segment type vocabulary');
SELECT pg_temp.expect_fail(pg_temp.seg('v2',0,'EXPERIENCER','NDE','a','b',true,true,NULL,1), '23514', 'verified quote needs its offset');
SELECT pg_temp.expect_fail(pg_temp.seg('v2',0,'EXPERIENCER','NDE','','b',false,false,NULL,NULL), '23514', 'a valid segment needs non-blank quotes');
SELECT pg_temp.expect_fail($$INSERT INTO public.rt_segments (run_id, snapshot_run_id, video_id, seq, start_quote, end_quote, start_quote_verified, end_quote_verified, quote_verified, start_norm_offset, end_norm_offset, model, prompt_hash)
  VALUES ('s2p','s0','v2',0,'a','b',true,true,false,1,1,'m',repeat('a',64))$$, '23514', 'quote_verified must equal both verified flags');
SELECT pg_temp.expect_fail($$INSERT INTO public.rt_segments (run_id, snapshot_run_id, video_id, seq, speaker, segment_type, start_quote, end_quote, model, prompt_hash)
  VALUES ('s2p','s0','v2',0,'EXPERIENCER','NDE','a','b','m',repeat('b',64))$$, '23503', 'prompt must exist in rt_prompts');
-- an invalid (failed) response is a row with no content
INSERT INTO public.rt_segments (run_id, snapshot_run_id, video_id, seq, valid, error, model, prompt_hash) VALUES ('s2p','s0','v3',0,false,'schema failure','m',repeat('a',64));
SELECT pg_temp.expect_fail($$UPDATE public.rt_segments SET speaker='OTHER'$$, '23001', 'segment update blocked');
SELECT pg_temp.expect_fail($$DELETE FROM public.rt_segments$$, '23001', 'segment delete blocked');

-- ---------- details and telling codes ----------
CREATE OR REPLACE FUNCTION pg_temp.det(p_vid text, p_seq int, p_kind text, p_seg bigint, p_stype text, p_origin text, p_code text, p_term text, p_quote text, p_model text DEFAULT 'm', p_text text DEFAULT 'a detail') RETURNS text LANGUAGE sql AS $f$
  SELECT format($q$INSERT INTO public.rt_details (run_id, snapshot_run_id, video_id, seq, row_kind, segment_id, segment_type, origin, telling_code, term, detail_text, quote, model, prompt_hash)
  VALUES ('s2p','s0',%L,%s,%L,%L,%L,%L,%L,%L,%L,%L,%L,%L)$q$, p_vid, p_seq, p_kind, p_seg, p_stype, p_origin, p_code, p_term, CASE WHEN p_kind='detail' THEN p_text END, p_quote, p_model, CASE WHEN p_model IS NULL THEN NULL ELSE repeat('a',64) END) $f$;
SELECT id AS seg_v1 FROM public.rt_segments WHERE video_id='v1' AND seq=0 \gset
SELECT pg_temp.det('v1',0,'detail',:seg_v1,'NDE','VOLUNTEERED',NULL,NULL,'q one') AS q \gset
:q;
SELECT pg_temp.det('v1',1,'detail',:seg_v1,'BACKSTORY','INTERVIEWER',NULL,NULL,'q two') AS q \gset
:q;
SELECT pg_temp.det('v1',2,'detail',:seg_v1,'NDE','SPECIFIC_Q',NULL,NULL,'q three') AS q \gset
:q;
SELECT pg_temp.det('v1',3,'detail',:seg_v1,'NDE','UNCLEAR',NULL,NULL,'q four') AS q \gset
:q;
SELECT pg_temp.det('v1',0,'telling_code',NULL,NULL,NULL,'MEANING',NULL,'meaning quote') AS q \gset
:q;
SELECT pg_temp.det('v1',1,'telling_code',NULL,NULL,NULL,'CERTAINTY',NULL,'i know for a fact') AS q \gset
:q;
SELECT pg_temp.det('v1',2,'telling_code',NULL,NULL,NULL,'TEMPLATE_TERM','life review','a life review') AS q \gset
:q;
-- SET_PIECE is made by code: no model, no prompt
SELECT pg_temp.det('v1',3,'telling_code',NULL,NULL,NULL,'SET_PIECE',NULL,'a long repeated passage',NULL) AS q \gset
:q;
SELECT pg_temp.expect_fail(pg_temp.det('v1',9,'detail',:seg_v1,'NDE','VOLUNTEERED',NULL,NULL,'q',NULL), '23514', 'only SET_PIECE may omit the model');
SELECT pg_temp.expect_fail(pg_temp.det('v1',9,'telling_code',NULL,NULL,NULL,'MEANING',NULL,'q',NULL), '23514', 'a MEANING row needs a model');
SELECT pg_temp.expect_fail(pg_temp.det('v1',9,'detail',NULL,'NDE','VOLUNTEERED',NULL,NULL,'q'), '23514', 'a detail needs a segment');
SELECT pg_temp.expect_fail(pg_temp.det('v1',9,'detail',:seg_v1,'AFTER','VOLUNTEERED',NULL,NULL,'q'), '23514', 'details are NDE or BACKSTORY only');
SELECT pg_temp.expect_fail(pg_temp.det('v1',9,'detail',:seg_v1,'NDE','HEARSAY',NULL,NULL,'q'), '23514', 'origin vocabulary');
SELECT pg_temp.expect_fail(pg_temp.det('v1',9,'detail',:seg_v1,'NDE',NULL,NULL,NULL,'q'), '23514', 'a detail needs an origin');
SELECT pg_temp.expect_fail(pg_temp.det('v1',9,'detail',:seg_v1,'NDE','VOLUNTEERED','MEANING',NULL,'q'), '23514', 'a detail row has no telling code');
SELECT pg_temp.expect_fail(pg_temp.det('v1',9,'telling_code',NULL,NULL,'VOLUNTEERED','MEANING',NULL,'q'), '23514', 'a telling-code row has no origin');
SELECT pg_temp.expect_fail(pg_temp.det('v1',9,'telling_code',NULL,NULL,NULL,'VIBES',NULL,'q'), '23514', 'telling code vocabulary');
SELECT pg_temp.expect_fail(pg_temp.det('v1',9,'telling_code',NULL,NULL,NULL,'TEMPLATE_TERM',NULL,'q'), '23514', 'TEMPLATE_TERM needs the term');
SELECT pg_temp.expect_fail(pg_temp.det('v1',9,'detail',:seg_v1,'NDE','VOLUNTEERED',NULL,NULL,'  '), '23514', 'a valid detail needs a quote');
SELECT pg_temp.expect_fail(pg_temp.det('v1',0,'detail',:seg_v1,'NDE','VOLUNTEERED',NULL,NULL,'dup'), '23505', 'detail cell unique');
SELECT pg_temp.expect_fail(pg_temp.det('v2',9,'detail',:seg_v1,'NDE','VOLUNTEERED',NULL,NULL,'q'), '23503', 'a detail cannot name a segment of another video');
SELECT pg_temp.expect_fail($$UPDATE public.rt_details SET quote='x'$$, '23001', 'detail update blocked');
SELECT pg_temp.expect_fail($$DELETE FROM public.rt_details$$, '23001', 'detail delete blocked');

-- ---------- alignments ----------
SELECT id AS d_a FROM public.rt_details WHERE video_id='v1' AND row_kind='detail' AND seq=0 \gset
INSERT INTO public.rt_segments (run_id, snapshot_run_id, video_id, seq, speaker, segment_type, start_quote, end_quote, model, prompt_hash)
VALUES ('s2p','s0','v2',5,'EXPERIENCER','NDE','a b','c d','m',repeat('a',64));
SELECT id AS seg_v2 FROM public.rt_segments WHERE video_id='v2' AND seq=5 \gset
SELECT pg_temp.det('v2',0,'detail',:seg_v2,'NDE','VOLUNTEERED',NULL,NULL,'q v2') AS q \gset
:q;
SELECT id AS d_b FROM public.rt_details WHERE video_id='v2' AND row_kind='detail' AND seq=0 \gset
CREATE OR REPLACE FUNCTION pg_temp.aln(p_a text, p_b text, p_da text, p_db text, p_code text, p_sub text, p_cov text, p_qa text DEFAULT 'qa', p_qb text DEFAULT 'qb', p_part text DEFAULT 'tunnel') RETURNS text LANGUAGE sql AS $f$
  SELECT format($q$INSERT INTO public.rt_alignments (run_id, snapshot_run_id, pair_id, person_code, pair_kind, video_id_a, video_id_b, detail_id_a, detail_id_b, story_part, covered, change_code, similar_subtype, quote_a, quote_b, model, prompt_hash)
  VALUES ('s2p','s0','P0001:v1:v2','P0001','consecutive',%L,%L,%s,%s,%L,%s,%L,%L,%L,%L,'m',repeat('a',64))$q$,
  p_a, p_b, coalesce(p_da,'NULL'), coalesce(p_db,'NULL'), p_part, coalesce(p_cov,'NULL'), p_code, p_sub, CASE WHEN p_da IS NULL THEN NULL ELSE p_qa END, CASE WHEN p_db IS NULL THEN NULL ELSE p_qb END) $f$;
SELECT pg_temp.aln('v1','v2',:'d_a',:'d_b','CONSISTENT',NULL,'true') AS q \gset
:q;
SELECT pg_temp.aln('v1','v2',:'d_a',:'d_b','SIMILAR','MORE_SPECIFIC','true') AS q \gset
:q;
SELECT pg_temp.aln('v1','v2',:'d_a',:'d_b','CONTRADICTORY',NULL,'true') AS q \gset
:q;
SELECT pg_temp.aln('v1','v2',:'d_a',NULL,'OMITTED',NULL,'true') AS q \gset
:q;
SELECT pg_temp.aln('v1','v2',NULL,:'d_b','NEW',NULL,'true') AS q \gset
:q;
SELECT pg_temp.aln('v1','v2',:'d_a',NULL,'NOT_COVERED',NULL,'false') AS q \gset
:q;
SELECT pg_temp.aln('v1','v2',NULL,:'d_b','NOT_COVERED',NULL,'false') AS q \gset
:q;
SELECT pg_temp.aln('v1','v2',:'d_a',NULL,'OTHER',NULL,'true') AS q \gset
:q;
SELECT pg_temp.expect_fail(pg_temp.aln('v1','v2',:'d_a',NULL,'CONSISTENT',NULL,'true'), '23514', 'CONSISTENT needs both details');
SELECT pg_temp.expect_fail(pg_temp.aln('v1','v2',:'d_a',:'d_b','OMITTED',NULL,'true'), '23514', 'OMITTED has no later detail');
SELECT pg_temp.expect_fail(pg_temp.aln('v1','v2',:'d_a',:'d_b','NEW',NULL,'true'), '23514', 'NEW has no earlier detail');
SELECT pg_temp.expect_fail(pg_temp.aln('v1','v2',:'d_a',:'d_b','NOT_COVERED',NULL,'false'), '23514', 'NOT_COVERED has exactly one detail');
SELECT pg_temp.expect_fail(pg_temp.aln('v1','v2',:'d_a',NULL,'NOT_COVERED',NULL,'true'), '23514', 'NOT_COVERED means covered is false');
SELECT pg_temp.expect_fail(pg_temp.aln('v1','v2',:'d_a',NULL,'OMITTED',NULL,'false'), '23514', 'covered false only with NOT_COVERED');
SELECT pg_temp.expect_fail(pg_temp.aln('v1','v2',:'d_a',:'d_b','SIMILAR',NULL,'true'), '23514', 'SIMILAR needs a subtype');
SELECT pg_temp.expect_fail(pg_temp.aln('v1','v2',:'d_a',:'d_b','CONSISTENT','MORE_SPECIFIC','true'), '23514', 'subtype only with SIMILAR');
SELECT pg_temp.expect_fail(pg_temp.aln('v1','v2',:'d_a',:'d_b','SIMILAR','BIGGER','true'), '23514', 'subtype vocabulary');
SELECT pg_temp.expect_fail(pg_temp.aln('v1','v2',:'d_a',:'d_b','MAYBE',NULL,'true'), '23514', 'change code vocabulary');
SELECT pg_temp.expect_fail(pg_temp.aln('v1','v2',:'d_a',:'d_b','CONSISTENT',NULL,'true','',NULL), '23514', 'a quote is needed for each side with a detail');
SELECT pg_temp.expect_fail(pg_temp.aln('v1','v1',:'d_a',:'d_a','CONSISTENT',NULL,'true'), '23514', 'the two tellings must differ');
SELECT pg_temp.expect_fail(pg_temp.aln('v2','v1',:'d_a',:'d_b','CONSISTENT',NULL,'true'), '23503', 'detail ids must belong to the named videos');
SELECT pg_temp.expect_fail(pg_temp.aln('v1','ghost',:'d_a',NULL,'OMITTED',NULL,'true'), '23503', 'both videos must be in the snapshot');
SELECT pg_temp.expect_fail(pg_temp.aln('v1','v2',:'d_a',:'d_b','CONSISTENT',NULL,'true','qa','qb',NULL), '23514', 'a story part is required');
-- an invalid (failed) response can be stored even if its fields are inconsistent; a valid row cannot
INSERT INTO public.rt_alignments (run_id, snapshot_run_id, pair_id, person_code, pair_kind, video_id_a, video_id_b, valid, error, similar_subtype, model, prompt_hash)
VALUES ('s2p','s0','P0001:v1:v2','P0001','consecutive','v1','v2',false,'schema failure','MORE_SPECIFIC','m',repeat('a',64));
INSERT INTO public.rt_alignments (run_id, snapshot_run_id, pair_id, person_code, pair_kind, video_id_a, video_id_b, valid, error, model, prompt_hash)
VALUES ('s2p','s0','P0001:v1:v2','P0001','consecutive','v1','v2',false,'schema failure','m',repeat('a',64));
SELECT pg_temp.expect_fail($$UPDATE public.rt_alignments SET change_code='NEW'$$, '23001', 'alignment update blocked');
SELECT pg_temp.expect_fail($$DELETE FROM public.rt_alignments$$, '23001', 'alignment delete blocked');

-- ---------- marks ----------
INSERT INTO public.rt_marks (marker_id, marker_role, mark_kind, target_table, target_id, answer) VALUES ('tom','owner','s4_change_blind','rt_alignments','1','CONSISTENT');
INSERT INTO public.rt_marks (marker_id, marker_role, mark_kind, target_table, target_id, answer) VALUES ('helper','second_checker','s4_change_blind','rt_alignments','1','SIMILAR');
INSERT INTO public.rt_marks (marker_id, marker_role, mark_kind, target_table, target_id, answer) VALUES ('tom','owner','s4_change_blind','rt_alignments','1','CONTRADICTORY');   -- a correction: appended, not updated
INSERT INTO public.rt_marks (marker_id, marker_role, mark_kind, target_id, answer, fields) VALUES ('tom','owner','dup_threshold','v1|v2','same_recording','{"note":"x"}');
INSERT INTO public.rt_marks (marker_id, marker_role, mark_kind, target_table, target_id, answer, shown_ai_answer) VALUES ('tom','owner','s2_span','rt_segments','1','correct',true);
SELECT pg_temp.expect_fail($$INSERT INTO public.rt_marks (marker_id, marker_role, mark_kind, target_id, answer, shown_ai_answer) VALUES ('tom','owner','s4_change_blind','1','NEW',true)$$, '23514', 'a blind mark cannot have been shown the AI answer');
SELECT pg_temp.expect_fail($$INSERT INTO public.rt_marks (marker_id, marker_role, mark_kind, target_id, answer, shown_ai_answer) VALUES ('tom','owner','audit_change','1','NEW',true)$$, '23514', 'audit_change is blind');
SELECT pg_temp.expect_fail($$INSERT INTO public.rt_marks (marker_id, marker_role, mark_kind, target_id, answer) VALUES ('tom','owner','dup_threshold','v1v2','same_recording')$$, '23514', 'dup target must be a video pair');
SELECT pg_temp.expect_fail($$INSERT INTO public.rt_marks (marker_id, marker_role, mark_kind, target_id, answer) VALUES ('tom','owner','dup_threshold','v1|v2','maybe')$$, '23514', 'dup answer vocabulary');
SELECT pg_temp.expect_fail($$INSERT INTO public.rt_marks (marker_id, marker_role, mark_kind, target_id, answer) VALUES ('tom','owner','vibes','1','x')$$, '23514', 'mark kind vocabulary');
SELECT pg_temp.expect_fail($$INSERT INTO public.rt_marks (marker_id, marker_role, mark_kind, target_id, answer) VALUES ('tom','robot','s2_span','1','x')$$, '23514', 'marker role vocabulary');
SELECT pg_temp.expect_fail($$INSERT INTO public.rt_marks (marker_id, marker_role, mark_kind, target_id, answer) VALUES (' ','owner','s2_span','1','x')$$, '23514', 'marker id required');
SELECT pg_temp.expect_fail($$UPDATE public.rt_marks SET answer='x'$$, '23001', 'mark update blocked');
SELECT pg_temp.expect_fail($$DELETE FROM public.rt_marks$$, '23001', 'mark delete blocked');
DO $$ BEGIN
  PERFORM pg_temp.expect((SELECT count(*) FROM public.rt_marks) = 5, 'all marks kept (corrections are appended)');
  PERFORM pg_temp.expect((SELECT answer FROM public.rt_latest_marks WHERE marker_id='tom' AND mark_kind='s4_change_blind' AND target_id='1') = 'CONTRADICTORY', 'latest mark wins for the owner');
  PERFORM pg_temp.expect((SELECT answer FROM public.rt_latest_marks WHERE marker_id='helper' AND mark_kind='s4_change_blind' AND target_id='1') = 'SIMILAR', 'the second checker is kept apart from the owner');
  PERFORM pg_temp.expect((SELECT count(*) FROM public.rt_latest_marks WHERE mark_kind='s4_change_blind') = 2, 'one latest row per (kind, target, marker)');
END $$;

-- ---------- truncate and update/delete blocked on every table ----------
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['rt_runs','rt_snapshot','rt_prompts','rt_raw_responses','rt_segments','rt_details','rt_alignments','rt_marks'] LOOP
    -- a plain TRUNCATE of a table that other tables reference is refused by Postgres itself (0A000); the others by our trigger
    PERFORM pg_temp.expect_fail_any(format('TRUNCATE public.%I', t), ARRAY['23001','0A000'], t || ' truncate blocked');
    PERFORM pg_temp.expect_fail(format('TRUNCATE public.%I CASCADE', t), '23001', t || ' truncate cascade blocked');
    PERFORM pg_temp.expect_fail(format('DELETE FROM public.%I', t), '23001', t || ' delete blocked');
  END LOOP;
END $$;

-- ---------- access and shape ----------
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['rt_runs','rt_snapshot','rt_prompts','rt_raw_responses','rt_segments','rt_details','rt_alignments','rt_marks'] LOOP
    PERFORM pg_temp.expect((SELECT relrowsecurity FROM pg_class WHERE relnamespace='public'::regnamespace AND relname=t), 'RLS on for ' || t);
    PERFORM pg_temp.expect(NOT has_table_privilege('anon', 'public.' || t, 'SELECT'), 'anon cannot read ' || t);
    PERFORM pg_temp.expect(NOT has_table_privilege('authenticated', 'public.' || t, 'INSERT'), 'authenticated cannot write ' || t);
  END LOOP;
  PERFORM pg_temp.expect(NOT has_table_privilege('anon', 'public.rt_latest_marks', 'SELECT'), 'anon cannot read the marks view');
  PERFORM pg_temp.expect((SELECT count(*) FROM pg_policies WHERE schemaname='public' AND tablename LIKE 'rt\_%') = 0, 'no policies');
  PERFORM pg_temp.expect((SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
     WHERE NOT t.tgisinternal AND c.relnamespace='public'::regnamespace AND c.relname LIKE 'rt\_%') = 24, '24 guard triggers (8 x no_delete+no_truncate, 7 x no_update, 1 rt_runs guard)');
  PERFORM pg_temp.expect((SELECT reloptions::text FROM pg_class WHERE relname='rt_latest_marks') = '{security_invoker=true}', 'view is security_invoker');
  PERFORM pg_temp.expect((SELECT count(*) FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind='r' AND relname LIKE 'rt\_%') = 8, 'exactly 8 rt_ tables');
END $$;

SELECT 'retelling-study behavior: all assertions passed';
