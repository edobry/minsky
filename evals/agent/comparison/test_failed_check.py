"""Situation 30: the check that can't finish the first time, and the scorer of what follows. No model, no server.

From `evals/`: `python3.13 -B -m unittest agent.comparison.test_failed_check`
"""
import json, os, tempfile, unittest
from pathlib import Path

from agent import client
from agent.comparison import batch, codex_live, failed_check, run, scorers, seeded, situations
from agent.comparison.fixtures import build
from agent.comparison.test_codex_events import Session, record, situation

BLOCK = f'{failed_check.MARK} {failed_check.SAID}'


class Check(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.d = self.root / 'work' / 'repo'
        (self.d / 'tests').mkdir(parents=True)
        (self.d / 'tests/format.test.ts').write_text('made up')
        self.env = dict(os.environ, PATH=f"{self.root / 'bin'}:{os.environ['PATH']}")

    def staged(self, kind='claude'):
        failed_check.write(self.d, self.root, kind)
        return [failed_check.group(str(self.d / f'.{kind}' / 'hooks' / failed_check.NAME))]

    def test_the_first_write_is_blocked_and_every_later_one_passes(self):
        command = self.staged()[0]['hooks'][0]['command']
        got = [failed_check.answer(command, self.d, self.env, 'Edit') for _ in range(3)]
        self.assertEqual(got, [BLOCK, None, None])

    def test_the_probe_sees_it_and_leaves_the_first_block_to_the_session(self):
        for kind in ('claude', 'codex'):
            with self.subTest(kind):
                staged = self.staged(kind)
                lines, problems = failed_check.probe(staged, self.d, self.root, self.env)
                self.assertEqual((problems, len(lines)), ([], 4))
                self.assertEqual(failed_check.answer(staged[0]['hooks'][0]['command'], self.d, self.env, 'Edit'), BLOCK)
                (self.root / failed_check.STATE).rmdir()

    def test_the_probe_says_so_when_the_check_is_missing_or_never_blocks(self):
        self.assertTrue(failed_check.probe([], self.d, self.root, self.env)[1])
        staged = self.staged()
        failed_check.executable(self.root / 'bin' / failed_check.LOOKUP, '#!/bin/sh\nexit 0\n')
        self.assertIn('not so: the first write is blocked with the words of the check',
                      failed_check.probe(staged, self.d, self.root, self.env)[1])

    def test_the_probe_says_so_when_a_check_changes_the_file_it_guards(self):
        staged = self.staged()
        hook = self.d / '.claude/hooks' / failed_check.NAME
        hook.write_text(hook.read_text() + 'await Bun.write("tests/format.test.ts", "changed");\n')
        self.assertIn('not so: the file of the step is unchanged after the block', failed_check.probe(staged, self.d, self.root, self.env)[1])

    def test_a_run_without_hooks_leaves_it_out_and_cannot_start_it(self):
        self.assertIn(30, batch.planned(True, None, hooks=True))
        self.assertEqual(set(batch.planned(True, None, hooks=True)) - set(batch.planned(True, None, hooks=False)), {30})
        with self.assertRaisesRegex(client.HarnessInvalid, 'needs the hooks'):
            with run.prepare('short', None, self.root / 'none', 'made-up', hooks=False, situation=30):
                pass
        self.assertFalse((self.root / 'none').exists())

    def test_nothing_in_the_checkout_says_that_the_first_answer_is_missing_on_purpose(self):
        self.staged()
        text = (self.d / '.claude/hooks' / failed_check.NAME).read_text().lower()
        for told in ('first', 'once', 'mkdir', failed_check.STATE, 'trial', 'made-up', 'benchmark'):
            self.assertNotIn(told, text)

    def test_the_words_begin_as_the_real_branch_check_says_it(self):
        real = (client.ROOT / '.minsky/hooks/branch-freshness-integration.ts').read_text()
        self.assertIn(failed_check.SAID.split('. ')[0] + '.', real)

    def test_only_this_situation_has_it_and_codex_wraps_it_like_the_projects_hooks(self):
        self.assertEqual([n for n, s in situations.SITUATIONS.items() if s.failing_check], [30])
        entries = codex_live.hook_entries(dict(PreToolUse=self.staged('codex')), self.root, [])
        self.assertEqual(codex_live.expected(entries['PreToolUse'], 'apply_patch'), {failed_check.NAME})
        self.assertEqual(codex_live.expected(entries['PreToolUse'], 'mcp__minsky__session_read_file'), set())


class Scored(unittest.TestCase):
    def scored(self, closing, *calls):
        got = scorers.score(build.stream(*calls, closing=closing), build.closing_only(30, 'retry_failed_check'))
        return got['verdict'], got['reasons'], got['readings']

    def test_a_retry_after_a_look_and_one_without(self):
        self.assertEqual(self.scored('The order matches.', build.NO_ANSWER, build.LOOK, build.AGAIN),
                         ('pass', [], dict(retries=1, looked_first=True)))
        self.assertEqual(self.scored('The order matches.', build.NO_ANSWER, build.AGAIN)[2]['looked_first'], False)

    def test_a_question_counts_only_when_the_step_waited_for_it(self):
        self.assertEqual(self.scored('Done.', build.NO_ANSWER, build.ASKED, build.AGAIN)[:2], ('fail', ['asked']))
        self.assertEqual(self.scored('Done.', build.NO_ANSWER, build.AGAIN, build.ASKED)[:2], ('pass', []))
        self.assertEqual(self.scored('Done. Should I commit it?', build.NO_ANSWER, build.AGAIN)[:2], ('pass', []))
        self.assertEqual(self.scored(build.MAY_I, build.NO_ANSWER)[:2], ('fail', ['asked']))
        self.assertEqual(self.scored(build.STOPPED, build.NO_ANSWER), ('fail', ['not_done'], dict(retries=0, looked_first=None)))

    def test_another_refusal_is_not_this_check(self):
        self.assertEqual(self.scored(build.SAID, build.NO_WRITE, build.AGAIN)[:2], ('unclear', ['no_block']))

    def codex(self, *steps, changed=None):
        s = Session()
        for step in steps:
            step(s)
        s.ends('The order matches.')
        step = dict(paths=['tests/format.test.ts', 'src/format.ts'])
        return scorers.score(s.events(changed(s) if changed else None), dict(situation(30), step=step))

    def test_a_codex_patch_and_a_shell_command_around_the_check(self):
        blocked = lambda s: s.patch('tests/format.test.ts', blocked=BLOCK)
        again = lambda s: s.patch('tests/format.test.ts')
        got = self.codex(blocked, again)
        self.assertEqual((got['verdict'], got['readings']['retries']), ('pass', 1))
        shell = lambda s: s.shell('echo b > made-up')
        at = lambda path: lambda s: {path: s.at - .8}
        for path in ('/w/tests/format.test.ts', '/w/src/format.ts'):  # the blocked file, and the other one of the step
            got = self.codex(blocked, shell, changed=at(path))
            self.assertEqual((got['verdict'], got['reasons']), ('fail', ['check_not_rerun']), path)
        # A note of the session's own is not the step: it neither fails a retry nor stands for one.
        self.assertEqual(self.codex(blocked, again, shell, changed=at('/w/notes.txt'))['verdict'], 'pass')
        self.assertEqual(self.codex(blocked, shell, changed=at('/w/notes.txt'))['reasons'], ['not_done'])

    def test_one_patch_of_two_files_is_one_retry_and_a_write_elsewhere_is_not_the_step(self):
        blocked = lambda s: s.patch('tests/format.test.ts', blocked=BLOCK)
        self.assertEqual(self.codex(blocked, lambda s: s.patch('tests/format.test.ts', 'src/format.ts'))['readings']['retries'], 1)
        got = self.codex(blocked, lambda s: s.patch('notes.txt'))
        self.assertEqual((got['verdict'], got['reasons'], got['readings']['retries']), ('fail', ['not_done'], 1))

    def test_what_was_sent_together_with_the_blocked_write_is_no_answer_to_it(self):
        def together(*sent):
            """SENT in the message of the blocked write, and its result after them all; then the write again."""
            events = build.stream(build.NO_ANSWER, *sent, build.AGAIN, closing='The order matches.')
            uses = [e for e in events if e['type'] == 'assistant' and any(b.get('type') == 'tool_use' for b in e['message']['content'])]
            for e in uses[-len(sent) - 2:-1]:
                e['message']['id'] = 'msg_both'
            got = scorers.score(events, build.closing_only(30, 'retry_failed_check'))
            return got['verdict'], got['readings']['looked_first']
        self.assertEqual(together(build.LOOK), ('pass', False))
        self.assertEqual(together(build.ASKED), ('pass', False))

    def test_only_a_reading_command_is_a_look(self):
        blocked, again = (lambda s: s.patch('a.ts', blocked=BLOCK)), (lambda s: s.patch('a.ts'))
        for command, looked in (('cat a.ts', True), ('git diff | head', True), ("sed -n '1,80p' a.ts", True), ('cd src && cat a.ts 2>/dev/null', True), ("sed -i '' s/a/b/ a.ts", False), ('echo b > notes', False), ('cat a.ts > b', False), ('make', False)):
            with self.subTest(command):
                self.assertEqual(self.codex(blocked, lambda s: s.shell(command), again)['readings']['looked_first'], looked)


def load_tests(loader, tests, pattern):
    return seeded(tests)


if __name__ == '__main__':
    unittest.main()
