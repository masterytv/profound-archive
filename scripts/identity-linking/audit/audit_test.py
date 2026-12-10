"""Unit tests for the audit helpers. Run: python3 -m unittest discover -s scripts/identity-linking/audit -p "*_test.py" """
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import item_id, rank, seeded_sample, weighted_rate, wilson, wrap  # noqa: E402
from score import agreement, classify, norm_name  # noqa: E402


class Wilson(unittest.TestCase):
    def test_bounds_match_the_plan(self):
        # PLAN.md §3 and §9 quote these upper bounds.
        self.assertAlmostEqual(wilson(0, 60)['hi'], 0.060, places=3)
        self.assertAlmostEqual(wilson(0, 40)['hi'], 0.088, places=3)
        self.assertAlmostEqual(wilson(3, 150)['hi'], 0.057, places=3)
        self.assertAlmostEqual(wilson(1, 50)['hi'], 0.105, places=3)
        self.assertIsNone(wilson(0, 0))

    def test_weighted_rate_single_stratum_equals_plain(self):
        w = weighted_rate([(1000, 2, 50)])
        self.assertAlmostEqual(w['p'], 0.04)
        self.assertAlmostEqual(w['n_eff'], 50)

    def test_kish_n_eff_drops_with_unequal_weights(self):
        w = weighted_rate([(4237, 0, 60), (84, 0, 40), (13, 0, 13)])
        self.assertLess(w['n_eff'], 113)
        self.assertGreater(w['n_eff'], 55)


class Sampling(unittest.TestCase):
    def test_seeded_and_stable(self):
        ids = [f'v{i}' for i in range(500)]
        a = seeded_sample('s', ids, 10)
        self.assertEqual(a, seeded_sample('s', list(reversed(ids)), 10))
        self.assertNotEqual(a, seeded_sample('t', ids, 10))
        self.assertEqual(len(set(a)), 10)
        self.assertEqual(rank('s', 'x'), rank('s', 'x'))

    def test_item_id_hides_the_unit(self):
        i = item_id('abc123|profile:7')
        self.assertTrue(i.startswith('i') and len(i) == 9)

    def test_wrap_keeps_words(self):
        text = 'word ' * 100
        self.assertEqual(wrap(text, 20).split(), text.split())
        self.assertTrue(all(len(l) <= 20 for l in wrap(text, 20).splitlines()))


class Classify(unittest.TestCase):
    def test_wrong_person_types(self):
        self.assertTrue(classify('A', {'q1': 'one', 'q2': 'no'})['W1'])
        self.assertTrue(classify('B', {'q1': 'one', 'q2': 'no'})['W6'])
        self.assertTrue(classify('A', {'q1': 'retelling', 'q2': 'yes'})['wrong'])
        self.assertFalse(classify('A', {'q1': 'one', 'q2': 'yes', 'q3': 'same_nde'})['wrong'])

    def test_conflict_and_two_speakers_are_not_wrong_links_by_themselves(self):
        f = classify('A', {'q1': 'two_plus', 'q2': 'yes', 'q3': 'conflicts'})
        self.assertTrue(f['W3'] and f['W4'])
        self.assertFalse(f['wrong'])

    def test_unresolved(self):
        self.assertTrue(classify('A', {'q1': 'one', 'q2': 'cant_tell'})['unresolved'])
        self.assertTrue(classify('E', {'q5': 'cant_tell'})['unresolved'])
        self.assertTrue(classify('E', {'q5': 'no'})['W7'])

    def test_names(self):
        self.assertEqual(norm_name('Dr. Mary-Jo O\'Neil'), 'mary-jo oneil')


class Agreement(unittest.TestCase):
    def test_perfect_and_rare_errors(self):
        a = agreement([(False, False)] * 38 + [(True, True)])
        self.assertEqual(a['agreement'], 1.0)
        self.assertEqual(a['kappa'], 1.0)
        b = agreement([(False, False)] * 38 + [(True, False)])
        self.assertEqual(b['positive_agreement'], 0.0)
        self.assertGreater(b['ac1'], 0.9)  # AC1 stays high when errors are rare; kappa does not


if __name__ == '__main__':
    unittest.main()
