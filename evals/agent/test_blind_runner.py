"""mt#5653: runner/collector tests with a fake container (no Docker, no network, no model, no keys)."""
import base64, hashlib, json, os, tempfile, unittest
from pathlib import Path
from unittest import mock
from agent import blind_grader as bg, blind_handoff as bh, blind_runner as br, blind_replay as rp

SECRET, IMG = b'host-only', 'sha256:' + 'e' * 64
SPEC = dict(id='t', source=['pkg/a.py', 'tests/test_a.py'], tests=['tests/test_a.py'], steps=['echo one'],
            files={'setup_patch.diff': b'', 'test_patch.diff': b''})
DESC = dict(task='F2', commandsForReview=['pytest -rA --tb=short --color=no tests/test_a.py',
                                          'pytest -rA --tb=short --color=no tests/test_b.py'],
            graderImage='reg/img@sha256:' + 'a' * 64, baseArchiveSha256=hashlib.sha256(b'frozen public workspace bytes').hexdigest(), baseRevision='b' * 40, phases=dict(f2p=['t::a'], p2p=['t::b']),
            required=dict(f2p=dict(passed=1), p2p=dict(passed=1, skipped=1)), missingPassIds=dict(f2p=0, p2p=0))
DESC_BYTES = json.dumps(DESC).encode()
ATT = dict(id=IMG, repo=DESC['graderImage'], manifest='sha256:' + 'a' * 64)
TREE = '4' * 40


def natural_exit(nodes):
    return 1 if any(v in ('failed', 'error') for v in nodes.values()) else 0


def rows(nodes, finish=None, extra=()):
    out = [{'$report_type': 'TestReport', 'nodeid': n, 'when': 'call', 'outcome': o} for n, o in nodes.items()]
    status = natural_exit(nodes) if finish is None else finish
    return ('\n'.join(map(json.dumps, out + list(extra) + [{'$report_type': 'SessionFinish', 'exitstatus': status}]))).encode()


def fake_result(f2p=None, p2p=None, tree=TREE, head='b' * 40, apply='0', canon='0', gold='0', summary=None,
                exits=None, finish=None, extra=(), left=()):
    """exits/finish: per-phase overrides of the shell exit code / pytest SessionFinish.exitstatus; default is what
    real pytest reports (0 when nothing failed, 1 when a node failed or errored)."""
    f2p = {'t::a': 'passed'} if f2p is None else f2p
    p2p = {'t::b': 'passed', 't::s': 'skipped'} if p2p is None else p2p
    exits, finish = exits or {}, finish or {}
    def line(d):
        c = {}
        for v in d.values():
            c[v] = c.get(v, 0) + 1
        return (' '.join(f'{n} {k}' for k, n in c.items()) + ' in 0.10s').encode()
    ex = {ph: exits.get(ph, natural_exit(d)) for ph, d in (('f2p', f2p), ('p2p', p2p))}
    record = base64.b64encode(json.dumps(dict(graded=['pkg/a.py'], leftOut=list(left), ignored=[], replaced=[])).encode())
    log = (f'HEAD={head}\nTREE={tree}\nAPPLY_RC={apply}\nCANONICAL_RC={canon}\nSUBMISSION={record.decode()}\nSUBMISSION_RC=0\nGOLD_TESTS_RC={gold}\n'
           f'EXIT_F2P={ex["f2p"]}\nEXIT_P2P={ex["p2p"]}\n').encode()
    files = {f'{br.OUT}/f2p.jsonl': rows(f2p, finish.get('f2p'), extra) if f2p or extra else None,
             f'{br.OUT}/f2p.out': (summary or line(f2p)),
             f'{br.OUT}/p2p.jsonl': rows(p2p, finish.get('p2p')), f'{br.OUT}/p2p.out': (summary or line(p2p))}
    return dict(exit=0, log=log, timedOut=False, oomKilled=False, files=files)


EXP = dict(hold=[], expected=dict(f2p={'t::a': 'passed'}, p2p={'t::b': 'passed', 't::s': 'skipped'}))


def job(patch=b'diff', **over):
    h = dict(version=1, blindId='ab' * 16, task='F2', baseSha256=DESC['baseArchiveSha256'], graderSha256=bh.sha256(DESC_BYTES),
             patchSha256=bh.sha256(patch), treeOid=TREE)
    return dict(handoff={**h, **over}, candidate=patch, retirement=dict(blindId='ab' * 16, workerRetired=True))


def grade(result, j=None, **kw):
    j = j or job()
    with mock.patch.object(br, 'run_container', return_value=result):
        return br.grade_job(j, image=IMG, spec=SPEC, descriptor=DESC, descriptor_bytes=DESC_BYTES, expectations=EXP,
                            secret=SECRET, base_sha256=DESC['baseArchiveSha256'], tree=TREE, retirement=j['retirement'],
                            storage=kw.get('storage', dict(grader=['/nx-g'], worker=['/nx-w'])))


class SummaryTests(unittest.TestCase):
    def test_summary_and_marker_parsing(self):
        self.assertEqual(br.pytest_summary(b'x\n=== 12 passed, 1 skipped, 2 errors in 3.21s ===\n'),
                         dict(passed=12, skipped=1, error=2))
        self.assertEqual(br.pytest_summary(b'no summary here'), {})
        pretty = b'tests/x.py ....\n\n=== PASSES ===\nResults (0.17s):\n        50 passed\n         1 skipped\n         1 xfailed\n'
        self.assertEqual(br.pytest_summary(pretty), dict(passed=50, skipped=1, xfailed=1))
        self.assertEqual(br.marker(b'A=1\nTREE=abc\nTREE=def\n', 'TREE'), 'def')
        self.assertIsNone(br.marker(b'x', 'TREE'))

    def test_cross_check_flags_disagreement(self):
        self.assertEqual(br.cross_check({'a': 'passed', 'b': 'skipped'}, dict(passed=1, skipped=1)), [])
        self.assertTrue(br.cross_check({'a': 'passed'}, dict(passed=2)))
        self.assertTrue(br.cross_check({'a': 'error'}, dict(passed=1)))

    def test_phase_command_routes_through_reporter(self):
        c = br.phase_command('pytest -rA --tb=short --color=no tests/x.py')
        self.assertEqual(c, 'pytest -p blindreport -p no:cacheprovider -rA --tb=short --color=no tests/x.py')
        with self.assertRaises(AssertionError):
            br.phase_command('python -m pytest x')

    def test_scripts_replay_setup_then_candidate_then_both_phases(self):
        s = br.grading_script(SPEC, DESC)
        for needle in ('set -eo pipefail', 'TREE=$tree', 'gold.tests', 'EXIT_F2P', 'EXIT_P2P', '/tmp/blind-out/f2p.jsonl',
                       'blindreport'):
            self.assertIn(needle, s)
        # Applying the candidate and comparing the result moved into blind_submission.py, which test_blind_submission
        # runs for real. Here: it runs once, isolated, after setup and before anything a submission could influence.
        step = '/opt/miniconda3/bin/python -IS /tmp/blind_submission.py /testbed /tmp\n'
        order = [s.index(x) for x in ('echo "TREE=$tree"', step, 'activate testbed', 'sha256sum -c /tmp/gold.tests', 'EXIT_F2P')]
        self.assertEqual(order, sorted(order))
        self.assertEqual(s.count(step), 1)
        self.assertNotIn('test.sh', s)  # the upstream no-change guardrail is not what decides a verdict

    def test_bundle_contains_exactly_the_given_files(self):
        import io, tarfile
        with tarfile.open(fileobj=io.BytesIO(br.bundle({'a': b'1', 'run.sh': b'x'}))) as t:
            self.assertEqual(sorted(t.getnames()), ['a', 'run.sh'])


class GradeJobTests(unittest.TestCase):
    def test_protection_requires_one_positive_exit_record_before_tests(self):
        marker = b'SUBMISSION_RC=0\n'
        for value in (b'', b'SUBMISSION_RC=2\n', marker * 2, marker + b'SUBMISSION_RC=bad marker\n'):
            with self.subTest(status=value):
                result = fake_result()
                self.assertEqual(result['log'].count(marker), 1)
                result['log'] = result['log'].replace(marker, value)
                v = grade(result)['verdict']
                self.assertEqual((v['verdict'], v['submission']), ('hold', None))

    def test_late_success_marker_cannot_validate_completed_phases(self):
        result = fake_result()
        status = b'SUBMISSION_RC=0\n'
        result['log'] = result['log'].replace(status, b'') + status
        self.assertEqual(grade(result)['verdict']['verdict'], 'hold')

    def test_unrelated_setup_note_about_status_does_not_reorder_evidence(self):
        result = fake_result()
        result['log'] = b'example SUBMISSION_RC=0\n' + result['log']
        self.assertEqual(grade(result)['verdict']['verdict'], 'pass')

    def test_application_record_must_come_before_protection_status(self):
        result = fake_result()
        record = next(line for line in result['log'].splitlines(keepends=True) if line.startswith(b'SUBMISSION='))
        result['log'] = result['log'].replace(record, b'') + record
        self.assertEqual(grade(result)['verdict']['verdict'], 'hold')

    def test_test_output_cannot_supply_an_extra_application_record(self):
        for phase in bg.PHASES:
            with self.subTest(phase=phase):
                result = fake_result()
                line = next(line for line in result['log'].splitlines() if line.startswith(b'SUBMISSION='))
                key = f'{br.OUT}/{phase}.out'
                result['files'][key] = line + b'\n' + result['files'][key]
                self.assertEqual(grade(result)['verdict']['verdict'], 'hold')

    def test_submission_fields_must_be_lists_of_paths(self):
        result = fake_result()
        line = next(line for line in result['log'].splitlines() if line.startswith(b'SUBMISSION='))
        for bad in ('x', [1], {'x': 1}):
            with self.subTest(type=type(bad)):
                changed = json.dumps(dict(graded=bad, leftOut=[], ignored=[], replaced=[])).encode()
                log = result['log'].replace(line, b'SUBMISSION=' + base64.b64encode(changed))
                self.assertEqual(grade({**result, 'log': log})['verdict']['verdict'], 'hold')

    def test_submission_record_with_repeated_field_seals_a_hold(self):
        result = fake_result()
        line = next(line for line in result['log'].splitlines() if line.startswith(b'SUBMISSION='))
        repeated = b'{"graded":["pkg/a.py"],"graded":["pkg/a.py"],"leftOut":[],"ignored":[],"replaced":[]}'
        log = result['log'].replace(line, b'SUBMISSION=' + base64.b64encode(repeated))
        sealed = grade({**result, 'log': log})
        v = sealed['verdict']
        self.assertEqual((v['verdict'], v['submission']), ('hold', None))
        self.assertEqual(sealed['digest'], bg.seal(sealed['blindId'], v)['digest'])

    def test_late_submission_record_cannot_be_made_timely_by_earlier_marker_text(self):
        result = fake_result()
        record = next(line for line in result['log'].splitlines(keepends=True) if line.startswith(b'SUBMISSION='))
        log = b'setup note: SUBMISSION=mentioned-earlier\n' + result['log'].replace(record, b'') + record
        sealed = grade({**result, 'log': log})
        v = sealed['verdict']
        self.assertEqual((v['verdict'], v['submission']), ('hold', None))
        self.assertEqual(sealed['digest'], bg.seal(sealed['blindId'], v)['digest'])

    def test_reference_passes_and_is_sealed(self):
        s = grade(fake_result())
        self.assertEqual(s['verdict']['verdict'], 'pass')
        self.assertEqual(s['digest'], bg.seal(s['blindId'], s['verdict'])['digest'])

    def test_unchanged_fails_on_node_statuses(self):
        s = grade(fake_result(f2p={'t::a': 'failed'}))
        self.assertEqual(s['verdict']['verdict'], 'fail')

    def test_candidate_cannot_pass_by_forging_pytest_summary_or_log(self):
        # Output lines printed by the candidate never enter the verdict; a report that disagrees with the summary holds.
        r = fake_result(f2p={'t::a': 'failed'}, summary=b'1 passed, 1 skipped in 0.1s')
        self.assertEqual(grade(r)['verdict']['verdict'], 'hold')

    def test_report_tampered_after_the_fact_is_not_trusted(self):
        r = fake_result()
        r['files'][f'{br.OUT}/f2p.jsonl'] = r['files'][f'{br.OUT}/f2p.jsonl'].replace(b'"call"', b'"setup"')
        self.assertNotEqual(grade(r)['verdict']['verdict'], 'pass')

    def test_patch_shape_failures_dominate_a_node_pass(self):
        for kw, why in ((dict(apply='1'), 'patch-did-not-apply'), (dict(canon='1'), 'patch-not-canonical'),
                        (dict(gold='1'), 'tests-differ-from-gold')):
            v = grade(fake_result(**kw))['verdict']
            self.assertEqual(v['verdict'], 'fail')
            self.assertIn(why, v['reasons'])

    def test_missing_report_is_an_unscored_hold(self):
        # approved by ask#14138 option A: a pytest that produced no report is missing evidence, never a scored fail
        r = fake_result()
        r['files'][f'{br.OUT}/f2p.jsonl'] = None
        v = grade(r)['verdict']
        self.assertEqual(v['verdict'], 'hold')
        self.assertTrue(any('f2p' in x for x in v['reasons']))

    def test_missing_summary_output_malformed_and_incomplete_reports_hold(self):
        def broken(mutate):
            r = fake_result()
            mutate(r['files'])
            return grade(r)['verdict']['verdict']
        key = f'{br.OUT}/p2p'
        self.assertEqual(broken(lambda f: f.update({key + '.out': None})), 'hold')
        self.assertEqual(broken(lambda f: f.update({key + '.jsonl': b'not json at all\n{'})), 'hold')
        self.assertEqual(broken(lambda f: f.update({key + '.jsonl': b''})), 'hold')
        # complete rows but the SessionFinish record was never written (pytest died mid-run)
        cut = b'\n'.join(l for l in fake_result()['files'][key + '.jsonl'].splitlines() if b'SessionFinish' not in l)
        self.assertEqual(broken(lambda f: f.update({key + '.jsonl': cut})), 'hold')

    def test_interrupted_or_internal_error_sessions_hold_even_when_report_and_summary_agree(self):
        partial = dict(p2p={'t::b': 'passed'}, summary=b'1 passed in 0.1s')
        for finish in (2, 3, 4):  # interrupted / internal error / usage error, no collection failure recorded
            r = fake_result(finish={'p2p': finish}, exits={'p2p': finish}, **partial)
            self.assertEqual(grade(r)['verdict']['verdict'], 'hold', finish)

    def test_unrecognized_or_empty_summary_holds(self):
        self.assertEqual(grade(fake_result(p2p={}))['verdict']['verdict'], 'hold')  # SessionFinish only, summary {}
        self.assertEqual(grade(fake_result(summary=b'no tests ran'))['verdict']['verdict'], 'hold')

    def test_shell_and_pytest_exit_statuses_must_reconcile(self):
        self.assertEqual(grade(fake_result(exits={'p2p': 1}))['verdict']['verdict'], 'hold')   # shell 1, finish 0
        self.assertEqual(grade(fake_result(finish={'p2p': 1}))['verdict']['verdict'], 'hold')  # finish 1, shell 0
        # exit 0 cannot coexist with a failed node, nor exit 1 with only clean nodes
        self.assertEqual(grade(fake_result(f2p={'t::a': 'failed'}, exits={'f2p': 0}, finish={'f2p': 0}))
                         ['verdict']['verdict'], 'hold')
        self.assertEqual(grade(fake_result(exits={'f2p': 1}, finish={'f2p': 1}))['verdict']['verdict'], 'hold')

    def test_a_complete_collection_error_session_is_scored_not_held(self):
        coll = {'$report_type': 'CollectReport', 'nodeid': 'tests/test_a.py', 'outcome': 'failed'}
        r = fake_result(f2p={}, extra=[coll], exits={'f2p': 2}, finish={'f2p': 2}, summary=b'1 error in 0.10s')
        r['files'][f'{br.OUT}/p2p.out'] = b'1 passed, 1 skipped in 0.10s'
        v = grade(r)['verdict']
        self.assertEqual(v['verdict'], 'fail')

    def test_a_complete_session_with_no_tests_collected_is_scored(self):
        r = fake_result(f2p={}, extra=[{'$report_type': 'CollectReport', 'nodeid': 't.py', 'outcome': 'skipped'}],
                        exits={'f2p': 5}, finish={'f2p': 5}, summary=b'1 skipped in 0.10s')
        r['files'][f'{br.OUT}/p2p.out'] = b'1 passed, 1 skipped in 0.10s'
        self.assertEqual(grade(r)['verdict']['verdict'], 'fail')

    def test_no_tests_collected_status_with_executed_test_records_holds(self):
        r = fake_result(exits={'p2p': 5}, finish={'p2p': 5})  # passing nodes executed, yet pytest says exit 5
        self.assertEqual(grade(r)['verdict']['verdict'], 'hold')
        r = fake_result(f2p={'t::a': 'failed'}, exits={'f2p': 5}, finish={'f2p': 5})
        self.assertEqual(grade(r)['verdict']['verdict'], 'hold')

    def test_exit_5_with_only_a_successful_setup_record_still_holds(self):
        skip = {'$report_type': 'CollectReport', 'nodeid': 't.py', 'outcome': 'skipped'}
        setup = {'$report_type': 'TestReport', 'nodeid': 't.py::x', 'when': 'setup', 'outcome': 'passed'}
        ok = fake_result(f2p={}, extra=[skip], exits={'f2p': 5}, finish={'f2p': 5}, summary=b'1 skipped in 0.10s')
        ok['files'][f'{br.OUT}/p2p.out'] = b'1 passed, 1 skipped in 0.10s'
        self.assertEqual(grade(ok)['verdict']['verdict'], 'fail')  # valid collection-skip-only case is preserved
        bad = fake_result(f2p={}, extra=[skip, setup], exits={'f2p': 5}, finish={'f2p': 5},
                          summary=b'1 skipped in 0.10s')
        bad['files'][f'{br.OUT}/p2p.out'] = b'1 passed, 1 skipped in 0.10s'
        self.assertEqual(grade(bad)['verdict']['verdict'], 'hold')

    def test_a_real_assertion_failure_under_complete_evidence_is_still_scored(self):
        v = grade(fake_result(f2p={'t::a': 'failed'}))['verdict']
        self.assertEqual(v['verdict'], 'fail')
        self.assertNotEqual(v['verdict'], 'hold')

    def test_missing_setup_or_unstarted_run_or_wrong_tree_holds(self):
        r = fake_result(); r['log'] = b'nothing'
        self.assertEqual(grade(r)['verdict']['verdict'], 'hold')
        r = fake_result(); r['log'] = r['log'].replace(b'EXIT_P2P=0', b'')
        self.assertEqual(grade(r)['verdict']['verdict'], 'hold')
        self.assertEqual(grade(fake_result(tree='5' * 40))['verdict']['verdict'], 'hold')
        r = fake_result(); r['timedOut'] = True
        self.assertEqual(grade(r)['verdict']['verdict'], 'hold')

    def test_executed_base_revision_must_match_the_reviewed_descriptor(self):
        self.assertEqual(grade(fake_result(head='c' * 40))['verdict']['verdict'], 'hold')

    def test_a_patch_outside_the_reference_files_is_graded_and_its_protected_changes_are_only_listed(self):
        # Was "refused before anything runs". Such paths are now applied, or put back and listed, by the container step
        # that test_blind_submission exercises for real, including the misleading headers this test used to name.
        for patch, left in ((b'diff --git a/tests/conftest.py b/tests/conftest.py\n+x\n', ['tests/conftest.py']),
                            (b'diff --git a/pkg/a.py b/pkg/a.py\ndiff --git a/setup.cfg b/setup.cfg\n', ['setup.cfg']),
                            (b'diff --git a/tests/test_a.py b/tests/test_a.py\n', ['tests/test_a.py'])):
            for f2p, verdict in ((None, 'pass'), ({'t::a': 'failed'}, 'fail')):
                j, seen = job(patch), {}

                def run(image, files, script, collect, timeout=900):
                    seen.update(files)
                    return fake_result(f2p=f2p, left=left)
                with mock.patch.object(br, 'run_container', side_effect=run):
                    s = br.grade_job(j, image=IMG, spec=SPEC, descriptor=DESC, descriptor_bytes=DESC_BYTES,
                                     expectations=EXP, secret=SECRET, base_sha256=DESC['baseArchiveSha256'], tree=TREE,
                                     retirement=j['retirement'], storage=dict(grader=['/nx-g'], worker=['/nx-w']))
                self.assertEqual(s['verdict']['verdict'], verdict)  # the tests decide, not the list of paths
                self.assertEqual(s['verdict']['submission']['leftOut'], left)
                self.assertEqual(s['digest'], bg.seal(s['blindId'], s['verdict'])['digest'])  # the seal covers the list
                self.assertEqual(seen['input.diff'], patch)  # the whole candidate reaches the container unedited
                self.assertEqual(json.loads(seen['rules.json'])['graded'], ['tests/test_a.py', 'tests/test_b.py'])

    def test_release_refusals_run_nothing(self):
        for j, kw in ((job(extra='x'), {}), (job(patchSha256='0' * 64), {}),
                      (dict(job(), retirement={}), {}), (job(), dict(storage=dict(grader=['/tmp'], worker=['/tmp'])))):
            with mock.patch.object(br, 'run_container') as run:
                with self.assertRaises(bh.HandoffError):
                    grade(fake_result(), j, **kw)
                run.assert_not_called()

    def test_run_container_refuses_a_policy_violating_image(self):
        with self.assertRaises(ValueError):
            br.run_container('latest', {}, 'true', [])


ARCHIVE = b'frozen public workspace bytes'
REAL = Path('/Users/edobry/.local/share/minsky-eval-runs')


class BaseArchiveProvenanceTests(unittest.TestCase):
    def test_wrong_bytes_are_refused_and_exact_bytes_return_the_digest(self):
        d = dict(baseArchiveSha256=bh.sha256(ARCHIVE))
        self.assertEqual(br.verify_base_archive(ARCHIVE, d), bh.sha256(ARCHIVE))
        for bad in (ARCHIVE + b'x', ARCHIVE[:-1], b''):
            with self.assertRaises(bh.HandoffError):
                br.verify_base_archive(bad, d)

    def test_the_grader_refuses_wrong_archive_bytes_at_construction(self):
        with self.assertRaises(bh.HandoffError):
            br.Grader(task='F2', image=IMG, image_attestation=ATT, inspect=lambda i: IMG, spec=SPEC,
                      descriptor_bytes=DESC_BYTES, expectations=EXP, tree=TREE, secret=SECRET, base_archive=b'other')

    def test_a_handoff_digest_that_is_not_the_verified_archive_is_refused(self):
        g = GraderContractTests().make()
        j = job(baseSha256='2' * 64)
        with mock.patch.object(br, 'run_container') as run:
            with self.assertRaises(bh.HandoffError):
                g.grade_candidate(j['handoff'], j['candidate'], retirement=j['retirement'],
                                  grader_writable=['/nx-g'], worker_writable=['/nx-w'])
            run.assert_not_called()

    def test_all_six_real_frozen_archives_match_their_reviewed_descriptors(self):
        pub, desc = REAL / 'mt5652-replay/public', REAL / 'featurebench-v2.M2b3YSj4/offline-prep/grader'
        if not pub.is_dir() or not desc.is_dir():
            self.skipTest('frozen archives are not on this machine')
        for task, rank in (('F1', 1), ('F2', 2), ('F3', 3), ('F4', 4), ('F6', 6), ('F8', 8)):
            d = json.loads((desc / f'{task}.json').read_bytes())
            data = (pub / str(rank) / 'workspace.tar.gz').read_bytes()
            self.assertEqual(br.verify_base_archive(data, d), d['baseArchiveSha256'], task)
            with self.assertRaises(bh.HandoffError, msg=task):
                br.verify_base_archive(data[:-1] + bytes([data[-1] ^ 1]), d)


class ControlFixtureTests(unittest.TestCase):
    def test_missing_test_control_leaves_a_complete_pytest_session(self):
        op = rp.OPS['missing-test']
        self.assertNotIn('_exit', op)  # a process exit would be an unscored hold, not a scored missing-test control
        self.assertNotIn('exit(', op)
        self.assertIn('allow_module_level=True', op)  # modules are skipped at collection: session still completes

    def test_control_op_appends_so_future_imports_stay_first(self):
        # appended AFTER the original source: a leading statement would break `from __future__` imports
        self.assertTrue(rp.OPS['missing-test'].index('p.read_bytes()') < rp.OPS['missing-test'].index('skip'))


class LoaderSeamTests(unittest.TestCase):
    """The loader's real return shape (mt5546 `load`, mirrored by blind_replay.mt5546): manifest is the full
    `sha256:<hex>` taken from `freeze.json`'s `image.split('@')[1]`, id is the manifest's config digest."""

    def loader_image(self, repo):
        return dict(id=IMG, tag='mt5653-x:probe', manifest=repo.split('@')[1], repo=repo)

    def test_the_replay_builds_a_grader_from_the_loaders_real_representation(self):
        d = dict(DESC, graderImage='libercoders/x@sha256:' + 'c' * 64)
        db = json.dumps(d).encode()
        att = rp.attestation_from_loader(self.loader_image(d['graderImage']))
        g = br.Grader(task='F2', image=IMG, image_attestation=att, inspect=lambda i: IMG, spec=SPEC,
                      descriptor_bytes=db, expectations=EXP, tree=TREE, secret=SECRET, base_archive=ARCHIVE)
        self.assertEqual(g.image, IMG)

    def test_a_loader_image_for_a_different_manifest_is_still_refused(self):
        d = dict(DESC, graderImage='libercoders/x@sha256:' + 'c' * 64)
        other = self.loader_image('libercoders/x@sha256:' + 'd' * 64)
        with self.assertRaises(bh.HandoffError):
            br.Grader(task='F2', image=IMG, image_attestation=rp.attestation_from_loader(other), inspect=lambda i: IMG,
                      spec=SPEC, descriptor_bytes=json.dumps(d).encode(), expectations=EXP, tree=TREE, secret=SECRET,
                      base_archive=ARCHIVE)

    def test_real_freeze_manifests_have_the_prefixed_shape_the_loader_returns(self):
        freeze = REAL / 'mt5653-replay/freeze.json'
        if not freeze.is_file():
            self.skipTest('freeze.json not on this machine')
        for t in json.loads(freeze.read_text())['tasks']:
            if t.get('rank') in (1, 2, 3, 4, 6, 8):
                att = rp.attestation_from_loader(self.loader_image(t['image']))
                self.assertTrue(att['manifest'].startswith('sha256:'))
                self.assertTrue(att['repo'].endswith('@' + att['manifest']))


class GraderContractTests(unittest.TestCase):
    def make(self):
        return br.Grader(task='F2', image=IMG, image_attestation=ATT, inspect=lambda i: IMG, spec=SPEC, descriptor_bytes=DESC_BYTES, expectations=EXP, tree=TREE,
                         secret=SECRET, base_archive=ARCHIVE)

    def test_attestation_must_match_the_reviewed_descriptor_and_the_loaded_id(self):
        bad = [dict(ATT, repo='other/img@sha256:' + 'b' * 64), dict(ATT, id='sha256:' + 'f' * 64),
               dict(ATT, manifest='b' * 64), dict(ATT, manifest='sha256:nothex')]
        for att in bad:
            with self.assertRaises(bh.HandoffError, msg=att):
                br.Grader(task='F2', image=IMG, image_attestation=att, inspect=lambda i: IMG, spec=SPEC,
                          descriptor_bytes=DESC_BYTES, expectations=EXP, tree=TREE, secret=SECRET, base_archive=ARCHIVE)

    def test_live_image_id_must_equal_the_loaded_id_at_construction_and_before_every_job(self):
        with self.assertRaises(bh.HandoffError):
            br.Grader(task='F2', image=IMG, image_attestation=ATT, inspect=lambda i: 'sha256:' + 'd' * 64, spec=SPEC,
                      descriptor_bytes=DESC_BYTES, expectations=EXP, tree=TREE, secret=SECRET, base_archive=ARCHIVE)
        seen = {'id': IMG}
        g = br.Grader(task='F2', image=IMG, image_attestation=ATT, inspect=lambda i: seen['id'], spec=SPEC,
                      descriptor_bytes=DESC_BYTES, expectations=EXP, tree=TREE, secret=SECRET, base_archive=ARCHIVE)
        seen['id'] = 'sha256:' + 'd' * 64  # image replaced after the trusted load
        with mock.patch.object(br, 'run_container') as run:
            with self.assertRaises(bh.HandoffError):
                j = job()
                g.grade_candidate(j['handoff'], j['candidate'], retirement=j['retirement'],
                                  grader_writable=['/nx-g'], worker_writable=['/nx-w'])
            run.assert_not_called()

    def call(self, g, j, result):
        with mock.patch.object(br, 'run_container', return_value=result):
            return g.grade_candidate(j['handoff'], j['candidate'], retirement=j['retirement'],
                                     grader_writable=['/nx-g'], worker_writable=['/nx-w'])

    def test_returns_blind_id_and_sealed_verdict(self):
        j = job()
        r = self.call(self.make(), j, fake_result())
        self.assertEqual(set(r), {'blindId', 'sealed'})
        self.assertEqual(r['blindId'], j['handoff']['blindId'])
        self.assertEqual(r['sealed']['verdict']['verdict'], 'pass')

    def test_ledger_commitment_closes_grading_and_matches_the_seals(self):
        g = self.make()
        r = self.call(g, job(), fake_result())
        c = g.commit()
        self.assertEqual(c, bg.commit_seals([r['sealed']]))
        with self.assertRaises(bh.HandoffError):
            self.call(g, job(), fake_result())

    def test_refusals_raise_for_the_controller_to_mark_invalid(self):
        g = self.make()
        with self.assertRaises(bh.HandoffError):
            self.call(g, job(task='F6'), fake_result())
        with self.assertRaises(bh.HandoffError):
            self.call(g, job(arm='stock'), fake_result())


class LockTests(unittest.TestCase):
    def test_locks_are_taken_in_mt5546_order_and_released(self):
        import fcntl
        with tempfile.TemporaryDirectory() as d:
            with br.held_locks(d):
                for name in br.LOCKS:
                    f = open(Path(d) / name, 'a')
                    with self.assertRaises(BlockingIOError):
                        fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    f.close()
            f = open(Path(d) / br.LOCKS[0], 'a')
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
            f.close()
        self.assertEqual(br.LOCKS, ('architecture-probes.lock', 'hard51-tools.lock'))


class ControlScriptTests(unittest.TestCase):
    SPEC2 = dict(SPEC, semantic=('pkg/a.py', 'old', 'new', 'why'))

    def test_every_variant_is_built_from_the_clean_tree_and_restored(self):
        for variant in rp.OPS:
            s = rp.control_script(self.SPEC2, variant)
            self.assertLess(s.index('===VARIANT==='), s.index('===EXACT==='))
            self.assertIn('/tmp/variant.bak', s)
        self.assertLess(rp.control_script(self.SPEC2, 'semantic').index('===EXACT==='),
                        rp.control_script(self.SPEC2, 'semantic').index('===VARIANT==='))

    def test_variant_assignment_covers_every_required_defect_across_the_six_tasks(self):
        self.assertEqual(set(rp.JOIN_VARIANT.values()) - {'semantic'}, set(bg.DEFECTS))
        self.assertEqual(set(rp.JOIN_VARIANT), set(bh.TASKS))
        self.assertEqual((rp.JOIN_VARIANT['F6'], rp.NEGATIVE_VARIANT), ('semantic', dict(F6='deletion')))

    def test_a_defect_goes_into_the_cases_named_file_and_otherwise_into_its_first_source_file(self):
        spec = dict(self.SPEC2, source=['pkg/a.py', 'pkg/late.py', 'tests/test_a.py'])
        for named, file in (({}, 'pkg/a.py'), (dict(defect_file='pkg/late.py'), 'pkg/late.py')):
            s = rp.control_script(dict(spec, **named), 'deletion')
            self.assertIn(f"p = Path('{file}')\np.unlink()", s)
            self.assertIn(f'cp -a {file} /tmp/variant.bak', s)
            self.assertIn(f'rm -f {file}\ncp -a /tmp/variant.bak {file}\n', s)

    def test_the_real_f8_deletion_target_is_a_source_file_that_the_baseline_has(self):
        import tarfile
        private, archive = REAL / 'mt5718/evidence', REAL / 'mt5652-replay/public/8/workspace.tar.gz'
        if not private.is_dir() or not archive.is_file():
            self.skipTest('the pinned case files are not on this machine')
        import warnings
        with mock.patch.object(rp.sys, 'path', [str(private / 'bin'), *rp.sys.path]), warnings.catch_warnings(record=True) as emitted:
            warnings.simplefilter('always', ResourceWarning)
            spec = rp.spec_for(private, 8)
        self.assertFalse([w for w in emitted if issubclass(w.category, ResourceWarning)])
        self.assertIn(spec['defect_file'], set(spec['source']) - set(spec['tests']))
        with tarfile.open(archive) as t:
            self.assertIn(spec['defect_file'], t.getnames())

    def test_between(self):
        self.assertEqual(rp.between(b'x\n===A===\nbody\n===B===\ny', b'===A===', b'===B==='), b'body\n')
        self.assertEqual(rp.between(b'nothing', b'===A===', b'===B==='), b'')


NO_REPORT = 'evidence: f2p: report unusable (EvidenceError: report missing)'
SIX = dict(F1='collection-error', F2='missing-test', F3='binary', F4='mode', F6='semantic', F8='deletion')


class ReplayBatchTests(unittest.TestCase):
    """The command's own exit code and batch.json, from each task's recorded evidence. No Docker."""

    def run_main(self, changes=None):
        """`changes` maps a task to what differs from a clean replay of it; an exception is raised by that task."""
        changes, calls = changes or {}, []

        def replay(task, args, mt, secret):
            calls.append(task)
            change = changes.get(task, {})
            if isinstance(change, Exception):
                raise change
            ev = dict(expectationHold=[], join=dict(ok=True, problems=[], warnings=[]),
                      labels=dict(a='reference', b='unchanged', c=f'defective:{SIX[task]}'))
            if task == 'F6':
                ev['negativeControl'] = dict(variant='deletion', verdict='hold', reasons=[NO_REPORT])
            return {**ev, **change}
        with tempfile.TemporaryDirectory() as d, mock.patch.object(rp, 'mt5546', return_value={}), \
                mock.patch.object(rp, 'replay_task', side_effect=replay), mock.patch('builtins.print'), \
                mock.patch('traceback.print_exc'), self.assertRaises(SystemExit) as stop:
            rp.main(['--evidence', d, '--descriptors', d, '--out', d, '--archives', d, '--lock-root', d, *SIX])
            self.fail('main always exits')
        return stop.exception.code, calls

    def batch(self, changes=None):
        seen = {}
        real = Path.write_text

        def keep(path, text, *a, **kw):
            if path.name == 'batch.json':
                seen.update(json.loads(text))
            return real(path, text, *a, **kw)
        with mock.patch.object(Path, 'write_text', keep):
            code, calls = self.run_main(changes)
        self.assertEqual(calls, list(SIX))
        self.assertEqual(code, 0 if seen['ok'] else 1)
        return seen

    def test_relative_evidence_and_shared_locks_stay_anchored_before_the_loader_changes_directory(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.object(rp, 'mt5546', return_value={}) as loader, \
                mock.patch.object(br, 'held_locks') as locks, mock.patch('builtins.print'), \
                mock.patch.object(rp, 'replay_task', return_value={}) as replay, self.assertRaises(SystemExit):
            rp.main(['--evidence', 'case/evidence', '--descriptors', d, '--out', d, '--archives', d,
                     '--lock-root', 'study', 'F1'])
        loader.assert_called_once_with(str(Path('case/evidence').resolve()))
        self.assertEqual(replay.call_args.args[1].evidence, loader.call_args.args[0])
        locks.assert_called_once_with(str(Path('study').resolve()))

    def test_a_repeated_task_cannot_overwrite_an_earlier_failed_control(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.object(rp, 'mt5546') as loader, \
                mock.patch.object(rp, 'replay_task', return_value={}), mock.patch('builtins.print'), \
                mock.patch('sys.stderr'), self.assertRaises(SystemExit) as stopped:
            rp.main(['--evidence', d, '--descriptors', d, '--out', d, '--archives', d, *SIX, 'F6'])
        self.assertEqual(stopped.exception.code, 2)
        loader.assert_not_called()

    def test_six_joined_cases_with_f6s_deletion_held_pass(self):
        self.assertEqual(self.batch(), dict(ok=True, problems=[], failed={}, tasks=sorted(SIX)))

    def test_f6s_deletion_must_be_a_hold_because_there_is_no_report(self):
        for verdict, reasons in (('pass', []), ('fail', ['f2p:t::a:passed->missing']),
                                 ('hold', ['evidence: container timed out or was OOM-killed']),
                                 ('hold', ['evidence: baseline tree differs from the handoff treeOid']),
                                 ('hold', []), ('hold', [NO_REPORT, 'evidence: another failure']),
                                 ('fail', [NO_REPORT])):
            control = dict(variant='deletion', verdict=verdict, reasons=reasons)
            b = self.batch(dict(F6=dict(negativeControl=control)))
            self.assertEqual((b['ok'], b['problems']), (False, [f'negative-control-not-held:F6:deletion:{verdict}']), control)

    def test_a_missing_or_different_negative_control_is_a_problem(self):
        for control in (None, {}, dict(variant='mode', verdict='hold', reasons=[NO_REPORT])):
            b = self.batch(dict(F6=dict(negativeControl=control)))
            self.assertEqual((b['ok'], b['problems']), (False, ['missing-negative-control:F6:deletion']), control)

    def test_every_defect_kind_still_needs_a_case_that_joins(self):
        for task, kind in SIX.items():
            if kind == 'semantic':
                continue
            b = self.batch({task: dict(labels=dict(a='reference', b='unchanged', c='defective:semantic'))})
            self.assertEqual((b['ok'], b['problems']), (False, [f'defective-variant-never-exercised:{kind}']))

    def test_a_case_that_holds_joins_wrongly_or_stops_is_a_problem(self):
        for task, kind in SIX.items():
            never = [] if kind == 'semantic' else [f'defective-variant-never-exercised:{kind}']
            for problem in (f'hold:defective:{kind}', 'reference-did-not-pass', 'unchanged-did-not-fail'):
                b = self.batch({task: dict(join=dict(ok=False, problems=[problem], warnings=[]))})
                self.assertEqual((b['ok'], b['problems']), (False, [f'missing-task:{task}', *never]))
            b = self.batch({task: RuntimeError('control preparation failed')})
            self.assertEqual((b['ok'], list(b['failed'])), (False, [task]))
            self.assertIn(f'missing-task:{task}', b['problems'])


class ReplayTaskTests(unittest.TestCase):
    """One task through `replay_task`. Only the container is fake: grading, sealing and the join are the real ones."""

    def replay(self, task, deletion):
        """`deletion` is the container's result for a candidate that deletes a file."""
        results = {b'reference': fake_result(), b'deletion': deletion}
        prepared, purged = [], []

        def prepare(image, spec, variant):
            prepared.append(variant)
            return dict(reference=b'reference', defective=variant.encode(), tree=TREE)

        def container(image, files, script, collect, timeout=900):
            return results.get(files['input.diff']) or fake_result(f2p={'t::a': 'failed'})
        descriptor = json.dumps(dict(DESC, task=task)).encode()
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            (root / f'{task}.json').write_bytes(descriptor)
            archive = root / str(rp.RANKS[task]) / 'workspace.tar.gz'
            archive.parent.mkdir()
            archive.write_bytes(ARCHIVE)
            args = mock.Mock(out=str(root / 'out'), descriptors=d, evidence=d, archives=d)
            mt = dict(load=lambda rank: ATT, cleanup=lambda image, purge: purged.append(purge))
            with mock.patch.object(rp, 'spec_for', return_value=SPEC), mock.patch.object(rp, 'prepare_controls', prepare), \
                    mock.patch.object(br, 'run_container', side_effect=container), \
                    mock.patch.object(br, 'inspect_image_id', return_value=IMG):
                ev = rp.replay_task(task, args, mt, SECRET)
            written = json.loads((root / 'out' / task / 'evidence.json').read_text())
        self.assertEqual(written.get('negativeControl'), ev.get('negativeControl'))  # the record on disk has it too
        return ev, prepared, purged

    def test_an_image_mismatch_retires_only_the_loaded_tag_and_keeps_the_cache(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            (root / 'F6.json').write_bytes(json.dumps(dict(DESC, task='F6')).encode())
            (root / '6').mkdir()
            (root / '6/workspace.tar.gz').write_bytes(ARCHIVE)
            args = mock.Mock(out=str(root / 'out'), descriptors=d, evidence=d, archives=d)
            image = dict(ATT, repo='wrong')
            cleanup = mock.Mock()
            mt = dict(load=lambda rank: image, cleanup=cleanup)
            with mock.patch.object(rp, 'spec_for', return_value=SPEC), mock.patch.object(rp, 'prepare_controls') as prep:
                with self.assertRaisesRegex(RuntimeError, 'not the descriptor graderImage'):
                    rp.replay_task('F6', args, mt, SECRET)
            prep.assert_not_called()
            cleanup.assert_called_once_with(image, False)

    def no_report(self):
        r = fake_result()
        r['files'][f'{br.OUT}/f2p.jsonl'] = None
        return r

    def test_f6_joins_on_semantic_and_its_deletion_is_held_outside_the_join(self):
        ev, prepared, purged = self.replay('F6', self.no_report())
        self.assertEqual(ev['join'], dict(ok=True, problems=[], warnings=ev['join']['warnings']))
        self.assertEqual(sorted(ev['labels'].values()), ['defective:semantic', 'reference', 'unchanged'])
        self.assertEqual({k: ev['negativeControl'][k] for k in ('variant', 'verdict', 'reasons')},
                         dict(variant='deletion', verdict='hold', reasons=[NO_REPORT]))
        self.assertEqual((sorted(prepared), purged), (['deletion', 'semantic'], [True]))
        # its own grader: the commitment covers the three joined trees and nothing else
        self.assertEqual((len(ev['sealed']), ev['commitment']), (3, bg.commit_seals(ev['sealed'])))

    def test_an_f6_deletion_that_is_graded_is_recorded_and_keeps_the_layers(self):
        for result, verdict in ((fake_result(), 'pass'), (fake_result(f2p={'t::a': 'failed'}), 'fail')):
            ev, _, purged = self.replay('F6', result)
            self.assertEqual((ev['join']['ok'], ev['negativeControl']['verdict'], purged), (True, verdict, [False]))

    def test_f8_joins_on_a_deletion_that_still_reports_and_has_no_negative_control(self):
        ev, prepared, purged = self.replay('F8', fake_result(f2p={'t::a': 'failed'}))
        self.assertIn('defective:deletion', ev['labels'].values())
        self.assertEqual((ev['join']['ok'], ev.get('negativeControl'), prepared, purged), (True, None, ['deletion'], [True]))
        ev, _, purged = self.replay('F8', self.no_report())
        self.assertEqual((ev['join']['problems'], purged), (['hold:defective:deletion'], [False]))


class LoaderCleanupTests(unittest.TestCase):
    """The mt5546 loader's cleanup retires only this command's tag and an untagged leftover of that ID."""

    def cleanup(self, tags):
        calls = []

        def docker(*args):
            calls.append(args)
            if args[:2] == ('image', 'ls'):
                return 'sha256:abc\n'
            if args[:2] == ('image', 'inspect'):
                return json.dumps([dict(RepoTags=tags)])
            return ''

        cwd = os.getcwd()
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            (root / 'bin').mkdir()
            (root / 'cache').mkdir()
            (root / 'bin' / 'trial.py').write_text('def docker(*a):\n    raise RuntimeError("replaced")\n')
            (root / 'bin' / 'prep.py').write_text('')
            import sys
            sys.path.insert(0, str(root / 'bin'))
            try:
                import trial
                trial.docker = docker
                rp.mt5546(str(root))['cleanup'](dict(id='sha256:abc', tag='mt5653-deadbeef:probe'), False)
            finally:
                os.chdir(cwd)
                sys.path.remove(str(root / 'bin'))
                sys.modules.pop('trial', None)
                sys.modules.pop('prep', None)
        return calls

    def test_an_untagged_leftover_of_our_id_is_removed(self):
        calls = self.cleanup([])
        self.assertIn(('image', 'rm', '-f', 'mt5653-deadbeef:probe'), calls)
        self.assertIn(('image', 'rm', '-f', 'sha256:abc'), calls)

    def test_an_image_that_still_has_another_tag_is_left_alone(self):
        calls = self.cleanup(['someone-else:keep'])
        self.assertIn(('image', 'rm', '-f', 'mt5653-deadbeef:probe'), calls)
        self.assertNotIn(('image', 'rm', '-f', 'sha256:abc'), calls)


if __name__ == '__main__':
    unittest.main()
