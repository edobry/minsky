"""A session's transcript: the hooks must be able to read it, and nothing else of the client's folder.

No model, no Docker, no network. The transcripts here are made up and lie in a made-up home folder."""
import json, os, re, shutil, subprocess, unittest
from pathlib import Path
from unittest import mock

from agent.comparison import run, seeded, test_run
from agent.comparison.test_run import SANDBOX, stream

REPO = Path(__file__).resolve().parents[3]
GUARD = REPO / '.claude/hooks/check-task-spec-read.ts'
ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
BUN = shutil.which('bun')


def client_folder(home, d):
    """Where the client keeps the transcripts of a session that runs in D: the folder's path, with every
    character that is no letter or digit written as `-`."""
    return Path(home) / '.claude/projects' / re.sub(r'[^A-Za-z0-9]', '-', os.path.realpath(d))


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
        path = made_up(client_folder(home, d), *tools)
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
        own = client_folder(home, d)
        transcript = made_up(own)
        (own / ID / 'subagents').mkdir(parents=True)
        others = [made_up(own.with_name(own.name + '-other')), made_up(own.with_name('other'))]
        for name in ('.claude/history.jsonl', '.claude/settings.json', '.claude.json'):
            (home / name).write_text('made up\n')
            others.append(home / name)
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
    """run.session: the transcript's folder is new at the start, lies in the trial folder afterwards, and a
    session with hooks that left none is not counted."""

    def session(self, launch, **kw):
        return test_run.Sessions.session(self, launch, **kw)

    def folder(self):
        return client_folder(self.tmp / 'home', self.tmp / 'counted' / 'work' / 'repo')

    def writes(self, then=None):
        def launch(opts, d, env, base, prompt):
            made_up(client_folder(self.tmp / 'home', d))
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
        profile = run.write_profile(root, None, runner=REPO, home=self.tmp / ('elsewhere' if broken else 'home'))
        if broken:  # the home folder's own `.claude` closed to the hooks, as it was
            profile.write_text(profile.read_text() + f'(deny file-read* (subpath "{os.path.realpath(home)}"))\n')
        (d / '.claude').mkdir()
        command = (f"HOME='{root / 'minsky-home'}' CLAUDE_PROJECT_DIR='{REPO}' /usr/bin/sandbox-exec -f "
                   f"'{profile}' {BUN} --no-env-file {GUARD}")
        (d / '.claude/settings.json').write_text(json.dumps(dict(hooks=dict(PreToolUse=[dict(
            matcher='*', hooks=[dict(type='command', command=command)])]))))
        return d

    def test_a_read_that_the_guard_sees_is_ready_and_the_folder_is_gone_afterwards(self):
        d = self.project()
        line, problems = run.transcript.check_guard(d, dict(os.environ), 'mt#1')
        self.assertEqual(problems, [])
        self.assertIn('refuses a start without a read of the spec: yes; after a read: no', line)
        self.assertFalse(client_folder(self.tmp / 'home', d).exists())

    def test_a_guard_that_cannot_read_the_transcript_is_a_problem(self):
        d = self.project(broken=True)
        _, problems = run.transcript.check_guard(d, dict(os.environ), 'mt#1')
        self.assertEqual(len(problems), 1)
        self.assertIn('after a read', problems[0])


def load_tests(loader, tests, pattern):
    return seeded(tests)
