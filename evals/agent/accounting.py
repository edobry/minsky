"""Pure trace accounting for the Harbor clients (mt#5428).

Everything here reads already-recorded events, so it is testable offline from
fixtures. The client decides what to record; this module decides what the
record means. Nothing in it copies a requested setting into an observed field.
"""
import hashlib, json
from pathlib import Path

UNVERIFIED = 'unverified'
UNAVAILABLE = 'unavailable'
# Client-side outcomes. The verifier later splits `completed`, `turn_cap` and
# `timeout` into solved/unsolved; `harness_invalid` and `infra_error` are never
# scored but their usage is still kept.
OUTCOMES = ('completed', 'turn_cap', 'timeout', 'harness_invalid', 'infra_error')
SCORED_OUTCOMES = ('completed', 'turn_cap', 'timeout')

USAGE_KEYS = ('input_tokens', 'cached_input_tokens', 'cache_write_input_tokens',
              'output_tokens', 'reasoning_output_tokens')


def _parse_lines(lines):
    out = []
    for line in lines:
        try:
            out.append(json.loads(line))
        except ValueError:
            pass
    return out


# ---------------------------------------------------------------- Codex

def codex_usage(events, session_records=()):
    """Sum usage over EVERY turn.completed, not the first.

    When no turn completed (a timeout or crash mid-turn), fall back to the last
    cumulative `token_count` the client wrote to its session files, which
    covers all turns so far. Returns the source so a reader can tell them apart.
    """
    turns = [e['usage'] for e in events if e.get('type') == 'turn.completed' and e.get('usage')]
    if turns:
        total = {k: sum(u.get(k, 0) for u in turns) for k in USAGE_KEYS}
        return dict(usage=total, turns=len(turns), source='turn.completed')
    cumulative = None
    for ob in session_records:
        p = ob.get('payload') or {}
        if ob.get('type') == 'event_msg' and p.get('type') == 'token_count':
            t = (p.get('info') or {}).get('total_token_usage')
            if t:
                cumulative = t
    if cumulative:
        total = {k: cumulative.get(k, 0) for k in USAGE_KEYS}
        return dict(usage=total, turns=0, source='session.token_count')
    return dict(usage=None, turns=0, source=UNAVAILABLE)


def codex_observed(session_records):
    """Models and efforts the client actually ran, from its own turn_context."""
    models, efforts, meters = set(), set(), []
    for ob in session_records:
        p = ob.get('payload') or {}
        if ob.get('type') == 'turn_context':
            models.add(p.get('model'))
            efforts.add(p.get('effort'))
        if ob.get('type') == 'event_msg' and p.get('rate_limits'):
            meters.append(p['rate_limits'])
    effort = efforts.pop() if len(efforts) == 1 and None not in efforts else (
        UNVERIFIED if not efforts or efforts == {None} else 'mixed:' + ','.join(sorted(map(str, efforts))))
    return dict(models=sorted(m for m in models if m), effort=effort, meters=meters)


def codex_paid_credits(meters):
    """True if any meter shows paid credits available; None if there are no meters."""
    if not meters:
        return None
    return any((m.get('credits') or {}).get('has_credits', False) for m in meters)


# ---------------------------------------------------------------- Claude

def claude_usage(events):
    """Usage for a Claude stream-json trace.

    The `result` event's usage is authoritative when present. Without it (a
    timeout kills the process before `result`), sum per-message usage,
    counting each assistant message id once: the stream repeats a message's
    usage on every content block.
    """
    result = next((e for e in events if e.get('type') == 'result'), None)
    if result and result.get('usage'):
        u = result['usage']
        return dict(usage=_claude_norm(u), source='result',
                    usd=result.get('total_cost_usd'), model_usage=sorted((result.get('modelUsage') or {}).keys()))
    seen, total = set(), {k: 0 for k in USAGE_KEYS}
    for e in events:
        m = e.get('message') or {}
        if e.get('type') != 'assistant' or not m.get('usage'):
            continue
        mid = m.get('id') or id(m)
        if mid in seen:
            continue
        seen.add(mid)
        for k, v in _claude_norm(m['usage']).items():
            total[k] += v
    if not seen:
        return dict(usage=None, source=UNAVAILABLE, usd=None, model_usage=[])
    return dict(usage=total, source='assistant.messages', usd=None, model_usage=[])


def _claude_norm(u):
    """Map Claude's usage fields onto the Codex-shaped keys used in metrics.

    `input_tokens` is total input including cache reads and writes, matching
    the existing pilot's `input` column.
    """
    cr = u.get('cache_read_input_tokens', 0) or 0
    cw = u.get('cache_creation_input_tokens', 0) or 0
    return dict(input_tokens=(u.get('input_tokens', 0) or 0) + cr + cw,
                cached_input_tokens=cr, cache_write_input_tokens=cw,
                output_tokens=u.get('output_tokens', 0) or 0, reasoning_output_tokens=0)


def claude_observed(events):
    """Models seen anywhere in the trace, and effort as far as it is knowable.

    As of Claude Code 2.1.347 the init event reports `per_turn_effort_active`
    but no effort value, so effective effort is `unverified` unless a later
    client version reports one under `effort` on init.
    """
    init = next((e for e in events if e.get('subtype') == 'init'), {}) or {}
    msg_models = {(e.get('message') or {}).get('model') for e in events if e.get('type') == 'assistant'}
    msg_models.discard(None)
    effort = init.get('effort') or UNVERIFIED
    return dict(init_model=init.get('model'), message_models=sorted(msg_models), effort=effort,
                client_version=init.get('claude_code_version'), api_key_source=init.get('apiKeySource'))


def model_fallback(requested, observed_models):
    """True when anything other than the requested model answered.

    `requested` may be an alias ('haiku'); a resolved id containing it counts
    as a match. An empty observation is not a fallback, it is unknown.
    """
    if not observed_models:
        return None
    return any(requested not in m for m in observed_models)


def claude_overage_ok(rate_events):
    """True only when every rate-limit event shows overage unavailable and unused."""
    if not rate_events:
        return False
    return all(x.get('isUsingOverage') is False and (
        x.get('overageEnabled') is False or
        (x.get('overageStatus') == 'rejected' and x.get('overageDisabledReason') == 'org_level_disabled'))
        for x in rate_events)


def classify_claude(events, timed_out):
    if timed_out:
        return 'timeout'
    r = next((e for e in events if e.get('type') == 'result'), None)
    if r is None:
        return 'infra_error'
    if r.get('subtype') == 'error_max_turns':
        return 'turn_cap'
    if r.get('subtype') == 'success' and not r.get('is_error'):
        return 'completed'
    return 'infra_error'


def classify_codex(events, timed_out):
    if timed_out:
        return 'timeout'
    if any(e.get('type') == 'turn.completed' for e in events):
        return 'completed'
    return 'infra_error'


# ---------------------------------------------------------------- Cost

# Codex has no client-reported cost. These per-million rates are the list prices
# cited in pilot/methods.md; the cache-write rate is an assumption. Label every derived figure.
CODEX_RATE_CARDS = {
    'gpt-6-luna': dict(input=.1, cached=.01, cache_write=.125, output=.5, provenance='list-price-cited'),
}


def codex_api_equivalent(model, usage):
    card = CODEX_RATE_CARDS.get(model)
    if not card or not usage:
        return None, UNAVAILABLE
    inp, cached = usage['input_tokens'], usage['cached_input_tokens']
    write = usage.get('cache_write_input_tokens', 0)
    usd = ((inp - cached - write) * card['input'] + cached * card['cached'] +
           write * card['cache_write'] + usage['output_tokens'] * card['output']) / 1e6
    return round(usd, 9), card['provenance']


# ---------------------------------------------------------------- Fingerprint

def digest(data):
    if isinstance(data, str):
        data = data.encode()
    return hashlib.sha256(data).hexdigest()


def tree_digest(root, relpaths):
    """Stable hash over a set of files and directories under `root`."""
    h = hashlib.sha256()
    for rel in sorted(relpaths):
        p = Path(root) / rel
        files = sorted(x for x in p.rglob('*') if x.is_file()) if p.is_dir() else ([p] if p.exists() else [])
        h.update(('\0path\0' + rel).encode())
        for f in files:
            h.update(('\0file\0' + str(f.relative_to(root))).encode())
            h.update(f.read_bytes())
    return h.hexdigest()


def harness_fingerprint(parts):
    """One hash over the named components; the components are kept too."""
    return dict(sha256=digest(json.dumps(parts, sort_keys=True)), parts=parts)
