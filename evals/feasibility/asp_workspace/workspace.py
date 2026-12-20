"""A disposable task workspace on a cached image, with every command in its own process group.

Extends `placement.docker_env.TaskContainer` (the three operations the vendored ASP backend calls) with:

* the task's own image and workdir, and a memory limit sized per container instead of one constant;
* process-group tracking: each command runs under `setsid --wait` and records its group id in
  `/tmp/.asp-pg/`; `kill_groups()` signals every recorded group, then counts what is left. Cancelling the
  client alone leaves the command running in the container. An image without `setsid` refuses every tracked
  command (exit 125) instead of running it untracked;
* `--pull never` always: a missing image is reported, never fetched (fetching needs hard51-tools.lock).

Containers carry no network, no mounts, no capabilities and `no-new-privileges`, and are removed on exit.
"""
from __future__ import annotations
import asyncio, contextlib, shutil, subprocess as sp, uuid
from harbor.environments.base import ExecResult
from agent import capacity
from feasibility.placement.docker_env import TaskContainer, TaskEnvConfig, probe_lock, _docker
from feasibility.asp_workspace.edge import BASELINE, BASE_COMMIT

BASE_DIR = BASE_COMMIT.rsplit('/', 1)[0]

PROBE_LABEL = 'minsky.probe=mt5497-asp-workspace'
MIN_FREE_GIB = 12
PG_DIR = '/tmp/.asp-pg'
# Runs the backend's command string under its own session/process group and records the group id. The command
# arrives through the environment, so no quoting of user text into this wrapper is needed.
WRAP = ('mkdir -p ' + PG_DIR + ' 2>/dev/null; if command -v setsid >/dev/null 2>&1; then '
        'exec setsid --wait sh -c \'echo $$ > ' + PG_DIR + '/$$; eval "$ASP_CMD"; rc=$?; rm -f ' + PG_DIR + '/$$; '
        'exit $rc\'; else echo "setsid unavailable: refusing a command that revocation could not track" >&2; '
        'exit 125; fi')


@contextlib.contextmanager
def docker_budget(mb: int, label: str, wait_s: int = 900):
    """Disk floor, the shared architecture-probes lock, then one capacity reservation of MB (agent/capacity.py)."""
    free = shutil.disk_usage('/').free/2**30
    if free < MIN_FREE_GIB:
        raise RuntimeError(f'only {free:.1f} GiB free; this probe keeps at least {MIN_FREE_GIB} GiB')
    with probe_lock():
        with capacity.reserve(capacity.fixed(mb), kind='probe', label=label, wait_s=wait_s) as res:
            yield res


class Workspace(TaskContainer):
    def __init__(self, image: str, reservation_id: str, workdir: str, memory_mb: int, track_groups: bool = True):
        super().__init__(image, reservation_id, workdir, name=f'mt5497-ws-{uuid.uuid4().hex[:10]}')
        self.memory_mb, self.track_groups = memory_mb, track_groups
        self.baseline: str | None = None  # 'git' or 'snapshot', set by ensure_baseline()

    def __enter__(self):
        # --init: PID 1 reaps orphans. Without it, killed task processes stay zombies under `sleep infinity`.
        _docker('run', '-d', '--init', '--pull', 'never', '--name', self.name, '--network', 'none', '--memory',
                f'{self.memory_mb}m', '--pids-limit', '512', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
                '--label', PROBE_LABEL, '--label', f'{capacity.RESERVATION_LABEL}={self.reservation_id}',
                '--workdir', self.task_env_config.workdir, '--entrypoint', 'sleep', self.image, 'infinity', timeout=180)
        return self

    async def exec(self, command: str, cwd: str | None = None, env: dict | None = None, timeout_sec: int | None = None,
                   user: str | int | None = None) -> ExecResult:
        if not self.track_groups:
            return await super().exec(command, cwd=cwd, env=env, timeout_sec=timeout_sec, user=user)
        return await super().exec(WRAP, cwd=cwd, env={**(env or {}), 'ASP_CMD': command}, timeout_sec=timeout_sec,
                                  user=user)

    async def ensure_baseline(self) -> str:
        """'git' when the workspace is a git checkout; otherwise snapshot it so ws_patch can diff against it."""
        wd = self.task_env_config.workdir
        r = await self.raw(f'cd {wd} && if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then mkdir -p {BASE_DIR} && '
                           f'git rev-parse HEAD > {BASE_COMMIT} && echo git; else '
                           f'rm -rf {BASELINE} && mkdir -p {BASELINE.rsplit("/", 1)[0]} && cp -a {wd} {BASELINE} '
                           f'&& echo snapshot; fi')
        return r.stdout.strip() or f'failed: {r.stderr.strip()[:120]}'

    async def raw(self, command: str, timeout_sec: int = 120) -> ExecResult:
        """A harness-side command that is NOT tracked (kill and inspection must not record themselves)."""
        return await TaskContainer.exec(self, command, timeout_sec=timeout_sec)

    async def kill_groups(self, grace_s: float = 1.0) -> dict:
        """TERM every recorded group, then KILL, then count processes still in those groups."""
        listing = f'cat {PG_DIR}/* 2>/dev/null | sort -u | tr "\\n" " "'
        groups = (await self.raw(listing)).stdout.split()
        if groups:
            # `kill -SIG -PGID`: dash (Debian's sh) rejects the `--` form with "Illegal number" (measured), and these
            # images ship no /bin/kill.
            await self.raw(' '.join(f'kill -TERM -{g} 2>/dev/null;' for g in groups) + ' true')
            await asyncio.sleep(grace_s)
            await self.raw(' '.join(f'kill -KILL -{g} 2>/dev/null;' for g in groups) + ' true')
            await asyncio.sleep(0.3)
        left = await self.count_in_groups(groups)
        await self.raw(f'rm -f {PG_DIR}/*')
        return dict(groups=len(groups), processes_left=left)

    async def count_in_groups(self, groups: list) -> int:
        if not groups:
            return 0
        # After the parenthesised comm (which can hold spaces): field 1 is the state, field 3 the process group.
        # Zombies (state Z) have already exited and are not counted.
        script = ('n=0; for s in /proc/[0-9]*/stat; do set -- $(sed "s/.*) //" "$s" 2>/dev/null); '
                  '[ "$1" = Z ] && continue; case " ' + ' '.join(groups) + ' " in *" $3 "*) n=$((n+1));; esac; '
                  'done; echo $n')
        out = (await self.raw(script)).stdout.strip()
        return int(out or 0)

    async def count_cmdline(self, pattern: str) -> int:
        """Live processes whose argv matches the extended regex PATTERN. Write it so it cannot match itself, e.g.
        `slee[p] 297`: the bracket keeps this script's own argv from matching. Unanchored on purpose: under
        emulation (amd64 images on an arm64 host) argv can carry the emulator's path first."""
        script = ("for p in /proc/[0-9]*; do grep -q '^State:.*Z' $p/status 2>/dev/null && continue; "
                  "tr '\\0' ' ' < $p/cmdline 2>/dev/null; echo; done | grep -c -E "
                  f"'{pattern}' || true")
        return int((await self.raw(script)).stdout.strip() or 0)


def leftovers() -> list[str]:
    r = sp.run(['docker', 'ps', '-aq', '--filter', f'label={PROBE_LABEL}'], capture_output=True, text=True, timeout=60)
    return r.stdout.split()


__all__ = ['Workspace', 'TaskEnvConfig', 'docker_budget', 'leftovers', 'PROBE_LABEL']
