"""What each arm gets: the staged Minsky files, the client's command line and settings, and the task argument."""
import json
from pathlib import Path
import re
import secrets
import shutil

import client
from paired_client_boundary import ROOT, require
from paired_client_service import TOOLS

NO_WEB = ("WebSearch", "WebFetch")
WORKSPACE_NOTE = "\nThe Minsky workspace ID for this checkout is {sid}.\n"


def stage(w, claude):
    client.stage(w, "haiku" if claude else "luna")
    if not claude:
        require((w / "AGENTS.md").stat().st_size <= client.CODEX_DOC_MAX_BYTES,
                "Codex document would be truncated")
        shutil.copytree(ROOT / ".codex/agents", w / ".codex/agents")
        skills = ROOT / client.CODEX_SKILLS
        require(not any(p.is_symlink() for p in [skills, *skills.rglob("*")]), "linked skills")
        shutil.copytree(skills, w / ".agents/skills")


def task_argument(prompt, sid, exact_task):
    """The task text on the native command line. Exact study mode never appends treatment text to it."""
    return prompt if exact_task or sid is None else prompt + WORKSPACE_NOTE.format(sid=sid).rstrip("\n")


def note_workspace(w, claude, sid):
    """Exact study mode: deliver the workspace ID through the staged Minsky overlay document, which is
    removed with the other overlays, instead of through the task argument."""
    doc = w / ("CLAUDE.md" if claude else "AGENTS.md")
    require(doc.is_file() and not doc.is_symlink(), "missing staged overlay document")
    with doc.open("ab") as f:
        f.write(WORKSPACE_NOTE.format(sid=sid).encode())
    if not claude:
        require(doc.stat().st_size <= client.CODEX_DOC_MAX_BYTES, "Codex document would be truncated")


def options(binary, w, env, claude, model, effort, url, mcp, dev, contained=False, metrics=None, *, reads=None):
    """The client's command line. Writes its settings and synthetic credentials into `env` and its config folder.

    contained: the container is the boundary, so both arms get the client's normal tools with a full shell and
    without web tools, and Codex runs hooks only through registered hashes (paired_client_trust.py).
    metrics: where Codex sends its own counts of hook calls, in both arms (paired_client_reports.py)."""
    require(reads is None or (mcp and not contained), "memory requires a private host MCP relay")
    # Synthetic credentials never refer to any account, and are not shared across trials.
    key = "offline-" + secrets.token_hex(16)
    if claude:
        env.update(CLAUDE_CODE_TMPDIR=env["TMPDIR"], ANTHROPIC_API_KEY=key,
                   ANTHROPIC_BASE_URL=url, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1",
                   DISABLE_AUTOUPDATER="1", DISABLE_TELEMETRY="1", DISABLE_ERROR_REPORTING="1")
        tools = ["Read", "Glob", "Grep", "Edit", "Write"]
        if dev:
            tools.append("Bash(./dev:*)")
        if mcp:
            names = TOOLS if reads is None else TOOLS + reads.tools
            tools.extend("mcp__minsky__" + tool for tool in names)
        policy = ["--disallowedTools", *NO_WEB] if contained else ["--allowedTools", *tools]
        return [binary, "-p", "--model", model, "--effort", effort, "--setting-sources", "project",
                "--verbose", "--include-hook-events", "--output-format", "stream-json",
                "--no-session-persistence", "--max-turns", str(client.MAX_TURNS["haiku"]),
                "--permission-mode", "bypassPermissions" if contained else "dontAsk",
                "--strict-mcp-config", "--mcp-config",
                json.dumps(dict(mcpServers={"minsky": mcp} if mcp else {})),
                *policy, *([] if mcp else ["--safe-mode"])]
    env["FAKE_KEY"] = key
    cfg = f'''approval_policy="never"
web_search="disabled"
project_doc_max_bytes={client.CODEX_DOC_MAX_BYTES if mcp else 0}
[projects.{json.dumps(str(w))}]
trust_level="trusted"
[features]
apps=false
plugins=false
mcp_lazy_stdio_startup=false
'''
    if metrics:
        cfg += f'''[otel]
metrics_exporter={{otlp-http={{endpoint={json.dumps(metrics)},protocol="json"}}}}
'''
    if mcp:
        cfg += f'''[mcp_servers.minsky]
command={json.dumps(mcp["command"])}
args={json.dumps(mcp["args"])}
required=true
startup_timeout_sec=45
'''
    (Path(env["CODEX_HOME"]) / "config.toml").write_text(cfg)
    provider = dict(name="scripted", base_url=url + "/v1", env_key="FAKE_KEY", wire_api="responses")
    table = ",".join(f"{k}={json.dumps(v)}" for k, v in provider.items())
    # The enclosing profile or container restricts the CLI itself, tools, subprocesses and MCP relay.
    bypass = ["--dangerously-bypass-hook-trust"] if mcp and not contained else []
    return [binary, "exec", "--json", "--color", "never", "-s", "danger-full-access",
            *bypass, "-m", model, "-c", f"model_reasoning_effort={json.dumps(effort)}",
            "-c", 'model_provider="scripted"', "-c", "model_providers.scripted={" + table + "}"]


def advertised(claude, events, requests):
    """Every tool the client offered its model."""
    if claude:  # the start event also lists deferred tools, which requests may leave out
        return sorted(next(e for e in events if e.get("subtype") == "init")["tools"])
    names = set()

    def collect(tools, group=""):
        for t in tools or []:
            name = group + (t.get("name") or t.get("type"))
            if t.get("tools"):
                collect(t["tools"], name + "/")
            else:
                names.add(name)
            # Codex describes the tools its code tool can call under headings in that tool's text.
            names.update(f"{name}: {n}" for n in re.findall(r"^### `([^`]+)`", t.get("description") or "", re.M))
    for r in requests:
        collect(r.get("tools"))
        for item in r["input"]:
            if item.get("type") == "additional_tools":
                collect(item["tools"])
    return sorted(names)


def web_tools(names):
    return [n for n in names if "web" in n.lower()]


def without_integration(names):
    """The offered tools apart from Minsky's own. Both arms of a pair must have the same."""
    return [n for n in names if "mcp__minsky" not in n]
