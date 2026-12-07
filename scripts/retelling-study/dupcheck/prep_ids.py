"""
Round 2, step 0: the three id lists the fetch step needs. Reads only small id files; writes WORK/r2/*.json.

  ids.json       every video id in the round-2 candidate pool (pairs in inputs/dup_high_containment_pairs.csv that were
                 not in round 1) plus every video of round 1: their timestamped captions are needed by score.py
  sel_ids.json   every video id in inputs/s1_selected_tellings.csv (the selected tellings of the Jaccard-rule S1 run)
  ctrl_ids.json  video ids of the "same person" control pairs in WORK/ctrl.json that are not already in ids.json

Then fetch (read-only): fetch.ts ids.json -> r2/vids.json; fetch.ts --text-only sel_ids.json -> r2/sel_text.json;
fetch.ts ctrl_ids.json -> r2/ctrl_vids.json. See README.md.
"""
import csv, json, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from paths import WORK

os.makedirs(os.path.join(WORK, 'r2'), exist_ok=True)
d = json.load(open(os.path.join(WORK, 'round1', 'dup_data.json')))
r1 = {tuple(sorted((p['a']['id'], p['b']['id']))) for p in d['pairs']}
r1ids = {v for p in d['pairs'] for v in (p['a']['id'], p['b']['id'])}
pool = [x for x in csv.DictReader(open(os.path.join(WORK, 'inputs', 'dup_high_containment_pairs.csv')))
        if tuple(sorted((x['video_id_a'], x['video_id_b']))) not in r1]
ids = sorted({v for x in pool for v in (x['video_id_a'], x['video_id_b'])} | r1ids)
sel = sorted({r['video_id'] for r in csv.DictReader(open(os.path.join(WORK, 'inputs', 's1_selected_tellings.csv')))})
ctrl = json.load(open(os.path.join(WORK, 'ctrl.json')))
cids = sorted({v for a, b, p in ctrl['same'] for v in (a, b)} - set(ids))
for name, val in (('ids', ids), ('sel_ids', sel), ('ctrl_ids', cids)):
    json.dump(val, open(os.path.join(WORK, 'r2', name + '.json'), 'w'))
    print(name, len(val))
