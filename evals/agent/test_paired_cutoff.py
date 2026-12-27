"""Deterministic unit tests for agent.paired_cutoff.supervise."""

import unittest

from agent.paired_cutoff import supervise

TRIAL_ID = "trial-cutoff-1"
EXPECTED_KEYS = {"trial_id", "reason", "revoked", "retired", "complete"}


def make_harness(
    *,
    clock_values=(100, 200),
    wait_result="completed",
    revoke_result=True,
    retire_result=True,
):
    """Build deterministic injected callbacks that record call order."""
    calls = []
    clock_iter = iter(clock_values)

    def clock_ns():
        try:
            value = next(clock_iter)
        except StopIteration:
            value = clock_values[-1]
        calls.append(("clock", value))
        if isinstance(value, BaseException):
            raise value
        return value

    def wait_event(remaining_ns):
        calls.append(("wait", remaining_ns))
        if isinstance(wait_result, BaseException):
            raise wait_result
        return wait_result

    def revoke(trial_id):
        calls.append(("revoke", trial_id))
        if isinstance(revoke_result, BaseException):
            raise revoke_result
        return revoke_result

    def retire(trial_id):
        calls.append(("retire", trial_id))
        if isinstance(retire_result, BaseException):
            raise retire_result
        return retire_result

    return calls, clock_ns, wait_event, revoke, retire


class PairedCutoffTest(unittest.TestCase):
    def run_supervise(
        self,
        *,
        trial_id=TRIAL_ID,
        deadline_ns=1000,
        clock_values=(100, 200),
        wait_result="completed",
        revoke_result=True,
        retire_result=True,
    ):
        calls, clock_ns, wait_event, revoke, retire = make_harness(
            clock_values=clock_values,
            wait_result=wait_result,
            revoke_result=revoke_result,
            retire_result=retire_result,
        )
        result = supervise(
            trial_id=trial_id,
            deadline_ns=deadline_ns,
            clock_ns=clock_ns,
            wait_event=wait_event,
            revoke=revoke,
            retire=retire,
        )
        return result, calls

    def assert_result(self, result, *, trial_id=TRIAL_ID, revoked, retired, complete):
        self.assertIs(type(result), dict)
        self.assertEqual(set(result.keys()), EXPECTED_KEYS)
        self.assertIs(type(result["trial_id"]), str)
        self.assertEqual(result["trial_id"], trial_id)
        self.assertIs(type(result["reason"]), str)
        self.assertTrue(result["reason"].strip())
        self.assertIs(type(result["revoked"]), bool)
        self.assertIs(result["revoked"], revoked)
        self.assertIs(type(result["retired"]), bool)
        self.assertIs(result["retired"], retired)
        self.assertIs(type(result["complete"]), bool)
        self.assertIs(result["complete"], complete)

    def assert_revoke_then_retire(self, calls, trial_id=TRIAL_ID):
        cleanup = [entry for entry in calls if entry[0] in ("revoke", "retire")]
        self.assertEqual(cleanup, [("revoke", trial_id), ("retire", trial_id)])

    def test_timely_completed_orders_callbacks_and_completes(self):
        result, calls = self.run_supervise(deadline_ns=1000, clock_values=(400, 999))
        self.assert_result(result, revoked=True, retired=True, complete=True)
        self.assertEqual(
            calls,
            [
                ("clock", 400),
                ("wait", 600),
                ("clock", 999),
                ("revoke", TRIAL_ID),
                ("retire", TRIAL_ID),
            ],
        )

    def test_boundary_zero_elapsed_and_one_ns_budget_complete(self):
        cases = [
            ("one_ns_budget_at_zero", 1, (0, 0), 1),
            ("zero_elapsed_mid_window", 1000, (500, 500), 500),
            ("one_ns_before_deadline", 1000, (999, 999), 1),
        ]
        for label, deadline_ns, clock_values, expected_budget in cases:
            with self.subTest(label=label):
                result, calls = self.run_supervise(
                    deadline_ns=deadline_ns,
                    clock_values=clock_values,
                )
                self.assert_result(result, revoked=True, retired=True, complete=True)
                self.assertIn(("wait", expected_budget), calls)
                self.assert_revoke_then_retire(calls)

    def test_expiry_at_or_past_deadline_before_wait_skips_wait(self):
        cases = [
            ("at_zero_deadline", 0, (0,)),
            ("at_deadline", 1000, (1000,)),
            ("past_deadline", 1000, (1001,)),
        ]
        for label, deadline_ns, clock_values in cases:
            with self.subTest(label=label):
                result, calls = self.run_supervise(
                    deadline_ns=deadline_ns,
                    clock_values=clock_values,
                )
                self.assert_result(result, revoked=True, retired=True, complete=False)
                self.assertFalse(any(name == "wait" for name, _ in calls))
                self.assert_revoke_then_retire(calls)

    def test_expiry_at_or_past_deadline_after_wait_cannot_complete(self):
        for label, clock_values in [
            ("at_deadline_after_wait", (400, 1000)),
            ("past_deadline_after_wait", (400, 1001)),
        ]:
            with self.subTest(label=label):
                result, calls = self.run_supervise(
                    deadline_ns=1000,
                    clock_values=clock_values,
                )
                self.assert_result(result, revoked=True, retired=True, complete=False)
                self.assertIn(("wait", 600), calls)
                self.assert_revoke_then_retire(calls)

    def test_regressed_clock_cannot_complete(self):
        for label, clock_values in [
            ("regressed_by_one_ns", (500, 499)),
            ("regressed_to_zero", (500, 0)),
        ]:
            with self.subTest(label=label):
                result, calls = self.run_supervise(
                    deadline_ns=1000,
                    clock_values=clock_values,
                )
                self.assert_result(result, revoked=True, retired=True, complete=False)
                self.assert_revoke_then_retire(calls)

    def test_non_complete_known_events_revoke_and_retire(self):
        for event in ("lost", "cancelled", None):
            with self.subTest(event=event):
                result, calls = self.run_supervise(
                    clock_values=(200, 300),
                    wait_result=event,
                )
                self.assert_result(result, revoked=True, retired=True, complete=False)
                self.assertIn(("wait", 800), calls)
                self.assert_revoke_then_retire(calls)

    def test_unknown_and_non_string_events_cannot_complete(self):
        bad_events = [
            "done",
            "COMPLETED",
            "",
            "untrusted-external-event",
            True,
            1,
            {"event": "completed"},
            b"completed",
        ]
        for event in bad_events:
            with self.subTest(event=event):
                result, calls = self.run_supervise(
                    clock_values=(200, 300),
                    wait_result=event,
                )
                self.assert_result(result, revoked=True, retired=True, complete=False)
                self.assertNotEqual(result["reason"], "untrusted-external-event")
                self.assert_revoke_then_retire(calls)

    def test_wait_event_exception_stops_and_revokes(self):
        result, calls = self.run_supervise(
            clock_values=(200, 300),
            wait_result=RuntimeError("wait failed"),
        )
        self.assert_result(result, revoked=True, retired=True, complete=False)
        self.assert_revoke_then_retire(calls)

    def test_invalid_clock_before_and_after_wait_cannot_complete(self):
        bad_clocks = [None, True, False, 100.0, "100", -1, RuntimeError("clock broke")]
        for bad in bad_clocks:
            with self.subTest(phase="before", bad=bad):
                result, calls = self.run_supervise(clock_values=(bad,))
                self.assert_result(result, revoked=True, retired=True, complete=False)
                self.assertFalse(any(name == "wait" for name, _ in calls))
                self.assert_revoke_then_retire(calls)
            with self.subTest(phase="after", bad=bad):
                result, calls = self.run_supervise(clock_values=(100, bad))
                self.assert_result(result, revoked=True, retired=True, complete=False)
                self.assertIn(("wait", 900), calls)
                self.assert_revoke_then_retire(calls)

    def test_invalid_deadline_with_known_trial_stops_without_wait(self):
        for bad_deadline in (None, True, False, 1000.0, "1000", -1):
            with self.subTest(deadline_ns=bad_deadline):
                result, calls = self.run_supervise(deadline_ns=bad_deadline)
                self.assert_result(result, revoked=True, retired=True, complete=False)
                self.assertFalse(any(name == "wait" for name, _ in calls))
                self.assert_revoke_then_retire(calls)

    def test_revoke_false_non_bool_or_exception_never_retires(self):
        uncertain = [False, None, 1, "true", [True], {"ok": True}, RuntimeError("revoke boom")]
        for revoke_result in uncertain:
            for event in ("completed", "cancelled"):
                with self.subTest(revoke_result=revoke_result, event=event):
                    result, calls = self.run_supervise(
                        wait_result=event,
                        revoke_result=revoke_result,
                        retire_result=True,
                    )
                    self.assert_result(result, revoked=False, retired=False, complete=False)
                    self.assertEqual(
                        [entry for entry in calls if entry[0] in ("revoke", "retire")],
                        [("revoke", TRIAL_ID)],
                    )

    def test_retire_false_non_bool_or_exception_marks_incomplete(self):
        uncertain = [False, None, 1, "true", [True], RuntimeError("retire boom")]
        for retire_result in uncertain:
            with self.subTest(retire_result=retire_result):
                result, calls = self.run_supervise(
                    revoke_result=True,
                    retire_result=retire_result,
                )
                self.assert_result(result, revoked=True, retired=False, complete=False)
                self.assert_revoke_then_retire(calls)

    def test_malformed_trial_id_raises_value_error_without_callbacks(self):
        for bad_id in ("", "   ", "\t\n", None, 123, True, b"trial-1", ["trial-1"]):
            with self.subTest(trial_id=bad_id):
                calls, clock_ns, wait_event, revoke, retire = make_harness()
                with self.assertRaises(ValueError):
                    supervise(
                        trial_id=bad_id,
                        deadline_ns=1000,
                        clock_ns=clock_ns,
                        wait_event=wait_event,
                        revoke=revoke,
                        retire=retire,
                    )
                self.assertEqual(calls, [])

    def test_supervise_requires_keyword_arguments(self):
        calls, clock_ns, wait_event, revoke, retire = make_harness()
        with self.assertRaises(TypeError):
            supervise(TRIAL_ID, 1000, clock_ns, wait_event, revoke, retire)
        self.assertEqual(calls, [])


if __name__ == "__main__":
    unittest.main()
