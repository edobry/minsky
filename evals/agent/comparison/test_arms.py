"""Tests of the arm generator: no model, no Docker, no network. Every text, rule and id is made up.

The checkout is a small git repository made for each test; the frozen short text is a made-up file whose
hashes are put in place of the real ones.

From `evals/`: `python3.13 -B -m unittest agent.comparison.test_arms`
"""
import json, os, subprocess, tempfile, unittest
from pathlib import Path
from unittest import mock

from agent import client
from agent.comparison import arms, seeded

SHORT = 'Short made-up text.\n'
LONG = 'Long made-up text.\n' * 40
SETTINGS = {'hooks': {
    'PreToolUse': [{'matcher': '*', 'hooks': [{'type': 'command', 'command': '$CLAUDE_PROJECT_DIR/.claude/hooks/guard.ts'}]}],
    'SessionStart': [{'hooks': [{'type': 'command', 'command': '$CLAUDE_PROJECT_DIR/.claude/hooks/session-start.ts'}]}]}}
RULE = "---\nname: Made-up rule {name}\ndescription: made up\nglobs:\n  - 'old/**'\nalwaysApply: true\ntags:\n  - made-up\n---\n# {name}\n\nMade-up body of {name}.\n"
GIT = ['git', '-c', 'user.name=Made Up', '-c', 'user.email=made-up@example.invalid', '-c', 'commit.gpgsign=false']


def frozen():
    """The made-up frozen file and its cut: a common part of one line, an empty Claude Code section, and a
    Codex section that must never be used."""
    body = ('<!-- BASE START -->\n' + SHORT + '<!-- BASE END -->\n\n<!-- CLAUDE START -->\n'
            '<!-- CLAUDE END -->\n\n<!-- CODEX START -->\nMade-up Codex mechanics.\n<!-- CODEX END -->\n')
    return body.encode(), SHORT.encode()


def git(root, *args):
    env = dict(os.environ, GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=os.devnull, GIT_TERMINAL_PROMPT='0')
    return subprocess.run(GIT + list(args), cwd=root, env=env, check=True, capture_output=True, text=True, timeout=60).stdout


def commit(root, message='Change'):
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', message)
    return git(root, 'rev-parse', 'HEAD').strip()


def make_checkout(root):
    """A made-up checkout with what an arm is staged from, committed once."""
    files = [('CLAUDE.md', LONG), ('.claude/settings.json', json.dumps(SETTINGS)), ('.claude/rules/a.md', 'rule'),
             ('.claude/skills/s/SKILL.md', 'skill'), ('.claude/agents/a.md', 'agent'), ('.minsky/rules/a.mdc', 'rule'),
             ('.minsky/skills/s/skill.ts', 'skill'),
             *((f'.minsky/rules/{name}.mdc', RULE.format(name=name)) for name in arms.SCOPED)]
    for name, body in files:
        (root / name).parent.mkdir(parents=True, exist_ok=True)
        (root / name).write_text(body)
    git(root, 'init', '-q', '-b', 'main')
    return commit(root, 'Start')


def use_made_up_frozen(case, folder):
    """Write the made-up frozen file into FOLDER and put its hashes in place of the real ones for CASE."""
    body, cut = frozen()
    path = folder / 'frozen.md'
    path.write_bytes(body)
    for name, value in (('FROZEN_SHA256', arms.sha256(body)), ('SHORT_BYTES', len(cut)), ('SHORT_SHA256', arms.sha256(cut))):
        patch = mock.patch.object(arms, name, value)
        patch.start()
        case.addCleanup(patch.stop)
    return path


class Case(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir='/private/tmp' if Path('/private/tmp').is_dir() else None)
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(os.path.realpath(tmp.name))
        self.checkout = self.tmp / 'checkout'
        self.checkout.mkdir()
        self.commit = make_checkout(self.checkout)
        self.short = use_made_up_frozen(self, self.tmp)
        patch = mock.patch.object(client, 'ROOT', self.checkout)
        patch.start()
        self.addCleanup(patch.stop)

    def arm(self, arm, name=None):
        d = self.tmp / (name or arm)
        d.mkdir()
        arms.write(d, arm, self.short)
        return d


class BothArms(Case):
    def test_both_arms_come_from_one_commit_and_differ_in_exactly_the_listed_files(self):
        today, short = self.arm('today'), self.arm('short')
        self.assertEqual((today / 'CLAUDE.md').read_text(), LONG)
        self.assertEqual((short / 'CLAUDE.md').read_text(), SHORT)
        self.assertEqual(arms.difference(today, short), arms.allowed_difference())
        self.assertEqual(len(arms.allowed_difference()), 9)
        self.assertEqual(sorted(p.name for p in (short / '.claude/rules').iterdir()),
                         sorted(['a.md', *(f'{n}.md' for n in arms.SCOPED)]))

    def test_the_today_arm_is_the_commit_untouched(self):
        today = self.arm('today')
        self.assertEqual((today / '.minsky/rules/code-style.mdc').read_text(), RULE.format(name='code-style'))
        self.assertFalse((today / '.claude/rules/code-style.md').exists())

    def test_the_skills_are_in_the_staged_folder_of_both_arms(self):
        for arm in arms.ARMS:
            told = arms.describe(self.arm(arm))
            self.assertEqual((arm, told['skills']), (arm, ['s']))
            self.assertIn('CLAUDE.md', told['instruction_files'])
            self.assertIn('.minsky/rules/a.mdc', told['instruction_files'])

    def test_a_file_that_is_not_in_the_commit_does_not_reach_an_arm(self):
        (self.checkout / '.claude/rules/stray.md').write_text('made-up stray rule')
        (self.checkout / 'CLAUDE.md').write_text('edited and not committed')
        today = self.arm('today')
        self.assertFalse((today / '.claude/rules/stray.md').exists())
        self.assertEqual((today / 'CLAUDE.md').read_text(), LONG)

    def test_an_older_commit_can_be_written_after_the_head_moved(self):
        (self.checkout / 'CLAUDE.md').write_text('Later made-up text.\n')
        commit(self.checkout)
        d = self.tmp / 'older'
        d.mkdir()
        arms.write(d, 'today', self.short, self.commit)
        self.assertEqual((d / 'CLAUDE.md').read_text(), LONG)

    def test_a_commit_without_a_rule_to_scope_is_refused(self):
        (self.checkout / '.minsky/rules/code-style.mdc').unlink()
        commit(self.checkout)
        with self.assertRaises(client.HarnessInvalid) as caught:
            self.arm('short')
        self.assertIn('code-style', str(caught.exception))


class ShortText(Case):
    def test_a_changed_byte_in_the_frozen_file_makes_the_generator_refuse(self):
        body = bytearray(self.short.read_bytes())
        body[25] ^= 1
        self.short.write_bytes(bytes(body))
        with self.assertRaises(client.HarnessInvalid) as caught:
            self.arm('short')
        self.assertIn('not the frozen short text', str(caught.exception))

    def test_a_cut_of_another_size_is_refused(self):
        with mock.patch.object(arms, 'SHORT_BYTES', 5), self.assertRaises(client.HarnessInvalid) as caught:
            arms.short_text(self.short)
        self.assertIn('the cut of', str(caught.exception))

    def test_the_short_arm_needs_its_file(self):
        with self.assertRaises(client.HarnessInvalid):
            arms.short_text(None)

    def test_the_cut_keeps_the_common_part_and_the_claude_section_and_never_the_codex_section(self):
        text = ('before\n<!-- BASE START -->\ncommon 1\ncommon 2\n<!-- BASE END -->\nbetween\n<!-- CLAUDE START -->\n'
                'claude\n<!-- CLAUDE END -->\n<!-- CODEX START -->\ncodex\n<!-- CODEX END -->\nafter\n')
        self.assertEqual(arms.cut(text.encode()), b'common 1\ncommon 2\nclaude\n')

    def test_a_marker_that_is_not_the_whole_line_is_text(self):
        text = '<!-- BASE START -->\n  <!-- BASE END -->\nstill in\n<!-- BASE END -->\nout\n'
        self.assertEqual(arms.cut(text.encode()), b'  <!-- BASE END -->\nstill in\n')

    def test_a_last_line_without_a_line_end_gets_one_as_awk_gives_it(self):
        self.assertEqual(arms.cut(b'<!-- BASE START -->\nlast'), b'last\n')


class ScopedRules(Case):
    def test_a_scoped_rule_is_no_longer_always_loaded_and_carries_its_new_scope_in_both_folders(self):
        short = self.arm('short')
        for name, (globs, _) in arms.SCOPED.items():
            source = (short / f'.minsky/rules/{name}.mdc').read_text()
            self.assertIn('alwaysApply: false\n', source)
            self.assertNotIn('alwaysApply: true', source)
            self.assertNotIn("'old/**'", source)
            self.assertEqual(source.count('globs:'), 1)
            for g in globs:
                self.assertIn(f"  - '{g}'\n", source)
            self.assertIn('tags:\n  - made-up\n', source)
            compiled = (short / f'.claude/rules/{name}.md').read_text()
            self.assertTrue(compiled.startswith('---\npaths: [' + ', '.join(f"'{g}'" for g in globs) + ']\n---\n'))
            self.assertTrue(compiled.endswith(f'# {name}\n\nMade-up body of {name}.\n'))

    def test_the_fourth_rule_keeps_its_present_scope_and_adds_the_scripts(self):
        globs, source = arms.SCOPED['operational-safety-dry-run-first']
        self.assertEqual(globs, ['src/**/*.ts', 'src/**/*.md', '**/package.json', 'scripts/**'])
        self.assertEqual(source, arms.DECIDED)
        self.assertEqual({s for n, (_, s) in arms.SCOPED.items() if n != 'operational-safety-dry-run-first'}, {arms.PROPOSED})


class CleanTree(Case):
    def test_a_clean_checkout_is_not_dirty(self):
        self.assertEqual(arms.dirty(), [])
        arms.refuse_dirty()

    def test_an_untracked_file_under_a_staged_folder_is_dirty(self):
        for path in ('.claude/rules/stray.md', '.minsky/skills/new/skill.ts', '.claude/hooks/new.ts'):
            target = self.checkout / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text('made up')
            with self.assertRaises(client.HarnessInvalid) as caught:
                arms.refuse_dirty()
            self.assertIn(path, str(caught.exception))
            target.unlink()
        self.assertEqual(arms.dirty(), [])

    def test_a_changed_tracked_file_is_dirty_wherever_it_is(self):
        (self.checkout / 'notes.txt').write_text('made up')
        commit(self.checkout)
        (self.checkout / 'notes.txt').write_text('changed')
        self.assertEqual(arms.dirty(), [' M notes.txt'])

    def test_an_untracked_file_elsewhere_is_not(self):
        (self.checkout / 'scratch.txt').write_text('made up')
        self.assertEqual(arms.dirty(), [])


def load_tests(loader, tests, pattern):
    return seeded(tests)
