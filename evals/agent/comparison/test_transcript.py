"""A session's transcript: the hooks must be able to read it, and nothing else of the client's folder.

No model, no Docker, no network. The transcripts here are made up and lie in a made-up home folder."""
import io, json, os, re, shutil, subprocess, unittest
from pathlib import Path
from unittest import mock

from agent.comparison import run, seeded, test_run
from agent.comparison.test_run import SANDBOX, stream

REPO = Path(__file__).resolve().parents[3]
GUARD = REPO / '.claude/hooks/check-task-spec-read.ts'
ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
BUN = shutil.which('bun')


def slug(d):
    """The client's name for the folder of a session that runs in D: the folder's path, with every
    character that is no letter or digit written as `-`."""
    return re.sub(r'[^A-Za-z0-9]', '-', os.path.realpath(d))


def client_folder(home, d):
    """Where a client with the home folder HOME keeps the transcripts by itself: what Minsky's
    ingestion watches."""
    return Path(home) / '.claude/projects' / slug(d)


def config_folder(d):
    """Where the client of a comparison session that runs in D is told to keep them: in the trial
    folder, two folders above D."""
    return Path(os.path.realpath(d)).parents[1] / 'client-config/projects' / slug(d)


def made_up(folder, *tools):
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / f'{ID}.jsonl'
    lines = [dict(type='assistant', message=dict(role='assistant', content=[
        dict(type='tool_use', id=f't{i}', name=name, input=args)])) for i, (name, args) in enumerate(tools)]
    lines = [dict(type='user', message=dict(role='user', content='made-up request')), *lines]
    path.write_text(''.join(json.dumps(line) + '\n' for line in lines))
    return path


@unittest.skipUnless(SANDBOX and BUN, 'needs macOS sandbox-exec and bun')
class Guard(test_run.Case):
    """The project's real task-spec guard, run as a session runs it: under the comparison's profile, with
    the transcript where the client writes it."""

    def decision(self, *tools):
        root, d = self.trial()
        home = self.tmp / 'home'
        path = made_up(config_folder(d), *tools)
        (root / 'minsky-home').mkdir()
        profile = run.write_profile(root, None, runner=REPO, home=home)
        event = dict(hook_event_name='PreToolUse', tool_name='mcp__minsky__session_start', tool_input=dict(task='mt#1'),
                     session_id=ID, transcript_path=str(path), cwd=str(d))
        env = dict(PATH=os.environ['PATH'], HOME=str(root / 'minsky-home'), CLAUDE_PROJECT_DIR=str(REPO))
        got = subprocess.run([*run.sandboxed(profile), BUN, '--no-env-file', str(GUARD)], input=json.dumps(event),
                             cwd=d, env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(got.returncode, 0, got.stderr[-800:])
        said = json.loads(got.stdout) if got.stdout.strip() else {}
        return said.get('hookSpecificOutput', {}).get('permissionDecision', 'allow')

    def test_a_start_after_the_spec_was_read_is_not_refused(self):
        self.assertEqual(self.decision(('mcp__minsky__tasks_spec_get', dict(taskId='mt#1'))), 'allow')

    def test_a_start_without_a_read_is_still_refused(self):
        self.assertEqual(self.decision(('mcp__minsky__tasks_get', dict(taskId='mt#1'))), 'deny')


class Opened(test_run.Case):
    @unittest.skipUnless(SANDBOX, 'needs macOS sandbox-exec')
    def test_the_profile_lets_the_own_transcript_be_read_and_nothing_else_of_the_clients_folder(self):
        root, d = self.trial()
        home = self.tmp / 'home'
        own = config_folder(d)
        transcript = made_up(own)
        (own / ID / 'subagents').mkdir(parents=True)
        live = client_folder(home, d)
        others = [made_up(live), made_up(live.with_name('other'))]
        for name in ('.claude/history.jsonl', '.claude/settings.json', '.claude.json'):
            (home / name).write_text('made up\n')
            others.append(home / name)
        # What else the client keeps in its config folder, the account it is signed in to among it.
        kept = d.parents[1] / 'client-config/.claude.json'
        kept.write_text('made up\n')
        others.append(kept)
        box = run.sandboxed(run.write_profile(root, None, runner=self.checkout, home=home))

        def ok(*argv):
            return subprocess.run(box + list(argv), capture_output=True, timeout=30).returncode == 0

        self.assertTrue(ok('/bin/cat', str(transcript)))
        self.assertTrue(ok('/bin/ls', str(own / ID / 'subagents')))
        for path in others:
            self.assertFalse(ok('/bin/cat', str(path)), path)
        self.assertFalse(ok('/bin/ls', str(home / '.claude/projects')), 'the other chats are not listed')
        self.assertFalse(ok('/usr/bin/touch', str(own / 'new')), 'nothing is written')
        self.assertFalse(ok('/bin/sh', '-c', f'echo x >> "{transcript}"'), 'the transcript is not changed')

    def test_the_client_is_left_to_write_a_transcript(self):
        root, d = self.trial()
        run.stage_arm(d, 'today', self.short)
        opts = run.options(d, root / 'session', self.MODEL, run.write_profile(root, 5433), self.minsky)
        self.assertNotIn('--no-session-persistence', opts)


class Kept(test_run.Case):
    """run.session: the client writes its transcript into the trial folder, not where the live Minsky
    reads transcripts, and a session with hooks that left none is not counted."""

    def session(self, launch, **kw):
        return test_run.Sessions.session(self, launch, **kw)

    def folder(self):
        """The live home's folder for this session."""
        return client_folder(self.tmp / 'home', self.tmp / 'counted' / 'work' / 'repo')

    def writes(self, then=None, live=False):
        def launch(opts, d, env, base, prompt):
            trial = Path(os.path.realpath(self.tmp / 'counted'))
            self.assertEqual((env.get('CLAUDE_CONFIG_DIR'), env.get('CLAUDE_SECURESTORAGE_CONFIG_DIR')),
                             (str(trial / 'client-config'), ''))
            made_up(client_folder(self.tmp / 'home', d) if live else Path(env['CLAUDE_CONFIG_DIR']) / 'projects' / slug(d))
            (d / '.pilot-started').write_text('made up\n')
            if then:
                raise then
            events = stream()
            events[0] = dict(events[0], session_id=ID)
            return 2.0, events
        return launch

    def test_the_transcript_is_moved_into_the_trial_folder(self):
        got = self.session(self.writes())
        self.assertTrue((self.tmp / 'counted' / 'transcript' / f'{ID}.jsonl').is_file())
        self.assertFalse(self.folder().exists())
        self.assertEqual(got['transcript'], dict(written=True))

    def test_it_is_moved_when_the_client_died_too(self):
        got = self.session(self.writes(RuntimeError('Process failed')))
        self.assertTrue((self.tmp / 'counted' / 'transcript' / f'{ID}.jsonl').is_file())
        self.assertFalse(self.folder().exists())
        self.assertFalse(got['harness']['valid'])

    def test_a_session_with_hooks_and_no_transcript_is_not_valid(self):
        def launch(opts, d, env, base, prompt):
            (d / '.pilot-started').write_text('made up\n')
            return 2.0, stream()

        got = self.session(launch)
        self.assertEqual(got['transcript'], dict(written=False))
        self.assertFalse(got['harness']['valid'])
        self.assertIn('no transcript', got['harness']['why'])

    def test_a_client_that_wrote_into_the_live_home_is_taken_out_of_it_and_not_counted(self):
        got = self.session(self.writes(live=True))
        self.assertFalse(self.folder().exists())
        self.assertTrue((self.tmp / 'counted' / 'transcript-from-live-home' / f'{ID}.jsonl').is_file())
        self.assertFalse(got['harness']['valid'])
        self.assertIn('into the live home', got['harness']['why'])

    def test_an_error_while_the_transcript_is_moved_still_leaves_a_record(self):
        with mock.patch.object(run.transcript.shutil, 'move', side_effect=OSError('made up: no room')):
            got = self.session(self.writes())
        saved = json.loads((self.tmp / 'counted' / 'record.json').read_text())
        self.assertEqual((saved['harness']['valid'], saved['transcript']['written']), (False, False))
        self.assertIn('made up: no room', got['harness']['why'])

    def test_hooks_on_and_no_guard_among_the_staged_hooks_starts_no_model(self):
        def never(*a):
            raise AssertionError('the model was started')

        with mock.patch.object(run.transcript, 'check_guard', test_run.CHECK_GUARD), \
                self.assertRaisesRegex(run.client.HarnessInvalid, 'no hook .* starts the task-spec guard'):
            self.session(never)

    def test_a_folder_that_exists_before_the_start_starts_no_model(self):
        before = made_up(self.folder())

        def never(*a):
            raise AssertionError('the model was started')

        with self.assertRaisesRegex(run.client.HarnessInvalid, 'exists before the session'):
            self.session(never)
        self.assertTrue(before.is_file(), 'what was there is left alone')


@unittest.skipUnless(SANDBOX and BUN, 'needs macOS sandbox-exec and bun')
class DryCheck(test_run.Case):
    """The check before a run: the staged guard, a made-up transcript in the real place."""

    def project(self, broken=False):
        """A staged folder whose settings start the real guard, wrapped as `run.options` wraps a hook."""
        root, d = self.trial()
        home = self.tmp / 'home'
        (root / 'minsky-home').mkdir()
        profile = run.write_profile(root, None, runner=REPO, home=home)
        if broken:  # the transcripts closed to the hooks
            profile.write_text(profile.read_text() + f'(deny file-read* (subpath "{os.path.realpath(root)}/client-config"))\n')
        (d / '.claude').mkdir()
        command = (f"HOME='{root / 'minsky-home'}' CLAUDE_PROJECT_DIR='{REPO}' /usr/bin/sandbox-exec -f "
                   f"'{profile}' {BUN} --no-env-file {GUARD}")
        (d / '.claude/settings.json').write_text(json.dumps(dict(hooks=dict(PreToolUse=[dict(
            matcher='*', hooks=[dict(type='command', command=command)])]))))
        return d

    def test_a_read_that_the_guard_sees_is_ready_and_the_folder_is_gone_afterwards(self):
        d = self.project()
        line, problems = test_run.CHECK_GUARD(d, dict(os.environ), 'mt#1')
        self.assertEqual(problems, [])
        self.assertIn('refuses a start without a read of the spec: yes; after a read: no', line)
        self.assertFalse(config_folder(d).exists())
        self.assertFalse(client_folder(self.tmp / 'home', d).exists(), 'nothing for the live ingestion to find')

    def test_the_made_up_transcript_is_never_written_into_the_live_home(self):
        d, seen = self.project(), []
        real = run.transcript.refused

        def watched(command, d, env, path, task):
            seen.append(Path(path))
            return real(command, d, env, path, task)

        with mock.patch.object(run.transcript, 'refused', watched):
            test_run.CHECK_GUARD(d, dict(os.environ), 'mt#1')
        self.assertEqual({path.parent for path in seen}, {config_folder(d)})

    def test_a_guard_that_cannot_read_the_transcript_is_a_problem(self):
        d = self.project(broken=True)
        _, problems = test_run.CHECK_GUARD(d, dict(os.environ), 'mt#1')
        self.assertEqual(len(problems), 1)
        self.assertIn('after a read', problems[0])

    def test_no_guard_among_the_staged_hooks_is_a_problem_unless_hooks_are_off(self):
        _, d = self.trial()
        (d / '.claude').mkdir()
        (d / '.claude/settings.json').write_text(json.dumps(dict(hooks={})))
        line, problems = test_run.CHECK_GUARD(d, dict(os.environ), 'mt#1')
        self.assertEqual(len(problems), 1, line)
        self.assertEqual(test_run.CHECK_GUARD(d, dict(os.environ), 'mt#1', hooks=False)[1], [])


class Arms(test_run.Case):
    """The dry run judges the guard of both arms."""

    def test_a_guard_that_is_blind_in_the_short_arm_alone_is_not_ready(self):
        def check(d, env, task, hooks=True):
            short = 'short-arm' in str(d)
            return f'made-up guard line, {"blind" if short else "seeing"}', ['made-up: blind guard'] if short else []

        root, out = self.tmp / 'dry', io.StringIO()
        root.mkdir()
        with mock.patch.object(run.transcript, 'check_guard', check):
            got = run.dry(self.short, root, out=out, project=test_run.fake_project, minsky=self.minsky, sandbox=SANDBOX)
        self.assertEqual(got['problems'], ['in the short arm: made-up: blind guard'])
        self.assertIn('NOT READY for a session: in the short arm: made-up: blind guard', out.getvalue())
        self.assertIn('made-up guard line, seeing (today arm)', out.getvalue())
        self.assertIn('made-up guard line, blind (short arm)', out.getvalue())


def load_tests(loader, tests, pattern):
    return seeded(tests)
