"""Harbor agents for the generic runner. Loaded by import path from a Harbor job config.

* GenericAgent (agent phase, verification disabled): discovers the workspace, snapshots the starting tree, runs one
  route, extracts the tree diff and checks that it reverts and re-applies.
    route=claude|codex  the signed-in Mac CLI, offline against a scripted model, reaching the task ONLY through the
                        `task` MCP server and the bridge. The CLI gets the task's own instruction.md.
    route=oracle        Harbor's own OracleAgent (the task's solution script) in the agent-phase container. This is
                        the reference control for extraction and replay; it never runs in a CLI trial.
    route=none          nothing (an unchanged control for extraction).
* ReplayAgent (grading phase, verification enabled): applies a host patch in a FRESH environment of the same task,
  then Harbor's original verifier grades it. A patch that does not apply raises, so the trial errors instead of
  being scored.

No repository profile, toolchain table, test command or task name is consulted anywhere here.
"""
from __future__ import annotations
import asyncio, json, time
from pathlib import Path
from harbor.agents.base import BaseAgent
from harbor.agents.oracle import OracleAgent
from harbor.models.trial.paths import TrialPaths
from feasibility.generic import workspace as W
from feasibility.generic import clis
from feasibility.generic.bridge import Bridge
from feasibility.generic.models import AnthropicServer, ResponsesServer, Script

PROBE_FILE = 'MT5494_GENERIC_PROBE.txt'
PROMPT_SUFFIX = ('\n\nYour working directory on this machine is empty. The task workspace is in a separate container; '
                 'use the task_exec, task_read_file and task_write_file tools to inspect and change it.')


def pick(tools: list, suffix: str) -> str:
    for t in tools:
        if t and (t == suffix or t.endswith('/' + suffix) or t.endswith('__' + suffix)):
            return t
    raise LookupError(f'{suffix} was not advertised')


def scripted_steps(provider: str) -> list:
    """The model's turns. They exercise discovery, a reversible remote write, a read-back and a remote check. None
    of them knows the task: the paths are relative to whatever workdir the bridge discovered."""
    pre = []
    if provider == 'claude':  # Claude defers MCP tools behind ToolSearch; a real model loads them first
        pre = [lambda o, t: ('ToolSearch', {'query': 'select:mcp__task__task_exec,mcp__task__task_read_file,'
                                                     'mcp__task__task_write_file', 'max_results': 5})]
    return [*pre,
            lambda o, t: (pick(t, 'task_exec'), {'command': 'pwd; ls -A | head -40'}),
            lambda o, t: (pick(t, 'task_write_file'), {'path': PROBE_FILE,
                                                        'content': 'mt5494 scripted, reversible probe edit\n'}),
            lambda o, t: (pick(t, 'task_read_file'), {'path': PROBE_FILE}),
            lambda o, t: (pick(t, 'task_exec'), {'command': 'git status --porcelain 2>&1 | head -20 || ls -A'})]


class GenericAgent(BaseAgent):
    def __init__(self, *args, route: str = 'none', task_dir: str | None = None, **kwargs):
        super().__init__(*args, **kwargs)
        self.route, self.task_dir = route, task_dir

    @staticmethod
    def name() -> str:
        return 'mt5494-generic'

    def version(self) -> str:
        return '0.1.0'

    async def setup(self, environment) -> None:
        return

    async def run(self, instruction, environment, context) -> None:
        out = Path(self.logs_dir)
        out.mkdir(parents=True, exist_ok=True)
        rec: dict = dict(route=self.route, started=time.time())
        try:
            ws = await W.discover(environment, getattr(environment.task_env_config, 'workdir', None))
            rec['workspace'] = ws.as_dict()
            if ws.mode == 'no-git':
                raise RuntimeError('blocked: the task image has no git, so the generic tree diff cannot run')
            if ws.mode == 'snapshot' and ws.root.rstrip('/') == '':
                raise RuntimeError('blocked: no repository and the working directory is /, so there is no bounded '
                                   'tree to snapshot; the task must declare a workdir')
            t0 = time.monotonic()
            base = await W.tree(environment, ws)
            rec['baseline_s'] = round(time.monotonic() - t0, 1)
            if self.route == 'oracle':
                oracle = OracleAgent(logs_dir=out/'oracle', task_dir=Path(self.task_dir),
                                     trial_paths=TrialPaths(out.parent))
                await oracle.setup(environment)
                await oracle.run(instruction, environment, context)
            elif self.route in ('claude', 'codex'):
                rec['cli'] = await self._cli(instruction, environment, ws, out)
            rec['extract'] = await W.extract(environment, ws, base, out/'submission.patch')
            rec['reversible'] = await W.reversible(environment, ws, rec['extract'])
        except Exception as exc:
            rec['error'] = f'{type(exc).__name__}: {exc}'[:600]
            raise
        finally:
            rec['wall_s'] = round(time.time() - rec['started'], 1)
            (out/'generic.json').write_text(json.dumps(rec, indent=1, default=str))

    async def _cli(self, instruction: str, environment, ws: W.Workspace, out: Path) -> dict:
        provider = self.route
        script = Script(scripted_steps(provider), final_text='Stopping: scripted probe complete.')
        Server = AnthropicServer if provider == 'claude' else ResponsesServer
        loop = asyncio.get_running_loop()
        with Bridge(environment, ws, loop, out/'bridge.jsonl') as bridge, Server(script) as model:
            env = clis.mcp_env(f'http://127.0.0.1:{bridge.port}', bridge.token)
            r = await clis.run_cli(provider, out/f'{provider}-run', model.port, bridge.port, env,
                                   instruction + PROMPT_SUFFIX)
            calls = list(bridge.calls)
            advertised = sorted(model.advertised())
        return dict(exit_code=r['exit_code'], timed_out=r['timed_out'], wall_s=r['wall_s'],
                    model_requests=len(model.requests), script_errors=script.errors,
                    tools=clis.tool_calls(provider, r['events']),
                    task_tools_advertised=[t for t in advertised if 'task_' in (t or '')],
                    bridge_calls=[dict(op=c['op'], ok=c['ok'], exit_code=c.get('exit_code'),
                                       refused=c.get('refused')) for c in calls],
                    host_work_files=r['host_work_files'], stderr_tail=r['stderr_tail'][-300:])


class ReplayAgent(BaseAgent):
    def __init__(self, *args, patch: str = '', **kwargs):
        super().__init__(*args, **kwargs)
        self.patch = patch

    @staticmethod
    def name() -> str:
        return 'mt5494-replay'

    def version(self) -> str:
        return '0.1.0'

    async def setup(self, environment) -> None:
        return

    async def run(self, instruction, environment, context) -> None:
        out = Path(self.logs_dir)
        out.mkdir(parents=True, exist_ok=True)
        rec: dict = dict(patch=Path(self.patch).name)
        try:
            ws = await W.discover(environment, getattr(environment.task_env_config, 'workdir', None))
            rec['workspace'] = ws.as_dict()
            rec['replay'] = await W.replay(environment, ws, Path(self.patch))
            if not rec['replay']['applied']:
                raise RuntimeError(f"patch did not apply: {rec['replay'].get('detail')}")
        finally:
            (out/'replay.json').write_text(json.dumps(rec, indent=1))
