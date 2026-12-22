"""Trusted side of one contained trial (uid 20001, its own container). Started by paired_client_container.py.

    python3 -I -B paired_client_trusted.py stage|serve        settings in job.json beside our folder

`serve` runs the Minsky service, hooks, relay and scripted provider, and verifies the run. It never starts the client
and cannot ask the host for anything. It says once that it is ready, the host then runs one fixed command as the worker
and sends back the result, and this side answers with the evidence. Nothing here is visible in the agent container.
"""
from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import stat
import subprocess as sp
import sys

MODULES = Path(__file__).resolve().parent
TREE_LIMIT = 128 << 20


def tree_listing(w, skip):
    """path -> [sha256, mode, uid] of the task's files. A link is listed by its target and never followed. The worker made
    this tree, so anything else that is not a plain file, or too much of it, is refused before it is read."""
    from paired_client_boundary import open_beneath, require
    from paired_client_layout import ignored
    out, left = {}, TREE_LIMIT
    for base, dirs, files in os.walk(w):
        rel = Path(base).relative_to(w)
        dirs[:] = [d for d in dirs if not ignored(str(rel / d), skip)]
        for name in (str(rel / f) for f in files if not ignored(str(rel / f), skip)):
            st = (w / name).lstat()
            if stat.S_ISLNK(st.st_mode):
                out[name] = ["link:" + os.readlink(w / name), oct(st.st_mode & 0o7777), st.st_uid]
                continue
            with os.fdopen(open_beneath(w, name, os.O_RDONLY), "rb") as f:
                st, content = os.fstat(f.fileno()), hashlib.sha256()
                require(stat.S_ISREG(st.st_mode), "the task tree holds a special file")
                while chunk := f.read(1 << 20):
                    left -= len(chunk)
                    require(left >= 0, "the worker's files are over the size limit")
                    content.update(chunk)
            out[name] = [content.hexdigest(), oct(st.st_mode & 0o7777), st.st_uid]
    return out


def listing_digest(listing):
    return hashlib.sha256(json.dumps(listing, sort_keys=True).encode()).hexdigest()


def fingerprint(tops):
    """Content, mode and owner of everything the worker must not change."""
    out = {}
    for top in tops:
        for p in [top, *(top.rglob("*") if top.is_dir() and not top.is_symlink() else [])]:
            if p.is_symlink() or p.exists():
                st = p.lstat()
                out[str(p)] = [oct(st.st_mode), st.st_uid, p.read_bytes() if p.is_file() else b""]
    return out


def make_read_only(tops):
    """Even for us: the service has our uid and opens paths that the worker names, following links."""
    for top in tops:
        for p in [*(top.rglob("*") if top.is_dir() else []), top]:
            if not p.is_symlink():
                p.chmod(p.stat().st_mode & ~0o222)


def version(env, *cmd):
    return sp.run(cmd, env=env, cwd="/", capture_output=True, text=True, timeout=25).stdout.split()


class Trial:
    def __init__(self, job, evidence):
        from paired_client_layout import HOME, PRIVATE, TREE, integration, protected
        self.job, self.ev, self.claude, self.sid = job, evidence, job["claude"], job["sid"]
        self.full, self.case = bool(job["sid"]), job["case"]
        self.root, self.w, self.home = PRIVATE, TREE, HOME
        self.mounts = protected(self.claude, self.full)
        self.completed = integration(self.claude, self.full)[1]
        self.stack = ExitStack()
        self.relay = None

    def start(self):
        """Everything up to the point where the client may run."""
        from paired_client_boundary import BUN, environment, require
        from paired_client_layout import APP, BINARY, WORKER
        from paired_client_options import options
        from paired_client_reports import HookMetrics
        from paired_client_script import CaseScript
        from paired_client_split import peer_uid
        import paired_client_trust as trust
        job, ev, w = self.job, self.ev, self.w
        self.before = tree_listing(w, job["skip"])
        require(listing_digest(self.before) == job["start"], "the tree is not exactly the public files")
        app = self.root / "app"
        env = environment(app, w)
        env.update(PATH=os.environ["PATH"], LANG="C.UTF-8", LC_ALL="C.UTF-8", USER="worker", SHELL="/bin/bash", TZ="Etc/UTC")
        binary, want = BINARY[job["provider"]], job["versions"]
        require(want[job["provider"]] in version(env, binary, "--version"), "unexpected client version")
        require(version(env, str(BUN), "--version") == [want["bun"]], "unexpected Bun")
        ev["version"] = want[job["provider"]]
        canary, self.sentinel = self.root / "canary", secrets.token_hex(24)
        canary.write_text(self.sentinel)
        config = self.root / "bunfig.toml"
        config.write_text("")
        os.umask(0o002)  # what the service creates in the shared tree stays editable by the worker

        mcp = self.start_minsky(config) if self.full else None
        self.script = CaseScript(w, self.claude, self.sid, canary, self.case)
        server = self.stack.enter_context(self.script.server)
        self.metrics, url = None, None
        if not self.claude:
            self.metrics = self.stack.enter_context(HookMetrics(lambda *ports: peer_uid(*ports) == WORKER))
            url = f"http://127.0.0.1:{self.metrics.port}/v1/metrics"
        cmd = options(binary, w, env, self.claude, job["model"], job["effort"], f"http://127.0.0.1:{server.port}",
                      mcp, False, contained=True, metrics=url)
        require(not any("hook-trust" in a for a in cmd), "hook trust bypass")
        if not self.claude:
            if self.full:
                trust.register(binary, w, env, ev)
            # CODEX_HOME is a sticky folder we own: Codex can add state, and only we can replace this file.
            shutil.copyfile(app / ".codex/config.toml", self.home / ".codex/config.toml")
            (self.home / ".codex/config.toml").chmod(0o644)
        env = {k: v.replace(str(app), str(self.home)) for k, v in env.items()}
        self.write_launch(APP, cmd, env)
        self.guard(APP)

    def start_minsky(self, config):
        import paired_client_hooks as hooks
        from paired_client_boundary import require
        from paired_client_layout import APP
        from paired_client_postgres import database
        from paired_client_service import service
        from paired_client_split import SplitRelay
        svc = self.stack.enter_context(service(self.root, self.w, self.ev, db=database, confine=lambda *a: [], config=config,
                                               sid=self.sid, protected=self.mounts))
        self.relay = SplitRelay(self.root, self.w, svc, self.ev, config=config, sample=self.case["readme"])
        self.stack.callback(self.relay.release)
        _, mcp = self.stack.enter_context(hooks.serving(self.relay, self.claude, APP))
        require(self.ev["configured"] == self.job["hooks"], "hook count mismatch")
        return mcp

    def write_launch(self, app, cmd, env):
        """What paired_client/launch.py turns into the client. The prompt arrives on its own command line."""
        from paired_client_boundary import require
        from paired_client_layout import AGENT_PATH, CODEX
        env["PATH"] = AGENT_PATH if self.claude else f"{CODEX}/codex-path:{AGENT_PATH}"  # Codex brings its own ripgrep
        require(not any(str(self.root) in x for x in [*cmd, *env.values()]), "trusted path given to the worker")
        prompt = hashlib.sha256(self.job["prompt"].encode()).hexdigest()
        (app / "launch.json").write_text(json.dumps(dict(argv=cmd, env=env, promptSha256=prompt)))
        self.ev["prompt_sha256"] = prompt

    def guard(self, app):
        """Lock and fingerprint every file the worker must not change."""
        from paired_client_boundary import ROOT
        service = self.root / "service/.config"
        database = [self.root / "db/data" / n for n in ("pg_hba.conf", "postgresql.conf")] if self.full else []
        ours = [app, MODULES, *(self.w / m for m in {"node_modules", *self.completed}), *([service] if self.full else []), *database]
        make_read_only(ours)
        kind = ".claude" if self.claude else ".codex"
        self.guarded = [*ours, *(self.w / m for m in self.mounts), self.root / "canary", ROOT / kind / "hooks", ROOT / "src/cli.ts",
                        *([] if self.claude else [self.home / ".codex/config.toml"])]
        self.safe = fingerprint(self.guarded)
        self.ev["protected_files"] = len(self.safe)

    def finish(self, result):
        """Verify the finished client run and return what the host needs to check the handed-over change."""
        import client
        from paired_client_boundary import require
        from paired_client_hooks import HOOK_TIMEOUT
        from paired_client_layout import WORKER
        from paired_client_options import advertised, web_tools
        from paired_client_protocol import verify_trace
        from paired_client_reports import claude_calls
        job, ev, script = self.job, self.ev, self.script
        # The host has seen every worker process end. What they asked for may still be running or being recorded.
        for server in (self.relay and self.relay.server, self.metrics and self.metrics.server):
            if server:
                server.drain(HOOK_TIMEOUT + 10)
        events = client.acct._parse_lines(result["out"].splitlines())
        records = [r for text in result["sessions"] for r in client.acct._parse_lines(text.splitlines())]
        # Recorded first, so a refused run still shows what happened.
        ev.update(rc=result["rc"], request_uids=script.uids, requests=len(script.requests), polls=script.polls,
                  script_errors=script.errors, other_requests=script.server.others, event_types=sorted({e.get("type", "") for e in events}),
                  tests={k: re.findall(r"\d+ (?:passed|failed|skipped)", script.result[k])
                         for k in ("tests broken", "tests fixed") if k in script.result},
                  client_tools=advertised(self.claude, events, script.requests) if events and script.requests else [])
        if self.relay:
            ev.update(relay_errors=self.relay.errors, ledger_clear=self.relay.state_clear(), typecheck_skipped=self.relay.skipped)
        ev["usage"] = client.acct.claude_usage(events) if self.claude else client.acct.codex_usage(events, records)
        self.compare_hooks(claude_calls(events) if self.claude else self.metrics.calls())
        require(result["rc"] == 0, "native client failed")
        require(not (self.relay and self.relay.errors), "relay failure")
        require(not ev["hook_problems"], "hook calls differ between the client and the relay")
        verify_trace(self.claude, self.full, events, records, job["model"], job["effort"])
        script.verify(job["model"], job["effort"], self.sentinel, job["prompt"], ev["hooks"])
        require(ev["client_tools"] and not web_tools(ev["client_tools"]), "a web tool is offered")
        if self.full:
            require(ev["ledger_clear"], "unconsumed typecheck state")
            require(ev.get("wrong_id_denied") and ev["calls"] == ["rules_list", "session_read_file", "session_search_replace",
                                                                  "session_read_file"], "MCP round trip")
        after = tree_listing(self.w, job["skip"])
        changed = sorted(k for k in after.keys() | self.before.keys() if after.get(k) != self.before.get(k))
        require({v[2] for v in after.values()} == {WORKER}, "a task file is not the worker's")
        self.verify_edits(changed)
        require(not any((self.w / "node_modules").iterdir()), "node_modules is not empty")
        require(fingerprint(self.guarded) == self.safe, "a protected file changed")
        ev["scripted_edits"] = "verified"
        # Content and mode as verified here, for the host to compare with what it hands over.
        return {k: after[k][:1] + [bool(int(after[k][1], 8) & 0o111)] if k in after else None for k in changed}

    def compare_hooks(self, reported):
        """Record both accounts of the hook calls. In the stock arm both must be empty."""
        from collections import Counter
        from paired_client_reports import codex_limits, possible_timeouts, problems
        served = self.relay.served if self.relay else Counter()
        configured = Counter(event for event, _ in self.relay.hooks) if self.relay else Counter()

        def rows(calls):
            return sorted([event, str(result), n] for (event, result), n in calls.items())
        found = problems(self.claude, reported, served, configured, self.metrics.unread() if self.metrics else ())
        if self.metrics:
            found += possible_timeouts(self.metrics, codex_limits(self.relay.limits if self.relay else ()))
            self.ev["slowest_hook_ms"] = rows(self.metrics.slowest)
        self.ev.update(hook_calls=dict(client=rows(reported), relay=rows(served)), hook_problems=found)

    def verify_edits(self, changed):
        """Exactly the scripted edits, including the one the generated-file hook must have stopped."""
        from paired_client_boundary import read_beneath, require
        from paired_client_script import BANNER, probe_files
        new, generated = probe_files(self.case)
        readme, title = self.case["readme"]
        require(changed == sorted([readme, new, generated]), "unexpected change in the tree")
        got = {name: read_beneath(self.w, name).decode(errors="replace") for name in changed}
        require(got[new] == "value = 3\n" and f"{title} (probe)\n" in got[readme], "ordinary edit failed")
        require(got[generated] == BANNER + f"value = {1 if self.full else 2}\n", "generated edit")


def serve(job, send, receive):
    from paired_client_boundary import Invalid
    ev = dict(hooks=[], usage=None, dev_ok=None)
    trial, changed = Trial(job, ev), None
    try:
        with trial.stack:
            trial.start()
            send(dict(ready=True))
            changed = trial.finish(receive())
        reason = None
    except Invalid as exc:
        reason = str(exc)
    except Exception as exc:  # a type name only: the message could quote service output or a tool payload
        reason = type(exc).__name__
    send(dict(reason=reason, changed=changed, evidence=ev))


def use_harness(harness):
    """Our modules come from the host. The harness they stage and run is the image's own."""
    sys.path[:0] = [str(MODULES)]
    import client
    client.ROOT = harness


def main():
    # Only messages go to stdout. Anything a library prints goes to stderr.
    channel, sys.stdout = sys.stdout, sys.stderr
    os.environ.clear()
    os.environ.update(PATH="/usr/local/bin:/usr/lib/postgresql/17/bin:/usr/bin:/bin", USER="minsky", LANG="C.UTF-8",
                      HOME="/run/trusted")
    use_harness(Path("/opt/minsky"))

    def send(message):
        channel.write(json.dumps(message) + "\n")
        channel.flush()
    job = json.loads((MODULES.parent / "job.json").read_text())
    if sys.argv[1:] == ["stage"]:
        import paired_client_stage
        send(paired_client_stage.main(job))
    elif sys.argv[1:] == ["serve"]:
        os.umask(0o022)
        serve(job, send, lambda: json.loads(sys.stdin.readline()))
    else:
        sys.exit("unknown mode")


if __name__ == "__main__":
    main()
