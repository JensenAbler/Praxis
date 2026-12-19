import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location('components', Path(__file__).parents[1] / 'scripts/release-components.py')
components = importlib.util.module_from_spec(spec)
spec.loader.exec_module(components)


class ComponentsTest(unittest.TestCase):
    def setUp(self):
        self.report = dict(processes={'coding': 'matches', 'broker': 'matches'},
                           installedHelpers={'deploy': 'matches'}, policyDrift={'count': 0},
                           appCommit='1' * 40, workspaceMatchesApp=True,
                           controlReview={'count': 0}, candidateDiffersFromControl={'count': 0})

    def test_same_app_with_stale_installed_helper_is_incomplete(self):
        self.assertEqual(components.verdict(self.report, '1' * 40), 'checked_components_match')
        self.report['installedHelpers']['deploy'] = 'different_or_missing'
        self.assertEqual(components.verdict(self.report, '1' * 40), 'installation_unconfirmed')

    def test_unobserved_service_and_policy_drift_are_not_success(self):
        self.report['processes']['broker'] = 'unknown'
        self.assertEqual(components.verdict(self.report, None), 'installation_unconfirmed')
        self.report['processes']['broker'] = 'matches'
        self.report['policyDrift']['count'] = 1
        self.assertEqual(components.verdict(self.report, '1' * 40), 'installation_unconfirmed')

    def test_mismatched_tree_or_commit(self):
        self.assertEqual(components.verdict(self.report, '2' * 40), 'app_mismatch')
        self.report['workspaceMatchesApp'] = False
        self.assertEqual(components.verdict(self.report, '1' * 40), 'app_mismatch')

    def test_existing_control_delta_is_distinct_from_new_app_work(self):
        graph = {'broker': ({'broker.js'}, {'broker.js'}, {'broker.js'})}
        self.report.update(components.classify({'broker.js': 2, 'app.js': 3}, {'broker.js': 2},
                                              {'broker.js': 1}, graph, set()))
        self.assertEqual(self.report['existingControlDifferences']['paths'], ['broker.js'])
        self.assertEqual(components.verdict(self.report, None), 'no_new_control_changes_detected')
        self.assertEqual(components.verdict(self.report, '1' * 40), 'app_matches_control_differs')

    def test_changed_helper_and_added_and_removed_imports_surface_together(self):
        graph = {'gateway': ({'old.js'}, {'old.js'}, {'new.js'})}
        old = {'old.js': 1, 'new.js': 1, 'helper.py': 1}
        self.report.update(components.classify({**old, 'helper.py': 2}, old, old, graph, {'helper.py'}))
        self.assertEqual(self.report['controlReview']['paths'], ['helper.py', 'new.js', 'old.js'])
        self.assertEqual(components.verdict(self.report, None), 'review_control_changes')

    def test_paths_bounded_even_for_a_large_update(self):
        paths = components.summary({str(i) for i in range(60)})
        self.assertEqual(paths['count'], 60)
        self.assertEqual(len(paths['paths']), 12)


if __name__ == '__main__':
    unittest.main()
