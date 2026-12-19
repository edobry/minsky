"""A disposable Linux task container that satisfies the slice of Harbor's BaseEnvironment the ASP backend uses.

The vendored backend calls exactly three things on its environment: `task_env_config.workdir`, `exec(...)` and
`upload_file(...)` (asp_ref/backend.py). This class provides those over `docker exec` / `docker cp`; it is NOT a
Harbor DockerEnvironment and starts no compose project.

Every container is: started from a LOCAL image (`--pull never`), `--network none`, no mounts, no added
capabilities, `--security-opt no-new-privileges`, memory- and pid-limited, labelled with this probe's Docker capacity
reservation (agent/capacity.py) and removed on exit. Docker work runs under an exclusive flock on
~/.local/share/minsky-eval-runs/architecture-probes.lock, the lock the placement/OpenSandbox/Vercel probes share.
"""
from __future__ import annotations
import asyncio, contextlib, fcntl, os, shutil, subprocess as sp, uuid
from dataclasses import dataclass
from pathlib import Path
from harbor.environments.base import ExecResult
from agent import capacity

LOCK = Path.home()/'.local/share/minsky-eval-runs/architecture-probes.lock'
MEMORY_MB = 256
MIN_FREE_GIB = 12
PROBE_LABEL = 'minsky.probe=mt5489-placement'


@dataclass
class TaskEnvConfig:
    workdir: str = '/app'


@contextlib.contextmanager
def probe_lock(path: Path = LOCK):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, 'a') as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(f, fcntl.LOCK_UN)


@contextlib.contextmanager
def docker_budget(containers: int, label: str, wait_s: int = 600):
    """The lock plus one capacity reservation sized for CONTAINERS concurrent task containers."""
    free = shutil.disk_usage('/').free/2**30
    if free < MIN_FREE_GIB:
        raise RuntimeError(f'only {free:.1f} GiB free; this probe keeps at least {MIN_FREE_GIB} GiB')
    with probe_lock():
        with capacity.reserve(capacity.fixed(containers*MEMORY_MB), kind='probe', label=label, wait_s=wait_s) as res:
            yield res


def _docker(*args, timeout=120, check=True, input=None):
    r = sp.run(['docker', *args], capture_output=True, timeout=timeout, input=input)
    if check and r.returncode:
        raise RuntimeError(f"docker {args[0]} failed: {r.stderr.decode(errors='replace')[:400]}")
    return r


class TaskContainer:
    """One task container. Use as a context manager; the container is removed on exit, even on error."""

    def __init__(self, image: str, reservation_id: str, workdir: str = '/app', name: str | None = None):
        self.image, self.reservation_id = image, reservation_id
        self.task_env_config = TaskEnvConfig(workdir)
        self.name = name or f'mt5489-task-{uuid.uuid4().hex[:10]}'

    def __enter__(self):
        _docker('run', '-d', '--pull', 'never', '--name', self.name, '--network', 'none', '--memory', f'{MEMORY_MB}m',
                '--pids-limit', '256', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
                '--label', PROBE_LABEL, '--label', f'{capacity.RESERVATION_LABEL}={self.reservation_id}',
                '--workdir', '/', '--entrypoint', 'sleep', self.image, 'infinity')
        try:
            _docker('exec', self.name, 'mkdir', '-p', self.task_env_config.workdir)
        except BaseException:
            # __exit__ never runs when __enter__ raises: remove the started container here, or it outlives the
            # capacity reservation that admitted it.
            _docker('rm', '-f', self.name, check=False)
            raise
        return self

    def __exit__(self, *exc):
        _docker('rm', '-f', self.name, check=False)

    def exists(self) -> bool:
        return _docker('ps', '-aq', '--filter', f'name=^{self.name}$', check=False).stdout.strip() != b''

    # The three operations the ASP backend uses.
    async def exec(self, command: str, cwd: str | None = None, env: dict | None = None, timeout_sec: int | None = None,
                   user: str | int | None = None) -> ExecResult:
        args = ['docker', 'exec', '-i', '-w', cwd or self.task_env_config.workdir]
        for k, v in (env or {}).items():
            args += ['-e', f'{k}={v}']
        if user is not None:
            args += ['-u', str(user)]
        args += [self.name, 'sh', '-c', command]
        proc = await asyncio.create_subprocess_exec(*args, stdin=sp.DEVNULL, stdout=sp.PIPE, stderr=sp.PIPE)
        try:
            out, err = await asyncio.wait_for(proc.communicate(), timeout=timeout_sec)
        except TimeoutError:
            proc.kill()
            await proc.wait()
            return ExecResult(stdout='', stderr='timed out', return_code=124)
        return ExecResult(stdout=out.decode(errors='replace'), stderr=err.decode(errors='replace'),
                          return_code=proc.returncode)

    # Uploads stream through `docker exec -i` so the container's root CREATES the files. `docker cp` would keep the
    # Mac uid, and root without CAP_DAC_OVERRIDE (dropped above) then cannot overwrite them (measured: EACCES).
    async def upload_file(self, source_path, target_path: str) -> None:
        data = Path(source_path).read_bytes()
        await asyncio.to_thread(_docker, 'exec', '-i', self.name, 'sh', '-c', 'cat > "$1"', 'sh', target_path,
                                input=data)

    async def upload_dir(self, source_dir, target_dir: str) -> None:
        tar = sp.run(['/usr/bin/tar', '-c', '--no-xattrs', '--no-mac-metadata', '-C', str(source_dir), '.'],
                     capture_output=True, check=True, timeout=60, env={'COPYFILE_DISABLE': '1'}).stdout
        await asyncio.to_thread(_docker, 'exec', '-i', self.name, 'sh', '-c',
                                'mkdir -p "$1" && tar -x --no-same-owner --no-same-permissions -C "$1"', 'sh',
                                target_dir, input=tar)

    async def download_dir(self, source_dir: str, target_dir) -> None:
        Path(target_dir).mkdir(parents=True, exist_ok=True)
        await asyncio.to_thread(_docker, 'cp', f'{self.name}:{source_dir}/.', str(target_dir))

    def memory_mib(self) -> float | None:
        r = _docker('stats', '--no-stream', '--format', '{{.MemUsage}}', self.name, check=False)
        text = r.stdout.decode().split('/')[0].strip()
        return round(capacity.mib(text), 1) if text else None


def leftovers() -> list[str]:
    """Containers this probe started that still exist (cleanup evidence; expected empty)."""
    r = _docker('ps', '-aq', '--filter', f'label={PROBE_LABEL}', check=False)
    return r.stdout.decode().split()
