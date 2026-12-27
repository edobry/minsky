"""Register Codex hook trust per command, by the hash Codex itself computes. Never the bypass flag."""
import json
import os
import select
import subprocess as sp
import time
from pathlib import Path

from paired_client_boundary import process, require

LIMIT = 4 << 20


def listed(binary, w, env, timeout=20):
    """Codex's own answer to hooks/list for the task tree."""
    with process([binary, "app-server", "--stdio"], w, env, stdin=sp.PIPE, stdout=sp.PIPE,
                 stderr=sp.DEVNULL, bufsize=0) as p:
        for msg in (dict(method="initialize", id=1, params=dict(clientInfo=dict(name="paired", version="1"))),
                    dict(method="initialized"), dict(method="hooks/list", id=2, params=dict(cwds=[str(w)]))):
            p.stdin.write(json.dumps(dict(jsonrpc="2.0", **msg)).encode() + b"\n")
        end, buffer = time.monotonic() + timeout, b""
        while time.monotonic() < end and len(buffer) < LIMIT:
            if not select.select([p.stdout], [], [], .5)[0]:
                continue
            chunk = os.read(p.stdout.fileno(), 1 << 16)
            require(chunk, "Codex ended before listing hooks")
            *lines, buffer = (buffer + chunk).split(b"\n")
            for reply in map(json.loads, filter(None, lines)):
                if reply.get("id") == 2:
                    require("result" in reply, "Codex refused to list hooks")
                    return [h for d in reply["result"]["data"] for h in d["hooks"]]
        raise TimeoutError("hooks/list")


def register(binary, w, env, evidence):
    """Trust exactly the installed manifest's commands. Runs before the worker can touch anything."""
    source = w / ".codex/hooks.json"
    manifest = source.read_bytes()
    commands = [h["command"] for groups in json.loads(manifest)["hooks"].values() for g in groups for h in g["hooks"]]
    require(commands and len(set(commands)) == len(commands), "repeated hook command")
    config = Path(env["CODEX_HOME"]) / "config.toml"
    require("hooks.state" not in config.read_text(), "ambient hook trust")
    hooks = listed(binary, w, env)
    require(len(hooks) == len(commands) and source.read_bytes() == manifest, "hook discovery mismatch")
    trusted = {}
    for h in hooks:
        require(h["sourcePath"] == str(source) and h["key"].startswith(str(source)) and h.get("currentHash")
                and h.get("command", commands[0]) in commands, "unknown hook source")
        trusted[h["key"]] = h["currentHash"]
    require(len(trusted) == len(commands), "repeated hook key")
    with config.open("a") as f:
        for key, value in trusted.items():
            f.write(f"\n[hooks.state.{json.dumps(key)}]\ntrusted_hash={json.dumps(value)}\n")
    evidence["trusted_hashes"] = len(trusted)
