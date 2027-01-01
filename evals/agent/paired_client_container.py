"""Host side of one contained trial: the client runs as a worker user, Minsky as another user in a second container.

The caller holds both study locks. Replies are scripted, credentials synthetic, and there is no external network.
The task tree is copied in from the case workspace, and the client's change is copied back only after every check.
"""
from contextlib import contextmanager
import json
from pathlib import Path
import subprocess as sp
import time
import uuid

import paired_client_tree as tree
from paired_client_boundary import Invalid, require
from paired_client_docker import AS_TRUSTED, AS_WORKER, Docker, Plan
from paired_client_layout import PRIVATE, WORKER
from paired_client_limits import CLEANUP, READ, SETUP, Limits
from paired_client_script import probe_files

HERE = Path(__file__).resolve().parent
# What runs on the trusted side. The harness itself is not among them: it is part of the trusted image.
MODULES = ("accounting", "client", "project", *(f"paired_client_{n}" for n in (
    "boundary", "hooks", "layout", "options", "postgres", "protocol", "reports", "script", "service", "split", "stage", "trust",
    "trusted")))
MIN_FREE = 50 << 30  # on Docker's own disk
SESSIONS_LIMIT = 64 << 20


def bundle(job):
    """Our code and one trial's settings, for the trusted user's private folder."""
    files = {f"code/agent/{n}.py": HERE / f"{n}.py" for n in MODULES}
    files.update({f"code/agent/paired_client/{n}": HERE / "paired_client" / n for n in ("launch.py", "watch.py")})
    files["code/feasibility/placement/fake_models.py"] = HERE.parent / "feasibility/placement/fake_models.py"
    content = {name: (p.read_bytes(), False) for name, p in files.items()}
    return tree.pack({**content, "code/job.json": (json.dumps(job).encode(), False)})


@contextmanager
def trusted_side(docker, command, errors, limit):
    """(receive, send) of JSON messages, `limit` seconds long at most. `errors` keeps its private diagnostics."""
    with open(errors, "xb") as err:
        p = sp.Popen([*docker.command, *command], env=docker.env, stdin=sp.PIPE, stdout=sp.PIPE, stderr=err)

        def receive(seconds):
            with docker.deadline(seconds, p):
                line = p.stdout.readline()
            require(line, "the trusted side ended without an answer")
            return json.loads(line)

        def send(message):
            p.stdin.write(json.dumps(message).encode() + b"\n")
            p.stdin.flush()
        try:
            with docker.deadline(limit, p):
                yield receive, send
        finally:
            p.kill()
            p.wait()
            for stream in (p.stdin, p.stdout):
                stream.close()


def verify_processes(rows, ev):
    """The kernel's view: the client is one unprivileged worker process, all it started is the worker's, none is left."""
    seen, left = rows["seen"], rows["left"]
    mains = [r for r in seen.values() if r["PPid"] == "0"]
    ev["client_process"] = mains
    require(len(mains) == 1 and mains[0]["Name"] in ("claude", "codex"), "client identity")
    main, = mains
    require(main["Uid"].split() == [str(WORKER)] * 4 and not int(main["CapEff"], 16) and not int(main["CapBnd"], 16)
            and main["NoNewPrivs"] == "1", "client privilege")
    require({r["Uid"] for r in seen.values()} == {main["Uid"]} and not left, "worker processes")


def run_native(docker, plan, prompt, process, root, ev, seconds, begun, *, before_native=None):
    """The client itself, for `seconds` at most. `process` launches it, with the prompt as the last argument of the
    command. `begun` is when the trial's setup began."""
    watcher = sp.Popen([*docker.command, *plan.watch()], env=docker.env, stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.DEVNULL)
    try:
        with docker.deadline(SETUP, watcher):
            require(watcher.stdout.readline() == b"ready\n", "the process watcher did not start")
        if before_native is not None:
            before_native()  # Waiting for permission counts against setup, never the measured client time.
        started = time.monotonic()
        require(started - begun <= SETUP, "the setup took too long, so the client was not started")
        with process([*docker.command, *plan.client(), "--", prompt], root, docker.env, stdin=sp.DEVNULL, stdout=sp.PIPE,
                     stderr=sp.PIPE) as p:
            try:
                out, err = docker.wait_client(p, timeout=seconds)
            finally:
                ev["seconds"] = dict(setup=started - begun, agent=time.monotonic() - started)
        (root / "client.jsonl").write_bytes(out)
        (root / "client.stderr").write_bytes(err)
        ev["stderr_bytes"] = len(err)
        rows = json.loads(watcher.communicate(timeout=READ)[0])
    finally:
        watcher.kill()
        watcher.wait()
        for stream in (watcher.stdin, watcher.stdout):
            stream.close()
    if p.returncode == 0:  # otherwise the exit code is the reason, reported by the trusted side
        verify_processes(rows, ev)
    return dict(rc=p.returncode, out=out.decode(errors="replace"))


def start(docker, plan, job, trusted, files, empty, case):
    """Both containers with the task tree in place, and the paths in it that are not the task's."""
    blocks, size = map(int, docker(*plan.free_space()).split())
    require(blocks * size >= MIN_FREE, "less than 50 GiB free on Docker's disk")
    for command in plan.volumes():
        docker(*command)
    staged = json.loads(docker(*plan.run_stage(), data=bundle(job)))
    require(staged["protectedFiles"] == trusted["protectedFiles"], "the protected files are not the reviewed ones")
    docker(*plan.run_trusted())
    docker(*plan.run_agent())
    docker.verify(plan)
    docker(*plan.unpack_as(plan.agent, AS_WORKER, "/testbed"), data=tree.pack(files, empty))
    skip = list(case["byproducts"])
    if case["image_files"]:
        copied = json.loads(docker(*plan.copy_image_files(case["image_files"]),
                                   data=(HERE / "paired_client/image_files.py").read_bytes()))
        require(copied, "the image has none of the reviewed install files")
        skip += copied
    docker(*plan.init_git())
    return skip


def run(*, workspace, root, prompt, dev, exact_task, provider, model, effort, arm, settings, process, evidence,
        make_docker=Docker, before_native=None, on_trial=None):
    """One trial. Raises Invalid with the reason, or leaves the client's change in `workspace`."""
    case, trusted, claude, full = settings.case, settings.trusted, provider == "claude", arm == "minsky"
    require(exact_task and not dev, "a contained run uses the frozen prompt and offers no ./dev helper")
    require(tree.sha(prompt.encode()) == case["prompt"][1], "the prompt is not the reviewed one of this case")
    files, empty = tree.read(workspace)
    tree.verify_case(files, empty, case)

    trial, sid = uuid.uuid4().hex, str(uuid.uuid4()) if full else None
    evidence.update(backend="container", trial=trial, provider=provider, arm=arm, offline=True, auth="synthetic", dev=False)
    (root / "trial").write_text(trial + "\n")  # names the leftovers if this process is killed
    limits = Limits(settings.agent_seconds)
    evidence["limits"] = limits.record()
    plan = Plan(trial, trusted["image"], case["agent_image"], claude, full, limits.containers)
    docker = make_docker(root / "docker")
    job = dict(provider=provider, claude=claude, sid=sid, model=model, effort=effort, prompt=prompt, versions=trusted["versions"],
               hooks=trusted["hooks"][provider], case={k: case[k] for k in ("package", "imports", "readme", "check")},
               start=tree.start_digest(files))
    for image in (plan.trusted_image, plan.agent_image):
        require(docker("image", "inspect", "-f", "{{.Id}}", image, check=False).decode().strip() == image,
                f"an image of {settings.key} is not in Docker: {image}")
    if on_trial is not None:
        on_trial(trial, None)
    begun = time.monotonic()
    try:
        skip = start(docker, plan, job, trusted, files, empty, case)
        docker(*plan.unpack_as(plan.trusted, AS_TRUSTED, PRIVATE), data=bundle(dict(job, skip=skip)))
        with trusted_side(docker, plan.serve(), root / "trusted.stderr", limits.trusted) as (receive, send):
            message = receive(SETUP)
            if message.get("ready"):
                result = run_native(docker, plan, prompt, process, root, evidence, limits.agent, begun,
                                    before_native=before_native)
                sessions = [] if claude else list(tree.unpack(docker.read(*plan.export_sessions(), limit=SESSIONS_LIMIT)).values())
                (root / "sessions.jsonl").write_bytes(b"".join(data for data, _ in sessions))
                after = tree.unpack(docker.read(*plan.export_tree(skip), limit=tree.LIMIT))
                send(dict(result, sessions=[data.decode(errors="replace") for data, _ in sessions]))
                message = receive(CLEANUP)
        evidence.update(message["evidence"])
        require(not message["reason"], message["reason"])
        change = tree.change(files, after, skip)
        evidence["handed_over"] = {n: entry and [tree.sha(entry[0]), entry[1]] for n, entry in change.items()}
        # Names, contents and modes: the tree was read separately here and on the trusted side.
        require(evidence["handed_over"] == message["changed"], "the handed-over change is not the verified one")
    finally:
        evidence["removed"] = False
        try:
            evidence["removed"] = docker.remove(trial)
        except (Invalid, OSError, sp.SubprocessError):
            evidence["removed"] = False
        finally:
            if on_trial is not None:
                on_trial(trial, evidence["removed"] is True)
        # Always the final word: with something left behind, no further trial may start.
        require(evidence["removed"], "containers or volumes left behind")
    # Only now, with every check passed and nothing left running. The file that only tests a hook stays behind, like the
    # reserved probe files of the single-user path.
    change.pop(probe_files(case)[1])
    tree.apply(workspace, change)
