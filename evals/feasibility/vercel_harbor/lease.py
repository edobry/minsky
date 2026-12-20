"""Docker lease for the mt#5496 probe: the shared probe lock plus one capacity reservation, held while a child runs.

The probe itself is Bun (the Vercel adapters are JavaScript), but the repository's Docker accounting lives in
Python (agent/capacity.py). This wrapper does exactly what feasibility/placement/docker_env.py does for its own
containers, then runs the given command and releases everything when it exits:

1. refuse when the disk has less than MIN_FREE_GIB free;
2. take ~/.local/share/minsky-eval-runs/architecture-probes.lock exclusively (the lock the placement,
   OpenSandbox and Vercel probes share). HARD-51 jobs hold their own locks and keep priority through
   capacity admission, which waits rather than overcommits;
3. when --pull is given, also take hard51-tools.lock, always AFTER the probe lock (never the reverse);
4. reserve CONTAINERS * MEMORY_MB through capacity.reserve, labelled for this probe.

The child receives MT5496_RESERVATION (to label its containers) and MT5496_MEMORY_MB. Usage, from evals/:

    uv run --locked --offline python -m feasibility.vercel_harbor.lease --containers 2 -- bun probe.ts ...
"""
from __future__ import annotations
import argparse, contextlib, fcntl, os, shutil, subprocess as sp, sys
from pathlib import Path
from agent import capacity

RUNS = Path.home()/'.local/share/minsky-eval-runs'
PROBE_LOCK = RUNS/'architecture-probes.lock'
TOOLS_LOCK = RUNS/'hard51-tools.lock'
MEMORY_MB = 1536
MIN_FREE_GIB = 12
LABEL = 'mt5496-vercel-harbor'


@contextlib.contextmanager
def flock(path: Path):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, 'a') as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(f, fcntl.LOCK_UN)


def free_gib(path: str = '/') -> float:
    return shutil.disk_usage(path).free/2**30


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument('--containers', type=int, default=1)
    ap.add_argument('--memory-mb', type=int, default=MEMORY_MB)
    ap.add_argument('--wait', type=int, default=900)
    ap.add_argument('--pull', action='store_true', help='also hold hard51-tools.lock (any pull or build)')
    ap.add_argument('cmd', nargs=argparse.REMAINDER)
    a = ap.parse_args(argv)
    cmd = a.cmd[1:] if a.cmd[:1] == ['--'] else a.cmd
    if not cmd:
        ap.error('no command')
    if (gib := free_gib()) < MIN_FREE_GIB:
        print(f'lease: only {gib:.1f} GiB free; this probe keeps at least {MIN_FREE_GIB} GiB', file=sys.stderr)
        return 3
    with contextlib.ExitStack() as stack:
        stack.enter_context(flock(PROBE_LOCK))
        if a.pull:
            stack.enter_context(flock(TOOLS_LOCK))
        res = stack.enter_context(capacity.reserve(capacity.fixed(a.containers*a.memory_mb), kind='probe',
                                                   label=LABEL, wait_s=a.wait))
        env = {**os.environ, 'MT5496_RESERVATION': res.id, 'MT5496_MEMORY_MB': str(a.memory_mb),
               'MT5496_RESERVATION_LABEL': capacity.RESERVATION_LABEL}
        return sp.run(cmd, env=env, pass_fds=capacity.inherited_fds(res)).returncode


if __name__ == '__main__':
    sys.exit(main())
