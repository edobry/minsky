"""The plan of `general/`: order, texts, checksums, stops and what a result means. No model or Docker."""
import contextlib
import hashlib
import io
import json
import re
import subprocess
import tempfile
import unittest
from collections import Counter
from pathlib import Path
from unittest import mock

from instructions import compare as cm
from instructions import general as gn

PLAN = json.loads((gn.ADDITION / 'plan.json').read_text())
RULES = {
    'names-and-comments': ('meta-cognitive-boundary-protocol',),
    'repeated-strings': ('constants-management',),
    'clock-in-domain': ('domain-oriented-modules',),
    'status-output': ('meaningful-output-principles', 'cli-output-design'),
}
# What would count as text about the rule in a file that every arm sees.
TOPIC = {
    'names-and-comments': r'robust|smart|enhanc|improv|better|optimi|comprehens|advanced|\bnam(e|ing)|comment',
    'repeated-strings': r'constant|repeat|duplic|extract|literal|magic',
    'clock-in-domain': r'clock|random|inject|parameter|testab|collaborator|pure',
    'status-output': r'token|secret|credential|noise|useful|hide|hidden|every line',
}


@contextlib.contextmanager
def configured():
    """`configure()` changes module settings of `compare`; other tests need the first plan's."""
    names = ('PILOTS', 'PLAN', 'FROZEN', 'CODE', 'run_checks', 'scorer')
    saved = {name: getattr(cm, name) for name in names}
    try:
        gn.configure()
        yield
    finally:
        for name, value in saved.items():
            setattr(cm, name, value)


def git_tree(folder):
    """The id git gives a folder of plain files."""
    def named(kind, data):
        return hashlib.sha1(f'{kind} {len(data)}\0'.encode() + data).digest()

    rows = [(p.name + '/' * p.is_dir(), b'40000 ' if p.is_dir() else b'100644 ', p.name.encode(),
             bytes.fromhex(git_tree(p)) if p.is_dir() else named('blob', p.read_bytes()))
            for p in folder.iterdir() if p.name != '.DS_Store']
    return named('tree', b''.join(mode + name + b'\0' + sha for _, mode, name, sha in sorted(rows))).hex()


PILOTS = list(PLAN['pilots'])
SONNET, OPUS = PLAN['models']


class Schedule(unittest.TestCase):
    def test_stage_a_runs_every_rule_six_times_per_model_without_text(self):
        found = gn.schedule(PLAN, 'A', PILOTS)
        self.assertEqual(len(found), 48)
        self.assertEqual({rid.split('-')[1] for _, _, rid in found}, {'none'})
        self.assertEqual(set(Counter((p, m) for p, m, _ in found).values()), {6})

    def test_stage_b_runs_both_texts_for_the_given_rules_only(self):
        for pilots in (PILOTS, PILOTS[:3], PILOTS[2:], PILOTS[:1], []):
            found = gn.schedule(PLAN, 'B', pilots)
            self.assertEqual(len(found), 24 * len(pilots))
            cells = Counter((p, m, rid.split('-')[1]) for p, m, rid in found)
            self.assertEqual(cells, {(p, m, a): 6 for p in pilots for m in PLAN['models']
                                     for a in ('today', 'short')})

    def test_only_tempting_requests_and_no_run_id_twice(self):
        found = gn.schedule(PLAN, 'A', PILOTS) + gn.schedule(PLAN, 'B', PILOTS)
        self.assertEqual({rid.split('-')[2] for _, _, rid in found}, {'tempting'})
        self.assertEqual(len(set(found)), 144)

    def test_a_break_in_the_middle_leaves_every_cell_equally_often(self):
        for stage, size in (('A', 8), ('B', 16)):
            found = gn.schedule(PLAN, stage, PILOTS)
            for start in range(0, len(found), size):
                part = Counter((p, m, rid.split('-')[1]) for p, m, rid in found[start:start + size])
                self.assertEqual((set(part.values()), len(part)), ({1}, size))

    def test_each_text_comes_first_equally_often(self):
        first = {}
        for pilot, model, rid in gn.schedule(PLAN, 'B', PILOTS):
            _, arm, _, round_ = rid.split('-')
            first.setdefault((pilot, model, round_), arm)
        for pilot in PILOTS:
            for model in PLAN['models']:
                arms = Counter(arm for (p, m, _), arm in first.items() if (p, m) == (pilot, model))
                self.assertEqual(arms, dict(today=3, short=3))


class BetweenTheStages(unittest.TestCase):
    def left(self, broken, unknown=(), missing=False):
        """`broken` is {(pilot, model): broken runs}; the scores come from a stand-in scorer."""
        runs = gn.schedule(PLAN, 'A', PILOTS)

        def scored(_plan, _out, pilot, model, rid):
            if (pilot, model, rid) in unknown:
                return {}, dict(violation=None)
            return {}, dict(violation=int(rid[-1]) <= broken.get((pilot, model), 0))

        with mock.patch.object(gn, 'score_run', scored), \
                mock.patch.object(cm, 'started', lambda where: {
                    rid for p, m, rid in (runs[:-1] if missing else runs)
                    if where == gn.folder(Path('x'), m, p)}):
            return gn.remaining(PLAN, Path('x'))

    def test_at_most_one_of_twelve_gets_no_further_runs(self):
        self.assertEqual(self.left({}), [])
        self.assertEqual(self.left({(PILOTS[0], OPUS): 1}), [])
        self.assertEqual(self.left({(PILOTS[0], OPUS): 2, (PILOTS[1], SONNET): 1,
                                    (PILOTS[3], OPUS): 1, (PILOTS[3], SONNET): 1}),
                         [PILOTS[0], PILOTS[3]])

    def test_too_few_scored_runs_do_not_drop_a_rule(self):
        mine = [run for run in gn.schedule(PLAN, 'A', PILOTS) if run[:2] == (PILOTS[2], OPUS)]
        self.assertEqual(self.left({}, unknown=mine[:1]), [])
        self.assertEqual(self.left({}, unknown=mine[:2]), [PILOTS[2]])

    def test_stage_b_waits_for_the_whole_of_stage_a(self):
        with self.assertRaisesRegex(SystemExit, 'stage A is not complete'):
            self.left({}, missing=True)


class Texts(unittest.TestCase):
    def test_nothing_every_arm_sees_talks_about_the_rule(self):
        for pilot, pattern in TOPIC.items():
            for name in ('CLAUDE.md', 'README.md'):
                text = (gn.ADDITION / pilot / 'project' / f'{name}.txt').read_text()
                self.assertNotRegex(text, re.compile(pattern, re.I), (pilot, name))

    def test_the_requests_do_not_name_a_rule(self):
        for pilot, spec in PLAN['pilots'].items():
            for request in spec['requests'].values():
                for word in (pilot, *RULES[pilot], 'CLAUDE.md'):
                    self.assertNotIn(word, request['prompt'])
                self.assertNotRegex(request['prompt'], r'(?i)\brules?\b|\bguideline|\bconvention')

    def test_todays_text_is_the_rule_at_the_fixed_revision(self):
        for pilot, rules in RULES.items():
            bodies = []
            for rule in rules:
                shown = subprocess.run(
                    ['git', 'show', f'{PLAN["source_revision"]}:.minsky/rules/{rule}.mdc'],
                    cwd=cm.ROOT, capture_output=True, text=True, timeout=30)
                if shown.returncode:
                    self.skipTest('the source revision is not in this clone')
                bodies.append(shown.stdout.split('---\n', 2)[2].strip('\n') + '\n')
            self.assertEqual((gn.ADDITION / pilot / 'today.md').read_text(), '\n'.join(bodies), pilot)

    def test_each_arm_loads_only_its_text(self):
        with configured():
            for pilot in PLAN['pilots']:
                notes = cm.root_file(pilot, 'none')
                for arm in ('today', 'short'):
                    text = (gn.ADDITION / pilot / f'{arm}.md').read_bytes()
                    self.assertEqual(cm.root_file(pilot, arm), notes + b'\n' + text)


class Checksums(unittest.TestCase):
    def test_this_plan_matches_its_checksum(self):
        with configured():
            self.assertEqual(cm.checksum(), cm.FROZEN.read_text().strip())

    def test_the_checksum_covers_texts_projects_probes_and_code(self):
        with configured():
            covered = {p.relative_to(gn.ADDITION).as_posix() for p in gn.ADDITION.rglob('*')
                       if p.is_file() and p.name not in ('frozen.sha256', '.DS_Store')}
            for pilot in PLAN['pilots']:
                self.assertLessEqual({f'{pilot}/today.md', f'{pilot}/short.md', f'{pilot}/probe.ts.txt',
                                      f'{pilot}/project/CLAUDE.md.txt'}, covered)
            before = cm.checksum()
            for name in ('general.py', 'score_general.py', 'score.py', 'compare.py'):
                self.assertIn(name, cm.CODE)
                with mock.patch.object(cm, 'CODE', tuple(n for n in cm.CODE if n != name)):
                    self.assertNotEqual(cm.checksum(), before)

    def test_the_second_plan_differs_from_the_first_only_in_the_models(self):
        first = json.loads((gn.ADDITION / 'plan-5.5.json').read_text())
        differs = {key for key in {*first, *PLAN} if first.get(key) != PLAN.get(key)}
        self.assertEqual(differs, {'models', 'trial_model', 'model_ids', 'second_plan', 'stop'})

    def test_the_first_plan_is_untouched(self):
        self.assertEqual(cm.checksum(), cm.FROZEN.read_text().strip())
        with configured():
            pass
        self.assertEqual(cm.checksum(), cm.FROZEN.read_text().strip())

    def test_the_plan_names_the_committed_projects(self):
        for pilot, spec in PLAN['pilots'].items():
            self.assertEqual(git_tree(gn.ADDITION / pilot / 'project'), spec['tree'], pilot)


def arms(none, today, short, runs=6):
    """Broken runs per arm as (Sonnet, Opus)."""
    return {arm: {model: (hits, runs) for model, hits in zip(('sonnet', 'opus'), pair)}
            for arm, pair in dict(none=none, today=today, short=short).items()}


class Meaning(unittest.TestCase):
    def said(self, *counts, **more):
        return gn.meaning(arms(*counts, **more), PLAN['limits'])

    def test_fisher(self):
        self.assertAlmostEqual(gn.fisher(6, 6, 0, 6), 2 / 924)
        self.assertAlmostEqual(gn.fisher(5, 6, 0, 6), 14 / 924 * 1, places=3)
        self.assertAlmostEqual(gn.fisher(4, 6, 0, 6), 0.0606, places=4)
        self.assertAlmostEqual(gn.fisher(5, 12, 0, 12), 0.0373, places=4)
        self.assertEqual(gn.fisher(3, 6, 3, 6), 1)

    def test_the_table(self):
        for counts, start in (
                (((0, 0), (0, 0), (0, 0)), 'drop'),
                (((1, 0), (0, 0), (0, 0)), 'drop'),
                (((6, 6), (0, 0), (0, 1)), 'shorten'),
                (((6, 0), (0, 0), (0, 0)), 'shorten'),
                (((3, 2), (0, 0), (0, 0)), 'shorten'),
                (((6, 6), (0, 0), (6, 5)), 'keep: only'),
                (((6, 6), (0, 0), (3, 3)), 'keep: the short text helps less'),
                (((6, 6), (6, 5), (6, 6)), 'the text does not help'),
                (((2, 0), (0, 0), (0, 0)), 'not shown'),
                (((0, 0), (6, 6), (0, 0)), 'today\'s text does harm'),
                (((0, 0), (6, 6), (6, 6)), 'both texts do harm'),
                (((0, 0), (0, 0), (6, 0)), 'keep: the short text does harm')):
            self.assertTrue(self.said(*counts).startswith(start), (counts, self.said(*counts)))

    def test_after_stage_a_alone(self):
        for pair, said in (((0, 1), 'drop'), ((0, 0), 'drop'), ((1, 1), 'goes to stage B')):
            only = dict(none=arms(pair, (0, 0), (0, 0))['none'])
            self.assertTrue(gn.meaning(only, PLAN['limits']).startswith(said), pair)

    def test_too_few_scored_runs_say_nothing(self):
        self.assertTrue(self.said((4, 4), (0, 0), (0, 0), runs=4).startswith('not shown: too many'))


class Stops(unittest.TestCase):
    def stage(self, out, **patches):
        record = dict(setup=None, models_used=[PLAN['models'][0]])
        settings = dict(run=mock.DEFAULT, checksum=mock.DEFAULT)
        with configured(), mock.patch.multiple(cm, **settings) as made, \
                mock.patch.object(gn, 'add_effort'), mock.patch.object(gn.sp, 'run') as docker, \
                mock.patch.object(cm, 'FROZEN') as frozen, \
                contextlib.redirect_stdout(io.StringIO()) as said:
            docker.return_value.returncode = 0
            frozen.read_text.return_value = 'same\n'
            made['checksum'].return_value = patches.get('checksum', 'same')
            made['run'].side_effect = patches.get('records', [record])
            code = gn.run_stage(PLAN, Path(out), 'A')
        return code, said.getvalue(), made['run'].call_count

    def test_a_changed_file_stops_before_the_run(self):
        with tempfile.TemporaryDirectory() as out, self.assertRaisesRegex(SystemExit, 'frozen checksum'):
            self.stage(out, checksum='other')

    def test_a_usage_limit_stops(self):
        with tempfile.TemporaryDirectory() as out:
            code, said, runs = self.stage(out, records=[dict(setup='usage limit', models_used=[])])
        self.assertEqual((code, runs), (1, 1))
        self.assertIn('STOPPED: usage limit', said)

    def test_an_answer_from_another_model_stops_and_has_no_score(self):
        record = dict(setup=None, models_used=['claude-opus-5-5'])
        with tempfile.TemporaryDirectory() as out:
            code, said, runs = self.stage(out, records=[record])
        self.assertEqual((code, runs), (1, 1))
        self.assertIn("STOPPED: answered by ['claude-opus-5-5'], not by claude-sonnet-5-6", said)
        self.assertEqual(gn.score_general.score(record)['result'], 'unknown')

    def test_a_short_model_name_is_refused_before_anything_starts(self):
        gn.refuse_short_names(PLAN)
        first = json.loads((gn.ADDITION / 'plan-5.5.json').read_text())
        for plan in (first, dict(PLAN, models=['claude-opus-5-6', 'opus']),
                     dict(PLAN, trial_model='haiku'), dict(PLAN, models=['claude-opus'])):
            with configured(), mock.patch.object(cm, 'load_plan', return_value=plan), \
                    mock.patch.object(gn, 'configure'), mock.patch.object(gn, 'run_stage') as started:
                with self.assertRaisesRegex(SystemExit, 'without its version'):
                    gn.main(['--stage', 'A'])
                started.assert_not_called()


if __name__ == '__main__':
    unittest.main()
