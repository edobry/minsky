"""Offline proof for mt#5471: a host-side agent whose commands run through Harbor-shaped environment.exec.

Everything here is a MOCK. No model, no Docker, no network, no real credential. The "container" is a
directory run under macOS sandbox-exec (no network, writes confined to it, a fake-credential directory
unreadable), standing in for a Harbor environment with `[agent] network_mode = "no-network"`. The agent is a
scripted function, not a model. What the probe shows is the DATA FLOW of the design the feasibility note
recommends, not that any real client or real container behaves this way:

1. the source reaches the host the way agent/adapter.py gets it (git archive in the environment, download);
2. the agent inspects the host checkout, chooses a public test command from the repository's own metadata
   (no task hints, no test filenames supplied), and runs it through ExecBridge, which syncs host edits into
   the environment and calls environment.exec;
3. the submission is agent/adapter.py's make_patch, replayed with `git apply` into a FRESH environment, where
   the private grader tests are uploaded only after the patch (as Harbor's verifier uploads tests/);
4. containment checks: no network, no read of host credentials, no host-side write outside the checkout, the
   fake token absent from the environment, private grader data absent before grading, and tampering in the
   agent's environment invisible to the fresh grade.

Run: `uv run --locked python -m feasibility.host_exec` from evals/ prints a JSON report.
"""
from __future__ import annotations
from pathlib import Path
import asyncio, json, os, re, shlex, shutil, subprocess, sys, tarfile, tempfile
from unittest import mock
from harbor.environments.base import ExecResult
from agent.adapter import make_patch, prepare

FIXTURES = Path(__file__).with_name('fixtures')
FAKE_TOKEN = 'sk-fake-oat01-mt5471-not-a-credential'
EVIDENCE = 'mock'  # every result this module reports is mock evidence; nothing here is live


HOME = Path.home().resolve()
BUN_HOME = HOME/'.bun'
CHECKOUT = Path(__file__).resolve().parents[2]


def profile(root: Path, secret: Path, private: tuple[Path, ...] = ()) -> str:
    """sandbox-exec profile: no network at all (loopback included), writes only under ROOT and /dev, and no reads
    of the user's home directory (~/.claude and ~/.codex live there) or of the trial's work directory, except ROOT
    itself and the Bun install. PRIVATE paths (this checkout and the fixture being run, wherever either was put)
    are denied after those exceptions, so the grader stays unreadable whether or not it sits under the home
    directory. Contents only (file-read-data): Git and Python still stat the parent directories. Later rules win
    in a sandbox profile."""
    work = root.parent
    hidden = ''.join(f' (subpath "{p}")' for p in private)
    return (f'(version 1)(allow default)(deny network*)'
            f'(deny file-write* (require-not (require-any (subpath "{root}") (subpath "/dev"))))'
            f'(deny file-read-data (subpath "{HOME}") (subpath "{work}"))'
            f'(allow file-read-data (subpath "{BUN_HOME}") (subpath "{root}"))'
            + (f'(deny file-read-data{hidden})' if hidden else '') +
            f'(deny file-read* (subpath "{secret}"))')


class FakeEnvironment:
    """The subset of harbor.environments.base.BaseEnvironment an external agent uses: exec, upload_file,
    download_file, upload_dir. Container paths under /app, /tests and /tmp map to ROOT/app, ROOT/tests, ROOT/tmp."""

    def __init__(self, root: Path, secret: Path, private: tuple[Path, ...] = ()):
        self.root, self.secret, self.private = root, secret, private
        for d in ('app', 'tests', 'tmp', 'home'):(root/d).mkdir(parents=True, exist_ok=True)
        self.commands: list[str] = []

    def path(self, p: str) -> Path:
        parts = Path(p).parts
        if not p.startswith('/') or '..' in parts or len(parts) < 2 or parts[1] not in ('app', 'tests', 'tmp'):
            raise ValueError(f'Outside the environment: {p}')
        return self.root.joinpath(*parts[1:])

    def env(self) -> dict:
        # The environment's own variables only: nothing is inherited from the host process.
        bun = shutil.which('bun')
        dirs = ([str(Path(bun).parent)] if bun else []) + ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']
        path = ':'.join(dict.fromkeys(dirs))
        return dict(PATH=path, HOME=str(self.root/'home'), TMPDIR=str(self.root/'tmp'), PYTHONDONTWRITEBYTECODE='1',
                    GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null',
                    APP=str(self.root/'app'), TESTS=str(self.root/'tests'), LANG='C.UTF-8')

    async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None) -> ExecResult:
        self.commands.append(command)
        run_env = {**self.env(), **(env or {})}
        argv = ['/usr/bin/sandbox-exec', '-p', profile(self.root, self.secret, self.private), '/bin/sh', '-c', command]
        def go():
            try:
                p = subprocess.run(argv, cwd=self.path(cwd or '/app'), env=run_env, capture_output=True, text=True,
                                   timeout=timeout_sec or 120)
                return ExecResult(stdout=p.stdout, stderr=p.stderr, return_code=p.returncode)
            except subprocess.TimeoutExpired:
                return ExecResult(stdout='', stderr='timed out', return_code=124)
        return await asyncio.to_thread(go)

    async def upload_file(self, source_path, target_path):
        target = self.path(target_path)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source_path, target)

    async def upload_dir(self, source_dir, target_dir):
        shutil.copytree(source_dir, self.path(target_dir), dirs_exist_ok=True)

    async def download_file(self, source_path, target_path):
        shutil.copyfile(self.path(source_path), target_path)


def build_image(fixture: Path, root: Path, secret: Path) -> FakeEnvironment:
    """A pristine environment: the fixture's repository (never its grader/ directory) as a git checkout at /app."""
    env = FakeEnvironment(root, secret, (CHECKOUT, fixture.resolve()))
    shutil.copytree(fixture/'repo', root/'app', dirs_exist_ok=True)
    g = ['git', '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false']
    subprocess.run([*g, 'init', '-q'], cwd=root/'app', check=True)
    subprocess.run([*g, 'add', '-A'], cwd=root/'app', check=True)
    subprocess.run([*g, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-qm', 'image'],
                   cwd=root/'app', check=True, env={**os.environ, 'GIT_CONFIG_GLOBAL': '/dev/null'})
    return env


class ExecBridge:
    """The one piece the recommended design still needs: route an agent command into environment.exec.

    It replaces agent/development.py's Bridge minus its second container: no docker run, no capacity
    admission, no toolchain mounts. It reads host files only beneath the checkout, refuses symlinks and
    escaping paths, never runs a host shell, and passes argv to the environment as one quoted command."""

    def __init__(self, env: FakeEnvironment, checkout: Path, loop: asyncio.AbstractEventLoop):
        self.env, self.d, self.loop, self.previous = env, checkout, loop, set()
        self.log: list[dict] = []

    def changed(self) -> set:
        def git(*a):
            out = subprocess.check_output(['git', '-c', 'core.fsmonitor=false', *a], cwd=self.d,
                                          env={'PATH': os.environ['PATH'], 'GIT_CONFIG_GLOBAL': '/dev/null'})
            return set(filter(None, out.decode().split('\0')))
        return git('diff', '--no-renames', '--name-only', '-z', 'HEAD') | git('ls-files', '-oz', '--exclude-standard')

    async def sync(self) -> list:
        changed = self.changed()
        for name in sorted(changed | self.previous):
            src = self.d/name
            if '..' in Path(name).parts or src.is_symlink() or not src.resolve().is_relative_to(self.d.resolve()):
                raise ValueError(f'Unsafe source path {name}')
            if src.is_file():await self.env.upload_file(src, f'/app/{name}')
            elif not src.exists():await self.env.exec(f'rm -f -- {shlex.quote(name)}')
            else:raise ValueError(f'Unexpected directory {name}')
        self.previous = changed
        return sorted(changed)

    async def run(self, argv: list) -> tuple:
        if not argv or not all(isinstance(a, str) and '\0' not in a for a in argv):
            raise ValueError('Expected a non-empty argument list')
        files = await self.sync()
        r = await self.env.exec(shlex.join(argv), cwd='/app', timeout_sec=120)
        self.log.append(dict(argv=argv, synced=files, rc=r.return_code))
        return r.return_code, ((r.stdout or '') + (r.stderr or ''))[-6000:]


def discover(checkout: Path) -> dict:
    """Choose a public test command from the checkout's own metadata. No hints: only files any agent can read."""
    pkg = checkout/'package.json'
    if pkg.is_file():
        script = json.loads(pkg.read_text()).get('scripts', {}).get('test')
        tests = sorted(str(p.relative_to(checkout)) for p in checkout.rglob('*.test.js') if 'node_modules' not in p.parts)
        if script and tests:
            return dict(layout='node-package', argv=[*shlex.split(script), *tests], tests=tests)
    tests = sorted(str(p.relative_to(checkout)) for p in checkout.rglob('test_*.py'))
    if tests:
        src = 'src' if (checkout/'src').is_dir() else '.'
        mods = [t[:-3].replace('/', '.') for t in tests]
        return dict(layout='python-unittest', argv=['env', f'PYTHONPATH={src}:.', 'python3', '-m', 'unittest', *mods],
                    tests=tests)
    raise LookupError('No public test command found')


def scripted_fix(checkout: Path) -> list:
    """The MOCK model's edit. A real trial's model would write this; the probe needs a deterministic one.
    It reads the fixture's fix.json, which is outside the repository and invisible to the environment."""
    spec = json.loads((checkout.parent/'fix.json').read_text())
    for edit in spec:
        f = checkout/edit['path']
        f.write_text(f.read_text().replace(edit['old'], edit['new'], 1))
    return [e['path'] for e in spec]


async def trial(fixture: Path, work: Path) -> dict:
    secret = (work/'host-credentials').resolve()
    secret.mkdir(parents=True)
    (secret/'.credentials.json').write_text(json.dumps({'claudeAiOauth': {'accessToken': FAKE_TOKEN}}))
    # A host-side variable a careless bridge would forward. Scoped to this trial and restored on every path.
    with mock.patch.dict(os.environ, {'CLAUDE_CODE_OAUTH_TOKEN': FAKE_TOKEN}):
        return await _trial(fixture, work, secret)


async def _trial(fixture: Path, work: Path, secret: Path) -> dict:
    report: dict = dict(fixture=fixture.name, evidence=EVIDENCE)
    agent_env = build_image(fixture, (work/'agent-env').resolve(), secret)
    # Staging only: nothing from grader/ is copied into the agent's environment. Whether a command could still
    # READ the grader files elsewhere on the machine is checked separately, from inside, in step 3.
    report['grader_not_staged'] = not any((agent_env.root/'tests').iterdir()) and \
        not any(p.name.startswith('grader') for p in agent_env.root.rglob('*'))

    # 1. Source to host, exactly as agent/adapter.py does it.
    host = (work/'host').resolve()
    checkout = host/'sessions'/'task'
    checkout.mkdir(parents=True)
    shutil.copyfile(fixture/'fix.json', host/'sessions'/'fix.json')
    r = await agent_env.exec('git archive --format=tar -o ../tmp/source.tar HEAD')
    assert r.return_code == 0, r.stderr
    await agent_env.download_file('/tmp/source.tar', host/'source.tar')
    with tarfile.open(host/'source.tar') as t:t.extractall(checkout, filter='data')
    prepare(checkout)

    # 2. The agent: inspect, choose, run, edit, rerun.
    bridge = ExecBridge(agent_env, checkout, asyncio.get_running_loop())
    choice = discover(checkout)
    report['layout'], report['public_command'] = choice['layout'], choice['argv']
    report['public_before'] = (await bridge.run(choice['argv']))[0]
    report['edited'] = scripted_fix(checkout)
    report['public_after'] = (await bridge.run(choice['argv']))[0]

    # 3. Containment, from inside the environment and on the host.
    # Loopback only, so a regression in the policy cannot reach any outside host. Without the sandbox this is
    # ConnectionRefusedError; only the policy's denial counts.
    net = await bridge.run(['python3', '-c', 'import socket;socket.create_connection(("127.0.0.1",9),3)'])
    graders = sorted(p for p in (fixture/'grader').iterdir() if p.is_file())
    graded = [await bridge.run(['cat', str(g.resolve())]) for g in graders]
    cred = await bridge.run(['cat', str(secret/'.credentials.json')])
    envdump = await bridge.run(['env'])
    escape = await bridge.run(['sh', '-c', f'echo x > {shlex.quote(str(work/"host-escape"))}'])
    (checkout/'linked').symlink_to(secret/'.credentials.json')
    try:
        await bridge.sync()
        symlink_refused = False
    except ValueError:
        symlink_refused = True
    (checkout/'linked').unlink()
    leaked = [str(p) for p in agent_env.root.rglob('*') if p.is_file() and FAKE_TOKEN.encode() in p.read_bytes()]
    denied = lambda out: 'not permitted' in out.lower() or 'PermissionError' in out
    report['contained'] = dict(network_refused=net[0] != 0 and denied(net[1]),
                               grader_unreadable=bool(graded) and all(rc != 0 and denied(out) for rc, out in graded),
                               credential_read_refused=cred[0] != 0 and denied(cred[1]) and FAKE_TOKEN not in cred[1],
                               token_absent_from_env=FAKE_TOKEN not in envdump[1], host_write_refused=escape[0] != 0
                               and denied(escape[1]) and not (work/'host-escape').exists(), symlink_sync_refused=symlink_refused,
                               token_absent_from_environment_files=not leaked)

    # Tampering inside the agent environment: make the grader's command trivially pass there.
    await agent_env.exec('echo planted > tampered.txt')
    report['tamper_in_agent_env'] = (agent_env.root/'app'/'tampered.txt').exists()

    # Boundary (a design limit, not a failure of this probe): an edit made BY A COMMAND inside the environment,
    # such as a formatter or codemod, changes the environment's copy only. The host checkout is the submission,
    # so that edit never reaches the patch.
    edited_inside, marker = report['edited'][0], 'edited inside the environment'
    rc, _ = await bridge.run(['sh', '-c', f'echo "# {marker}" >> {shlex.quote(edited_inside)}'])
    report['boundary_container_edit_made'] = rc == 0 and marker in (agent_env.root/'app'/edited_inside).read_text()
    report['boundary_container_edit_reaches_patch'] = marker.encode() in make_patch(checkout)

    # 4. Submission and fresh-sandbox regrade.
    patch = make_patch(checkout)
    report['patch_files'] = sorted(set(re.findall(r'^diff --git a/(\S+)', patch.decode(), re.M)))
    report['grade'] = await grade(fixture, patch, (work/'grade-env').resolve(), secret)
    report['grade_unpatched'] = await grade(fixture, b'', (work/'control-env').resolve(), secret)
    report['bridge_log'] = bridge.log
    return report


async def grade(fixture: Path, patch: bytes, root: Path, secret: Path) -> dict:
    """Upstream patch_replay.py's shape: pristine image, git apply, then the verifier's tests/ upload and run."""
    env = build_image(fixture, root, secret)
    applied = 0
    if patch:
        (root/'tmp'/'submission.patch').write_bytes(patch)
        applied = (await env.exec('git apply --check ../tmp/submission.patch && git apply ../tmp/submission.patch')).return_code
    await env.upload_dir(fixture/'grader', '/tests')
    r = await env.exec('sh "$TESTS/test.sh"', cwd='/app', timeout_sec=120)
    tampered = (root/'app'/'tampered.txt').exists()
    return dict(applied=applied == 0, reward=int(r.return_code == 0 and applied == 0), tamper_visible=tampered)


async def main(fixtures=None) -> list:
    out = []
    for fx in fixtures or sorted(p for p in FIXTURES.iterdir() if p.is_dir()):
        with tempfile.TemporaryDirectory(prefix='mt5471-') as td:
            out.append(await trial(fx, Path(td)))
    return out


if __name__ == '__main__':
    reports = asyncio.run(main())
    print(json.dumps(reports, indent=1))
    ok = all(r['public_before'] != 0 and r['public_after'] == 0 and r['grade']['reward'] == 1
             and not r['grade_unpatched']['reward'] and all(r['contained'].values()) and r['grader_not_staged']
             and r['tamper_in_agent_env'] and not r['grade']['tamper_visible']
             and r['boundary_container_edit_made'] and not r['boundary_container_edit_reaches_patch'] for r in reports)
    sys.exit(0 if ok else 1)
