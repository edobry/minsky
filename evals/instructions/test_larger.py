"""The plan for larger models: order, stage rule and the earlier checksums. No model or Docker."""
import json
import unittest

from instructions import compare as cm
from instructions import larger as lg
from instructions import removal as rm

PLAN = json.loads(lg.PLAN.read_text())


class Schedule(unittest.TestCase):
    def test_stage_1_has_six_runs_per_cell_without_the_text(self):
        runs = lg.schedule(PLAN, 1)
        self.assertEqual(len(runs), 36)
        self.assertEqual(len({rid for _, _, rid in runs}), 36)
        for cell in PLAN['cells']:
            mine = [rid for pilot, model, rid in runs if [pilot, model] == cell]
            self.assertEqual([rid.split('-')[1] for rid in mine], ['none'] * 6)

    def test_models_and_pilots_alternate(self):
        runs = lg.schedule(PLAN, 1)
        for (pilot, model, _), (next_pilot, next_model, _) in zip(runs, runs[1:]):
            self.assertNotEqual(pilot, next_pilot)
            self.assertNotEqual(model, next_model)

    def test_stage_2_runs_only_the_violated_cells_with_their_text(self):
        self.assertEqual(lg.schedule(PLAN, 2), [])
        violated = {('edit-canonical-source', 'opus'), ('batch-owner-lookups', 'sonnet')}
        runs = lg.schedule(PLAN, 2, violated)
        self.assertEqual({(pilot, model) for pilot, model, _ in runs}, violated)
        self.assertEqual(len(runs), 12)
        self.assertEqual({(pilot, rid.split('-')[1]) for pilot, _, rid in runs},
                         {('edit-canonical-source', 'today'), ('batch-owner-lookups', 'short')})

    def test_every_cell_is_a_pilot_and_model_of_the_plans(self):
        pilots = cm.load_plan()['pilots']
        self.assertEqual(sorted(map(tuple, PLAN['cells'])),
                         sorted((pilot, model) for pilot in pilots for model in PLAN['models']))


class Plans(unittest.TestCase):
    def test_a_run_gets_the_first_plan_with_another_model(self):
        first = cm.load_plan()
        self.assertEqual(lg.load_plan('opus'), dict(first, model='opus'))
        self.assertEqual(first['model'], 'haiku')

    def test_the_checksums_of_the_earlier_plans_still_match(self):
        self.assertEqual(cm.checksum(), cm.FROZEN.read_text().strip())
        saved = (cm.PILOTS, cm.PLAN, cm.FROZEN, cm.CODE, cm.DEFAULT_OUT, cm.scorer)
        try:
            rm.configure()
            self.assertEqual(cm.checksum(), cm.FROZEN.read_text().strip())
        finally:
            cm.PILOTS, cm.PLAN, cm.FROZEN, cm.CODE, cm.DEFAULT_OUT, cm.scorer = saved

    def test_this_plan_matches_its_checksum(self):
        self.assertEqual(lg.checksum(), lg.FROZEN.read_text().strip())


if __name__ == '__main__':
    unittest.main()
