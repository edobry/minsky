"""The transcript of a session: the file the client writes, and the project's hooks read, to see what
the session has done so far.

Several hooks judge a call by it. The task-spec guard refuses `session_start` unless it finds a read of
the task's spec there. So the client writes one (`run.options` takes `--no-session-persistence` out) and
the hooks read it.

It must not lie where a client keeps it by itself, under `~/.claude/projects/`: the live Minsky reads
every transcript there into its database, while the session runs and later. So the client is given a
config folder in the trial folder (`client_env`), and keeps its transcripts in that. The sandbox lets the
hooks read the trial folder, and `~/.claude` stays closed to them.

`check_guard` shows without a model that the guard reads a transcript in that place and judges by it: it
puts a made-up one there and runs the guard as the session would."""
import json, os, re, shutil, subprocess as sp, uuid
from pathlib import Path

from agent import client

GUARD = 'check-task-spec-read'
CONFIG = 'client-config'  # the client's config folder, in the trial folder
KEPT = 'transcript'  # the folder in the trial folder that the transcripts are moved to
FROM_LIVE = 'transcript-from-live-home'  # and the one for what a client wrote into the live home instead
# The client writes a longer name in another form (cut, with a hash), which this module does not make.
LONGEST = 200


def projects():
    """The live home's folder of transcripts: where a client keeps them when it is told nothing."""
    return Path.home() / '.claude/projects'


def client_env(d):
    """What the client of a session that runs in D is given so that it keeps its own files in the trial
    folder. The second variable, set and empty, leaves the sign-in where it is: with a config folder
    alone the client looks for another one and is not signed in (seen with `auth status` of 2.1.355)."""
    return dict(CLAUDE_CONFIG_DIR=str(Path(os.path.realpath(d)).parents[1] / CONFIG), CLAUDE_SECURESTORAGE_CONFIG_DIR='')


def folder(d, base):
    """Where a client keeps, under BASE, the transcripts of the sessions that run in D: the working
    folder's full path, with every character that is no ASCII letter or digit written as `-`."""
    name = re.sub(r'[^A-Za-z0-9]', '-', os.path.realpath(d))
    client.invalid(len(name) <= LONGEST, f'the trial folder has too long a path for its transcript to be found: {d}')
    return Path(os.path.realpath(base)) / name


def own(d):
    """The folder of this session's own transcripts, in the trial folder."""
    return folder(d, Path(client_env(d)['CLAUDE_CONFIG_DIR']) / 'projects')


def refuse_existing(d):
    """A folder in the live home for this trial's path is another session's, and `keep` would take it for
    this one's: it moves what is there after the session."""
    there = folder(d, projects())
    client.invalid(not there.exists(), f'{there} exists before the session: give the session another trial folder, '
                   'or move that folder away')


def keep(d, root):
    """Move the session's transcripts into the trial folder ROOT and say what there was: `written`, and
    `why` when they could not be moved. A client that did not use its config folder wrote into the live
    home: that folder is moved out too and named in `live`. No error leaves here, so that a session that
    used tokens always gets its record."""
    got, there, kept = dict(written=False), own(d), Path(root) / KEPT
    try:
        if there.is_dir():
            shutil.move(str(there), str(kept))
        got['written'] = any(p.stat().st_size for p in kept.glob('*.jsonl'))
    except OSError as e:
        got['why'] = f'the transcript in {there} could not be moved: {type(e).__name__}: {e}'[:300]
    try:
        live = folder(d, projects())
        if live.exists():
            got['live'] = str(live)
            shutil.move(str(live), str(Path(root) / FROM_LIVE))
    except OSError as e:
        got['why'] = f'the live home could not be cleared of the transcript: {type(e).__name__}: {e}'[:300]
    return got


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


def check_guard(d, env, task, hooks=True):
    """`(line, problems)`: the guard of the staged folder D, run with a made-up transcript of TASK where
    the client would write one. It has to refuse a start without a read, so that it can be seen to look
    at all, and not to refuse one after a read. With hooks on, a folder whose settings start no such hook
    is a problem: a renamed guard, or one moved behind another command, would go unchecked."""
    settings = json.loads((Path(d) / '.claude/settings.json').read_text())
    commands = [h['command'] for group in settings.get('hooks', {}).get('PreToolUse', []) for h in group['hooks']
                if GUARD in h.get('command', '')]
    if not commands:
        if not hooks:
            return 'the task-spec guard: hooks are off by request, not checked', []
        why = f'no hook of this arm starts the task-spec guard ({GUARD}), so what it does in a session is not checked'
        return why, [why]
    there, got = own(d), {}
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
