"""What Harbor's own installed claude-code and codex agents would do inside an OpenSandbox sandbox.

The real Harbor 0.29.0 agent classes run install() and run() against the real OpenSandboxEnvironment, whose SDK
sandbox handle is replaced by a recorder: every command and its env is captured and answered with exit 0. No
command runs anywhere. This measures what the agents SEND (commands, hosts named, where the credential goes),
not what the commands would do. A synthetic provider key is used.
"""
from __future__ import annotations
from types import SimpleNamespace
import asyncio, re, tempfile
from pathlib import Path

from harbor.agents.installed.claude_code import ClaudeCode
from harbor.agents.installed.codex import Codex
from harbor.models.agent.context import AgentContext

from .common import MEASURED, evidence, synthetic
from .wire import harbor_environment


class _Recorder:
    def __init__(self):
        self.calls: list[dict] = []
        self.commands, self.files = self, self

    async def run(self, command, opts=None):
        self.calls.append(dict(command=command, envs=dict(getattr(opts, 'envs', None) or {}),
                               uid=getattr(opts, 'uid', None)))
        # Codex asks for the runtime uid/gid; answer as an unprivileged user.
        out = '\nCODEX_RUNTIME_ID 1000 1000\n' if 'CODEX_RUNTIME_ID' in command else ''
        logs = SimpleNamespace(stdout=[SimpleNamespace(text=out)] if out else [], stderr=[])
        return SimpleNamespace(exit_code=0, error=None, logs=logs)

    async def write_files(self, entries):
        self.calls.append(dict(upload=[e.path for e in entries]))

    async def create_directories(self, entries):
        pass


AGENTS = (('claude-code', ClaudeCode, 'ANTHROPIC_API_KEY', 'anthropic/claude-sonnet-4-5'),
          ('codex', Codex, 'OPENAI_API_KEY', 'openai/gpt-5'))


def record(name, cls, key_var, model) -> dict:
    token = synthetic(name)
    env, root = harbor_environment('127.0.0.1:1', 'unused')
    rec = _Recorder()
    env._sandbox = rec
    logs = Path(tempfile.mkdtemp(dir=root)); errors = {}
    agent = cls(logs_dir=logs, model_name=model, extra_env={key_var: token})
    for step in ('install', 'run'):
        try:
            if step == 'install':
                asyncio.run(agent.install(env))
            else:
                asyncio.run(agent.run('Fix the failing test.', env, AgentContext()))
        except Exception as e:  # noqa: BLE001 - recorded, not hidden
            errors[step] = f'{type(e).__name__}: {str(e)[:200]}'
    cmds = [c for c in rec.calls if 'command' in c]
    hosts = sorted({h for c in cmds for h in re.findall(r'https?://([^/\s"\'$]+)', c['command'])})
    in_env = sorted({k for c in cmds for k, v in c['envs'].items() if token in v})
    in_cmd = sum(token in c['command'] for c in cmds)
    writes_secret_file = any(re.search(r'auth\.json|credentials', c['command']) and key_var in c['command']
                             for c in cmds)
    text = '\n'.join(c['command'] for c in cmds)
    implicit = sorted(label for pattern, label in (
        (r'npm install', 'npm registry (npm install)'), (r'apt-get install|apk add', 'distro package mirror'),
        (r'bootstrap\.sh \| bash', 'hosts chosen by the downloaded installer')) if re.search(pattern, text))
    return evidence(MEASURED, commands=len(cmds), root_commands=sum(c['uid'] == 0 for c in cmds),
                    install_hosts=hosts, implicit_install_egress=implicit, credential_env_vars=in_env,
                    credential_in_command_text=in_cmd,
                    writes_credential_file=writes_secret_file,
                    bypass_flags=sorted({f for c in cmds for f in re.findall(
                        r'--dangerously[\w-]+|--permission-mode[= ]\w+|bypassPermissions', c['command'])}),
                    errors=errors)


def run() -> dict:
    return {name: record(name, cls, key, model) for name, cls, key, model in AGENTS}
