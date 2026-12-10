"""G4 fingerprint pilot sample (PLAN.md §10 "Fingerprint pilot sample (150)"). Free; reads the G3 cache and one
read-only GET of the Retelling Study pilot's video ids. Writes the sample to the gitignored out/g4/ and prints
aggregate counts only.

    python3 scripts/identity-linking/fingerprint/sample.py

  - all 98 Retelling Study pilot tellings (the videos of S3 run rt-s3-pilot-20261209-v2), all in scope;
  - 52 more, seeded (il-fp-pilot-v1), in scope, none of the 98: 20 unnamed, 15 first name only, 10 whose title or
    description suggests two speakers, 7 at random.
"""
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', 'audit'))
sys.path.insert(0, os.path.join(HERE, '..', 'candidates'))
from common import get_all, out_dir, rank  # noqa: E402
import build as G3  # noqa: E402

SEED = 'il-fp-pilot-v1'
STUDY_RUN = 'rt-s3-pilot-20261209-v2'
SIZES = {'unnamed': 20, 'first_name': 15, 'two_speakers': 10, 'random': 7}
TWO = re.compile(r"\b(panel|couple|husband and wife|wife and husband|mother and (daughter|son)|father and (daughter|son)|"
                 r"sisters|brothers|twins|both (of them|died|had)|two (people|near[- ]death|ndes|women|men|experiencers)|"
                 r"three (people|near[- ]death|ndes)|guests|round ?table|roundtable|compilation)\b", re.I)


def two_speakers(v):
    return bool(TWO.search(v['title'] or '') or TWO.search((v['description'] or '')[:600]))


def main():
    vids = G3.load('videos')
    meta = {v['videoId']: v for v in vids}
    study = sorted({r['video_id'] for r in get_all('rt_details', 'video_id', f'run_id=eq.{STUDY_RUN}', 'video_id')})
    out_of_scope = [v for v in study if v not in meta]
    if out_of_scope:
        sys.exit(f'{len(out_of_scope)} study pilot videos are not in scope; stop and report')
    taken = set(study)
    pools = {
        'unnamed': [v for v in meta if G3.name_status(meta[v]['experiencerFullName']) == 'none'],
        'first_name': [v for v in meta if G3.name_status(meta[v]['experiencerFullName']) == 'first'],
        'two_speakers': [v for v in meta if two_speakers(meta[v])],
        'random': list(meta),
    }
    sample = [{'video_id': v, 'stratum': 'study_pilot'} for v in study]
    for s in ('two_speakers', 'unnamed', 'first_name', 'random'):   # rarest pool first
        pick = [v for v in sorted(pools[s], key=lambda u: rank(SEED + '|' + s, u)) if v not in taken][:SIZES[s]]
        taken.update(pick)
        sample += [{'video_id': v, 'stratum': s} for v in pick]
    path = os.path.join(out_dir('g4'), 'pilot_sample.json')
    with open(path, 'w') as f:
        json.dump({'seed': SEED, 'study_run': STUDY_RUN, 'items': sample}, f, indent=1)
    by = {}
    for r in sample:
        by[r['stratum']] = by.get(r['stratum'], 0) + 1
    print(json.dumps({'total': len(sample), 'by_stratum': by,
                      'pool_sizes': {k: len(v) for k, v in pools.items()}}, indent=1))


if __name__ == '__main__':
    main()
