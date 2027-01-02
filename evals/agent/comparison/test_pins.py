"""Tests of the run manifest and of what the runner does with it: no model, no Docker, no network.

Every text, id, version and path is made up. The client is a stand-in script that answers `--version`.

From `evals/`: `python3.13 -B -m unittest agent.comparison.test_pins`
"""
import contextlib, io, json, sys, unittest

from agent import client
from agent.comparison import arms, count, pins, run, score, seeded, situations, test_arms
from agent.comparison.test_arms import LONG, SHORT
from agent.comparison.test_run import Case, SANDBOX, fake_client, fake_project, stream


def never(*a, **k):
    raise AssertionError('the model was started')


class Manifest(Case):
    def test_it_holds_what_every_session_must_share(self):
        m = json.loads(self.pins.read_text())
        self.assertEqual(m['commit'], self.commit)
        self.assertEqual(m['texts'], dict(today=dict(bytes=len(LONG), sha256=arms.sha256(LONG.encode())),
                                          short=dict(bytes=len(SHORT), sha256=arms.sha256(SHORT.encode()))))
        self.assertEqual(m['short_source_sha256'], arms.TEXTS['v3'].source_sha256)
        self.assertEqual(m['short_text'], 'v3')
        self.assertEqual([x['command'] for x in m['hooks_left_out']], ['$CLAUDE_PROJECT_DIR/scripts/ensure-compiled.ts'])
        self.assertEqual(sorted(m['scoped_rules']), sorted(arms.SCOPED))
        rule = m['scoped_rules']['code-style']
        self.assertEqual((rule['globs'], rule['scope_from']), (['**/*.ts', '**/*.tsx', '**/*.js'], arms.PROPOSED))
        self.assertEqual(sorted(rule['files']), ['.claude/rules/code-style.md', '.minsky/rules/code-style.mdc'])
        self.assertEqual(m['differing_paths'], arms.allowed_difference())
        self.assertEqual(m['client'], dict(path=str(self.client), version='9.9.9 (Made Up)'))
        self.assertEqual((m['model'], m['effort'], m['hooks'], m['max_turns']), (self.MODEL, self.EFFORT, 'on', 50))
        self.assertEqual(json.loads(self.pins_off.read_text())['hooks'], 'off by request')
        self.assertNotEqual(self.pins_sha256, self.pins_off_sha256)
        self.assertEqual(m['scorer_sha256'], score.scorer_sha256())
        self.assertEqual(m['runner_sha256'], pins.sha256_file(pins.HERE / 'run.py'))
        self.assertEqual(sorted(m['runner_files']), sorted(pins.RUNNER_FILES))
        self.assertEqual(m['skills'], dict(today=['s'], short=['s']))
        self.assertEqual(m['opening_note'], situations.OPENING_NOTE)

    def test_the_hash_the_records_carry_is_the_one_the_counting_code_computes(self):
        self.assertEqual(self.pins_sha256, count.sha256_file(self.pins))
        self.assertEqual(pins.load(self.pins)[1], self.pins_sha256)

    def test_an_unchanged_state_has_no_problems(self):
        m, _ = pins.load(self.pins)
        self.assertEqual(pins.problems(m, self.short, self.MODEL, self.EFFORT), [])

    def test_a_dirty_tree_is_refused_and_an_untracked_file_under_a_staged_folder_is_dirty(self):
        (self.checkout / '.claude/skills/new').mkdir()
        (self.checkout / '.claude/skills/new/SKILL.md').write_text('made-up untracked skill')
        with self.assertRaises(client.HarnessInvalid) as caught:
            pins.build(self.short, self.client, self.MODEL, self.EFFORT)
        self.assertIn('.claude/skills/new/SKILL.md', str(caught.exception))

    def test_a_client_must_be_given_by_an_absolute_path_that_exists(self):
        for path in ('claude', str(self.tmp / 'no-such-client')):
            with self.assertRaises(client.HarnessInvalid):
                pins.build(self.short, path, self.MODEL, self.EFFORT)

    def test_a_prebuilt_shim_is_refused(self):
        (self.checkout / 'dist').mkdir()
        (self.checkout / 'dist/mcp-shim.js').write_text('made-up old build')
        with self.assertRaises(client.HarnessInvalid) as caught:
            pins.build(self.short, self.client, self.MODEL, self.EFFORT)
        self.assertIn('dist/mcp-shim.js', str(caught.exception))

    def test_a_file_that_is_no_manifest_is_refused(self):
        for body in ('not json', '[]', '{"commit": "x"}'):
            (self.tmp / 'odd.json').write_text(body)
            with self.assertRaises(client.HarnessInvalid):
                pins.load(self.tmp / 'odd.json')
        with self.assertRaises(client.HarnessInvalid):
            pins.load(None)

    def test_a_manifest_of_another_listed_text_names_it_and_takes_only_its_file(self):
        second = test_arms.other_text(self, self.tmp)
        out = self.tmp / 'ask-pins.json'
        argv = ['--text', 'v2-ask-line', '--client', str(self.client), '--model', self.MODEL, '--effort', self.EFFORT, '--out', str(out)]
        with self.assertRaises(client.HarnessInvalid):
            pins.main(['--short-source', str(self.short), *argv])
        with contextlib.redirect_stdout(io.StringIO()):
            pins.main(['--short-source', str(second), *argv])
        m, _ = pins.load(out)
        self.assertEqual((m['short_text'], m['texts']['short']['sha256']), ('v2-ask-line', arms.sha256(b'Another made-up text.\n')))
        self.assertEqual(pins.problems(m, second, self.MODEL, self.EFFORT), [])
        self.assertTrue(pins.problems(m, self.short, self.MODEL, self.EFFORT))
        self.assertTrue(pins.problems(dict(m, short_text='v9'), second, self.MODEL, self.EFFORT))

    def test_the_command_writes_the_manifest_and_does_not_replace_one(self):
        out = self.tmp / 'new-pins.json'
        argv = ['--short-source', str(self.short), '--client', str(self.client), '--model', self.MODEL,
                '--effort', self.EFFORT, '--out', str(out)]
        with contextlib.redirect_stdout(io.StringIO()) as printed:
            pins.main(argv)
        self.assertEqual(out.read_text(), self.pins.read_text())
        self.assertIn(f'pins_sha256 {self.pins_sha256}', printed.getvalue())
        with self.assertRaises(client.HarnessInvalid):
            pins.main(argv)


class NoModel(Case):
    """A session whose checkout, text, client, model or effort differs from the manifest starts no model."""

    def refused(self, name, **kw):
        with self.assertRaises(client.HarnessInvalid) as caught:
            run.session('today', self.short, kw.pop('model', self.MODEL), self.tmp / name, project=fake_project,
                        minsky=self.minsky, sandbox=SANDBOX, launch=never, **kw)
        self.assertIn('differs from the manifest, no model is started', str(caught.exception))
        self.assertFalse((self.tmp / name).exists())
        return str(caught.exception)

    def test_a_moved_head(self):
        (self.checkout / 'notes.txt').write_text('made up')
        test_arms.commit(self.checkout)
        self.assertIn('commit: the manifest has', self.refused('moved'))

    def test_another_always_loaded_text(self):
        m = json.loads(self.pins.read_text())
        m['texts']['today']['sha256'] = '0' * 64
        other = self.tmp / 'other-pins.json'
        pins.write(other, m)
        self.assertIn('texts: the manifest has', self.refused('text', manifest=other))

    def test_another_client_version(self):
        fake_client(self.client, '9.9.10 (Made Up)')
        self.assertIn('client: the manifest has', self.refused('client-version'))

    def test_an_untracked_file_under_a_staged_folder(self):
        (self.checkout / '.minsky/rules/stray.mdc').write_text('made-up untracked rule')
        self.assertIn('.minsky/rules/stray.mdc', self.refused('untracked'))

    def test_another_model_or_effort(self):
        self.assertIn('model: the manifest has', self.refused('model', model='claude-made-up-10'))
        self.assertIn('effort: the manifest has', self.refused('effort', effort='low'))

    def test_a_session_without_hooks_or_with_another_turn_limit_under_a_manifest_that_says_otherwise(self):
        self.assertIn('hooks: the manifest has "on"', self.refused('no-hooks', hooks=False, manifest=self.pins))
        self.assertIn('hooks: the manifest has "off by request"', self.refused('hooks', manifest=self.pins_off))
        self.assertIn('max_turns: the manifest has 50', self.refused('turns', max_turns=20))

    def test_a_changed_scorer_or_runner(self):
        m = json.loads(self.pins.read_text())
        m['scorer_sha256'] = '0' * 64
        other = self.tmp / 'other-pins.json'
        pins.write(other, m)
        self.assertIn('scorer_sha256: the manifest has', self.refused('scorer', manifest=other))

    def test_a_manifest_that_names_no_text_and_a_session_asked_for_another_one(self):
        m = json.loads(self.pins.read_text())
        del m['short_text']
        other = self.tmp / 'other-pins.json'
        pins.write(other, m)
        self.assertIn('None is not a listed short text', self.refused('unnamed', manifest=other))
        with self.assertRaises(client.HarnessInvalid) as caught:
            run.session('today', self.short, self.MODEL, self.tmp / 'other-name', project=fake_project, minsky=self.minsky,
                        sandbox=SANDBOX, launch=never, text='v1')
        self.assertIn("the manifest's is 'v3'", str(caught.exception))
        self.assertFalse((self.tmp / 'other-name').exists())

    def test_no_manifest_at_all(self):
        with self.assertRaises(client.HarnessInvalid) as caught:
            run.session('today', self.short, self.MODEL, self.tmp / 'bare', project=fake_project, minsky=self.minsky,
                        sandbox=SANDBOX, launch=never, manifest=None)
        self.assertIn('--pins', str(caught.exception))

    def test_the_command_needs_the_pins_the_effort_and_the_slot(self):
        argv = ['--arm', 'today', '--model', self.MODEL, '--root', str(self.tmp / 'bare')]
        for flags in ([], ['--pins', str(self.pins)], ['--pins', str(self.pins), '--effort', self.EFFORT]):  # no --slot
            with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as caught:
                run.main(argv + flags, project=fake_project, minsky=self.minsky, sandbox=SANDBOX, launch=never)
            self.assertEqual(caught.exception.code, 2)


class Records(Case):
    def session(self, launch, name='counted', **kw):
        price = self.tmp / 'price.py'
        price.write_text('print(\'{"allowances": []}\')')
        return run.session('today', self.short, self.MODEL, self.tmp / name, project=fake_project, minsky=self.minsky,
                           sandbox=SANDBOX, launch=launch, hooks=False, cost_command=[sys.executable, str(price)], **kw)

    def test_every_record_carries_the_pins_the_effort_the_slot_and_the_path(self):
        got = self.session(lambda *a: (2.0, stream()), slot=4)
        saved = json.loads((self.tmp / 'counted' / 'record.json').read_text())
        for record in (got, saved):
            self.assertEqual((record['pins_sha256'], record['effort'], record['slot'], record['identity_via']),
                             (self.pins_off_sha256, self.EFFORT, 4, 'stub'))
            self.assertEqual((record['pins_problems'], record['max_turns'], record['harness']['hooks']), ([], 50, 'off by request'))
            self.assertEqual(record['harness']['valid'], True)
            self.assertEqual((record['short_text'], [x['command'] for x in record['hooks_left_out']]),
                             ('v3', ['$CLAUDE_PROJECT_DIR/scripts/ensure-compiled.ts']))

    def test_a_record_of_a_client_that_died_carries_them_too(self):
        def died(*a):
            raise RuntimeError('Process failed')

        got = self.session(died)
        self.assertEqual((got['pins_sha256'], got['effort'], got['slot'], got['harness']['valid']),
                         (self.pins_off_sha256, self.EFFORT, 1, False))

    def test_a_client_of_another_version_in_the_stream_makes_the_session_not_valid(self):
        events = stream()
        events[0] = dict(events[0], claude_code_version='9.9.8')
        got = self.session(lambda *a: (2.0, events))
        self.assertEqual(got['harness']['valid'], False)
        self.assertIn('the client that ran is 9.9.8, the manifest has 9.9.9', got['harness']['why'])
        self.assertEqual(got['pins_problems'], ['the client that ran is 9.9.8, the manifest has 9.9.9'])

    def test_a_stream_that_names_no_client_version_is_not_valid(self):
        events = stream()
        events[0] = {k: v for k, v in events[0].items() if k != 'claude_code_version'}
        got = self.session(lambda *a: (2.0, events))
        self.assertIn('does not name the client version', got['harness']['why'])

    def test_a_head_that_moved_while_the_session_ran_makes_it_not_valid(self):
        def launch(opts, d, env, base, prompt):
            (self.checkout / 'notes.txt').write_text('made up')
            test_arms.commit(self.checkout)
            return 2.0, stream()

        got = self.session(launch)
        self.assertEqual(got['harness']['valid'], False)
        self.assertIn("the checkout's head is no longer", got['harness']['why'])

    def test_a_text_that_is_not_the_manifests_makes_it_not_valid(self):
        m, _ = pins.load(self.pins)
        record = dict(arm='today', text=dict(bytes=1, sha256='0' * 64), client_version='9.9.9')
        self.assertEqual(len(pins.after(m, record)), 1)
        self.assertEqual(pins.after(m, dict(record, text=m['texts']['today'])), [])

    def test_the_records_hash_is_the_counting_codes_hash_of_its_manifest_and_of_no_other(self):
        got = self.session(lambda *a: (2.0, stream()))
        self.assertEqual(got['pins_sha256'], count.sha256_file(self.pins_off))
        other = self.tmp / 'other-pins.json'
        pins.write(other, dict(json.loads(self.pins.read_text()), effort='low'))
        self.assertNotEqual(got['pins_sha256'], count.sha256_file(other))


def load_tests(loader, tests, pattern):
    return seeded(tests)
