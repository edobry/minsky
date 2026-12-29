"""Fixed layout of one contained trial, shared by the host side and the trusted side. No task or case data.

    agent    the project's own image, uid 10001: the client, its shell, the project's Python and tests, the task tree
    trusted  the reviewed image, uid 20001: the Minsky service, database, hooks, relay, scripted provider and checks

They share only a loopback network and named volumes. The harness, service state and database exist only in `trusted`.
"""
from pathlib import Path

WORKER, TRUSTED, GROUP = 10001, 20001, 10002
TREE = Path("/testbed")
HOME = Path("/home/worker")
APP = Path("/opt/relay-app")  # written by the trusted side, read-only for the worker
PRIVATE = Path("/run/trusted")  # trusted state, code and secrets; not mounted in the agent container
HARNESS = Path("/opt/minsky")  # the harness under test, part of the trusted image
CODE = PRIVATE / "code"

# The project's environment comes first, so plain `python` and `pytest` are the project's own.
AGENT_PATH = ("/opt/miniconda3/envs/testbed/bin:/opt/miniconda3/bin:"
              "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin")
PYTHON = "/opt/miniconda3/bin/python3"  # runs our own scripts in the agent container, never the project's interpreter
CODEX = "/opt/codex/package/vendor/aarch64-unknown-linux-musl"
BINARY = dict(claude="/opt/claude/package/claude", codex=CODEX + "/bin/codex")
PROGRAMS = ("claude", "bun", "codex")  # folders of /opt in the trusted image, mounted read-only in the agent container

# Present in the task tree and not part of the task, in both arms.
INTEGRATION = (".claude", ".codex", ".agents", ".minsky", "CLAUDE.md", "AGENTS.md")
NOT_TASK = (".git", "node_modules", *INTEGRATION)
# Made by running tests, never part of a submission. The controller applies its own rule to what is left.
GENERATED = ("__pycache__", ".pytest_cache", ".hypothesis", ".mypy_cache", ".ruff_cache", ".tox", ".nox", ".venv",
             ".coverage")


def integration(claude, full):
    """(files and folders fixed before the trial, folders completed once the service has a port) of one arm."""
    if not full:
        return [], []
    return (["CLAUDE.md"], [".claude", ".minsky"]) if claude else (["AGENTS.md", ".agents"], [".codex", ".minsky"])


def protected(claude, full):
    """Top-level names in the task tree that the worker must not change. `node_modules` is an empty mount in both arms:
    the typecheck hooks run a compiler from it, so the worker must not be able to supply one."""
    fixed, completed = integration(claude, full)
    return {"node_modules", *fixed, *completed}


def ignored(name, extra=()):
    """True for a path in the tree that is neither task content nor a submission. `extra`: this case's own paths."""
    parts = name.split("/")
    return (parts[0] in NOT_TASK or bool(set(GENERATED) & set(parts))
            or any(name == e or name.startswith(e + "/") for e in extra))
