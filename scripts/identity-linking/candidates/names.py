"""Name rules for the free candidate search (PLAN.md §4, source 2).

A line-by-line port of scripts/book-tally/lib/names.ts (same nicknames.json, same thresholds), plus two
additions the plan asks for:
  - cross_family(): two given names whose nickname families share a form or a stem
    (Roberta -> Bobbie and Robert -> Bobby share the stem "bob"), which names.ts misses because each name
    maps to the first group it appears in;
  - first-name matching for first-name-only tellings (first_compatible()).
A name match only makes a candidate, never a link.
"""
import json
import os
import re
import unicodedata

HERE = os.path.dirname(os.path.abspath(__file__))
NICKNAMES = os.path.normpath(os.path.join(HERE, '..', '..', 'book-tally', 'data', 'nicknames.json'))

TITLES = {'dr', 'rev', 'reverend', 'mr', 'mrs', 'ms', 'miss', 'prof', 'phd', 'md'}
SUFFIXES = {'jr', 'sr', 'ii', 'iii', 'iv'}
FIRST_JW, LAST_JW = 0.85, 0.90


def base_tokens(raw):
    t = unicodedata.normalize('NFKD', raw or '')
    t = ''.join(ch for ch in t if not unicodedata.category(ch).startswith('M')).lower()
    t = re.sub(r"['‘’ʼ`.]", '', t)
    t = ''.join(ch if (unicodedata.category(ch)[0] in 'LN') else ' ' for ch in t)
    return [tok for tok in t.split() if tok and tok not in TITLES]


def parse_name(raw):
    allt = base_tokens(raw)
    tokens = [t for t in allt if t not in SUFFIXES]
    return {'full': ' '.join(allt), 'core': ' '.join(tokens), 'tokens': tokens,
            'first': tokens[0] if tokens else '', 'last': tokens[-1] if len(tokens) > 1 else ''}


def load_groups(path=NICKNAMES):
    with open(path, encoding='utf-8') as f:
        return json.load(f)['groups']


_GROUPS = load_groups()
_CANON = {}
_FAMILY = {}
for _g in _GROUPS:
    for _v in _g:
        _CANON.setdefault(_v, _g[0])
        _FAMILY.setdefault(_v, set()).update(_g)


def canonical_first(first):
    return _CANON.get(first, first)


def jaro_winkler(a, b, prefix_scale=0.1):
    if a == b:
        return 0.0 if a == '' else 1.0
    if not a or not b:
        return 0.0
    rng = max(0, max(len(a), len(b)) // 2 - 1)
    am, bm = [False] * len(a), [False] * len(b)
    matches = 0
    for i, ch in enumerate(a):
        for j in range(max(0, i - rng), min(len(b) - 1, i + rng) + 1):
            if not bm[j] and ch == b[j]:
                am[i] = bm[j] = True
                matches += 1
                break
    if matches == 0:
        return 0.0
    trans, k = 0, 0
    for i, ch in enumerate(a):
        if not am[i]:
            continue
        while not bm[k]:
            k += 1
        if ch != b[k]:
            trans += 1
        k += 1
    jaro = (matches / len(a) + matches / len(b) + (matches - trans / 2) / matches) / 3
    prefix = 0
    for i in range(min(4, len(a), len(b))):
        if a[i] != b[i]:
            break
        prefix += 1
    return jaro + prefix * prefix_scale * (1 - jaro)


def is_initial_of(a, b):
    if len(a) == 1 and len(b) > 1:
        return b[0] == a
    if len(b) == 1 and len(a) > 1:
        return a[0] == b
    return False


def nickname_equivalent(a, b):
    return a != '' and b != '' and canonical_first(a) == canonical_first(b)


def candidate_pair_rule(raw_a, raw_b):
    """names.ts candidatePairRule: the first rule that fires, or None. Both names need first and last."""
    a, b = parse_name(raw_a), parse_name(raw_b)
    if not (a['first'] and a['last'] and b['first'] and b['last']):
        return None
    if a['last'] == b['last'] and (nickname_equivalent(a['first'], b['first'])
                                   or jaro_winkler(a['first'], b['first']) >= FIRST_JW
                                   or is_initial_of(a['first'], b['first'])):
        return 'last_and_first_similar'
    if canonical_first(a['first']) == canonical_first(b['first']) and jaro_winkler(a['last'], b['last']) >= LAST_JW:
        return 'first_and_last_similar'
    if a['first'] == b['last'] and a['last'] == b['first'] and a['first'] != a['last']:
        return 'swapped'
    return None


# ---- additions (PLAN.md §4) -------------------------------------------------------------------------

def stem(form):
    """Diminutive stem: drop a final -ie/-ey/-y/-i, then a doubled final consonant (bobbie, bobby -> bob)."""
    s = re.sub(r'(ie|ey|y|i)$', '', form)
    if len(s) >= 2 and s[-1] == s[-2] and s[-1] not in 'aeiou':
        s = s[:-1]
    return s if len(s) >= 3 else form


def family(first):
    """Every form in every nickname group that contains `first` (names.ts keeps only the first group)."""
    return _FAMILY.get(first, {first})


def cross_family(a, b):
    """True when the nickname families of two given names share a form or a stem of length >= 3."""
    if not a or not b or len(a) < 2 or len(b) < 2:
        return False
    fa, fb = family(a), family(b)
    if fa & fb:
        return True
    return bool({stem(x) for x in fa} & {stem(x) for x in fb})


def first_compatible(a, b):
    """Given names that could be one person: equal, nickname-equivalent, cross-family, or JW >= 0.85."""
    if not a or not b:
        return None
    if a == b:
        return 'same'
    if nickname_equivalent(a, b):
        return 'nickname'
    if cross_family(a, b):
        return 'cross_family'
    if jaro_winkler(a, b) >= FIRST_JW and min(len(a), len(b)) >= 4:
        return 'similar'
    return None


def name_rule(raw_a, raw_b):
    """names.ts rule, else the cross-family rule on full names (same last name, cross-family first)."""
    r = candidate_pair_rule(raw_a, raw_b)
    if r:
        return r
    a, b = parse_name(raw_a), parse_name(raw_b)
    if a['last'] and a['last'] == b['last'] and cross_family(a['first'], b['first']):
        return 'cross_family'
    return None
