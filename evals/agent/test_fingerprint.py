"""mt#5457: frozen-run fingerprints from the real Claude and Codex trial paths.

Harbor writes each trial's event log under its own job directory, outside the disposable task checkout,
and both clients embed that path in their generated hook and MCP commands. Two trials of one unchanged
harness must fingerprint identically; any real change must not. Every fingerprint here is the one
client.claude() or client.codex() computes on its way to launching the model, which a double stops.
Offline: no model, no Docker, no network, and no read of any checkout but a temporary copy of this one."""
import json, os, shlex, shutil, subprocess, sys, tempfile, unittest
from contextlib import ExitStack
from pathlib import Path
from unittest import mock
from agent import client

CHECKOUT = Path(__file__).resolve().parents[2]
LEVELS = {'claude': 'haiku', 'codex': 'luna'}


class Launched(Exception):
    """Raised in place of starting the model."""


class Trial:
    """One trial laid out as Harbor lays it out: a temporary task checkout, and the event log under a
    separate job directory. Names may carry spaces and non-ASCII, as real paths can."""

    def __init__(self, stack, job='job-a', trial='trial-1', src='src'):
        self.tmp = Path(stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        # The trial root (client.freeze's d.parent.parent) is tmp/SRC; a space in SRC changes its quoting.
        self.d = self.tmp/src/'sessions'/'task'
        self.d.mkdir(parents=True)
        self.base = self.tmp/'jobs'/job/trial/'agent'/'session'
        self.base.parent.mkdir(parents=True)
        self.events = self.base.with_suffix('.events')


def signed_in(stack):
    """A signed-in Claude and Codex account, without the operator's real ones."""
    home = Path(stack.enter_context(tempfile.TemporaryDirectory()))
    (home/'.codex').mkdir()
    (home/'.codex/auth.json').write_text(json.dumps({'auth_mode': 'chatgpt'}))
    (home/'.codex/hooks.json').write_text('{}')
    (home/'.claude.json').write_text(json.dumps({'oauthAccount': {'hasExtraUsageEnabled': False}}))
    stack.enter_context(mock.patch.object(client.Path, 'home', lambda: home))
    replies = {('claude', 'auth', 'status'): json.dumps(dict(authMethod='claude.ai', subscriptionType='max', apiProvider='firstParty')),
               ('codex', 'login', 'status'): 'Logged in using ChatGPT',
               ('claude', '--version'): 'claude 9.9.9', ('codex', '--version'): 'codex 9.9.9'}
    real = subprocess.run
    def run(args, *a, **k):
        for key, out in replies.items():
            if tuple(args[:len(key)]) == key:
                return subprocess.CompletedProcess(args, 0, out, '')
        return real(args, *a, **k)
    stack.enter_context(mock.patch.object(client.sp, 'run', side_effect=run))


def harness_root(stack, name='pinned checkout'):
    """A copy of the files the Minsky arms stage, as a pinned checkout would hold them, at a path with a
    space. Every one is tracked (mt#5459), so the copy is of this checkout's own inputs."""
    root = Path(stack.enter_context(tempfile.TemporaryDirectory())).resolve()/name
    for rel in sorted(set(client.MINSKY_FILES['haiku']) | set(client.MINSKY_FILES['luna'])):
        src, dst = CHECKOUT/rel, root/rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        (shutil.copytree if src.is_dir() else shutil.copyfile)(src, dst)
    stack.enter_context(mock.patch.object(client, 'ROOT', root))
    return root


def run_trial(provider, t, tamper=None):
    """Run the provider's Minsky arm as client.py's main does, up to the model launch. Returns what
    freeze() hashed and the fingerprint. TAMPER(generated) edits the configuration on its way into
    freeze(), as a changed harness would; the events argument is always the provider's own."""
    level = LEVELS[provider]
    client.LEVEL, client.MODEL, client.arm = level, client.MODELS[level], 'minsky'
    client.RECORD.clear()
    client.stage(t.d, level)
    env = client.environment(t.d.parent.parent)
    seen, real = {}, client.freeze
    def freeze(d, generated, *a):
        seen['generated'] = generated = tamper(generated) if tamper else generated
        seen['args'] = a
        return real(d, generated, *a)
    with mock.patch.object(client, 'freeze', freeze), mock.patch.object(client, 'runproc', side_effect=Launched):
        try:
            getattr(client, provider)(t.d, True, env, t.base, 'prompt')
        except Launched:
            pass
        else:
            raise AssertionError('the model would have started without a fingerprint check')
    return seen, client.RECORD['harness_fingerprint']['sha256']


def fingerprint(provider, t, tamper=None):
    return run_trial(provider, t, tamper)[1]


def commands(generated):
    """Every hook command string in the generated configuration."""
    hooks = generated.get('settings') or generated.get('hooks') or {}
    return [h['command'] for groups in hooks['hooks'].values() for g in groups for h in g['hooks']]


def rewrite(generated, old, new, count=1):
    """Replace OLD with NEW in the first COUNT hook commands that contain it."""
    out = json.loads(json.dumps(generated))
    hooks = out.get('settings') or out.get('hooks')
    for groups in hooks['hooks'].values():
        for g in groups:
            for h in g['hooks']:
                if count and old in h['command']:
                    h['command'], count = h['command'].replace(old, new), count-1
    assert count == 0, f'{old} not found'
    return out


def rewrite_literal(generated, old, new):
    """Replace the first list element equal to OLD with NEW, inside nested JSON strings too (Claude's
    --mcp-config argument is one). Literal argv: no shell meaning, so its characters are its value."""
    done = []
    def walk(x):
        if isinstance(x, dict):
            return {k: walk(v) for k, v in x.items()}
        if isinstance(x, list):
            out = []
            for v in x:
                if v == old and not done:
                    done.append(1)
                    out.append(new)
                else:
                    out.append(walk(v))
            return out
        if isinstance(x, str) and x[:1] in '{[':
            try:
                return json.dumps(walk(json.loads(x)))
            except ValueError:
                return x
        return x
    out = walk(generated)
    assert done, f'{old} not found'
    return out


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
        signed_in(self.stack)
        self.root = harness_root(self.stack)
        self.stack.enter_context(mock.patch.dict(os.environ))
        os.environ.pop('HARBOR_FROZEN_DIR', None)

    def trials(self):
        # The second trial's root and event log carry spaces and non-ASCII, which change how a hook
        # command quotes them and how JSON escapes them.
        return Trial(self.stack, 'job-a', 'trial-1'), Trial(self.stack, 'jöb b', 'trial 7', 'src dïr')

    def test_development_protocol_is_recorded_and_fingerprinted(self):
        # mt#5470: a frozen run pins one fingerprint, so a trial under another prompt protocol refuses to pool.
        t = Trial(self.stack, 'job-a', 'trial-1')
        os.environ['HARBOR_DEV_PROTOCOL'] = 'unguided-1'
        first = fingerprint('claude', t)
        self.assertEqual(client.RECORD['harness_fingerprint']['parts']['dev_protocol'], 'unguided-1')
        self.assertEqual(client.metrics({})['dev_protocol'], 'unguided-1')
        os.environ['HARBOR_DEV_PROTOCOL'] = 'other'
        self.assertNotEqual(fingerprint('claude', Trial(self.stack, 'job-a', 'trial-1')), first)
        client.DEV = False
        self.assertIsNone(client.dev_protocol())

    def test_generated_configs_embed_the_trial_event_log(self):
        # The precondition this task exists for: without it, the rest proves nothing.
        for provider in LEVELS:
            with self.subTest(provider=provider):
                t = Trial(self.stack, 'jöb b', 'trial 7')
                seen, _ = run_trial(provider, t)
                self.assertTrue(any(str(t.events) in shlex.split(c) for c in commands(seen['generated'])))
                self.assertFalse(str(t.events).startswith(str(t.d.parent.parent)))
                self.assertEqual(seen['args'][-1], t.events, 'the provider passes its own event log to freeze()')

    def test_trials_differing_only_in_roots_and_event_logs_match(self):
        for provider in LEVELS:
            with self.subTest(provider=provider):
                a, b = self.trials()
                self.assertEqual(fingerprint(provider, a), fingerprint(provider, b))

    def test_real_changes_still_change_the_fingerprint(self):
        for provider in LEVELS:
            with self.subTest(provider=provider):
                want = fingerprint(provider, Trial(self.stack, 'job-a', 'trial-1'))
                cases = {
                    'redirected_events': lambda t: lambda g: rewrite(g, str(t.events), '/tmp/elsewhere/session.events'),
                    'shared_prefix_destination': lambda t: lambda g: rewrite(g, str(t.events), str(t.events)+'.bak'),
                    'hook_command': lambda t: lambda g: rewrite(g, '.ts', '.ts --extra'),
                }
                for name, make in cases.items():
                    with self.subTest(provider=provider, change=name):
                        t = Trial(self.stack, 'jöb b', f'trial {name}')
                        self.assertNotEqual(fingerprint(provider, t, make(t)), want)
                # run_trial selects MODEL from MODELS, so the model changes through that table.
                settings = {'model': lambda: mock.patch.dict(client.MODELS, {LEVELS[provider]: 'other-model'}),
                            'effort': lambda: mock.patch.object(client, 'EFFORT', 'low'),
                            'limits': lambda: mock.patch.object(client, 'TIMEOUT', 1)}
                for name, change in settings.items():
                    with self.subTest(provider=provider, change=name), change():
                        self.assertNotEqual(fingerprint(provider, Trial(self.stack, 'jöb b', f'trial {name}')), want)

    def test_frozen_run_accepts_a_moved_log_and_rejects_a_redirect(self):
        frozen = self.stack.enter_context(tempfile.TemporaryDirectory())
        os.environ['HARBOR_FROZEN_DIR'] = frozen
        for provider in LEVELS:
            with self.subTest(provider=provider):
                a, b = self.trials()
                fingerprint(provider, a)                  # pins
                fingerprint(provider, b)                  # a moved log is the same harness
                c = Trial(self.stack, 'job-c', 'trial-3')
                with self.assertRaises(client.HarnessInvalid):
                    fingerprint(provider, c, lambda g: rewrite(g, str(c.events), '/tmp/elsewhere/session.events'))

    def test_quoting_outside_the_per_trial_words_still_counts(self):
        """Only the words naming the log or the trial root are canonicalised. An unquoted glob after the
        log expands filenames, and a quoted one passes literal text; they must not fingerprint alike."""
        for provider in LEVELS:
            with self.subTest(provider=provider):
                a, b = self.trials()
                # The commands are built with shlex.join, so the log appears in its quoted form.
                qa, qb = shlex.quote(str(a.events)), shlex.quote(str(b.events))
                glob = fingerprint(provider, a, lambda g: rewrite(g, qa, qa+' *.ts'))
                literal = fingerprint(provider, b, lambda g: rewrite(g, qb, qb+" '*.ts'"))
                self.assertNotEqual(glob, literal)
                # ...while the same unquoted glob behind either trial's log is the same harness.
                c = Trial(self.stack, 'jöb c', 'trial 9', 'src c')
                qc = shlex.quote(str(c.events))
                self.assertEqual(fingerprint(provider, c, lambda g: rewrite(g, qc, qc+' *.ts')), glob)

    def test_frozen_run_accepts_a_differently_quoted_trial_root(self):
        """A trial root that needs shell quoting is still the same harness."""
        os.environ['HARBOR_FROZEN_DIR'] = self.stack.enter_context(tempfile.TemporaryDirectory())
        for provider in LEVELS:
            with self.subTest(provider=provider):
                plain = Trial(self.stack, 'job-a', 'trial-1', 'src')
                spaced = Trial(self.stack, 'job-a', 'trial-2', "src d'ir")
                seen, _ = run_trial(provider, plain)
                fingerprint(provider, spaced)  # raises HarnessInvalid if the quoted root changed the hash
                if provider == 'claude':
                    home = client.sq(plain.tmp/'src'/'minsky-home')
                    self.assertTrue(any(f'HOME={home} ' in c for c in commands(seen['generated'])))

    def test_frozen_run_rejects_a_quoting_change_inside_the_trial_home_operand(self):
        """Quoted, $USER is literal text; unquoted, the shell expands it. Only the root inside the operand
        is normalised, so the two HOME values are different harnesses."""
        os.environ['HARBOR_FROZEN_DIR'] = self.stack.enter_context(tempfile.TemporaryDirectory())
        a, b, c = (Trial(self.stack, 'job-a', f'trial-{n}') for n in (1, 2, 3))
        home = lambda t: t.d.parent.parent/'minsky-home'
        quoted = lambda t: lambda g: rewrite(g, f'HOME={client.sq(home(t))}', f"HOME={client.sq(str(home(t))+'-$USER')}")
        fingerprint('claude', a, quoted(a))      # pins
        fingerprint('claude', b, quoted(b))      # the same edit behind another root is the same harness
        with self.assertRaises(client.HarnessInvalid):
            fingerprint('claude', c, lambda g: rewrite(g, f'HOME={client.sq(home(c))}', f'HOME={home(c)}-$USER'))

    def test_frozen_run_rejects_quote_characters_in_a_literal_argument(self):
        """An argv element is passed as written, so quote characters around a path are part of its value:
        the event log for Codex's MCP server, the trial HOME for Claude's."""
        os.environ['HARBOR_FROZEN_DIR'] = self.stack.enter_context(tempfile.TemporaryDirectory())
        target = {'codex': lambda t: str(t.events), 'claude': lambda t: f"HOME={t.d.parent.parent/'minsky-home'}"}
        wrap = {'codex': lambda v: f"'{v}'", 'claude': lambda v: v.replace('HOME=', "HOME='", 1)+"'"}
        for provider in LEVELS:
            with self.subTest(provider=provider):
                a, b = self.trials()
                fingerprint(provider, a)                  # pins
                with self.assertRaises(client.HarnessInvalid):
                    fingerprint(provider, b, lambda g: rewrite_literal(g, target[provider](b), wrap[provider](target[provider](b))))

    def test_source_changes_still_change_the_fingerprint(self):
        """The staged Minsky files are part of the fingerprint; editing one must not be masked."""
        for provider in LEVELS:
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

    # mt#6466: the project starts one tracked script outside the generated hook tree.
    def test_compile_hook_and_its_import_are_pinned(self):
        want = fingerprint('claude', Trial(self.stack))
        for rel in client.CLAUDE_COMPILE_INPUTS:
            with self.subTest(rel=rel):
                path = self.root/rel
                original = path.read_bytes()
                path.write_bytes(original + b'\n// changed\n')
                try:
                    self.assertNotEqual(fingerprint('claude', Trial(self.stack)), want)
                finally:
                    path.write_bytes(original)

    def test_only_plain_project_commands_and_the_session_start_bootstrap_are_accepted(self):
        prefix = '$CLAUDE_PROJECT_DIR/'
        bootstrap, hook = prefix+client.CLAUDE_COMPILE_HOOK, prefix+'.claude/hooks/session-start.ts'
        trial = Trial(self.stack)
        cfg = trial.d/'.claude/settings.json'
        cfg.parent.mkdir()
        for event, command in [('Stop', bootstrap), *(('SessionStart', cmd) for cmd in (
                prefix+'scripts/other.ts', bootstrap+' --extra', bootstrap+' && true',
                prefix+'scripts/../scripts/ensure-compiled.ts', prefix+'.claude/hooks/../../outside.ts',
                prefix+'.claude/hooks/missing.ts', hook+' --extra', hook+'; true', hook+'\n'))]:
            with self.subTest(event=event, command=command):
                cfg.write_text(json.dumps({'hooks': {event: [{'hooks': [dict(type='command', command=command)]}]}}))
                with self.assertRaises(client.HarnessInvalid):
                    client.claude_options(trial.d, True, trial.base)

    def test_linked_hook_or_compiler_input_cannot_escape_the_checkout(self):
        outside = self.root.parent/'outside.ts'
        outside.write_text('// outside the checkout')
        for rel in (*client.CLAUDE_COMPILE_INPUTS, '.claude/hooks/session-start.ts'):
            with self.subTest(rel=rel):
                path = self.root/rel
                saved = path.rename(path.with_suffix('.saved'))
                try:
                    with self.assertRaises(client.HarnessInvalid):  # missing
                        fingerprint('claude', Trial(self.stack))
                    path.symlink_to(outside)
                    with self.assertRaises(client.HarnessInvalid):
                        fingerprint('claude', Trial(self.stack))
                finally:
                    saved.replace(path)

    def test_cannot_stage_an_uncompiled_harness(self):
        (self.root/'.claude/hooks').rename(self.root/'missing-hooks')
        with self.assertRaises(client.HarnessInvalid):
            client.stage(Trial(self.stack).d, 'haiku')

    def test_hook_commands_name_the_relocated_checkout_as_single_words(self):
        """Every hook is a single shell word, and SessionStart must still set the activation marker."""
        for provider in LEVELS:
            with self.subTest(provider=provider):
                t = Trial(self.stack, 'job a', 'trial 1')
                seen, _ = run_trial(provider, t)
                hook_dir = self.root/f'.{provider}/hooks'
                bootstrap = self.root/client.CLAUDE_COMPILE_HOOK
                compile_commands = []
                for c in commands(seen['generated']):
                    words = shlex.split(c)
                    # Only the tracked SessionStart bootstrap lives outside the generated hooks.
                    if provider == 'claude' and str(bootstrap) in words:
                        compile_commands.append(words[-2:])
                        self.assertTrue(bootstrap.is_file())
                        self.assertIn('/usr/bin/sandbox-exec', words)
                    else:
                        self.assertTrue(any(Path(w).parent == hook_dir and Path(w).is_file() for w in words), c)
                if provider == 'claude':
                    self.assertEqual(compile_commands, [[str(bootstrap), '</dev/null']])
                    start = [c for c in commands(seen['generated']) if '/session-start.ts' in c]
                    self.assertTrue(start and all(c.endswith('touch "$CLAUDE_PROJECT_DIR/.pilot-started"') for c in start))


class Roots(unittest.TestCase):
    def test_root_is_the_checkout_holding_the_runner(self):
        self.assertEqual(client.ROOT, CHECKOUT)

    def test_dev_controls_and_their_pin_read_the_same_checkout(self):
        """verify_dev.py runs hp.ROOT's typecheck hooks and pins them with hook_pin(hp.ROOT)."""
        from agent import harness_preflight as hp
        self.assertEqual(hp.ROOT, client.ROOT)
        for rel in hp.PINNED_HOOKS:
            self.assertTrue((hp.ROOT/rel).is_file(), rel)
        text = (CHECKOUT/'evals/agent/verify_dev.py').read_text()
        self.assertIn("path=hp.ROOT/f'.{provider}/hooks/typecheck-on-{kind}.ts'", text)

    def test_a_relocated_checkout_resolves_its_own_root(self):
        """Copy the runner into an unrelated tree whose path has a space, and import it there with HOME
        elsewhere. The copy must resolve its own tree, never the operator's main checkout or this one."""
        with tempfile.TemporaryDirectory() as tmp:
            moved = Path(tmp).resolve()/'pinned checkout'
            shutil.copytree(CHECKOUT/'evals/agent', moved/'evals/agent',
                            ignore=shutil.ignore_patterns('__pycache__', 'test_*'))
            code = ('import sys; sys.path.insert(0, sys.argv[1]); from agent import client, harness_preflight as hp;'
                    ' print(client.ROOT); print(hp.ROOT)')
            out = subprocess.run([sys.executable, '-I', '-c', code, str(moved/'evals')], capture_output=True,
                                 text=True, timeout=60, env=dict(os.environ, HOME=tmp))
            self.assertEqual(out.returncode, 0, out.stderr)
            self.assertEqual([Path(l) for l in out.stdout.split('\n') if l], [moved, moved])

    def test_no_runner_file_names_a_home_relative_checkout(self):
        for path in sorted(p for p in (CHECKOUT/'evals/agent').glob('*.py') if not p.name.startswith('test_')):
            with self.subTest(file=path.name):
                self.assertFalse('Projects/minsky' in path.read_text(), f'{path.name} names a home-relative checkout')


if __name__ == '__main__':
    unittest.main()
