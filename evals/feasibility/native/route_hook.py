#!/usr/bin/env python3
"""Claude Code PreToolUse hook: refuse the built-in file tools, which would run on the host.

Read/Edit/Write/Glob/Grep/NotebookEdit execute inside the Claude process, so the only safe answer is to refuse
them and point at the lease's MCP tools. Bash is allowed through: CLAUDE_CODE_SHELL_PREFIX sends it to the lease.
Everything else passes untouched. Output is the documented `hookSpecificOutput` shape.
"""
import json, sys

HOST_FILE_TOOLS = {'Read': 'read_file', 'Edit': 'edit_file', 'MultiEdit': 'edit_file', 'Write': 'write_file',
                   'Glob': 'glob', 'Grep': 'grep', 'NotebookEdit': 'write_file'}


def decide(payload: dict) -> dict:
    tool = payload.get('tool_name', '')
    if tool in HOST_FILE_TOOLS:
        return dict(hookSpecificOutput=dict(
            hookEventName='PreToolUse', permissionDecision='deny',
            permissionDecisionReason=f'{tool} runs on the host. Use mcp__lease__{HOST_FILE_TOOLS[tool]} instead.'))
    return {}


if __name__ == '__main__':
    print(json.dumps(decide(json.load(sys.stdin))))
