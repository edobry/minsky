"""What the checks of agent/accounting.py need around the functions they compare.

The oracle carries values: no files and no module constants. Each function here turns values
into what the benchmark takes, or reads what the benchmark reads, and hands the result back as a
value. None of them decides a result.

Called through the oracle with `sysPath: ["agent"]`, as parity/probe.py is.
"""

import json
import tempfile
import types
from pathlib import Path

import accounting as acct

from parity import expressions, trees


def constants():
    """Every public name of the module that is a value: no function, class or module."""
    return {name: value for name, value in vars(acct).items()
            if not name.startswith('_') and not callable(value) and not isinstance(value, types.ModuleType)}


def tree_digest(tree, root, relpaths):
    """`acct.tree_digest` over `tree`, built in a fresh folder. `root` is added to the folder's
    path as text, so the caller chooses how the root is spelled: '', '/', '/sub', '/missing'.

    A tree, a root or a name that could lead out of that folder is refused before anything is
    built: parity/trees.py says which, and raises TreeRefused, which is no answer of the benchmark.
    """
    word = trees.ask_refusal(tree, root, relpaths)
    if word is not None:
        raise trees.TreeRefused(word)
    with tempfile.TemporaryDirectory() as folder:
        trees.build_tree(folder, tree)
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
    the same file, runs the port over it and compares hashes.

    The file is read once. `bytes` is the hash of what was read, and everything else is made of
    those same bytes, so the caller can tell whether it read the same file: a trial that is
    still running appends to its record. The lines are the ones agent/client.py gets with
    `read_text().splitlines()`: `expressions.text_of` decodes as `read_text` does, with the
    encoding named so that the answer does not depend on the locale.
    """
    data = Path(path).read_bytes()
    seen = {'bytes': acct.digest(data)}
    try:
        lines = expressions.text_of(data).splitlines()
    except UnicodeDecodeError:
        return {**seen, 'text': False}
    events = acct._parse_lines(lines)
    answers = {
        **seen, 'text': True, 'lines': len(lines), 'events': len(events),
        'split': _hashed(lambda: lines),
        '_parse_lines': _hashed(lambda: events),
        'claude_usage': _hashed(lambda: acct.claude_usage(events)),
        'claude_observed': _hashed(lambda: acct.claude_observed(events)),
        'codex_usage': _hashed(lambda: acct.codex_usage(events)),
    }
    # One answer for each combination of flags. In one batch, a call that raises would hide the
    # calls after it, and a timed-out or cancelled trial is classified before an event is read.
    for timed_out in (False, True):
        for cancelled in (False, True):
            answers[flag_name('classify_claude', timed_out=timed_out, cancelled=cancelled)] = (
                _hashed(lambda: acct.classify_claude(events, timed_out, cancelled)))
        answers[flag_name('classify_codex', timed_out=timed_out)] = (
            _hashed(lambda: acct.classify_codex(events, timed_out)))
    return answers


def flag_name(function, **flags):
    """The name of one answer of `replay_record`: the function and how its flags stood."""
    stood = [f"{name}={'yes' if on else 'no'}" for name, on in flags.items()]
    return ' '.join([function, *stood])


def trace_events(text):
    """The events the clients take from the text of a trace: `_parse_lines(text.splitlines())`,
    as agent/client.py, agent/adapter.py and the paired clients read one."""
    return acct._parse_lines(text.splitlines())
