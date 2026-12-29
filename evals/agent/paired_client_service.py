"""Private variant of project.project. Caller holds the two study Docker locks."""
from contextlib import contextmanager
import json
from pathlib import Path
import re
import secrets
import select
import shutil
import subprocess as sp
import time
import uuid
from urllib.parse import quote, urlunsplit

from paired_client_boundary import (
    ROOT, bun, environment, process, read_beneath, replace_beneath, require, sandbox,
)

TOOLS = ("rules_list", "rules_get", "session_read_file", "session_search_replace")
IMAGE = "pgvector/pgvector:pg17"
CLI = ROOT / "src/cli.ts"


def permit(name, args, sid):
    if name == "rules_list":
        return not args
    if name == "rules_get":
        return set(args) == {"id"} and bool(re.fullmatch(r"[\w-]+", args["id"]))
    if name not in TOOLS or args.get("sessionId") != sid:
        return False
    keys = {"sessionId", "path"}
    if name == "session_search_replace":
        keys.update({"search", "replace"})
    return (set(args) == keys and all(isinstance(x, str) for x in args.values())
            and all(p and p not in {".", "..", ".git"} for p in args["path"].split("/")))


@contextmanager
def database(root, secret, evidence):
    home = root / "docker"
    home.mkdir()

    def docker(*args, env=None, check=True):
        p = sp.run(["/usr/local/bin/docker", "--host", "unix:///var/run/docker.sock", *args],
                   env=dict(HOME=str(home), PATH="/usr/bin:/bin:/usr/local/bin", **(env or {})),
                   capture_output=True, text=True, timeout=30)
        require(not check or not p.returncode, "docker " + args[0])
        return p.stdout.strip()

    require(shutil.disk_usage(root).free > 4 * 1024**3, "disk reserve")
    evidence["image"] = docker("image", "inspect", "-f", "{{.Id}}", IMAGE)
    name = "paired-" + uuid.uuid4().hex
    try:
        cid = docker("run", "--pull", "never", "-d", "--rm", "--name", name, "--memory",
                     "512m", "--memory-swap", "512m", "--cpus", "1", "--tmpfs",
                     "/var/lib/postgresql/data:rw,size=320m", "-e", "POSTGRES_PASSWORD",
                     "-p", "127.0.0.1::5432", IMAGE, env={"POSTGRES_PASSWORD": secret})
        require(re.fullmatch("[a-f0-9]{64}", cid), "invalid service id")
        addr = docker("port", cid, "5432/tcp")
        require(re.fullmatch("127.0.0.1:[0-9]+", addr), "nonlocal database")
        for _ in range(60):
            if "accepting connections" in docker("exec", cid, "pg_isready", "-U", "postgres",
                                                 "-h", "127.0.0.1", check=False):
                break
            time.sleep(.5)
        else:
            raise TimeoutError("postgres")

        def sql(query):
            return docker("exec", cid, "psql", "-XAt", "-v", "ON_ERROR_STOP=1",
                          "-U", "postgres", "-d", "postgres", "-c", query)

        require(sql("select count(*) from pg_tables where schemaname='public'") == "0",
                "dirty database")
        yield int(addr.split(":")[1]), sql
    finally:
        def present():
            return docker("ps", "-aq", "--filter", f"name=^/{name}$")
        if present():
            docker("stop", "-t", "2", name)
        evidence["removed"] = not present()
        require(evidence["removed"], "database cleanup")


class Service:
    def __init__(self, p, workspace, sid, secret, evidence, private, protected=(), *, reads=None):
        """`private`: the folder the service takes for the workspace. It opens paths by name and follows links, so
        whoever can change the workspace could point it anywhere. It therefore only ever opens a copy in `private`,
        and this class moves the bytes. `protected`: top-level names in the workspace that no edit may reach."""
        self.p, self.workspace, self.sid = p, workspace, sid
        self.secret, self.evidence = secret, evidence
        self.protected, self.private = protected, private
        self.seq = 0
        self.reads = reads
        self.returned = False

    @contextmanager
    def lend(self, path):
        """A context with one file's bytes and its copy in the private folder, which is removed afterwards."""
        before, copy = read_beneath(self.workspace, path), self.private / path
        copy.parent.mkdir(parents=True, exist_ok=True)
        copy.write_bytes(before)
        try:
            yield before, copy
        finally:
            copy.unlink(missing_ok=True)

    def rpc(self, method, params):
        self.seq += 1
        msg = dict(jsonrpc="2.0", method=method, params=params)
        if not method.startswith("notifications/"):
            msg["id"] = self.seq
        self.p.stdin.write((json.dumps(msg) + "\n").encode())
        if "id" not in msg:
            return None
        end = time.monotonic() + 30
        while time.monotonic() < end:
            if not select.select([self.p.stdout], [], [], .3)[0]:
                continue
            line = self.p.stdout.readline()
            require(line and self.secret.encode() not in line, "unsafe or unavailable MCP")
            try:
                reply = json.loads(line)
            except ValueError:
                continue  # Bun startup diagnostics are not protocol messages.
            if reply.get("id") == self.seq:
                return reply
        raise TimeoutError(method)

    def forward(self, req):
        method = req["method"]
        params = req.get("params", {})
        self.evidence.setdefault("methods", []).append(method if re.fullmatch(
            r"[A-Za-z/_.-]{1,60}", method) else "unknown")
        # Both native CLIs negotiate this optional extension before initialize.
        # Decline it at the protocol level. Forwarding it could expose the full registry.
        if method == "server/discover":
            return dict(jsonrpc="2.0", id=req["id"],
                        error=dict(code=-32601, message="Method not found"))
        if method in {"prompts/list", "resources/list", "resources/templates/list"}:
            key = "resourceTemplates" if method == "resources/templates/list" else method.split("/")[0]
            return dict(jsonrpc="2.0", id=req["id"], result={key: []})
        require(method in {"initialize", "notifications/initialized", "tools/list", "tools/call",
                           "ping", "notifications/cancelled"}, "unexpected method")
        if method == "tools/call":
            name, args = params["name"], params.get("arguments", {})
            if self.reads is not None and name in self.reads.tools:
                # Memory is served only from the bound page. Even the disposable
                # MCP service must never be asked to resolve a query or an ID.
                data = self.reads.call(name, args, self.returned)
                text = json.dumps(data, allow_nan=False)
                require(self.secret not in text, "unsafe memory response")
                reply = dict(jsonrpc="2.0", id=req["id"],
                             result=dict(content=[dict(type="text", text=text)]))
                if name == self.reads.search_name:
                    self.returned = True
                self.evidence["calls"].append(name)
                return reply
        reply = self.tool_call(params) if method == "tools/call" else self.rpc(method, params)
        if reply is None:
            return None
        reply["id"] = req["id"]
        if method == "initialize":
            reply["result"]["capabilities"] = {"tools": {}}
        if method == "tools/list":
            tools = [t for t in reply["result"]["tools"] if t["name"] in TOOLS]
            require({t["name"] for t in tools} == set(TOOLS), "missing MCP tools")
            if self.reads is not None:
                tools.extend(self.reads.schemas())
            reply["result"] = dict(tools=tools)
        return reply

    def tool_call(self, params):
        """One tool call within the allowed tools, session and paths."""
        name, args = params["name"], params.get("arguments", {})
        require(permit(name, args, self.sid), "out-of-scope tool")
        if "path" in args:
            reply = self.file_call(name, args)
        else:
            reply, _ = self.answer(name, args)
        self.evidence["calls"].append(name)
        return reply

    def answer(self, name, args):
        """(the service's reply, its decoded result)"""
        reply = self.rpc("tools/call", dict(name=name, arguments=args))
        data = json.loads(reply["result"]["content"][0]["text"])
        require(data["success"], "service tool failed " + name)
        return reply, data

    def file_call(self, name, args):
        path = args["path"]
        require("replace" not in args or path.split("/")[0] not in self.protected, "protected path")
        target = self.workspace / path
        require(target.resolve(strict=True) == target and target.is_file(), "unsafe tool path")
        with self.lend(path) as (before, copy):
            reply, data = self.answer(name, args)
            require(data["session"] == self.sid, "wrong checkout")
            if name == "session_read_file":
                require(data["content"].encode() == before, "divergent read")  # bytes: keep line endings
            else:
                require(data["edited"] and data["replaced"], "ineffective write")
                replace_beneath(self.workspace, path, before, copy.read_bytes())
        return reply


@contextmanager
def service(root, w, evidence, *, db=None, confine=sandbox, config=None, sid=None, protected=(), reads=None):
    """Register one canonical UUID for the edited tree. No tasks or history.

    The defaults are the single-user path. In the trusted container, `db` is a local Postgres, `confine` adds
    nothing because the container is the boundary, `config` is an empty Bun config outside the tree, `sid` is the
    id already written to the instruction file. `protected` names what no edit may reach."""
    sid = sid or str(uuid.uuid4())
    secret = secrets.token_hex(32)
    home = root / "service"
    env = environment(home, w)
    state = home / ".local/state/minsky"
    env.update(MINSKY_STATE_DIR=str(state))
    if config:
        env.update(BUN_OPTIONS=f"--config={config}")  # for Bun processes the service itself starts
    env["HOME"] = str(home)
    scratch = home / "init"
    scratch.mkdir()
    evidence["calls"] = []
    try:
        with (db or database)(root, secret, evidence) as (port, sql):
            sb = confine([ROOT], [home], [port])

            def run(args, data=""):
                p = sp.run(sb + args, cwd=scratch, env=env, input=data, text=True,
                           capture_output=True, timeout=90)
                require(p.returncode == 0, f"setup failed at {args[0]} {p.returncode}")

            run(["git", "init", "-q"])
            repo = ["--client", "codex", "--repo", str(scratch)]
            start = bun(config)
            run([*start, CLI, "init", *repo, "--mcp", "false", "--backend", "minsky"])
            # Never put the disposable password in OS argv or the candidate environment.
            loader = home / "connection.ts"
            loader.write_text("process.argv.push(...JSON.parse(await Bun.stdin.text()))")
            authority = f"postgres:{quote(secret, safe='')}@127.0.0.1:{port}"
            url = urlunsplit(("postgresql", authority, "/postgres", "", ""))
            run([*start, "--preload", loader, CLI, "setup", *repo, "--yes"],
                json.dumps(["--connection-string", url]))
            settings = home / ".config/minsky/config.yaml"
            require(secret in settings.read_text(), "missing service credential")
            for filename in ("config.yaml", "config.local.yaml"):
                data = (scratch / ".minsky" / filename).read_text().replace(str(scratch), str(w))
                require(secret not in data, "credential in project")
                (w / ".minsky" / filename).write_text(data)
            canonical = state / "sessions" / sid
            canonical.parent.mkdir(parents=True, exist_ok=True)
            canonical.mkdir(mode=0o700)  # empty: see Service
            require(sql("select count(*) from sessions") == "0", "dirty service")
            path = str(w).replace("'", "''")
            sql(f"""with project as (insert into projects (slug,repo_url)
                values ('offline/{sid}','{path}') returning id)
                insert into sessions(session,repo_name,repo_url,created_at,status,backend_type,project_id)
                select '{sid}','{sid}','{path}',now(),'ACTIVE','local',id from project""")
            require(sql("select session from sessions") == sid, "registration failed")
            with process(confine([ROOT], [home, w], [port]) + [*start, CLI, "mcp", "start"],
                         w, env, stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.DEVNULL, bufsize=0) as p:
                yield Service(p, w, sid, secret, evidence, canonical, protected, reads=reads)
    finally:
        for p in [home, *home.rglob("*")]:
            if p.is_dir() and not p.is_symlink():
                p.chmod(0o700)  # the trusted container makes its own config read-only
        shutil.rmtree(home)
