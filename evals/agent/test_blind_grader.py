"""mt#5653: blind handoff + offline grader. Every fixture is synthetic: no Docker, no network, no allocation key."""
import json, os, random, tempfile, unittest
from pathlib import Path
from agent import blind_handoff as bh, blind_grader as bg

IMG = 'registry/x@sha256:' + 'a' * 64


def handoff(**kw):
    base = dict(version=1, blindId='ab' * 16, task='F2', baseSha256='1' * 64, graderSha256='2' * 64,
                patchSha256='3' * 64, treeOid='4' * 40)
    return {**base, **kw}


def release_args(patch=b'diff', desc=b'descriptor'):
    h = handoff(patchSha256=bh.sha256(patch), graderSha256=bh.sha256(desc))
    return h, dict(candidate=patch, base_sha256=h['baseSha256'], descriptor_bytes=desc, observed_tree_oid=h['treeOid'],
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
                    bh.release_candidate(h, **kw, grader_writable=grader, worker_writable=[str(sub)])
            other = Path(d) / 'g'; other.mkdir()
            self.assertEqual(bh.release_candidate(h, **kw, grader_writable=[str(other)], worker_writable=[str(sub)]), b'diff')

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


def reportlog(nodes, nonce='n', trailer=True, finish=True):
    rows = []
    for node, (outcome, xf) in nodes.items():
        rows.append({'$report_type': 'TestReport', 'nodeid': node, 'when': 'call', 'outcome': outcome,
                     **({'wasxfail': ''} if xf else {})})
    if finish:
        rows.append({'$report_type': 'SessionFinish', 'exitstatus': 0})
    if trailer:
        rows.append({'$report_type': 'Trusted', 'nonce': nonce})
    return '\n'.join(map(json.dumps, rows))


def descriptor(**kw):
    d = dict(task='F6', ready=False, missingPassIds=dict(f2p=0, p2p=0),
             phases=dict(f2p=['t::a', 't::b'], p2p=['t::c']),
             required=dict(f2p=dict(passed=2), p2p=dict(passed=1, skipped=1, xfailed=1)))
    d.update(kw)
    return d


F2P = {'t::a': 'passed', 't::b': 'passed'}
P2P = {'t::c': 'passed', 't::s': 'skipped', 't::x': 'xfailed'}
CONTROL = dict(f2p=F2P, p2p=P2P)


class ParseTests(unittest.TestCase):
    def test_parses_all_statuses(self):
        out = bg.parse_report_log(reportlog({'t::p': ('passed', 0), 't::f': ('failed', 0), 't::s': ('skipped', 0),
                                             't::x': ('skipped', 1), 't::u': ('passed', 1)}), 'n')
        self.assertEqual(out, {'t::p': 'passed', 't::f': 'failed', 't::s': 'skipped', 't::x': 'xfailed', 't::u': 'xpassed'})

    def test_collection_error_is_error(self):
        text = reportlog({}, trailer=False).replace('{"$report_type": "SessionFinish"',
              '{"$report_type": "CollectReport", "nodeid": "t.py", "outcome": "failed"}\n{"$report_type": "SessionFinish"')
        out = bg.parse_report_log(text + '\n' + json.dumps({'$report_type': 'Trusted', 'nonce': 'n'}), 'n')
        self.assertEqual(out, {'t.py': 'error'})

    def test_candidate_cannot_forge_trailer_or_omit_it(self):
        for text in (reportlog({'t::a': ('passed', 0)}, nonce='forged'), reportlog({'t::a': ('passed', 0)}, trailer=False),
                     reportlog({'t::a': ('passed', 0)}, finish=False),
                     json.dumps({'$report_type': 'Trusted', 'nonce': 'n'}) + '\n' + reportlog({}, nonce='n')):
            with self.assertRaises(bg.EvidenceError):
                bg.parse_report_log(text, 'n')

    def test_conflicting_duplicate_records_become_error(self):
        rows = [{'$report_type': 'TestReport', 'nodeid': 't::a', 'when': 'call', 'outcome': o} for o in ('passed', 'failed')]
        rows += [{'$report_type': 'SessionFinish'}, {'$report_type': 'Trusted', 'nonce': 'n'}]
        self.assertEqual(bg.parse_report_log('\n'.join(map(json.dumps, rows)), 'n'), {'t::a': 'error'})

    def test_nonce_depends_on_job_and_secret(self):
        self.assertNotEqual(bg.trusted_nonce(b's', 'a'), bg.trusted_nonce(b's', 'b'))
        self.assertNotEqual(bg.trusted_nonce(b's', 'a'), bg.trusted_nonce(b't', 'a'))


class ExpectationTests(unittest.TestCase):
    def test_resolves_from_matched_controls_including_skip_and_xfail_identities(self):
        e = bg.resolve_expectations(descriptor(), [CONTROL, CONTROL])
        self.assertEqual(e['hold'], [])
        self.assertEqual(e['expected']['p2p'], P2P)

    def test_f6_without_per_node_pass_ids_holds(self):
        d = descriptor(missingPassIds=dict(f2p=0, p2p=50), phases=dict(f2p=['t::a', 't::b'], p2p=[]),
                       required=dict(f2p=dict(passed=2), p2p=dict(passed=50, skipped=1, xfailed=1)))
        e = bg.resolve_expectations(d, [CONTROL, CONTROL])
        self.assertIn('descriptor-missing-pass-ids', e['hold'])
        self.assertTrue(any(h.startswith('p2p-counts-differ') for h in e['hold']))
        self.assertEqual(bg.grade(e, dict(f2p=F2P, p2p=P2P))['verdict'], 'hold')

    def test_f6_resolves_only_with_a_full_matching_control(self):
        ids = {f't::p{i}': 'passed' for i in range(50)}
        full = dict(f2p=F2P, p2p={**ids, 't::s': 'skipped', 't::x': 'xfailed'})
        d = descriptor(missingPassIds=dict(f2p=0, p2p=0), phases=dict(f2p=['t::a', 't::b'], p2p=list(ids)),
                       required=dict(f2p=dict(passed=2), p2p=dict(passed=50, skipped=1, xfailed=1)))
        self.assertEqual(bg.resolve_expectations(d, [full, full])['hold'], [])

    def test_holds_on_single_control_disagreement_and_count_drift(self):
        self.assertIn('fewer-than-two-control-runs', bg.resolve_expectations(descriptor(), [CONTROL])['hold'])
        flaky = dict(f2p=F2P, p2p={**P2P, 't::c': 'failed'})
        self.assertIn('p2p-controls-disagree', bg.resolve_expectations(descriptor(), [CONTROL, flaky])['hold'])
        drift = dict(f2p=F2P, p2p={'t::c': 'passed', 't::s': 'skipped'})
        e = bg.resolve_expectations(descriptor(), [drift, drift])
        self.assertTrue(any(h.startswith('p2p-counts-differ') for h in e['hold']))

    def test_inactive_historical_task_holds(self):
        self.assertIn('inactive-task', bg.resolve_expectations(descriptor(task='H1'), [CONTROL, CONTROL])['hold'])


class GradeTests(unittest.TestCase):
    def setUp(self):
        self.e = bg.resolve_expectations(descriptor(), [CONTROL, CONTROL])

    def test_reference_passes(self):
        self.assertEqual(bg.grade(self.e, CONTROL)['verdict'], 'pass')

    def test_control_defects_fail(self):
        cases = {'unchanged': dict(f2p={'t::a': 'failed', 't::b': 'failed'}, p2p=P2P),
                 'missing-test': dict(f2p={'t::a': 'passed'}, p2p=P2P),
                 'collection-error': dict(f2p={'t::a': 'error', 't::b': 'error'}, p2p=P2P),
                 'skip-swapped-for-pass': dict(f2p=F2P, p2p={**P2P, 't::s': 'passed'}),
                 'xfail-became-pass': dict(f2p=F2P, p2p={**P2P, 't::x': 'xpassed'}),
                 'deletion': dict(f2p=F2P, p2p={'t::s': 'skipped', 't::x': 'xfailed'})}
        for name, observed in cases.items():
            self.assertEqual(bg.grade(self.e, observed)['verdict'], 'fail', name)

    def test_candidate_output_cannot_replace_observed_outcomes(self):
        # Statuses are only ever read from the trusted report; a candidate printing PASSED lines has no channel.
        forged = reportlog(dict.fromkeys(F2P, ('passed', 0)), nonce='candidate-guess')
        with self.assertRaises(bg.EvidenceError):
            bg.parse_report_log(forged, bg.trusted_nonce(b'secret', 'job'))


class JoinTests(unittest.TestCase):
    def sealed(self, verdicts):
        return [bg.seal(i, dict(verdict=v, reasons=[])) for i, v in verdicts.items()]

    def test_clean_join(self):
        v = dict(a='pass', b='fail', c='fail')
        labels = dict(a='reference', b='unchanged', c='defective')
        self.assertEqual(bg.join(self.sealed(v), labels), dict(ok=True, problems=[]))

    def test_reversed_labels_detected(self):
        v = dict(a='fail', b='pass', c='pass')
        r = bg.join(self.sealed(v), dict(a='reference', b='unchanged', c='defective'))
        self.assertFalse(r['ok'])
        self.assertIn('reversed-order', r['problems'])

    def test_tampered_seal_missing_hold_and_unlabelled(self):
        s = self.sealed(dict(a='pass', b='fail'))
        s[1]['verdict']['verdict'] = 'pass'
        self.assertIn('seal-mismatch:b', bg.join(s, dict(a='reference', b='unchanged'))['problems'])
        self.assertIn('hold:unchanged', bg.join(self.sealed(dict(a='pass', b='hold')), dict(a='reference', b='unchanged'))['problems'])
        self.assertIn('unlabelled:b', bg.join(self.sealed(dict(a='pass', b='fail')), dict(a='reference'))['problems'])
        self.assertIn('missing-sealed-result', bg.join(self.sealed(dict(a='pass')), dict(a='reference', b='unchanged'))['problems'])

    def test_release_order_correlated_with_labels_is_flagged(self):
        v = dict(a='pass', b='fail', c='fail')
        labels = dict(a='reference', b='unchanged', c='unchanged2')
        for order in (['a', 'b', 'c'], ['c', 'b', 'a']):
            self.assertIn('release-order-leaks-labels', bg.join(self.sealed(v), labels, order)['problems'])
        self.assertNotIn('release-order-leaks-labels', bg.join(self.sealed(v), labels, ['b', 'a', 'c'])['problems'])


class IsolationTests(unittest.TestCase):
    def test_generated_argv_is_compliant(self):
        self.assertEqual(bg.isolation_violations(bg.container_argv(IMG, '/c', '/o', ['pytest'])), [])

    def test_unpinned_image_refused(self):
        with self.assertRaises(ValueError):
            bg.container_argv('registry/x:latest', '/c', '/o', ['pytest'])

    def test_violations_named(self):
        argv = ['docker', 'run', '-v', '/Users/me/.local/share/minsky-eval-runs/x/allocation:/k', '-v',
                '/var/run/docker.sock:/s', '-e', 'ANTHROPIC_API_KEY=1', IMG]
        v = bg.isolation_violations(argv, env={'GITHUB_TOKEN': 'x'})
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
