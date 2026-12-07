"""
Generates difflib_fixtures.json: expected outputs of the PYTHON reference implementations, for the TypeScript
port in lib/difflib.ts and lib/dedup.ts to be compared with, block for block.

  python3 -I scripts/retelling-study/tests/fixtures/make_difflib_fixtures.py   (from the repo root)

Everything is synthetic (random or hand-made token lists; no transcript text). Deterministic: fixed seeds.
The tokenizer and the rule below are the ones the duplicate calibration used (PROTOCOL section 13, 2026-12-07):
  tokens = re.findall(r"[a-z0-9']+", unicodedata.normalize('NFKD', t).encode('ascii','ignore').decode().lower())
  skip the first 500 tokens of each; blocks = SequenceMatcher(None, A, B, autojunk=False).get_matching_blocks()
  restricted to size >= 5; coverage = sum(size) / min(len(A), len(B)); longest = max size.
"""
import difflib, json, os, random, re, sys, unicodedata

HERE = os.path.dirname(os.path.abspath(__file__))
SKIP, MINB = 500, 5

def toks(t):
    return re.findall(r"[a-z0-9']+", unicodedata.normalize('NFKD', t).encode('ascii', 'ignore').decode().lower())

def blocks(a, b):
    return [[m.a, m.b, m.size] for m in difflib.SequenceMatcher(None, a, b, autojunk=False).get_matching_blocks()]

def merge(raw):
    # verbatim from CPython difflib.SequenceMatcher.get_matching_blocks (the collapse step), without the sentinel
    i1 = j1 = k1 = 0
    out = []
    for i2, j2, k2 in raw:
        if i1 + k1 == i2 and j1 + k1 == j2:
            k1 += k2
        else:
            if k1:
                out.append([i1, j1, k1])
            i1, j1, k1 = i2, j2, k2
    if k1:
        out.append([i1, j1, k1])
    return out

def rule(ta, tb):
    A, B = toks(ta)[SKIP:], toks(tb)[SKIP:]
    bl = [m for m in difflib.SequenceMatcher(None, A, B, autojunk=False).get_matching_blocks() if m.size >= MINB]
    shorter = min(len(A), len(B))
    cov = (sum(m.size for m in bl) / shorter) if shorter else 0.0
    longest = max([m.size for m in bl] or [0])
    return dict(words_a=len(toks(ta)), words_b=len(toks(tb)), coverage=cov, longest=longest, same=bool(cov >= 0.27 and longest >= 50))

rng = random.Random('rt-difflib-fixtures-v1')

# ---- 1. matching blocks ------------------------------------------------------------------------------
named = {
    'both_empty': ([], []), 'a_empty': ([], list('abc')), 'b_empty': (list('abc'), []),
    'identical': (list('abcdefg'), list('abcdefg')), 'disjoint': (list('abc'), list('xyz')),
    'single_equal': (['a'], ['a']), 'single_different': (['a'], ['b']),
    'repeated_words': (list('aaaa'), list('aa')), 'repeated_words_2': (list('aa'), list('aaaa')),
    'tie_earliest_i': (list('xyzqxyz'), list('xyz')),
    'tie_earliest_j': (list('xyz'), list('xyzqxyz')),
    'tie_two_equal_runs': (list('abXcd'), list('cdYab')),
    'insertion': (list('abcdef'), list('abXcdef')), 'deletion': (list('abXcdef'), list('abcdef')),
    'swap_halves': (list('abcdXYZW'), list('XYZWabcd')),
    'suffix_prefix': (list('abcde'), list('cdefg')),
    'words': ('the cat sat on the mat and the dog sat on the log'.split(), 'the dog sat on the mat and the cat sat on a log'.split()),
    'stutter': ('i i i i went went to the the store store'.split(), 'i went to the store'.split()),
    'adjacent_candidates': (list('abcabc'), list('abcabcabc')),
}
block_cases = [dict(name=k, a=a, b=b, blocks=blocks(a, b)) for k, (a, b) in named.items()]
for n, (alpha, la, lb) in enumerate([(2, 30, 30), (2, 60, 45), (3, 40, 50), (3, 25, 70), (5, 60, 60), (5, 12, 80), (20, 80, 80), (4, 200, 150), (10, 300, 300), (3, 1, 1), (2, 0, 7), (6, 100, 100)] * 4):
    a = [str(rng.randrange(alpha)) for _ in range(la)]
    b = [str(rng.randrange(alpha)) for _ in range(lb)]
    block_cases.append(dict(name=f'random_{n}_alpha{alpha}', a=a, b=b, blocks=blocks(a, b)))
# near-copies: b = a with random edits (long common runs split by small differences)
for n in range(12):
    a = [str(rng.randrange(8)) for _ in range(120)]
    b = list(a)
    for _ in range(rng.randrange(1, 10)):
        p = rng.randrange(len(b)); op = rng.choice('ids')
        if op == 'i': b.insert(p, 'z')
        elif op == 'd' and len(b) > 1: del b[p]
        else: b[p] = 'y'
    block_cases.append(dict(name=f'edited_copy_{n}', a=a, b=b, blocks=blocks(a, b)))

# ---- 2. the adjacent-block merge, in isolation ---------------------------------------------------------
merge_inputs = [
    [], [[0, 0, 3]], [[0, 0, 3], [3, 3, 2]], [[0, 0, 3], [3, 3, 2], [5, 5, 1]], [[0, 0, 3], [3, 4, 2]], [[0, 1, 3], [3, 4, 2], [6, 6, 1]],
    [[2, 0, 2], [4, 2, 2], [7, 9, 1], [8, 10, 4]], [[0, 0, 1], [1, 1, 1], [2, 2, 1], [3, 3, 1]], [[0, 0, 2], [2, 3, 2], [4, 5, 3]],
]
merge_cases = [dict(raw=r, merged=merge(r)) for r in merge_inputs]

# ---- 3. tokenizer ----------------------------------------------------------------------------------
tok_strings = [
    '', '   ', '...!!!', "Hello, World!", "I didn't, I DON'T; know.", "didn’t (curly apostrophe is non-ASCII and is dropped)",
    "café naïve über Ångström", "¿Qué pasó? ¡Nada!", "Fiﬁ ligature ① circled one ＡＢＣ fullwidth",
    "emoji \U0001F600 inside", "tab\tnew\nline  spaces", "numbers 3.14 and 1,000 and 2026-12-07", "'quoted' ''double'' ' ' a''b", "snake_case-and-dashes", "中文 only chinese", "x́y combining",
    "O'Brien's and the '90s", "ALL CAPS İstanbul ß straße", "[Music] (laughs) <i>tags</i> &amp; entities",
]
tok_cases = [dict(text=t, tokens=toks(t)) for t in tok_strings]

# ---- 4. the full rule on synthetic texts -------------------------------------------------------------------
cnt = [0]
def uniq(n, tag):
    out = []
    for _ in range(n):
        cnt[0] += 1
        out.append(f'{tag}{cnt[0]}')
    return out
def vocab_words(n, size=400):
    return [f'v{rng.randrange(size)}' for _ in range(n)]
INTRO = uniq(500, 'intro')

def build(shared_runs, total_skipped, tag):
    """A skipped sequence of total_skipped tokens made of the given shared runs (lists of tokens), separated by unique fillers."""
    gaps = len(shared_runs) + 1
    used = sum(len(r) for r in shared_runs)
    fill = total_skipped - used
    parts, k = [], 0
    for idx in range(gaps):
        g = fill // gaps + (1 if idx < fill % gaps else 0)
        parts.append(uniq(g, tag))
        if idx < len(shared_runs): parts.append(shared_runs[idx])
    return [t for p in parts for t in p]

rule_cases = []
def add(name, ta, tb):
    r = rule(' '.join(ta), ' '.join(tb))
    rule_cases.append(dict(name=name, text_a=' '.join(ta), text_b=' '.join(tb), **r))

def runs(k, n): return [vocab_words(n) for _ in range(k)]
# exact boundary: 3 shared runs of 54 = 162 of 600 = 0.27 exactly, longest 54 -> same
R = runs(3, 54); add('boundary_coverage_exactly_027', INTRO + build(R, 600, 'a'), uniq(500, 'ib') + build(R, 600, 'b'))
# just under: 161 of 600
R = [vocab_words(54), vocab_words(54), vocab_words(53)]; add('coverage_just_under_027', INTRO + build(R, 600, 'a'), uniq(500, 'ic') + build(R, 600, 'b'))
# long run exactly 50 and exactly 49 with coverage above the cut (many 30-runs top up the coverage)
R = [vocab_words(50)] + runs(4, 30); add('run_exactly_50', INTRO + build(R, 600, 'a'), uniq(500, 'id') + build(R, 600, 'b'))
R = [vocab_words(49)] + runs(4, 30); add('run_exactly_49', INTRO + build(R, 600, 'a'), uniq(500, 'ie') + build(R, 600, 'b'))
# high coverage but only short runs
R = runs(12, 30); add('many_short_runs_no_long_run', INTRO + build(R, 600, 'a'), uniq(500, 'if') + build(R, 600, 'b'))
# coverage counted against the SHORTER sequence: a clip of 600 skipped tokens fully inside a 2000-token one
long = vocab_words(2000, 5000); add('clip_inside_long', uniq(500, 'ig') + long, uniq(500, 'ih') + long[700:1300])
# identical transcripts
base = vocab_words(1200, 5000); add('identical', base, base)
# same intro (first 500 tokens shared) but nothing else -> skipped away
add('shared_intro_only', INTRO + uniq(600, 'x'), INTRO + uniq(700, 'y'))
# fewer than 500 tokens: nothing left after the skip
add('shorter_than_skip', uniq(300, 'p'), uniq(300, 'q'))
# one empty text
add('one_empty', [], base)
# repeated-word heavy speech (stutter) plus one real shared run
stut = [w for w in vocab_words(150, 12) for _ in (0, 1)]
R = [vocab_words(55)]; add('stutter_plus_run', INTRO + build(R, 600, 'a') + stut, uniq(500, 'ii') + build(R, 600, 'b') + stut[::-1])
# a person talking about the same things in different words: small vocabulary, no copied run
add('same_vocabulary_different_telling', [f'v{rng.randrange(60)}' for _ in range(1100)], [f'v{rng.randrange(60)}' for _ in range(1100)])
# an order swap: the second half first (blocks must be in order, so only one half can count)
H1, H2 = vocab_words(400, 5000), vocab_words(400, 5000)
add('halves_swapped', uniq(500, 'ij') + H1 + uniq(20, 'm') + H2, uniq(500, 'ik') + H2 + uniq(20, 'n') + H1)

out = dict(skip=SKIP, min_block=MINB, blocks=block_cases, merge=merge_cases, tokens=tok_cases, rule=rule_cases)
with open(os.path.join(HERE, 'difflib_fixtures.json'), 'w') as f:
    json.dump(out, f, ensure_ascii=True, separators=(',', ':'))
print('block cases', len(block_cases), 'merge', len(merge_cases), 'token', len(tok_cases), 'rule', len(rule_cases), file=sys.stderr)
for c in rule_cases: print(f"  {c['name']}: words {c['words_a']}/{c['words_b']} coverage {c['coverage']:.4f} longest {c['longest']} same {c['same']}", file=sys.stderr)
