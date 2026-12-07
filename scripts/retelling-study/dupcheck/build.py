"""
Round 2, step 4: builds the marking page data (aligned matching passages with a link time for each side) and the private key.
Reads WORK/r2/chosen.json and need_vids.json (and, through score.py, vids.json, ctrl_vids.json). Writes
WORK/r2/pairs.json (the data the marking page shows; it contains caption text, keep it out of git) and
WORK/r2/dup_check2_key.csv (answer key: set, scores, who is the second checker; keep it out of git). Offline.
"""
import json, sys, csv, os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import score
from paths import WORK

def W(*p): return os.path.join(WORK, *p)
score.V.update(json.load(open(W('r2', 'need_vids.json'))))
C = json.load(open(W('r2', 'chosen.json')))
CTX = 12; MAXB = 70
def mmss(t):
    if t is None: return None
    t = int(t); return f"{t//3600}:{t%3600//60:02d}:{t%60:02d}" if t >= 3600 else f"{t//60}:{t%60:02d}"
def dur(Wd): return Wd[-1][2] if Wd and Wd[-1][2] is not None else None
out = []; key = []
for c in C['pairs']:
    a, b = c['a'], c['b']; A, B = score.get(a), score.get(b)
    r = score.align(a, b) if len(A) >= 1000 and len(B) >= 1000 else None
    bl = sorted(r['blocks'], key=lambda x: -x[2]) if r else []
    # pick up to 3 longest blocks spread through video A (at least 15% of its length apart)
    pick = []
    for x in bl:
        if all(abs(x[0] - y[0]) > 0.15 * len(A) for y in pick): pick.append(x)
        if len(pick) == 3: break
    pick.sort(key=lambda x: x[0])
    maskA = [False] * len(A); maskB = [False] * len(B)
    for (i, j, n) in (r['blocks'] if r else []):
        for k in range(n): maskA[i + k] = True; maskB[j + k] = True
    def win(Wd, M, s, n):
        n2 = min(n, MAXB); lo = max(0, s - CTX); hi = min(len(Wd), s + n2 + CTX)
        toks = [[Wd[k][0], 1 if M[k] else 0] for k in range(lo, hi)]
        t = Wd[s][2]
        return dict(t=None if t is None else max(0, int(t) - 3), at=mmss(t), cut=n > MAXB, words=toks, lead=lo > 0, tail=hi < len(Wd))
    ps = [dict(a=win(A, maskA, i, n), b=win(B, maskB, j, n)) for (i, j, n) in pick]
    meta = lambda v, Wd: dict(id=v, title=score.V[v].get('title'), channel=score.V[v].get('channel'), date=(score.V[v].get('date') or '')[:10], words=len(Wd), length=mmss(dur(Wd)))
    out.append(dict(n=c['n'], target=f"{a}|{b}", a=meta(a, A), b=meta(b, B), passages=ps))
    key.append([c['n'], f"{a}|{b}", c['set'], c.get('cov'), round(r['cov'], 3) if r else '', max([x[2] for x in bl] or [0]), len(A), len(B), 'second' if c['n'] in C['second'] else ''])
json.dump(dict(pairs=out, second=[f"{p['a']['id']}|{p['b']['id']}" for p in out if p['n'] in C['second']]), open(W('r2', 'pairs.json'), 'w'))
w = csv.writer(open(W('r2', 'dup_check2_key.csv'), 'w'))
w.writerow(['n', 'target', 'set', 'coverage_text_tokens', 'coverage_caption_tokens', 'longest_run_words', 'caption_words_a', 'caption_words_b', 'second_checker'])
w.writerows(key)
for k in key: print(k)
