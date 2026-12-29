"""Hook calls that silently did nothing, the relay's limits, and requests that are not for the model. No Docker."""
from collections import Counter
import http.client
import json
import socket
import threading
import time
import unittest
import urllib.error
import urllib.request

import paired_client_hooks as hooks
from paired_client_protocol import fake_models, recording_server
from paired_client_reports import DURATION, METRIC, HookMetrics, claude_calls, codex_limits, possible_timeouts, problems


def call(event, i, code=0, outcome="success", answered=True):
    started = dict(subtype="hook_started", hook_id=i, hook_event=event)
    return [started, *([dict(started, subtype="hook_response", exit_code=code, outcome=outcome)] if answered else [])]


CONFIGURED = Counter(PreToolUse=3, SessionEnd=2)
SERVED = Counter({("PreToolUse", 0): 2, ("PreToolUse", 2): 1, ("SessionEnd", 0): 2})


class ClaudeAccount(unittest.TestCase):
    good = [*call("PreToolUse", 1), *call("PreToolUse", 2), *call("PreToolUse", 3, code=2, outcome="error")]

    def check(self, events, served=SERVED):
        return problems(True, claude_calls(events), served, CONFIGURED)

    def test_equal_accounts_have_no_problem_although_the_stream_ends_before_session_end(self):
        self.assertEqual(self.check(self.good), [])

    def test_a_call_that_never_reached_the_relay_is_found(self):
        self.assertIn("PreToolUse: the client made 4 hook calls and the relay answered 3",
                      self.check(self.good + call("PreToolUse", 4, code=1, outcome="error")))

    def test_a_call_the_client_did_not_make_is_found(self):
        """The worker can call the relay itself."""
        self.assertTrue(self.check(self.good, SERVED + Counter({("PreToolUse", 0): 1})))
        self.assertTrue(self.check(self.good, SERVED + Counter({("Stop", 0): 1})))

    def test_a_call_the_client_gave_up_on_is_found_although_the_numbers_agree(self):
        for bad in (call("PreToolUse", 3, code=None, outcome="cancelled"), call("PreToolUse", 3, answered=False),
                    call("PreToolUse", 3, code=143, outcome="cancelled")):
            found = self.check(self.good[:4] + bad)
            self.assertTrue(found and not any("the client made" in p for p in found), found)

    def test_a_missing_session_end_is_found(self):
        self.assertEqual(self.check(self.good, SERVED - Counter({("SessionEnd", 0): 1})),
                         ["SessionEnd: the client made 2 hook calls and the relay answered 1"])

    def test_a_hook_that_itself_exits_1_is_minskys_normal_behavior(self):
        served = SERVED + Counter({("PreToolUse", 1): 1})
        self.assertEqual(self.check(self.good + call("PreToolUse", 4, code=1, outcome="error"), served), [])

    def test_stock_has_no_calls_on_either_side(self):
        self.assertEqual(problems(True, claude_calls([]), Counter(), Counter()), [])


def metrics(*points, temporality=1, name=METRIC):
    rows = [dict(attributes=[dict(key=k, value=dict(stringValue=v)) for k, v in
                             (("hook_name", event), ("status", status), ("source", source))], asInt=str(n))
            for event, status, source, n in points]
    return dict(resourceMetrics=[dict(scopeMetrics=[dict(metrics=[
        dict(name=name, sum=dict(dataPoints=rows, aggregationTemporality=temporality))])])])


class CodexAccount(unittest.TestCase):
    def check(self, *points):
        m = HookMetrics()
        m.server.server_close()
        m.receive(metrics(*points))
        return problems(False, m.calls(), SERVED, CONFIGURED)

    def test_denials_count_as_answered_calls(self):
        self.assertEqual(self.check(("PreToolUse", "completed", "project", 2), ("PreToolUse", "blocked", "project", 1),
                                    ("SessionEnd", "completed", "project", 2)), [])

    def test_failed_missing_and_extra_calls_are_found(self):
        end = ("SessionEnd", "completed", "project", 2)
        self.assertTrue(self.check(("PreToolUse", "completed", "project", 2), ("PreToolUse", "failed", "project", 1), end))
        self.assertTrue(self.check(("PreToolUse", "completed", "project", 4), end))
        self.assertTrue(self.check(("PreToolUse", "completed", "project", 3)))
        self.assertTrue(problems(False, Counter(), SERVED, CONFIGURED), "no metrics at all is not agreement")

    def test_every_failure_of_an_event_counts_and_an_unknown_end_is_named(self):
        served = Counter({("Stop", 1): 1})
        for reported in ({("Stop", "failed"): 1, ("Stop", "timed_out"): 1}, {("Stop", "timed_out"): 1, ("Stop", "failed"): 1}):
            self.assertIn("Stop: 2 hook calls failed in the client and the relay sent 1 failures",
                          problems(False, Counter(reported), served, {}))
        self.assertEqual(problems(False, Counter({("Stop", "failed"): 1}), served, {}), [])
        self.assertEqual(problems(False, Counter({("Stop", "timed_out"): 1}), served, {}),
                         ["Stop: 1 hook calls ended in the client as timed_out"])

    def test_a_failed_call_counts_as_a_timeout_unless_it_was_shorter_than_every_limit(self):
        limits = codex_limits([("Stop", 60), ("Stop", 5), ("SessionStart", None), ("SessionEnd", 45)])
        self.assertEqual(limits, dict(Stop=5, SessionStart=600, SessionEnd=3))
        for temporality in (1, 2):
            for event, slowest, timed, suspicious in (("Stop", 400, 2, False), ("Stop", 5000, 2, True), ("Stop", 400, 1, True),
                                                      ("Stop", None, 0, True), ("SessionEnd", 3001, 2, True)):
                m = HookMetrics()
                m.server.server_close()
                body = metrics((event, "failed", "project", 2), (event, "completed", "project", 1), temporality=temporality)
                rows = body["resourceMetrics"][0]["scopeMetrics"][0]["metrics"]
                if slowest:
                    rows.append(dict(name=DURATION, histogram=dict(aggregationTemporality=temporality, dataPoints=[
                        dict(attributes=rows[0]["sum"]["dataPoints"][0]["attributes"], count=str(timed), max=slowest)])))
                m.receive(body)
                self.assertEqual(bool(possible_timeouts(m, limits)), suspicious, (event, slowest, timed))

    def test_a_malformed_or_missing_report_is_never_a_count_of_zero(self):
        """In the stock arm zero is the expected count, so nothing else would notice."""
        def broken(edit):
            body = metrics(("Stop", "completed", "a", 1))
            metric = body["resourceMetrics"][0]["scopeMetrics"][0]["metrics"][0]
            edit(body, metric, metric["sum"], metric["sum"]["dataPoints"][0])
            return body
        cases = [{}, dict(resourceMetrics=[{}]), dict(resourceMetrics=[dict(scopeMetrics=[{}])]),
                 broken(lambda b, m, s, p: m.pop("name")), broken(lambda b, m, s, p: m.pop("sum")),
                 broken(lambda b, m, s, p: s.pop("dataPoints")), broken(lambda b, m, s, p: s.pop("aggregationTemporality")),
                 broken(lambda b, m, s, p: s.update(aggregationTemporality=0)), broken(lambda b, m, s, p: p.pop("asInt")),
                 broken(lambda b, m, s, p: p["attributes"].pop(0)), broken(lambda b, m, s, p: p["attributes"][1].update(value={}))]
        for body in cases:
            with HookMetrics() as m:
                with self.assertRaises(urllib.error.HTTPError, msg=str(body)) as refused:
                    urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{m.port}/v1/metrics", json.dumps(body).encode()), timeout=5)
                refused.exception.close()
            self.assertTrue(problems(False, m.calls(), Counter(), Counter(), m.unread()), body)
        silent, other = HookMetrics(), HookMetrics()
        for m in (silent, other):
            m.server.server_close()
        self.assertEqual(problems(False, silent.calls(), Counter(), Counter(), silent.unread()),
                         ["a report of the client could not be read: none arrived"])
        other.receive(metrics(("Stop", "completed", "a", 1), name="codex.other"))  # a stock run reports, but no hook
        self.assertEqual(problems(False, other.calls(), Counter(), Counter(), other.unread()), [])

    def test_a_negative_hook_count_invalidates_the_stock_arm_even_after_a_good_report(self):
        with HookMetrics() as m:
            m.receive(metrics(name="codex.other"))
            body = metrics(("Stop", "completed", "a", -1))
            request = urllib.request.Request(f"http://127.0.0.1:{m.port}/v1/metrics", json.dumps(body).encode())
            with self.assertRaises(urllib.error.HTTPError) as refused:
                with urllib.request.urlopen(request, timeout=5) as response:
                    response.read()
            refused.exception.close()
            self.assertEqual(refused.exception.code, 400)
        self.assertEqual(m.reports, 1)
        self.assertTrue(problems(False, m.calls(), Counter(), Counter(), m.unread()))

    def test_invalid_counts_never_cancel_or_round_into_a_hook_call(self):
        for temporality in (1, 2):
            for field, bad in (("asInt", "-1"), ("asInt", True), ("asInt", 0.5), ("asInt", "0_0"),
                               ("asDouble", -1.0), ("asDouble", 1.5), ("asDouble", False),
                               ("both", 0), ("count", "-1"), ("count", 0.5), ("count", False),
                               ("max", -1), ("max", True), ("max", float("nan")), ("max", float("inf"))):
                with self.subTest(temporality=temporality, field=field, bad=bad):
                    m = HookMetrics()
                    m.server.server_close()
                    body = metrics(("Stop", "completed", "a", 1), temporality=temporality)
                    metric = body["resourceMetrics"][0]["scopeMetrics"][0]["metrics"][0]
                    point = metric["sum"]["dataPoints"][0]
                    point.pop("asInt")
                    if field in ("count", "max"):
                        metric["name"] = DURATION
                        metric["histogram"] = metric.pop("sum")
                        point.update(count="1", max=40)
                    if field == "both":
                        point.update(asInt="1", asDouble=bad)
                    else:
                        point[field] = bad
                    with self.assertRaises(ValueError):
                        m.receive(body)
                    self.assertEqual((m.reports, m.calls(), m.calls(DURATION), m.slowest), (0, {}, {}, {}))

    def test_whole_double_and_zero_counts_are_valid(self):
        m = HookMetrics()
        m.server.server_close()
        body = metrics(("Stop", "completed", "a", 0), ("Stop", "completed", "b", 0))
        second = body["resourceMetrics"][0]["scopeMetrics"][0]["metrics"][0]["sum"]["dataPoints"][1]
        second.pop("asInt")
        second["asDouble"] = 2.0
        m.receive(body)
        self.assertEqual(m.calls(), {("Stop", "completed"): 2})
        self.assertEqual(m.unread(), [])

    def test_a_report_that_could_not_be_read_is_a_problem_even_when_the_numbers_agree(self):
        with HookMetrics() as m:
            with self.assertRaises(urllib.error.HTTPError) as refused:
                urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{m.port}/v1/metrics", b"not json"), timeout=5)
            refused.exception.close()
        self.assertEqual(problems(False, m.calls(), Counter(), Counter(), m.errors),
                         ["a report of the client could not be read: JSONDecodeError"])

    def test_both_ways_of_reporting_a_counter_add_up(self):
        m = HookMetrics()
        m.server.server_close()
        for n in (1, 3):
            m.receive(metrics(("Stop", "completed", "a", n), ("Stop", "completed", "b", 1), temporality=2))  # running totals
        m.receive(metrics(("Stop", "completed", "a", 2)))  # an addition
        m.receive(metrics(("Stop", "completed", "a", 9), name="codex.other"))
        self.assertEqual(m.calls(), {("Stop", "completed"): 6})

    def test_metrics_arrive_over_http_and_only_from_an_admitted_connection(self):
        body = json.dumps(metrics(("Stop", "completed", "a", 1))).encode()
        for admitted in (True, False):
            with HookMetrics(lambda client, server: admitted) as m:
                request = urllib.request.Request(f"http://127.0.0.1:{m.port}/v1/metrics", body)
                if admitted:
                    self.assertEqual(urllib.request.urlopen(request, timeout=5).status, 200)
                else:
                    with self.assertRaises((OSError, http.client.HTTPException)):
                        urllib.request.urlopen(request, timeout=5)
            self.assertEqual(sum(m.calls().values()), int(admitted))
            self.assertEqual(m.errors, [])


class StandInRelay(hooks.Relay):
    """The real HTTP side, with the hooks replaced."""

    def __init__(self, hook):
        self.errors, self.served, self.counting = [], Counter(), threading.Lock()
        self.hooks, self.route, self._hook = [("Stop", None)], "/r/", hook

    def install(self, claude, app, port):
        return None

    def hook(self, index, body):
        return self._hook()


class RelayLimits(unittest.TestCase):
    def post(self, port, body=b"{}", **headers):
        c = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
        try:
            c.request("POST", "/r/0", body, headers)
            return c.getresponse().status
        finally:
            c.close()

    def test_only_a_fully_answered_call_counts_and_a_failure_is_recorded(self):
        answers = iter([(0, "", ""), (2, "", "")])
        relay = StandInRelay(lambda: next(answers))
        with hooks.serving(relay, True, None) as (port, _):
            self.assertEqual([self.post(port) for _ in range(3)], [200, 200, 500])
        self.assertEqual(relay.served, {("Stop", 0): 1, ("Stop", 2): 1})
        self.assertEqual(relay.errors, ["StopIteration"])

    def test_a_caller_that_gave_up_on_its_hook_is_an_error_and_not_an_answer(self):
        """A client's own hook timeout ends the relay script while the hook still runs."""
        started, finish = threading.Event(), threading.Event()

        def slow():
            started.set()
            finish.wait(10)
            return 0, "", ""
        relay = StandInRelay(slow)
        with hooks.serving(relay, True, None) as (port, _):
            with socket.create_connection(("127.0.0.1", port), 5) as s:
                s.sendall(b"POST /r/0 HTTP/1.0\r\ncontent-length: 2\r\n\r\n{}")
                self.assertTrue(started.wait(10))
            time.sleep(.3)  # the close has to arrive; after a client's timeout there is always time for that
            finish.set()
        self.assertEqual((relay.served, relay.errors), ({}, ["the caller left before its hook was answered"]))

    def test_the_accounts_are_compared_only_after_the_last_request_is_recorded(self):
        started = threading.Event()

        def slow():
            started.set()
            time.sleep(.5)
            return 0, "", ""
        relay = StandInRelay(slow)
        with hooks.serving(relay, True, None) as (port, _):
            caller = threading.Thread(target=self.post, args=(port,))
            caller.start()
            self.assertTrue(started.wait(10))
            self.assertEqual(relay.served, {})
            with self.assertRaisesRegex(hooks.Invalid, "still running"):
                relay.server.drain(.05)
            relay.server.drain(10)
            self.assertEqual(relay.served, {("Stop", 0): 1})
            self.assertEqual(self.post(port), 200)  # it still serves afterwards
            caller.join()

    def test_an_oversized_request_is_refused_before_it_is_read(self):
        relay = StandInRelay(lambda: (0, "", ""))
        with hooks.serving(relay, True, None) as (port, _):
            self.assertEqual(self.post(port, **{"content-length": str(hooks.MAX_REQUEST + 1)}), 500)
        self.assertEqual((relay.served, relay.errors), ({}, ["invalid request size"]))

    def test_many_callers_wait_their_turn_and_all_are_served(self):
        running, most, lock = [], [], threading.Lock()

        def slow():
            with lock:
                running.append(1)
                most.append(len(running))
            time.sleep(.05)
            with lock:
                running.pop()
            return 0, "", ""
        relay, count = StandInRelay(slow), hooks.MAX_CONNECTIONS * 3
        with hooks.serving(relay, True, None) as (port, _):
            callers = [threading.Thread(target=self.post, args=(port,)) for _ in range(count)]
            for t in callers:
                t.start()
            for t in callers:
                t.join()
        self.assertEqual(relay.served, {("Stop", 0): count})
        self.assertLessEqual(max(most), hooks.MAX_CONNECTIONS)

    def test_an_idle_connection_loses_its_place(self):
        relay = StandInRelay(lambda: (0, "", ""))
        handler = relay.handler()
        self.assertEqual(handler.timeout, 30)
        handler.timeout = .2
        relay.handler = lambda: handler
        with hooks.serving(relay, True, None) as (port, _):
            with socket.create_connection(("127.0.0.1", port), 5) as idle:
                self.assertEqual(idle.recv(1), b"")  # closed by the relay
            self.assertEqual(self.post(port), 200)


class OtherRequests(unittest.TestCase):
    def test_a_request_that_is_not_for_the_model_uses_up_no_scripted_reply(self):
        """Codex posts its own analytics to the provider's address at any moment."""
        class Script(fake_models.Script):
            seen = 0

            def observe(self, request, port=None):
                self.seen += 1
        script = Script([("first", {}), ("second", {})])
        with recording_server(fake_models.ResponsesServer)(script) as server:
            def post(path, body):
                return urllib.request.urlopen(urllib.request.Request(
                    f"http://127.0.0.1:{server.port}{path}", json.dumps(body).encode()), timeout=5).read()
            with self.assertRaises(urllib.error.HTTPError) as refused:
                post("/v1/analytics/codex/turn-costs", dict(turn_ids=[]))
            refused.exception.close()
            self.assertIn(b'"first"', post("/v1/responses", dict(input=[], tools=[])))
        self.assertEqual((script.seen, server.others), (1, [["/v1/analytics/codex/turn-costs", ["turn_ids"]]]))


if __name__ == "__main__":
    unittest.main()
