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
    def __init__(self, p, workspace, sid, secret, evidence, protected=(), private=None):
        """`protected`: top-level names in the workspace that no edit may reach, though the service could write them.

        `private`: the folder the service takes for the workspace, when that is not the workspace itself. The service
        opens paths by name and follows links, so whoever can change the workspace could point it anywhere. With
        `private` it only ever opens a copy that nobody else can reach, and this class moves the bytes."""
        self.p, self.workspace, self.sid = p, workspace, sid
        self.secret, self.evidence = secret, evidence
        self.protected, self.private = protected, private
        self.seq = 0

    def lend(self, path):
        """Put one file into the private folder. Returns (its bytes, the copy)."""
        before, copy = read_beneath(self.workspace, path), self.private / path
        copy.parent.mkdir(parents=True, exist_ok=True)
        copy.write_bytes(before)
        return before, copy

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
            require(permit(name, args, self.sid), "out-of-scope tool")
            if "path" in args:
                require("replace" not in args or args["path"].split("/")[0] not in self.protected,
                        "protected path")
                target = self.workspace / args["path"]
                require(target.resolve(strict=True) == target and target.is_file()
                        and target.stat().st_nlink == 1, "unsafe tool path")
                if self.private:
                    before, copy = self.lend(args["path"])
            params = dict(name=name, arguments=args)
        reply = self.rpc(method, params)
        if reply is None:
            return None
        reply["id"] = req["id"]
        if method == "initialize":
            reply["result"]["capabilities"] = {"tools": {}}
        if method == "tools/list":
            tools = [t for t in reply["result"]["tools"] if t["name"] in TOOLS]
            require({t["name"] for t in tools} == set(TOOLS), "missing MCP tools")
            reply["result"] = dict(tools=tools)
        if method == "tools/call":
            data = json.loads(reply["result"]["content"][0]["text"])
            require(data["success"], "service tool failed " + name)
            if "path" in args:
                require(data["session"] == self.sid, "wrong checkout")
                if name == "session_read_file":
                    # The file can be swapped after the check above. Only what a link-free open returns is
                    # passed on, compared without converting line endings.
                    want = before if self.private else read_beneath(self.workspace, args["path"])
                    require(data["content"].encode() == want, "divergent read")
                else:
                    require(data["edited"] and data["replaced"], "ineffective write")
                    if self.private:
                        replace_beneath(self.workspace, args["path"], before, copy.read_bytes())
                if self.private:
                    copy.unlink()
            self.evidence["calls"].append(name)
        return reply


@contextmanager
def service(root, w, evidence, *, db=None, confine=sandbox, config=None, sid=None, protected=(), private=False):
    """Register one canonical UUID pointing at the edited tree. No tasks or history.

    The defaults are the single-user path. In the trusted container, `db` is a local Postgres, `confine` adds
    nothing because the container is the boundary, `config` is an empty Bun config outside the tree, `sid` is the
    id already written to the instruction file, `protected` names what no edit may reach, and with `private` the
    service works on a private copy of each file (see Service)."""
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
            config = home / ".config/minsky/config.yaml"
            require(secret in config.read_text(), "missing service credential")
            for filename in ("config.yaml", "config.local.yaml"):
                data = (scratch / ".minsky" / filename).read_text().replace(str(scratch), str(w))
                require(secret not in data, "credential in project")
                (w / ".minsky" / filename).write_text(data)
            canonical = state / "sessions" / sid
            canonical.parent.mkdir(parents=True, exist_ok=True)
            if private:
                canonical.mkdir(mode=0o700)
            else:
                canonical.symlink_to(w, target_is_directory=True)
                require(canonical.samefile(w), "different checkout")
            require(sql("select count(*) from sessions") == "0", "dirty service")
            path = str(w).replace("'", "''")
            sql(f"""with project as (insert into projects (slug,repo_url)
                values ('offline/{sid}','{path}') returning id)
                insert into sessions(session,repo_name,repo_url,created_at,status,backend_type,project_id)
                select '{sid}','{sid}','{path}',now(),'ACTIVE','local',id from project""")
            require(sql("select session from sessions") == sid, "registration failed")
            with process(confine([ROOT], [home, w], [port]) + [*start, CLI, "mcp", "start"],
                         w, env, stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.DEVNULL, bufsize=0) as p:
                yield Service(p, w, sid, secret, evidence, protected, canonical if private else None)
    finally:
        for p in [home, *home.rglob("*")]:
            if p.is_dir() and not p.is_symlink():
                p.chmod(0o700)  # the trusted container makes its own config read-only
        shutil.rmtree(home)
