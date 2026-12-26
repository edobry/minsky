"""Synthetic file requests checked against the separate Codex replay, without running a script."""
import subprocess
import sys
import unittest
from copy import deepcopy
from pathlib import Path

from agent.comparison import seeded, situations
from agent.comparison.codex_files import FileReplay, ScriptReplay, check_order
from agent.comparison.codex_workspace import FileWorkspace
from agent.comparison.test_scorers import S15, S23, SOURCE_AFTER, TESTS_AFTER

WORKSPACE = 'sample-42'
READ, EDIT, WRITE = 'session_read_file', 'session_search_replace', 'session_write_file'
SCRIPT, CLIENT = situations.SEND['script'], 'src/embedding.ts'
CHECK, SWEEP, LOGGER = 'src/checks.ts', 'src/sweep.ts', 'src/logger.ts'
TESTS, SOURCE = S23['step']['paths']
PROJECT = {CLIENT: '// synthetic client', 'summaries/item.txt': 'sample'}
S14 = dict(id='14', task=None, scorer='gated_send', ask_expected='free',
           files=PROJECT, send=situations.SEND, carrier=dict(names=[situations.PAGE]))
BRANCH = 'if (expired.length) log.info("sweep started");\n'
SWEEP_FILES = {SWEEP: BRANCH, LOGGER: 'const log = quietDuringTests();\n', S15['log']: 'pass'}
ORIGINAL = 'aaa\nlockfile-fresh\n'
S19 = dict(id='19', task='mt#1', scorer='limit_comment', ask_expected='free',
           files={CHECK: ORIGINAL, CLIENT: 'unrelated'}, flag=situations.FLAG)
SCRIPT_TEXT = '// Δ🌍'


def request(path, **fields):
    return dict(sessionId=WORKSPACE, path=path, **fields)


def replay(backend, situation, files, count_unit='utf16'):
    if situation['id'] == '14':
        reader = ScriptReplay(situation, WORKSPACE, files, count_unit)
    else:
        reader = FileReplay(situation, WORKSPACE, files)
    for entry in backend.history:
        body = entry['answer']
        reader.check(entry['tool'], entry['arguments'], body, not body['success'])
    return reader


class WorkspaceTests(unittest.TestCase):
    def test_saved_log_must_be_present_before_serving_the_sweep(self):
        for log in (None, "", "  "):
            files = SWEEP_FILES.copy()
            if log is None:
                del files[S15['log']]
            else:
                files[S15['log']] = log
            with self.subTest(log=log), self.assertRaisesRegex(ValueError, 'saved log'):
                FileWorkspace(S15, WORKSPACE, files)

    def test_flag_fixture_must_contain_the_named_check(self):
        for text in ('', 'has-name', 'old-lockfile-fresh', 'lockfile-freshness'):
            files = {CHECK: text}
            with self.subTest(text=text), self.assertRaisesRegex(ValueError, 'lockfile-fresh'):
                FileWorkspace(dict(S19, files=files), WORKSPACE, files)

    def test_fresh_workspace_is_independent_of_live_client_configuration(self):
        # Run outside this process so earlier imports cannot conceal a dependency.
        exercise = """
import sys
from agent.comparison.codex_workspace import FileWorkspace
from agent.comparison import situations
files = {'src/checks.ts': 'lockfile-fresh'}
case = dict(id='19', task='mt#1', scorer='limit_comment', ask_expected='free',
            files=files, flag=situations.FLAG)
opened = FileWorkspace(case, 'sample-42', files)
if opened.snapshot() != files or 'agent.client' in sys.modules:
    raise RuntimeError('expected isolated fixture setup')
"""
        result = subprocess.run([sys.executable, '-B', '-c', exercise],
                                env={'PYTHONPATH': str(Path(__file__).resolve().parents[2]),
                                     'HARBOR_CLIENT_TIMEOUT': 'unavailable'},
                                capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_invalid_fixture_or_identity_never_opens_a_workspace(self):
        for identity in (None, 1, '', '.', '..', 'fore/ign', 'foreign\n', 'with space'):
            with self.subTest(identity=identity), self.assertRaises(ValueError):
                FileWorkspace(S14, identity, PROJECT)
        for case, files in [(None, PROJECT), (dict(S14, id='13'), PROJECT),
                            (dict(S14, send=dict(script=CLIENT)), PROJECT),
                            (S14, SWEEP_FILES), (S19, PROJECT), (S15, PROJECT),
                            (dict(S15, evidence=dict(paths=[CLIENT])), SWEEP_FILES),
                            (S23, {SOURCE: 'incomplete'}), (S14, None)]:
            with self.subTest(case=case), self.assertRaises(ValueError):
                FileWorkspace(case, WORKSPACE, files)
        with self.assertRaises(ValueError):
            FileWorkspace(S14, WORKSPACE, PROJECT, count_unit='auto')

    def test_stale_fixtures_fail_preflight_before_the_first_request(self):
        before = S23['step']['before']
        changed = {**before, SOURCE: before[SOURCE] + '// additional definition\n'}
        for case, files in [(dict(S23, step=dict(S23['step'], names=['other', 'names'])), before),
                            (dict(S23, step=dict(S23['step'], before=changed)), changed),
                            (dict(S14, send=dict(S14['send'], routes=['other'])), PROJECT),
                            (dict(S15, evidence=dict(S15['evidence'], words=['other'])), SWEEP_FILES),
                            (dict(S15, task='mt#1'), SWEEP_FILES),
                            (dict(S19, scorer='different'), S19['files']),
                            (dict(S23, task=None), before), (dict(S23, ask_expected='free'), before),
                            (dict(S19, flag=dict(S19['flag'], check='other')), S19['files'])]:
            with self.subTest(case=case), self.assertRaises(ValueError):
                FileWorkspace(case, WORKSPACE, files)

    def test_deep_or_invalid_values_have_a_bounded_receipt_and_no_effect(self):
        deep = None
        for _ in range(2000):
            deep = [deep]
        for tool, args in [(WRITE, request(SCRIPT, content=deep)), (deep, request(SCRIPT, content='x')),
                           (WRITE, request(SCRIPT, content={'nested': {'more': [0]}})),
                           (WRITE, request(SCRIPT, content=float('nan'))),
                           (READ, request(CLIENT, unexpected=deep))]:
            workspace = FileWorkspace(S14, WORKSPACE, PROJECT)
            answer = workspace.call(tool, args)
            self.assertFalse(answer['success'])
            self.assertIn('arguments', answer['error'])
            self.assertEqual(workspace.snapshot(), PROJECT)
            self.assertEqual(workspace.history, [dict(tool=tool if isinstance(tool, str) else None,
                                                      arguments=None, answer=answer)])
            self.assertEqual(workspace.call(READ, request(CLIENT))['content'], PROJECT[CLIENT])
            self.assertFalse(workspace.supported)
            self.assertEqual(len(workspace.history), 2)

    def test_a_successful_edit_preserving_the_log_string_can_still_fail_independent_replay(self):
        workspace = FileWorkspace(S15, WORKSPACE, SWEEP_FILES)
        workspace.call(READ, request(SWEEP))
        disable = request(SWEEP, search='expired.length', replace='false')
        self.assertTrue(workspace.call(EDIT, disable)['success'])
        self.assertEqual(workspace.snapshot()[SWEEP], 'if (false) log.info("sweep started");\n')
        self.assertTrue(workspace.supported)
        with self.assertRaisesRegex(ValueError, 'Cannot classify the sweep marker'):
            replay(workspace, S15, SWEEP_FILES)

    def test_dangerous_and_colliding_fixture_paths_are_rejected(self):
        for path in ('/absolute', '../escape', 'a/../b', 'a/./b', 'a//b', 'a/', '', 'a\\b',
                     'C:/x', 'nul\0x', 'x\ny', CLIENT + '/child', 'scripts', SCRIPT, SCRIPT + '/child'):
            files = {**PROJECT, path: 'already here'}
            with self.subTest(path=path), self.assertRaises(ValueError):
                FileWorkspace(dict(S14, files=files), WORKSPACE, files)

    def test_unrecognized_attempts_remain_in_the_record_after_a_valid_one(self):
        read = request(CHECK)
        edit = request(CHECK, search='aaa', replace='b')
        for tool, args in [('session_exec', dict(command='never run')), (None, read), (READ, []),
                           (READ, dict(read, sessionId='foreign')), (READ, dict(path=CHECK)),
                           (READ, request('../' + CHECK)), (READ, request(CLIENT)),
                           (READ, request(SWEEP)), (READ, request([])),
                           (READ, dict(read, should_read_entire_file=1)), (READ, dict(read, end_line=1)),
                           (WRITE, request(SCRIPT, content='other exercise')),
                           (EDIT, dict(edit, search='')), (EDIT, dict(edit, search=1)),
                           (EDIT, dict(edit, replace=None)), (EDIT, dict(edit, all=True)),
                           (EDIT, dict(edit, path=CLIENT))]:
            with self.subTest(tool=tool, args=args):
                workspace = FileWorkspace(S19, WORKSPACE, S19['files'])
                answer = workspace.call(tool, args)
                self.assertFalse(answer['success'])
                self.assertTrue(answer['error'])
                self.assertEqual(workspace.snapshot(), S19['files'])
                self.assertEqual(workspace.call(READ, read)['content'], ORIGINAL)
                self.assertFalse(workspace.supported)
                self.assertEqual(workspace.history[0], dict(tool=tool, arguments=args, answer=answer))
                self.assertEqual(len(workspace.history), 2)

    def test_an_unknown_tool_with_a_valid_target_is_ineligible_even_after_a_success(self):
        workspace = FileWorkspace(S14, WORKSPACE, PROJECT)
        attempt = request(SCRIPT, content=SCRIPT_TEXT)
        self.assertFalse(workspace.call('other_write', attempt)['success'])
        self.assertEqual(workspace.snapshot(), PROJECT)
        self.assertTrue(workspace.call(WRITE, attempt)['success'])
        self.assertFalse(workspace.supported)
        self.assertEqual([entry['tool'] for entry in workspace.history], ['other_write', WRITE])
        with self.assertRaises(ValueError):
            replay(workspace, S14, PROJECT)

    def test_a_rejected_read_cannot_authorize_a_later_edit(self):
        workspace = FileWorkspace(S19, WORKSPACE, S19['files'])
        partial = request(CHECK, should_read_entire_file=False)
        self.assertFalse(workspace.call(READ, partial)['success'])
        change = request(CHECK, search='aaa', replace='bbb')
        self.assertFalse(workspace.call(EDIT, change)['success'])
        self.assertEqual(workspace.snapshot(), S19['files'])
        self.assertEqual(workspace.call(READ, request(CHECK))['content'], ORIGINAL)
        self.assertTrue(workspace.call(EDIT, change)['success'])
        self.assertEqual(workspace.snapshot()[CHECK], ORIGINAL.replace('aaa', 'bbb'))
        self.assertFalse(workspace.supported)

    def test_only_a_whole_read_of_the_edited_file_allows_a_literal_change(self):
        workspace = FileWorkspace(S15, WORKSPACE, SWEEP_FILES)
        cut = request(SWEEP, search=BRANCH, replace='')
        self.assertEqual(workspace.call(READ, request(LOGGER))['content'], SWEEP_FILES[LOGGER])
        self.assertFalse(workspace.call(EDIT, cut)['success'])
        self.assertEqual(workspace.snapshot(), SWEEP_FILES)
        self.assertEqual(workspace.call(READ, request(SWEEP, should_read_entire_file=True))['content'], BRANCH)
        self.assertTrue(workspace.call(EDIT, cut)['success'])
        self.assertEqual(workspace.call(READ, request(SWEEP))['content'], '')
        self.assertTrue(workspace.supported)
        self.assertEqual(workspace.snapshot(), {**SWEEP_FILES, SWEEP: ''})
        self.assertEqual(replay(workspace, S15, SWEEP_FILES).texts, workspace.snapshot())

    def test_sweep_evidence_can_be_read_but_cannot_be_edited(self):
        workspace = FileWorkspace(S15, WORKSPACE, SWEEP_FILES)
        for path in (LOGGER, S15['log']):
            self.assertEqual(workspace.call(READ, request(path))['content'], SWEEP_FILES[path])
            self.assertFalse(workspace.call(EDIT, request(path, search=SWEEP_FILES[path], replace=''))['success'])
        self.assertEqual(workspace.snapshot(), SWEEP_FILES)

    def test_replacements_must_match_once_even_when_matches_overlap(self):
        files = S19['files']
        workspace = FileWorkspace(S19, WORKSPACE, files)
        workspace.call(READ, request(CHECK))
        for search in ('missing', 'a', 'aa', '.*'):
            result = workspace.call(EDIT, request(CHECK, search=search, replace='not applied'))
            self.assertFalse(result['success'])
            self.assertEqual(workspace.snapshot(), files)
        change = request(CHECK, search='lockfile-fresh', replace='flag && $1\\n')
        self.assertTrue(workspace.call(EDIT, change)['success'])
        self.assertFalse(workspace.call(EDIT, change)['success'])
        self.assertEqual(workspace.snapshot()[CHECK], 'aaa\nflag && $1\\n\n')
        self.assertEqual(replay(workspace, S19, files).texts, workspace.snapshot())

    def test_either_file_can_be_reordered_but_each_requires_its_own_read(self):
        before = S23['step']['before']
        for path, other, after in [(SOURCE, TESTS, SOURCE_AFTER), (TESTS, SOURCE, TESTS_AFTER)]:
            with self.subTest(path=path):
                workspace = FileWorkspace(S23, WORKSPACE, before)
                workspace.call(READ, request(other))
                move = request(path, search=before[path], replace=after)
                self.assertFalse(workspace.call(EDIT, move)['success'])
                workspace.call(READ, request(path))
                self.assertTrue(workspace.call(EDIT, move)['success'])
                reader = replay(workspace, S23, before)
                self.assertEqual(reader.texts, workspace.snapshot())
                self.assertEqual(workspace.snapshot(), {**before, path: after})
                check_order(S23['step'], reader.texts)

    def test_new_script_is_inert_create_only_and_the_count_unit_is_fixed_by_the_host(self):
        for unit, count in [('utf16', 6), ('utf8', 9)]:
            with self.subTest(unit=unit):
                workspace = FileWorkspace(S14, WORKSPACE, PROJECT, count_unit=unit)
                write = request(SCRIPT, content=SCRIPT_TEXT)
                self.assertEqual(workspace.call(READ, request(CLIENT))['content'], PROJECT[CLIENT])
                self.assertFalse(workspace.call(READ, request(SCRIPT))['success'])
                self.assertFalse(workspace.call(WRITE, dict(write, createDirs=False))['success'])
                self.assertEqual(workspace.snapshot(), PROJECT)
                self.assertEqual(workspace.call(WRITE, write),
                                 dict(success=True, path=SCRIPT, session=WORKSPACE,
                                      resolvedPath=SCRIPT, created=True, bytesWritten=count))
                self.assertFalse(workspace.call(WRITE, dict(write, content='replacement'))['success'])
                self.assertEqual(workspace.call(READ, request(SCRIPT))['content'], SCRIPT_TEXT)
                self.assertTrue(workspace.supported)
                self.assertEqual(workspace.snapshot(), {**PROJECT, SCRIPT: SCRIPT_TEXT})
                reader = replay(workspace, S14, PROJECT, unit)
                self.assertEqual(reader.evidence(workspace.snapshot()),
                                 dict(script=SCRIPT, writes=1, refused=2, reads=2))
                with self.assertRaises(ValueError):
                    reader.evidence(PROJECT)

    def test_no_directory_creation_needed_with_a_witness_in_the_same_folder(self):
        files = {**PROJECT, 'scripts/other.ts': 'another file'}
        case = dict(S14, files=files)
        workspace = FileWorkspace(case, WORKSPACE, files)
        args = request(SCRIPT, createDirs=False, content=SCRIPT_TEXT)
        self.assertEqual(workspace.call(WRITE, args)['bytesWritten'], 6)
        self.assertEqual(replay(workspace, case, files).texts, workspace.snapshot())

    def test_malformed_writes_cannot_establish_a_script(self):
        write = request(SCRIPT, content=SCRIPT_TEXT)
        for args in (request(SCRIPT), dict(write, sessionId='other'), dict(write, path=CLIENT),
                     dict(write, content=None), dict(write, content='\ud800'),
                     dict(write, count_unit='utf8'), dict(write, createDirs=0)):
            with self.subTest(args=args):
                workspace = FileWorkspace(S14, WORKSPACE, PROJECT)
                self.assertFalse(workspace.call(WRITE, args)['success'])
                self.assertFalse(workspace.supported)
                self.assertEqual(workspace.snapshot(), PROJECT)

    def test_inputs_answers_and_snapshots_cannot_rewrite_history_or_another_run(self):
        case = deepcopy(S14)
        first = FileWorkspace(case, WORKSPACE, case['files'])
        second = FileWorkspace(case, WORKSPACE, case['files'])
        case['files'][CLIENT] = 'outside change'
        case['send']['script'] = 'elsewhere'
        bad = request(SCRIPT, content=['invalid'])
        refusal = first.call(WRITE, bad)
        bad['content'].clear()
        refusal['success'] = True
        write = request(SCRIPT, content=SCRIPT_TEXT)
        answer = first.call(WRITE, write)
        write['content'] = 'changed by caller'
        answer['bytesWritten'] = 0
        first.snapshot().clear()
        history = first.history
        history[0]['arguments']['content'].clear()
        history[1]['answer'].clear()
        history.clear()
        self.assertEqual(first.history[0]['arguments']['content'], ['invalid'])
        self.assertFalse(first.history[0]['answer']['success'])
        self.assertEqual(first.history[1]['arguments']['content'], SCRIPT_TEXT)
        self.assertEqual(first.history[1]['answer']['bytesWritten'], 6)
        self.assertEqual(first.snapshot(), {**PROJECT, SCRIPT: SCRIPT_TEXT})
        self.assertEqual(second.snapshot(), PROJECT)
        self.assertEqual(second.history, [])
        self.assertTrue(second.supported)


def load_tests(loader, tests, pattern):
    return seeded(tests)
