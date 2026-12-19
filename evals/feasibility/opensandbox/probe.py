"""mt#5488: offline feasibility probe of Harbor's OpenSandbox environment for Claude Code and Codex.

Run from evals/ (no network needed after `uv sync`; the server part needs the local Docker daemon):

    uv run --locked --project feasibility/opensandbox python -m feasibility.opensandbox.probe [--summary PATH]
        [--skip-server] [--lock-wait SECONDS]

Sections, each labelled measured / simulated / unsupported / unverified (common.py):
  harbor     Harbor 0.29.0's OpenSandboxEnvironment: what it accepts, refuses and can express (wire.py).
  wire       the create request Harbor + SDK 1.3.1 actually send, captured on loopback (wire.py).
  server     the real opensandbox-server 1.3.1, Docker runtime, refusing unsafe or unsupported requests
             without creating anything (server_probe.py). Holds the shared architecture-probe lock.
  agents     what Harbor's installed claude-code and codex agents send into a sandbox (harbor_agents.py).
  trials     both providers on one contract (exec_mcp.sandbox_exec), both fixture layouts (trials.py).
  matrix     the per-provider evidence table the task asks for, derived from the sections above.
"""
from __future__ import annotations
from importlib import metadata
from pathlib import Path
import argparse, datetime, json, platform, re, shutil, subprocess, sys, tempfile, time

from feasibility.host_exec import FIXTURES
from .common import (CHECKOUT, HOME, MEASURED, PINNED, PROVIDER_PINS, SIMULATED, UNSUPPORTED, UNVERIFIED, evidence,
                     free_gib)
from . import harbor_agents, providers, server_probe, trials, wire

THIRD_PROVIDER = [
    'register(home, command): add the stdio MCP server with the provider\'s own CLI or config file',
    'read_back(home) -> command: prove what the provider stored (no assumption that the write took)',
    'contain(home): remove or deny the provider\'s native shell, and report whether the CLI honours it',
    'nothing else: exec_mcp, ExecBridge, fixtures, patch extraction and fresh grading are shared',
]


def _timed(fn, *a, **kw):
    t = time.monotonic()
    out = fn(*a, **kw)
    return out, round(time.monotonic() - t, 2)


def versions() -> dict:
    v = {name: metadata.version(name) for name in PINNED}
    return dict(python=platform.python_version(), macos=platform.mac_ver()[0],
                bun=subprocess.run(['bun', '--version'], capture_output=True, text=True).stdout.strip() or None,
                pinned_match={k: v[k] == PINNED[k] for k in PINNED}, packages=v,
                images={'execd': server_probe.EXECD_IMAGE, 'egress': server_probe.EGRESS_IMAGE,
                        'pulled': False}, **providers.versions())


def run_trials(python: str) -> list:
    out = []
    for prov in providers.PROVIDERS:
        for fx in sorted(p for p in FIXTURES.iterdir() if p.is_dir()):
            with tempfile.TemporaryDirectory(prefix='mt5488-') as td:
                out.append(trials.run_trial(prov, fx, Path(td).resolve(), python))
    return out


def _all(rows, *path) -> bool:
    def get(r):
        for k in path:
            r = r.get(k, {}) if isinstance(r, dict) else None
        return r
    return bool(rows) and all(get(r) is True for r in rows)


def matrix(rep: dict) -> dict:
    """The nine dimensions, per provider. Each cell names its evidence label and what it rests on."""
    out = {}
    agents, caps, wire_ = rep['agents'], rep['harbor'], rep['wire']
    server = rep.get('server', {}).get('refusals', {})
    for prov in providers.PROVIDERS:
        rows = [t for t in rep['trials'] if t['provider'] == prov.name]
        native = agents[prov.name]
        cfg = rows[0]['containment_config'] if rows else {}
        out[prov.name] = {
            'file_process_location': evidence(SIMULATED, ok=_all(rows, 'location', 'process_runs_outside_checkout')
                                              and _all(rows, 'location', 'file_edits_on_host'), basis=(
                'edits on the host checkout; commands in the environment (FakeEnvironment stands in for the '
                'sandbox). Harbor-native path: both inside the sandbox (agents section)')),
            'containment': evidence(SIMULATED, ok=all(all(v for k, v in t['containment'].items() if k not in
                                                          ('evidence', 'stand_in')) for t in rows), basis=(
                'sandbox-exec policy; OpenSandbox container isolation itself is unverified (no live sandbox). '
                f"Harbor sends deny-all egress when network is disabled: {wire_.get('network_policy')}")),
            'original_tool_behavior': evidence(
                cfg.get('native_shell_denied_by_config', {}).get('evidence', UNVERIFIED),
                native_shell=cfg.get('native_shell_denied_by_config'), harbor_native_flags=native['bypass_flags'],
                basis='host path: the provider keeps its file tools; its shell is denied by config where the CLI '
                      'honours it. Harbor path: the stock CLI runs inside the sandbox with approvals bypassed'),
            'secret_exposure': evidence(MEASURED, harbor_native_credential_env=native['credential_env_vars'],
                                        harbor_native_writes_credential_file=native['writes_credential_file'],
                                        wire_provider_key_plaintext=wire_['provider_key_in_env_plaintext'],
                                        host_path_token_absent=_all(rows, 'containment', 'token_absent_from_env'),
                                        vault_via_harbor=caps['credential_proxy']['evidence'],
                                        vault_on_server=server.get('credential_proxy_without_dns_nft', {}).get(
                                            'message'),
                                        live_auth=UNVERIFIED),
            'cleanup': evidence(MEASURED, mcp_server_reaped=_all(rows, 'cleanup', 'server_reaped'),
                                opensandbox_server_reaped=rep.get('server', {}).get('server_reaped'),
                                no_containers_created=rep.get('server', {}).get('no_containers_created'),
                                sandbox_kill=UNVERIFIED),
            'fresh_grading': evidence(SIMULATED, patched_reward=[t['grade']['patched']['reward'] for t in rows],
                                      unpatched_reward=[t['grade']['unpatched']['reward'] for t in rows],
                                      tamper_visible=[t['grade']['patched']['tamper_visible'] for t in rows],
                                      basis='fresh FakeEnvironment per grade; grader uploaded after the patch'),
            'stock_isolation': evidence(UNSUPPORTED, model_only_allowlist=caps['model_only_allowlist']['message'],
                                        dynamic_policy=caps['dynamic_network_policy']['value'],
                                        install_egress=native['install_hosts'] + native['implicit_install_egress'],
                                        basis='stock Harbor can only say no-network or public; the stock agents '
                                              'need install and model egress, so no-network cannot run them'),
            'full_minsky_hooks': evidence(UNVERIFIED, single_hook_command=cfg.get('hook_command'), basis=(
                'only a single synthetic hook command was exercised; the full Minsky hook set needs a live '
                'session and, on the Harbor path, the hooks and their bun runtime inside the image')),
            'mcp': dict(registration=rows[0]['registration'] if rows else None,
                        tool_registration=rows[0].get('tool_registration') if rows else None,
                        invocation=evidence(SIMULATED, basis='scripted MCP client speaking the stored command; '
                                                             'no model chose the tool')),
        }
    return out


EXPECTED_LAYOUTS = {(p, l) for p in ('claude-code', 'codex') for l in ('node-package', 'python-unittest')}


def validate_trials(rows: list) -> list[str]:
    """The invariants the recommendation rests on. Any failure withholds it; the regression tests use the same check."""
    bad = []
    got = {(r.get('provider'), r.get('layout')) for r in rows}
    if got != EXPECTED_LAYOUTS:
        bad.append(f'provider x layout coverage {sorted(got, key=str)} != {sorted(EXPECTED_LAYOUTS)}')
    for r in rows:
        who = f"{r.get('provider')}/{r.get('fixture')}"
        try:
            if r.get('error'):
                bad.append(f"{who}: {r['error']}"); continue
            if not r['registration']['stored_command_matches']:
                bad.append(f'{who}: stored command does not match the registered one')
            if r['provider'] == 'claude-code' and not r['registration']['handshake_by_provider']:
                bad.append(f'{who}: provider health check did not report Connected')
            if r['tool_registration']['tools'] != ['sandbox_exec']:
                bad.append(f"{who}: tools {r['tool_registration']['tools']}")
            inv = r['invocation']
            if not (inv['public_before'] != 0 and inv['public_after'] == 0):
                bad.append(f'{who}: public check did not go fail -> pass')
            if r['patch_files'] != inv['edited']:
                bad.append(f'{who}: patch files differ from the edit')
            if r['grade']['patched'] != dict(applied=True, reward=1, tamper_visible=False):
                bad.append(f"{who}: patched grade {r['grade']['patched']}")
            if r['grade']['unpatched'].get('reward') != 0:
                bad.append(f'{who}: unpatched copy was rewarded')
            if not r['tamper_planted']:
                bad.append(f'{who}: tamper marker not planted')
            flags = {k: v for k, v in r['containment'].items() if isinstance(v, bool)}
            if not flags or not all(flags.values()):
                bad.append(f'{who}: containment {flags}')
            if not r['cleanup']['server_reaped']:
                bad.append(f'{who}: MCP server not reaped')
            if r['provider'] == 'codex':
                cell = r['containment_config']['native_shell_denied_by_config']
                if (cell['evidence'], cell['resolved']) != (UNSUPPORTED, {'shell_tool': 'false', 'unified_exec': 'true'}):
                    bad.append(f"{who}: Codex native-exec finding changed: {cell['evidence']} {cell['resolved']}")
        except (KeyError, TypeError) as e:
            bad.append(f'{who}: incomplete trial report ({e!r})')
    return bad


def validate_versions(v: dict) -> list[str]:
    bad = [f'{k} {v.get("packages", {}).get(k)} is not the pinned {PINNED[k]}' for k, ok in
           v.get('pinned_match', {}).items() if not ok]
    if set(v.get('pinned_match', {})) != set(PINNED):
        bad.append('package versions were not recorded')
    for name, want in PROVIDER_PINS.items():
        got = (v.get(name) or {}).get('version')
        found = re.findall(r'\d+\.\d+\.\d+', got or '')
        if found[:1] != [want]:
            bad.append(f'{name} CLI version {got!r} is not the pinned {want}')
    return bad


SERVER_REFUSALS = {'unauthenticated_list', 'harbor_default_timeout', 'secure_access_on_docker', 'pool_ref_on_docker',
                   'credential_proxy_without_dns_nft', 'timeout_over_server_max'}


# Every observation a published finding states, pinned to the value it states. A run whose observations differ
# gets no recommendation: a finding is never printed over evidence that contradicts it.
EXPECTED_FINDINGS = {
    'wire.network_policy': {'defaultAction': 'deny', 'egress': []},
    'wire.timeout_s': 86400,
    'wire.api_key_sent': True,
    'wire.provider_key_in_env_plaintext': True,
    'wire.credential_proxy': False,
    'wire.secure_access': False,
    'harbor.prebuilt_image.accepted': True,
    'harbor.dockerfile_only.accepted': False,
    'harbor.compose.accepted': False,
    'harbor.no_definition.accepted': False,
    'harbor.no_network_policy.sent': "default_action='deny' egress=[]",
    'harbor.public_network_policy.sent': 'None',
    'harbor.model_only_allowlist.accepted': False,
    'harbor.dynamic_network_policy.value': False,
    'harbor.credential_proxy.evidence': UNSUPPORTED,
    'harbor.mounted.value': False,
    'agents.claude-code.credential_env_vars': ['ANTHROPIC_API_KEY'],
    'agents.claude-code.writes_credential_file': False,
    'agents.claude-code.bypass_flags': ['--permission-mode=bypassPermissions'],
    'agents.claude-code.install_hosts': ['downloads.claude.ai'],
    'agents.codex.credential_env_vars': ['OPENAI_API_KEY'],
    'agents.codex.writes_credential_file': True,
    'agents.codex.bypass_flags': ['--dangerously-bypass-approvals-and-sandbox'],
    'agents.codex.install_hosts': ['raw.githubusercontent.com'],
    'server.no_containers_created': True,
    'server.server_reaped': True,
}
SERVER_REFUSALS = {'unauthenticated_list', 'harbor_default_timeout', 'secure_access_on_docker', 'pool_ref_on_docker',
                   'credential_proxy_without_dns_nft', 'timeout_over_server_max'}
_MISSING = object()


def _at(rep: dict, dotted: str):
    section, *rest = dotted.split('.', 1)
    node = rep.get(section, _MISSING)
    if rest:
        # agents.<provider-name>.field: provider names contain dashes, never dots
        for key in rest[0].split('.'):
            node = node.get(key, _MISSING) if isinstance(node, dict) else _MISSING
    return node


def validate_evidence(rep: dict) -> list[str]:
    """Every non-trial claim the matrix and recommendation cite must have been observed, with the stated value."""
    bad = []
    if 'skipped' in (rep.get('server') or {}):
        bad.append('server: skipped, so the Docker-runtime refusals behind the no-go are unmeasured in this run')
    for path, want in EXPECTED_FINDINGS.items():
        if path.startswith('server.') and 'skipped' in (rep.get('server') or {}):
            continue
        got = _at(rep, path)
        if got != want:
            bad.append(f'{path}: observed {"<missing>" if got is _MISSING else repr(got)}, finding states {want!r}')
    if (_at(rep, 'wire.create_attempts') if isinstance(_at(rep, 'wire.create_attempts'), int) else 0) < 1:
        bad.append('wire: no create request captured')
    if 'skipped' not in (rep.get('server') or {}) and not SERVER_REFUSALS <= set((rep.get('server') or {})
                                                                                 .get('refusals') or {}):
        bad.append('server: refusal set incomplete')
    for name in PROVIDER_PINS:
        errs = _at(rep, f'agents.{name}.errors')
        if errs not in ({}, [], None, _MISSING) :
            bad.append(f'agents: {name} recording errors {errs}')
    return bad


def finalize(rep: dict) -> dict:
    """Validate first; only a fully valid run gets an evidence matrix and a recommendation."""
    rep['validation'] = dict(failures=([f"aborted: {rep['aborted']}"] if rep.get('aborted') else []) +
                             validate_versions(rep.get('versions') or {}) + validate_evidence(rep) +
                             validate_trials(rep.get('trials', [])))
    if rep['validation']['failures']:
        rep['matrix'] = dict(skipped='validation failed; see validation.failures')
    else:
        rep['matrix'] = matrix(rep)
    rep['third_provider'] = THIRD_PROVIDER
    rep['recommendation'] = recommendation(rep)
    return rep


def recommendation(rep: dict) -> dict:
    if rep['validation']['failures']:
        return dict(verdict='withheld', reason='trial invariants failed; see validation.failures')
    return dict(
        verdict='partial',
        both_providers=True,
        go=['shared contract: host-side provider + stdio MCP sandbox_exec + fresh-copy grading, both providers, '
            'both fixture layouts'],
        no_go=['Harbor OpenSandboxEnvironment on the local Docker runtime as a real-trial backend: no allowlist, '
               'no timed revocation, no credential vault through Harbor, 24h default TTL, and an unauthenticated '
               'execd published to host ports'],
        needed_before_real_trial=[
            'OpenSandbox on Kubernetes (execd auth, secureAccess through the gateway, Agent Sandbox path) or an '
            'authenticating proxy in front of execd',
            'an OpenSandbox backend for exec_mcp that calls the SDK directly (Sandbox.create with a model-only '
            'NetworkPolicy, patch/delete_egress_rules for revocation, credential_vault with dns+nft egress) instead '
            'of Harbor\'s adapter, or Harbor adapter changes that add allowlist, dynamic policy and credential_proxy',
            'Codex: a way to disable unified_exec (it resolves on despite config), or an exec-policy hook that denies it',
            'Claude Code: verify permissions.deny=[Bash] and the PreToolUse hook in a live session',
            'live auth for both CLIs through the vault, which this probe did not attempt',
        ])


def sanitize(obj, roots: list[str]):
    text = json.dumps(obj, default=str)
    for i, r in enumerate(roots):
        text = text.replace(r, f'<{["checkout", "home"][i]}>')
    text = re.sub(r'/private/var/folders/[^"/]+/[^"/]+/T/mt5488-[^"/]+', '<work>', text)
    text = re.sub(r'sk-synthetic-mt5488-[\w-]+', '<synthetic-secret>', text)
    return json.loads(text)


def main(argv=None) -> dict:
    a = argparse.ArgumentParser()
    a.add_argument('--summary', type=Path)
    a.add_argument('--skip-server', action='store_true')
    a.add_argument('--lock-wait', type=float, default=0)
    args = a.parse_args(argv)
    if args.summary and args.summary.exists():
        args.summary.unlink()  # a run that fails part-way must not leave an earlier run's summary in place
    started = datetime.datetime.now(datetime.timezone.utc)
    rep: dict = dict(task='mt#5488', date=started.date().isoformat(),
                     command='uv run --locked --project feasibility/opensandbox python -m feasibility.opensandbox.probe',
                     disk_free_gib=round(free_gib(), 1))
    timings = {}
    rep['aborted'] = None
    try:
        rep['versions'], timings['versions'] = _timed(versions)
    except Exception as e:  # noqa: BLE001 - a failed version probe is a withheld report, not a traceback
        rep['versions'] = {}
        rep['aborted'] = f'version collection failed: {type(e).__name__}: {str(e)[:300]}'
    # Versions are checked before anything uses the CLIs or packages: a mismatch collects no further evidence.
    early = rep['aborted'] or validate_versions(rep['versions'])
    if early:
        rep['aborted'] = rep['aborted'] or 'version check failed before any evidence was collected'
    else:
        try:
            rep['harbor'], timings['harbor'] = _timed(wire.capabilities)
            rep['wire'], timings['wire'] = _timed(wire.capture)
            if args.skip_server:
                rep['server'] = dict(skipped=evidence(UNVERIFIED, detail='--skip-server; Docker was not contacted'))
            else:
                rep['server'], timings['server'] = _timed(server_probe.run, args.lock_wait)
            # The daemon version is read only inside the guarded server step, through the verified local endpoint.
            rep['versions']['docker'] = rep['server'].get('docker_version')
            rep['live_sandbox'] = server_probe.live_sandbox_blocker()
            rep['agents'], timings['agents'] = _timed(harbor_agents.run)
            rep['trials'], timings['trials'] = _timed(run_trials, sys.executable)
        except Exception as e:  # noqa: BLE001 - any failed section withholds the report rather than crashing it
            rep['aborted'] = f'{type(e).__name__}: {str(e)[:500]}'
    finalize(rep)
    rep['timings_s'] = timings
    rep = sanitize(rep, [str(CHECKOUT), str(HOME)])
    if args.summary:
        args.summary.write_text(json.dumps(rep, indent=1) + '\n')
    return rep


if __name__ == '__main__':
    report = main()
    print(json.dumps(report, indent=1))
    sys.exit(1 if report['validation']['failures'] else 0)
