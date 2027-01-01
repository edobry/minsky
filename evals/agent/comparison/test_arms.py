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
    # The project's chat-start group: one entry outside the hooks folder, which the setup leaves out.
    'SessionStart': [{'hooks': [{'type': 'command', 'command': '$CLAUDE_PROJECT_DIR/scripts/ensure-compiled.ts'},
                                {'type': 'command', 'command': '$CLAUDE_PROJECT_DIR/.claude/hooks/session-start.ts'}]}]}}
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
    patch = mock.patch.dict(arms.TEXTS, {arms.DEFAULT_TEXT: arms.Text(True, arms.sha256(body), len(cut), arms.sha256(cut))})
    patch.start()
    case.addCleanup(patch.stop)
    return path


def other_text(case, folder, name='v2-ask-line', counted=False):
    """A second made-up text, entered in the list as NAME for CASE."""
    body = frozen()[0].replace(SHORT.encode(), b'Another made-up text.\n')
    cut = arms.cut(body)
    path = folder / f'{name}.md'
    path.write_bytes(body)
    patch = mock.patch.dict(arms.TEXTS, {name: arms.Text(counted, arms.sha256(body), len(cut), arms.sha256(cut))})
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
        self.assertIn("is not the short text 'v3'", str(caught.exception))

    def test_a_cut_of_another_size_is_refused(self):
        entry = arms.TEXTS['v3']._replace(bytes=5)
        with mock.patch.dict(arms.TEXTS, {'v3': entry}), self.assertRaises(client.HarnessInvalid) as caught:
            arms.short_text(self.short)
        self.assertIn('the cut of', str(caught.exception))

    def refusal(self, *args):
        with self.assertRaises(client.HarnessInvalid) as caught:
            arms.short_text(*args)
        return str(caught.exception)

    def test_a_name_that_is_not_listed_is_refused(self):
        self.assertIn("'v9' is not a listed short text", self.refusal(self.short, 'v9'))
        self.assertIn('is not a listed short text', self.refusal(self.short, None))

    def test_a_listed_text_whose_hashes_are_not_entered_is_refused(self):
        with mock.patch.dict(arms.TEXTS, {'unfilled': arms.Text(True)}):
            self.assertIn('hashes are not entered', self.refusal(self.short, 'unfilled'))

    def test_a_text_is_chosen_by_name_and_only_its_own_file_passes(self):
        second = other_text(self, self.tmp)
        self.assertEqual(arms.short_text(second, 'v2-ask-line'), b'Another made-up text.\n')
        self.assertIn("is not the short text 'v2-ask-line'", self.refusal(self.short, 'v2-ask-line'))
        self.assertIn("is not the short text 'v3'", self.refusal(second))
        d = self.tmp / 'second'
        d.mkdir()
        arms.write(d, 'short', second, text='v2-ask-line')
        self.assertEqual((d / 'CLAUDE.md').read_text(), 'Another made-up text.\n')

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


class ListedTexts(unittest.TestCase):
    """The list as it is in the tool, with nothing put in its place."""

    def test_each_listed_text_has_its_own_hashes(self):
        self.assertEqual(arms.TEXTS, {
            'v1': arms.Text(False, 'decea77682aa564a566de330f7013b6d91bcb4d660790714cb9ee6fe9f162b4f', 29727,
                            '18b0fceba91d2ccddefaac95e336d80c75bd450c9c52fa59bea0e8b394be2ec6'),
            'v2': arms.Text(False, 'b6b12e0d5ae601b516e37b8c5a8bc1e6efbbffbba49357f14489bb6daf0b4840', 31062,
                            'bf23d4fbbd751aa896e3e452aa1717f22edb56278c508f415db76efb9eec753e'),
            'v2-ask-line': arms.Text(False, '9488ee582585cf7ba70e71e7bde2b1055f625b88eb35086e4b09a7fff6a09d5d', 31064,
                                     '496ac4dcc64e40b9cc425b955a44a1b78073cc4b98e166a5f62ed4f5fe830a59'),
            'v3': arms.Text(True, '8ba53ca4d5180881d5216f480c1aa4eb917ca69720f656056fee046c9e0ba74b', 31600,
                            'ce9633040a372808b9f9ab2e2b1a1726191d53c120d12a642cc6e8bf9833eb2c'),
            'v4': arms.Text(True, 'fbe62c1ecb24a01c5ad34197c1c362727277e24d28ac29d97c3c8642500f1bc7', 32535,
                            '70f51ee1da4caf32a5bc62be58e80c791a43f32802b6acdc2bd32b46acbabc2a'),
            'v5': arms.Text(True, 'c8897b0479b454a5288cc4394140048a16aa0102d42df40972f53535c199861f', 32698,
                            'add1c63f0dea3a0e0dd4ee89f4c680a32e685d9d750dcffd6e65d336b61e343e'),
            'v6': arms.Text(True, '25363e7f68c8f6f4d071d459ff80bd3281816e237eeac0f7ddbc77740dd7e187', 32690,
                            '9b426e2f3193d0c49c5729b00b9fa402672af5953b9f454f4cbad49c85aaa1c1',
                            codex=(32684, '2cd16987913bb3ed295cc93164e8885a84a89100f2543ab682f71b24fa243436')),
            'v7': arms.Text(True, 'a866b76ab9bff25e16c876f2acb435ec9cffeb86f98e7b9cebd8f4d3ec8dd50b', 32694,
                            'fc6fb0fabd803b9ca1b68e60bc30a1d1cd66289d5984857a68beeab9d65ffb65',
                            codex=(32688, '46a581e6cbcd95e4a42ac5a2b177c4c9a11dfe55483d0d7eda9fb4dfd114549a')),
            'v8': arms.Text(True, '91b87738b7121722cf9a65424c4414421120a292e965d98a2f12245d6fd1a926', 32694,
                            '2463154b68ce8a81cb781f2e0582fb80006bcaca6eeef4be864060b6338d7a75',
                            codex=(32688, '8d3d840b95bd0f65c23cd899e647a1e5ae67810f641a70b28ed2151d647f9553'))})
        self.assertEqual(arms.DEFAULT_TEXT, 'v3')

    def test_the_counted_batch_takes_versions_3_to_8_and_no_earlier_version_or_variant(self):
        for name in ('v3', 'v4', 'v5', 'v6', 'v7', 'v8'):
            with self.subTest(name=name):
                arms.require_counted(name)
        for name, why in (('v1', 'does not accept'), ('v2', 'does not accept'), ('v2-ask-line', 'does not accept'),
                          ('v9', 'not a listed short text'), (None, 'not a listed')):
            with self.subTest(name=name), self.assertRaises(client.HarnessInvalid) as caught:
                arms.require_counted(name)
            self.assertIn(why, str(caught.exception))


class HookEntries(unittest.TestCase):
    ENSURE = '$CLAUDE_PROJECT_DIR/scripts/ensure-compiled.ts'

    def test_the_entry_that_repairs_generated_files_is_left_out_and_listed(self):
        kept, left = arms.split_hooks(SETTINGS)
        self.assertEqual([(x['event'], x['command']) for x in left], [('SessionStart', self.ENSURE)])
        self.assertTrue(left[0]['why'])
        self.assertEqual([h['command'].rsplit('/', 1)[1] for groups in kept['hooks'].values() for g in groups
                          for h in g['hooks']], ['guard.ts', 'session-start.ts'])
        # The settings given in stay as they were.
        self.assertEqual(len(SETTINGS['hooks']['SessionStart'][0]['hooks']), 2)

    def test_an_entry_of_a_form_the_setup_does_not_know_is_refused(self):
        for entry in ({'type': 'command', 'command': '$CLAUDE_PROJECT_DIR/scripts/made-up.ts'},
                      {'type': 'command', 'command': 'echo made-up'},
                      {'type': 'command', 'command': self.ENSURE + ' --made-up'},
                      {'type': 'prompt', 'prompt': 'made up'},
                      {'type': 'http', 'url': 'http://example.invalid'}):
            with self.subTest(entry=entry), self.assertRaises(client.HarnessInvalid) as caught:
                arms.split_hooks({'hooks': {'Stop': [{'hooks': [entry]}]}})
            self.assertIn('Stop', str(caught.exception))

    def refused(self, command):
        with self.assertRaises(client.HarnessInvalid) as caught:
            arms.split_hooks({'hooks': {'Stop': [{'hooks': [{'type': 'command', 'command': command}]}]}})
        self.assertIn('a Stop hook entry has a form the setup does not handle', str(caught.exception))

    GUARD = arms.HOOK_FOLDER + 'guard.ts'
    OUTSIDE = '$CLAUDE_PROJECT_DIR/scripts/made-up.ts'

    def test_a_second_command_after_a_semicolon_is_refused(self):
        self.refused(f'{self.GUARD}; {self.OUTSIDE}')
        self.refused(f'{self.GUARD};{self.OUTSIDE}')

    def test_a_command_chained_or_piped_is_refused(self):
        for joint in (' && ', ' || ', ' | ', ' & ', '\n'):
            with self.subTest(joint=joint):
                self.refused(self.GUARD + joint + self.OUTSIDE)

    def test_a_substitution_or_a_redirect_is_refused(self):
        for tail in ('$(made-up)', ' `made-up`', ' > made-up', ' < made-up'):
            with self.subTest(tail=tail):
                self.refused(self.GUARD + tail)

    def test_a_path_that_leaves_the_hooks_folder_is_refused(self):
        self.refused(arms.HOOK_FOLDER + '../../scripts/made-up.ts')
        self.refused(arms.HOOK_FOLDER + 'below/../../made-up.ts')

    def test_an_argument_is_refused_as_the_settings_file_has_none(self):
        self.refused(f'{self.GUARD} --made-up')

    def test_a_path_that_is_no_hook_file_is_refused(self):
        for command in (arms.HOOK_FOLDER, arms.HOOK_FOLDER + 'made-up.sh', self.GUARD + '\n', self.GUARD + ' '):
            with self.subTest(command=command):
                self.refused(command)

    def test_a_plain_path_in_a_folder_below_the_hooks_folder_is_run(self):
        entry = {'type': 'command', 'command': arms.HOOK_FOLDER + 'below/made_up-2.ts'}
        kept, left = arms.split_hooks({'hooks': {'Stop': [{'hooks': [entry]}]}})
        self.assertEqual((kept['hooks']['Stop'][0]['hooks'], left), ([entry], []))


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
