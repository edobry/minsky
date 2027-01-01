"""Reference functions the differential tests need and the benchmark does not offer as one call.

Each is one expression of the benchmark, quoted, with nothing added: it is the reference, so it
must not contain logic of its own. The test that uses a probe also checks that the benchmark
still contains the quoted expression.
"""

from pathlib import Path

import accounting as acct


def runner_digest(agent_dir):
    """The `runner` part of the harness fingerprint, as `freeze()` in agent/client.py computes it
    for its own directory, computed here for any directory."""
    F = Path(agent_dir)
    return acct.tree_digest(F,[p.name for p in F.glob('*.py')]+['local.sb'])
