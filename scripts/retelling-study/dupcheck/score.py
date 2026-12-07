"""
Round 2, step 1: ordered-coverage scores (difflib, autojunk off, first 500 words skipped, blocks of >= 5 words) on the
TIMESTAMPED CAPTION words, for the candidate pool and the controls. Also the module build.py imports (words/align).
Reads WORK/r2/vids.json, r2/ctrl_vids.json, round1/dup_data.json, inputs/dup_high_containment_pairs.csv, ctrl.json.
Writes WORK/r2/pool_scores.json and r2/ctrl_scores.json. Offline: no database access.
"""
import json, re, unicodedata, difflib, csv, os, sys, html
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from paths import WORK

def W_(*p): return os.path.join(WORK, *p)

V = {}
if __name__ == '__main__' or os.path.exists(W_('r2', 'vids.json')):
    V = json.load(open(W_('r2', 'vids.json'))); V.update(json.load(open(W_('r2', 'ctrl_vids.json'))))

def norm(w): return re.sub(r"[^a-z0-9']", "", unicodedata.normalize('NFKD', w).encode('ascii', 'ignore').decode().lower())

def words(vid):
    v = V[vid]; ts = v['ts']
    if isinstance(ts, str): ts = json.loads(ts)
    if isinstance(ts, str): ts = json.loads(ts)
    segs = ts.get('data') if isinstance(ts, dict) else ts
    if isinstance(segs, str):
        try: segs = json.loads(segs)
        except Exception: segs = None
    segs = [s for s in (segs or []) if isinstance(s, dict)]
    out = []
    if not segs:
        return [(w, norm(w), None) for w in html.unescape(v['text']).split() if norm(w)]
    for s in segs:
        t = re.sub(r"\[[^\]]*\]", " ", html.unescape(html.unescape(str(s.get('text', '')))))
        ws = [w for w in t.split() if norm(w)]
        st = float(s.get('start', 0)); en = float(s.get('end', st + float(s.get('duration', 0) or 0)) or st)
        for i, w in enumerate(ws): out.append((w, norm(w), st + (en - st) * i / max(len(ws), 1)))
    return out

_W = {}
def get(vid):
    if vid not in _W: _W[vid] = words(vid)
    return _W[vid]

def align(a, b):
    A, B = get(a), get(b)
    if len(A) < 1000 or len(B) < 1000: return None
    sm = difflib.SequenceMatcher(None, [x[1] for x in A[500:]], [x[1] for x in B[500:]], autojunk=False)
    bl = [(x.a + 500, x.b + 500, x.size) for x in sm.get_matching_blocks() if x.size >= 5]
    m = min(len(A), len(B)) - 500
    return dict(cov=sum(x[2] for x in bl) / m, long=max([x[2] for x in bl] or [0]), blocks=bl)

if __name__ == '__main__':
    d = json.load(open(W_('round1', 'dup_data.json')))
    r1 = {tuple(sorted((p['a']['id'], p['b']['id']))) for p in d['pairs']}
    pool = [x for x in csv.DictReader(open(W_('inputs', 'dup_high_containment_pairs.csv'))) if tuple(sorted((x['video_id_a'], x['video_id_b']))) not in r1]
    res = []
    for x in pool:
        r = align(x['video_id_a'], x['video_id_b'])
        res.append(dict(a=x['video_id_a'], b=x['video_id_b'], person=x['person_code'], c8=float(x['containment']), cov=None if r is None else round(r['cov'], 3), long=None if r is None else r['long']))
    json.dump(res, open(W_('r2', 'pool_scores.json'), 'w'))
    ok = [r for r in res if r['cov'] is not None]
    print('pool', len(res), 'scored', len(ok), 'too short/no ts', len(res) - len(ok))
    import collections
    bins = collections.Counter(min(int(r['cov'] * 10), 9) for r in ok); print('coverage deciles', sorted(bins.items()))
    ctrl = json.load(open(W_('ctrl.json')))['same']; cs = []
    for a, b, p in ctrl:
        r = align(a, b)
        if r: cs.append((round(r['cov'], 3), r['long'], a, b, p))
    json.dump(cs, open(W_('r2', 'ctrl_scores.json'), 'w')); print('controls', sorted(c[0] for c in cs))
