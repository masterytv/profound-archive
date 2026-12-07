"""
Round 2, step 3: the 26-pair sample (seed 'rt-dupcheck-v2'): all selected-telling pairs in the 20-70% coverage band, 2 from
70-80%, 2 from 10-20%, 2 believed-different controls, and round-1 pairs 9, 18 and 46 (pair 9 was dropped afterwards by
drop.py); shuffled; second checker = a seeded 6. Reads WORK/r2/sel_scores.json, ctrl_scores.json, vids.json,
ctrl_vids.json and round1/dup_data.json; writes WORK/r2/chosen.json (the answer key: sets and scores; keep it out of git)
and WORK/r2/need.json (video ids whose timestamped captions are still missing: fetch them into need_vids.json). Offline.
"""
import json, random, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from paths import WORK

def W(*p): return os.path.join(WORK, *p)
sc = [x for x in json.load(open(W('r2', 'sel_scores.json'))) if x['cov'] is not None]
rng = random.Random('rt-dupcheck-v2')
def band(lo, hi): return sorted([x for x in sc if lo <= x['cov'] < hi], key=lambda x: (x['a'], x['b']))
mid = band(0.2, 0.7); hi7 = band(0.7, 0.8); lo1 = band(0.1, 0.2)
chosen = [dict(x, set='band_20_70') for x in mid] + [dict(x, set='band_70_80') for x in rng.sample(hi7, 2)] + [dict(x, set='band_10_20') for x in rng.sample(lo1, 2)]
ctrl = json.load(open(W('r2', 'ctrl_scores.json'))); cl = rng.sample([c for c in ctrl if c[0] < 0.1], 2)
chosen += [dict(person=c[4], a=c[2], b=c[3], cov=c[0], set='control_diff_telling') for c in cl]
d = json.load(open(W('round1', 'dup_data.json')))
for p in d['pairs']:
    if p['n'] in (9, 18, 46): chosen.append(dict(person=None, a=p['a']['id'], b=p['b']['id'], cov=None, set=f"round1_pair_{p['n']}"))
rng.shuffle(chosen)
for i, c in enumerate(chosen, 1): c['n'] = i
second = sorted(rng.sample([c['n'] for c in chosen], 6))
json.dump(dict(seed='rt-dupcheck-v2', pairs=chosen, second=second), open(W('r2', 'chosen.json'), 'w'))
print(len(chosen), 'pairs; second checker:', second)
for c in chosen: print(c['n'], c['set'], c['cov'])
need = sorted({v for c in chosen for v in (c['a'], c['b'])} - set(json.load(open(W('r2', 'vids.json')))) - set(json.load(open(W('r2', 'ctrl_vids.json')))))
json.dump(need, open(W('r2', 'need.json'), 'w')); print('need ts for', len(need))
