"""Stock vs Minsky hook dispatch for REMOTE edits, both CLIs, offline (mt#5494).

    uv run --locked --offline python -m feasibility.generic.hooks_probe --out DIR [--summary PATH]

Question: when the agent edits the task through the generic `task` MCP server (the file lives in the task's
environment, not on the host), which of the Minsky arm's native hooks does each CLI dispatch?

Per provider, two arms run the same scripted session (exec, write, read, exec through the bridge) against a
disposable local git repository standing in for the task environment:

  stock   no hook configuration at all (isolated HOME, empty working directory).
  minsky  the real hook manifests this checkout ships (.claude/settings.json for Claude Code,
          agent/codex-hooks.json for Codex), every event and matcher unchanged; each command is replaced by
          hook_recorder.py, which logs the dispatch and exits 0.

Replacing the commands is deliberate and is the boundary of this check: it measures which hooks the CLI
DISPATCHES for a remote edit, from two independent channels (the recorder log and, for Claude, the CLI's own
--include-hook-events stream). It does not run the hook scripts themselves; what they would do with a remote
path is answered by reading them, and README.md records that separately.

Controls: the stock arm must dispatch nothing; in the Minsky arm session-lifecycle hooks must fire, and any
`mcp__.*` matcher must fire for the MCP calls, which shows the recorder can see an MCP dispatch. No model,
no network: the scripted loopback model from models.py drives both CLIs.
"""
from __future__ import annotations
import argparse, asyncio, json, os, re, shlex, shutil, subprocess as sp, sys, tempfile, time
from pathlib import Path
from types import SimpleNamespace
from feasibility.generic import clis, models, workspace as W
from feasibility.generic.agents import PROBE_FILE, PROMPT_SUFFIX, scripted_steps
from feasibility.generic.bridge import Bridge
from feasibility.generic.summary import route_checks

HERE = Path(__file__).resolve().parent
EVALS = HERE.parents[1]
ROOT = EVALS.parent
MANIFEST = {'claude': ROOT/'.claude/settings.json', 'codex': EVALS/'agent/codex-hooks.json'}
EDIT_HOOK = 'typecheck-on-edit.ts'


class LocalEnv:
    """The three Harbor environment calls the runner uses, over a host directory standing in for a task.

    Every command runs under its own sandbox-exec profile, the same one the CLIs get but with NO permitted network
    endpoint: no egress at all, no reads of the real Claude/Codex homes or keychains, writes only inside the
    fixture and the temp dirs. The environment is rebuilt from scratch (PATH, an empty HOME, no system or global
    git config), so nothing from the host process's environment, credentials included, reaches the shell."""
    def __init__(self, cwd: Path):
        self.cwd, self.task_env_config = cwd, SimpleNamespace(workdir=None)
        self.home = Path(tempfile.mkdtemp(prefix='mt5494-fixture-home-'))  # outside the fixture, empty

    def environ(self) -> dict:
        return dict(PATH='/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin', HOME=str(self.home), LANG='C',
                    GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null')

    async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
        profile = clis.sandbox_profile(self.cwd, [])
        p = await asyncio.create_subprocess_exec('/usr/bin/sandbox-exec', '-p', profile, '/bin/sh', '-c', command,
                                                 cwd=cwd or self.cwd, env=self.environ(),
                                                 stdout=sp.PIPE, stderr=sp.PIPE)
        out, err = await asyncio.wait_for(p.communicate(), timeout=timeout_sec or 120)
        return SimpleNamespace(stdout=out.decode(errors='replace'), stderr=err.decode(errors='replace'),
                               return_code=p.returncode)

    def contained(self, path) -> str:
        """The fixture-side path of a transfer, resolved with every symlink followed. It must land inside the fixture
        or the runner's scratch directory; anything else (a symlink out, `..`, an absolute host path) is refused."""
        from feasibility.generic.workspace import SCRATCH
        p = Path(path) if Path(path).is_absolute() else self.cwd/path
        real = Path(os.path.realpath(p))
        roots = [Path(os.path.realpath(self.cwd)), Path(os.path.realpath(SCRATCH))]
        if not any(real == r or real.is_relative_to(r) for r in roots):
            raise PermissionError(f'transfer outside the fixture refused: {path}')
        return str(real)

    async def _sandboxed(self, command: str, stdin: bytes | None = None) -> bytes:
        profile = clis.sandbox_profile(self.cwd, [])
        p = await asyncio.create_subprocess_exec('/usr/bin/sandbox-exec', '-p', profile, '/bin/sh', '-c', command,
                                                 cwd=self.cwd, env=self.environ(),
                                                 stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE)
        out, err = await asyncio.wait_for(p.communicate(stdin), timeout=120)
        if p.returncode:
            raise OSError(f'sandboxed transfer failed ({p.returncode}): {err.decode(errors="replace")[-300:]}')
        return out

    async def upload_file(self, source_path, target_path):
        """Write the fixture side from inside the sandbox; the host side is the runner's own file."""
        target = self.contained(target_path)
        q = shlex.quote(target)
        await self._sandboxed(f'mkdir -p "$(dirname {q})" && cat > {q}', Path(source_path).read_bytes())
        self.contained(target_path)  # re-check: nothing swapped in a symlink while the write ran

    async def download_file(self, source_path, target_path):
        """Read the fixture side from inside the sandbox, after the containment check."""
        data = await self._sandboxed(f'cat {shlex.quote(self.contained(source_path))}')
        Path(target_path).write_bytes(data)


def recorded(manifest: dict, log: Path) -> dict:
    """The manifest with every command swapped for the recorder; events, matchers and order unchanged."""
    m = json.loads(json.dumps(manifest))
    for event, groups in m.get('hooks', {}).items():
        for g in groups:
            for h in g.get('hooks', []):
                script = Path(shlex.split(h['command'])[-1]).name if h.get('command') else '?'
                h['command'] = shlex.join([clis.PY, str(HERE/'hook_recorder.py'), str(log), event, script])
    return {'hooks': m['hooks']}


def matching(manifest: dict, event: str, tool: str) -> list[str]:
    """Scripts whose matcher selects TOOL for EVENT, by the CLIs' documented rule (regex, full-name match)."""
    out = []
    for g in manifest.get('hooks', {}).get(event, []):
        m = g.get('matcher') or '*'
        if m == '*' or re.fullmatch(m, tool):
            out += [Path(shlex.split(h['command'])[-1]).name for h in g.get('hooks', [])]
    return out


async def run_arm(provider: str, arm: str, out: Path) -> dict:
    d = out/f'{provider}-{arm}'
    shutil.rmtree(d, ignore_errors=True)
    d.mkdir(parents=True)
    repo = d/'task-env'
    repo.mkdir()
    (repo/'README.md').write_text('fixture\n')
    env = LocalEnv(repo)
    # Fixture setup runs inside the same sandbox and empty environment as every later command: no host git config,
    # hooks or filters, no network. Each step must succeed.
    for cmd in ('git init -q', 'git add -A', 'git -c user.email=t@e -c user.name=t commit -qm base'):
        r = await env.exec(cmd)
        if r.return_code:
            raise RuntimeError(f'fixture setup failed: {cmd}: {r.stderr[-300:]}')
    log = d/'cli'/'hooks.jsonl'  # inside the CLI sandbox's writable root, wherever --out points
    log.parent.mkdir(parents=True, exist_ok=True)
    manifest = json.loads(MANIFEST[provider].read_text())
    config = recorded(manifest, log) if arm == 'minsky' else None
    ws = await W.discover(env)
    loop = asyncio.get_running_loop()
    script = models.Script(scripted_steps(provider))
    server = models.AnthropicServer(script) if provider == 'claude' else models.ResponsesServer(script)
    with server as model, Bridge(env, ws, loop, d/'bridge.jsonl') as bridge:
        r = await clis.run_cli(provider, d/'cli', model.port, bridge.port,
                               clis.mcp_env(f'http://127.0.0.1:{bridge.port}', bridge.token),
                               'Inspect the task.' + PROMPT_SUFFIX, config, timeout_s=300)
        calls = list(bridge.calls)
    dispatched = [json.loads(l) for l in log.read_text().splitlines()] if log.exists() else []
    tools = clis.tool_calls(provider, r['events'])
    write_tool = next((t['tool'] for t in tools if t['tool'] and t['tool'].endswith('task_write_file')), None)
    hook_tool = next((x['tool'] for x in dispatched if x.get('tool') and 'task_write_file' in x['tool']), None)
    on_write = sorted({x['script'] for x in dispatched if x.get('tool') and 'task_write_file' in x['tool']})
    events = sorted({x['event'] for x in dispatched})
    written = (repo/PROBE_FILE).exists()
    checks = route_checks(calls, tools)
    return dict(provider=provider, arm=arm, exit_code=r['exit_code'], timed_out=r['timed_out'], wall_s=r['wall_s'],
                script_errors=script.errors, tools=[(t['tool'], t['is_error']) for t in tools],
                bridge_calls=[dict(op=c.get('op'), ok=c.get('ok'), exit_code=c.get('exit_code')) for c in calls],
                route_ok=checks['route_ok'], tools_ok=checks['tools_ok'], remote_file_written=written,
                host_work_files=r['host_work_files'], hook_events_dispatched=events,
                dispatch_count=len(dispatched), tool_name_seen_by_hooks=hook_tool,
                scripts_dispatched_on_remote_write=on_write,
                edit_hook_on_remote_write=EDIT_HOOK in on_write,
                edit_hook_matcher_predicts=(EDIT_HOOK in matching(manifest, 'PostToolUse', hook_tool or write_tool or ''))
                if arm == 'minsky' else None,
                cli_stream_hook_events=len(clis.hook_stream_events(provider, r['events'])),
                stderr_tail=r['stderr_tail'][-300:] if r['exit_code'] else None)


def verdict(rows: list[dict]) -> dict:
    by = {(r['provider'], r['arm']): r for r in rows}
    v = {}
    for p in ('claude', 'codex'):
        s, m = by.get((p, 'stock')), by.get((p, 'minsky'))
        ok_runs = all(x and x['exit_code'] == 0 and not x['script_errors'] and x['remote_file_written']
                      and x['route_ok'] and x['tools_ok'] and x['host_work_files'] == [] for x in (s, m))
        v[p] = dict(both_arms_completed_remote_edit=ok_runs,
                    stock_dispatched_nothing=bool(s) and s['dispatch_count'] == 0,
                    minsky_lifecycle_hooks_fired=bool(m) and bool({'SessionStart', 'Stop'} & set(m['hook_events_dispatched'])),
                    minsky_any_hook_on_remote_write=bool(m) and bool(m['scripts_dispatched_on_remote_write']),
                    minsky_edit_hook_on_remote_write=bool(m) and m['edit_hook_on_remote_write'])
    return v


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', type=Path, default=Path(tempfile.mkdtemp(prefix='mt5494-hooks-')))
    ap.add_argument('--summary', type=Path)
    a = ap.parse_args(argv)
    a.out.mkdir(parents=True, exist_ok=True)
    rows = []
    for p in ('claude', 'codex'):
        for arm in ('stock', 'minsky'):
            rows.append(asyncio.run(run_arm(p, arm, a.out.resolve())))
    rep = dict(date=time.strftime('%Y-%m-%d'), versions=dict(claude=clis.version(clis.CLAUDE),
                                                             codex=clis.version(clis.CODEX)),
               manifests={p: str(m.relative_to(ROOT)) for p, m in MANIFEST.items()},
               arms=rows, verdict=verdict(rows))
    text = json.dumps(rep, indent=1, default=str) + '\n'
    (a.out/'hooks-report.json').write_text(text)
    if a.summary:
        a.summary.write_text(text)
    print(json.dumps(rep['verdict'], indent=1))
    return controls_status(rep['verdict'])


def controls_status(v: dict) -> int:
    """Non-zero when a control fails: an arm did not complete the remote edit, the stock arm dispatched anything,
    the Minsky arm dispatched no lifecycle hook, or (the positive control for tool events) no Minsky hook was
    dispatched on the remote write itself."""
    need = ('both_arms_completed_remote_edit', 'stock_dispatched_nothing', 'minsky_lifecycle_hooks_fired',
            'minsky_any_hook_on_remote_write')
    bad = [f'{p}:{k}' for p, x in v.items() for k in need if not x.get(k)]
    if bad:
        print(f'CONTROL FAILED: {bad}', file=sys.stderr)
    return 1 if bad else 0


if __name__ == '__main__':
    raise SystemExit(main())
