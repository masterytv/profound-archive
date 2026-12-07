"""
Round 2, step 2: scan every same-person pair of the SELECTED tellings (inputs/s1_selected_tellings.csv of the Jaccard-rule
S1 run) with the ordered-coverage rule on the TEXT tokens (tokenizer of lib/text.ts dupTokens). A cheap 8-gram
containment screen (< 0.02 skipped) keeps difflib off pairs that cannot matter.
Reads WORK/r2/sel_text.json and WORK/inputs/s1_selected_tellings.csv; writes WORK/r2/sel_scores.json. Offline.
"""
import json, re, unicodedata, difflib, csv, itertools, collections, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from paths import WORK

S = os.path.join(WORK, 'r2') + os.sep
T = json.load(open(S + 'sel_text.json'))
def toks(t): return re.findall(r"[a-z0-9']+", unicodedata.normalize('NFKD', t).encode('ascii', 'ignore').decode().lower())
tok = {k: toks(v['text']) for k, v in T.items()}
rows = list(csv.DictReader(open(os.path.join(WORK, 'inputs', 's1_selected_tellings.csv'))))
by = collections.defaultdict(list)
for r in rows: by[r['person_code']].append(r['video_id'])
def grams(t, n=8): return {tuple(t[i:i + n]) for i in range(len(t) - n + 1)}
G = {k: grams(v[500:]) for k, v in tok.items()}
pairs = []; short = 0
for p, vs in by.items():
    for a, b in itertools.combinations(sorted(set(vs)), 2):
        if len(tok[a]) < 1000 or len(tok[b]) < 1000: short += 1; continue
        ga, gb = G[a], G[b]; c = len(ga & gb) / max(1, min(len(ga), len(gb)))
        pairs.append([p, a, b, c])
print('selected-telling pairs', len(pairs), 'skipped (<1000 words)', short)
print('8gram containment >=0.05:', sum(x[3] >= 0.05 for x in pairs), ' >=0.02:', sum(x[3] >= 0.02 for x in pairs))
out = []
for p, a, b, c in pairs:
    if c < 0.02: out.append(dict(person=p, a=a, b=b, c8=round(c, 3), cov=None)); continue
    A, B = tok[a][500:], tok[b][500:]
    bl = [x for x in difflib.SequenceMatcher(None, A, B, autojunk=False).get_matching_blocks() if x.size >= 5]
    out.append(dict(person=p, a=a, b=b, c8=round(c, 3), cov=round(sum(x.size for x in bl) / min(len(A), len(B)), 3), long=max([x.size for x in bl] or [0])))
json.dump(out, open(S + 'sel_scores.json', 'w'))
sc = [x for x in out if x['cov'] is not None]
print('aligned', len(sc)); print('coverage bins', sorted(collections.Counter(min(int(x['cov'] * 10), 9) for x in sc).items()))
print('>=0.5:', sum(x['cov'] >= 0.5 for x in sc), ' 0.11-0.69:', sum(0.11 <= x['cov'] < 0.69 for x in sc))
for x in sorted(sc, key=lambda x: -x['cov'])[:40]: print(x)
