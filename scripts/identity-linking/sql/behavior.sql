-- Behaviour test for 20261210_001_identity_linking.sql, run against a THROWAWAY local Postgres
-- (see run-local-pg.sh). Synthetic data only. Never run against the real database.
\set ON_ERROR_STOP on

CREATE OR REPLACE FUNCTION pg_temp.expect(cond boolean, msg text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF cond IS NOT TRUE THEN RAISE EXCEPTION 'ASSERT FAILED: %', msg; END IF; END $$;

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

-- ---------- runs: bookkeeping only ----------
INSERT INTO public.il_runs (id, step) VALUES ('imp1','import');
INSERT INTO public.il_runs (id, step, pass, model, effort) VALUES ('fp1','fingerprint','pilot','claude-haiku-5-5','low');
SELECT pg_temp.expect_fail($$INSERT INTO public.il_runs (id, step) VALUES ('fp2','fingerprint')$$, '23514', 'paid step needs a model');
SELECT pg_temp.expect_fail($$INSERT INTO public.il_runs (id, step) VALUES ('bad id!','import')$$, '23514', 'run id shape');
UPDATE public.il_runs SET status='submitted', batch_ids=ARRAY['b1'], actual_cost_usd=0.5,
       actual_usage='{}'::jsonb, finished_at=now() WHERE id='fp1';
SELECT pg_temp.expect((SELECT status FROM public.il_runs WHERE id='fp1')='submitted', 'bookkeeping update allowed');
SELECT pg_temp.expect_fail($$UPDATE public.il_runs SET model='x' WHERE id='fp1'$$, '23001', 'model update blocked');
SELECT pg_temp.expect_fail($$UPDATE public.il_runs SET budget_usd=99 WHERE id='fp1'$$, '23001', 'budget update blocked');
SELECT pg_temp.expect_fail($$DELETE FROM public.il_runs WHERE id='fp1'$$, '23001', 'run delete blocked');
SELECT pg_temp.expect_fail($$TRUNCATE public.il_marks$$, '23001', 'truncate blocked');
SELECT pg_temp.expect_fail($$UPDATE public.il_runs SET batch_ids='{}' WHERE id='fp1'$$, '23001', 'batch_ids may only grow');
UPDATE public.il_runs SET status='completed', batch_ids=ARRAY['b1','b2'] WHERE id='fp1';
SELECT pg_temp.expect_fail($$UPDATE public.il_runs SET status='submitted' WHERE id='fp1'$$, '23001', 'a completed run cannot change status');

-- ---------- prompts, raw responses, readings ----------
INSERT INTO public.il_prompts (sha256, name, version, template) VALUES (repeat('a',64),'fingerprint','v1','tmpl');
SELECT pg_temp.expect_fail($$INSERT INTO public.il_prompts (sha256, name, version, template) VALUES (repeat('b',64),'fingerprint','v1','t2')$$, '23505', 'prompt name+version unique');
SELECT pg_temp.expect_fail($$UPDATE public.il_prompts SET template='x'$$, '23001', 'prompt update blocked');

INSERT INTO public.il_raw_responses (run_id, custom_id, result_type, response, input_tokens, output_tokens)
  VALUES ('fp1','v1','succeeded','{}',10,20);
INSERT INTO public.il_raw_responses (run_id, custom_id, attempt, result_type, response)
  VALUES ('fp1','v1',2,'errored','{}');
SELECT pg_temp.expect_fail($$INSERT INTO public.il_raw_responses (run_id, custom_id, result_type, response) VALUES ('fp1','v1','succeeded','{}')$$, '23505', 'run+custom_id+attempt unique');

INSERT INTO public.il_readings (run_id, video_id, speaker_idx, label, is_main) VALUES
  ('fp1','v1',0,'own',true), ('fp1','v1',1,'retelling',false), ('fp1','v2',0,'reading',true), ('fp1','v3',0,'mention',true);
SELECT pg_temp.expect_fail($$INSERT INTO public.il_readings (run_id, video_id, speaker_idx, label) VALUES ('fp1','v1',0,'own')$$, '23505', 'one valid reading per run/video/speaker');
-- a failed attempt stays as an invalid row; the retry in the same run is stored next to it
INSERT INTO public.il_readings (run_id, video_id, speaker_idx, label, valid, error) VALUES ('fp1','v5',0,'unsure',false,'bad json');
INSERT INTO public.il_readings (run_id, video_id, speaker_idx, label) VALUES ('fp1','v5',0,'own');
SELECT pg_temp.expect_fail($$INSERT INTO public.il_readings (run_id, video_id, speaker_idx, label) VALUES ('fp1','v5',0,'own')$$, '23505', 'still only one valid reading after a retry');
SELECT pg_temp.expect_fail($$INSERT INTO public.il_readings (run_id, video_id, speaker_idx, label) VALUES ('fp1','v6',0,'not_read')$$, '23514', 'not_read is a version label, not a reading label');
SELECT pg_temp.expect_fail($$INSERT INTO public.il_readings (run_id, video_id, speaker_idx, label) VALUES ('fp1','v9',0,'host')$$, '23514', 'label values');
SELECT pg_temp.expect_fail($$INSERT INTO public.il_readings (run_id, video_id, speaker_idx, label, span_start_norm, span_end_norm) VALUES ('fp1','v9',0,'own',10,5)$$, '23514', 'span order');
SELECT pg_temp.expect_fail($$UPDATE public.il_readings SET label='own'$$, '23001', 'reading update blocked');

-- ---------- candidates ----------
INSERT INTO public.il_runs (id, step) VALUES ('cand1','candidates');
INSERT INTO public.il_candidates (run_id, level, video_a, video_b, sources) VALUES ('cand1','video','v1','v2',ARRAY['tfidf']);
SELECT pg_temp.expect_fail($$INSERT INTO public.il_candidates (run_id, level, video_a, video_b, sources) VALUES ('cand1','video','v2','v1',ARRAY['tfidf'])$$, '23514', 'video pair ordered');
SELECT pg_temp.expect_fail($$INSERT INTO public.il_candidates (run_id, level, video_a, video_b, sources) VALUES ('cand1','video','v1','v2',ARRAY['name'])$$, '23505', 'video pair unique per run');
SELECT pg_temp.expect_fail($$INSERT INTO public.il_candidates (run_id, level, video_a, video_b, sources) VALUES ('cand1','video','v1','v3',ARRAY['magic'])$$, '23514', 'source values');
SELECT pg_temp.expect_fail($$INSERT INTO public.il_candidates (run_id, level, video_a, video_b, sources) VALUES ('cand1','video','v1','v3','{}')$$, '23514', 'at least one source');
INSERT INTO public.il_candidates (run_id, level, video_a, video_b, reading_a, reading_b, sources)
  SELECT 'cand1','reading','v1','v2', a.id, b.id, ARRAY['embed_card']
  FROM public.il_readings a, public.il_readings b WHERE a.video_id='v1' AND a.speaker_idx=0 AND b.video_id='v2';
SELECT pg_temp.expect_fail($$INSERT INTO public.il_candidates (run_id, level, video_a, video_b, sources) VALUES ('cand1','reading','v1','v3',ARRAY['name'])$$, '23514', 'reading level needs readings');

-- ---------- judgments, quotes, decisions ----------
INSERT INTO public.il_runs (id, step, model) VALUES ('cmp1','compare','claude-haiku-5-5');
INSERT INTO public.il_judgments (run_id, kind, candidate_id, person_verdict, story_verdict, code_verdict, rule_version)
  SELECT 'cmp1','pair', id, 'same','same','same_person','rule-v1' FROM public.il_candidates WHERE level='reading';
SELECT pg_temp.expect_fail($$INSERT INTO public.il_judgments (run_id, kind, person_verdict) VALUES ('cmp1','pair','same')$$, '23514', 'pair judgment needs a candidate');
INSERT INTO public.il_judgments (run_id, kind, target, person_verdict) VALUES ('cmp1','persons','{"a":[1],"b":[3]}','unsure');
SELECT pg_temp.expect_fail($$INSERT INTO public.il_judgments (run_id, kind, person_verdict) VALUES ('cmp1','persons','maybe')$$, '23514', 'verdict values');
INSERT INTO public.il_raw_responses (run_id, custom_id, result_type, response) VALUES ('cmp1','p1','succeeded','{}');
INSERT INTO public.il_judgments (run_id, kind, candidate_id, raw_response_id, code_verdict, rule_version)
  SELECT 'cmp1','pair', c.id, r.id, 'unsure','rule-v1' FROM public.il_candidates c, public.il_raw_responses r WHERE c.level='reading' AND r.custom_id='p1';
INSERT INTO public.il_judgments (run_id, kind, candidate_id, raw_response_id, code_verdict, rule_version)
  SELECT 'cmp1','pair', c.id, r.id, 'same_person','rule-v2' FROM public.il_candidates c, public.il_raw_responses r WHERE c.level='reading' AND r.custom_id='p1';
SELECT pg_temp.expect_fail($$INSERT INTO public.il_judgments (run_id, kind, candidate_id, raw_response_id, rule_version) SELECT 'cmp1','pair', c.id, r.id, 'rule-v2' FROM public.il_candidates c, public.il_raw_responses r WHERE c.level='reading' AND r.custom_id='p1'$$, '23505', 'one judgment per answer and rule');
INSERT INTO public.il_quotes (owner_table, owner_id, field, quote, match, word_edits, rule_version)
  VALUES ('il_readings',1,'start_quote','and then I was in the light','tolerant',1,'quote-v1');
SELECT pg_temp.expect_fail($$INSERT INTO public.il_quotes (owner_table, owner_id, field, quote, match, rule_version) VALUES ('il_readings',1,'f','q','close','quote-v1')$$, '23514', 'quote match values');
SELECT pg_temp.expect_fail($$INSERT INTO public.il_quotes (owner_table, owner_id, field, quote, match, rule_version) VALUES ('il_readings',1,'start_quote','again','exact','quote-v1')$$, '23505', 'one check per quote field and rule');
INSERT INTO public.il_quotes (owner_table, owner_id, field, quote, match, rule_version) VALUES ('il_cluster_checks',1,'reason[0]','q','exact','quote-v1');

INSERT INTO public.il_decisions (target_key, decision, decided_by) VALUES ('pair:1:3','same_person','auto:rule-v1');
INSERT INTO public.il_decisions (target_key, decision, decided_by, note) VALUES ('pair:1:3','different_person','human','reviewed');
INSERT INTO public.il_decisions (target_key, decision, new_label, decided_by) VALUES ('reading:2','relabel','reading','human');
SELECT pg_temp.expect((SELECT decision FROM public.il_latest_decision WHERE target_key='pair:1:3')='different_person', 'latest decision wins');
SELECT pg_temp.expect_fail($$INSERT INTO public.il_decisions (target_key, decision, decided_by) VALUES ('reading:2','relabel','human')$$, '23514', 'relabel needs a label');
SELECT pg_temp.expect_fail($$INSERT INTO public.il_decisions (target_key, decision, new_label, decided_by) VALUES ('pair:1:3','same_person','own','human')$$, '23514', 'label only with relabel');
SELECT pg_temp.expect_fail($$INSERT INTO public.il_decisions (target_key, decision, decided_by) VALUES ('video:1','same_person','human')$$, '23514', 'target key shape');
INSERT INTO public.il_decisions (target_key, decision, decided_by) VALUES ('persons:profile:10|anon:v3','same_person','human');
SELECT pg_temp.expect_fail($$INSERT INTO public.il_decisions (target_key, decision, new_label, decided_by) VALUES ('pair:1:3','relabel','own','human')$$, '23514', 'relabel only on a reading');
SELECT pg_temp.expect_fail($$DELETE FROM public.il_decisions$$, '23001', 'decision delete blocked');

-- ---------- marks, cluster checks ----------
INSERT INTO public.il_marks (sample_id, item, marker_id, marker_role, answers) VALUES ('audit-v1','i00000001','fable-1','ai','{"q1":"one"}');
SELECT pg_temp.expect_fail($$INSERT INTO public.il_marks (sample_id, item, marker_id, marker_role, answers) VALUES ('audit-v1','i1','x','robot','{}')$$, '23514', 'marker role values');
INSERT INTO public.il_runs (id, step, model) VALUES ('cc1','cluster_check','claude-haiku-5-5');
SELECT pg_temp.expect_fail($$INSERT INTO public.il_cluster_checks (run_id, members) VALUES ('cc1', ARRAY[1]::bigint[])$$, '23514', 'cluster needs two members');

-- ---------- link versions: ids, story shape, freezing ----------
INSERT INTO public.il_link_versions (id, rule_version) VALUES ('v0','import-v1');
SELECT pg_temp.expect_fail($$INSERT INTO public.il_link_versions (id, rule_version) VALUES ('version1','x')$$, '23514', 'version id shape');
SELECT pg_temp.expect_fail($$INSERT INTO public.il_link_versions (id, rule_version) VALUES ('v9','x')$$, '23514', 'only v0 may have no reading run');
INSERT INTO public.il_version_persons (version_id, person_id, display_name, name_status, n_own_tellings) VALUES
  ('v0','profile:10','A Person','full',2), ('v0','anon:v3',NULL,'unnamed',0), ('v0','il:v2#0',NULL,'unnamed',0),
  ('v0','named:x y','X Y','full',0), ('v0','anon:a_b',NULL,'unnamed',0);
SELECT pg_temp.expect_fail($$INSERT INTO public.il_version_persons (version_id, person_id, name_status) VALUES ('v0','profile:abc','full')$$, '23514', 'profile ids are numeric');
SELECT pg_temp.expect_fail($$INSERT INTO public.il_version_persons (version_id, person_id, name_status) VALUES ('v0','someone','full')$$, '23514', 'person id shape');
INSERT INTO public.il_version_stories (version_id, story_id, person_id, summary) VALUES ('v0','profile:10/s1','profile:10','summary');
SELECT pg_temp.expect_fail($$INSERT INTO public.il_version_stories (version_id, story_id, person_id) VALUES ('v0','anon:v3/s1','profile:10')$$, '23514', 'story id must start with its person id');
SELECT pg_temp.expect_fail($$INSERT INTO public.il_version_stories (version_id, story_id, person_id) VALUES ('v0','anon:axb/s1','anon:a_b')$$, '23514', 'no LIKE wildcards in the story id check');
-- Synthetic version-0 rows carry reading ids where the label is not not_read, so the shape check holds.
INSERT INTO public.il_version_tellings (version_id, telling_key, video_id, speaker_idx, reading_id, person_id, story_id, label, experience_type) VALUES
  ('v0','v1#0','v1',0,1,'profile:10','profile:10/s1','own','nde'),
  ('v0','v4#0','v4',0,3,'profile:10','profile:10/s1','reading',NULL),
  ('v0','v3#0','v3',0,4,'anon:v3',NULL,'mention','obe'),
  ('v0','v2#0','v2',0,3,'il:v2#0',NULL,'retelling','nde'),
  ('v0','v7#0','v7',0,NULL,'named:x y',NULL,'not_read','nde');
SELECT pg_temp.expect_fail($$INSERT INTO public.il_version_tellings (version_id, telling_key, video_id, speaker_idx, reading_id, person_id, label) VALUES ('v0','v8#0','v8',0,1,'anon:v3','not_read')$$, '23514', 'not_read means no reading');
SELECT pg_temp.expect_fail($$INSERT INTO public.il_version_tellings (version_id, telling_key, video_id, speaker_idx, person_id, story_id, label) VALUES ('v0','v8#0','v8',0,'anon:v3','profile:10/s1','not_read')$$, '23503', 'a telling cannot point at another person''s story');
SELECT pg_temp.expect_fail($$INSERT INTO public.il_version_tellings (version_id, telling_key, video_id, speaker_idx, person_id, label) VALUES ('v0','v1#0','v1',0,'anon:v3','not_read')$$, '23505', 'one row per telling per version');
SELECT pg_temp.expect_fail($$INSERT INTO public.il_version_tellings (version_id, telling_key, video_id, speaker_idx, person_id, label) VALUES ('v0','v9-0','v9',0,'anon:v3','not_read')$$, '23514', 'telling key shape');
SELECT pg_temp.expect_fail($$INSERT INTO public.il_version_tellings (version_id, telling_key, video_id, speaker_idx, person_id, label) VALUES ('v0','v9#0','v9',0,'profile:99','not_read')$$, '23503', 'telling person must exist in the version');

SELECT pg_temp.expect((SELECT witnesses FROM public.il_version_counts WHERE version_id='v0')=1, 'own+reading witnesses = 1 (anon mention and retelling do not count)');
SELECT pg_temp.expect((SELECT witnesses_own_only FROM public.il_version_counts WHERE version_id='v0')=1, 'own-only witnesses = 1');
SELECT pg_temp.expect((SELECT reading_tellings FROM public.il_version_counts WHERE version_id='v0')=1, 'one reading telling');
SELECT pg_temp.expect((SELECT witnesses_typed_nde FROM public.il_version_counts WHERE version_id='v0')=1, 'typed-nde witnesses from the stored experience_type');
SELECT pg_temp.expect((SELECT not_read_tellings FROM public.il_version_counts WHERE version_id='v0')=1, 'not-read tellings kept apart');
SELECT pg_temp.expect((SELECT tellings_missing_experience_type FROM public.il_version_counts WHERE version_id='v0')=1, 'a missing experience_type shows up');
SELECT pg_temp.expect((SELECT persons_incl_not_read FROM public.il_version_counts WHERE version_id='v0')=2, 'persons including not-read');
SELECT pg_temp.expect((SELECT witnesses_full_name FROM public.il_version_counts WHERE version_id='v0')=1, 'witnesses by name status');
SELECT pg_temp.expect((SELECT NOT frozen FROM public.il_version_counts WHERE version_id='v0'), 'not frozen yet');
SELECT pg_temp.expect((SELECT profile_id FROM public.il_page_feed WHERE person_id='profile:10')=10, 'page feed profile id');
SELECT pg_temp.expect((SELECT jsonb_array_length(stories->0->'tellings') FROM public.il_page_feed WHERE person_id='profile:10')=2, 'page feed groups tellings by story');
SELECT pg_temp.expect((SELECT jsonb_array_length(tellings_without_story) FROM public.il_page_feed WHERE person_id='anon:v3')=1, 'page feed keeps tellings with no story');

INSERT INTO public.il_version_events (version_id, event, by) VALUES ('v0','frozen','tom');
SELECT pg_temp.expect_fail($$INSERT INTO public.il_version_persons (version_id, person_id, name_status) VALUES ('v0','anon:v5','unnamed')$$, '23001', 'frozen version refuses persons');
SELECT pg_temp.expect_fail($$INSERT INTO public.il_version_tellings (version_id, telling_key, video_id, speaker_idx, person_id, label) VALUES ('v0','v5#0','v5',0,'anon:v3','not_read')$$, '23001', 'frozen version refuses tellings');
SELECT pg_temp.expect_fail($$INSERT INTO public.il_version_events (version_id, event, by) VALUES ('v0','frozen','tom')$$, '23505', 'freeze once');
SELECT pg_temp.expect_fail($$DELETE FROM public.il_version_events$$, '23001', 'cannot unfreeze by deleting');
SELECT pg_temp.expect((SELECT frozen AND NOT withdrawn FROM public.il_version_counts WHERE version_id='v0'), 'counts show the frozen state');

-- A new version is still open.
INSERT INTO public.il_link_versions (id, parent_id, rule_version, reading_run_id) VALUES ('v1','v0','rule-v1','fp1');
INSERT INTO public.il_version_persons (version_id, person_id, name_status) VALUES ('v1','profile:10','full');
-- A withdrawn draft takes no new rows either.
INSERT INTO public.il_link_versions (id, parent_id, rule_version, reading_run_id) VALUES ('v2','v0','rule-v1','fp1');
INSERT INTO public.il_version_events (version_id, event, by) VALUES ('v2','withdrawn','tom');
SELECT pg_temp.expect_fail($$INSERT INTO public.il_version_persons (version_id, person_id, name_status) VALUES ('v2','anon:v1','unnamed')$$, '23001', 'withdrawn version refuses persons');
SELECT pg_temp.expect((SELECT withdrawn FROM public.il_version_counts WHERE version_id='v2'), 'counts show withdrawn');

-- ---------- access: anon and authenticated see nothing ----------
SELECT pg_temp.expect(NOT has_table_privilege('anon','public.il_readings','SELECT'), 'anon cannot read il_readings');
SELECT pg_temp.expect(NOT has_table_privilege('authenticated','public.il_version_counts','SELECT'), 'authenticated cannot read il_version_counts');
SELECT pg_temp.expect((SELECT bool_and(relrowsecurity) FROM pg_class WHERE relname LIKE 'il\_%' AND relkind='r'), 'RLS on every il_ table');
SELECT pg_temp.expect((SELECT count(*) FROM pg_policies WHERE tablename LIKE 'il\_%')=0, 'no policies');
SELECT pg_temp.expect((SELECT bool_and(coalesce(reloptions::text,'') LIKE '%security_invoker=true%') FROM pg_class WHERE relname LIKE 'il\_%' AND relkind='v'), 'views are security_invoker');

-- A build under REPEATABLE READ is refused (the freeze check needs a fresh snapshot).
BEGIN ISOLATION LEVEL REPEATABLE READ;
SELECT pg_temp.expect_fail($$INSERT INTO public.il_version_persons (version_id, person_id, name_status) VALUES ('v1','anon:v9','unnamed')$$, '23001', 'builds must run under READ COMMITTED');
COMMIT;

SELECT 'identity-linking behaviour test: all assertions passed';
