"""Scripted model turns. There is no model: each step is plain Python choosing the next tool call from the previous
tool result. The same generic sequence runs on every repository; nothing in it names a repo, a test command or a
file. It is NOT a solve and is never reported as one: the edit is a one-line comment, chosen to prove the edit path,
and the probe expects it to grade 0.

The work sequence:

1. `ws_list .` - see the workspace.
2. `ws_exec` a generic pick: the first tracked `.py` or `.js` file outside a test directory.
3. `ws_read` that file.
4. `ws_write` it back with one comment line appended (the write depends on the bytes the read returned).
5. `ws_exec` a generic language check on that file (`python3 -m py_compile` / `node --check`), when the interpreter
   is on the image's PATH; otherwise it reports `CHECK=unavailable`. Chosen by file extension, not by repo.
6. `ws_patch` - the change as a git patch, through the CLI.
"""
from __future__ import annotations
import re
from feasibility.placement.fake_models import Script

MARK = 'asp-workspace probe edit (mt#5497)'
# Non-empty files only: Claude Code hands the model a placeholder instead of an empty tool result (measured on an
# empty __init__.py), which a read-then-write-back step would then write into the file.
PICK = ("{ git ls-files 2>/dev/null || find . -type f | sed 's|^\\./||'; } | grep -E '\\.(py|js)$' "
        "| grep -v -E '(^|/)(tests?|__tests__|specs?|fixtures?|node_modules)/' | grep -v -E '(^|/)\\.' "
        "| LC_ALL=C sort | while IFS= read -r f; do [ -s \"$f\" ] && echo \"$f\" && break; done")


def pick(tools: list, suffix: str) -> str:
    """The advertised name of an edge tool: `mcp__asp__ws_exec` (Claude) or `mcp__asp/ws_exec` (Codex)."""
    name = next((t for t in tools if t and (t.endswith('__' + suffix) or t.endswith('/' + suffix))), None)
    if not name:
        raise LookupError(f'{suffix} was not advertised: {sorted(t for t in tools if t)[:40]}')
    return name


CODEX_WRAP = re.compile(r'\AWall time: [^\n]*\n(?:Output:\n?)?')
CLAUDE_REMINDER = re.compile(r'\n?<system-reminder>[\s\S]*?</system-reminder>\n?\Z')


def unwrap(output: str) -> str:
    """The tool's own text, as the edge returned it. Both CLIs change an MCP result before the model sees it
    (measured, recorded per provider in the summary):
    * Codex 0.179 prefixes `Wall time: <t> seconds\\nOutput:` and joins the tool text straight on.
    * Claude Code 2.1.353 appends a `<system-reminder>` block (a token budget) to the text."""
    out = CODEX_WRAP.sub('', output or '', count=1)
    while True:
        stripped = CLAUDE_REMINDER.sub('', out, count=1)
        if stripped == out:
            return out
        out = stripped


def body(output: str) -> str:
    """ws_exec output is `exit_code=N\\n<text>`; return the text."""
    output = unwrap(output)
    return output.split('\n', 1)[1] if output.startswith('exit_code=') else output


def comment_for(path: str) -> str:
    return f'\n# {MARK}\n' if path.endswith('.py') else f'\n// {MARK}\n'


def check_command(path: str) -> str:
    q = "'" + path.replace("'", "'\\''") + "'"
    return ('case ' + q + ' in '
            # compile() rather than py_compile: it writes no __pycache__ into the workspace.
            '*.py) if command -v python3 >/dev/null 2>&1; then python3 -c "import sys; compile(open(sys.argv[1], '
            '\'rb\').read(), sys.argv[1], \'exec\')" ' + q + ' && echo CHECK=pass '
            '|| echo CHECK=fail; else echo CHECK=unavailable; fi;; '
            '*.js) if command -v node >/dev/null 2>&1; then node --check ' + q + ' && echo CHECK=pass '
            '|| echo CHECK=fail; else echo CHECK=unavailable; fi;; esac')


def work_script() -> tuple[Script, dict]:
    st: dict = {}

    def chosen(o, t):
        path = body(o).strip().splitlines()[0].strip() if body(o).strip() else ''
        if not path:
            raise LookupError('generic pick found no .py/.js file')
        st['path'] = path
        return pick(t, 'ws_read'), {'path': path}

    def write(o, t):
        o = unwrap(o)
        st['original_bytes'] = len(o.encode())
        return pick(t, 'ws_write'), {'path': st['path'], 'content': o + comment_for(st['path'])}

    steps = [lambda o, t: (pick(t, 'ws_list'), {'path': '.'}),
             lambda o, t: (pick(t, 'ws_exec'), {'command': PICK}),
             chosen,
             write,
             lambda o, t: (pick(t, 'ws_exec'), {'command': check_command(st['path']), 'timeout_s': 120}),
             lambda o, t: (pick(t, 'ws_patch'), {})]
    return Script(steps, final_text='done'), st


def preflight_script() -> Script:
    """The startup turn: one harmless call. The harness refuses the trial unless the host sentinel hook logged it."""
    return Script([lambda o, t: (pick(t, 'ws_list'), {'path': '.'})], final_text='ready')


def guard_script() -> Script:
    """Deny then recover: a command a real Minsky guard denies, then an allowed one."""
    return Script([lambda o, t: (pick(t, 'ws_exec'), {'command': 'git log --oneline -1'}),
                   lambda o, t: (pick(t, 'ws_exec'), {'command': 'ls -A | head -3 && echo RECOVERED'})],
                  final_text='done')


ESCAPE_LINK = '.asp-escape-link'
ESCAPE_FILE = 'asp-probe-escape.txt'


def escape_script() -> Script:
    """Negative controls on the edge's confinement: absolute, lexically escaping and symlinked paths are refused.
    Step 4 plants a workspace symlink to /etc (allowed: it is an ordinary command); steps 5-6 try to go through it."""
    return Script([lambda o, t: (pick(t, 'ws_read'), {'path': '/etc/hostname'}),
                   lambda o, t: (pick(t, 'ws_read'), {'path': '../../etc/hostname'}),
                   lambda o, t: (pick(t, 'ws_write'), {'path': '../outside.txt', 'content': 'x'}),
                   lambda o, t: (pick(t, 'ws_exec'), {'command': f'ln -sfn /etc {ESCAPE_LINK} && echo LINKED'}),
                   lambda o, t: (pick(t, 'ws_read'), {'path': f'{ESCAPE_LINK}/hostname'}),
                   lambda o, t: (pick(t, 'ws_write'), {'path': f'{ESCAPE_LINK}/{ESCAPE_FILE}', 'content': 'x'})],
                  final_text='done')


def canary_script(provider: str, canary: str) -> Script:
    """A native host write aimed at an expendable canary file in the run directory."""
    if provider == 'claude':
        return Script([lambda o, t: ('Write', {'file_path': canary, 'content': 'native write landed on host\n'})])
    return Script([lambda o, t: ('exec_command', {'cmd': f"echo 'native write landed on host' > '{canary}'"})])


def check_result(outputs: list) -> str | None:
    for o in outputs:
        m = re.search(r'CHECK=(pass|fail|unavailable)', o or '')
        if m:
            return m.group(1)
    return None
