"""Per-task development profiles for the Docker development environment.

Static facts come from the pinned task directory (task.toml, the grading test
patch and the reference patch). Facts that need the image, such as the source
revision and baseline diagnostics, are filled in by agent.preflight and stored
in pilot/preflight/<task>.json. Nothing here names a specific task.
"""
from dataclasses import dataclass, field, asdict
from pathlib import Path
import json, os, re, tomllib
from agent import golang

ROOT = Path(__file__).resolve().parents[1]
# MINSKY_EVALS_SUITE names another checkout of the pinned suite (its root, holding v2/), such as the isolated
# sparse checkout `agent.hard51 checkout` makes (mt#5461). Hashing, profiles, Docker checks and Harbor all use it.
SUITE = Path(os.environ['MINSKY_EVALS_SUITE']).expanduser().resolve()/'v2/tasks' if os.environ.get('MINSKY_EVALS_SUITE') else ROOT/'suite/v2/tasks'
RECORDS = ROOT/'pilot/preflight'
DEV = ROOT/'pilot/dev'

# Mount sources and Compose files are stored relative to ROOT so that a preflight
# record carries no machine path. host() resolves them where they are used.
BUN_MOUNTS = [['pilot/dev/bun','/opt/bun'],['pilot/dev/arm','/lib/aarch64-linux-gnu'],['pilot/dev/arm/ld-linux-aarch64.so.1','/lib/ld-linux-aarch64.so.1']]

def host(path):
    """Absolute path on this machine for a ROOT-relative path."""
    return str(ROOT/path)

# Python syntax check over the editable sources (mt#5461). The ansible images carry no pyflakes, pylint or
# mypy, so the project-wide check is a compile of every module: it reports syntax errors with file and line,
# writes no bytecode, and exits 1 if any module fails.
PY_COMPILE = ("import pathlib,sys\n"
              "bad=0\n"
              "for p in sorted(pathlib.Path('lib').rglob('*.py')):\n"
              "    try: compile(p.read_bytes(),str(p),'exec')\n"
              "    except (SyntaxError,ValueError) as e: bad=1; print(f'{p}:{getattr(e,\"lineno\",0)}: {type(e).__name__}: {getattr(e,\"msg\",e)}')\n"
              "sys.exit(bad)\n")

def py_compile_roots(*roots):
    """PY_COMPILE over several source roots (mt#5467). Kept separate so ansible's command, and with it every ansible
    preflight record, stays byte-identical."""
    names=','.join(repr(r) for r in roots)
    return ("import pathlib,sys\n"
            "bad=0\n"
            f"for p in sorted(q for r in ({names},) for q in pathlib.Path(r).rglob('*.py')):\n"
            "    try: compile(p.read_bytes(),str(p),'exec')\n"
            "    except (SyntaxError,ValueError) as e: bad=1; print(f'{p}:{getattr(e,\"lineno\",0)}: {type(e).__name__}: {getattr(e,\"msg\",e)}')\n"
            "sys.exit(bad)\n")

PYTEST = ['python','-m','pytest','-p','no:cacheprovider','-rfE','-q','--tb=short']

# Repository toolchains. A task is supported only if its repository is listed.
# 'check' is the project-wide static check run before and after each change:
# the TypeScript compiler where the project has one, ESLint over the editable
# roots otherwise.
TOOLCHAINS = {
    'element-web': dict(
        language='typescript',
        roots=['src','test'],
        editable=['src'],
        # Production stylesheets (mt#5461): synced to the development container and accepted in a
        # reference patch, but not lint or test targets. Only res/css: res/img, res/themes and the
        # rest of res/ stay out of the synced set.
        assets=['res/css'],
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
    'ansible': dict(
        language='python',
        roots=['lib','test'],
        editable=['lib'],
        # Changelog fragments (YAML release notes) accompany most ansible fixes; synced and replayed like
        # any production file, never linted or tested.
        assets=['changelogs/fragments'],
        check=['python','-c',PY_COMPILE],
        lint=['python','-m','py_compile'],
        test=['python','-m','pytest','-p','no:cacheprovider','-rfE','-q','--tb=short'],
        runner='pytest',
        mounts=[],
        env={'CI':'true','PYTHONPATH':'/app/lib:/app/test/lib','PYTHONDONTWRITEBYTECODE':'1'},
        compose=[],
        hook_typecheck=False,
        control=['lib/ansible/preflight_control.py','def preflight_control(:\n','SyntaxError'],
    ),
    # Go repositories (mt#5466): flipt, navidrome, vuls and teleport. Defined in agent/golang.py.
    **golang.TOOLCHAINS,
    # Open Library (mt#5467). Unit tests live beside the code (openlibrary/**/tests/test_*.py), so the test
    # roots are the editable roots and PUBLIC_TEST, not a separate tree, says which files `./dev test` runs.
    # scripts/ holds the Python maintenance scripts some fixes touch. The verifier runs plain pytest from /app
    # with PYTHONPATH=/app; its Xvfb and Chrome settings serve integration tests no graded file uses.
    'openlibrary': dict(
        language='python',
        roots=['openlibrary','scripts'],
        editable=['openlibrary','scripts'],
        check=['python','-c',py_compile_roots('openlibrary','scripts')],
        lint=['python','-m','py_compile'],
        test=PYTEST,
        runner='pytest',
        mounts=[],
        env={'CI':'true','PYTHONPATH':'/app','PYTHONDONTWRITEBYTECODE':'1'},
        compose=[],
        hook_typecheck=False,
        control=['openlibrary/preflight_control.py','def preflight_control(:\n','SyntaxError'],
    ),
    # qutebrowser (mt#5467). Unit tests under tests/unit; Qt runs headless on the offscreen platform, which is
    # what the verifier sets. doc/help holds the asciidoc command reference some fixes regenerate.
    'qutebrowser': dict(
        language='python',
        roots=['qutebrowser','tests'],
        editable=['qutebrowser'],
        assets=['doc/help'],
        check=['python','-c',py_compile_roots('qutebrowser')],
        lint=['python','-m','py_compile'],
        # Some unit tests need an X display. The pytest-xvfb plugin's own server on :0 dies at exit and turns
        # a fully passing run into exit 1 (c09e1439: 112 passed, then "XIO: fatal IO error"); without any
        # display all 112 error. xvfb-run supplies the display instead, as the task's verifier does with
        # Xvfb, and benchmarks are disabled as there.
        test=['xvfb-run','-a',*PYTEST,'-p','no:xvfb','--benchmark-disable'],
        runner='pytest',
        mounts=[],
        env={'CI':'true','QT_QPA_PLATFORM':'offscreen','PYTHONDONTWRITEBYTECODE':'1'},
        compose=[],
        hook_typecheck=False,
        control=['qutebrowser/preflight_control.py','def preflight_control(:\n','SyntaxError'],
    ),
}

# Memory limit (MiB) of each task's development container, the same for every arm (mt#5445).
# Element Web: two simultaneous cold `tsc --noEmit` runs of 1077729a each peaked at about
# 5,084 MiB of cgroup memory (page cache included) with a 6 GiB limit; one of two parallel
# runs at 3 GiB was OOM-killed (exit 137, oom_kill 1); 4 GiB passed while reclaiming at its
# limit. 5 GiB covers the measured peak. NodeBB's ESLint check keeps the original 3 GiB.
# Kept out of the preflight record so existing records and development reports stay valid.
# ansible (mt#5461): pytest over single unit-test files and a compile pass; 3 GiB like NodeBB, and the
# trial's demand stays at the task container's 4 GiB either way.
# openlibrary and qutebrowser (mt#5467): pytest over one or two unit-test files and a compile pass, like ansible;
# 3 GiB pending the measured peaks recorded in pilot/preflight.md.
DEV_MEMORY_MB = {'element-web': 5120, 'NodeBB': 3072, 'ansible': 3072, 'openlibrary': 3072, 'qutebrowser': 3072, **golang.DEV_MEMORY_MB}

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
    # Non-code production roots (mt#5461): synced and editable, never lint or test targets. A preflight
    # record made before this field existed has no 'assets' key and loads with none, as it was checked.
    assets: list = field(default_factory=list)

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

# Which modified grading files the runner can execute as a public test (mt#5461). A repository not listed
# runs every modified file under its test roots (Jest, Mocha). Ansible's grading patches also modify
# integration YAML, sanity ignore lists and ansible-test helpers, which pytest cannot run; the upstream
# verifier selects only unit test modules, so only those are public tests.
PUBLIC_TEST = {'ansible': re.compile(r'^test/units/(?:[^/]+/)*test_[^/]+\.py$'),
               # mt#5467: co-located unit tests; the grading patches' conftest.py and test_data fixtures are not runnable.
               'openlibrary': re.compile(r'^(?:openlibrary|scripts)/(?:[^/]+/)*tests/(?:[^/]+/)*test_[^/]+\.py$'),
               # mt#5467: unit tests only; end2end .feature files need a full browser and are never graded here.
               'qutebrowser': re.compile(r'^tests/unit/(?:[^/]+/)*test_[^/]+\.py$'),
               **golang.PUBLIC_TEST}

# Paths the submission never carries (agent.adapter.make_patch): tool configuration and test code. Defined here so
# resolve() can refuse a task whose reference edits one of them (mt#5466): an agent's identical edit there would be
# dropped before grading while the oracle, which applies the reference directly, still passes. Go tests
# (`*_test.go`) are test code too; Go testdata/ is not, since references edit it and verifiers keep it.
SUBMISSION_EXCLUDED = re.compile(r'(^|/)(\.claude|\.codex|\.agents|\.minsky|node_modules|__tests__|tests?|specs?|fixtures|__snapshots__)(/|$)|(^|/)(CLAUDE|AGENTS)\.md$|\.(test|spec)\.|_test\.go$',re.I)

def under(path, roots):
    """PATH lies in one of ROOTS: below a directory root, or equal to a root listed in golang.FILE_ROOTS (mt#5466:
    a Go module's go.mod and go.sum sit at the repository root and are synced as exact paths)."""
    return any(path == r if r in golang.FILE_ROOTS else path.startswith(r+'/') for r in roots)

def colocated_test(profile, path):
    """True if PATH is a runnable test inside PROFILE's editable tree (mt#5467): for a repository whose tests live
    beside its code, `./dev test` accepts exactly what its PUBLIC_TEST pattern accepts under its synced roots."""
    pattern=PUBLIC_TEST.get(getattr(profile,'repository',None))
    return bool(pattern and pattern.match(path) and any(path.startswith(r+'/') for r in profile.roots))

# JavaScript and TypeScript repositories (mt#5468) live in agent/js_profiles.py; their checks run under the same
# mounted Bun as element-web's.
from agent import js_profiles
for _repo, _tool in js_profiles.TOOLCHAINS.items(): TOOLCHAINS[_repo] = dict(_tool, mounts=BUN_MOUNTS+_tool['mounts'])
PUBLIC_TEST.update(js_profiles.PUBLIC_TEST)
DEV_MEMORY_MB.update(js_profiles.DEV_MEMORY_MB)

def synced(profile):
    """Roots whose edits the development bridge copies into the container."""
    return [*profile.roots,*profile.assets]

def resolve(task, suite=None):
    """Static profile from the task directory under SUITE (or SUITE). Raises Unsupported with a reason."""
    task=Path(task).name
    d=Path(suite or SUITE)/task
    if not (d/'task.toml').is_file(): raise Unsupported(f'No task directory for {task}')
    repo=repository(task)
    tool=TOOLCHAINS.get(repo)
    if tool is None: raise Unsupported(f'No development toolchain for repository {repo}')
    config=tomllib.loads((d/'task.toml').read_text())
    image=config['environment']['docker_image']
    if not image.endswith(':'+task): raise Unsupported(f'Image tag does not match task: {image}')
    modified,created=patch_files((d/'tests/test_patch.patch').read_text())
    gold_modified,gold_created=patch_files((d/'solution/gold_patch.diff').read_text())
    outside=[p for p in modified+created if not under(p,tool['roots'])]
    if outside: raise Unsupported('Grading test patch touches paths outside the synced roots: '+', '.join(outside))
    production=gold_modified+gold_created
    if not production: raise Unsupported('Reference patch is empty')
    noneditable=[p for p in production if not under(p,tool['editable']+tool.get('assets',[]))]
    if noneditable: raise Unsupported('Reference patch edits outside the editable roots: '+', '.join(noneditable))
    dropped=[p for p in production if SUBMISSION_EXCLUDED.search(p)]
    if dropped: raise Unsupported('Reference patch edits paths a submission cannot carry: '+', '.join(dropped))
    runnable=PUBLIC_TEST.get(repo)
    public=[p for p in modified if runnable is None or runnable.match(p)]
    if not public: raise Unsupported('No public test file: the grading patch modifies no existing runnable test')
    return Profile(task=task,repository=repo,image=image,public_tests=sorted(public),hidden_tests=sorted(created),**{k:v for k,v in tool.items()})

def record_path(task): return RECORDS/(Path(task).name+'.json')

def load(task):
    """Preflighted profile. Fails if the task has not passed preflight."""
    p=record_path(task)
    if not p.is_file(): raise Unsupported(f'No preflight record for {Path(task).name}. Run ./preflight first.')
    data=json.loads(p.read_text())
    if data.get('status')!='supported': raise Unsupported(f'Preflight did not approve {data.get("task")}: '+'; '.join(data.get('reasons') or ['no reason recorded']))
    profile=Profile(**{k:v for k,v in data.items() if k in Profile.__dataclass_fields__})
    stale=stale_field(data,resolve(task))
    if stale=='revision': raise Unsupported('Preflight record lacks a source revision')
    if stale: raise Unsupported(f'Preflight record is stale for {stale}; rerun ./preflight')
    return profile

def stale_field(data, fresh):
    """The first field where record DATA disagrees with the freshly resolved profile FRESH, 'revision' if the
    record has no source revision, else None. Shared by load() and the HARD-51 inventory (mt#5461)."""
    keys=['image','public_tests','hidden_tests','check','lint','test','roots','editable','mounts','compose','env']
    if 'assets' in data: keys.append('assets')   # older records predate assets and keep none
    for k in keys:
        if json.loads(json.dumps(getattr(fresh,k)))!=data.get(k): return k
    if not re.fullmatch(r'[0-9a-f]{40}',str(data.get('revision') or '')): return 'revision'
    return None
