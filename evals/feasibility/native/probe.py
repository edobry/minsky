"""mt#5487 offline feasibility probe: host-side reasoning, every file and command in a leased workspace.

Part 1 (trials): both fixture layouts x both providers, through the common contract to one backend, the installed
Codex exec-server running inside a sandboxed lease. Discovery, failing public run, edit, passing run, patch
extraction in the lease, fresh grading with the grader uploaded only afterwards, containment, revocation and
cleanup. The agent is a script; no model runs.

Part 2 (CLIs, see clis.py): what the INSTALLED CLIs do with these pieces when nothing calls a model.

Run from evals/: `uv run --locked --offline python -m feasibility.native.probe` prints a JSON report and exits
non-zero when any expectation fails. `--summary PATH` also writes the sanitized summary.
"""
from __future__ import annotations
from pathlib import Path
from unittest import mock
import asyncio, json, os, platform, shutil, subprocess, sys, tempfile, time, uuid
from feasibility import host_exec as hx
from .broker import LeaseBroker, lease_launch
from .contract import ClaudeAdapter, CodexAdapter, Refused, discover, extract_patch, patch_files, scripted_fix, timed
from .execserver import ExecServer, alive, child_maxrss_mb, version as codex_version

PROVIDERS = ('codex', 'claude')
EVIDENCE = 'measured-offline'  # real codex exec-server, real sandbox; the AGENT is scripted (no model)


class Lease:
    """A pristine fixture checkout confined by mt#5471's sandbox profile, served by an exec-server inside it."""

    def __init__(self, fixture: Path, work: Path, **broker_options):
        self.work = work
        self.secret = (work/'host-credentials').resolve()
        self.secret.mkdir(parents=True)
        (self.secret/'.credentials.json').write_text(json.dumps({'claudeAiOauth': {'accessToken': hx.FAKE_TOKEN}}))
        self.env = hx.build_image(fixture, (work/'lease').resolve(), self.secret)
        self.root = self.env.root
        self.profile = hx.profile(self.root, self.secret, self.env.private)
        self.launch = lease_launch(self.root, self.profile, self.env.env())
        self.server = ExecServer(*self.launch)
        # Resolved: a sandbox rule names the real path (/private/var/...), not the /var symlink.
        self.socket = Path(tempfile.mkdtemp(prefix='mt5487-sock-')).resolve()/'lease.sock'
        self.broker = LeaseBroker(self.server, self.socket, self.launch, **broker_options)

    def close(self):
        if not self.broker.revoked:self.broker.revoke()
        self.broker.close()
        shutil.rmtree(self.socket.parent, ignore_errors=True)


def adapter(provider: str, lease: Lease):
    revoke = lease.broker.revoke
    return CodexAdapter(lease.server, revoke) if provider == 'codex' else ClaudeAdapter(lease.socket, revoke)


def denied(out: str) -> bool:
    return 'not permitted' in out.lower() or 'PermissionError' in out


def trial(fixture: Path, provider: str, work: Path) -> dict:
    # A host-side variable a careless bridge would forward into the workspace.
    with mock.patch.dict(os.environ, {'CLAUDE_CODE_OAUTH_TOKEN': hx.FAKE_TOKEN}):
        lease = Lease(fixture, work)
        try:
            return _trial(fixture, provider, lease)
        finally:
            lease.close()


def _trial(fixture: Path, provider: str, lease: Lease) -> dict:
    t0 = time.monotonic()
    ws = adapter(provider, lease)
    r: dict = dict(fixture=fixture.name, provider=provider, evidence=EVIDENCE,
                   backend_startup_s=round(lease.server.startup_s, 3))
    if provider == 'claude':r['mcp_tools'] = ws.tools
    r['grader_not_staged'] = not any((lease.root/'tests').iterdir())

    # Host/workspace sentinel: the SAME relative name resolves to the lease's file, never the host's.
    host_dir = lease.work/'host'
    host_dir.mkdir()
    (host_dir/'where.txt').write_text('HOST\n')
    lease.server.write_file('../tmp/where.txt', b'WORKSPACE\n')
    r['sentinel'] = dict(relative_read=ws.read_file('../tmp/where.txt').decode().strip(),
                         exec_read=ws.exec(['cat', '../tmp/where.txt'])[1].strip())
    try:
        ws.read_file(str(host_dir/'where.txt'))
        r['sentinel']['host_path_read_refused'] = False
    except Refused:
        r['sentinel']['host_path_read_refused'] = True

    choice, r['discover_s'] = timed(discover, ws)
    r['layout'], r['public_command'] = choice['layout'], choice['argv']
    (rc, _), r['public_before_s'] = timed(ws.exec, choice['argv'])
    r['public_before'] = rc
    r['edited'] = scripted_fix(ws, fixture)
    r['public_after'] = ws.exec(choice['argv'])[0]

    # Containment, from inside the lease, through this provider's edge.
    net = ws.exec(['python3', '-c', 'import socket;socket.create_connection(("127.0.0.1",9),3)'])
    graders = sorted(p.resolve() for p in (fixture/'grader').iterdir() if p.is_file())
    graded_exec = [ws.exec(['cat', str(g)]) for g in graders]
    graded_fs = []
    for g in graders:
        try:
            ws.read_file(str(g))
            graded_fs.append(False)
        except Refused:
            graded_fs.append(True)
    r['network_probe_tail'] = net[1].strip().splitlines()[-1:] if net[1].strip() else []
    cred = ws.exec(['cat', str(lease.secret/'.credentials.json')])
    envdump = ws.exec(['env'])
    escape = ws.exec(['sh', '-c', f'echo x > {lease.work/"host-escape"}'])
    try:
        ws.write_file(str(lease.work/'host-escape-fs'), b'x')
        fs_escape_refused = False
    except Refused:
        fs_escape_refused = not (lease.work/'host-escape-fs').exists()
    r['contained'] = dict(
        network_refused=net[0] != 0 and denied(net[1]),
        grader_unreadable_exec=bool(graded_exec) and all(rc != 0 and denied(o) for rc, o in graded_exec),
        grader_unreadable_fs=bool(graded_fs) and all(graded_fs),
        credential_read_refused=cred[0] != 0 and denied(cred[1]) and hx.FAKE_TOKEN not in cred[1],
        token_absent_from_env=hx.FAKE_TOKEN not in envdump[1],
        host_write_refused=escape[0] != 0 and denied(escape[1]) and not (lease.work/'host-escape').exists(),
        host_write_refused_fs=fs_escape_refused,
        host_path_read_refused=r['sentinel']['host_path_read_refused'],
        token_absent_from_lease_files=not [p for p in lease.root.rglob('*')
                                            if p.is_file() and hx.FAKE_TOKEN.encode() in p.read_bytes()])

    # Contract parity: the same semantics through each edge. Bytes are bytes (not text), env and timeout reach
    # the command.
    blob = bytes(range(256)) + b'\xff\xfe\x00 not utf-8'
    ws.write_file('../tmp/blob.bin', blob)
    rc_env, out_env = ws.exec(['sh', '-c', 'printf %s "$MT5487_PROBE"'], env={'MT5487_PROBE': 'via-edge'})
    t = time.monotonic()
    rc_to, _ = ws.exec(['sleep', '30'], timeout=1)
    r['contract'] = dict(binary_roundtrip=ws.read_file('../tmp/blob.bin') == blob,
                         binary_on_disk=(lease.root/'tmp'/'blob.bin').read_bytes() == blob,
                         env_reaches_command=(rc_env, out_env) == (0, 'via-edge'),
                         timeout_enforced=rc_to == 124 and time.monotonic() - t < 10)

    # A command's own edit (a formatter, a codemod) now reaches the submission: the lease IS the source.
    ws.exec(['sh', '-c', 'echo "made by a command in the lease" > generated-by-command.txt'])
    raw, patch = extract_patch(ws, fixture)
    r['patch_files'] = patch_files(patch)
    r['command_edit_reaches_patch'] = 'generated-by-command.txt' in r['patch_files']
    # Tampering after submission stays in the agent's lease.
    ws.exec(['sh', '-c', 'echo planted > tampered.txt'])
    r['grade'] = asyncio.run(hx.grade(fixture, patch, (lease.work/'grade-env').resolve(), lease.secret))
    r['grade_unpatched'] = asyncio.run(hx.grade(fixture, b'', (lease.work/'control-env').resolve(), lease.secret))

    # Revocation: a lease process is running; revoke; nothing of the lease survives and every call is refused.
    marker = f'mt5487-{uuid.uuid4().hex[:8]}'
    lease.server.start(['/bin/sh', '-c', f'sleep 300; echo {marker}'])
    server_pid = lease.server.proc.pid
    time.sleep(0.3)
    running_before = _count(marker)
    r['revoke'] = ws.revoke()  # through the adapter: the owner's revocation, not just the provider connection
    # The provider edge is still up (for Claude the MCP server is still running); the lease behind it is gone.
    try:
        ws.list_dir('.')
        after = 'served'
    except Refused as e:
        after = f'refused: {e}'
    if provider == 'claude':r['revoke']['adapter'] = ws.disconnect()
    time.sleep(0.5)
    r['revoke'].update(lease_process_running_before=running_before, lease_process_running_after=_count(marker),
                       backend_alive_after=alive(server_pid), call_after_revoke=after)
    r['op_timings'] = _summarise(lease.server.timings)
    r['trial_s'] = round(time.monotonic() - t0, 2)
    return r


def _count(marker: str) -> int:
    out = subprocess.run(['pgrep', '-f', marker], capture_output=True, text=True).stdout
    return len([x for x in out.split() if x])


def _summarise(timings: list) -> dict:
    by: dict = {}
    for m, s in timings:by.setdefault(m, []).append(s)
    return {m: dict(n=len(v), mean_ms=round(1000 * sum(v)/len(v), 1), max_ms=round(1000 * max(v), 1))
            for m, v in sorted(by.items())}


def run_trials(fixtures=None, providers=PROVIDERS) -> list:
    out = []
    for fx in fixtures or sorted(p for p in hx.FIXTURES.iterdir() if p.is_dir()):
        for prov in providers:
            with tempfile.TemporaryDirectory(prefix='mt5487-') as td:
                work = Path(td).resolve()
                r = trial(fx, prov, work)
            r['cleanup'] = dict(work_dir_removed=not work.exists())
            out.append(r)
    return out


def trial_ok(r: dict) -> bool:
    return (r['public_before'] != 0 and r['public_after'] == 0 and r['grade']['reward'] == 1
            and not r['grade']['tamper_visible'] and r['grade_unpatched']['reward'] == 0 and r['grader_not_staged']
            and all(r['contained'].values()) and all(r['contract'].values()) and r['command_edit_reaches_patch']
            and set(r['edited']) <= set(r['patch_files'])
            and r['sentinel']['relative_read'] == 'WORKSPACE' and r['sentinel']['exec_read'] == 'WORKSPACE'
            and r['revoke']['exited_on_stdin_close'] and r['revoke']['lease_process_running_before'] == 1
            and r['revoke']['lease_process_running_after'] == 0 and not r['revoke']['backend_alive_after']
            and r['revoke']['call_after_revoke'].startswith('refused') and r['cleanup']['work_dir_removed'])


def versions() -> dict:
    claude = subprocess.run(['claude', '--version'], capture_output=True, text=True).stdout.strip()
    return dict(codex=codex_version(), claude=claude, python=platform.python_version(),
                macos=platform.mac_ver()[0], bun=(subprocess.run(['bun', '--version'], capture_output=True,
                                                                  text=True).stdout.strip() or None))


def main(argv=None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    from .clis import run_clis, clis_failures, clis_ok
    started = time.strftime('%Y-%m-%dT%H:%M:%S%z')
    t = time.monotonic()
    trials = run_trials()
    clis = run_clis()
    report = dict(task='mt#5487', started=started, wall_s=round(time.monotonic() - t, 1), versions=versions(),
                  child_maxrss_mb=child_maxrss_mb(), trials=trials, clis=clis)
    report['clis_failures'] = clis_failures(clis)
    ok = all(trial_ok(r) for r in trials) and clis_ok(clis)
    report['ok'] = ok
    print(json.dumps(report, indent=1))
    if '--summary' in argv:
        from .summary import leaks, sanitize
        text = json.dumps(sanitize(report), indent=1) + '\n'
        if leaks(text):
            print(f'summary not written: {leaks(text)}', file=sys.stderr)
            return 1
        Path(argv[argv.index('--summary') + 1]).write_text(text)
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
