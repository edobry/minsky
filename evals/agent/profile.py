"""Per-task development profiles for the Docker development environment.

Static facts come from the pinned task directory (task.toml, the grading test
patch and the reference patch). Facts that need the image, such as the source
revision and baseline diagnostics, are filled in by agent.preflight and stored
in pilot/preflight/<task>.json. Nothing here names a specific task.
"""
from dataclasses import dataclass, field, asdict
from pathlib import Path
import json, re, tomllib

ROOT = Path(__file__).resolve().parents[1]
SUITE = ROOT/'suite/v2/tasks'
RECORDS = ROOT/'pilot/preflight'
DEV = ROOT/'pilot/dev'

# Mount sources and Compose files are stored relative to ROOT so that a preflight
# record carries no machine path. host() resolves them where they are used.
BUN_MOUNTS = [['pilot/dev/bun','/opt/bun'],['pilot/dev/arm','/lib/aarch64-linux-gnu'],['pilot/dev/arm/ld-linux-aarch64.so.1','/lib/ld-linux-aarch64.so.1']]

def host(path):
    """Absolute path on this machine for a ROOT-relative path."""
    return str(ROOT/path)

# Repository toolchains. A task is supported only if its repository is listed.
# 'check' is the project-wide static check run before and after each change:
# the TypeScript compiler where the project has one, ESLint over the editable
# roots otherwise.
TOOLCHAINS = {
    'element-web': dict(
        language='typescript',
        roots=['src','test'],
        editable=['src'],
        check=['/opt/bun','node_modules/typescript/lib/tsc.js','--noEmit','--pretty','false','--incremental','--tsBuildInfoFile','/tmp/dev.tsbuildinfo'],
        lint=['/opt/bun','node_modules/eslint/bin/eslint.js'],
        test=['./node_modules/.bin/jest','--runInBand','--silent','--runTestsByPath'],
        runner='jest',
        mounts=BUN_MOUNTS,
        env={'CI':'true'},
        compose=[],
        hook_typecheck=True,
        control=['src/preflight-control.ts',"export const preflightValue: number = 'wrong';\n",'TS2322'],
    ),
    'NodeBB': dict(
        language='javascript',
        roots=['src','public','test'],
        editable=['src','public'],
        check=['/opt/bun','node_modules/eslint/bin/eslint.js','--format','unix','src','public/src'],
        lint=['/opt/bun','node_modules/eslint/bin/eslint.js'],
        test=['sh','-c','(redis-cli ping >/dev/null 2>&1 || redis-server --daemonize yes --protected-mode no --appendonly yes >/dev/null) && until redis-cli ping >/dev/null 2>&1; do sleep 1; done; mkdir -p logs && touch logs/output.log && NODE_ENV=test TEST_ENV=development npx mocha --reporter=json --bail=false --timeout=10000 "$@"','mocha'],
        runner='mocha',
        mounts=BUN_MOUNTS+[['pilot/allocator/libjemalloc.so.2','/opt/minsky-compat/libjemalloc.so.2']],
        env={'CI':'true','LD_LIBRARY_PATH':'/opt/minsky-compat'},
        compose=['pilot/allocator/compose.yaml'],
        hook_typecheck=False,
        control=['src/preflight-control.js',"'use strict';\n\nmodule.exports = preflightUndefined;\n",'no-undef'],
    ),
}

# Memory limit (MiB) of each task's development container, the same for every arm (mt#5445).
# Element Web: two simultaneous cold `tsc --noEmit` runs of 1077729a each peaked at about
# 5,084 MiB of cgroup memory (page cache included) with a 6 GiB limit; one of two parallel
# runs at 3 GiB was OOM-killed (exit 137, oom_kill 1); 4 GiB passed while reclaiming at its
# limit. 5 GiB covers the measured peak. NodeBB's ESLint check keeps the original 3 GiB.
# Kept out of the preflight record so existing records and development reports stay valid.
DEV_MEMORY_MB = {'element-web': 5120, 'NodeBB': 3072}

def dev_memory_mb(profile):
    """Development container memory limit for PROFILE's repository, in MiB."""
    return DEV_MEMORY_MB[profile.repository]

def task_dev_memory_mb(task):
    """dev_memory_mb for a task by name, without a preflight record."""
    repo=repository(Path(task).name)
    if repo not in DEV_MEMORY_MB: raise Unsupported(f'No development memory limit for repository {repo}')
    return DEV_MEMORY_MB[repo]

def task_memory_mb(task):
    """Memory limit Harbor gives TASK's own container (task.toml environment.memory_mb), in MiB."""
    config=tomllib.loads((SUITE/Path(task).name/'task.toml').read_text())
    return int(config['environment']['memory_mb'])

class Unsupported(Exception):
    """The task cannot be run in the development environment. The message is the reason."""

@dataclass
class Profile:
    task: str
    repository: str
    image: str
    language: str
    roots: list
    editable: list
    public_tests: list
    hidden_tests: list
    check: list
    lint: list
    test: list
    runner: str
    mounts: list
    env: dict
    compose: list
    hook_typecheck: bool
    control: list
    revision: str = ''
    baseline: str = ''
    status: str = 'unresolved'
    reasons: list = field(default_factory=list)

    @property
    def path(self): return SUITE/self.task

    def to_json(self): return json.dumps(asdict(self),indent=2)+'\n'

def patch_files(text):
    """Return (modified, created) paths of a unified git diff."""
    modified,created=[],[]
    for block in re.split(r'^(?=diff --git )',text,flags=re.M):
        m=re.match(r'diff --git a/(\S+) b/(\S+)',block)
        if not m: continue
        (created if re.search(r'^new file mode',block,flags=re.M) or '\n--- /dev/null' in block else modified).append(m.group(2))
    return modified,created

def repository(task):
    m=re.match(r'instance_([^_]+(?:-[^_]+)*)__([^-]+(?:-[^-]+)*?)-[0-9a-f]{10,}',task)
    if not m: raise Unsupported(f'Unrecognized task name {task}')
    return m.group(2)

def resolve(task):
    """Static profile from the task directory. Raises Unsupported with a reason."""
    task=Path(task).name
    d=SUITE/task
    if not (d/'task.toml').is_file(): raise Unsupported(f'No task directory for {task}')
    repo=repository(task)
    tool=TOOLCHAINS.get(repo)
    if tool is None: raise Unsupported(f'No development toolchain for repository {repo}')
    config=tomllib.loads((d/'task.toml').read_text())
    image=config['environment']['docker_image']
    if not image.endswith(':'+task): raise Unsupported(f'Image tag does not match task: {image}')
    modified,created=patch_files((d/'tests/test_patch.patch').read_text())
    gold_modified,gold_created=patch_files((d/'solution/gold_patch.diff').read_text())
    outside=[p for p in modified+created if not any(p.startswith(r+'/') for r in tool['roots'])]
    if outside: raise Unsupported('Grading test patch touches paths outside the synced roots: '+', '.join(outside))
    production=gold_modified+gold_created
    if not production: raise Unsupported('Reference patch is empty')
    noneditable=[p for p in production if not any(p.startswith(r+'/') for r in tool['editable'])]
    if noneditable: raise Unsupported('Reference patch edits outside the editable roots: '+', '.join(noneditable))
    if not modified: raise Unsupported('No public test file: the grading patch modifies no existing test')
    return Profile(task=task,repository=repo,image=image,public_tests=sorted(modified),hidden_tests=sorted(created),**{k:v for k,v in tool.items()})

def record_path(task): return RECORDS/(Path(task).name+'.json')

def load(task):
    """Preflighted profile. Fails if the task has not passed preflight."""
    p=record_path(task)
    if not p.is_file(): raise Unsupported(f'No preflight record for {Path(task).name}. Run ./preflight first.')
    data=json.loads(p.read_text())
    if data.get('status')!='supported': raise Unsupported(f'Preflight did not approve {data.get("task")}: '+'; '.join(data.get('reasons') or ['no reason recorded']))
    profile=Profile(**{k:v for k,v in data.items() if k in Profile.__dataclass_fields__})
    fresh=resolve(task)
    for k in ('image','public_tests','hidden_tests','check','lint','test','roots','editable','mounts','compose','env'):
        if json.loads(json.dumps(getattr(fresh,k)))!=getattr(profile,k): raise Unsupported(f'Preflight record is stale for {k}; rerun ./preflight')
    if not re.fullmatch(r'[0-9a-f]{40}',profile.revision): raise Unsupported('Preflight record lacks a source revision')
    return profile
