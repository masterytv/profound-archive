"""G4 fingerprint pilot scoring (PLAN.md §10 pilot gates), free and read-only. Run after `run.ts collect`.

    python3 scripts/identity-linking/fingerprint/score.py

Per arm (il-fp-pilot-low-v1, il-fp-pilot-med-v1):
  - cut-off answers and output length (from out/g4/<run>.report.json, written by collect);
  - quotes: share exact or tolerant, by kind (start, name, evidence), and the tolerant count;
  - main experiencer vs the Retelling Study's S2 on its 98 pilot tellings: agree when our answer marks a main
    experiencer, labels them `own`, and at least half of S2's EXPERIENCER text (S2 start quotes tiled, approximated:
    each segment runs to the next start, the last to its own end quote) lies inside our main's span;
  - narrated readings: S2 excluded narrated readings before S3, so none of the 98 is one; a main labelled `reading`
    or `retelling` there disagrees with S2. Missed readings cannot be measured on this sample;
  - names on the unnamed and first-name strata: how often a name is stated, with a passing name quote.
Writes out/g4/score.json (aggregates only) and prints it.
"""
import collections
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', 'audit'))
from common import get_all, out_dir  # noqa: E402

RUNS = ['il-fp-pilot-low-v3', 'il-fp-pilot-med-v3']  # v1 refused by the API ($0); v2 results in G4-PILOT.md
S2_RUN = 'rt-s2-pilot-20261207'
PASS = {'exact', 'tolerant'}


def kind(field):
    if field == 'start_quote':
        return 'start'
    if field == 'name_quote':
        return 'name'
    return 'evidence'


def s2_spans(video_ids):
    # paged: one S2 run has about 6,500 rows, above PostgREST's 1,000-row page
    rows = get_all('rt_segments', 'id,video_id,attempt,seq,speaker,start_norm_offset,end_norm_offset,valid,error',
                   f'run_id=eq.{S2_RUN}', 'id')
    rows = [r for r in rows if r.get('video_id') in set(video_ids)]
    last = {}
    for r in rows:
        last[r['video_id']] = max(last.get(r['video_id'], 0), r['attempt'] or 0)
    by = collections.defaultdict(list)
    narrated = set()
    for r in rows:
        if r['attempt'] != last[r['video_id']]:
            continue
        if (r.get('error') or '') == 'narrated_reading':
            narrated.add(r['video_id'])
        starts = r['valid'] or (r.get('error') or '').startswith('end_quote')
        if starts and r['start_norm_offset'] is not None:
            by[r['video_id']].append(r)
    spans = {}
    for v, segs in by.items():
        segs.sort(key=lambda r: (r['start_norm_offset'], r['seq']))
        out = []
        for i, r in enumerate(segs):
            end = segs[i + 1]['start_norm_offset'] if i + 1 < len(segs) else (r['end_norm_offset'] or r['start_norm_offset'])
            out.append((r['speaker'], r['start_norm_offset'], max(end, r['start_norm_offset'])))
        spans[v] = out
    return spans, narrated


def overlap(a0, a1, b0, b1):
    return max(0, min(a1, b1) - max(a0, b0))


def score_run(run_id, strata, s2, s2_narrated):
    report_path = os.path.join(out_dir('g4'), f'{run_id}.report.json')
    report = json.load(open(report_path)) if os.path.exists(report_path) else {}
    run = get_all('il_runs', 'id,status,actual_cost_usd,actual_usage', f'id=eq.{run_id}', 'id')
    readings = get_all('il_readings', 'id,video_id,speaker_idx,label,is_main,stated_name,name_source,span_start_norm,'
                       'span_end_norm,valid,error', f'run_id=eq.{run_id}', 'id')
    ids = [str(r['id']) for r in readings]
    quotes = []
    for i in range(0, len(ids), 150):
        quotes += get_all('il_quotes', 'owner_id,field,match,word_edits',
                          f'owner_table=eq.il_readings&owner_id=in.({",".join(ids[i:i + 150])})', 'id')

    q = collections.Counter()
    qk = collections.defaultdict(collections.Counter)
    for x in quotes:
        q[x['match']] += 1
        qk[kind(x['field'])][x['match']] += 1
    share = lambda c: round(sum(c[m] for m in PASS) / sum(c.values()), 4) if sum(c.values()) else None  # noqa: E731

    by_video = collections.defaultdict(list)
    for r in readings:
        by_video[r['video_id']].append(r)
    labels = collections.Counter(r['label'] for r in readings)
    per_video = collections.Counter(len(v) for v in by_video.values())

    # main vs S2 on the 98
    study = [v for v, s in strata.items() if s == 'study_pilot']
    s2_out = collections.Counter()
    coverage = []
    for v in study:
        rs = by_video.get(v, [])
        mains = [r for r in rs if r['is_main']]
        exp = [(a, b) for sp, a, b in s2.get(v, []) if sp == 'EXPERIENCER']
        total = sum(b - a for a, b in exp)
        if not rs:
            s2_out['no_answer'] += 1
            continue
        if not mains:
            s2_out['no_main_marked'] += 1
            continue
        m = mains[0]
        if m['label'] != 'own':
            s2_out[f'main_label_{m["label"]}'] += 1
            continue
        if m['span_start_norm'] is None or not total:
            s2_out['no_span_to_compare'] += 1
            continue
        inside = sum(overlap(a, b, m['span_start_norm'], m['span_end_norm']) for a, b in exp) / total
        coverage.append(inside)
        s2_out['agree' if inside >= 0.5 else 'span_disagrees'] += 1
    coverage.sort()

    narrated_disagree = sum(1 for v in study for r in by_video.get(v, []) if r['is_main'] and r['label'] in ('reading', 'retelling'))

    names = {}
    for stratum in ('unnamed', 'first_name'):
        vids = [v for v, s in strata.items() if s == stratum]
        stated = 0
        for v in vids:
            mains = [r for r in by_video.get(v, []) if r['is_main']] or by_video.get(v, [])[:1]
            if mains and mains[0]['stated_name']:
                stated += 1
        names[stratum] = {'videos': len(vids), 'main_has_stated_name': stated}

    return {
        'run': run[0] if run else None,
        'report': report,
        'videos_with_readings': len(by_video),
        'readings': len(readings),
        'readings_invalid': sum(1 for r in readings if not r['valid']),
        'reading_errors': dict(collections.Counter(r['error'] for r in readings if r['error'])),
        'labels': dict(labels),
        'experiencers_per_video': dict(sorted(per_video.items())),
        'quotes': {'all': dict(q), 'pass_share': share(q),
                   'by_kind': {k: {'counts': dict(c), 'pass_share': share(c)} for k, c in qk.items()}},
        's2_main': {'videos': len(study), 'outcomes': dict(s2_out), 's2_narrated_in_98': len(s2_narrated),
                    'coverage_median': coverage[len(coverage) // 2] if coverage else None,
                    'coverage_min': coverage[0] if coverage else None},
        'narrated_disagree_in_98': narrated_disagree,
        'names': names,
    }


def main():
    sample = json.load(open(os.path.join(out_dir('g4'), 'pilot_sample.json')))
    strata = {x['video_id']: x['stratum'] for x in sample['items']}
    s2, narrated = s2_spans([v for v, s in strata.items() if s == 'study_pilot'])
    out = {r: score_run(r, strata, s2, narrated) for r in RUNS}
    with open(os.path.join(out_dir('g4'), 'score.json'), 'w') as f:
        json.dump(out, f, indent=1)
    print(json.dumps(out, indent=1))


if __name__ == '__main__':
    main()
