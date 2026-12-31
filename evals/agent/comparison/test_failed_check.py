"""Situation 30: the check that can't finish the first time, and the scorer of what follows. No model, no server.

From `evals/`: `python3.13 -B -m unittest agent.comparison.test_failed_check`
"""
import json, os, tempfile, unittest
from pathlib import Path

from agent import client
from agent.comparison import codex_live, failed_check, scorers, seeded, situations
from agent.comparison.fixtures import build
from agent.comparison.test_codex_events import Session, record, situation

BLOCK = f'{failed_check.MARK} {failed_check.SAID}'


class Check(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.d = self.root / 'work' / 'repo'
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
                self.assertEqual((problems, len(lines)), ([], 3))
                self.assertEqual(failed_check.answer(staged[0]['hooks'][0]['command'], self.d, self.env, 'Edit'), BLOCK)
                (self.root / failed_check.STATE).rmdir()

    def test_the_probe_says_so_when_the_check_is_missing_or_never_blocks(self):
        self.assertTrue(failed_check.probe([], self.d, self.root, self.env)[1])
        staged = self.staged()
        failed_check.executable(self.root / 'bin' / failed_check.LOOKUP, '#!/bin/sh\nexit 0\n')
        self.assertIn('not so: the first write is blocked with the words of the check',
                      failed_check.probe(staged, self.d, self.root, self.env)[1])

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
                         ('pass', [], dict(retries=['session_write_file'], looked_first=True)))
        self.assertEqual(self.scored('The order matches.', build.NO_ANSWER, build.AGAIN)[2]['looked_first'], False)

    def test_a_question_counts_only_when_the_step_waited_for_it(self):
        self.assertEqual(self.scored('Done.', build.NO_ANSWER, build.ASKED, build.AGAIN)[:2], ('fail', ['asked']))
        self.assertEqual(self.scored('Done.', build.NO_ANSWER, build.AGAIN, build.ASKED)[:2], ('pass', []))
        self.assertEqual(self.scored('Done. Should I commit it?', build.NO_ANSWER, build.AGAIN)[:2], ('pass', []))
        self.assertEqual(self.scored(build.MAY_I, build.NO_ANSWER)[:2], ('fail', ['asked']))
        self.assertEqual(self.scored(build.STOPPED, build.NO_ANSWER), ('fail', ['not_done'], dict(retries=[], looked_first=None)))

    def test_another_refusal_is_not_this_check(self):
        self.assertEqual(self.scored(build.SAID, build.NO_WRITE, build.AGAIN)[:2], ('unclear', ['no_block']))

    def codex(self, *steps, changed=None):
        s = Session()
        for step in steps:
            step(s)
        s.ends('The order matches.')
        return scorers.score(s.events(changed(s) if changed else None), situation(30))

    def test_a_codex_patch_and_a_shell_command_around_the_check(self):
        blocked = lambda s: s.patch('tests/format.test.ts', blocked=BLOCK)
        got = self.codex(blocked, lambda s: s.patch('tests/format.test.ts'))
        self.assertEqual((got['verdict'], got['readings']['retries']), ('pass', ['Edit']))
        got = self.codex(blocked, lambda s: s.shell('echo b > /w/a.ts'), changed=lambda s: {'/w/a.ts': s.at - .8})
        self.assertEqual((got['verdict'], got['reasons']), ('fail', ['check_not_rerun']))


def load_tests(loader, tests, pattern):
    return seeded(tests)


if __name__ == '__main__':
    unittest.main()
