"""Did every hook call the client made reach the relay, and did its answer come back?

A client treats a failed hook as "no objection" and carries on. That is Minsky's normal behavior and stays as it is, but
such a trial must not be scored. So the client's own account of its hook calls is compared with the relay's.

Claude Code lists each call and its exit code in its event stream, except SessionEnd, which runs after the stream has
ended. Codex names no hooks in its events. It counts each finished call, with event and status, in the metric
`codex.hooks.run`, which is sent to HookMetrics here instead of to its vendor.
"""
from collections import Counter
from http.server import BaseHTTPRequestHandler
import json
import math
import threading

from paired_client_hooks import MAX_REQUEST, Server

METRIC, DURATION = "codex.hooks.run", "codex.hooks.run.duration_ms"
# How a counter is sent: False for what was added since the last report, True for the running total.
TEMPORALITY = {1: False, 2: True, "AGGREGATION_TEMPORALITY_DELTA": False, "AGGREGATION_TEMPORALITY_CUMULATIVE": True}
ANSWERED = ("completed", "blocked", "stopped")  # Codex's words for a hook that ran and was listened to
UNREPORTED = "SessionEnd"  # by Claude Code
CODEX_LIMIT, CODEX_SESSION_END_LIMIT = 600, 3  # seconds: its default, and what it cuts a SessionEnd limit to


def claude_calls(events):
    """Counter of (event, exit code). A call without an answer, or one the client gave up on, has its outcome instead."""
    open_calls, calls = {}, Counter()
    for e in events:
        if e.get("subtype") == "hook_started":
            open_calls[e["hook_id"]] = e["hook_event"]
        elif e.get("subtype") == "hook_response":
            open_calls.pop(e["hook_id"], None)
            finished = e.get("outcome") != "cancelled" and isinstance(e.get("exit_code"), int)
            calls[e["hook_event"], e["exit_code"] if finished else e.get("outcome", "no exit code")] += 1
    calls.update((event, "no answer") for event in open_calls.values())
    return calls


def hook_count(value, *, double=False):
    """Accept decimal integer strings and JSON integers. A double must count whole calls."""
    if isinstance(value, str) and value.isascii() and value.isdecimal():
        value = int(value)
    if double and isinstance(value, float) and value.is_integer():
        value = int(value)
    # A boolean is an int in Python. Neither it nor a truncated fraction counts calls.
    if type(value) is not int or value < 0:
        raise ValueError("invalid hook count")
    return value


class HookMetrics:
    """Receives Codex's metrics (OTLP over HTTP, JSON) on the loopback network. `admit` as in paired_client_hooks."""

    def __init__(self, admit=None):
        self.lock, self.errors = threading.Lock(), []
        self.added, self.totals = Counter(), {}  # by metric, event and status: additions, and latest running totals
        self.slowest = {}  # (event, status) -> longest call in milliseconds
        self.reports = 0  # read in full, whether or not they mention a hook
        reports = self

        class Handler(BaseHTTPRequestHandler):
            timeout = 30

            def log_message(self, *args):
                pass

            def do_POST(self):
                try:
                    size = int(self.headers["content-length"])
                    if not 0 < size <= MAX_REQUEST:
                        raise ValueError("size")
                    reports.receive(json.loads(self.rfile.read(size)))
                    self.send_response(200)
                    self.send_header("content-type", "application/json")
                    self.send_header("content-length", "2")
                    self.end_headers()
                    self.wfile.write(b"{}")
                except Exception as exc:
                    reports.errors.append(type(exc).__name__)
                    self.send_error(400)
        self.server = Server(("127.0.0.1", 0), Handler)
        self.port = self.server.server_port
        if admit:
            self.server.verify_request = lambda request, address: admit(address[1], self.port)

    def __enter__(self):
        self.thread = threading.Thread(target=self.server.serve_forever)
        self.thread.start()
        return self

    def __exit__(self, *exc):
        self.server.shutdown()
        self.thread.join()
        self.server.server_close()

    def receive(self, body):
        """Add one report. Anything missing raises, because a report that cannot be read is not a report of no calls."""
        with self.lock:
            for metric in [m for r in body["resourceMetrics"] for s in r["scopeMetrics"] for m in s["metrics"]]:
                name = metric["name"]
                if name not in (METRIC, DURATION):
                    continue
                data = metric["sum" if name == METRIC else "histogram"]
                running_total = TEMPORALITY[data["aggregationTemporality"]]
                for point in data["dataPoints"]:
                    labels = {a["key"]: a["value"].get("stringValue") for a in point["attributes"]}
                    call = labels["hook_name"], labels["status"]
                    if not all(call):
                        raise ValueError("unnamed call")
                    if name == METRIC:
                        if "asInt" in point and "asDouble" in point:
                            raise ValueError("ambiguous hook count")
                        count = hook_count(point["asInt"]) if "asInt" in point else hook_count(point["asDouble"], double=True)
                    else:
                        count = hook_count(point["count"])
                        duration = point["max"]
                        if type(duration) not in (int, float) or not math.isfinite(duration) or duration < 0:
                            raise ValueError("invalid hook duration")
                        self.slowest[call] = max(self.slowest.get(call, 0), duration)
                    if running_total:
                        self.totals[name, tuple(sorted(labels.items()))] = (call, count)
                    else:
                        self.added[name, call] += count
            self.reports += 1

    def unread(self):
        """Why these reports cannot stand for the client's account, or []. Silence is not a count of zero."""
        return self.errors + ([] if self.reports else ["none arrived"])

    def calls(self, metric=METRIC):
        """Counter of (event, status). With DURATION, of the calls whose duration is known."""
        with self.lock:
            calls = Counter()
            for (name, call), count in self.added.items():
                calls[call] += count * (name == metric)
            for (name, _), (call, count) in self.totals.items():
                calls[call] += count * (name == metric)
            return +calls


def per_event(calls):
    out = Counter()
    for (event, _), count in calls.items():
        out[event] += count
    return out


def codex_limits(hooks):
    """The shortest time Codex gives a hook of each event. `hooks`: (event, configured seconds or None)."""
    limits = {}
    for event, seconds in hooks:
        most = CODEX_SESSION_END_LIMIT if event == "SessionEnd" else CODEX_LIMIT
        limits[event] = min(limits.get(event, most), seconds or most, most)
    return limits


def possible_timeouts(metrics, limits):
    """Codex calls a hook that exited with an error and one that ran out of time both `failed`. Only a failure whose
    duration is known and shorter than every limit of its event is certainly not a timeout."""
    timed = metrics.calls(DURATION)
    return [f"{event}: a failed hook call may have been a timeout" for (event, status), n in sorted(metrics.calls().items())
            if status == "failed" and (timed[event, status] != n or metrics.slowest[event, status] >= limits.get(event, 0) * 1000)]


def problems(claude, reported, served, configured, unread=()):
    """Why the two accounts differ, or [] when they agree.

    `reported`: claude_calls() or HookMetrics.calls(). `served`: Counter of (event, exit code) the relay answered in
    full, while the caller was still there. `configured`: number of hooks per event, which stands in for the one event
    Claude Code cannot report. `unread`: reports that arrived and could not be used."""
    ours, theirs = per_event(served), per_event(reported)
    if claude:
        theirs[UNREPORTED] = configured.get(UNREPORTED, 0)
    found = [f"a report of the client could not be read: {error}" for error in unread]
    # A timeout or cancellation is never a normal end, whatever the relay did meanwhile.
    found += [f"{event}: {n} hook calls ended in the client as {result}" for (event, result), n in sorted(reported.items(), key=str)
              if not (isinstance(result, int) if claude else result in (*ANSWERED, "failed"))]
    found += [f"{event}: the client made {theirs[event]} hook calls and the relay answered {ours[event]}"
              for event in sorted(ours.keys() | theirs.keys()) if ours[event] != theirs[event]]
    # Equal numbers can still hide a call the client gave up on while the relay was answering it.
    if claude:
        found += [f"{event}: the client saw {reported[event, code]} hook calls end with {code} and the relay sent {served[event, code]}"
                  for event, code in sorted({*reported, *served}, key=str) if event != UNREPORTED
                  and reported[event, code] != served[event, code]]
    else:
        failed, sent = Counter(), Counter()
        for (event, status), count in reported.items():
            failed[event] += count * (status not in ANSWERED)
        for (event, code), count in served.items():
            sent[event] += count * (code not in (0, 2))
        found += [f"{event}: {failed[event]} hook calls failed in the client and the relay sent {sent[event]} failures"
                  for event in sorted(failed.keys() | sent.keys()) if failed[event] != sent[event]]
    return found
