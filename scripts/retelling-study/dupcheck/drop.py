"""
Round 2, step 5: drops round-1 pair 9 from the page data and the key and renumbers the rest (round 2 therefore shows 26 pairs).
Edits WORK/r2/pairs.json and WORK/r2/dup_check2_key.csv in place. Offline.
"""
import json, csv, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from paths import WORK

P = os.path.join(WORK, 'r2', 'pairs.json'); K = os.path.join(WORK, 'r2', 'dup_check2_key.csv')
d = json.load(open(P)); rows = list(csv.reader(open(K))); hdr, rows = rows[0], rows[1:]
drop = {r[1] for r in rows if r[2] == 'round1_pair_9'}
d['pairs'] = [p for p in d['pairs'] if p['target'] not in drop]; rows = [r for r in rows if r[1] not in drop]
m = {p['target']: i for i, p in enumerate(d['pairs'], 1)}
for p in d['pairs']: p['n'] = m[p['target']]
for r in rows: r[0] = m[r[1]]
rows.sort(key=lambda r: int(r[0])); json.dump(d, open(P, 'w'), ensure_ascii=False)
w = csv.writer(open(K, 'w')); w.writerow(hdr); w.writerows(rows); print(len(d['pairs']), len(d['second']))
