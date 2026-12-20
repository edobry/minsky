"""Generic onboarding: turn a benchmark task directory into what the workspace needs, with no per-repo code.

Two layouts are read, and each reader is ONE-TIME adapter work (counted in the summary, not per task):

* `harbor`: a Harbor task dir (`task.toml` + `environment/` + `tests/` + `solution/`), the layout of the cached
  SWE-bench Pro tasks. Everything the workspace needs comes from `task.toml`: the image and the memory size. The
  workspace directory is read from the image's own `WorkingDir`, not configured.
* `fixture`: the mt#5471 fixtures (`repo/` + `grader/` + `fix.json`). They name no image, so running one needs a
  layout-level image entry. That entry is SETUP and is counted as such, not hidden in code.

The verifier (`tests/`, `grader/`) and any reference solution are returned only for the HARNESS's grading step.
Nothing here puts them in a dev container or in a CLI's context; the probe asserts that separately.

`Setup` is the ledger the task asks for. A manually chosen value or a task-specific workaround is setup; reading a
field the benchmark already publishes is not.
"""
from __future__ import annotations
import json, shutil, subprocess as sp, tempfile, tomllib
from dataclasses import dataclass, field
from pathlib import Path

# The one manual configuration the fixture layout needs: it ships no image name. Counted as setup per layout.
FIXTURE_IMAGES = {'python-src': 'python:3.13-slim-bookworm', 'node-package': 'oven/bun:1.2-slim'}
DEV_MEMORY_MB = 1024  # the dev container only runs file ops, git and a syntax check
FALLBACK_GRADE_MEMORY_MB = 1024


@dataclass
class Setup:
    """Per-task incremental setup. Zero everywhere is the target; any non-zero item is reported with its reason."""
    config_entries: list = field(default_factory=list)   # values the benchmark publishes and the reader consumed
    manual_entries: list = field(default_factory=list)   # values a person had to choose for this task or layout
    code_changes: list = field(default_factory=list)     # per-task code (always expected empty)
    custom_commands: list = field(default_factory=list)  # task-specific commands a person picked
    image_modifications: list = field(default_factory=list)
    failures: list = field(default_factory=list)

    def counts(self) -> dict:
        return {k: len(v) for k, v in self.__dict__.items()}


@dataclass
class TaskSpec:
    name: str
    layout: str
    image: str
    grade_memory_mb: int
    verifier_dir: Path          # harness-only
    reference: bytes | None     # harness-only positive control; never enters a dev container or a CLI
    source_dir: Path | None     # uploaded into the dev container when the image does not carry the repo
    grade_command: str          # the benchmark's own entry point, run by the harness only
    reward_path: str | None     # where the benchmark writes its reward, if it does
    setup: Setup
    grade_env: dict = field(default_factory=dict)


def detect(task_dir: Path) -> str:
    if (task_dir/'task.toml').is_file():
        return 'harbor'
    if (task_dir/'repo').is_dir() and (task_dir/'grader').is_dir():
        return 'fixture'
    raise ValueError(f'unknown task layout: {task_dir.name}')


def harbor(task_dir: Path) -> TaskSpec:
    meta = tomllib.loads((task_dir/'task.toml').read_text())
    env = meta.get('environment') or {}
    s = Setup()
    image = env.get('docker_image')
    if not image:
        s.failures.append('task.toml has no environment.docker_image')
        image = ''
    else:
        s.config_entries.append('environment.docker_image')
    mem = env.get('memory_mb')
    if mem:
        s.config_entries.append('environment.memory_mb')
    ref = task_dir/'solution'/'gold_patch.diff'
    return TaskSpec(name=(meta.get('task') or {}).get('name', task_dir.name).split('/')[-1], layout='harbor', image=image,
                    grade_memory_mb=int(mem or FALLBACK_GRADE_MEMORY_MB), verifier_dir=task_dir/'tests',
                    reference=ref.read_bytes() if ref.is_file() else None, source_dir=None,
                    grade_command='bash /tests/test.sh', reward_path='/logs/verifier/reward.txt', setup=s)


def fixture(task_dir: Path) -> TaskSpec:
    s = Setup()
    image = FIXTURE_IMAGES.get(task_dir.name, '')
    if image:
        s.manual_entries.append(f'image for fixture {task_dir.name} (the layout names none)')
    else:
        s.failures.append(f'no image entry for fixture {task_dir.name}')
    return TaskSpec(name=task_dir.name, layout='fixture', image=image, grade_memory_mb=FALLBACK_GRADE_MEMORY_MB,
                    verifier_dir=task_dir/'grader', reference=fixture_reference(task_dir), source_dir=task_dir/'repo',
                    grade_command='sh /tests/test.sh', reward_path=None, setup=s,
                    grade_env=dict(APP='/app', TESTS='/tests'))


def fixture_reference(task_dir: Path) -> bytes | None:
    """The fixture's fix.json (path/old/new edits) as a unified patch, built on the host for grading only."""
    fix = task_dir/'fix.json'
    if not fix.is_file():
        return None
    with tempfile.TemporaryDirectory(prefix='mt5497-ref-') as tmp:
        root = Path(tmp)/'repo'
        shutil.copytree(task_dir/'repo', root)
        git = lambda *a: sp.run(['git', '-c', 'user.email=p@x', '-c', 'user.name=p', *a], cwd=root, capture_output=True,
                                timeout=60, check=True)
        git('init', '-q')
        git('add', '-A')
        git('commit', '-qm', 'base')
        for edit in json.loads(fix.read_text()):
            target = root/edit['path']
            text = target.read_text()
            if text.count(edit['old']) != 1:
                return None
            target.write_text(text.replace(edit['old'], edit['new']))
        return git('diff', '--binary').stdout or None


def apply_on_host(source: Path, patch: bytes, dest: Path) -> bool:
    """Copy SOURCE to DEST and apply PATCH there with the host's git. For layouts whose source ships outside the image."""
    shutil.copytree(source, dest, ignore=shutil.ignore_patterns('.git', '__pycache__', 'node_modules'))
    if not patch:
        return True
    (dest.parent/'submission.patch').write_bytes(patch)
    r = sp.run(['git', 'apply', '--whitespace=nowarn', str(dest.parent/'submission.patch')], cwd=dest,
               capture_output=True, timeout=60)
    (dest.parent/'submission.patch').unlink()
    return r.returncode == 0


def load(task_dir: Path) -> TaskSpec:
    return harbor(task_dir) if detect(task_dir) == 'harbor' else fixture(task_dir)


def image_workdir(image: str) -> str | None:
    """The image's own WorkingDir: where the benchmark put the checkout. No per-repo guess."""
    r = sp.run(['docker', 'image', 'inspect', '--format', '{{json .Config.WorkingDir}}', image], capture_output=True,
               text=True, timeout=30)
    if r.returncode:
        return None
    return json.loads(r.stdout.strip() or 'null') or None


def emulated(image: str) -> bool | None:
    """True when the image's architecture differs from the Docker server's (it then runs under emulation)."""
    img = sp.run(['docker', 'image', 'inspect', '--format', '{{.Architecture}}', image], capture_output=True, text=True,
                 timeout=30).stdout.strip()
    srv = sp.run(['docker', 'version', '--format', '{{.Server.Arch}}'], capture_output=True, text=True,
                 timeout=30).stdout.strip()
    return (img != srv) if img and srv else None


def image_present(image: str) -> bool:
    return sp.run(['docker', 'image', 'inspect', image], capture_output=True, timeout=30).returncode == 0
