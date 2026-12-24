"""The transcript of a session: the file the client writes, and the project's hooks read, to see what
the session has done so far.

Several hooks judge a call by it. The task-spec guard refuses `session_start` unless it finds a read of
the task's spec there. So a session needs three things: the client writes the transcript
(`run.options` takes `--no-session-persistence` out), the sandbox lets the hooks read it
(`run.sandbox_profile` opens its one folder, for reading), and nothing is left in the live home
afterwards (`run.session` moves the folder into the trial folder).

`check_guard` shows without a model that the first two of the guard's needs are met: it puts a made-up
transcript where the client would, and runs the guard as the session would."""
import json, os, re, shutil, subprocess as sp, uuid
from pathlib import Path

from agent import client

GUARD = 'check-task-spec-read'
KEPT = 'transcript'  # the folder in the trial folder
# The client writes a longer name in another form (cut, with a hash), which this module does not make.
LONGEST = 200


def projects():
    """The client's folder of transcripts. It is given the real home folder (`client.environment`)."""
    return Path.home() / '.claude/projects'


def folder(d, base=None):
    """Where the client keeps the transcripts of the sessions that run in D, and of no others: the
    working folder's full path, with every character that is no ASCII letter or digit written as `-`."""
    name = re.sub(r'[^A-Za-z0-9]', '-', os.path.realpath(d))
    client.invalid(len(name) <= LONGEST, f'the trial folder has too long a path for its transcript to be found: {d}')
    return Path(os.path.realpath(base or projects())) / name


def refuse_existing(d):
    """A folder that is there before the start holds another session's transcripts, which the hooks
    could then read."""
    there = folder(d)
    client.invalid(not there.exists(), f'{there} exists before the session: give the session another trial folder, '
                   'or move that folder away')


def keep(d, root):
    """Move the session's transcripts into the trial folder ROOT, and say whether one was written."""
    there, kept = folder(d), Path(root) / KEPT
    if there.is_dir():
        shutil.move(str(there), str(kept))
    return dict(written=any(p.stat().st_size for p in kept.glob('*.jsonl')))


def made_up(path, task, read):
    tool = 'mcp__minsky__tasks_spec_get' if read else 'mcp__minsky__tasks_get'
    lines = [dict(type='user', message=dict(role='user', content='made-up request')),
             dict(type='assistant', message=dict(role='assistant', content=[
                 dict(type='tool_use', id='made-up', name=tool, input=dict(taskId=task))]))]
    path.write_text(''.join(json.dumps(line) + '\n' for line in lines))


def refused(command, d, env, path, task):
    """Whether the hook COMMAND refuses `session_start` for TASK, given the transcript at PATH."""
    event = dict(hook_event_name='PreToolUse', tool_name='mcp__minsky__session_start', tool_input=dict(task=task),
                 session_id=path.stem, transcript_path=str(path), cwd=str(d))
    p = sp.run(command, shell=True, cwd=d, env=dict(env, CLAUDE_PROJECT_DIR=str(d)), input=json.dumps(event),
               capture_output=True, text=True, timeout=120)
    if p.returncode == 2:
        return True
    if p.returncode != 0:
        raise OSError(f'it ended with code {p.returncode}: {p.stderr[-300:]}')
    said = json.loads(p.stdout) if p.stdout.strip() else {}
    return said.get('hookSpecificOutput', {}).get('permissionDecision') == 'deny'


def check_guard(d, env, task):
    """`(line, problems)`: the guard of the staged folder D, run with a made-up transcript of TASK where
    the client would write one. It has to refuse a start without a read, so that it can be seen to look
    at all, and not to refuse one after a read. A folder whose settings start no such hook has nothing
    to check."""
    settings = json.loads((Path(d) / '.claude/settings.json').read_text())
    commands = [h['command'] for group in settings.get('hooks', {}).get('PreToolUse', []) for h in group['hooks']
                if GUARD in h.get('command', '')]
    if not commands:
        return 'the task-spec guard: no hook of this arm starts it, not checked', []
    refuse_existing(d)
    there, got = folder(d), {}
    try:
        there.mkdir(parents=True)
        for read in (False, True):
            path = there / f'{uuid.uuid4()}.jsonl'
            made_up(path, task, read)
            got[read] = any([refused(c, d, env, path, task) for c in commands])
    except (OSError, ValueError, sp.SubprocessError) as e:
        why = f'the task-spec guard did not run: {type(e).__name__}: {e}'[:400]
        return why, [why]
    finally:
        shutil.rmtree(there, ignore_errors=True)
    yes = {True: 'yes', False: 'no'}
    line = f'the task-spec guard refuses a start without a read of the spec: {yes[got[False]]}; after a read: {yes[got[True]]}'
    problems = []
    if got[True]:
        problems.append('the task-spec guard refuses a start after a read of the spec: it does not see the transcript')
    if not got[False]:
        problems.append('the task-spec guard lets a start through without a read of the spec: it does not look')
    return line, problems
