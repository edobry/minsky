"""The hook program of a Gemini trial (mt#7119). `agy` starts it for each event, with the event as JSON on stdin.

    gemini_hooks.py policy <log> <checkout> <arm>        both arms, from the trial's home folder
    gemini_hooks.py minsky <log> <checkout> <manifest>   Minsky arm only, from the checkout's .agents/hooks.json

`policy` is the harness's own limit on tools, the same in both arms. It exists because a call `agy` itself has to
ask about ends a headless session without a word, while a hook's refusal reaches the model and the session goes on.
`minsky` runs Minsky's hook list for tools other than Claude Code (.codex/hooks.json) and translates both ways: the
hooks see the tool names they know, and their answers become the ones `agy` understands.

`agy` ignores a hook that fails, so `policy` answers a fault of its own with a refusal, and `minsky` records one as
`bridge_failure`, which makes the client refuse the trial.
"""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import json, os, re, signal, subprocess as sp, sys

INSTRUMENT = Path(__file__).resolve().with_name('instrument.py')
# What the Claude arm may call of Minsky's server, too (client.claude_options).
MINSKY_TOOLS = ('rules_list', 'rules_get')
FILE_TOOLS = ('read_file', 'write_file', 'edit_file')
# Waiting for a command that went to the background, and the model's own list of steps. They reach nothing outside.
HARMLESS = ('command_status', 'manage_task', 'wait', 'wait_5_seconds', 'update_steps', 'finish', 'list_permissions')
DEFAULT_TIMEOUT_S = 60


def plain(path):
    """`agy` takes a file:// address for the path in it. The policy and Minsky's hooks must judge the same path."""
    return str(path).removeprefix('file://')


def inside(path, root, closed=()):
    """PATH, resolved through links and taken from ROOT when relative, is ROOT or lies below it, in no folder named in
    CLOSED. Anything with a tilde or another scheme than file:// is not a path here."""
    root, path = Path(root).resolve(), plain(path)
    if '://' in path or path.startswith('~'):
        return False
    target = (root/path).resolve()
    return target.is_relative_to(root) and not {p.lower() for p in target.relative_to(root).parts} & set(closed)


def policy(event, checkout, arm):
    """`agy`'s answer to one tool call: {} to let it through, or a refusal the model can read."""
    if event.get('hookEventName') != 'PreToolUse':
        return {}
    call = event['toolCall']
    name, args = call['name'], call.get('args') or {}
    def deny(why):
        return dict(decision='deny', reason=f'{why} Go on without it.')
    if name in HARMLESS:
        return {}
    if name == 'run_command':
        return deny('Commands run in the sandbox here.') if args.get('BypassSandbox') else {}
    if name in FILE_TOOLS:
        # The model's own notes go to a folder `agy` keeps for the session, outside the checkout. The same folder holds
        # the log of answered requests, the evidence of which model ran.
        path, notes = args.get('Path'), event.get('artifactDirectoryPath')
        if path and (inside(path, checkout) or (notes and inside(path, notes, closed=('.system_generated',)))):
            return {}
        return deny('Only files of the current source checkout are available.')
    if name == 'call_mcp_tool':
        server, tool = args.get('ServerName'), re.sub(r'[.-]', '_', str(args.get('ToolName')))
        return {} if arm == 'minsky' and server == 'minsky' and tool in MINSKY_TOOLS else deny(f'The tool {tool} of {server} is not available here.')
    return deny(f'{name} is not available here.')


def translate(event, checkout):
    """The event as Minsky's hooks expect it: Claude Code's names and fields."""
    kind = event['hookEventName']
    out = dict(session_id=event.get('conversationId'), cwd=str(checkout), hook_event_name=kind, transcript_path='/dev/null')
    if kind == 'SessionStart':
        return dict(out, source='startup')
    if kind == 'Stop':
        return dict(out, stop_hook_active=bool(event.get('continuationActive')))
    call = event['toolCall']
    name, args = call['name'], call.get('args') or {}
    if name == 'run_command':
        name, args = 'Bash', dict(command=args.get('CommandLine', ''))
    elif name == 'read_file':
        name, args = 'Read', dict(file_path=plain(args.get('Path', '')))
    elif name == 'write_file':
        name, args = 'Write', dict(file_path=plain(args.get('Path', '')), content=args.get('Content', ''))
    elif name == 'edit_file':
        # Several changes in one call come as Edits; the hooks need the file, and some look at the new text.
        new = args.get('Replacement')
        name, args = 'Edit', dict(file_path=plain(args.get('Path', '')), old_string=args.get('Target') or '',
                                  new_string=new if new is not None else json.dumps(args.get('Edits') or ''))
    elif name == 'call_mcp_tool':
        inner = args.get('Arguments') or {}
        if isinstance(inner, str):
            inner = json.loads(inner)
        name, args = f"mcp__{args.get('ServerName')}__{re.sub(r'[.-]', '_', str(args.get('ToolName')))}", inner
    out.update(tool_name=name, tool_input=args, tool_use_id=call.get('id'))
    if kind == 'PostToolUse':
        out['tool_response'] = event.get('result') or event.get('error') or ''
    return out


def selected(manifest, kind, tool):
    """(script, timeout) of each hook MANIFEST configures for this event, each script once."""
    found = {}
    for group in manifest['hooks'].get(kind, []):
        matcher = group.get('matcher')
        if matcher in (None, '', '*') or (tool and re.fullmatch(matcher, tool)):
            for h in group['hooks']:
                found[h['command']] = max(h.get('timeout') or DEFAULT_TIMEOUT_S, found.get(h['command'], 0))
    return list(found.items())


def verdict(code, out, err):
    """One hook's answer: whether it refuses, why, what it wants the model to read, and whether it ends the turn."""
    try:
        obj = json.loads(out) if out.strip() else {}
    except ValueError:
        obj = {}
    obj = obj if isinstance(obj, dict) else {}
    special = obj.get('hookSpecificOutput') or {}
    refuses = code == 2 or obj.get('decision') in ('block', 'deny') or special.get('permissionDecision') in ('deny', 'ask')
    reason = special.get('permissionDecisionReason') or obj.get('reason') or (err.strip() if code == 2 else '')
    return dict(refuses=refuses, reason=reason or 'Refused by a Minsky check.', context=special.get('additionalContext') or '',
                ends=obj.get('continue') is False)


def answer(event, verdicts):
    """`agy`'s answer for the event, from what the hooks said."""
    kind = event['hookEventName']
    reasons = [v['reason'] for v in verdicts if v['refuses']]
    texts = [v['context'] for v in verdicts if v['context']]
    if kind == 'SessionStart':
        return dict(injectSteps=[dict(systemMessage=dict(systemMessage=t)) for t in texts]) if texts else {}
    if kind == 'PreToolUse':
        return dict(decision='deny', reason='\n\n'.join(reasons)) if reasons else {}
    if kind == 'PostToolUse':
        said = texts + reasons
        return dict(overwriteResult='\n\n'.join([str(event.get('result') or event.get('error') or ''), *said])) if said else {}
    # Stop: a hook that ends the turn unresolved wins over one that wants it continued, as in Claude Code.
    if any(v['ends'] for v in verdicts) or not reasons:
        return {}
    return dict(decision='continue', reason='\n\n'.join(reasons))


def run_hook(command, timeout, kind, payload, log, checkout):
    """Run one hook as the Codex arm does: through instrument.py, which keeps the record and the sandbox.

    A hook that runs out of its time says nothing, as under Claude Code and Codex; the log keeps that it did. `agy` puts
    this program in a process group of its own, so ending the session does not end the hook. While it runs, its group is
    named in `<log stem>.hooks/`, where the client and the adapter look when a session is over."""
    p = sp.Popen([sys.executable, str(INSTRUMENT), 'hook', str(log), kind, command], cwd=checkout, stdin=sp.PIPE,
                 stdout=sp.PIPE, stderr=sp.PIPE, text=True, start_new_session=True)
    running = Path(log).with_suffix('.hooks')/str(p.pid)
    try:
        running.parent.mkdir(exist_ok=True)
        running.write_text(str(p.pid))
        out, err = p.communicate(json.dumps(payload), timeout=timeout)
    except sp.TimeoutExpired:
        # Its whole group: the hook's own children would keep the pipes open.
        os.killpg(p.pid, signal.SIGKILL)
        p.communicate()
        record(log, hook_timeout=Path(command).name, after_s=timeout)
        return verdict(0, '', '')
    finally:
        running.unlink(missing_ok=True)
    return verdict(p.returncode, out, err)


def minsky(event, checkout, manifest, log, run=run_hook):
    payload = translate(event, checkout)
    hooks = selected(manifest, payload['hook_event_name'], payload.get('tool_name'))
    if not hooks:
        return {}
    with ThreadPoolExecutor(len(hooks)) as pool:
        # The manifest names each script; agy's own limit on this program is longer than any single hook's.
        said = list(pool.map(lambda h: run(h[0], h[1], payload['hook_event_name'], payload, log, checkout), hooks))
    return answer(event, said)


def record(log, **row):
    with open(log, 'a') as f:
        print(json.dumps(row), file=f)


def main(mode, log, checkout, extra):
    if mode == 'policy':
        name = None
        try:
            event = json.load(sys.stdin)
            name = (event.get('toolCall') or {}).get('name')
            out = policy(event, checkout, extra)
            record(log, event=event.get('hookEventName'), tool=name, refused=out.get('reason'))
        except Exception as e:  # noqa: BLE001 - agy would let the call through, so any fault here is a refusal
            out = dict(decision='deny', reason='The tool check of this setup failed, so the call is refused. Go on without it.')
            try:
                record(log, policy_failure=f'{type(e).__name__}: {e}'[:300], tool=name)
            except OSError as unwritten:
                print(f'policy log: {unwritten}', file=sys.stderr)
    else:
        try:
            out = minsky(json.load(sys.stdin), checkout, json.loads(Path(extra).read_text()), log)
        except Exception as e:  # noqa: BLE001 - recorded, and the client refuses a trial with such a record
            out = {}
            record(log, bridge_failure=f'{type(e).__name__}: {e}'[:300])
    print(json.dumps(out))


if __name__ == '__main__':
    main(*sys.argv[1:5])
