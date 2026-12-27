import contextlib, hashlib, os, shutil, tempfile, threading, unittest
from pathlib import Path
from unittest.mock import patch
from agent import paired_controller as pc, paired_featurebench as fb, paired_runner as pr
from agent.paired_featurebench_data import Artifact

PATCH = b'diff --git a/x b/x\n'
TREE = 'e' * 40
INPUT = hashlib.sha256(b'x').hexdigest()
PUBLIC = tempfile.mkdtemp(prefix='public-')
Path(PUBLIC, 'in.md').write_bytes(b'x')
Path(PUBLIC, 'instruction.md').write_bytes(b'fix it')
Path(PUBLIC, 'workspace.tar.gz').write_bytes(b'archive')
PROMPT_PIN = hashlib.sha256(b'fix it').hexdigest()
ARCHIVE_PIN = hashlib.sha256(b'archive').hexdigest()
PASS = dict(verdict=dict(verdict="pass"), digest="d")
FAIL = dict(verdict=dict(verdict="fail"), digest="d")
HOLD = dict(verdict=dict(verdict="hold"), digest="d")
RECORDS = {k: dict(task=k, ready=True, launch=False, baseRevision='9' * 40, stagedTreeDigest='7' * 40, baselineTreeOid='6' * 40,
                   workerImageDigest='sha256:' + 'f' * 64, trustedImageDigest='sha256:' + 'e' * 64, protectedFilesDigest='d' * 64, publicInputs={'in.md': INPUT, 'instruction.md': PROMPT_PIN,
                                                                                'workspace.tar.gz': ARCHIVE_PIN}) for k in pc.ACTIVE_KEYS}
RETIRED = lambda root, ws: pr.verify_retired(root, ws, holders=lambda r: [], naming=lambda r: [])
TREE = '7' * 40
SAME = lambda ws: TREE
DIGESTS = {k: dict(baseSha256='b' * 64, graderSha256='c' * 64) for k in pc.ACTIVE_KEYS}


def entry(i, arm, task='F1', pair='p1'):
    return dict(blindId=f'{i:032x}', arm=arm, task=task, pair=pair, provider='claude', modelCandidate='m',
                effort='low')


class Fakes:
    """Stands in for #4068 open_case, #4070 run_client and the mt#5653 grader; records what each one saw."""

    def __init__(self, status='completed', grader_error=None, close_leaves_workspace=False):
        self.status, self.grader_error, self.leave = status, grader_error, close_leaves_workspace
        self.client_calls, self.grader_calls, self.order = [], [], []

    @contextlib.contextmanager
    def opener(self, *, manifest, case_id, root):
        ws = Path(root) / 'w'
        ws.mkdir()
        case = type('Case', (), dict(workspace=ws, prompt='fix it', dev=True))()
        self.order.append('open')
        try:
            yield case
        finally:
            if not self.leave:
                shutil.rmtree(ws)
            self.order.append('close')

    def client(self, **kw):
        self.client_calls.append(kw)
        self.order.append('client')
        return dict(status=self.status)

    def submission(self, case):
        return PATCH, TREE

    def grader(self, handoff, candidate, **kw):
        self.order.append('grader')
        self.grader_calls.append((handoff, candidate, kw, Path(kw['worker_writable'][0]).exists()))
        if self.grader_error:
            raise self.grader_error
        return dict(blindId=handoff['blindId'], sealed=PASS)


def run(f, e, workroot):
    return pr.run_entry(e, manifest='m.json', case_ids={k: k for k in pc.ACTIVE_KEYS}, digests=DIGESTS,
                        workroot=workroot, opener=f.opener, client=f.client, submission=f.submission,
                        grader=f.grader, grader_writable=['/grader/out'], env={'PATH': '/bin'},
                        records=RECORDS, public_root=PUBLIC, retired=RETIRED, observed_tree=SAME)


class RunEntry(unittest.TestCase):
    def setUp(self):
        self._d = tempfile.TemporaryDirectory()
        self.addCleanup(self._d.cleanup)
        self.work = self._d.name

    def test_client_runs_in_probe_mode_only_and_grader_runs_after_retirement(self):
        f = Fakes()
        out = run(f, entry(1, 'stock'), self.work)
        self.assertEqual(out['status'], 'completed')
        self.assertEqual(f.client_calls[0]['mode'], 'probe')
        self.assertEqual(f.order, ['open', 'client', 'close', 'grader'])

    def test_grader_sees_no_arm_provider_or_schedule_data(self):
        f = Fakes()
        run(f, entry(1, 'minsky'), self.work)
        handoff, candidate, kw, _ = f.grader_calls[0]
        self.assertEqual(sorted(handoff), sorted(pc.HANDOFF_FIELDS))
        self.assertEqual(candidate, PATCH)
        self.assertEqual(handoff['patchSha256'], hashlib.sha256(PATCH).hexdigest())
        self.assertEqual(kw['retirement'], dict(blindId=handoff['blindId'], workerRetired=True))
        flat = repr((handoff, kw))
        for secret in ('minsky', 'stock', 'claude', 'low', 'p1'):
            self.assertNotIn(f"'{secret}'", flat)

    def test_the_submission_record_is_kept_for_the_operator_and_never_reaches_the_grader(self):
        f, record = Fakes(), dict(protected=['tests/conftest.py'], ignored=['x.pyc'])
        f.submission = lambda case: (PATCH, TREE, record)
        out = run(f, entry(1, 'stock'), self.work)
        self.assertEqual((out['status'], out['submission']), ('completed', record))
        self.assertNotIn('conftest', repr(f.grader_calls))

    def test_non_completed_client_is_invalid_and_never_graded(self):
        for status in ('invalid', 'timeout'):
            f = Fakes(status=status)
            out = run(f, entry(1, 'stock'), self.work)
            self.assertEqual(out['status'], 'invalid')
            self.assertEqual(f.grader_calls, [])

    def test_surviving_workspace_or_holding_process_blocks_grading(self):
        f = Fakes(close_leaves_workspace=True)
        out = run(f, entry(1, 'stock'), self.work)
        self.assertEqual(out['reason'], 'worker retirement not verified')
        self.assertEqual(f.grader_calls, [])
        self.assertFalse(pr.verify_retired('/r', '/nonexistent', holders=lambda r: [4242]))
        self.assertFalse(pr.verify_retired('/r', '/nonexistent', holders=lambda r: [], naming=lambda r: [7]))
        self.assertTrue(pr.verify_retired('/r', '/nonexistent', holders=lambda r: [], naming=lambda r: []))

    def test_launched_workspace_must_match_staged_tree(self):
        f = Fakes()
        out = pr.run_entry(entry(1, 'stock'), manifest='m', case_ids={k: k for k in pc.ACTIVE_KEYS},
                           digests=DIGESTS, workroot=self.work, opener=f.opener, client=f.client,
                           submission=f.submission, grader=f.grader, grader_writable=[], records=RECORDS,
                           public_root=PUBLIC, observed_tree=lambda ws: '0' * 40, retired=RETIRED,
                           env={'PATH': '/bin'})
        self.assertEqual(out['reason'], 'launched workspace differs from staged tree')
        self.assertEqual(f.client_calls, [])

    def test_tree_oid_ignores_service_dir_and_tracks_content(self):
        with tempfile.TemporaryDirectory() as d:
            Path(d, 'a.txt').write_text('1')
            first = pr.tree_oid(Path(d))
            Path(d, '.bench').mkdir()
            Path(d, '.bench', 'x').write_text('ignored')
            self.assertEqual(pr.tree_oid(Path(d)), first)
            Path(d, 'a.txt').write_text('2')
            self.assertNotEqual(pr.tree_oid(Path(d)), first)

    def test_unverified_inputs_stop_before_any_client_starts(self):
        f = Fakes()
        bad = {**RECORDS, 'F1': {**RECORDS['F1'], 'publicInputs': {'in.md': '8' * 64}}}
        out = pr.run_entry(entry(1, 'stock'), manifest='m', case_ids={}, digests=DIGESTS, workroot=self.work,
                           opener=f.opener, client=f.client, submission=f.submission, grader=f.grader,
                           grader_writable=[], records=bad, public_root=PUBLIC, env={'PATH': '/bin'}, observed_tree=SAME)
        self.assertEqual(out['status'], 'invalid')
        self.assertEqual(f.client_calls, [])
        self.assertEqual(f.order, [])

    def test_join_scores_from_committed_seals_only(self):
        ents = [entry(1, 'stock', pair='p'), entry(2, 'minsky', pair='p')]
        outcomes = {e['blindId']: dict(status='completed', sealed=FAIL) for e in ents}
        seals = {e['blindId']: PASS for e in ents}
        scored, _ = pr.join_pairs(ents, outcomes, seals, pr.seal_commitment(seals))
        self.assertEqual(scored, {'p': {'stock': True, 'minsky': True}})

    def test_join_refuses_seals_changed_after_commitment(self):
        seals = {'a' * 32: PASS}
        c = pr.seal_commitment(seals)
        with self.assertRaises(pc.Rejected):
            pr.join_pairs([], {}, {'a' * 32: FAIL}, c)

    def test_grader_failure_is_invalid_not_a_failed_solve(self):
        out = run(Fakes(grader_error=RuntimeError('teardown failed')), entry(1, 'stock'), self.work)
        self.assertEqual((out['status'], out['reason']), ('invalid', 'RuntimeError'))

    def test_wrong_blind_id_from_grader_is_invalid(self):
        f = Fakes()
        f.grader = lambda h, c, **kw: dict(blindId='0' * 32, sealed={})
        self.assertEqual(run(f, entry(1, 'stock'), self.work)['status'], 'invalid')

    def test_credential_shaped_environment_is_rejected(self):
        with self.assertRaises(pc.Rejected):
            pr.check_env({'PATH': '/bin', 'ANTHROPIC_API_KEY': 'x'})
        pr.check_env({'PATH': '/bin', 'HOME': '/tmp/h'})

    def test_private_roots_are_0700(self):
        root = pr._private_root(self.work)
        self.assertEqual(root.stat().st_mode & 0o777, 0o700)


class Submission(unittest.TestCase):
    base = {'src/a.py': (False, b'one\n'), 'src/gone.py': (False, b'x\n'), 'run.sh': (False, b'#!/bin/sh\n')}

    def test_patch_covers_edit_deletion_mode_change_and_binary_addition(self):
        tree = {'src/a.py': (False, b'two\n'), 'run.sh': (True, b'#!/bin/sh\n'), 'new.bin': (False, b'\x00\x01\xff')}
        patch, oid = pr.submission_from_trees(self.base, tree)
        text = patch.decode('utf-8', 'replace')
        for needle in ('deleted file mode', 'new mode 100755', 'GIT binary patch', '+two'):
            self.assertIn(needle, text)
        self.assertRegex(oid, '^[0-9a-f]{40}$')

    def test_same_tree_gives_empty_patch_and_deterministic_oid(self):
        p1, o1 = pr.submission_from_trees(self.base, dict(self.base))
        p2, o2 = pr.submission_from_trees(self.base, dict(self.base))
        self.assertEqual((p1, o1), (p2, o2))
        self.assertEqual(p1, b'')

    def test_oid_changes_with_content(self):
        _, a = pr.submission_from_trees(self.base, dict(self.base))
        _, b = pr.submission_from_trees(self.base, {**self.base, 'src/a.py': (False, b'z\n')})
        self.assertNotEqual(a, b)


class RealAdapters(unittest.TestCase):
    def test_merged_adapters_expose_the_interfaces_the_runner_calls(self):
        import inspect
        seams = pr.real_adapters()
        self.assertEqual(sorted(seams), ['client', 'opener', 'submission'])
        self.assertTrue({'workspace', 'root', 'prompt', 'dev', 'provider', 'model', 'effort', 'arm', 'mode'}
                        <= set(inspect.signature(seams['client']).parameters))
        self.assertTrue({'manifest', 'case_id', 'root'} <= set(inspect.signature(seams['opener']).parameters))

    def test_real_opener_passes_the_frozen_prompt_check(self):
        f = Fakes()
        f.opener = pr.real_adapters()['opener']
        prompt = Path(PUBLIC, 'instruction.md').read_text()
        artifact = Artifact(run={}, task={}, prompt=prompt,
                            base={'src.py': (False, b'x = 1\n')}, dirs=[], inputs={}, steps=[])
        with tempfile.TemporaryDirectory() as workroot, \
                patch.object(fb, 'load_case', return_value=artifact), \
                patch.object(fb.runtime, 'admit'):
            result = run(f, entry(1, 'stock'), workroot)

        self.assertEqual(result['status'], 'completed', result)
        self.assertEqual([call['prompt'] for call in f.client_calls], [prompt])
        self.assertFalse(f.client_calls[0]['dev'])
        self.assertEqual(result['sealed'], PASS)

    def test_real_run_client_refuses_live_mode(self):
        r = pr.real_adapters()['client'](workspace=Path('/nonexistent'), root=Path('/nonexistent'), prompt='p',
                                         dev=True, provider='claude', model='m', effort='low', arm='stock',
                                         mode='live')
        self.assertEqual(r['status'], 'invalid')


V2 = Path('/Users/edobry/.local/share/minsky-eval-runs/featurebench-v2.M2b3YSj4')


@unittest.skipUnless(V2.is_dir(), 'frozen v2 operator directory not present')
class FrozenCases(unittest.TestCase):
    def test_merged_adapter_loads_all_six_frozen_cases_and_prompts_match_pins(self):
        import json
        from agent.paired_featurebench_data import load_case
        m = json.loads((V2 / 'manifest.json').read_text())
        root = Path(m['sourceRoot'])
        for t in pc.select_cases(m):
            art = load_case(root / 'mt5546' / 'manifest.json', t['id'])
            pin = t['files'][t['prompt']]
            self.assertEqual(hashlib.sha256(art.prompt.encode()).hexdigest(), pin, t['key'])
            self.assertTrue(art.base, t['key'])


Interrupted_or_timeout = (pr.Interrupted, TimeoutError)


class RunPlan(unittest.TestCase):
    def setUp(self):
        self._d = tempfile.TemporaryDirectory()
        self.addCleanup(self._d.cleanup)
        self.f = Fakes()
        self.sched = [entry(1, 'stock', pair='pA'), entry(2, 'minsky', pair='pA'),
                      entry(3, 'stock', task='F2', pair='pB'), entry(4, 'minsky', task='F2', pair='pB')]
        self.manifest = dict(launch=True, pins={'a': '1' * 64})
        self._locks = tempfile.TemporaryDirectory()
        self.addCleanup(self._locks.cleanup)
        self.seams = dict(lock_dir=self._locks.name, observed_tree=SAME, records=RECORDS, public_root=PUBLIC, retired=RETIRED, case_ids={k: k for k in pc.ACTIVE_KEYS}, digests=DIGESTS, workroot=self._d.name,
                          opener=self.f.opener, client=self.f.client, submission=self.f.submission,
                          grader=self.f.grader, grader_writable=['/g'], env={'PATH': '/bin'})
        self.ok = dict(approvals=dict(launch=True, approver='e', scheduleSha256=pc.schedule_digest(self.sched)),
                       evidence=dict(accounting=dict(complete=True), isolation=dict(complete=True)),
                       pins_now={'a': '1' * 64})

    def test_disabled_plan_starts_nothing(self):
        with self.assertRaises(pc.Rejected):
            pr.run_plan({**self.manifest, 'launch': False}, self.sched, **self.ok, **self.seams)
        self.assertEqual(self.f.order, [])

    def test_plan_runs_only_while_holding_both_study_locks(self):
        import fcntl
        held = []

        def probing_client(**kw):
            for name in pr.LOCKS:
                with open(Path(self._locks.name, name), 'a+') as f:
                    try:
                        fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        held.append(False)
                    except BlockingIOError:
                        held.append(True)
            return dict(status='completed')

        pr.run_plan(self.manifest, self.sched, **self.ok, **{**self.seams, 'client': probing_client})
        self.assertTrue(held and all(held))
        with pr.study_locks(self._locks.name, wait_s=0):
            pass

    def test_busy_locks_fail_before_any_worker_starts(self):
        with pr.study_locks(self._locks.name):
            with self.assertRaises(Interrupted_or_timeout):
                pr.run_plan(self.manifest, self.sched, lock_wait_s=0, **self.ok,
                            **{k: v for k, v in self.seams.items() if k != 'lock_dir'}, lock_dir=self._locks.name)
        self.assertEqual(self.f.order, [])

    def test_full_plan_scores_complete_pairs(self):
        _, scored, invalid, _c = pr.run_plan(self.manifest, self.sched, **self.ok, **self.seams)
        self.assertEqual((sorted(scored), invalid), (['pA', 'pB'], {}))

    def test_interruption_never_scores_a_half_pair(self):
        calls = []

        def interrupting(handoff, candidate, **kw):
            calls.append(handoff['blindId'])
            if len(calls) == 2:
                raise KeyboardInterrupt
            return dict(blindId=handoff['blindId'], sealed=PASS)

        seams = {**self.seams, 'grader': interrupting}
        with self.assertRaises(pr.Interrupted) as cm:
            pr.run_plan(self.manifest, self.sched, **self.ok, **seams)
        self.assertEqual(cm.exception.scored, {})
        self.assertEqual(sorted(cm.exception.invalid), ['pA', 'pB'])

    def test_failed_arm_makes_pair_invalid_others_still_scored(self):
        real, seen = self.f.client, []

        def client(**kw):
            seen.append(kw)
            return dict(status='invalid') if len(seen) == 2 else real(**kw)

        seams = {**self.seams, 'client': client}
        _, scored, invalid, _c = pr.run_plan(self.manifest, self.sched, **self.ok, **seams)
        self.assertEqual((list(scored), list(invalid)), (['pB'], ['pA']))


class Locks(unittest.TestCase):
    def test_locks_are_exclusive_and_ordered(self):
        with tempfile.TemporaryDirectory() as d:
            with pr.study_locks(d):
                self.assertTrue(all(Path(d, n).exists() for n in pr.LOCKS))
                with self.assertRaises(TimeoutError):
                    with pr.study_locks(d, wait_s=0, sleep=lambda s: None):
                        pass
            with pr.study_locks(d, wait_s=0):
                pass
        self.assertEqual(pr.LOCKS, ('architecture-probes.lock', 'hard51-tools.lock'))


class RealGraderShape(unittest.TestCase):
    def test_resolution_comes_only_from_pass_or_fail(self):
        self.assertIs(pr.resolved_from_seal(PASS), True)
        self.assertIs(pr.resolved_from_seal(FAIL), False)
        self.assertIsNone(pr.resolved_from_seal(HOLD))
        self.assertIsNone(pr.resolved_from_seal(None))
        self.assertIsNone(pr.resolved_from_seal(dict(resolved=True)))

    def test_bound_grade_job_gets_handoff_tree_and_separate_storage(self):
        seen = {}

        def grade_job(job, **kw):
            seen.update(job=job, **kw)
            return dict(blindId=job['handoff']['blindId'], verdict=dict(verdict='pass'), digest='d')
        grader = pr.bind_grade_job(grade_job, image='img', spec={}, secret=b's')
        handoff = dict(blindId='a' * 32, treeOid=TREE)
        out = grader(handoff, PATCH, retirement=dict(blindId='a' * 32, workerRetired=True),
                     grader_writable=['/g'], worker_writable=['/w'])
        self.assertEqual(out['blindId'], 'a' * 32)
        self.assertEqual(out['sealed']['verdict'], dict(verdict='pass'))
        self.assertEqual((seen['tree'], seen['image'], seen['storage']), (TREE, 'img', dict(grader=['/g'], worker=['/w'])))
        self.assertEqual(seen['job']['candidate'], PATCH)

    def test_hold_seal_invalidates_the_pair(self):
        entries = [dict(blindId='a' * 32, pair=1, arm='stock', task='F1'),
                   dict(blindId='b' * 32, pair=1, arm='full', task='F1')]
        outcomes = {e['blindId']: dict(status='completed', sealed=HOLD) for e in entries}
        seals = {b: o['sealed'] for b, o in outcomes.items()}
        scored, invalid = pr.join_pairs(entries, outcomes, seals, pr.seal_commitment(seals))
        self.assertEqual(scored, {})
        self.assertTrue(invalid)


class LeakSurface(unittest.TestCase):
    def test_attributes_leaks_by_field_and_ignores_storage_paths(self):
        calls = []

        class G:
            def grade_candidate(self, handoff, candidate, **kw):
                calls.append(kw)
                return dict(blindId=handoff['blindId'], sealed={})
        surface = pr.Surface(G(), ['minsky', 'claude'])
        handoff = dict(blindId='a' * 32, task='F1')
        with self.assertRaises(ValueError):
            surface(handoff, b'--- a/x\n+claude\n', retirement=dict(blindId='a' * 32),
                    grader_writable=['/runs/minsky-eval/g'], worker_writable=['/runs/minsky-eval/w'])
        self.assertEqual(calls, [])  # the grader never saw the leaking candidate
        self.assertEqual(surface.seen[0]['leaks'], ['candidate:claude'])
        surface(handoff, b'clean', retirement=dict(blindId='a' * 32), grader_writable=['/m'], worker_writable=['/n'])
        self.assertEqual(surface.seen[1]['leaks'], [])
        self.assertEqual(len(calls), 1)



class FrozenPromptBoundary(unittest.TestCase):
    """The bytes handed to the native client are the frozen task bytes, for both arms."""

    def setUp(self):
        self._d = tempfile.TemporaryDirectory()
        self.addCleanup(self._d.cleanup)

    def test_both_arms_receive_exactly_the_frozen_bytes(self):
        for i, arm in enumerate(('stock', 'minsky'), 1):
            f = Fakes()
            out = run(f, entry(i, arm), self._d.name)
            self.assertEqual(out['status'], 'completed', arm)
            self.assertEqual(f.client_calls[0]['prompt'].encode(), b'fix it', arm)

    def test_case_that_appends_guidance_is_refused_before_any_client(self):
        f = Fakes()

        @contextlib.contextmanager
        def appending(**kw):
            with Fakes.opener(f, **kw) as case:
                case.prompt = 'fix it' + '\nRun ./dev for checks.\n'
                yield case
        f.opener = appending
        out = run(f, entry(1, 'stock'), self._d.name)
        self.assertEqual((out['status'], f.client_calls, f.grader_calls), ('invalid', [], []))
        self.assertIn('frozen', out['reason'])

    def test_missing_prompt_pin_is_refused_before_any_client(self):
        f = Fakes()
        records = {**RECORDS, 'F1': {**RECORDS['F1'], 'publicInputs': {'in.md': INPUT}}}
        out = pr.run_entry(entry(1, 'stock'), manifest='m.json', case_ids={k: k for k in pc.ACTIVE_KEYS},
                           digests=DIGESTS, workroot=self._d.name, opener=f.opener, client=f.client,
                           submission=f.submission, grader=f.grader, grader_writable=['/g'],
                           env={'PATH': '/bin'}, records=records, public_root=PUBLIC, retired=RETIRED,
                           observed_tree=SAME)
        self.assertEqual((out['status'], f.client_calls), ('invalid', []))

    def test_swapped_prompt_bytes_are_refused(self):
        other = tempfile.mkdtemp(prefix='public-')
        for name in ('in.md', 'workspace.tar.gz'):
            shutil.copy(Path(PUBLIC, name), other)
        Path(other, 'instruction.md').write_bytes(b'other task')
        f = Fakes()
        out = pr.run_entry(entry(1, 'stock'), manifest='m.json', case_ids={k: k for k in pc.ACTIVE_KEYS},
                           digests=DIGESTS, workroot=self._d.name, opener=f.opener, client=f.client,
                           submission=f.submission, grader=f.grader, grader_writable=['/g'],
                           env={'PATH': '/bin'}, records=RECORDS, public_root=other, retired=RETIRED,
                           observed_tree=SAME)
        self.assertEqual((out['status'], f.client_calls), ('invalid', []))
        shutil.rmtree(other)


@unittest.skipUnless(V2.is_dir(), 'frozen v2 operator directory not present')
class StudyPathPrompt(unittest.TestCase):
    def test_study_path_launches_pinned_bytes_and_default_path_is_unchanged(self):
        import json
        from agent import paired_featurebench as fb
        from agent.paired_featurebench_data import load_case
        m = json.loads((V2 / 'manifest.json').read_text())
        root = Path(m['sourceRoot'])
        for t in pc.select_cases(m):
            art = load_case(root / 'mt5546' / 'manifest.json', t['id'])
            exact = fb.Case(Path('/nonexistent'), art, True)
            self.assertEqual(exact.prompt.encode(), (root / t['prompt']).read_bytes(), t['key'])
            self.assertFalse(exact.dev, t['key'])
            default = fb.Case(Path('/nonexistent'), art)
            self.assertTrue(default.prompt.startswith(art.prompt) and './dev' in default.prompt, t['key'])
            self.assertTrue(default.dev, t['key'])


class GraderContract(unittest.TestCase):
    DESC = dict(baseArchiveSha256=ARCHIVE_PIN)

    def test_archive_bytes_come_only_from_the_pinned_matching_input(self):
        self.assertEqual(pr.load_base_archive(RECORDS['F1'], PUBLIC, self.DESC), b'archive')
        with self.assertRaises(pc.Rejected):
            pr.load_base_archive(RECORDS['F1'], PUBLIC, dict(baseArchiveSha256='0' * 64))
        with self.assertRaises(pc.Rejected):
            pr.load_base_archive({**RECORDS['F1'], 'publicInputs': {'in.md': INPUT}}, PUBLIC, self.DESC)
        d = tempfile.mkdtemp(prefix='public-')
        Path(d, 'workspace.tar.gz').write_bytes(b'tampered')
        with self.assertRaises(pc.Rejected):
            pr.load_base_archive(RECORDS['F1'], d, self.DESC)
        shutil.rmtree(d)

    def test_earlier_grader_api_is_refused(self):
        class Old:
            def __init__(self, *, task, image, spec, descriptor_bytes, expectations, tree, secret):
                pass
        with self.assertRaises(pc.Rejected):
            pr.require_grader_contract(Old)

        class Current:
            def __init__(self, *, task, image, image_attestation, spec, descriptor_bytes, expectations, tree,
                         secret, base_archive, inspect=None):
                pass
        self.assertIs(pr.require_grader_contract(Current), Current)

    def test_real_grader_refuses_wrong_archive_and_mismatched_image(self):
        import importlib, json
        for extra in filter(None, os.environ.get('PAIRED_GRADER_DIR', '').split(os.pathsep)):
            import agent
            if extra not in agent.__path__:
                agent.__path__.append(extra)
        try:
            br = importlib.import_module('agent.blind_runner')
            bh = importlib.import_module('agent.blind_handoff')
        except ImportError:
            self.skipTest('mt#5653 grader modules not importable (set PAIRED_GRADER_DIR)')
        pr.require_grader_contract(br.Grader)
        image = 'sha256:' + 'a' * 64
        manifest = 'sha256:' + 'b' * 64
        desc = json.dumps(dict(baseArchiveSha256=ARCHIVE_PIN, graderImage='repo@' + manifest)).encode()
        att = dict(id=image, repo='repo@' + manifest, manifest=manifest)
        kw = dict(task='F1', image=image, spec={}, descriptor_bytes=desc, expectations={}, tree=TREE,
                  secret=b's', base_archive=b'archive')
        br.Grader(image_attestation=att, inspect=lambda i: image, **kw)  # exact bytes and image are accepted
        with self.assertRaises(bh.HandoffError):
            br.Grader(image_attestation=att, inspect=lambda i: image, **{**kw, 'base_archive': b'other'})
        with self.assertRaises(bh.HandoffError):
            br.Grader(image_attestation=att, inspect=lambda i: 'sha256:' + 'c' * 64, **kw)
        with self.assertRaises(bh.HandoffError):
            br.Grader(image_attestation=dict(att, id='sha256:' + 'c' * 64), inspect=lambda i: image, **kw)


class RecordIdentityAndPaths(unittest.TestCase):
    def setUp(self):
        self._d = tempfile.TemporaryDirectory()
        self.addCleanup(self._d.cleanup)

    def test_coherent_cross_case_record_is_refused_before_open(self):
        f = Fakes()
        swapped = {**RECORDS, 'F1': RECORDS['F2']}
        self.assertEqual(swapped['F1']['task'], 'F2')
        out = pr.run_entry(entry(1, 'stock'), manifest='m.json', case_ids={k: k for k in pc.ACTIVE_KEYS},
                           digests=DIGESTS, workroot=self._d.name, opener=f.opener, client=f.client,
                           submission=f.submission, grader=f.grader, grader_writable=['/g'],
                           env={'PATH': '/bin'}, records=swapped, public_root=PUBLIC, retired=RETIRED,
                           observed_tree=SAME)
        self.assertEqual(out['status'], 'invalid')
        self.assertIn('not', out['reason'])
        self.assertEqual((f.order, f.client_calls), ([], []))

    def test_unsafe_pin_paths_are_refused_before_any_read(self):
        outside = tempfile.mkdtemp(prefix='outside-')
        Path(outside, 'instruction.md').write_bytes(b'fix it')
        link_root = tempfile.mkdtemp(prefix='public-')
        os.symlink(Path(PUBLIC, 'instruction.md'), Path(link_root, 'instruction.md'))
        for bad, root in ((str(Path(outside, 'instruction.md')), PUBLIC), ('../' + Path(outside).name + '/instruction.md', PUBLIC),
                          ('instruction.md', link_root)):
            rec = {**RECORDS['F1'], 'publicInputs': {bad: PROMPT_PIN}}
            with self.assertRaises(pc.Rejected, msg=bad):
                pr.frozen_prompt(rec, root)
            with self.assertRaises(pc.Rejected, msg=bad):
                pr.load_base_archive({**rec, 'publicInputs': {bad.replace('instruction.md', 'workspace.tar.gz'): ARCHIVE_PIN}},
                                     root, dict(baseArchiveSha256=ARCHIVE_PIN))
        shutil.rmtree(outside)
        shutil.rmtree(link_root)

    def test_outcome_keeps_the_clients_activation_evidence_and_options(self):
        f = Fakes()

        def client(**kw):
            f.client_calls.append(kw)
            return dict(status='completed', reason='offline protocol verified', evidence=dict(rc=0, hooks=['h']))
        out = pr.run_entry(entry(1, 'minsky'), manifest='m.json', case_ids={k: k for k in pc.ACTIVE_KEYS},
                           digests=DIGESTS, workroot=self._d.name, opener=f.opener, client=client,
                           submission=f.submission, grader=f.grader, grader_writable=['/g'],
                           env={'PATH': '/bin'}, records=RECORDS, public_root=PUBLIC, retired=RETIRED,
                           observed_tree=SAME, client_extra=dict(exact_task=True))
        self.assertEqual(out['activation']['evidence'], dict(rc=0, hooks=['h']))
        self.assertIs(f.client_calls[0]['exact_task'], True)


class ExercisePreflight(unittest.TestCase):
    def test_every_reference_and_blind_control_requires_its_own_decision(self):
        from agent import paired_exercise as ex
        from agent.paired_supervisor import Refused
        image = dict(id='sha256:' + 'a' * 64, repo='repo@sha256:' + 'b' * 64, manifest='sha256:' + 'b' * 64)
        desc = dict(task='F1', baseArchiveSha256=ARCHIVE_PIN, graderImage=image['repo'], phases={}, required={})
        phases = ['prepare', 'reference', 'reference', 'control_grade', 'control_grade', 'control_grade']
        calls, decisions = [], []

        def prepare(*args):
            calls.append('prepare')
            return dict(tree=TREE, reference=b'r', defective=b'd')

        def execute(*args):
            calls.append('reference')
            return dict(markers=dict(TREE=TREE, APPLY_RC='0', CANONICAL_RC='0', GOLD_TESTS_RC='0'),
                        reasons=[], observed={})

        class Grader:
            def grade_candidate(self, *args, **kw):
                calls.append('control_grade')
                return dict(sealed={})

        def check(phase):
            decisions.append(phase)
            if len(decisions) == stop:
                raise Refused('cancelled')

        for stop in range(1, len(phases) + 1):
            with self.subTest(stop=stop):
                calls.clear()
                decisions.clear()
                with self.assertRaises(Refused):
                    ex.controls(image, {}, desc, ex.json.dumps(desc).encode(), b's', Path('/unused'), 'F1', 'v',
                                TREE, b'archive', inspect=lambda i: i, prepare=prepare, execute=execute,
                                check=check, grader_factory=lambda *args: Grader())
                self.assertEqual(decisions, phases[:stop])
                self.assertEqual(calls, phases[:stop - 1])

    def test_wrong_image_is_refused_before_any_control_is_prepared(self):
        import json
        from unittest import mock
        from agent import blind_handoff as bh, paired_exercise as ex
        image = dict(id='sha256:' + 'a' * 64, repo='repo@sha256:' + 'b' * 64, manifest='sha256:' + 'b' * 64)
        desc = dict(baseArchiveSha256=ARCHIVE_PIN, graderImage=image['repo'])
        prepare, run = mock.Mock(), mock.Mock()
        with self.assertRaises(bh.HandoffError):
            ex.controls(image, {}, desc, json.dumps(desc).encode(), b's', Path('/nonexistent'), 'F1', 'v',
                        TREE, b'archive', inspect=lambda i: 'sha256:' + 'c' * 64, prepare=prepare, execute=run, check=self.fail)
        with self.assertRaises(bh.HandoffError):
            ex.controls(image, {}, desc, json.dumps(desc).encode(), b's', Path('/nonexistent'), 'F1', 'v',
                        TREE, b'wrong archive', inspect=lambda i: image['id'], prepare=prepare, execute=run, check=self.fail)
        prepare.assert_not_called()
        run.assert_not_called()


class F6ControlSplit(unittest.TestCase):
    def test_f6_joins_semantic_and_keeps_deletion_as_a_separate_negative_control(self):
        from agent import blind_replay as brp, paired_exercise as ex
        self.assertEqual(ex.JOIN_VARIANT['F6'], 'semantic')
        self.assertEqual({k: v for k, v in ex.JOIN_VARIANT.items() if k != 'F6'},
                         {k: v for k, v in brp.VARIANT.items() if k != 'F6'})
        self.assertEqual(ex.NEGATIVE_VARIANT, dict(F6='deletion'))
        self.assertEqual(brp.VARIANT['F6'], 'deletion')  # the grader's own table is untouched

    def run_negative(self, verdict):
        import json
        from unittest import mock
        from agent import paired_exercise as ex

        class G:
            def grade_candidate(self, handoff, candidate, **kw):
                return dict(blindId=handoff['blindId'], sealed=dict(verdict=verdict))
        with mock.patch.object(ex, 'make_grader', return_value=G()):
            checks = []
            result = ex.negative_control(dict(id='i'), {}, dict(baseArchiveSha256='b' * 64), b'{}', {}, TREE, b's',
                                       Path('/o'), 'F6', b'a', 'deletion',
                                       prepare=lambda image, spec, variant: dict(defective=b'p'), check=checks.append)
        self.assertEqual(checks, ['prepare', 'control_grade'])
        return result

    def test_only_an_evidence_hold_satisfies_the_negative_control(self):
        ok = self.run_negative(dict(verdict='hold', reasons=['evidence: f2p: report unusable']))
        self.assertTrue(ok['expectedHold'])
        for bad in (dict(verdict='fail', reasons=[]), dict(verdict='pass', reasons=[]),
                    dict(verdict='hold', reasons=['phase-incomplete'])):
            self.assertFalse(self.run_negative(bad)['expectedHold'], bad)

    def test_tasks_without_a_negative_variant_have_none(self):
        from agent import paired_exercise as ex
        self.assertIsNone(ex.negative_control(None, None, None, b'', None, TREE, b's', Path('/o'), 'F1', b'', None, check=self.fail))


class WholeSubmissionControls(unittest.TestCase):
    def test_refusal_stops_before_building_candidates(self):
        from agent import paired_exercise as ex
        from agent.paired_supervisor import Refused

        def cancel(phase):
            self.assertEqual(phase, 'prepare')
            raise Refused('cancelled')

        with self.assertRaises(Refused):
            ex.whole_submission_controls({}, {'tests': []}, {}, b'', {}, TREE, b'', Path('/unused'), 'F1',
                                         b'', b'', check=cancel, builder=self.fail)

    def run_controls(self, verdicts):
        from unittest import mock
        from agent import blind_replay as brp, paired_exercise as ex
        jobs = {'r': (b'r', 'pass', ['conftest.py']), 'u': (b'u', 'fail', ['conftest.py'])}
        seen = []

        class G:
            def grade_candidate(self, handoff, candidate, **kw):
                seen.append((handoff['patchSha256'], candidate))
                return dict(blindId=handoff['blindId'], sealed=dict(verdict=verdicts[candidate]))
        with mock.patch.object(ex, 'make_grader', return_value=G()), \
                mock.patch.object(brp, 'whole_submissions', return_value=jobs):
            checks = []
            out = ex.whole_submission_controls(dict(id='i'), dict(tests=['t.py']), dict(baseArchiveSha256='b' * 64), b'{}', {},
                                               TREE, b's', Path('/o'), 'F1', b'a', b'p', check=checks.append)
        self.assertEqual(checks, ['prepare', 'control_grade', 'control_grade'])
        self.assertEqual(seen, [(hashlib.sha256(x).hexdigest(), x) for x in (b'r', b'u')])
        return {k: v['ok'] for k, v in out.items()}

    def test_only_the_expected_verdicts_with_the_exact_left_out_list_are_accepted(self):
        good = dict(submission=dict(leftOut=['conftest.py']))
        passed, failed = dict(good, verdict='pass', reasons=[]), dict(good, verdict='fail', reasons=['f2p:t::a:passed->failed'])
        self.assertEqual(self.run_controls({b'r': passed, b'u': failed}), dict(r=True, u=True))
        self.assertEqual(self.run_controls({b'r': failed, b'u': passed}), dict(r=False, u=False))
        self.assertEqual(self.run_controls({b'r': dict(passed, submission=dict(leftOut=[])),
                                            b'u': dict(failed, reasons=['patch-not-canonical'])}), dict(r=False, u=False))
        hold = dict(verdict='hold', reasons=['evidence: x'], submission=None)
        self.assertEqual(self.run_controls({b'r': hold, b'u': hold}), dict(r=False, u=False))


class CodeRevision(unittest.TestCase):
    def test_revision_names_a_commit_and_the_evals_tree_and_dirty_evals_is_refused(self):
        import subprocess
        from unittest import mock
        from agent import paired_exercise as ex

        calls = []

        def fake(cmd, **kw):
            calls.append(cmd[1:])
            out = {'status': '', 'rev-parse': 'a' * 40}[cmd[1]]
            return type('R', (), dict(stdout=out + '\n'))()
        with mock.patch.object(ex.subprocess, 'run', fake):
            rev = ex.code_revision()
        self.assertEqual(rev, dict(commit='a' * 40, evalsTree='a' * 40))
        self.assertIn(['rev-parse', 'HEAD:evals'], calls)
        with mock.patch.object(ex.subprocess, 'run',
                               lambda cmd, **kw: type('R', (), dict(stdout=' M evals/agent/x.py\n'))()):
            with self.assertRaises(RuntimeError):
                ex.code_revision()


if __name__ == '__main__':
    unittest.main()
