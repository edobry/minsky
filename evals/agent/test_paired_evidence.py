"""Synthetic observations only. No native client, study input or grading invocation."""
from copy import deepcopy
import hashlib
import unittest

from agent import blind_grader as blind
from agent import paired_comparison as plan
from agent import paired_controller as controller
from agent import paired_evidence as evidence
from agent import paired_runner as runner


def fixture(proposal):
    """Observe the plan twice, once as the trusted monitor and once as the blind grader."""
    observations, handoffs, seals = {}, {}, {}
    for entry in proposal['schedule']:
        key = entry['blindId']
        pins = proposal['cases'][entry['task']]
        patch = controller.schedule_digest(dict(synthetic=key))
        requests = [controller.schedule_digest([key, index]) for index in range(3)]
        observations[key] = dict(
            blindId=key, status='completed', task=entry['task'], arm=entry['arm'],
            provider=entry['provider'], runtime=entry['runtime'], model=entry['modelCandidate'],
            effort=entry['effort'], casePins=deepcopy(pins), seconds=proposal['seconds'],
            treatment='verified' if entry['arm'] == 'minsky' else 'absent',
            # An honest completion records cutoff separately from teardown and accounting.
            isolated=True, revoked=True, retired=True, fallback=False, accountingComplete=True,
            admitted=3, observed=3, admittedIds=requests, observedIds=requests[::-1], patchSha256=patch,
        )
        handoffs[key] = dict(version=1, task=entry['task'], blindId=key, baseSha256=pins['baseSha256'],
                             graderSha256=pins['graderSha256'], treeOid=pins['treeOid'], patchSha256=patch)
        seals[key] = blind.seal(key, dict(verdict='fail', reasons=['synthetic miss'], mismatchCount=1))
    return observations, handoffs, seals


class EvidenceTests(unittest.TestCase):
    def setUp(self):
        self.plan = plan.build_plan(**plan.example_inputs(two_gemini=False))
        self.expected = plan.commitment(self.plan)
        self.obs, self.handoffs, self.seals = fixture(self.plan)
        self.receipt = evidence.commit_evidence(self.obs, self.handoffs, self.seals)
        self.entry = next(row for row in self.plan['schedule']
                          if row['provider'] == 'gemini' and row['arm'] == 'minsky')
        self.key = self.entry['blindId']
        self.other = next(row['blindId'] for row in self.plan['schedule']
                          if row['pair'] == self.entry['pair'] and row['arm'] == 'stock')

    def check(self, *, recommit=True):
        receipt = (evidence.commit_evidence(self.obs, self.handoffs, self.seals)
                   if recommit else self.receipt)
        return evidence.reconcile(self.plan, self.expected, self.obs, self.handoffs, self.seals, receipt,
                                  original_profiles=plan.example_originals())

    def assert_held(self, reason, arm='minsky'):
        result = self.check()
        pair = self.entry['pair']
        self.assertEqual(len(result['matched']), 29)
        self.assertNotIn(pair, result['matched'])
        self.assertEqual(set(result['withheld']), {pair})
        self.assertIn(reason, result['withheld'][pair][arm])

    def collected(self):
        patches = {key: key.encode() for key in self.handoffs}
        for key, patch in patches.items():
            digest = hashlib.sha256(patch).hexdigest()
            self.obs[key]['patchSha256'] = self.handoffs[key]['patchSha256'] = digest
        return patches

    def release(self, patches, retired=lambda key: True):
        return evidence.release_batch(self.plan, self.expected, self.obs, self.handoffs, patches, retired,
                                      original_profiles=plan.example_originals())

    def test_matching_counts_cannot_replace_revocation_before_release(self):
        patches = self.collected()
        del self.obs[self.key]['revoked']
        seen = []
        with self.assertRaises(controller.Rejected):
            self.release(patches, lambda key: seen.append(key) is None)
        self.assertEqual(seen, [])

    def test_matching_counts_cannot_replace_revocation_at_reconciliation(self):
        with self.subTest(evidence='missing'):
            del self.obs[self.key]['revoked']
            self.assert_held('revocation unverified')
        with self.subTest(evidence='explicitly false'):
            self.obs[self.key]['revoked'] = False
            self.assert_held('revocation unverified')

    def test_whole_batch_is_independently_permuted_after_collection(self):
        patches = self.collected()
        seen = set()
        receipt, jobs = self.release(patches, lambda key: seen.add(key) is None)
        self.assertEqual(seen, set(patches))
        self.assertRegex(receipt['nonce'], r'\A[0-9a-f]{64}\Z')
        order = sorted(patches, key=lambda k: controller.schedule_digest([receipt['nonce'], k]))
        self.assertEqual([handoff['blindId'] for handoff, _ in jobs], order)
        self.assertEqual(receipt['orderSha256'], controller.schedule_digest(order))
        self.assertEqual(len(jobs), 60)
        for handoff, patch in jobs:
            self.assertEqual(set(handoff), set(controller.HANDOFF_FIELDS))
            key = handoff['blindId']
            self.assertEqual(handoff, self.handoffs[key])
            self.assertEqual(patch, patches[key])
            self.assertIsNot(handoff, self.handoffs[key])

    def test_no_partial_release_or_extra_metadata_on_bad_collection(self):
        for bad in ('unfinished', 'label', 'patch', 'not retired', 'different task', 'extra'):
            with self.subTest(bad=bad):
                self.obs, self.handoffs, self.seals = fixture(self.plan)
                patches = self.collected()
                if bad == 'unfinished':
                    self.obs.pop(self.key)
                elif bad == 'label':
                    self.handoffs[self.key]['arm'] = 'minsky'
                elif bad == 'patch':
                    patches[self.key] = b'changed'
                elif bad == 'different task':
                    self.handoffs[self.key]['task'] = 'F1' if self.entry['task'] != 'F1' else 'F2'
                elif bad == 'extra':
                    patches['extra'] = b'unplanned'
                with self.assertRaises(controller.Rejected):
                    self.release(patches, lambda key: bad != 'not retired' or key != self.key)

    def test_unsupported_attempt_is_recorded_without_a_grading_job(self):
        patches = self.collected()
        self.obs[self.key] = dict(status='unsupported', blindId=self.key)
        del self.handoffs[self.key], patches[self.key]
        _, jobs = self.release(patches)
        self.assertCountEqual([h['blindId'] for h, _ in jobs], patches)

    def test_fresh_expectations_required_at_release_and_at_join(self):
        patches = self.collected()
        originals = plan.example_originals()
        originals[1]['modelCandidate'] = 'claude-other'
        with self.assertRaises(controller.Rejected):
            evidence.release_batch(self.plan, self.expected, self.obs, self.handoffs, patches, lambda key: True,
                                   original_profiles=originals)
        receipt = evidence.commit_evidence(self.obs, self.handoffs, self.seals)
        with self.assertRaises(controller.Rejected):
            evidence.reconcile(self.plan, self.expected, self.obs, self.handoffs, self.seals, receipt,
                               original_profiles=originals)

    def test_receiver_claim_even_from_an_interrupted_arm_quarantines_the_conflict(self):
        other = next(row['blindId'] for row in self.plan['schedule'] if row['provider'] == 'codex')
        self.obs[other] = dict(status='interrupted', blindId=other,
                               observedIds=[self.obs[self.key]['admittedIds'][0]])
        report = self.check()
        self.assertEqual(len(report['matched']), 28)
        self.assertIn('request', report['withheld'][self.entry['pair']]['minsky'])

    def test_count_gap_keeps_verified_correctness_and_marks_usage_unknown(self):
        # A count discrepancy alone affects usage, even when the patch fails the task.
        patches = self.collected()
        record = self.obs[self.key]
        record.update(accountingComplete=False, revoked=True, observed=2,
                      observedIds=record['observedIds'][:2], accountingReasons=['missing_receiver_id'])
        result = self.check()
        self.assertEqual(len(result['matched']), 30)
        self.assertEqual(result['withheld'], {})
        self.assertEqual(result['usageUnknown'], {self.entry['pair']: {'minsky': 'request count mismatch'}})
        _, jobs = self.release(patches)
        self.assertEqual(len(jobs), len(self.plan['schedule']))

    def test_failed_tasks_still_count_as_comparable(self):
        result = self.check(recommit=False)
        self.assertEqual(result['withheld'], {})
        self.assertEqual(len(result['matched']), 30)
        self.assertEqual(self.receipt['sealSha256'], runner.seal_commitment(self.seals))
        self.assertEqual(set(self.handoffs[self.key]), set(controller.HANDOFF_FIELDS))

    def test_fallback_or_different_actual_identity_cannot_pass(self):
        for field, value in (('runtime', 'codex'), ('model', 'gpt-6-luna'), ('provider', 'codex'),
                             ('effort', None), ('effort', 'max'), ('fallback', True),
                             ('fallback', 0), ('task', 'H1'), ('arm', 'stock')):
            with self.subTest(field=field, value=value):
                original = self.obs[self.key][field]
                self.obs[self.key][field] = value
                self.assert_held(field)
                self.obs[self.key][field] = original

    def test_each_arm_has_its_own_treatment_requirement(self):
        self.obs[self.other]['treatment'] = 'verified'
        self.assert_held('treatment', 'stock')
        self.obs[self.other]['treatment'] = 'absent'
        for state in ('instructions', 'absent', None):
            with self.subTest(state=state):
                self.obs[self.key]['treatment'] = state
                self.assert_held('treatment')

    def test_unknown_accounting_or_isolation_is_not_a_zero(self):
        for field, value in (('admitted', 2), ('admitted', True), ('observed', 0),
                             ('observed', 3.0), ('accountingComplete', 1),
                             ('isolated', None), ('retired', False), ('seconds', 1)):
            with self.subTest(field=field):
                original = self.obs[self.key][field]
                self.obs[self.key][field] = value
                self.assert_held(field)
                self.obs[self.key][field] = original
        self.obs[self.key].update(admitted=0, observed=0)
        self.assert_held('admitted')

    def test_counts_alone_cannot_hide_a_duplicate_or_an_unrelated_request(self):
        record = self.obs[self.key]
        other = self.obs[self.other]
        original = record['observedIds']
        for wrong in ([], None, original[:2], [original[0]] * 3,
                      [original[0], original[1], 'f' * 64]):
            with self.subTest(value=wrong):
                record['observedIds'] = wrong
                self.assert_held('request')
        # A conflict within the pair now withholds both attempts, even if only one meter is wrong.
        record['observedIds'] = [original[0], original[1], other['observedIds'][0]]
        report = self.check()
        self.assertEqual(len(report['matched']), 29)
        reasons = report['withheld'][self.entry['pair']]
        self.assertEqual(set(reasons), {'minsky', 'stock'})
        self.assertTrue(all('request' in reason for reason in reasons.values()))
        record['observedIds'] = original
        record['admittedIds'] = [original[0]] * 3
        self.assert_held('request')

    def test_same_request_credited_to_two_attempts_quarantines_both(self):
        key = next(row['blindId'] for row in self.plan['schedule']
                   if row['provider'] == 'codex' and row['arm'] == 'stock')
        for field in ('admittedIds', 'observedIds'):
            self.obs[key][field] = self.obs[self.key][field]
        report = self.check()
        self.assertEqual(len(report['matched']), 28)
        self.assertEqual(len(report['withheld']), 2)
        self.assertTrue(all('request' in next(iter(reasons.values()))
                            for reasons in report['withheld'].values()))

    def test_invalid_evidence_for_older_clients_has_the_same_effect(self):
        by_provider = {entry['provider']: entry['blindId'] for entry in self.plan['schedule']}
        for key in by_provider.values():
            del self.obs[key]['accountingComplete']
        self.assertEqual(len(self.check()['matched']), 27)

    def test_a_valid_committed_pass_and_a_miss_remain_comparable(self):
        self.seals[self.other] = blind.seal(self.other, dict(verdict='pass', reasons=[], mismatchCount=0))
        self.assertEqual(len(self.check()['matched']), 30)
        # No pass or failure labels are needed to decide whether a pair is comparable.
        self.assertEqual(set(self.check()), {'matched', 'withheld'})

    def test_incomplete_pair_preserves_both_causes(self):
        del self.obs[self.other]
        self.obs[self.key] = dict(status='unsupported', blindId=self.key)
        result = self.check()
        reasons = result['withheld'][self.entry['pair']]
        self.assertEqual(set(reasons), {'stock', 'minsky'})
        self.assertIn('missing', reasons['stock'])
        self.assertIn('unsupported', reasons['minsky'])
        self.obs[self.key]['status'] = 'interrupted'
        self.assert_held('interrupted')

    def test_mismatched_public_input_or_grade_binding(self):
        original = deepcopy(self.obs[self.key])
        self.obs[self.key]['casePins']['promptSha256'] = '0' * 64
        self.assert_held('casePins')
        self.obs[self.key] = original
        for name, changed in (('graderSha256', 'f' * 64), ('treeOid', '1' * 40),
                              ('patchSha256', '2' * 64), ('blindId', self.other),
                              ('baseSha256', '3' * 64), ('task', 'H1'), ('version', True)):
            with self.subTest(name=name):
                saved = self.handoffs[self.key][name]
                self.handoffs[self.key][name] = changed
                self.assert_held('handoff')
                self.handoffs[self.key][name] = saved
        self.handoffs[self.key]['provider'] = 'gemini'
        self.assert_held('handoff')

    def test_held_missing_or_crosswired_seal(self):
        self.seals[self.key] = blind.seal(self.key, dict(verdict='hold', reasons=['fixture']))
        self.assert_held('hold')
        self.seals[self.key] = self.seals[self.other]
        self.assert_held('seal')
        del self.seals[self.key]
        self.assert_held('seal')

    def test_malformed_and_changed_verdict_are_not_accepted(self):
        for malformed in (None, {}, [], dict(verdict='pass'), dict(verdict={'verdict': []})):
            with self.subTest(malformed=malformed):
                self.seals[self.key] = malformed
                self.assert_held('seal')
        self.seals[self.key] = blind.seal(self.key, dict(verdict='fail'))
        self.seals[self.key]['verdict']['verdict'] = 'pass'
        self.assert_held('seal')

    def test_wrong_plan_or_changed_archive_stops_entire_join(self):
        for source in (self.obs, self.handoffs, self.seals):
            with self.subTest(source=list(source[self.key])):
                original = source.pop(self.key)
                with self.assertRaises(controller.Rejected):
                    self.check(recommit=False)
                source[self.key] = original
        self.expected = '0' * 64
        with self.assertRaises(controller.Rejected):
            self.check()

    def test_wrong_id_and_unexpected_entry(self):
        self.obs[self.key]['blindId'] = self.other
        self.assert_held('blindId')
        self.obs['unexpected'] = {}
        with self.assertRaises(controller.Rejected):
            self.check()
