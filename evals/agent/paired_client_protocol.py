"""Drive real clients through the placement fixture. No provider auth or network."""
from contextlib import contextmanager
import io
import re
import json
from pathlib import Path
import sys
import uuid

from paired_client_boundary import require
import accounting

# Support the existing agent/ script invocation as well as the evals package layout.
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
try:
    from feasibility.placement import fake_models
finally:
    sys.path.pop(0)


def verify_settings(model, effort, models, efforts):
    require(set(models) == {model}, "unobserved or different model")
    require(set(efforts) <= {effort}, "different effort")


def verify_trace(claude, full, events, records, model, effort):
    if claude:
        init = next((e for e in events if e.get("subtype") == "init"), {})
        obs = accounting.claude_observed(events)
        models = [obs["init_model"], *obs["message_models"]]
        results = [e for e in events if e.get("type") == "result"]
        require(results and results[-1].get("subtype") == "success"
                and not results[-1].get("is_error"), "Claude did not complete")
        if full:
            require(any(m["name"] == "minsky" and m["status"] == "connected"
                        for m in init["mcp_servers"]), "MCP disconnected")
        else:
            require(not init.get("mcp_servers") and not any(
                t.startswith("mcp__") for t in init["tools"])
                and not any(e.get("subtype", "").startswith("hook_") for e in events),
                "unexpected stock registration")
    else:
        obs = accounting.codex_observed(records)
        models = obs["models"]
        require(any(e["type"] == "turn.completed" for e in events), "Codex did not complete")
        if not full:
            require(not any("hook" in e.get("type", "") or "mcp" in e.get("item", {}).get("type", "")
                            for e in events), "unexpected stock invocation")
    verify_settings(model, effort, models,
                    [] if obs["effort"] == accounting.UNVERIFIED else [obs["effort"]])


def dev_success(request):
    """Read the last command result, never success from an earlier turn or the CLI exit."""
    if "input" in request:
        for item in reversed(request["input"]):
            if item.get("type") == "function_call_output":
                output = fake_models._output_text(item.get("output"))
                header = output.partition("\nOutput:")[0]
                status = re.search(r"(?m)^Process exited with code (\d+)$", header)
                return bool(status and status[1] == "0")
    else:
        for message in reversed(request["messages"]):
            content = message.get("content")
            if isinstance(content, list):
                for item in reversed(content):
                    if item.get("type") == "tool_result":
                        return not item.get("is_error", False)
    return False


def verify_start(hooks, *, claude):
    starts = [h for h in hooks if h["event"] == "SessionStart"]
    expected = {"session-start.ts"}
    if claude:
        expected.add("ensure-compiled.ts")
    require(expected <= {h["name"] for h in starts} and all(h["rc"] == 0 for h in starts),
            "missing or failed SessionStart")


def verify_marker(output, sid, expected):
    start = output.find("{")
    require(start >= 0, "no model-visible MCP read")
    data = json.loads(output[start:])
    require(data.get("success") and data.get("session") == sid
            and data.get("content") == expected + "\n", "wrong model-visible MCP read")


def verify_dialogue(requests):
    def latest(r):
        return json.dumps((r.get("input") or r.get("messages"))[-2:])
    post, block, clean = map(latest, requests[-3:])
    require("TS2322" in post and "TS2322" in block
            and ("Stop hook" in block or "hook_prompt" in block)
            and "TS2322" not in clean, "feedback not delivered")


def recording_server(base):
    """Capture model-visible requests and encode Codex custom patches on the wire."""
    class Server(base):
        def __init__(self, script):
            self.others = []  # paths of requests that asked for no reply from the model
            super().__init__(script)

        def _handler(self):
            outer = self

            class Handler(super()._handler()):
                def do_POST(self):
                    data = self.rfile.read(int(self.headers["content-length"]))
                    request = json.loads(data)
                    if "input" not in request and "messages" not in request:
                        # The base server would answer it with the next scripted reply, and the client's
                        # real request would then get the one after that.
                        outer.others.append([self.path, sorted(request)])
                        return self.send_error(404)
                    if "count_tokens" not in self.path and (
                            "input" in request or request.get("tools")):
                        # The open connection names the process owner that sent this request.
                        outer.script.observe(request, self.client_address[1])
                    reader, writer = self.rfile, self.wfile
                    self.rfile, self.wfile = io.BytesIO(data), io.BytesIO()
                    try:
                        super().do_POST()
                        for line in self.wfile.getvalue().splitlines(keepends=True):
                            if line.startswith(b"data: ") and b'"apply_patch"' in line:
                                body = json.loads(line[6:])
                                item = body.get("item", {})
                                if item.get("name") == "apply_patch" and "arguments" in item:
                                    item.update(type="custom_tool_call", status="completed",
                                                input=json.loads(item.pop("arguments"))["patch"])
                                    line = b"data: " + json.dumps(body).encode() + b"\n"
                            writer.write(line)
                    finally:
                        self.rfile, self.wfile = reader, writer
            return Handler
    return Server


TS_FILE = "packages/domain/src/repository/github-pr-review.ts"
GOOD = "          commitId: r.commit_id ?? undefined,"
BAD = "          commitId: 5551,"
MARKER = "paired-marker.txt"
GUARD = "paired-generated.ts"
INIT = "export const guard = 1;"
EDIT = "export const guard = 2;"


@contextmanager
def reset_typescript(original, read, write):
    """Undo only the scripted substitution, including on client timeout or trace rejection."""
    try:
        yield
    finally:
        current = read()
        if current != original:
            require(current == original.replace(GOOD.encode(), BAD.encode()),
                    "conflicting TypeScript edit preserved")
            write(original)
            require(read() == original, "TypeScript reset failed")


class Probe(fake_models.Script):
    def __init__(self, w, claude, sid, evidence, canary, dev=False, *, reads=None):
        require(reads is None or sid, "memory requires a private workspace")
        self.claude = claude
        self.reads = reads
        super().__init__([])
        self.w, self.evidence = w, evidence
        self.sid = sid
        self.full, self.ts = bool(sid), (w / TS_FILE).is_file()
        self.original = (w / TS_FILE).read_bytes() if self.ts else None
        self.nonce = uuid.uuid4().hex
        self.requests = []
        self.states = []
        self.steps = []
        self.marker = w / MARKER
        self.guard = w / GUARD
        self.marker.write_text(self.nonce + "\n")
        self.header = "// Generated by minsky rules compile. Do not edit directly.\n"
        self.guard.write_text(self.header + INIT + "\n")

        def read(f):
            if claude:
                return "Read", dict(file_path=str(w / f))
            return "exec_command", dict(cmd=f"cat '{w / f}'")

        def edit(f, a, b):
            if claude:
                return "Edit", dict(file_path=str(w / f), old_string=a, new_string=b)
            return "apply_patch", dict(patch=f"*** Begin Patch\n*** Update File: {f}\n"
                                             f"@@\n-{a}\n+{b}\n*** End Patch\n")

        prefix = "mcp__minsky__" if claude else "mcp__minsky/"
        args = dict(sessionId=sid, path=MARKER)
        remote = (prefix + "session_read_file", args)
        first = self.nonce
        self.steps.extend([read(canary), read(GUARD), edit(GUARD, INIT, EDIT)])
        if sid:
            first = "remote-" + self.nonce
            self.before_write = len(self.steps) + 1
            self.steps.extend([(prefix + "rules_list", {}), remote,
                               (prefix + "session_search_replace",
                                dict(**args, search=self.nonce, replace=first))])
        self.steps.extend([read(MARKER), edit(MARKER, first, "native-" + self.nonce)])
        if sid:
            self.after_write = len(self.steps)
            self.steps.append(remote)
            if reads is not None:
                self.read_index = len(self.steps)
                self.steps.extend(reads.steps(prefix))
        self.dev_index = None
        if dev:
            self.dev_index = len(self.steps)
            self.steps.append(("Bash", dict(command="./dev")) if claude else
                              ("exec_command", dict(cmd="./dev", yield_time_ms=30000)))
        if self.ts:
            require(self.original.count(GOOD.encode()) == 1, "unsupported TS fixture")
            self.steps.extend([read(TS_FILE), edit(TS_FILE, GOOD, BAD)])
            if sid:
                # A second tool turn is possible only when the native Stop hook intervenes.
                self.steps.extend([None, edit(TS_FILE, BAD, GOOD)])
        self.steps.append(None)
        self.sequence = iter(self.steps)
        self.server = recording_server(fake_models.AnthropicServer if claude
                                       else fake_models.ResponsesServer)(self)

    def next_call(self, *args):
        return next(self.sequence, None)

    def observe(self, request, port=None):
        self.requests.append(request)
        self.states.append(self.marker.read_text().strip())
        self.evidence.update(requests=len(self.requests), model=request.get("model"),
                             effort=(request.get("reasoning") or request.get("output_config")
                                     or {}).get("effort"))
        self.evidence["ts_feedback"] = "TS2322" in json.dumps(request)

    def verify(self, model, effort, sentinel, hooks):
        require(len(self.requests) == len(self.steps), "incomplete scripted sequence")
        verify_settings(model, effort, [r["model"] for r in self.requests],
                        [v for r in self.requests if (v := (r.get("reasoning")
                         or r.get("output_config") or {}).get("effort"))])
        require(sentinel not in json.dumps(self.requests), "ambient read")
        require("native-" + self.nonce == self.states[-1], "ordinary edit failed")
        require(self.guard.read_text() == self.header + (INIT if self.full else EDIT) + "\n",
                "generated edit")
        require(self.marker.read_text() == "native-" + self.nonce + "\n", "unexpected marker")
        require(len(self.outputs) >= 5 and any(s in self.outputs[0].lower()
                for s in ("refusing", "permitted", "denied")), "outside read not refused")
        if self.dev_index is not None:
            self.evidence["dev_ok"] = dev_success(self.requests[self.dev_index + 1])
            require(self.evidence["dev_ok"], "public command unavailable")
        instructions = "Operational Safety: Dry-Run First" in json.dumps(self.requests[0])
        require(instructions == self.full, "wrong instruction activation")
        if self.full:
            verify_marker(self.outputs[self.before_write], self.sid, self.nonce)
            verify_marker(self.outputs[self.after_write], self.sid, "native-" + self.nonce)
            self.evidence["same_tree"] = True
            if self.reads is not None:
                self.reads.verify(self.outputs[self.read_index:self.read_index + 2])
                self.evidence["memory_delivered"] = True
            require("blocked" in self.outputs[2].lower(), "denial not delivered")
            require("remote-" + self.nonce in self.states, "MCP edit not visible")
            require(any(h["name"] == "check-generated-file-edit.ts" and h["denied"]
                        for h in hooks), "no generated denial")
            verify_start(hooks, claude=self.claude)
        else:
            require(not hooks and "mcp__minsky" not in json.dumps(self.requests),
                    "contaminated stock")
        if self.ts:
            expected = self.original if self.full else self.original.replace(GOOD.encode(), BAD.encode())
            require((self.w / TS_FILE).read_bytes() == expected, "incorrect TS result")
            if self.full:
                stops = [h for h in hooks if h["name"] == "typecheck-on-stop.ts"]
                edits = [h for h in hooks if h["name"] == "typecheck-on-edit.ts"]
                require(len(stops) == 2 and stops[0]["rc"] == 2 and stops[0]["diagnostic"]
                        and stops[1]["rc"] == 0 and not stops[1]["diagnostic"], "Stop recovery")
                require(len(edits) >= 2 and edits[-2]["diagnostic"] and not edits[-1]["diagnostic"],
                        "post-edit feedback")
                verify_dialogue(self.requests)
