"""The hook and MCP relay for a client that runs as a DIFFERENT user.

As one user, the relay could trust the tree, /tmp and the payload. Here the worker controls all three while hooks run as
the trusted user, so this subclass changes only what stops worker content from being executed or followed:

 1. Bun gets an explicit empty config, also for the children of a hook: a denying hook starts a second Bun process.
 2. A hook's working directory must be the literal task path, not a link that resolves to it.
 3. The typecheck hooks see only paths inside the task tree. For a path elsewhere they would use the nearest
    tsconfig.json and run that folder's local TypeScript compiler as us. In the tree, node_modules is a mount we own.
 4. Their state files name folders to compile. We create them before every run and refuse any we did not create.
    In the container they are also out of reach: the trusted container has a private /tmp.
 5. A connection is served only when its socket belongs to the worker.

The service itself refuses edits of protected files and reads that leave the tree (paired_client_service.Service).
Hook selection, matching, results and the MCP allowlist are inherited unchanged.
"""
import json
import os
from pathlib import Path
import re
import stat
import threading
import uuid

from paired_client_boundary import require
from paired_client_hooks import Relay
from paired_client_layout import WORKER
from paired_client_stage import image_codex_hooks

TYPECHECK = {"typecheck-on-edit.ts", "typecheck-on-stop.ts"}
PATCH_HEADERS = ("*** Add File: ", "*** Delete File: ", "*** Update File: ", "*** Move to: ")
STATE = ("", ".repeat.json", ".fallback")
SOCKETS = ("/proc/net/tcp", "/proc/net/tcp6")


def peer_uid(client_port, server_port, tables=SOCKETS):
    """The kernel's owner of the connecting loopback socket, or None."""
    for table in tables:
        for line in Path(table).read_text().splitlines()[1:]:
            f = line.split()
            if f[1].endswith(f":{client_port:04X}") and f[2].endswith(f":{server_port:04X}"):
                return int(f[7])
    return None


def edited_paths(msg):
    """Every path the hooks' edited-file-paths.ts could pick. A superset: it stops at the first direct key."""
    given = msg.get("tool_input") if isinstance(msg.get("tool_input"), dict) else {}
    found = [given.get(k) for k in ("file_path", "path", "notebook_path")]
    for key in ("tool_result", "tool_response"):
        if isinstance(msg.get(key), dict):
            found.append(msg[key].get("filePath"))
    for key in ("command", "input", "patch"):
        text = given.get(key)
        text = "\n".join(t for t in text if isinstance(t, str)) if isinstance(text, list) else text
        for line in (text if isinstance(text, str) else "").split("\n"):
            found += [line[len(h):].strip() for h in PATCH_HEADERS if line.startswith(h)]
    return [p for p in found if isinstance(p, str) and p]


def inside(w, path):
    # isprintable: JavaScript's trim() drops characters that Python's strip() keeps, which would change the path.
    full = os.path.normpath(os.path.join(str(w), path))
    return path.isprintable() and full.startswith(str(w) + "/")


class SplitRelay(Relay):
    def __init__(self, root, w, service, evidence, *, config, sample, codex_hooks=image_codex_hooks):
        """`config`: an empty Bun config outside the tree. `sample`: (public file, a line in it)."""
        super().__init__(root, w, service, evidence, codex_hooks=codex_hooks)
        self.config, self._sample = config, sample
        self.env["BUN_OPTIONS"] = f"--config={config}"
        self.owner = os.getuid()
        self.state_lock = threading.Lock()
        self.ledgers, self.skipped = set(), 0

    def sample(self):
        return self._sample

    def admit(self, request, address):
        return peer_uid(address[1], self.port) == WORKER

    def hook(self, index, body):
        event, path = self.hooks[index]
        msg = json.loads(body)
        require(msg["hook_event_name"] == event and msg["cwd"] == str(self.w), "wrong hook context")
        if path.name not in TYPECHECK:
            return self.run(event, path, body)
        # Both clients can start subagents, each with its own id or conversation, and so its own state file.
        sid, agent = msg["session_id"], msg.get("agent_id") or "main"
        require(str(uuid.UUID(sid)) == sid and re.fullmatch(r"[\w-]{1,80}", agent, re.ASCII), "wrong hook id")
        ledger = f"/tmp/claude-typecheck-roots-{sid}-{agent}.txt"  # the hooks' own fixed location
        with self.state_lock:
            if not all(inside(self.w, p) for p in edited_paths(msg)):
                self.skipped += 1
                return 0, "", ""
            self.ledgers.add(ledger)
            self.reserve(ledger)
            return self.run(event, path, json.dumps(msg))  # exactly what was checked, not the raw bytes

    def reserve(self, ledger):
        for suffix in STATE:
            p = ledger + suffix
            try:
                os.close(os.open(p, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600))
            except FileExistsError:
                st = os.lstat(p)
                require(stat.S_ISREG(st.st_mode) and st.st_uid == self.owner, "foreign hook state")

    def state_clear(self):
        """No folder is still waiting for a typecheck."""
        return all(not p.exists() or not p.stat().st_size for p in self.state_files())

    def state_files(self):
        return [Path(ledger + suffix) for ledger in self.ledgers for suffix in STATE]

    def release(self):
        for p in self.state_files():
            p.unlink(missing_ok=True)
