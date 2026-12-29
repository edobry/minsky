"""Host side: every Docker command of one contained trial, and the only place that runs them.

`Plan` builds argument lists from the reviewed settings, the provider, the arm and a random trial id. Nothing in it can
come from the task or the worker. Containers have no capabilities, no external network and no host mounts.
"""
from contextlib import contextmanager
import json
import re
import subprocess as sp
import threading

from paired_client_boundary import require
from paired_client_layout import (
    AGENT_PATH, APP, CODE, GENERATED, GROUP, HOME, NOT_TASK, PRIVATE, PROGRAMS, PYTHON, TREE, TRUSTED, WORKER, integration,
)
from paired_client_limits import READ

DOCKER = ("/usr/local/bin/docker", "--host", "unix:///var/run/docker.sock")
LABEL = "minsky.paired.trial"
AS_WORKER, AS_TRUSTED = f"{WORKER}:{GROUP}", f"{TRUSTED}:{GROUP}"
LIMITS = ("--pull=never", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--no-healthcheck", "--read-only",
          "--cpus", "2", "--pids-limit", "512")


def tmpfs(path, uid, gid, mode, size, flags="exec"):
    return ("--tmpfs", f"{path}:rw,{flags},nosuid,nodev,size={size},uid={uid},gid={gid},mode={mode}")


class Plan:
    def __init__(self, trial, trusted_image, agent_image, claude, full, lifetime):
        """`lifetime` in seconds ends both containers even if the host dies."""
        require(re.fullmatch("[0-9a-f]{32}", trial), "invalid trial id")
        for image in (trusted_image, agent_image):
            require(re.fullmatch("sha256:[0-9a-f]{64}", image or ""), "images are used by content id only")
        self.trial, self.claude, self.full, self.lifetime = trial, claude, full, str(lifetime)
        self.trusted_image, self.agent_image = trusted_image, agent_image
        self.label = ("--label", f"{LABEL}={trial}")
        self.trusted, self.agent, self.stage, self.files = (f"paired-{trial}-{x}" for x in ("trusted", "agent", "stage", "files"))
        self.tree, self.home, self.protected, self.codex = (f"paired-{trial}-{x}" for x in ("tree", "home", "protected", "codex"))

    def volumes(self):
        """`docker volume create` per volume. Those the worker writes to are in memory and owned from the start."""
        def memory(name, uid, mode, size):
            return ("volume", "create", *self.label, "--opt", "type=tmpfs", "--opt", "device=tmpfs", "--opt",
                    f"o=nosuid,nodev,size={size},uid={uid},gid={GROUP},mode={mode}", name)
        return [memory(self.tree, WORKER, "0775", "1g"), memory(self.home, WORKER, "0750", "1g"),
                ("volume", "create", *self.label, self.protected),
                *([] if self.claude else [memory(self.codex, TRUSTED, "1770", "512m")])]

    def _trusted_options(self):
        """No other container shares this one's /tmp, where the hooks keep state. The last mount masks the image's
        declared volume, which would otherwise leave an anonymous one behind."""
        return (*self.label, *LIMITS, "--platform", "linux/arm64", "--network", "none", "--memory", "4g", "--user", AS_TRUSTED,
                *tmpfs(PRIVATE, TRUSTED, TRUSTED, "0700", "1g"), *tmpfs("/tmp", TRUSTED, TRUSTED, "0700", "1g"),
                *tmpfs("/var/lib/postgresql/data", TRUSTED, TRUSTED, "0700", "1m"))

    def _shared(self, worker):
        """The mounts of both containers. Every mount point inside the task tree exists in BOTH: the worker could
        remove one it does not see as a mount, and the kernel would drop the other container's mount with it."""
        def part(name, target, readonly):
            return ("--mount", f"type=volume,src={self.protected},dst={target},volume-subpath={name},volume-nocopy"
                    + (",readonly" if readonly else ""))
        fixed, completed = integration(self.claude, self.full)
        return ("-v", f"{self.tree}:{TREE}:nocopy", "-v", f"{self.home}:{HOME}:nocopy",
                *tmpfs(f"{TREE}/node_modules", TRUSTED, GROUP, "0755", "1m", flags="noexec"),
                *(() if self.claude else ("-v", f"{self.codex}:{HOME}/.codex:nocopy")),
                *part("relay", APP, worker),
                *(x for n in fixed for x in part(n, f"{TREE}/{n}", True)),
                *(x for n in completed for x in part(n, f"{TREE}/{n}", worker)))

    def free_space(self):
        """Prints free blocks and block size of Docker's own disk, where a container's root lies. Not the Mac's disk."""
        return ("run", "--rm", "--name", self.stage, *self._trusted_options(), self.trusted_image, "stat", "-f", "-c", "%a %S", "/")

    def run_stage(self):
        return ("run", "--rm", "-i", "--name", self.stage, *self._trusted_options(), "-v", f"{self.protected}:/prot",
                self.trusted_image, "bash", "-c",
                f"tar -x -C {PRIVATE} && exec python3 -I -B {CODE}/agent/paired_client_trusted.py stage")

    def run_trusted(self):
        return ("run", "-d", "--rm", "--init", "--name", self.trusted, *self._trusted_options(), *self._shared(worker=False),
                self.trusted_image, "sleep", self.lifetime)

    def run_agent(self):
        programs = (x for n in PROGRAMS for x in
                    ("--mount", f"type=image,src={self.trusted_image},dst=/opt/{n},image-subpath=opt/{n}"))
        return ("run", "-d", "--rm", "--init", "--name", self.agent, *self.label, *LIMITS, "--platform", "linux/amd64",
                "--network", f"container:{self.trusted}", "--memory", "8g", "--memory-swap", "8g",
                "--user", "65534:65534",  # the idle main process: a stray pkill by the agent must not end the container
                "--tmpfs", "/tmp:rw,exec,nosuid,nodev,size=1g,mode=1777", *self._shared(worker=True), *programs,
                self.agent_image, "sleep", self.lifetime)

    def copy_image_files(self, patterns):
        return ("run", "--rm", "-i", "--name", self.files, *self.label, *LIMITS, "--platform", "linux/amd64", "--network", "none",
                "--memory", "2g", "--user", AS_WORKER, "-v", f"{self.tree}:/mnt:nocopy", self.agent_image,
                PYTHON, "-IS", "-", *patterns)

    @staticmethod
    def unpack_as(container, user, folder):
        """The user creates the files, so ownership is right without any privilege."""
        return ("exec", "-i", "--user", user, container, "tar", "-x", "-p", "-C", str(folder))

    def init_git(self):
        return ("exec", "--user", AS_WORKER, "--workdir", str(TREE), self.agent, "env", "-i", f"PATH={AGENT_PATH}",
                f"HOME={HOME}", "GIT_CONFIG_GLOBAL=/dev/null", "git", "init", "-q")

    def serve(self):
        return ("exec", "-i", "--user", AS_TRUSTED, self.trusted, "python3", "-I", "-B",
                f"{CODE}/agent/paired_client_trusted.py", "serve")

    def watch(self):
        return ("exec", "-i", "--user", f"{TRUSTED}:{TRUSTED}", self.agent, PYTHON, "-IS", "-B", f"{APP}/watch.py")

    def client(self):
        """The caller adds `--` and the prompt."""
        return ("exec", "--user", AS_WORKER, self.agent, PYTHON, "-IS", "-B", f"{APP}/launch.py")

    def export_tree(self, skip):
        """The task's files, read with the worker's own rights."""
        return ("exec", "--user", AS_WORKER, self.agent, "tar", "-C", str(TREE), "--anchored", "--no-wildcards",
                *(f"--exclude=./{n}" for n in (*NOT_TASK, *skip)), "--no-anchored", *(f"--exclude={n}" for n in GENERATED),
                "-cf", "-", ".")

    def export_sessions(self):
        return ("exec", "--user", AS_WORKER, self.agent, "tar", "-C", f"{HOME}/.codex", "-cf", "-", "sessions")


@contextmanager
def ends_after(seconds, p):
    """Kill `p` when the time is up, so that a read from it cannot wait for ever."""
    timer = threading.Timer(seconds, p.kill)
    timer.start()
    try:
        yield
    finally:
        timer.cancel()


class Docker:
    """Runs plan commands with a fixed program, socket and environment. Errors never quote arguments or output."""

    deadline = staticmethod(ends_after)

    @staticmethod
    def wait_client(child, timeout):
        """Wait for the worker's client with its full reviewed allowance."""
        return child.communicate(timeout=timeout)

    def __init__(self, home, run=sp.run):
        home.mkdir(mode=0o700)
        self.command = DOCKER
        self.env, self.run = dict(HOME=str(home), PATH="/usr/bin:/bin:/usr/local/bin"), run

    def __call__(self, *args, data=None, timeout=120, check=True):
        source = dict(input=data) if data is not None else dict(stdin=sp.DEVNULL)
        p = self.run([*self.command, *args], env=self.env, capture_output=True, timeout=timeout, **source)
        require(not check or not p.returncode, "docker " + args[0] + " failed")
        return p.stdout

    def read(self, *args, limit, timeout=READ):
        """Output of a command that reads what the worker made, up to a size limit and within the time."""
        with sp.Popen([*self.command, *args], env=self.env, stdin=sp.DEVNULL, stdout=sp.PIPE, stderr=sp.DEVNULL) as p, self.deadline(timeout, p):
            data = p.stdout.read(limit + 1)
            if len(data) > limit:
                p.kill()
            require(len(data) <= limit, "the worker's files are over the size limit")
            require(p.wait() == 0, "the worker's files could not be read")
            return data

    def left(self, trial):
        """Names of everything that still carries the trial's label."""
        chosen = ("--filter", f"label={LABEL}={trial}")
        return dict(containers=self("ps", "-aq", *chosen).decode().split(),
                    volumes=self("volume", "ls", "-q", *chosen).decode().split())

    def remove(self, trial):
        """Remove everything labelled with one trial, also after a crash. True when nothing is left."""
        found = self.left(trial)
        if found["containers"]:
            self("rm", "-fv", *found["containers"], check=False)
        if found["volumes"]:
            self("volume", "rm", *found["volumes"], check=False)
        return not any(self.left(trial).values())

    def verify(self, plan):
        """The two containers are the reviewed images with the planned restrictions, and own no other volume."""
        ours = {plan.tree, plan.home, plan.protected, plan.codex}
        for name, image in ((plan.trusted, plan.trusted_image), (plan.agent, plan.agent_image)):
            info, = json.loads(self("inspect", name))
            h = info["HostConfig"]
            require(info["Image"] == image, "a container does not run the reviewed image")
            require(h["CapDrop"] == ["ALL"] and not h["CapAdd"] and not h["Privileged"] and h["ReadonlyRootfs"]
                    and "no-new-privileges" in h["SecurityOpt"], "a container has unexpected privileges")
            require(all(m["Type"] in ("volume", "image", "tmpfs") for m in info["Mounts"])
                    and {m["Name"] for m in info["Mounts"] if m["Type"] == "volume"} <= ours, "a container has an unexpected mount")
