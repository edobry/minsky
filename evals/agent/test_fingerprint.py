"""mt#5457: frozen-run fingerprints from the real generated Claude and Codex configurations.

Harbor writes each trial's event log under its own job directory, outside the disposable task
checkout, and both clients embed that path in their generated hook and MCP commands. Two trials
of one unchanged harness must fingerprint identically; any real change must not. Offline: no model,
no Docker, no network, and no read of any checkout other than the one these files live in."""
import json, os, shlex, shutil, subprocess, sys, tempfile, unittest
from contextlib import ExitStack
from pathlib import Path
from unittest import mock
from agent import client

CHECKOUT = Path(__file__).resolve().parents[2]


class Trial:
    """One trial laid out as Harbor lays it out: a temporary task checkout, and the event log
    under a separate job directory."""

    def __init__(self, stack, job='job-a', trial='trial-1'):
        self.tmp = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.d = self.tmp/'src'/'sessions'/'task'
        self.d.mkdir(parents=True)
        self.base = self.tmp/'jobs'/job/trial/'agent'/'session'
        self.base.parent.mkdir(parents=True)
        self.events = self.base.with_suffix('.events')


class FakeCodexHome:
    """A signed-in Codex home, so setup() runs without the operator's real one."""

    def __init__(self, stack):
        home = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        (home/'.codex').mkdir()
        (home/'.codex/auth.json').write_text(json.dumps({'auth_mode': 'chatgpt'}))
        (home/'.codex/hooks.json').write_text('{}')
        stack.enter_context(mock.patch.object(client.Path, 'home', lambda: home))
        ok = subprocess.CompletedProcess([], 0, 'Logged in using ChatGPT', '')
        stack.enter_context(mock.patch.object(client.sp, 'run', side_effect=self.run(ok)))

    @staticmethod
    def run(ok):
        real = subprocess.run
        def run(args, *a, **k):
            return ok if args[:3] == ['codex', 'login', 'status'] else real(args, *a, **k)
        return run


def harness_root(stack):
    """A copy of the files the Minsky arms stage, as a pinned checkout would hold them. Two Codex inputs
    are untracked: `.agents/skills` is gitignored, and `.codex/hooks.json` is generated per checkout with
    absolute paths into it. Synthetic ones stand in, in the shape setup() requires."""
    root = Path(stack.enter_context(tempfile.TemporaryDirectory())).resolve()
    for rel in sorted(set(client.MINSKY_FILES['haiku']) | set(client.MINSKY_FILES['luna'])):
        src, dst = CHECKOUT/rel, root/rel
        if rel == '.agents/skills':
            (dst/'probe').mkdir(parents=True)
            (dst/'probe/SKILL.md').write_text('---\nname: probe\n---\n')
            continue
        if rel == '.codex/hooks.json':
            continue
        dst.parent.mkdir(parents=True, exist_ok=True)
        (shutil.copytree if src.is_dir() else shutil.copyfile)(src, dst)
    hook = lambda name: [{'hooks': [{'type': 'command', 'command': shlex.quote(str(root/'.codex/hooks'/name))}]}]
    (root/'.codex/hooks.json').write_text(json.dumps({'hooks': {
        'SessionStart': hook('session-start.ts'), 'PostToolUse': hook('typecheck-on-edit.ts'), 'Stop': hook('typecheck-on-stop.ts')}}))
    stack.enter_context(mock.patch.object(client, 'ROOT', root))
    return root


def generated(provider, t, tamper=None):
    """Build the Minsky arm exactly as client.claude()/client.codex() do and return what they hash.
    tamper(t) may edit the generated files before they are read, as a changed harness would."""
    level = 'haiku' if provider == 'claude' else 'luna'
    client.LEVEL, client.MODEL, client.arm = level, client.MODELS[level], 'minsky'
    client.stage(t.d, level)
    env = client.environment(t.d.parent.parent)
    if provider == 'claude':
        opts = client.claude_options(t.d, True, t.base)
        if tamper: opts = tamper(t, opts) or opts
        return json.dumps(opts)+(t.d/'.claude/settings.json').read_text()
    client.setup(t.d, True, env, t.events)
    if tamper: tamper(t, None)
    return (Path(env['CODEX_HOME'])/'config.toml').read_text()+(t.d/'.codex/hooks.json').read_text()


def fingerprint(provider, t, tamper=None, limits=None, version='v1'):
    return client.freeze(t.d, generated(provider, t, tamper), version, limits or {'max_turns': 50}, t.events)['sha256']


def redirect_events(t, opts):
    """Point one instrumented command at a destination other than this trial's event log."""
    if opts is not None:
        path = t.d/'.claude/settings.json'
        text = path.read_text()
        assert str(t.events) in text
        path.write_text(text.replace(str(t.events), '/tmp/elsewhere/session.events', 1))
        return
    path = t.d/'.codex/hooks.json'
    text = path.read_text()
    assert str(t.events) in text
    path.write_text(text.replace(str(t.events), '/tmp/elsewhere/session.events', 1))


def change_hook(t, opts):
    """Swap one hook command for another, leaving the destination alone."""
    path = t.d/('.claude/settings.json' if opts is not None else '.codex/hooks.json')
    obj = json.loads(path.read_text())
    groups = next(iter(obj['hooks'].values()))
    groups[0]['hooks'][0]['command'] += ' --extra'
    path.write_text(json.dumps(obj))


class Fingerprints(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        saved = (client.LEVEL, client.MODEL, client.arm, client.DEV, dict(client.RECORD))
        def restore():
            client.LEVEL, client.MODEL, client.arm, client.DEV = saved[:4]
            client.RECORD.clear(); client.RECORD.update(saved[4])
        self.addCleanup(restore)
        # Claude embeds the event log only in its development-mode typecheck hooks; Codex always does.
        client.DEV = True
        FakeCodexHome(self.stack)
        self.root = harness_root(self.stack)
        self.stack.enter_context(mock.patch.dict(os.environ))
        os.environ.pop('HARBOR_FROZEN_DIR', None)

    def trials(self):
        return Trial(self.stack, 'job-a', 'trial-1'), Trial(self.stack, 'job-b', 'trial-7')

    def test_generated_configs_embed_the_trial_event_log(self):
        # The precondition this task exists for: without it, the rest proves nothing.
        for provider in ('claude', 'codex'):
            with self.subTest(provider=provider):
                t = Trial(self.stack)
                self.assertIn(str(t.events), generated(provider, t))
                self.assertFalse(str(t.events).startswith(str(t.d.parent.parent)))

    def test_trials_differing_only_in_roots_and_event_logs_match(self):
        for provider in ('claude', 'codex'):
            with self.subTest(provider=provider):
                a, b = self.trials()
                self.assertEqual(fingerprint(provider, a), fingerprint(provider, b))

    def test_real_changes_still_change_the_fingerprint(self):
        for provider in ('claude', 'codex'):
            with self.subTest(provider=provider):
                a, b = self.trials()
                want = fingerprint(provider, a)
                cases = dict(redirected_events=dict(tamper=redirect_events), hook=dict(tamper=change_hook),
                             limits=dict(limits={'max_turns': 51}), version=dict(version='v2'))
                for name, kw in cases.items():
                    with self.subTest(provider=provider, change=name):
                        b = Trial(self.stack, 'job-b', f'trial-{name}')
                        self.assertNotEqual(fingerprint(provider, b, **kw), want)
                with self.subTest(provider=provider, change='model'):
                    b = Trial(self.stack, 'job-b', 'trial-model')
                    text = generated(provider, b)
                    client.MODEL = 'other-model'
                    self.assertNotEqual(client.freeze(b.d, text, 'v1', {'max_turns': 50}, b.events)['sha256'], want)

    def test_frozen_run_accepts_a_moved_log_and_rejects_a_redirect(self):
        frozen = self.stack.enter_context(tempfile.TemporaryDirectory())
        os.environ['HARBOR_FROZEN_DIR'] = frozen
        for provider in ('claude', 'codex'):
            with self.subTest(provider=provider):
                a, b = self.trials()
                fingerprint(provider, a)                  # pins
                fingerprint(provider, b)                  # a moved log is the same harness
                c = Trial(self.stack, 'job-c', 'trial-3')
                with self.assertRaises(client.HarnessInvalid):
                    fingerprint(provider, c, tamper=redirect_events)

    def test_source_changes_still_change_the_fingerprint(self):
        """The staged Minsky files are part of the fingerprint; editing one must not be masked."""
        for provider in ('claude', 'codex'):
            with self.subTest(provider=provider):
                want = fingerprint(provider, Trial(self.stack, 'job-a', 'trial-1'))
                hooks = self.root/('.claude/hooks' if provider == 'claude' else '.codex/hooks')
                victim = sorted(p for p in hooks.rglob('*') if p.is_file())[0]
                original = victim.read_text()
                victim.write_text(original+'\n// changed\n')
                try:
                    self.assertNotEqual(fingerprint(provider, Trial(self.stack, 'job-b', 'trial-2')), want)
                finally:
                    victim.write_text(original)


class Roots(unittest.TestCase):
    def test_root_is_the_checkout_holding_the_runner(self):
        self.assertEqual(client.ROOT, CHECKOUT)

    def test_a_relocated_checkout_resolves_its_own_root(self):
        """Copy the runner into an unrelated tree and import it there. The copy must resolve its
        own tree, never the operator's main checkout or this one."""
        with tempfile.TemporaryDirectory() as tmp:
            moved = Path(tmp).resolve()/'pinned-checkout'
            shutil.copytree(CHECKOUT/'evals/agent', moved/'evals/agent',
                            ignore=shutil.ignore_patterns('__pycache__', 'test_*'))
            code = 'import sys; sys.path.insert(0, sys.argv[1]); from agent import client; print(client.ROOT)'
            out = subprocess.run([sys.executable, '-I', '-c', code, str(moved/'evals')], capture_output=True,
                                 text=True, timeout=60, env=dict(os.environ, HOME=tmp))
            self.assertEqual(out.returncode, 0, out.stderr)
            self.assertEqual(Path(out.stdout.strip()), moved)

    def test_no_runner_file_names_a_home_relative_checkout(self):
        for path in sorted(p for p in (CHECKOUT/'evals/agent').glob('*.py') if not p.name.startswith('test_')):
            with self.subTest(file=path.name):
                self.assertFalse('Projects/minsky' in path.read_text(), f'{path.name} names a home-relative checkout')


if __name__ == '__main__':
    unittest.main()
