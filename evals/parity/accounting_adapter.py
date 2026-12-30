"""What the checks of agent/accounting.py need around the functions they compare.

The oracle carries values: no files and no module constants. Each function here turns values
into what the benchmark takes, or reads what the benchmark reads, and hands the result back as a
value. None of them decides a result.

Called through the oracle with `sysPath: ["agent"]`, as parity/probe.py is.
"""

import json
import os
import tempfile
import types
from pathlib import Path

import accounting as acct


def constants():
    """Every public name of the module that is a value: no function, class or module."""
    return {name: value for name, value in vars(acct).items()
            if not name.startswith('_') and not callable(value) and not isinstance(value, types.ModuleType)}


def build_tree(folder, tree):
    """Writes `tree` into `folder`. A key is a path inside it. Its value is a str or bytes for a
    file with that content, None for a folder, and a one-item list for a link to the path named."""
    for name, content in tree.items():
        path = os.path.join(folder, name)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        if content is None:
            os.makedirs(path, exist_ok=True)
        elif isinstance(content, list):
            os.symlink(content[0], path)
        else:
            with open(path, 'wb') as out:
                out.write(content.encode() if isinstance(content, str) else content)


def tree_digest(tree, root, relpaths):
    """`acct.tree_digest` over `tree`, built in a fresh folder. `root` is added to the folder's
    path as text, so the caller chooses how the root is spelled: '', '/', '/sub', '/missing'."""
    with tempfile.TemporaryDirectory() as folder:
        build_tree(folder, tree)
        return acct.tree_digest(folder + root, relpaths)


def _hashed(call):
    """What a call did, without what it returned: the hash of its result, or the exception class.

    The result is hashed as `json.dumps` writes it. The caller hashes what its port of `json.dumps`
    writes, which is checked against Python on its own, so equal hashes mean equal results.
    """
    try:
        return ['returned', acct.digest(json.dumps(call()))]
    except Exception as error:  # every class is an answer the caller compares
        return ['raised', type(error).__name__]


def replay_record(path):
    """What the benchmark makes of one trial record, as hashes and counts and nothing else.

    A record holds a real session, so none of its content leaves this function: the caller reads
    the same file, runs the port over it and compares hashes. `bytes` is the hash of the file as
    read here, which tells a record that changed between the two readings from one the two sides
    read differently. The file is read as agent/client.py reads it, `read_text().splitlines()`,
    with the encoding named so that the answer does not depend on the locale.
    """
    record = Path(path)
    seen = {'bytes': acct.digest(record.read_bytes())}
    try:
        lines = record.read_text(encoding='utf-8').splitlines()
    except UnicodeDecodeError:
        return {**seen, 'text': False}
    events = acct._parse_lines(lines)
    outcomes = [[timed_out, cancelled] for timed_out in (False, True) for cancelled in (False, True)]
    return {
        **seen, 'text': True, 'lines': len(lines), 'events': len(events),
        'split': _hashed(lambda: lines),
        '_parse_lines': _hashed(lambda: events),
        'claude_usage': _hashed(lambda: acct.claude_usage(events)),
        'claude_observed': _hashed(lambda: acct.claude_observed(events)),
        'classify_claude': _hashed(lambda: [acct.classify_claude(events, *flags) for flags in outcomes]),
        'codex_usage': _hashed(lambda: acct.codex_usage(events)),
        'classify_codex': _hashed(lambda: [acct.classify_codex(events, flag) for flag in (False, True)]),
    }


def trace_events(text):
    """The events the clients take from the text of a trace: `_parse_lines(text.splitlines())`,
    as agent/client.py, agent/adapter.py and the paired clients read one."""
    return acct._parse_lines(text.splitlines())
