"""mt#5653: blind handoff + offline grader. Every fixture is synthetic: no Docker, no network, no allocation key."""
import json, os, random, tempfile, unittest
from pathlib import Path
from agent import blind_handoff as bh, blind_grader as bg

IMG = 'registry/x@sha256:' + 'a' * 64
ROOTS = dict(candidate='/c', out='/o', image=IMG)


def handoff(**kw):
    base = dict(version=1, blindId='ab' * 16, task='F2', baseSha256='1' * 64, graderSha256='2' * 64,
                patchSha256='3' * 64, treeOid='4' * 40)
    return {**base, **kw}


def release_args(patch=b'diff', desc=b'descriptor'):
    h = handoff(patchSha256=bh.sha256(patch), graderSha256=bh.sha256(desc))
    return h, dict(grader_writable=['/nonexistent-g'], worker_writable=['/nonexistent-w'], candidate=patch, base_sha256=h['baseSha256'], descriptor_bytes=desc, observed_tree_oid=h['treeOid'],
                   retirement=dict(blindId=h['blindId'], workerRetired=True))


class HandoffTests(unittest.TestCase):
    def test_valid_handoff_roundtrips(self):
        self.assertEqual(bh.validate_handoff(handoff()), handoff())

    def test_rejects_extra_arm_or_timing_metadata(self):
        for extra in ('arm', 'elapsedMs', 'history', 'model'):
            with self.assertRaises(bh.HandoffError):
                bh.validate_handoff({**handoff(), extra: 'x'})

    def test_rejects_missing_wrong_type_and_malformed_fields(self):
        for bad in (dict(version=2), dict(version=True), dict(task='M1'), dict(blindId='AB' * 16),
                    dict(baseSha256='1' * 63), dict(treeOid='4' * 64)):
            with self.assertRaises(bh.HandoffError, msg=bad):
                bh.validate_handoff(handoff(**bad))
        h = handoff(); del h['treeOid']
        with self.assertRaises(bh.HandoffError):
            bh.validate_handoff(h)

    def test_release_requires_every_digest_and_retirement(self):
        h, kw = release_args()
        self.assertEqual(bh.release_candidate(h, **kw), b'diff')
        for key, bad in (('candidate', b'other'), ('base_sha256', '9' * 64), ('descriptor_bytes', b'x'),
                         ('observed_tree_oid', '5' * 40), ('retirement', dict(blindId=h['blindId'], workerRetired=False)),
                         ('retirement', {})):
            with self.assertRaises(bh.HandoffError, msg=key):
                bh.release_candidate(h, **{**kw, key: bad})

    def test_release_refuses_shared_writable_storage(self):
        h, kw = release_args()
        with tempfile.TemporaryDirectory() as d:
            sub = Path(d) / 'w'; sub.mkdir()
            link = Path(d) / 'link'; link.symlink_to(sub)
            for grader in ([d], [str(sub)], [str(link)]):
                with self.assertRaises(bh.HandoffError):
                    bh.release_candidate(h, **{**kw, 'grader_writable': grader, 'worker_writable': [str(sub)]})
            other = Path(d) / 'g'; other.mkdir()
            self.assertEqual(bh.release_candidate(h, **{**kw, 'grader_writable': [str(other)],
                                                         'worker_writable': [str(sub)]}), b'diff')
            for omitted in ('grader_writable', 'worker_writable'):
                with self.assertRaises(bh.HandoffError):
                    bh.release_candidate(h, **{**kw, omitted: []})

    def test_shuffle_ids_are_opaque_and_order_independent(self):
        jobs = bh.shuffled_jobs(range(6), random.Random(7))
        self.assertEqual(sorted(j['item'] for j in jobs), list(range(6)))
        self.assertTrue(all(len(j['blindId']) == 32 for j in jobs))

    def test_patch_features_cover_control_shapes(self):
        self.assertEqual(bh.patch_features(b'diff --git a/t_test.py b/t_test.py\ndeleted file mode 100644\n'),
                         ['deletion', 'test-deletion'])
        self.assertEqual(bh.patch_features(b'old mode 100644\nnew mode 100755\n'), ['mode'])
        self.assertEqual(bh.patch_features(b'GIT binary patch\nliteral 1\n'), ['binary'])
        self.assertEqual(bh.patch_features(b'+x\n'), [])
        mixed = b'diff --git a/src/x.py b/src/x.py\ndeleted file mode 100644\ndiff --git a/t_test.py b/t_test.py\n+y\n'
        self.assertEqual(bh.patch_features(mixed), ['deletion'])


SECRET, JOB = b'collector-secret', 'ab' * 16


def reportlog(nodes, nonce=None, trailer=True, finish=True):
    rows = []
    for node, (outcome, xf) in nodes.items():
        rows.append({'$report_type': 'TestReport', 'nodeid': node, 'when': 'call', 'outcome': outcome,
                     **({'wasxfail': ''} if xf else {})})
    if finish:
        rows.append({'$report_type': 'SessionFinish', 'exitstatus': 0})
    body = '\n'.join(map(json.dumps, rows))
    if trailer:
        nonce = nonce or bg.trusted_nonce(SECRET, JOB, body)
        body += '\n' + json.dumps({'$report_type': 'Trusted', 'nonce': nonce})
    return body


def parse(text):
    return bg.parse_report_log(text, SECRET, JOB)


def descriptor(**kw):
    d = dict(task='F6', ready=False, missingPassIds=dict(f2p=0, p2p=0),
             phases=dict(f2p=['t::a', 't::b'], p2p=['t::c']),
             required=dict(f2p=dict(passed=2), p2p=dict(passed=1, skipped=1, xfailed=1)))
    d.update(kw)
    return d


F2P = {'t::a': 'passed', 't::b': 'passed'}
P2P = {'t::c': 'passed', 't::s': 'skipped', 't::x': 'xfailed'}
CONTROL = dict(runId='r1', f2p=F2P, p2p=P2P)
CONTROL2 = dict(CONTROL, runId='r2')


class ParseTests(unittest.TestCase):
    def test_parses_all_statuses(self):
        out = parse(reportlog({'t::p': ('passed', 0), 't::f': ('failed', 0), 't::s': ('skipped', 0),
                               't::x': ('skipped', 1), 't::u': ('passed', 1)}))
        self.assertEqual(out, {'t::p': 'passed', 't::f': 'failed', 't::s': 'skipped', 't::x': 'xfailed', 't::u': 'xpassed'})

    def test_collection_error_is_error(self):
        body = '\n'.join(map(json.dumps, [{'$report_type': 'CollectReport', 'nodeid': 't.py', 'outcome': 'failed'},
                                           {'$report_type': 'SessionFinish'}]))
        trailer = json.dumps({'$report_type': 'Trusted', 'nonce': bg.trusted_nonce(SECRET, JOB, body)})
        self.assertEqual(parse(body + '\n' + trailer), {'t.py': 'error'})

    def test_candidate_cannot_forge_trailer_or_omit_it(self):
        good = reportlog({'t::a': ('passed', 0)})
        edited = good.replace('"outcome": "passed"', '"outcome": "failed"')
        other_job = bg.trusted_nonce(SECRET, 'cd' * 16, good.rsplit('\n', 1)[0])
        for text in (reportlog({'t::a': ('passed', 0)}, nonce='forged'), reportlog({'t::a': ('passed', 0)}, trailer=False),
                     reportlog({'t::a': ('passed', 0)}, finish=False), edited,
                     reportlog({'t::a': ('passed', 0)}, nonce=other_job),
                     json.dumps({'$report_type': 'Trusted', 'nonce': 'n'}) + '\n' + good):
            with self.assertRaises(bg.EvidenceError):
                parse(text)

    def test_conflicting_duplicate_records_become_error(self):
        rows = [{'$report_type': 'TestReport', 'nodeid': 't::a', 'when': 'call', 'outcome': o} for o in ('passed', 'failed')]
        rows += [{'$report_type': 'SessionFinish'}]
        body = '\n'.join(map(json.dumps, rows))
        trailer = json.dumps({'$report_type': 'Trusted', 'nonce': bg.trusted_nonce(SECRET, JOB, body)})
        self.assertEqual(parse(body + '\n' + trailer), {'t::a': 'error'})

    def test_nonce_depends_on_job_and_secret(self):
        self.assertNotEqual(bg.trusted_nonce(b's', 'a'), bg.trusted_nonce(b's', 'b'))
        self.assertNotEqual(bg.trusted_nonce(b's', 'a'), bg.trusted_nonce(b't', 'a'))
        self.assertNotEqual(bg.trusted_nonce(b's', 'a', 'x'), bg.trusted_nonce(b's', 'a', 'y'))


class ExpectationTests(unittest.TestCase):
    def test_resolves_from_matched_controls_including_skip_and_xfail_identities(self):
        e = bg.resolve_expectations(descriptor(), [CONTROL, CONTROL2])
        self.assertEqual(e['hold'], [])
        self.assertEqual(e['expected']['p2p'], P2P)

    def test_f6_without_per_node_pass_ids_holds(self):
        d = descriptor(missingPassIds=dict(f2p=0, p2p=50), phases=dict(f2p=['t::a', 't::b'], p2p=[]),
                       required=dict(f2p=dict(passed=2), p2p=dict(passed=50, skipped=1, xfailed=1)))
        e = bg.resolve_expectations(d, [CONTROL, CONTROL2])
        self.assertIn('descriptor-missing-pass-ids', e['hold'])
        self.assertTrue(any(h.startswith('p2p-counts-differ') for h in e['hold']))
        self.assertEqual(bg.grade(e, dict(f2p=F2P, p2p=P2P))['verdict'], 'hold')

    def test_f6_resolves_only_with_a_full_matching_control(self):
        ids = {f't::p{i}': 'passed' for i in range(50)}
        full = dict(f2p=F2P, p2p={**ids, 't::s': 'skipped', 't::x': 'xfailed'})
        d = descriptor(missingPassIds=dict(f2p=0, p2p=0), phases=dict(f2p=['t::a', 't::b'], p2p=list(ids)),
                       required=dict(f2p=dict(passed=2), p2p=dict(passed=50, skipped=1, xfailed=1)))
        self.assertEqual(bg.resolve_expectations(d, [dict(full, runId='a'), dict(full, runId='b')])['hold'], [])

    def test_holds_on_single_control_disagreement_and_count_drift(self):
        self.assertIn('fewer-than-two-distinct-control-runs', bg.resolve_expectations(descriptor(), [CONTROL])['hold'])
        self.assertIn('fewer-than-two-distinct-control-runs', bg.resolve_expectations(descriptor(), [CONTROL, CONTROL])['hold'])
        flaky = dict(runId='r3', f2p=F2P, p2p={**P2P, 't::c': 'failed'})
        self.assertIn('p2p-controls-disagree', bg.resolve_expectations(descriptor(), [CONTROL, flaky])['hold'])
        drift = dict(runId='d', f2p=F2P, p2p={'t::c': 'passed', 't::s': 'skipped'})
        e = bg.resolve_expectations(descriptor(), [drift, dict(drift, runId='e')])
        self.assertTrue(any(h.startswith('p2p-counts-differ') for h in e['hold']))

    def test_inactive_historical_task_holds(self):
        self.assertIn('inactive-task', bg.resolve_expectations(descriptor(task='H1'), [CONTROL, CONTROL2])['hold'])


class GradeTests(unittest.TestCase):
    def setUp(self):
        self.e = bg.resolve_expectations(descriptor(), [CONTROL, CONTROL2])

    def test_reference_passes(self):
        self.assertEqual(bg.grade(self.e, CONTROL)['verdict'], 'pass')

    def test_control_defects_fail(self):
        cases = {'unchanged': dict(f2p={'t::a': 'failed', 't::b': 'failed'}, p2p=P2P),
                 'missing-test': dict(f2p={'t::a': 'passed'}, p2p=P2P),
                 'collection-error': dict(f2p={'t::a': 'error', 't::b': 'error'}, p2p=P2P),
                 'skip-swapped-for-pass': dict(f2p=F2P, p2p={**P2P, 't::s': 'passed'}),
                 'xfail-became-pass': dict(f2p=F2P, p2p={**P2P, 't::x': 'xpassed'}),
                 'deletion': dict(f2p=F2P, p2p={'t::s': 'skipped', 't::x': 'xfailed'}),
                 'unexpected-collection-error': dict(f2p=F2P, p2p={**P2P, 'extra_test.py': 'error'})}
        for name, observed in cases.items():
            self.assertEqual(bg.grade(self.e, observed)['verdict'], 'fail', name)

    def test_candidate_output_cannot_replace_observed_outcomes(self):
        # Statuses are only ever read from the trusted report; a candidate printing PASSED lines has no channel.
        forged = reportlog(dict.fromkeys(F2P, ('passed', 0)), nonce='candidate-guess')
        with self.assertRaises(bg.EvidenceError):
            parse(forged)


FULL = {'r': 'reference', 'u': 'unchanged', 'd': 'defective:mode'}


def full_verdicts(**over):
    return {**{k: ('pass' if v == 'reference' else 'fail') for k, v in FULL.items()}, **over}


class JoinTests(unittest.TestCase):
    def sealed(self, verdicts):
        return [bg.seal(i, dict(verdict=v, reasons=[])) for i, v in verdicts.items()]

    def run_join(self, sealed, labels=FULL, **kw):
        return bg.join(sealed, labels, kw.pop('commitment', bg.commit_seals(sealed)), **kw)

    def test_clean_three_tree_join(self):
        self.assertEqual(self.run_join(self.sealed(full_verdicts())), dict(ok=True, problems=[], warnings=[]))

    def test_batch_must_be_exactly_reference_unchanged_defective(self):
        for labels in (dict(r='reference', u='unchanged'), {**FULL, 'e': 'defective:binary'},
                       dict(r='reference', u='unchanged', d='unchanged')):
            v = {k: ('pass' if x == 'reference' else 'fail') for k, x in labels.items()}
            self.assertIn('control-batch-must-be-reference-unchanged-defective', self.run_join(self.sealed(v), labels)['problems'])
        self.assertIn('control-set-unknown-label:defective:bogus',
                      self.run_join(self.sealed(full_verdicts()), dict(FULL, d='defective:bogus'))['problems'])

    def test_batch_covers_all_tasks_and_defect_variants(self):
        good, bad = dict(ok=True), dict(ok=False)
        labs = {t: dict(r='reference', u='unchanged', d=f'defective:{bg.DEFECTS[i % 5]}') for i, t in enumerate(bg.TASKS)}
        self.assertEqual(bg.batch_problems({t: (v, good) for t, v in labs.items()}), [])
        short = {t: (v, good) for t, v in labs.items() if t != 'F6'}
        self.assertIn('missing-task:F6', bg.batch_problems(short))
        failed_join = {t: (v, bad if t == 'F6' else good) for t, v in labs.items()}
        self.assertIn('missing-task:F6', bg.batch_problems(failed_join))
        historical = {**{t: (v, good) for t, v in labs.items() if t != 'F6'},
                      'H1': (dict(labs['F6']), good), 'F6': (dict(labs['F6'], d='defective:mode'), good)}
        self.assertEqual(bg.batch_problems(historical), bg.batch_problems(
            {**{t: (v, good) for t, v in labs.items() if t != 'F6'}, 'F6': (dict(labs['F6'], d='defective:mode'), good)}))
        same = {t: (dict(v, d='defective:mode'), good) for t, v in labs.items()}
        self.assertIn('defective-variant-never-exercised:binary', bg.batch_problems(same))

    def test_reversed_labels_detected(self):
        v = {k: ('fail' if x == 'reference' else 'pass') for k, x in FULL.items()}
        r = self.run_join(self.sealed(v))
        self.assertFalse(r['ok'])
        self.assertIn('reversed-order', r['problems'])

    def test_tampered_seal_missing_hold_and_unlabelled(self):
        s = self.sealed(full_verdicts())
        s[1]['verdict']['verdict'] = 'pass'
        self.assertIn('seal-mismatch:u', self.run_join(s)['problems'])
        self.assertIn('hold:unchanged', self.run_join(self.sealed(full_verdicts(u='hold')))['problems'])
        self.assertIn('unlabelled:zz', self.run_join(self.sealed({**full_verdicts(), 'zz': 'fail'}))['problems'])
        self.assertIn('missing-sealed-result', self.run_join(self.sealed({k: v for k, v in full_verdicts().items()
                                                                          if k != 'd'}))['problems'])

    def test_seals_must_match_the_commitment_made_before_labels(self):
        s = self.sealed(full_verdicts(u='pass'))
        early = bg.commit_seals(self.sealed(full_verdicts()))
        self.assertIn('seals-differ-from-prior-commitment', self.run_join(s, commitment=early)['problems'])

    def test_sorted_release_order_is_a_warning_not_a_rejection(self):
        s = self.sealed(full_verdicts())
        r = self.run_join(s, release_order=sorted(FULL, key=lambda k: FULL[k]))
        self.assertTrue(r['ok'])
        self.assertEqual(r['warnings'], ['release-order-sorted-by-label'])
        self.assertEqual(self.run_join(s, release_order=['r', 'u', 'd'])['warnings'], [])


class IsolationTests(unittest.TestCase):
    def test_generated_argv_is_compliant(self):
        self.assertEqual(bg.isolation_violations(bg.container_argv(IMG, '/c', '/o', ['pytest']), ROOTS), [])

    def test_unpinned_image_refused(self):
        with self.assertRaises(ValueError):
            bg.container_argv('registry/x:latest', '/c', '/o', ['pytest'])

    def test_unreviewed_image_is_denied(self):
        argv = bg.container_argv('registry/y@sha256:' + 'b' * 64, '/c', '/o', ['pytest'])
        self.assertIn('image-not-the-reviewed-grader-image', bg.isolation_violations(argv, ROOTS))

    def test_audit_enforces_the_whole_policy_not_only_named_flags(self):
        good = bg.container_argv(IMG, '/c', '/o', ['pytest'])
        for mutate in (lambda a: [x for x in a if x not in ('--cap-drop', 'ALL')],
                       lambda a: [x for x in a if x != 'no-new-privileges'],
                       lambda a: [x.replace('65534:65534', '0:0') for x in a],
                       lambda a: [x.replace(':ro', ':rw') for x in a],
                       lambda a: a[:2] + ['--device', '/dev/sda'] + a[2:],
                       lambda a: a[:-1] + ['-v', '/etc:/etc', 'pytest'],
                       lambda a: a[:2] + ['--add-host', 'x:1.2.3.4'] + a[2:]):
            self.assertIn('argv-not-canonical', bg.isolation_violations(mutate(good), ROOTS))

    def test_canonical_argv_with_unapproved_mount_sources_is_denied(self):
        with tempfile.TemporaryDirectory() as d:
            job, key = Path(d) / 'job', Path(d) / 'allocation'
            for x in (job, key, Path(d) / 'out'):
                x.mkdir()
            roots = dict(candidate=str(job), out=str(Path(d) / 'out'), image=IMG)
            self.assertEqual(bg.isolation_violations(bg.container_argv(IMG, str(job), roots['out'], ['t']), roots), [])
            swapped = bg.isolation_violations(bg.container_argv(IMG, str(key), roots['out'], ['t']), roots)
            self.assertIn('mount-not-approved:candidate', swapped)
            self.assertIn('mount-not-approved:out', bg.isolation_violations(
                bg.container_argv(IMG, str(job), str(key), ['t']), roots))

    def test_violations_named(self):
        argv = ['docker', 'run', '-v', '/Users/me/.local/share/minsky-eval-runs/x/allocation:/k', '-v',
                '/var/run/docker.sock:/s', '-e', 'ANTHROPIC_API_KEY=1', IMG]
        v = bg.isolation_violations(argv, ROOTS, env={'GITHUB_TOKEN': 'x'})
        for want in ('network-not-disabled', 'writable-root', 'docker-socket', 'env-passed:ANTHROPIC_API_KEY',
                     'secret-env:GITHUB_TOKEN'):
            self.assertIn(want, v)
        self.assertTrue(any(x.startswith('forbidden-mount:') for x in v))

    def test_denies_key_sibling_controller_and_agent_paths(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d) / 'job'; root.mkdir()
            (root / 'ok.txt').write_text('x')
            for name in ('allocation', 'controller', 'sibling'):
                (Path(d) / name).mkdir()
            (root / 'escape').symlink_to(Path(d) / 'allocation')
            self.assertFalse(bg.path_denied(root / 'ok.txt', [root]))
            for p in (Path(d) / 'allocation', Path(d) / 'controller', Path(d) / 'sibling', root / 'escape', '/etc/passwd'):
                self.assertTrue(bg.path_denied(p, [root]), p)


if __name__ == '__main__':
    unittest.main()
