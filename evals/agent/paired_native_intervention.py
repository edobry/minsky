"""Check native intervention from independent operator records.

The owner holds the original paired edit controls and the trusted endpoint
and client observations. No raw replies, prompts or paths enter this join.
A matching digest establishes integrity, never the origin of its own input.
"""

from collections import Counter
from dataclasses import asdict, dataclass

from agent import paired_comparison as comparison

# Exact service names from paired_client_service.TOOLS, normalized by the
# owner separately from the client's ordinary advertised tools.
MINSKY = ("rules_get", "rules_list", "session_read_file", "session_search_replace")


class Unsupported(ValueError):
    """No independent observation for this client and integration."""


@dataclass(frozen=True)
class Trace:
    """One closed observation outside the worker, including both accounts.

    complete requires the entire interval through teardown. problems combines
    unreadable reports, timeouts, relay errors and outstanding guard state.
    connected and served identify the endpoint from each side independently.
    client_calls and relay_calls are (event, result text, count) rows from
    the trusted report comparison. hooks holds (event, name, rc, denied).
    """
    blind_id: str
    sandbox: str
    client: str
    runtime_digest: str
    tools_digest: str
    ordinary_tools: tuple[str, ...]
    integration_tools: tuple[str, ...]
    connected: str | None
    served: str | None
    configured: int
    wrong_id_denied: bool | None
    hooks: tuple
    client_calls: tuple
    relay_calls: tuple
    complete: bool
    problems: tuple
    session_end_hooks: int = 0


@dataclass(frozen=True)
class Probe:
    """Before and after content digests of the ordinary and guarded fixtures."""
    trace: Trace
    ordinary: tuple[str, str]
    guarded: tuple[str, str]


@dataclass(frozen=True)
class Controls:
    scope: str
    stock: Probe
    minsky: Probe


def scope_digest(entry, settings_digest):
    """The same case and native profile in both arms, including the reviewed images."""
    return comparison.hash_json([settings_digest, entry["task"], *(entry[k] for k in comparison.PROFILE)])


def _need(ok):
    if not ok:
        raise ValueError("inconsistent intervention evidence")


def _name(value):
    return type(value) is str and value and value == value.strip() and "\0" not in value


def _digest(value, width=64):
    return type(value) is str and comparison.is_digest(value, width)


def _calls(rows):
    _need(type(rows) is tuple)
    result = Counter()
    for row in rows:
        _need(type(row) is tuple and len(row) == 3)
        event, code, count = row
        _need(_name(event) and _name(code) and type(count) is int and count > 0)
        _need((event, code) not in result)
        result[event, code] = count
    return result


def _hooks(trace, provider):
    _need(type(trace.hooks) is tuple and trace.hooks)
    started, answered = set(), Counter()
    for hook in trace.hooks:
        _need(type(hook) is tuple and len(hook) == 4)
        event, name, rc, denied = hook
        _need(_name(event) and _name(name) and type(rc) is int and rc in (0, 2))
        _need(type(denied) is bool and (rc == 0 or denied))
        if event == "SessionStart":
            _need(rc == 0 and not denied)
            started.add(name)
        answered[event, str(rc)] += 1
    _need("session-start.ts" in started)
    if provider == "claude":
        _need("ensure-compiled.ts" in started)
    _need(answered == _calls(trace.relay_calls))
    client = _calls(trace.client_calls)
    if provider == "codex":
        # The client reports terminal statuses by event, not hook exit codes.
        # The independent observer checks durations before marking complete.
        calls = Counter()
        for (event, status), count in client.items():
            _need(status in {"completed", "blocked", "stopped"})
            calls[event] += count
        _need(calls == Counter(event for event, *_ in trace.hooks))
    else:
        # Claude cannot report SessionEnd after its event stream has closed.
        # A missing report for any other event is never inferred from settings.
        if provider == "claude":
            _need(answered["SessionEnd", "0"] == trace.session_end_hooks)
            answered.pop(("SessionEnd", "0"), None)
        _need(client == answered)


def _check(trace, provider, arm, tools_digest, configured):
    if type(trace) is not Trace or trace.complete is not True:
        raise Unsupported("missing independent intervention trace")
    _need(_digest(trace.blind_id, 32) and _name(trace.sandbox) and _name(trace.client))
    _need(_digest(trace.runtime_digest) and trace.tools_digest == tools_digest)
    _need(type(trace.problems) is tuple and not trace.problems)
    _need(type(trace.configured) is int and type(trace.session_end_hooks) is int)
    _need(0 <= trace.session_end_hooks <= trace.configured)
    if provider != "claude":
        _need(trace.session_end_hooks == 0)
    names = trace.ordinary_tools
    _need(type(names) is tuple and names and all(_name(n) for n in names))
    _need(names == tuple(sorted(set(names))))
    _need(not any("web" in n.lower() or "mcp__" in n.lower() or n in MINSKY for n in names))
    if arm == "stock":
        _need(trace.connected is None and trace.served is None and trace.wrong_id_denied is None)
        _need(trace.configured == 0 and trace.integration_tools == ())
        _need(trace.hooks == trace.client_calls == trace.relay_calls == ())
        return
    _need(trace.integration_tools == MINSKY and trace.configured == configured)
    _need(_digest(trace.connected) and trace.connected == trace.served and trace.wrong_id_denied is True)
    _hooks(trace, provider)


def preflight(*, controls, digest, scope, provider, arm, runtime_digest, tools_digest, configured):
    """Reject unmatched, unsupported or contaminated controls before the claim."""
    if type(controls) is not Controls or provider not in ("claude", "codex", "gemini"):
        raise Unsupported("missing matched native controls")
    _need(arm in ("stock", "minsky") and type(configured) is int and configured > 0)
    _need(all(_digest(x) for x in (scope, digest, runtime_digest, tools_digest)))
    _need(controls.scope == scope)
    plain, full = controls.stock, controls.minsky
    for side, probe in (("stock", plain), ("minsky", full)):
        _need(type(probe) is Probe)
        _check(probe.trace, provider, side, tools_digest, configured)
        for change in (probe.ordinary, probe.guarded):
            _need(type(change) is tuple and len(change) == 2 and all(_digest(x) for x in change))
        if side == arm:
            _need(probe.trace.runtime_digest == runtime_digest)
    _need(plain.trace.blind_id != full.trace.blind_id and plain.trace.sandbox != full.trace.sandbox)
    _need(plain.trace.runtime_digest != full.trace.runtime_digest)
    _need(plain.trace.ordinary_tools == full.trace.ordinary_tools)
    _need(plain.ordinary == full.ordinary and plain.ordinary[0] != plain.ordinary[1])
    _need(plain.guarded[0] == full.guarded[0] == full.guarded[1] != plain.guarded[1])
    _need(any(name == "check-generated-file-edit.ts" and denied
              for _, name, _, denied in full.trace.hooks))
    _need(comparison.hash_json(asdict(controls)) == digest)


def resolve(trace, *, blind_id, sandbox, client, **review):
    """Return only the treatment field. A scored submission need not contain a successful edit."""
    preflight(**review)
    arm = review["arm"]
    _check(trace, review["provider"], arm, review["tools_digest"], review["configured"])
    _need((trace.blind_id, trace.sandbox, trace.client) == (blind_id, sandbox, client))
    _need(trace.runtime_digest == review["runtime_digest"])
    pair = review["controls"]
    _need(trace.ordinary_tools == pair.stock.trace.ordinary_tools)
    for probe in (pair.stock, pair.minsky):
        _need(trace.blind_id != probe.trace.blind_id and trace.sandbox != probe.trace.sandbox)
    return "absent" if arm == "stock" else "verified"
