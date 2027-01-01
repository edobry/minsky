"""The command of every hook entry of a Codex session: note what Codex sent, run the project's hook, pass its
answer on.

  codex_hook.py LOG EVENT                 only note the event (the recorder's own entry)
  codex_hook.py LOG EVENT COMMAND ARG...  run COMMAND with what Codex sent, and note what it answered

Codex's own record leaves out a call that a hook blocked and the reason of a patch that its approval settings
rejected. Its hooks see every call before it runs, so this log is the list of what was attempted
(`codex_events.py` reads it). One line of JSON per entry, written in one call, because hooks run side by side.

Standard library only: Codex starts this file by its path.
"""
import json, os, subprocess as sp, sys, time


def note(log, entry):
    with open(os.open(log, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600), 'wb', buffering=0) as f:
        f.write((json.dumps(entry) + '\n').encode())


def main(argv):
    log, event, *command = argv
    raw, at = sys.stdin.buffer.read(), time.time()
    try:
        sent = json.loads(raw)
    except ValueError:
        sent = {}
    if not command:
        kept = ('tool_name', 'tool_use_id', 'tool_input', 'session_id', 'agent_id', 'source', 'stop_hook_active')
        note(log, dict(kind='seen', at=at, event=event, **{k: sent[k] for k in kept if k in sent}))
        return 0
    p = sp.run(command, input=raw, capture_output=True)
    note(log, dict(kind='hook', at=at, done=time.time(), event=event, hook=os.path.basename(command[-1]),
                   tool_use_id=sent.get('tool_use_id'), exit=p.returncode,
                   out=p.stdout.decode(errors='replace'), err=p.stderr.decode(errors='replace')[-4000:]))
    sys.stdout.buffer.write(p.stdout)
    sys.stderr.buffer.write(p.stderr)
    return p.returncode


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
