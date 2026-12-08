-- Rollback for 20261207_001_book_tally_codebook_v2.sql (NOT APPLIED).
-- DESTRUCTIVE: deletes every codebook-v2 coded answer. Touches only bt_coded_answers_v2;
-- everything from 20261118_001 and 20261118_002 is left as it is. Export anything worth keeping first.

BEGIN;
DROP TABLE IF EXISTS public.bt_coded_answers_v2;
COMMIT;
