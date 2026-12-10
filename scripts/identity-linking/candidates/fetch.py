"""G3 step 1: read everything the free candidate search needs into a local cache (PLAN.md §4).

Free and read-only: PostgREST GETs only (audit/common.py). Writes only to the gitignored
scripts/identity-linking/out/g3/cache/. Prints aggregate counts only.

    python3 scripts/identity-linking/candidates/fetch.py            # metadata, links, names
    python3 scripts/identity-linking/candidates/fetch.py --transcripts

Transcript text is the Retelling Study's tier order (S0 snapshot): the first non-empty of
subtitles_punctuated, subtitles_cleaned, subtitles, with whitespace collapsed.
"""
import gzip
import json
import os
import re
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'audit'))
from common import EXCLUDED_CHANNEL, get_all, get_in, out_dir  # noqa: E402

CACHE = out_dir('g3', 'cache')


def dump(name, rows):
    with gzip.open(os.path.join(CACHE, name + '.json.gz'), 'wt', encoding='utf-8') as f:
        json.dump(rows, f)
    print(f'{name}: {len(rows)} rows')


def main():
    vids = get_all('nde_vids', 'videoId,channelName,channelId,title,description,date,experiencerFullName,'
                   'analysis_nde_summary', 'isNde=eq.clear_nde', 'videoId')
    scope = [v for v in vids if v['channelName'] != EXCLUDED_CHANNEL]
    dump('videos', scope)
    ids = [v['videoId'] for v in scope]
    dump('analysis', get_in('nde_analysis', 'video_id,experience_type', 'video_id', ids))
    dump('person_map', get_all('bt_effective_person_map', 'video_id,person_key,linked_person_key,source,match_level',
                               '', 'video_id'))
    dump('profiles', get_all('experiencer_profiles', 'id,full_name,video_ids', '', 'id'))
    dump('merge_candidates', get_all('bt_merge_candidates', 'id,key_a,key_b,rule,features', '', 'id'))
    dump('merge_decisions', get_all('bt_merge_decisions', 'id,candidate_id,decision,decided_by', '', 'id'))
    dump('merge_judgments', get_all('bt_merge_judgments', 'id,candidate_id,judge,verdict', '', 'id'))
    dump('person_links', get_all('bt_person_links', 'id,video_id,person_key,source', '', 'id'))
    dump('name_extractions', get_all('bt_name_extractions', 'id,video_id,name,quote_verified,name_in_quote,valid',
                                     '', 'id'))
    if '--transcripts' in sys.argv:
        fetch_transcripts(ids)


def fetch_transcripts(ids, tries=6):
    """Resumable: appends to a plain .part file (ids already there are skipped), retries resets, then gzips."""
    part = os.path.join(CACHE, 'transcripts.jsonl.part')
    done = set()
    if os.path.exists(part):
        with open(part, encoding='utf-8') as f:
            for line in f:
                try:
                    done.add(json.loads(line)['videoId'])
                except ValueError:
                    pass  # a line cut by an earlier failure is fetched again
    todo = [v for v in ids if v not in done]
    with open(part, 'a', encoding='utf-8') as f:
        for i in range(0, len(todo), 20):
            for attempt in range(tries):
                try:
                    rows = get_in('nde_vids', 'videoId,subtitles_punctuated,subtitles_cleaned,subtitles', 'videoId',
                                  todo[i:i + 20], chunk=20)
                    break
                except (OSError, ValueError) as e:  # connection reset, timeout, truncated body
                    if attempt == tries - 1:
                        raise
                    print(f'retry {attempt + 1} after {type(e).__name__}', file=sys.stderr)
                    time.sleep(5 * (attempt + 1))
            for v in rows:
                t = v.get('subtitles_punctuated') or v.get('subtitles_cleaned') or v.get('subtitles') or ''
                f.write(json.dumps({'videoId': v['videoId'], 'text': re.sub(r'\s+', ' ', t).strip()}) + '\n')
            f.flush()
    n = chars = 0
    seen = set()
    with open(part, encoding='utf-8') as f, gzip.open(os.path.join(CACHE, 'transcripts.jsonl.gz'), 'wt',
                                                      encoding='utf-8') as g:
        for line in f:
            r = json.loads(line)
            if r['videoId'] in seen:
                continue
            seen.add(r['videoId'])
            g.write(line)
            n += 1
            chars += len(r['text'])
    print(f'transcripts: {n} of {len(ids)} videos, {chars} characters')

if __name__ == '__main__':
    main()
