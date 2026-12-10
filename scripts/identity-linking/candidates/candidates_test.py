"""Unit tests for the G3 candidate code.
Run: python3 -m unittest discover -s scripts/identity-linking/candidates -p "*_test.py"
"""
import json
import os
import sys
import unittest

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import build as B  # noqa: E402
import names as N  # noqa: E402

FX = json.load(open(os.path.join(HERE, 'fixtures', 'dup_rule_fixtures.json')))


class NameRules(unittest.TestCase):
    def test_parse_matches_names_ts(self):
        p = N.parse_name("Dr. Mary O'Brien-Smith Jr.")
        self.assertEqual(p['full'], 'mary obrien smith jr')
        self.assertEqual((p['first'], p['last']), ('mary', 'smith'))
        self.assertEqual(N.parse_name('Cher')['last'], '')
        self.assertEqual(N.parse_name('José Núñez')['tokens'], ['jose', 'nunez'])

    def test_names_ts_rules(self):
        self.assertEqual(N.candidate_pair_rule('Candace Purchase', 'Candice Purchase'), 'last_and_first_similar')
        self.assertEqual(N.candidate_pair_rule('J. Smith', 'John Smith'), 'last_and_first_similar')
        self.assertEqual(N.candidate_pair_rule('Johnny Smith', 'John Smithe'), 'first_and_last_similar')
        self.assertEqual(N.candidate_pair_rule('Smith John', 'John Smith'), 'swapped')
        self.assertIsNone(N.candidate_pair_rule('Cher', 'Cher Smith'))
        self.assertIsNone(N.candidate_pair_rule('Mary Jones', 'John Smith'))

    def test_jaro_winkler_reference_values(self):
        self.assertAlmostEqual(N.jaro_winkler('martha', 'marhta'), 0.9611, places=4)
        self.assertAlmostEqual(N.jaro_winkler('dwayne', 'duane'), 0.84, places=2)
        self.assertEqual(N.jaro_winkler('', ''), 0.0)

    def test_cross_family_fixes_roberta_and_bob(self):
        # PLAN §4: names.ts alone never pairs these; the cross-family rule does.
        self.assertIsNone(N.candidate_pair_rule('Roberta Smith', 'Bob Smith'))
        self.assertEqual(N.name_rule('Roberta Smith', 'Bob Smith'), 'cross_family')
        self.assertTrue(N.cross_family('bobbie', 'bobby'))
        self.assertFalse(N.cross_family('mary', 'john'))
        self.assertFalse(N.cross_family('al', 'ed'))

    def test_stem(self):
        self.assertEqual(N.stem('bobbie'), 'bob')
        self.assertEqual(N.stem('bobby'), 'bob')
        self.assertEqual(N.stem('amy'), 'amy')   # a stem shorter than 3 keeps the form

    def test_first_compatible(self):
        self.assertEqual(N.first_compatible('lee', 'lee'), 'same')
        self.assertIsNotNone(N.first_compatible('bill', 'william'))
        self.assertIsNone(N.first_compatible('mary', 'john'))
        self.assertIsNone(N.first_compatible('', 'john'))


class NameStatus(unittest.TestCase):
    def test_status(self):
        self.assertEqual(B.name_status('Mary Smith'), 'full')
        self.assertEqual(B.name_status('Dr. Mary'), 'first')
        self.assertEqual(B.name_status(''), 'none')
        self.assertEqual(B.name_status(None), 'none')
        self.assertEqual(B.name_status('null'), 'none')
        self.assertEqual(B.name_status('Unknown'), 'none')


class DuplicateRule(unittest.TestCase):
    def test_constants_are_the_studys(self):
        self.assertEqual((B.DUP_SKIP_WORDS, B.DUP_MIN_BLOCK, B.DUP_COVERAGE_MIN, B.DUP_LONG_RUN_MIN, B.DUP_NGRAM),
                         (500, 5, 0.27, 50, 8))

    def test_tokenizer_matches_study_fixtures(self):
        for c in FX['tokens']:
            self.assertEqual(B.dup_tokens(c['text']), c['tokens'], c['text'])

    def test_rule_matches_study_fixtures(self):
        self.assertEqual(len(FX['rule']), 13)
        for c in FX['rule']:
            cov, longest, same = B.dup_check(c['text_a'], c['text_b'])
            self.assertAlmostEqual(cov, c['coverage'], places=9, msg=c['name'])
            self.assertEqual(longest, c['longest'], c['name'])
            self.assertEqual(same, c['same'], c['name'])

    def test_prefilter_is_lossless_on_fixtures(self):
        # every fixture pair the rule calls same must pass the pre-filter
        for c in FX['rule']:
            a = np.array(B.dup_tokens(c['text_a'])[B.DUP_SKIP_WORDS:] or ['x'], dtype=object)
            b = np.array(B.dup_tokens(c['text_b'])[B.DUP_SKIP_WORDS:] or ['y'], dtype=object)
            grams = lambda t: np.array([hash(tuple(t[i:i + B.DUP_NGRAM])) for i in range(max(0, len(t) - B.DUP_NGRAM + 1))])
            run = B.longest_hit_run(grams(list(a)), grams(list(b))) if len(a) >= 8 and len(b) >= 8 else 0
            if c['same']:
                self.assertGreaterEqual(run, B.DUP_LONG_RUN_MIN - B.DUP_NGRAM + 1, c['name'])

    def test_coverage_bound_never_below_the_rule(self):
        # the second pre-filter may only drop pairs that cannot reach 27% coverage
        import random
        rnd = random.Random(1)
        cases = [(B.dup_tokens(c['text_a'])[B.DUP_SKIP_WORDS:], B.dup_tokens(c['text_b'])[B.DUP_SKIP_WORDS:])
                 for c in FX['rule']]
        for _ in range(200):
            a = [rnd.randint(0, 30) for _ in range(rnd.randint(0, 300))]
            b = [rnd.randint(0, 30) for _ in range(rnd.randint(0, 300))]
            if len(a) > 60 and rnd.random() < 0.5:
                b = b + a[10:70] + b
            cases.append((a, b))
        for a, b in cases:
            vocab = {}
            ia = np.array([vocab.setdefault(t, len(vocab)) for t in a], dtype=np.int64)
            ib = np.array([vocab.setdefault(t, len(vocab)) for t in b], dtype=np.int64)
            s_, l_ = (ia, ib) if len(ia) <= len(ib) else (ib, ia)
            bound = B.coverage_upper_bound(B.ngram_hashes(s_, 5), B.ngram_hashes(l_, 5), len(s_))
            self.assertGreaterEqual(bound + 1e-12, B.dup_align(list(a), list(b))[0])

    def test_longest_hit_run(self):
        self.assertEqual(B.longest_hit_run(np.array([1, 2, 3, 9, 4]), np.array([1, 2, 3, 4])), 3)
        self.assertEqual(B.longest_hit_run(np.array([7, 8]), np.array([1])), 0)


class Pairs(unittest.TestCase):
    def test_undirected_and_sources_merge(self):
        p = B.Pairs()
        p.add('b', 'a', 'tfidf', rank=3)
        p.add('a', 'b', 'name', rules=['x'])
        p.add('a', 'a', 'name')
        self.assertEqual(list(p.rows), [('a', 'b')])
        self.assertEqual(p.rows[('a', 'b')]['sources'], {'tfidf', 'name'})


class Recall(unittest.TestCase):
    def test_recall_and_split_counts(self):
        ids = ['v1', 'v2', 'v3', 'v4']
        person = {'v1': 'p:1', 'v2': 'p:1', 'v3': 'p:2', 'v4': 'p:2'}
        meta = {v: {'channelName': 'c1' if v in ('v1', 'v3') else 'c2'} for v in ids}
        status = {v: 'full' for v in ids}
        nb = [[1], [0], [0], [0]]                 # v3 and v4 never list each other
        r = B.recall(nb, ids, person, meta, status)
        self.assertEqual(r['any_channel']['k5']['all']['k'], 2)
        self.assertEqual(r['any_channel']['k5']['all']['n'], 4)
        self.assertEqual(r['persons_split_by_k']['k5'], {'persons_2plus': 2, 'persons_split': 1,
                                                         'extra_persons_if_split': 1})


if __name__ == '__main__':
    unittest.main()
