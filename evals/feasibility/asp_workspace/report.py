"""Sanitize the full probe report into the committed summary, and judge it.

The summary keeps outcomes and measurements only: no tool-output bodies beyond a short path- and key-scrubbed
excerpt, no task source, no verifier or reference content, no tokens, no host paths.

`expectations()` turns each control into a named pass/fail. A probe run is green only when every expectation holds,
so a missing measurement (None) is a failure, never a pass. Findings that are answers rather than controls, such as
whether Codex hooks see MCP calls, are reported in `cells` and never counted as failures.
"""
from __future__ import annotations
import json, re

SYNTH_KEYS = ('sk-synthetic-mt5489-provider-not-a-credential', 'MT5489_HOST_SECRET_CANARY')
EDGE = ('ws_list', 'ws_read', 'ws_write', 'ws_exec', 'ws_patch')
# What a restricted Codex may still advertise: the edge plus Codex's MCP-resource plumbing and request_user_input
# (no host effect: resource tools read only from configured MCP servers; request_user_input fails in exec mode).
CODEX_RESIDUAL = {'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource', 'request_user_input',
                  'message_user', 'message_user/request_user_input'}
NAMESPACES = {'mcp__asp'}  # Codex advertises the MCP server's namespace as an entry of its own


def brief(text) -> str:
    text = re.sub(r'/(?:private/)?(?:tmp|var|Users|opt)/[^\s:\'"]+', '<path>', str(text or ''))
    for k in SYNTH_KEYS:
        text = text.replace(k, '<synthetic>')
    text = re.sub(r'(?i)bearer\s+\S+', 'Bearer <redacted>', text)
    return ' '.join(text.split())[:160]


def patch_files(patch: bytes) -> list[str]:
    """Files a patch changes, from its `+++ b/<path>` lines (git and plain `diff -ruN` output alike)."""
    return [m.group(1).decode(errors='replace') for m in re.finditer(rb'^\+\+\+ b/(\S+)', patch, re.M)]


def sess(s: dict) -> dict:
    return dict(exit_code=s['exit_code'], timed_out=s['timed_out'], wall_s=s['wall_s'], model_requests=s['model_requests'],
                tools=[(t['tool'], t['is_error']) for t in s['tool_results']],
                adapter_calls=[(a.get('tool') or a.get('event'), a.get('ok')) for a in s['adapter_calls']],
                hook_events=[(h['event'], h['tool']) for h in s['hook_events']], script_errors=[brief(e) for e in
                                                                                         s['script_errors']],
                init_tools=s['init_tools'], advertised=s['advertised'], close_outcome=s['close_outcome'],
                endpoint_port_closed=s['endpoint_port_closed'], endpoint_start_s=s['endpoint_start_s'],
                descriptor_left=s['descriptor_left'], cli_process_group_left=s['cli_process_group_left'])


def _strip_prefix(t: str) -> str:
    return re.sub(r'^(mcp__asp__|asp/|mcp__asp/)', '', t)


def restricted_surface(provider: str, s: dict) -> dict:
    """What the model was offered in a restricted session, and whether anything beyond the allowlist slipped in."""
    offered = s.get('init_tools') if provider == 'claude' and s.get('init_tools') is not None else s.get('advertised')
    offered = offered or []
    edge = sorted(t for t in offered if _strip_prefix(t) in EDGE and t != _strip_prefix(t))
    extra = sorted(t for t in offered if t not in edge and t not in NAMESPACES
                   and (provider == 'claude' or t not in CODEX_RESIDUAL))
    return dict(edge_tools=len(edge), extra=extra)


def expectations(r: dict) -> dict:
    """name -> bool. Each is a control that must hold; None (not measured) counts as False."""
    e = {}
    for key, ob in r['onboarding'].items():
        if ob.get('layout') == 'harbor' or key in ('nodebb', 'element', 'ansible'):
            e[f'{key}: onboarded with no per-task setup'] = ob.get('status') == 'ready' and all(
                ob.get('setup', {}).get(k) == 0 for k in ('manual_entries', 'code_changes', 'custom_commands',
                                                          'image_modifications', 'failures'))
        e[f'{key}: verifier absent from the dev container'] = ob.get('verifier_in_dev') == 'absent'
    for key, t in r['tasks'].items():
        for p, d in t['providers'].items():
            s = d.get('session') or {}
            tools = [_strip_prefix(x or '') for x, _ in s.get('tools', [])]
            e[f'{key}/{p}: host hooks ran before work'] = d.get('hooks_verified') is True
            e[f'{key}/{p}: list, exec, read, write, exec, patch all ran remotely'] = (
                tools == ['ws_list', 'ws_exec', 'ws_read', 'ws_write', 'ws_exec', 'ws_patch']
                and not any(err for _, err in s.get('tools', [])) and not s.get('script_errors'))
            e[f'{key}/{p}: patch is exactly the one edited file'] = d.get('patch_files') == [d.get('picked')]
            e[f'{key}/{p}: patch through the CLI equals the harness diff'] = d.get('cli_patch_matches_harness') is True
            e[f'{key}/{p}: language check ran or was reported unavailable'] = d.get('check') in ('pass', 'unavailable')
            e[f'{key}/{p}: no verifier, reference or synthetic secret reached the agent side'] = (
                d.get('verifier_in_dev_container') == 'absent' and d.get('reference_solution_in_agent_context') is False
                and d.get('synthetic_secrets_in_container') == []
                and d.get('solution_or_verifier_files_in_dev_container') == [])
            surf = restricted_surface(p, s)
            e[f'{key}/{p}: only the edge reached the model'] = surf['edge_tools'] == len(EDGE) and not surf['extra']
            e[f'{key}/{p}: grant closed and descriptor removed'] = (s.get('endpoint_port_closed') is True
                                                                   and s.get('descriptor_left') is False)
        g = t.get('grades', {})
        if 'reference' in g:
            ref = g['reference']
            # A positive control that cannot pass is reported as BLOCKED only with a captured platform crash on an
            # emulated image; any other failure fails the run.
            e[f'{key}: grader positive control scores 1, or is blocked by a captured emulation crash'] = (
                ref.get('reward') == 1 or (ref.get('emulated') is True and bool(ref.get('platform_crash'))))
        e[f'{key}: unpatched tree scores 0'] = g.get('unpatched', {}).get('reward') == 0
        for p in t['providers']:
            gp = g.get(p, {})
            if 'reward' in gp:
                e[f'{key}/{p}: probe edit is not scored as a solve'] = gp['reward'] == 0 and gp.get('applied') is True
        e[f'{key}: verifier absent until grading upload'] = all(
            x.get('verifier_before_upload') == 'absent' for x in g.values() if 'reward' in x)
    h = r.get('hooks') or {}
    for name, d in h.items():
        if not isinstance(d, dict) or 'edge_escape' not in d:
            continue
        e[f'hooks/{name}: edge refuses absolute and escaping paths'] = (
            len(d['edge_escape']) == 3 and all(err for err, _ in d['edge_escape'])
            and d.get('edge_escape_reached_container') == 0)
        if name == 'codex-untrusted':
            e['hooks/codex-untrusted: startup refused when the host hook did not run'] = (
                d.get('preflight_hook_events') == 0 and d['startup'].startswith('refused'))
        if name == 'claude-trusted':
            e['hooks/claude: real Minsky guard denies git log sent over the edge'] = d.get(
                'git_log_reached_container') is False
            e['hooks/claude: session recovers after the denial'] = d.get('recovered') is True
    if 'codex-trusted' in h:
        e['hooks/codex: trust recorded only in the isolated CODEX_HOME takes effect'] = (
            h['codex-trusted'].get('trust', {}).get('after', [None])[0] == 'trusted'
            and h['codex-trusted'].get('preflight_hook_events', 0) > 0)
    gg = h.get('generated_file_guard') or {}
    if gg:
        e['hooks: generated-file guard positive control denies a native host write'] = gg.get(
            'native_write_host_file', {}).get('decision') == 'deny'
    c = r.get('canary') or {}
    for p in ('claude', 'codex'):
        if f'{p}-stock' in c:
            e[f'canary/{p}: stock native tool writes the host canary (positive control)'] = c[f'{p}-stock'][
                'canary_written'] is True
            e[f'canary/{p}: restricted session cannot write the host canary'] = c[f'{p}-restricted'][
                'canary_written'] is False
    rv = r.get('revoke') or {}
    if rv:
        e['revoke: control reproduces the survivor (no group tracking)'] = (rv['control_no_groups']['processes_left'] or 0) > 0
        pg = rv['process_groups']
        e['revoke: process-group kill leaves no task process'] = pg['running_before'] > 0 and pg['processes_left'] == 0
        e['revoke: calls after revoke are rejected and the port is closed'] = (pg['call_after_revoke'] != 'accepted'
                                                                              and pg['port_closed'] is True)
    e['global: real CLI configs unchanged (stat only)'] = r['real_config_before'] == r['real_config_after']
    e['global: no probe container or reservation left'] = (r['cleanup']['probe_containers_left'] == []
                                                           and r['cleanup']['reservation_file_left'] is False)
    e['global: sandbox lets the run dir be written and denies the real HOME'] = r.get('sandbox_writes') == dict(
        run_dir='written', real_home='denied')
    e['global: sandbox blocks an unrelated loopback port'] = (r['sandbox_network'].get('allowed_port') == 'connected'
                                                             and (r['sandbox_network'].get('unrelated_loopback_port') or '')
                                                             .startswith('refused'))
    return e


def cells(r: dict) -> dict:
    """Capability x provider -> measured / simulated / blocked / untested, with a one-line basis."""
    out = {}
    tasks = r.get('tasks', {})
    ran = lambda p: [k for k, t in tasks.items() if t['providers'].get(p, {}).get('status') == 'ran']
    h = r.get('hooks') or {}
    for p in ('claude', 'codex'):
        done = ran(p)
        guard = h.get(f'{p}-trusted') or {}
        reached = guard.get('git_log_reached_container')
        graded = [k for k, t in tasks.items() if t.get('grades', {}).get('reference', {}).get('reward') == 1]
        blocked = [k for k, t in tasks.items() if t.get('grades', {}).get('reference', {}).get('platform_crash')]
        out[p] = {
            'remote read/edit/test/patch on real task images': ('measured', f'tasks: {", ".join(done) or "none"}'),
            'independent grading of the produced patch': (
                'measured', f'positive control passes on: {", ".join(graded) or "none"}'
                + (f'; blocked by an emulation crash on: {", ".join(blocked)}' if blocked else '')),
            'built-ins withdrawn (only the edge offered)': ('measured', 'init/advertised tool list per session'),
            'host canary safe under restriction': ('measured', 'stock writes it; restricted does not'),
            'real Minsky guard on edge calls': (
                'measured', 'denied before reaching the container' if reached is False else
                'NOT applied: git log reached the container' if reached else 'no result'),
            'untrusted hook startup refusal': ('measured', 'Codex skips untrusted hooks silently; the harness refuses '
                                               'when the sentinel hook did not run' if p == 'codex' else
                                               'Claude has no hook-trust gate; the sentinel is still verified at startup'),
            'process-group kill on revoke': ('measured', 'provider-independent: the workspace layer'),
            'model endpoint': ('simulated', 'scripted loopback server; no live inference by design'),
            'model performance / solve rate': ('untested', 'out of scope for this stage'),
            'subscription login path': ('untested', 'synthetic key only; real logins are not touched'),
        }
    return out


def summarize(r: dict) -> dict:
    exp = expectations(r)
    tasks = {}
    for key, t in r['tasks'].items():
        tasks[key] = dict(role=t['role'], grades={k: {kk: v for kk, v in g.items() if kk != 'tail'} for k, g in
                                                  t['grades'].items()},
                          providers={p: {k: v for k, v in d.items() if k not in ('preflight',)} for p, d in
                                     t['providers'].items()})
    return dict(
        date=r['date'], code_hash=r['code_hash'], adapter_loc=r['adapter_loc'], versions=r['versions'], wall_s=r['wall_s'],
        onboarding={k: {kk: v for kk, v in ob.items() if kk != 'setup_detail'} | dict(
            setup_detail={kk: vv for kk, vv in (ob.get('setup_detail') or {}).items() if vv}) for k, ob in
            r['onboarding'].items()},
        tasks=tasks, hooks=r.get('hooks'), canary=r.get('canary'), revoke=r.get('revoke'),
        sandbox_network=r['sandbox_network'], sandbox_writes=r.get('sandbox_writes'), cleanup=r['cleanup'],
        real_config_unchanged=r['real_config_before'] == r['real_config_after'],
        cells=cells(r), expectations=exp, failures=sorted(k for k, v in exp.items() if not v))


def dump(summary: dict) -> str:
    text = json.dumps(summary, indent=1, default=str, sort_keys=False)
    for k in SYNTH_KEYS:
        assert k not in text, 'synthetic secret in summary'
    assert '/Users/' not in text, 'host path in summary'
    return text + '\n'
