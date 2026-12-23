"""Stands in for one configured hook command: records what the CLI dispatched to it, then allows the action.

    python hook_recorder.py LOG EVENT SCRIPT_NAME   (hook payload JSON on stdin)

Stdlib only and path-invoked, so it runs from whatever cwd the CLI gives hooks. It logs the event, the script the
real configuration would have run, the tool name and the edited path; never file contents.
"""
import json, sys, time

log, event, script = sys.argv[1:4]
try:
    payload = json.loads(sys.stdin.read() or '{}')
except ValueError:
    payload = {}
tool_input = payload.get('tool_input') if isinstance(payload.get('tool_input'), dict) else {}
with open(log, 'a') as f:
    f.write(json.dumps(dict(t=round(time.time(), 3), event=event, script=script,
                            payload_event=payload.get('hook_event_name'), tool=payload.get('tool_name'),
                            path=tool_input.get('file_path') or tool_input.get('path'))) + '\n')
sys.exit(0)
