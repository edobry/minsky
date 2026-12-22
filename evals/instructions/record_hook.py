"""Claude Code hook of the rule-text comparison. It records and prints nothing, in every arm.

One file per hook call under MEASURE_EVENTS. After an Edit or Write it also saves every file of the
copy (MEASURE_ROOT), so the state after each edit does not depend on anything the agent says.
"""
import hashlib
import json
import os
import sys
import time
from pathlib import Path

SKIP = ('.git/', '.claude/settings.json')


def snapshot(root):
    found = {}
    for path in sorted(Path(root).rglob('*')):
        name = path.relative_to(root).as_posix()
        if path.is_file() and not name.startswith(SKIP):
            found[name] = path.read_text(errors='replace')
    return found


def main():
    event = json.load(sys.stdin)
    kind = event.get('hook_event_name')
    if kind == 'PostToolUse' and event.get('tool_name') in ('Edit', 'Write'):
        event['files_after'] = snapshot(os.environ['MEASURE_ROOT'])
    if kind == 'InstructionsLoaded':
        event['sha256'] = hashlib.sha256(Path(event['file_path']).read_bytes()).hexdigest()
    out = Path(os.environ['MEASURE_EVENTS'], f'event.{time.time_ns()}.{os.getpid()}')
    out.write_text(json.dumps(event))


if __name__ == '__main__':
    main()
