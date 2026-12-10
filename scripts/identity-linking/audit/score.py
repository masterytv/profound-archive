"""Score the audit-v1 marks (PLAN.md §3). Free; reads out/ files and (for the M1 name check) profile
names through read-only GETs. Prints aggregates only; writes out/audit-v1/report.json.

    python3 scripts/identity-linking/audit/score.py            # AI marks only
    python3 scripts/identity-linking/audit/score.py --user     # also agreement with the user's marks

Error types: W1 wrong person (profile list), W2 retelling or reading linked as own, W3 two or more
experiencers, W4 story conflicts with the person's other tellings, W5 not an NDE telling, W6 same name,
different person (exact-name and named links), W7 wrong merge. D: M1 names an existing person,
M2 several experiencers. Wrong link = W1 + W2 + W6 (+ W7 for merges, reported separately).
"""
import collections
import glob
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import OUT_ROOT, get_all, weighted_rate, wilson  # noqa: E402

BAR_RATE, BAR_UPPER, STOP_A = 0.02, 0.06, 3
VALUES = {
    'q1': {'one', 'two_plus', 'retelling', 'reading', 'not_nde', 'cant_tell'},
    'q2': {'yes', 'no', 'cant_tell'},
    'q3': {'same_nde', 'other_nde_same_person', 'conflicts', 'cant_tell'},
    'q5': {'yes', 'no', 'cant_tell'},
}
TITLES = {'dr', 'doctor', 'mr', 'mrs', 'ms', 'miss', 'rev', 'reverend', 'pastor', 'prof', 'professor', 'sir'}


def load_marks(pattern):
    marks, problems = {}, []
    for path in sorted(glob.glob(pattern)):
        for n, line in enumerate(open(path), 1):
            line = line.strip()
            if not line:
                continue
            try:
                m = json.loads(line)
            except json.JSONDecodeError:
                problems.append(f'{os.path.basename(path)}:{n} not JSON')
                continue
            for q, ok in VALUES.items():
                if m.get(q) is not None and m[q] not in ok:
                    problems.append(f'{m.get("item")} {q}={m[q]!r} not allowed')
            if m.get('item') in marks:
                problems.append(f'{m["item"]} duplicated')
            marks[m.get('item')] = m
    return marks, problems


def norm_name(s):
    toks = [t for t in re.sub(r"[^a-z\s'-]", ' ', (s or '').lower()).replace("'", '').split() if t not in TITLES]
    return ' '.join(toks)


def classify(stratum, m):
    """Error flags for one marked item. None in 'unresolved' means a clear answer was given."""
    f = collections.Counter()
    if stratum == 'E':
        f['W7'] = m.get('q5') == 'no'
        f['wrong'] = f['W7']
        f['unresolved'] = m.get('q5') in (None, 'cant_tell')
        return f
    q1, q2, q3 = m.get('q1'), m.get('q2'), m.get('q3')
    if stratum == 'D':
        f['M2'] = q1 == 'two_plus'
        f['not_own'] = q1 in ('retelling', 'reading', 'not_nde')
        f['unresolved'] = q1 in (None, 'cant_tell')
        return f
    f['W2'] = q1 in ('retelling', 'reading')
    f['W3'] = q1 == 'two_plus'
    f['W5'] = q1 == 'not_nde'
    f['W1'] = stratum == 'A' and q2 == 'no'
    f['W6'] = stratum in ('B', 'C') and q2 == 'no'
    f['W4'] = q3 == 'conflicts'
    f['wrong'] = bool(f['W1'] or f['W2'] or f['W6'])
    f['unresolved'] = (not f['wrong']) and (q1 in (None, 'cant_tell') or q2 in (None, 'cant_tell'))
    return f


def fmt(w):
    return None if w is None else {k: round(v, 4) if isinstance(v, float) else v for k, v in w.items()}


def agreement(pairs):
    """pairs of booleans (ai, user). Agreement, Cohen's kappa, Gwet's AC1, positive and negative agreement."""
    n = len(pairs)
    if not n:
        return None
    a = sum(1 for x, y in pairs if x and y)
    d = sum(1 for x, y in pairs if not x and not y)
    b = sum(1 for x, y in pairs if x and not y)
    c = sum(1 for x, y in pairs if not x and y)
    po = (a + d) / n
    p1, p2 = (a + b) / n, (a + c) / n
    pe = p1 * p2 + (1 - p1) * (1 - p2)
    kappa = None if pe == 1 else (po - pe) / (1 - pe)
    pi = (p1 + p2) / 2
    pe_ac1 = 2 * pi * (1 - pi)
    ac1 = None if pe_ac1 == 1 else (po - pe_ac1) / (1 - pe_ac1)
    ppos = None if (2 * a + b + c) == 0 else 2 * a / (2 * a + b + c)
    pneg = None if (2 * d + b + c) == 0 else 2 * d / (2 * d + b + c)
    r = lambda v: None if v is None else round(v, 3)  # noqa: E731
    return {'n': n, 'both_error': a, 'both_ok': d, 'ai_only': b, 'user_only': c, 'agreement': r(po),
            'kappa': r(kappa), 'ac1': r(ac1), 'positive_agreement': r(ppos), 'negative_agreement': r(pneg)}


def main():
    key = {r['item']: r for r in json.load(open(os.path.join(OUT_ROOT, 'audit-v1-key', 'key.json')))['items']}
    pops = json.load(open(os.path.join(OUT_ROOT, 'audit-v1-key', 'populations.json')))['populations']
    ai, problems = load_marks(os.path.join(OUT_ROOT, 'audit-v1', 'marks', 'ai', '*.jsonl'))
    missing = sorted(set(key) - set(ai))
    extra = sorted(set(ai) - set(key))

    # M1: an unnamed video that names someone who already exists (exact normalised full name).
    names = collections.Counter()
    for p in get_all('experiencer_profiles', 'id,full_name', '', 'id'):
        names[norm_name(p['full_name'])] += 1
    for l in get_all('bt_effective_person_map', 'person_key', 'person_key=like.named:*', 'person_key'):
        names[norm_name(l['person_key'].split(':', 1)[1])] += 1

    per = collections.defaultdict(collections.Counter)
    for iid, r in key.items():
        m = ai.get(iid)
        if not m:
            continue
        s = r['stratum']
        f = classify(s, m)
        per[s]['n'] += 1
        for k, v in f.items():
            per[s][k] += int(bool(v))
        if s == 'D' and m.get('q4_name'):
            nm = norm_name(m['q4_name'])
            per[s]['named_in_video'] += 1
            if len(nm.split()) >= 2 and names[nm]:
                per[s]['M1'] += 1
            elif len(nm.split()) < 2:
                per[s]['first_name_only'] += 1

    report = {'marker': 'ai', 'missing': len(missing), 'extra': len(extra), 'problems': problems, 'strata': {}}
    for s in 'ABCDE':
        c = per[s]
        n = c['n']
        row = {'population': pops[s], 'marked': n, 'unresolved': c['unresolved']}
        if s == 'D':
            row.update({'M2_several_experiencers': fmt(wilson(c['M2'], n)), 'not_own_telling': c['not_own'],
                        'named_in_video': c['named_in_video'], 'M1_names_existing_person': fmt(wilson(c['M1'], n)),
                        'first_name_only_not_checkable': c['first_name_only']})
        else:
            row['wrong'] = fmt(wilson(c['wrong'], n))
            row['wrong_if_unresolved_were_errors'] = fmt(wilson(c['wrong'] + c['unresolved'], n))
            row['types'] = {t: c[t] for t in ('W1', 'W2', 'W3', 'W4', 'W5', 'W6', 'W7') if c[t]}
            row['passes_bar'] = bool(row['wrong'] and row['wrong']['p'] <= BAR_RATE and row['wrong']['hi'] <= BAR_UPPER)
        report['strata'][s] = row
    report['links_weighted_ABC'] = fmt(weighted_rate([(pops[s], per[s]['wrong'], per[s]['n']) for s in 'ABC']))
    report['stop_rule_A'] = {'wrong_in_A': per['A']['wrong'], 'limit': STOP_A, 'stop': per['A']['wrong'] > STOP_A}

    if '--user' in sys.argv:
        user, uproblems = load_marks(os.path.join(OUT_ROOT, 'audit-v1', 'marks', 'user', '*.jsonl'))
        report['user_problems'] = uproblems
        both = [i for i in user if i in ai and i in key]
        err = lambda s, m: bool(classify(s, m)['wrong'] or classify(s, m)['M2'])  # noqa: E731
        report['agreement_error_flag'] = agreement([(err(key[i]['stratum'], ai[i]), err(key[i]['stratum'], user[i])) for i in both])
        per_q = {}
        for q in ('q1', 'q2', 'q3', 'q5'):
            pairs = [(ai[i].get(q), user[i].get(q)) for i in both if ai[i].get(q) is not None and user[i].get(q) is not None]
            if pairs:
                per_q[q] = {'n': len(pairs), 'same': sum(1 for x, y in pairs if x == y)}
        report['agreement_by_question'] = per_q
        report['user_items'] = len(user)

    path = os.path.join(OUT_ROOT, 'audit-v1', 'report.json')
    with open(path, 'w') as f:
        json.dump(report, f, indent=1)
    print(json.dumps(report, indent=1))


if __name__ == '__main__':
    main()
