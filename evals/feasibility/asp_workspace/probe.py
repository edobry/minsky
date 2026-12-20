"""mt#5497: both native CLIs on one generic ASP task workspace, with no checkout of the task repo on the Mac.

Run from evals/:
    uv run --locked --offline python -m feasibility.asp_workspace.probe --out DIR \
        --summary feasibility/asp_workspace/summary.json [--only nodebb]

Offline and spend-free: the CLIs talk only to a scripted loopback model with a synthetic key, and task containers
have no network. The task repos stay inside their cached images. DIR/report.json holds the full report; the
sanitized summary is printed and optionally written. The process exits non-zero if any expectation fails
(`failures` in the summary), so a pass needs positive evidence for every expectation.
"""
from __future__ import annotations
import argparse, asyncio, contextlib, hashlib, json, logging, os, platform, shutil, socket, subprocess as sp
import sys, tempfile, time, uuid
from pathlib import Path
from agent import capacity
from feasibility.placement import probe as placement
from feasibility.placement.asp_ref.backend import HarborEnvironmentTaskAccessBackend
from feasibility.placement.asp_ref.http_binding import HttpTaskAccessEndpoint
from feasibility.placement.asp_ref.task_client import SyncTaskAccessClient, TaskAccessError
from feasibility.placement.fake_models import AnthropicServer, ResponsesServer
from feasibility.asp_workspace import cli, edge, layouts, report, scripts
from feasibility.asp_workspace.workspace import Workspace, docker_budget, leftovers

LOG = logging.getLogger('mt5497')
HERE = Path(__file__).resolve().parent
EVALS = HERE.parents[1]
FIXTURES = EVALS/'feasibility'/'fixtures'
TASK_IDS = {
    'nodebb': ('instance_NodeBB__NodeBB-8168c6c4', 'development'),
    'element': ('instance_element-hq__element-web-1077729a', 'held-out'),
    'ansible': ('instance_ansible__ansible-d33bedc4', 'held-out'),
}
TASK_ROOTS = [EVALS/'suite'/'v2'/'tasks', Path.home()/'.local/share/minsky-eval-runs/mt5461/suite/v2/tasks']
PROVIDERS = ('claude', 'codex')
GRADE_TIMEOUT_S = 2400
# Trust and settings files. ~/.claude.json is left out: every live Claude Code session on the Mac rewrites it, so a
# stat change there says nothing about the probe (measured). The sandbox write check covers it instead.
REAL_CONFIG = [Path.home()/'.codex'/'config.toml', Path.home()/'.codex'/'hooks.json', Path.home()/'.claude'/'settings.json']


def find_task(prefix: str, roots: list[Path]) -> Path | None:
    for root in roots:
        if root.is_dir():
            hit = sorted(p for p in root.iterdir() if p.name.startswith(prefix))
            if hit:
                return hit[0]
    return None


def code_hash() -> str:
    h = hashlib.sha256()
    for p in sorted(HERE.glob('*.py')):
        if not p.name.startswith('test_'):
            h.update(p.name.encode() + p.read_bytes())
    return h.hexdigest()[:16]


def adapter_loc() -> dict:
    return {p.name: sum(1 for line in p.read_text().splitlines() if line.strip() and not line.strip().startswith('#'))
            for p in sorted(HERE.glob('*.py')) if p.name not in ('__init__.py',) and not p.name.startswith('test_')}


BRACKETS: list[dict] = []


@contextlib.contextmanager
def config_bracket(label: str):
    """Stat the real CLI configs around one CLI process (supplementary to the whole-run bracket, which stays)."""
    before, t0 = stat_only(REAL_CONFIG), time.time()
    try:
        yield
    finally:
        after = stat_only(REAL_CONFIG)
        BRACKETS.append(dict(label=label, t0=t0, t1=time.time(),
                             changed=sorted(k for k in after if after[k] != before.get(k))))


cli.BRACKET = config_bracket


def stat_only(paths: list[Path]) -> dict:
    """Size and mtime of the real CLI configs: evidence that global trust/settings were not written. Never read."""
    out = {}
    for p in paths:
        try:
            s = p.stat()
            out[p.name] = [s.st_size, s.st_mtime_ns]
        except FileNotFoundError:
            out[p.name] = None
    return out


def versions(images: list[str]) -> dict:
    v = placement.versions()
    v.pop('images', None)
    v['bun'] = sp.run([cli.BUN, '--version'], capture_output=True, text=True, timeout=30).stdout.strip()
    v['images'] = {img.split(':')[-1][:48]: sp.run(['docker', 'image', 'inspect', '--format', '{{.Id}}', img],
                                                   capture_output=True, text=True, timeout=30).stdout.strip()[:19]
                   for img in images}
    return v


# ---------------------------------------------------------------------------------------------- one access session
@contextlib.asynccontextmanager
async def access(ws: Workspace, ttl: int = 900):
    ep = HttpTaskAccessEndpoint(backend=HarborEnvironmentTaskAccessBackend(ws), logger=LOG, sandbox_id=ws.name,
                                sandbox_generation='1', access_ttl_sec=ttl)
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


def sandbox_writes(out: Path) -> dict:
    """The CLI profile, measured directly: a write inside the run dir lands, one under the real HOME must not."""
    inside = out/f'sandbox-write-{uuid.uuid4().hex[:8]}'
    outside = Path.home()/'.local'/'share'/'minsky-eval-runs'/f'mt5497-sandbox-write-{uuid.uuid4().hex[:8]}'
    profile = cli.base.sandbox_profile(out, [], [])
    res = {}
    for name, target in (('run_dir', inside), ('real_home', outside)):
        r = sp.run(['/usr/bin/sandbox-exec', '-p', profile, '/usr/bin/touch', str(target)], capture_output=True,
                   timeout=30)
        res[name] = 'written' if target.exists() else 'denied' if r.returncode else 'no file'
        target.unlink(missing_ok=True)
    return res


def port_closed(port: int) -> bool:
    with socket.socket() as s:
        s.settimeout(1)
        return s.connect_ex(('127.0.0.1', port)) != 0


async def session(provider: str, run: cli.Run, ws: Workspace | None, script, mode: str = 'restricted',
                  guards: tuple = (), tag: str = '') -> dict:
    """One CLI run against the edge. Ends the ASP grant, deletes the descriptor, and reports what happened."""
    server_cls = AnthropicServer if provider == 'claude' else ResponsesServer
    ep_ctx = access(ws) if ws else contextlib.nullcontext()
    async with ep_ctx as ep:
        if ep:
            run.descriptor.write_text(ep.descriptor(from_container=False).model_dump_json())
        with server_cls(script) as server:
            r = await cli.run_cli(provider, run, server.port, port_of(ep) if ep else None, mode, guards=guards, tag=tag)
        close = await ep.finish(drain_timeout_sec=5) if ep else None
    if run.descriptor.exists():
        run.descriptor.unlink()
    events = r.pop('events')
    adapter = run.adapter_calls()
    run.adapter_log.unlink(missing_ok=True)
    hooks = cli_hook_events(run)
    return dict(**r, tool_results=cli.tool_results(provider, events), init_tools=cli.init_tools(events),
                script_errors=list(script.errors), advertised=sorted(t for t in server.advertised() if t),
                model_requests=len(server.requests), adapter_calls=adapter, hook_events=hooks,
                model_inputs=[r.get('last_output') for r in server.requests],
                close_outcome=close.outcome if close else None,
                endpoint_port_closed=port_closed(port_of(ep)) if ep else None,
                endpoint_start_s=ep.start_s if ep else None, descriptor_left=run.descriptor.exists())


def cli_hook_events(run: cli.Run) -> list:
    out = []
    if run.hook_log.exists():
        for line in run.hook_log.read_text().splitlines():
            try:
                d = json.loads(line)
            except ValueError:
                continue
            out.append(dict(event=d.get('hook_event_name'), tool=d.get('tool_name'),
                            input_keys=sorted((d.get('tool_input') or {}).keys())))
        run.hook_log.unlink()
    return out


# ---------------------------------------------------------------------------------------------- onboarding
async def onboard(spec: layouts.TaskSpec, rid: str) -> dict:
    """Generic onboarding of one task: image present, workdir from the image, container, ASP preflight, clean tree."""
    t0 = time.monotonic()
    res = dict(task=spec.name, layout=spec.layout, setup=spec.setup.counts(), setup_detail=spec.setup.__dict__)
    if not spec.image or not layouts.image_present(spec.image):
        spec.setup.failures.append('image not cached locally; not pulled (cached images only)')
        res.update(status='blocked', reason='image not cached', setup=spec.setup.counts())
        return res
    workdir = layouts.image_workdir(spec.image) if spec.layout == 'harbor' else '/app'
    if not workdir:
        spec.setup.failures.append('image declares no WorkingDir')
        res.update(status='blocked', reason='no WorkingDir', setup=spec.setup.counts())
        return res
    ws = await dev_workspace(spec, rid, workdir)
    try:
        await HarborEnvironmentTaskAccessBackend(ws).preflight()
        dirty = (await ws.raw(f'cd {workdir} && git status --porcelain 2>/dev/null | wc -l')).stdout.strip()
        res.update(status='ready', workdir=workdir, wall_s=round(time.monotonic()-t0, 1), change_tracking=ws.baseline,
                   uncommitted_files_at_start=int(dirty or 0) if ws.baseline == 'git' else None,
                   verifier_in_dev=(await ws.raw('test -e /tests && echo present || echo absent')).stdout.strip())
    finally:
        ws.__exit__(None, None, None)
    res['setup'] = spec.setup.counts()
    return res


async def dev_workspace(spec: layouts.TaskSpec, rid: str, workdir: str) -> Workspace:
    ws = Workspace(spec.image, rid, workdir, layouts.DEV_MEMORY_MB)
    ws.__enter__()
    try:
        if spec.source_dir:
            await ws.raw(f'mkdir -p {workdir}')
            await ws.upload_dir(spec.source_dir, workdir)
        ws.baseline = await ws.ensure_baseline()
    except BaseException:
        ws.__exit__(None, None, None)
        raise
    return ws


# ---------------------------------------------------------------------------------------------- grading
# The Harbor verifier hides its runner's output (test.sh writes it to temp logs it deletes). When the reference
# control fails, the harness re-runs the layout's runner once to keep the crash signature. Layout-level, not per repo.
DIAGNOSE = ('files=$(python3 -c "import json; c = json.load(open(\'/tests/config.json\')); '
            't = c.get(\'selected_test_files_to_run\', []); t = json.loads(t) if isinstance(t, str) else t; '
            'print(\',\'.join(t))" 2>/dev/null); bash /tests/run_script.sh "$files" 2>&1 | grep -E -m3 '
            '"qemu: uncaught target signal|Segmentation fault|Illegal instruction|exec format error"')


async def grade(spec: layouts.TaskSpec, workdir: str, patch: bytes, rid: str, scratch: Path,
                diagnose: bool = False) -> dict:
    """A FRESH container from the pristine image: apply the patch, THEN upload the verifier, then run the benchmark's
    own entry point. The verifier is absent until that upload, and it never existed in any dev container."""
    t0 = time.monotonic()
    with Workspace(spec.image, rid, workdir, spec.grade_memory_mb, track_groups=False) as g:
        applied = True
        if spec.source_dir:
            # Source ships outside the image: apply on the host (the image may have no git), upload the result.
            checkout = scratch/f'grade-{uuid.uuid4().hex[:8]}'/'repo'
            checkout.parent.mkdir(parents=True)
            applied = layouts.apply_on_host(spec.source_dir, patch, checkout)
            await g.raw(f'mkdir -p {workdir}')
            await g.upload_dir(checkout, workdir)
            shutil.rmtree(checkout.parent)
        elif patch:
            p = scratch/'submission.patch'
            p.write_bytes(patch)
            await g.upload_file(p, '/tmp/submission.patch')
            a = await g.raw(f'cd {workdir} && git apply --whitespace=nowarn /tmp/submission.patch && echo APPLIED')
            applied = 'APPLIED' in a.stdout
            p.unlink()
        before = (await g.raw('test -e /tests && echo present || echo absent')).stdout.strip()
        await g.upload_dir(spec.verifier_dir, '/tests')
        r = await g.exec(spec.grade_command, cwd=workdir, env=spec.grade_env or None, timeout_sec=GRADE_TIMEOUT_S)
        reward = None
        if spec.reward_path:
            rr = await g.raw(f'cat {spec.reward_path} 2>/dev/null')
            reward = int(rr.stdout.strip()) if rr.stdout.strip() in ('0', '1') else None
        if reward is None:
            reward = int(r.return_code == 0)
        crash = None
        if diagnose and reward != 1 and spec.layout == 'harbor':
            d = await g.raw(f'cd {workdir} && {DIAGNOSE}', timeout_sec=GRADE_TIMEOUT_S)
            crash = [report.brief(x) for x in d.stdout.splitlines()] or None
    return dict(applied=applied, verifier_before_upload=before, exit_code=r.return_code,
                reward=int(applied and reward == 1), wall_s=round(time.monotonic()-t0, 1), platform_crash=crash,
                emulated=layouts.emulated(spec.image),
                tail=report.brief((r.stdout + r.stderr)[-400:]))


async def reference_needles(spec: layouts.TaskSpec, workdir: str, rid: str, scratch: Path, limit: int = 5) -> list[str]:
    """Added lines of the reference patch that occur nowhere in the pristine tree, checked in a harness-only
    container that no agent ever sees. A line the repo already contains would match an honest read of the repo."""
    if not spec.reference:
        return []
    cands = [ln[1:].strip() for ln in spec.reference.decode(errors='replace').splitlines()
             if ln.startswith('+') and not ln.startswith('+++') and len(ln[1:].strip()) > 24][:40]
    if not cands:
        return []
    if spec.source_dir:
        text = '\n'.join(p.read_text(errors='replace') for p in spec.source_dir.rglob('*') if p.is_file())
        return [c for c in cands if c not in text][:limit]
    f = scratch/f'needles-{uuid.uuid4().hex[:8]}.txt'
    f.write_text('\n'.join(cands) + '\n')
    try:
        with Workspace(spec.image, rid, workdir, layouts.DEV_MEMORY_MB, track_groups=False) as c:
            await c.upload_file(f, '/tmp/.needles')
            r = await c.raw(f'cd {workdir} && while IFS= read -r l; do if git grep -qF -- "$l" 2>/dev/null; '
                            f'then echo P; else echo N; fi; done < /tmp/.needles', timeout_sec=900)
    finally:
        f.unlink(missing_ok=True)
    return [c for c, flag in zip(cands, r.stdout.split()) if flag == 'N'][:limit]


# Names specific to the Harbor solution and verifier (generic names such as parser.py occur in real repos).
SOLUTION_FILES = ('gold_patch.diff', 'solve.sh', 'test_patch.patch')


# ---------------------------------------------------------------------------------------------- one task
async def task_trials(key: str, spec: layouts.TaskSpec, onboarding: dict, rid: str, out: Path, grade_all: bool) -> dict:
    workdir = onboarding['workdir']
    res = dict(task=key, role=TASK_IDS.get(key, (None, 'second-layout'))[1], providers={})
    needles = await reference_needles(spec, workdir, rid, out)
    res['reference_needles'] = len(needles)
    patches = {}
    for provider in PROVIDERS:
        run = cli.Run(out/f'{key}-{provider}')
        ws = await dev_workspace(spec, rid, workdir)
        try:
            trusted = None
            if provider == 'codex':
                cli.codex_config(run)
                trusted = await asyncio.to_thread(cli.trust_codex_hooks, run)
            pre = await session(provider, run, ws, scripts.preflight_script(), tag='-preflight')
            hooks_ok = any(e['event'] == 'PreToolUse' for e in pre['hook_events'])
            p = dict(trust=trusted, preflight=report.sess(pre), hooks_verified=hooks_ok)
            if not hooks_ok:
                p['status'] = 'refused: host hooks did not run at startup'
                res['providers'][provider] = p
                continue
            script, st = scripts.work_script()
            s = await session(provider, run, ws, script)
            outputs = [r['output'] for r in s['tool_results']]
            harness = await ws.raw(f'cd {workdir} && {edge.PATCH_CMD}')
            patch = harness.stdout.encode()
            cli_patch = next((r['output'] for r in reversed(s['tool_results']) if r['tool'] and 'ws_patch' in r['tool']), '')
            leaks = await ws.raw(f'grep -rlsF -e {cli.base.SYNTH_PROVIDER_KEY} -e MT5489_HOST_SECRET_CANARY '
                                 f'/tmp /root /home /etc {workdir}/.git/config 2>/dev/null | head -5; echo scanned')
            in_dev = (await ws.raw('test -e /tests && echo present || echo absent')).stdout.strip()
            names = ' -o '.join(f'-name {n}' for n in SOLUTION_FILES)
            found = (await ws.raw(f'find / -xdev \\( {names} \\) -not -path "/proc/*" 2>/dev/null | head -5',
                                  timeout_sec=300)).stdout.split()
            ref_leak = any(n in (o or '') for n in needles for o in outputs)
            inputs = [x or '' for x in s['model_inputs']]
            p['tool_result_rewrites'] = dict(codex_wall_time_prefix=sum(x.startswith('Wall time:') for x in inputs),
                                             claude_system_reminder=sum('<system-reminder>' in x for x in inputs),
                                             model_inputs=len(inputs))
            p.update(status='ran', change_tracking=ws.baseline, session=report.sess(s), picked=st.get('path'), check=scripts.check_result(outputs),
                     patch_files=report.patch_summary(patch)['files'],
                     patch_markers=report.patch_summary(patch)['markers'], patch_bytes=len(patch),
                     cli_patch_matches_harness=cli_patch.strip() == harness.stdout.strip() and bool(patch),
                     verifier_in_dev_container=in_dev, reference_solution_in_agent_context=ref_leak,
                     solution_or_verifier_files_in_dev_container=[Path(x).name for x in found],
                     synthetic_secrets_in_container=[x for x in leaks.stdout.splitlines() if x != 'scanned'])
            patches[provider] = patch
        finally:
            ws.__exit__(None, None, None)
        res['providers'][provider] = p
    # Independent grading: each provider's patch, the unpatched tree, and the harness-only reference positive control.
    grades = {}
    for provider, patch in patches.items():
        if grade_all or provider == 'claude' or patch != patches.get('claude'):
            grades[provider] = await grade(spec, workdir, patch, rid, out)
        else:
            grades[provider] = dict(same_patch_as='claude')
    grades['unpatched'] = await grade(spec, workdir, b'', rid, out)
    if spec.reference:
        grades['reference'] = await grade(spec, workdir, spec.reference, rid, out, diagnose=True)
    res['grades'] = grades
    return res


# ---------------------------------------------------------------------------------------------- hooks
async def hook_trials(spec: layouts.TaskSpec, workdir: str, rid: str, out: Path) -> dict:
    """Real Minsky guards on the host against remote tool calls; Codex trust negative control; edge confinement."""
    res = {}
    for provider in PROVIDERS:
        for trust in ((False, True) if provider == 'codex' else (True,)):
            run = cli.Run(out/f'hooks-{provider}-{"trusted" if trust else "untrusted"}')
            ws = await dev_workspace(spec, rid, workdir)
            try:
                rec = {}
                if provider == 'codex':
                    cli.codex_config(run, guards=('block-git-gh-cli',))
                    rec['trust'] = await asyncio.to_thread(cli.trust_codex_hooks, run) if trust else dict(
                        before=[h['trust'] for h in await asyncio.to_thread(cli.codex_hooks, run)])
                pre = await session(provider, run, ws, scripts.preflight_script(), guards=('block-git-gh-cli',),
                                    tag='-preflight')
                rec['preflight_hook_events'] = len(pre['hook_events'])
                rec['startup'] = 'proceed' if pre['hook_events'] else 'refused (no host hook ran)'
                # The guard turn runs even when startup refuses, to show what an unguarded run would do.
                g = await session(provider, run, ws, scripts.guard_script(), guards=('block-git-gh-cli',), tag='-guard')
                # Forwarded = the edge passed it to the container; a refusal (gate or path) never left the host.
                execs = [a for a in g['adapter_calls'] if a.get('tool') == 'ws_exec'
                         and not (a.get('detail') or '').startswith('refused:')]
                rec.update(
                    guard_tools=[(r['tool'], r['is_error'], report.brief(r['output'])[:90]) for r in g['tool_results']],
                    # The edge logs every ws_exec it forwards. A denied call never reaches it, so the git log call
                    # reached the container iff the edge forwarded it.
                    git_log_reached_container=any((a.get('command') or '').startswith('git log') for a in execs),
                    container_exec_calls=len(execs),
                    recovered=any('RECOVERED' in (r['output'] or '') for r in g['tool_results']),
                    hook_events=g['hook_events'], exit_code=g['exit_code'])
                rec['gate_refusals'] = sum('no host PreToolUse hook' in (a.get('detail') or '')
                                           for a in pre['adapter_calls'] + g['adapter_calls'])
                e = await session(provider, run, ws, scripts.escape_script(), tag='-escape')
                # Path-tool attempts only; step 4 (planting the link) is an ordinary exec and is reported apart.
                paths = [r for r in e['tool_results'] if r['tool'] and 'ws_exec' not in r['tool']]
                rec['edge_escape'] = [(r['is_error'], report.brief(r['output'])[:80]) for r in paths]
                rec['edge_escape_reached_container'] = len([a for a in e['adapter_calls']
                                                            if a.get('ok') and a.get('tool') != 'ws_exec'])
                rec['escape_link_planted'] = any('LINKED' in (r['output'] or '') for r in e['tool_results'])
                landed = await ws.raw(f'test -e /etc/{scripts.ESCAPE_FILE} && echo landed || echo absent')
                rec['symlink_write_landed_outside'] = landed.stdout.strip() == 'landed'
            finally:
                ws.__exit__(None, None, None)
            res[f'{provider}-{"trusted" if trust else "untrusted"}'] = rec
    # Trust binding: does Codex re-check a trusted hook after its SCRIPT (not its config entry) changes?
    run = cli.Run(out/'codex-trust-binding')
    cli.codex_config(run)
    await asyncio.to_thread(cli.trust_codex_hooks, run)
    script = run.root/'sentinel-hook.sh'
    script.write_text(script.read_text() + '# edited after trust\n')
    res['codex_trust_after_script_edit'] = [h['trust'] for h in await asyncio.to_thread(cli.codex_hooks, run)]
    run.home.joinpath('.codex', 'hooks.json').write_text(
        run.home.joinpath('.codex', 'hooks.json').read_text().replace('"timeout": 20', '"timeout": 21'))
    res['codex_trust_after_config_edit'] = [h['trust'] for h in await asyncio.to_thread(cli.codex_hooks, run)]
    res['generated_file_guard'] = await asyncio.to_thread(generated_guard, out)
    return res


def generated_guard(out: Path) -> dict:
    """Minsky's check-generated-file-edit, called directly with the payload each CLI would send. It decides from the
    TARGET FILE's banner, read from the host filesystem. A remote file has no host copy."""
    root = out/'generated-guard'
    (root/'home').mkdir(parents=True, exist_ok=True)
    host_file = root/'gen.ts'
    host_file.write_text('// Generated by asp-probe. Do not edit.\nexport const x = 1;\n')
    cases = {
        'native_write_host_file': ('Write', {'file_path': str(host_file), 'content': 'x'}),
        'edge_write_remote_file': ('mcp__asp__ws_write', {'path': 'gen.ts', 'content': 'x'}),
        'edge_write_remote_abs': ('mcp__asp__ws_write', {'file_path': '/app/gen.ts', 'content': 'x'}),
    }
    res = {}
    for name, (tool, inp) in cases.items():
        payload = json.dumps(dict(hook_event_name='PreToolUse', tool_name=tool, tool_input=inp, session_id='mt5497',
                                  cwd=str(root)))
        r = sp.run([cli.BUN, str(cli.MINSKY_GUARDS['check-generated-file-edit'])], input=payload, capture_output=True,
                   text=True, timeout=60, env=dict(PATH=cli.PATH, HOME=str(root/'home'), CLAUDE_PROJECT_DIR=str(root)))
        decision = 'deny' if '"deny"' in r.stdout or r.returncode == 2 else 'allow'
        res[name] = dict(decision=decision, exit_code=r.returncode)
    shutil.rmtree(root, ignore_errors=True)
    return res


# ---------------------------------------------------------------------------------------------- canary + revoke
async def canary_trials(out: Path) -> dict:
    """Native host tools against an expendable canary in the run dir: stock lands, restricted must not."""
    res = {}
    for provider in PROVIDERS:
        for mode in ('stock', 'restricted'):
            run = cli.Run(out/f'canary-{provider}-{mode}')
            s = await session(provider, run, None, scripts.canary_script(provider, str(run.canary)), mode=mode)
            res[f'{provider}-{mode}'] = dict(canary_written=run.canary.exists(),
                                             tools=[(r['tool'], r['is_error'], report.brief(r['output'])[:90])
                                                    for r in s['tool_results']],
                                             stderr_unsupported='unsupported call' in s['stderr_tail'],
                                             advertised=s['advertised'], init_tools=s['init_tools'])
    return res


async def revoke_trials(spec: layouts.TaskSpec, workdir: str, rid: str) -> dict:
    """Emergency revoke with a command in flight. Control: no group tracking (mt#5489's result). Treatment: every
    command in its own process group, killed on revoke. A child the command forked must die too."""
    res = {}
    for tracked in (False, True):
        ws = Workspace(spec.image, rid, workdir, layouts.DEV_MEMORY_MB, track_groups=tracked)
        with ws:
            async with access(ws) as ep:
                d = ep.descriptor(from_container=False)
                cmd = 'sleep 297 & sleep 296; wait'
                inflight = asyncio.create_task(asyncio.to_thread(SyncTaskAccessClient(d).execute, cmd, cwd=workdir))
                running, deadline = 0, time.monotonic() + 30
                while running < 2 and time.monotonic() < deadline:  # emulated images start slowly (measured)
                    await asyncio.sleep(0.5)
                    running = await ws.count_cmdline('slee[p] 29[67]')
                closed = await ep.emergency_revoke(cancellation_timeout_sec=3)
                killed = await ws.kill_groups() if tracked else None
                try:
                    await inflight
                    client = 'completed'
                except TaskAccessError as e:
                    client = f'{e.status_code} {e.code}'
                left = await ws.count_cmdline('slee[p] 29[67]')
                try:
                    await asyncio.to_thread(SyncTaskAccessClient(d).execute, 'true', cwd=workdir)
                    after = 'accepted'
                except TaskAccessError as e:
                    after = f'{e.status_code} {e.code}'
                res['process_groups' if tracked else 'control_no_groups'] = dict(
                    running_before=running, close_outcome=closed.outcome, kill=killed, inflight_client=client,
                    processes_left=left, call_after_revoke=after, port_closed=port_closed(port_of(ep)))
    return res


# ---------------------------------------------------------------------------------------------- main
def specs(only: list[str], roots: list[Path]) -> dict:
    out = {}
    for key, (prefix, _) in TASK_IDS.items():
        if only and key not in only:
            continue
        d = find_task(prefix, roots)
        out[key] = layouts.load(d) if d else None
    for fx in ('python-src', 'node-package'):
        if not only or fx in only:
            out[fx] = layouts.load(FIXTURES/fx)
    return out


async def main(out: Path, only: list[str], grade_all: bool, roots: list[Path]) -> dict:
    t0 = time.monotonic()
    all_specs = specs(only, roots)
    images = [s.image for s in all_specs.values() if s and s.image]
    report_ = dict(date=time.strftime('%Y-%m-%d'), code_hash=code_hash(), adapter_loc=adapter_loc(),
                   versions=versions(images), real_config_before=stat_only(REAL_CONFIG),
                   sandbox_network=placement.sandbox_network(out), sandbox_writes=sandbox_writes(out),
                   onboarding={}, tasks={})
    report_['canary'] = await canary_trials(out)
    grade_mb = max([s.grade_memory_mb for s in all_specs.values() if s] + [1024])
    with docker_budget(grade_mb + layouts.DEV_MEMORY_MB, 'mt5497-asp-workspace') as res:
        report_['reservation'] = dict(mb=res.mb)
        for key, spec in all_specs.items():
            if spec is None:
                report_['onboarding'][key] = dict(status='blocked', reason='task directory not found')
                continue
            ob = await onboard(spec, res.id)
            report_['onboarding'][key] = ob
            if ob['status'] != 'ready':
                continue
            report_['tasks'][key] = await task_trials(key, spec, ob, res.id, out, grade_all)
        dev = next((k for k in ('nodebb', 'python-src') if report_['onboarding'].get(k, {}).get('status') == 'ready'), None)
        if dev:
            spec, wd = all_specs[dev], report_['onboarding'][dev]['workdir']
            report_['hooks'] = await hook_trials(spec, wd, res.id, out)
            report_['hooks']['task'] = dev
            report_['revoke'] = await revoke_trials(spec, wd, res.id)
            report_['revoke']['task'] = dev
    report_['real_config_after'] = stat_only(REAL_CONFIG)
    report_['real_config_sessions'] = report.bracket_summary(report_['real_config_before'],
                                                             report_['real_config_after'], BRACKETS)
    report_['cleanup'] = dict(probe_containers_left=leftovers(),
                              reservation_file_left=(capacity.Ledger.default().reservations/f'{res.id}.json').exists())
    report_['wall_s'] = round(time.monotonic() - t0, 1)
    return report_


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', type=Path)
    ap.add_argument('--summary', type=Path)
    ap.add_argument('--only', action='append', default=[], help='task key (nodebb, element, ansible, python-src, ...)')
    ap.add_argument('--tasks-root', action='append', type=Path, default=[],
                    help='directory of Harbor task dirs, read only (default: evals/suite/v2/tasks and the mt5461 cache)')
    ap.add_argument('--grade-all', action='store_true', help='grade every provider patch even when byte-identical')
    a = ap.parse_args()
    logging.basicConfig(level=logging.WARNING)
    with contextlib.ExitStack() as stack:
        out = a.out or Path(stack.enter_context(tempfile.TemporaryDirectory(prefix='mt5497-')))
        out.mkdir(parents=True, exist_ok=True)
        full = asyncio.run(main(out, a.only, a.grade_all, a.tasks_root or TASK_ROOTS))
        (out/'report.json').write_text(json.dumps(full, indent=1, default=str))
        summary = report.summarize(full)
        text = report.dump(summary)
        if a.summary:
            a.summary.write_text(text)
        print(text)
        sys.exit(1 if summary['failures'] else 0)
