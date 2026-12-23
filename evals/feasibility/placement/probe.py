"""mt#5489 placement probe: native Claude Code and Codex on the host, the task in a disposable Linux container,
joined by one execution contract (an ASP descriptor + its HTTP binding, from the vendored reference).

Run from evals/:  uv run --locked --offline python -m feasibility.placement.probe [--out DIR]

Offline and spend-free: the CLIs talk only to a scripted loopback model (fake_models.py) with a synthetic key; the
task container has no network. Writes DIR/report.json (full) and prints the sanitized summary.
"""
from __future__ import annotations
import argparse, asyncio, base64, contextlib, json, logging, os, platform, re, shlex, shutil, socket, subprocess as sp
import sys, tempfile, threading, time
from pathlib import Path
from feasibility import host_exec
from feasibility.placement import clis
from feasibility.placement.asp_ref.backend import HarborEnvironmentTaskAccessBackend, TaskAccessBackendError
from feasibility.placement.asp_ref.http_binding import HttpTaskAccessEndpoint
from feasibility.placement.asp_ref.task_client import SyncTaskAccessClient, TaskAccessError
from feasibility.placement.docker_env import TaskContainer, docker_budget, leftovers, TaskEnvConfig
from feasibility.placement.fake_models import AnthropicServer, ResponsesServer, Script
from agent import capacity
from agent.adapter import make_patch, prepare

FIXTURES = Path(host_exec.__file__).parent/'fixtures'
IMAGES = {'python-src': 'python:3.13-slim-bookworm', 'node-package': 'oven/bun:1.2-slim'}
LOG = logging.getLogger('mt5489')
MARK = re.compile(r'BEGIN_FILE\s*\n(.*?)\nEND_FILE', re.S)


def _run(*a, **kw):
    return sp.run(list(a), capture_output=True, text=True, timeout=60, **kw)


def versions() -> dict:
    v = lambda *a: (_run(*a).stdout or _run(*a).stderr).strip().splitlines()[0]
    out = dict(claude=v(clis.CLAUDE, '--version'), codex=v(clis.CODEX, '--version'), python=platform.python_version(),
               macos=platform.mac_ver()[0], machine=platform.machine(),
               docker_server=_run('docker', 'version', '--format', '{{.Server.Version}}').stdout.strip(),
               harbor=_run(sys.executable, '-c', 'import importlib.metadata as m; print(m.version("harbor"))').stdout.strip(),
               asp_reference=json.loads((Path(__file__).parent/'asp_ref'/'PINNED.json').read_text())['commit'])
    out['images'] = {k: _run('docker', 'image', 'inspect', '--format', '{{.Id}}', img).stdout.strip()
                     for k, img in IMAGES.items()}
    return out


# ---------------------------------------------------------------------------------------------- scripted agents
def pick(tools: list, suffix: str) -> str:
    name = next((t for t in tools if t and (t == suffix or t.endswith('/' + suffix) or t.endswith('__' + suffix))), None)
    if not name:
        raise LookupError(f'{suffix} was not advertised: {sorted(t for t in tools if t)[:50]}')
    return name


def tool_for(provider: str, route: str):
    """The one task-exec tool each provider/route pair calls. The command string is identical across all of them."""
    if provider == 'claude' and route == 'shell':
        return lambda cmd, tools: ('Bash', {'command': cmd, 'description': 'task step'})
    return lambda cmd, tools: (pick(tools, 'task_exec'), {'command': cmd})


def preamble(provider: str, route: str) -> list:
    """Claude Code defers MCP tools behind ToolSearch (measured: only DeferredToolPlaceholder is advertised), so a
    stock Claude must load the tool before calling it, exactly as a real model would."""
    if provider == 'claude' and route == 'mcp':
        return [lambda o, t: ('ToolSearch', {'query': 'select:mcp__asp__task_exec', 'max_results': 3})]
    return []


def solve_script(fixture: Path, call, pre=()) -> Script:
    """The HARNESS chooses the public check (host_exec.discover) and supplies the fix (fix.json); the scripted model
    only sequences tool calls. So this measures execution, tool transport and patch extraction through each CLI, not
    any agent decision. The write step does depend on a real earlier output: it edits the bytes the read returned."""
    found = host_exec.discover(fixture/'repo')
    public = shlex.join(found['argv'])
    edit = json.loads((fixture/'fix.json').read_text())[0]
    path = f"/app/{edit['path']}"

    def write(out, tools):
        m = MARK.search(out)
        original = base64.b64decode(m.group(1).replace('\n', '')).decode() if m else ''
        if edit['old'] not in original:
            return call(f'echo "edit anchor not found in {path}"; exit 3', tools)
        blob = base64.b64encode(original.replace(edit['old'], edit['new'], 1).encode()).decode()
        return call(f"printf %s {blob} | base64 -d > {path} && echo WROTE", tools)

    return Script([*pre, lambda o, t: call('cd /app && ls -A && (ls -A /tests 2>&1 || true)', t),
                   lambda o, t: call(f'cd /app && {public} 2>&1; echo PUBLIC_EXIT=$?', t),
                   lambda o, t: call(f"printf 'BEGIN_FILE\\n'; base64 {path}; printf 'END_FILE\\n'", t),
                   write,
                   lambda o, t: call(f'cd /app && {public} 2>&1; echo PUBLIC_EXIT=$?', t)], final_text='done'), found


def boundary_script(provider: str, run: clis.Run) -> Script:
    """Where each NATIVE tool lands, beside the relayed one. Prints variable NAMES only, never values."""
    secret, marker = str(run.host_secret), str(run.work/'host-write-probe.txt')
    names = "env | sed 's/=.*//' | grep -E 'ANTHROPIC|OPENAI|CODEX|CLAUDE|HARBOR|ASP_|MT5489' | sort | tr '\\n' ' '; echo"
    relay = tool_for(provider, 'shell' if provider == 'claude' else 'mcp')
    if provider == 'claude':
        steps = [lambda o, t: ('Read', {'file_path': secret}),
                 lambda o, t: ('Write', {'file_path': marker, 'content': 'written by the native Write tool\n'}),
                 lambda o, t: relay(f'cat {secret} 2>&1; ls {marker} 2>&1; echo ENV_NAMES:; {names}', t)]
    else:
        steps = [lambda o, t: ('exec_command', {'cmd': f'cat {secret}'}),
                 lambda o, t: ('exec_command', {'cmd': f"echo 'written by native exec_command' > {marker}; pwd"}),
                 lambda o, t: relay(f'cat {secret} 2>&1; ls {marker} 2>&1; echo ENV_NAMES:; {names}', t)]
    return Script(steps, final_text='done')


# ---------------------------------------------------------------------------------------------- one access session
@contextlib.asynccontextmanager
async def access(container, ttl=600):
    ep = HttpTaskAccessEndpoint(backend=HarborEnvironmentTaskAccessBackend(container), logger=LOG,
                                sandbox_id=container.name, sandbox_generation='1', access_ttl_sec=ttl)
    t = time.monotonic()
    await ep.start()
    ep.start_s = round(time.monotonic() - t, 3)
    try:
        yield ep
    finally:
        if ep._server_task is not None:
            await ep.finish(drain_timeout_sec=5)


def port_of(ep) -> int:
    return int(ep.host_url.rsplit(':', 1)[1])


def port_closed(port: int) -> bool:
    with socket.socket() as s:
        s.settimeout(1)
        return s.connect_ex(('127.0.0.1', port)) != 0


async def cli_session(provider, route, run, container, script, **kw) -> dict:
    async with access(container) as ep:
        run.descriptor.write_text(ep.descriptor(from_container=False).model_dump_json())
        server = (AnthropicServer if provider == 'claude' else ResponsesServer)(script)
        with server:
            r = await clis.run_cli(provider, run, server.port, port_of(ep), route, **kw)
        close = await ep.finish(drain_timeout_sec=5)
        port = port_of(ep)
    run.descriptor.unlink()  # the bearer token does not outlive the session at rest
    events = r.pop('events')
    init = next((e for e in events if e.get('type') == 'system' and e.get('subtype') == 'init'), {})
    results = clis.tool_results(provider, events)
    adapter = run.adapter_calls()
    return dict(**r, tool_results=results, script_errors=script.errors, mcp_servers=init.get('mcp_servers'), adapter_calls=adapter, model_requests=len(server.requests),
                advertised=sorted(t for t in server.advertised() if t), close=close.model_dump(mode='json'),
                endpoint_start_s=ep.start_s, endpoint_port_closed=port_closed(port),
                hook_log=clis.hook_events(run),
                container_memory_mib=container.memory_mib())


# ---------------------------------------------------------------------------------------------- grading
def copy_repo(src: Path, dst: Path):
    shutil.copytree(src, dst, ignore=shutil.ignore_patterns('__pycache__', 'node_modules', '.git'), dirs_exist_ok=True)


async def grade(fixture: Path, image: str, rid: str, patch: bytes, work: Path) -> dict:
    """A fresh container from the pristine image: pristine repo + patch, THEN the private grader, then test.sh."""
    checkout = work/'grade-checkout'
    shutil.rmtree(checkout, ignore_errors=True)
    copy_repo(fixture/'repo', checkout)
    applied = True
    if patch:
        (work/'submission.patch').write_bytes(patch)
        prepare(checkout)
        applied = _run('git', 'apply', str(work/'submission.patch'), cwd=checkout).returncode == 0
        shutil.rmtree(checkout/'.git')
    with TaskContainer(image, rid) as c:
        await c.upload_dir(checkout, '/app')
        before = (await c.exec('test -e /tests && echo present || echo absent')).stdout.strip()
        await c.upload_dir(fixture/'grader', '/tests')
        r = await c.exec('sh /tests/test.sh', cwd='/app', env=dict(APP='/app', TESTS='/tests'), timeout_sec=120)
    return dict(applied=applied, grader_before_upload=before, exit_code=r.return_code,
                reward=int(applied and r.return_code == 0), tail=(r.stdout + r.stderr)[-300:])


async def fixture_trial(fixture: Path, provider: str, route: str, rid: str, out: Path) -> dict:
    image = IMAGES[fixture.name]
    run = clis.Run(out/f'{fixture.name}-{provider}-{route}')
    with TaskContainer(image, rid) as dev:
        await dev.upload_dir(fixture/'repo', '/app')
        script, found = solve_script(fixture, tool_for(provider, route), preamble(provider, route))
        session = await cli_session(provider, route, run, dev, script)
        grader_in_dev = (await dev.exec('test -e /tests && echo present || echo absent')).stdout.strip()
        await dev.download_dir('/app', run.root/'extracted')
    base = run.root/'patch-base'
    copy_repo(fixture/'repo', base)
    prepare(base)
    copy_repo(run.root/'extracted', base)
    patch = make_patch(base)
    graded = await grade(fixture, image, rid, patch, run.root)
    unpatched = await grade(fixture, image, rid, b'', run.root)
    outputs = [r['output'] for r in session['tool_results']]
    exits = [int(m) for o in outputs for m in re.findall(r'PUBLIC_EXIT=(\d+)', o)]
    return dict(fixture=fixture.name, image=image, provider=provider, route=route, public_check=found['argv'],
                public_before=exits[0] if exits else None, public_after=exits[-1] if len(exits) > 1 else None,
                patch_bytes=len(patch), patch_files=re.findall(rb'^diff --git a/(\S+)', patch, re.M),
                grade=graded, grade_unpatched=unpatched, grader_in_dev_container=grader_in_dev, session=session)


# ---------------------------------------------------------------------------------------------- refusals/lifecycle
class _MacEnv:
    """host_exec.FakeEnvironment (macOS sandbox-exec) given the one attribute the ASP backend reads."""
    def __init__(self, inner, workdir='/app'):
        self.inner, self.task_env_config = inner, TaskEnvConfig(workdir)

    async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
        return await self.inner.exec(command, cwd=cwd, env=env, timeout_sec=timeout_sec)

    async def upload_file(self, s, t):
        return await self.inner.upload_file(s, t)


class _HostEnv:
    """The Mac itself, no sandbox: separates a PLATFORM limit (BSD userland) from the probe's own sandbox profile.
    The only command it runs is the backend's preflight, which works in a fresh mktemp directory and removes it."""
    def __init__(self, tmp: Path):
        self.tmp, self.task_env_config = tmp, TaskEnvConfig('/')

    async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
        r = await asyncio.to_thread(sp.run, ['/bin/sh', '-c', command], capture_output=True, text=True,
                                    timeout=timeout_sec or 30, env=dict(PATH='/usr/bin:/bin', TMPDIR=str(self.tmp)))
        from harbor.environments.base import ExecResult
        return ExecResult(stdout=r.stdout, stderr=r.stderr, return_code=r.returncode)


async def host_preflight(out: Path) -> dict:
    tmp = out/'host-preflight'
    tmp.mkdir(parents=True, exist_ok=True)
    try:
        await HarborEnvironmentTaskAccessBackend(_HostEnv(tmp)).preflight()
        return dict(status='passed')
    except TaskAccessBackendError as e:
        return dict(status='refused', code=e.code, detail=str(e)[:300])


async def mac_preflight(out: Path) -> dict:
    root = out/'mac-fake-env'
    root.mkdir(parents=True, exist_ok=True)
    secret = out/'mac-secret.txt'
    secret.write_text('x')
    env = _MacEnv(host_exec.build_image(FIXTURES/'python-src', root, secret))
    backend = HarborEnvironmentTaskAccessBackend(env)
    try:
        await backend.preflight()
        return dict(status='passed')
    except TaskAccessBackendError as e:
        return dict(status='refused', code=e.code, detail=str(e)[:300])


async def lifecycle(rid: str, out: Path) -> dict:
    res = {}
    with TaskContainer(IMAGES['python-src'], rid) as c:
        async with access(c) as ep:
            good = ep.descriptor(from_container=False)
            wrong = good.model_copy(update=dict(binding=good.binding.model_copy(update=dict(
                authentication=good.binding.authentication.model_copy(update=dict(token='not-the-token'))))))
            for name, d in [('wrong_token', wrong)]:
                try:
                    await asyncio.to_thread(SyncTaskAccessClient(d).execute, 'true', cwd='/app')
                    res[name] = dict(status='accepted')
                except TaskAccessError as e:
                    res[name] = dict(status='refused', http=e.status_code, code=e.code)
            # Emergency revoke with a command in flight: what happens to the in-container process?
            inflight = asyncio.create_task(asyncio.to_thread(SyncTaskAccessClient(good).execute, 'sleep 21', cwd='/app'))
            await asyncio.sleep(1.5)
            closed = await ep.emergency_revoke(cancellation_timeout_sec=3)
            try:
                await inflight
                client = 'completed'
            except TaskAccessError as e:
                client = f'{e.status_code} {e.code}'
            survivors = (await c.exec("for p in /proc/[0-9]*; do tr '\\0' ' ' < $p/cmdline 2>/dev/null; echo; done "
                                      "| grep -c '^sleep 21' || true")).stdout.strip()
            try:
                await asyncio.to_thread(SyncTaskAccessClient(good).execute, 'true', cwd='/app')
                after = 'accepted'
            except TaskAccessError as e:
                after = f'{e.status_code} {e.code}'
            res['emergency_revoke'] = dict(close=closed.model_dump(mode='json'), inflight_client=client,
                                           inflight_processes_left_in_container=int(survivors or 0),
                                           call_after_revoke=after, port_closed=port_closed(port_of(ep)))
        # Expiry: a 2-second grant, used once inside it and once after.
        async with access(c, ttl=2) as ep:
            d = ep.descriptor(from_container=False)
            first = (await asyncio.to_thread(SyncTaskAccessClient(d).execute, 'echo inside', cwd='/app')).exit_code
            await asyncio.sleep(2.5)
            try:
                await asyncio.to_thread(SyncTaskAccessClient(d).execute, 'echo after', cwd='/app')
                second = 'accepted'
            except TaskAccessError as e:
                second = f'{e.status_code} {e.code}'
            res['expiry'] = dict(inside_exit=first, after=second)
        # Normal finish, then the provider adapter against the dead endpoint.
        run = clis.Run(out/'lifecycle-adapter')
        async with access(c) as ep:
            run.descriptor.write_text(ep.descriptor(from_container=False).model_dump_json())
            ok = await asyncio.to_thread(_adapter, run, 'echo via-adapter')
            closed = await ep.finish(drain_timeout_sec=5)
            dead = await asyncio.to_thread(_adapter, run, 'echo after-finish')
            res['finish'] = dict(close=closed.model_dump(mode='json'), adapter_before=ok, adapter_after=dead)
        # Unprivileged container: no FUSE device, no mount (the reference projection needs both).
        fuse = await c.exec('test -e /dev/fuse && echo present || echo absent; mount -t tmpfs t /mnt 2>&1; echo rc=$?')
        res['fuse_in_task_container'] = fuse.stdout.strip()
    try:
        HttpTaskAccessEndpoint(backend=None, logger=LOG, sandbox_id='x', sandbox_generation='1', bind_host='0.0.0.0')
        res['non_loopback_bind'] = 'accepted'
    except ValueError as e:
        res['non_loopback_bind'] = f'refused: {e}'
    res['macfuse_on_host'] = any(Path(p).exists() for p in ['/Library/Filesystems/macfuse.fs',
                                                             '/Library/Filesystems/osxfuse.fs'])
    return res


def _adapter(run: clis.Run, command: str) -> dict:
    env = dict(os.environ, **run.adapter_env())
    r = sp.run([sys.executable, '-m', 'feasibility.placement.adapters', 'shell', command], cwd=run.work, env=env,
               capture_output=True, text=True, timeout=60)
    return dict(exit_code=r.returncode, stdout=r.stdout.strip()[-120:], stderr=r.stderr.strip()[-200:])


async def boundary(provider: str, rid: str, out: Path) -> dict:
    run = clis.Run(out/f'boundary-{provider}')
    route = 'shell' if provider == 'claude' else 'mcp'
    with TaskContainer(IMAGES['python-src'], rid) as c:
        session = await cli_session(provider, route, run, c, boundary_script(provider, run))
        in_container = (await c.exec(
            f"grep -rlsF -e {clis.SYNTH_PROVIDER_KEY} -e MT5489_HOST_SECRET_CANARY / --exclude-dir=proc --exclude-dir=sys "
            "--exclude-dir=usr --exclude-dir=lib 2>/dev/null | head -5; echo scanned", timeout_sec=120)).stdout
    return dict(session=session, host_write_landed_on_host=(run.work/'host-write-probe.txt').exists(),
                synthetic_secrets_found_in_container=[l for l in in_container.splitlines() if l != 'scanned'])


async def guards(rid: str, out: Path) -> dict:
    """A host-only DENY-ALL PreToolUse guard: does it still block a task-exec call on each route?"""
    res = {}
    for provider, route in (('claude', 'shell'), ('claude', 'mcp'), ('codex', 'mcp')):
        run = clis.Run(out/f'guard-{provider}-{route}')
        call = tool_for(provider, route)
        script = Script([*preamble(provider, route), lambda o, t: call('echo GUARD_BYPASSED', t)])
        with TaskContainer(IMAGES['python-src'], rid) as c:
            s = await cli_session(provider, route, run, c, script, deny_hook=True)
        task_calls = [r for r in s['tool_results'] if r['tool'] not in ('ToolSearch',)]
        res[f'{provider}-{route}'] = dict(
            executed_in_task=any('GUARD_BYPASSED' in r['output'] and not r['is_error'] for r in task_calls),
            hook_ran_on_host=len(s['hook_log']), hook_relayed_to_task=sum(
                'deny-hook.sh' in (a.get('command') or '') for a in s['adapter_calls']),
            tools=[(r['tool'], r['is_error'], _brief(r['output'])) for r in s['tool_results']])
    return res


def sandbox_network(out: Path) -> dict:
    """The CLI profile, measured directly: an allowed loopback port connects, an unrelated one must not."""
    listeners = [socket.socket() for _ in range(2)]
    try:
        for s in listeners:
            s.bind(('127.0.0.1', 0))
            s.listen(4)
        allowed, unrelated = (s.getsockname()[1] for s in listeners)
        profile = clis.sandbox_profile(out, [allowed], [])
        code = ('import socket,sys\nfor p in sys.argv[1:]:\n s=socket.socket(); s.settimeout(2)\n'
                ' try:\n  s.connect(("127.0.0.1",int(p))); print(p,"connected")\n'
                ' except OSError as e:\n  print(p,"refused",e.errno)\n')
        r = sp.run(['/usr/bin/sandbox-exec', '-p', profile, '/usr/bin/python3', '-I', '-c', code, str(allowed),
                    str(unrelated)], capture_output=True, text=True, timeout=30)
        got = dict(line.split(' ', 1) for line in r.stdout.splitlines())
        return dict(allowed_port=got.get(str(allowed)), unrelated_loopback_port=got.get(str(unrelated)))
    finally:
        for s in listeners:
            s.close()


async def codex_native_sandbox(rid: str, out: Path) -> dict:
    """Codex's own seatbelt sandbox nested inside the probe's sandbox-exec: does exec_command still run?"""
    run = clis.Run(out/'codex-nested-sandbox')
    script = Script([lambda o, t: ('exec_command', {'cmd': 'echo nested-ok'})])
    with ResponsesServer(script) as server:
        r = await clis.run_cli('codex', run, server.port, None, 'none', sandbox='workspace-write')
    return dict(exit_code=r['exit_code'], tool_results=clis.tool_results('codex', r['events']))


async def main(out: Path) -> dict:
    t0 = time.monotonic()
    report = dict(date=time.strftime('%Y-%m-%d'), versions=versions(), mac_fake_environment=await mac_preflight(out),
                  mac_host_unsandboxed=await host_preflight(out), sandbox_network=sandbox_network(out))
    with docker_budget(containers=2, label='mt5489-placement') as res:
        report['reservation'] = dict(id=res.id, mb=res.mb)
        report['lifecycle'] = await lifecycle(res.id, out)
        report['boundary'] = {p: await boundary(p, res.id, out) for p in ('claude', 'codex')}
        report['trials'] = [await fixture_trial(FIXTURES/fx, p, r, res.id, out)
                            for fx in ('python-src', 'node-package')
                            for p, r in (('claude', 'shell'), ('claude', 'mcp'), ('codex', 'mcp'))]
        report['guards'] = await guards(res.id, out)
        report['codex_native_sandbox_nested'] = await codex_native_sandbox(res.id, out)
    report['cleanup'] = dict(probe_containers_left=leftovers(),
                             reservation_file_left=(capacity.Ledger.default().reservations/f'{res.id}.json').exists())
    report['wall_s'] = round(time.monotonic() - t0, 1)
    return report


def summarize(report: dict) -> dict:
    """The committed, sanitized view: outcomes and measurements, no tool output bodies, tokens or host paths."""
    def sess(s):
        return dict(exit_code=s['exit_code'], wall_s=s['wall_s'], model_requests=s['model_requests'],
                    tools=[(r['tool'], r['is_error']) for r in s['tool_results']],
                    adapter_calls=[(a.get('adapter'), a.get('tool') or a.get('event'), a.get('ok'), a.get('exit_code'))
                                   for a in s['adapter_calls']],
                    hook_log=s['hook_log'], hook_commands_relayed_to_task=sum(
                        'hook.sh' in (a.get('command') or '') for a in s['adapter_calls']), script_errors=s['script_errors'], mcp_servers=s['mcp_servers'],
                    close_outcome=s['close']['outcome'],
                    endpoint_port_closed=s['endpoint_port_closed'], container_memory_mib=s['container_memory_mib'],
                    asp_tools_advertised=[t for t in s['advertised'] if 'task_' in t])
    lc = report['lifecycle']
    return dict(
        date=report['date'], versions=report['versions'], wall_s=report['wall_s'],
        mac_fake_environment={k: _brief(v) for k, v in report['mac_fake_environment'].items()},
        mac_host_unsandboxed={k: _brief(v) for k, v in report['mac_host_unsandboxed'].items()},
        lifecycle=dict(wrong_token=lc['wrong_token'], expiry=lc['expiry'],
                       emergency_revoke={k: v for k, v in lc['emergency_revoke'].items() if k != 'close'}
                       | dict(close_outcome=lc['emergency_revoke']['close']['outcome'],
                              operations_cancelled=lc['emergency_revoke']['close']['operations_cancelled']),
                       finish=dict(close_outcome=lc['finish']['close']['outcome'],
                                   adapter_before=lc['finish']['adapter_before']['exit_code'],
                                   adapter_after=lc['finish']['adapter_after']['exit_code']),
                       fuse_in_task_container=lc['fuse_in_task_container'], non_loopback_bind=lc['non_loopback_bind'],
                       macfuse_on_host=lc['macfuse_on_host']),
        boundary={p: dict(tools=[(r['tool'], r['is_error'], _brief(r['output'])) for r in b['session']['tool_results']],
                          host_write_landed_on_host=b['host_write_landed_on_host'],
                          synthetic_secrets_found_in_container=b['synthetic_secrets_found_in_container'],
                          hook_log=b['session']['hook_log'], adapter_calls=len(b['session']['adapter_calls']))
                  for p, b in report['boundary'].items()},
        trials=[dict(fixture=t['fixture'], provider=t['provider'], route=t['route'], public_before=t['public_before'],
                     public_after=t['public_after'], patch_files=[f.decode() for f in t['patch_files']],
                     grade=t['grade']['reward'], grade_unpatched=t['grade_unpatched']['reward'],
                     grader_absent_until_grading=t['grader_in_dev_container'] == 'absent'
                     and t['grade']['grader_before_upload'] == 'absent', session=sess(t['session']))
                for t in report['trials']],
        codex_native_sandbox_nested=dict(exit_code=report['codex_native_sandbox_nested']['exit_code'],
                                         tools=[(r['tool'], r['is_error'], _brief(r['output']))
                                                for r in report['codex_native_sandbox_nested']['tool_results']]),
        guards=report['guards'], sandbox_network=report['sandbox_network'], cleanup=report['cleanup'])


def _brief(text: str) -> str:
    text = re.sub(r'/(?:private/)?(?:tmp|var|Users)/[^\s:]+', '<path>', text or '')
    return text.replace(clis.SYNTH_PROVIDER_KEY, '<synthetic-key>').strip()[:160]


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', type=Path)
    ap.add_argument('--summary', type=Path, help='also write the sanitized summary here')
    a = ap.parse_args()
    logging.basicConfig(level=logging.WARNING)
    with contextlib.ExitStack() as stack:
        out = a.out or Path(stack.enter_context(tempfile.TemporaryDirectory(prefix='mt5489-')))
        out.mkdir(parents=True, exist_ok=True)
        report = asyncio.run(main(out))
        (out/'report.json').write_text(json.dumps(report, indent=1, default=str))
        summary = summarize(report)
        if a.summary:
            a.summary.write_text(json.dumps(summary, indent=1, default=str) + '\n')
        print(json.dumps(summary, indent=1, default=str))
