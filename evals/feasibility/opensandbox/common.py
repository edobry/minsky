"""Shared constants and guards for the mt#5488 OpenSandbox feasibility probe.

Evidence labels (every result in the report carries one):
  measured     the real component ran and produced the observation (real Harbor/SDK/server/CLI code).
  simulated    the observation comes from a stand-in for a component that did not run (named in `stand_in`).
  unsupported  the component refused, or has no way to express the requirement (the refusal is recorded).
  unverified   not exercised; the reason is recorded.
"""
from __future__ import annotations
from pathlib import Path
import contextlib, fcntl, os, secrets, shutil, time

MEASURED, SIMULATED, UNSUPPORTED, UNVERIFIED = 'measured', 'simulated', 'unsupported', 'unverified'
HERE = Path(__file__).resolve().parent
EVALS = HERE.parents[1]
CHECKOUT = HERE.parents[2]
HOME = Path.home().resolve()

# Exclusive lock shared by the architecture probes (mt#5486-mt#5489) for any Docker work.
PROBE_LOCK = HOME/'.local/share/minsky-eval-runs/architecture-probes.lock'
MIN_FREE_GIB = 12

# Pinned versions this probe was written against. probe.py reports the installed ones.
PINNED = {'harbor': '0.29.0', 'opensandbox': '1.3.1', 'opensandbox-server': '1.3.1'}
# The provider CLIs the findings were measured on. A different version may resolve features differently, so the
# probe withholds its recommendation unless the resolved CLIs report exactly these.
PROVIDER_PINS = {'claude-code': '2.1.353', 'codex': '0.179.0'}
EXECD_IMAGE = 'opensandbox/execd:release-1.3.0'
EGRESS_IMAGE = 'opensandbox/egress:release-1.3.0'


def synthetic(label: str) -> str:
    """A fresh synthetic secret. Never a real credential: a fixed prefix plus random hex."""
    return f'sk-synthetic-mt5488-{label}-{secrets.token_hex(8)}'


def evidence(label: str, /, **fields) -> dict:
    assert label in (MEASURED, SIMULATED, UNSUPPORTED, UNVERIFIED), label
    return {'evidence': label, **fields}


def free_gib(path: Path = HOME) -> float:
    return shutil.disk_usage(path).free / 2**30


@contextlib.contextmanager
def probe_lock(path: Path = PROBE_LOCK, wait_s: float = 0):
    """Exclusive fcntl lock for bounded Docker work, plus the disk floor. Retries a non-blocking flock until WAIT_S
    seconds have passed, then raises; raises at once on too little disk."""
    if free_gib() < MIN_FREE_GIB:
        raise RuntimeError(f'Only {free_gib():.1f} GiB free; the probe keeps at least {MIN_FREE_GIB} GiB')
    path.parent.mkdir(parents=True, exist_ok=True)
    deadline = time.monotonic() + max(wait_s, 0)
    with path.open('a') as f:
        while True:
            try:
                fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)  # never a blocking flock: the deadline must hold
                break
            except BlockingIOError as e:
                if time.monotonic() >= deadline:
                    raise RuntimeError(f'{path} is held by another probe (waited {wait_s}s)') from e
                time.sleep(min(0.5, max(deadline - time.monotonic(), 0.01)))
        try:
            yield
        finally:
            fcntl.flock(f, fcntl.LOCK_UN)


def cli_profile(work: Path) -> str:
    """sandbox-exec profile for running the signed-in provider CLIs against a disposable home.

    No network at all (provider traffic is denied, loopback included), no keychain lookups (the CLIs' auth
    stores on macOS), no reads of the real provider homes, and writes only under WORK and /dev."""
    real = ''.join(f' (subpath "{HOME/p}")' for p in ('.claude', '.codex', '.config', 'Library/Keychains',
                                                         'Library/Application Support/Claude'))
    return ('(version 1)(allow default)(deny network*)'
            '(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd")'
            ' (global-name "com.apple.security.agent"))'
            f'(deny file-read* (literal "{HOME}/.claude.json"){real})'
            f'(deny file-write* (require-not (require-any (subpath "{work}") (subpath "/dev")'
            ' (subpath "/private/var/folders") (subpath "/private/tmp"))))')


def clean_env(**extra) -> dict:
    """A minimal process environment: nothing credential-shaped is inherited from the host."""
    keep = {k: os.environ[k] for k in ('PATH', 'LANG', 'TMPDIR') if k in os.environ}
    return {**keep, **extra}
