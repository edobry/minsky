"""Opt-in, cooperative admission for small disposable Minikube probes on Docker Desktop."""

import argparse
import contextlib
import fcntl
import json
import os
import shutil
import subprocess as sp
import uuid
from pathlib import Path

from agent import capacity

ROOT = Path.home() / ".local/share/minsky-eval-runs"
PREFIX = "minsky-pair-"
KIND = "minikube-pair"
BASE = "gcr.io/k8s-minikube/kicbase@sha256:4a1c825b61479e6c898851ea66f13c620aaeab6002746e95067fc2c4b38a0b24"
CPU, MEMORY, COUNT = 2, 4096, 2
# Existing small-profile allowance, plus retained VM and host free-space floors (GiB).
PROFILE_GIB, VM_FLOOR, HOST_FLOOR = 4, 20, 42
size = capacity.fixed(MEMORY)


def fits(cpus, vm_gib, host_gib):
    allowance = COUNT * PROFILE_GIB
    return (
        cpus >= COUNT * CPU
        and vm_gib >= VM_FLOOR + allowance
        and host_gib >= HOST_FLOOR + allowance
    )


def available(markers, nodes, owners):
    return markers == nodes == owners and len(owners) < COUNT


def identity(node, profile):
    limits = node["HostConfig"]
    network = node["NetworkSettings"]
    ports = network["Ports"]
    if (
        not node["Id"]
        or limits["Memory"] != MEMORY * 1024**2
        or limits["NanoCpus"] != CPU * 10**9
        or set(network["Networks"]) != {profile}
        or any(
            b["HostIp"] != "127.0.0.1" for rows in ports.values() for b in rows or []
        )
    ):
        raise ValueError("unexpected node limits, network or binding")
    (binding,) = ports["8443/tcp"]
    return node["Id"], int(binding["HostPort"])


@contextlib.contextmanager
def lock(path, mode):
    with path.open("a") as handle:
        try:
            fcntl.flock(handle, mode | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise RuntimeError(f"busy: {path.name}") from exc
        yield handle.fileno()


def run(*args, env=None, fds=(), timeout=60):
    result = sp.run(
        args,
        env=env,
        check=False,
        capture_output=True,
        text=True,
        pass_fds=fds,
        timeout=timeout,
    )
    if result.returncode:
        raise RuntimeError(f"{args[0]} {args[1]} exited {result.returncode}")
    return result.stdout.strip()


def resources(run=run):
    names = {}
    for kind in ("container", "network", "volume"):
        flags = ["-a"] if kind == "container" else []
        output = run(
            "docker",
            kind,
            "ls",
            *flags,
            "--format",
            "{{.Names}}" if flags else "{{.Name}}",
        )
        names[kind] = {n for n in output.splitlines() if n.startswith(PREFIX)}
    return names


def remaining(names, profile):
    return any(profile in found for found in names.values())


def inventory(run=run):
    names = resources(run)
    if names["network"] != names["container"] or names["volume"] != names["container"]:
        raise RuntimeError("partial lab resources, inspect before proceeding")
    return names["container"]


def default_settings(env):
    keys = (
        "DOCKER_HOST",
        "DOCKER_CONTEXT",
        "DOCKER_CONFIG",
        "MINIKUBE_PROFILE",
        "XDG_STATE_HOME",
    )
    return not any(env.get(k) for k in keys)


def preflight(fds, root, run, host_free, environ):
    if not default_settings(environ):
        raise RuntimeError("use unmodified local Docker Desktop settings")
    if run("docker", "context", "show") != "desktop-linux":
        raise RuntimeError("requires desktop-linux")
    endpoint = run(
        "docker", "context", "inspect", "--format", "{{.Endpoints.docker.Host}}"
    )
    if not endpoint.startswith("unix://"):
        raise RuntimeError("local socket required")
    cpus = int(run("docker", "info", "--format", "{{.NCPU}}"))
    df = run(
        "docker",
        "run",
        "--pull=never",
        "--rm",
        "--network=none",
        "--read-only",
        "--cap-drop=ALL",
        "--user=65534",
        "--memory=64m",
        "--cpus=0.25",
        "--entrypoint=/bin/df",
        BASE,
        "-Pk",
        "/",
        fds=fds,
    )
    vm = int(df.splitlines()[-1].split()[3]) / 1024**2
    if not fits(cpus, vm, host_free(root)):
        raise RuntimeError("insufficient CPU or disk headroom")
    markers = {p.name for p in root.glob(PREFIX + "*")}
    nodes = inventory(run)

    def admission(view):
        owners = {r["label"] for r in view.reservations.values() if r["kind"] == KIND}
        if not available(markers, nodes, owners):
            raise RuntimeError("lab slots full or inconsistent with reservations")
        return size(view)

    return admission


def inspect(profile, run=run):
    return identity(
        json.loads(run("docker", "inspect", "--type=container", profile))[0], profile
    )


def free_gib(root):
    return shutil.disk_usage(root).free / 1024**3


@contextlib.contextmanager
def isolated(
    *,
    root=ROOT,
    run=run,
    ledger=None,
    observe=capacity.snapshot,
    host_free=free_gib,
    environ=os.environ,
):
    """Use only with cooperative, synthetic probes. Keep the block open through all work."""
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    if root.is_symlink() or root.stat().st_uid != os.getuid():
        raise RuntimeError("unexpected lab root")
    profile = PREFIX + uuid.uuid4().hex[:12]
    home = root / profile
    with (
        lock(root / "architecture-probes.lock", fcntl.LOCK_SH) as shared,
        contextlib.ExitStack() as stack,
    ):
        with lock(root / "hard51-tools.lock", fcntl.LOCK_EX) as setup:
            admission = preflight((shared, setup), root, run, host_free, environ)
            reservation = stack.enter_context(
                capacity.reserve(
                    admission, KIND, profile, ledger=ledger, observe=observe
                )
            )
            fds = (shared, *capacity.inherited_fds(reservation))
            home.mkdir(mode=0o700)
            config = home / "config"
            config.touch(mode=0o600)
            env = dict(
                environ,
                MINIKUBE_HOME=str(home),
                KUBECONFIG=str(config),
                MINIKUBE_WANTUPDATE_NOTIFICATION="false",
            )
            print(f"starting {profile}", flush=True)
            run(
                "minikube",
                "start",
                "--profile",
                profile,
                "--driver=docker",
                "--cni=calico",
                "--listen-address=127.0.0.1",
                "--disable-driver-mounts",
                "--keep-context",
                f"--cpus={CPU}",
                f"--memory={MEMORY}mb",
                "--kubernetes-version=v1.35.0",
                env=env,
                fds=(*fds, setup),
                timeout=600,
            )
            original = inspect(profile, run)
        try:

            def kubectl(*args):
                return run(
                    "kubectl",
                    "--kubeconfig",
                    str(config),
                    "--context",
                    profile,
                    "--cache-dir",
                    str(home / "cache"),
                    "--request-timeout=30s",
                    *args,
                    env=env,
                    fds=fds,
                )

            if kubectl(
                "config",
                "view",
                "--minify",
                "-o",
                "jsonpath={.clusters[0].cluster.server}",
            ) != (f"https://127.0.0.1:{original[1]}"):
                raise RuntimeError("unexpected API endpoint")
            kubectl("create", "namespace", profile)
            print(f"ready {profile} port={original[1]}", flush=True)
            yield profile, kubectl
        finally:
            if inspect(profile, run) != original:
                raise RuntimeError("node identity changed, refusing teardown")
            run(
                "minikube",
                "delete",
                "--profile",
                profile,
                env=env,
                fds=fds,
                timeout=180,
            )
            if remaining(resources(run), profile):
                raise RuntimeError("incomplete teardown")
            shutil.rmtree(home)
            print(f"removed {profile}", flush=True)


def smoke():
    with isolated() as (profile, kubectl):
        kubectl("wait", "--for=condition=Ready", f"node/{profile}", "--timeout=25s")


def main(argv=None, launch=smoke):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--execute",
        action="store_true",
        help="start, check and delete one private test node",
    )
    if parser.parse_args(argv).execute:
        launch()
    else:
        print(
            "Preview: reserve a private 2 CPU, 4096 MiB test node, check readiness and delete it. "
            "Run python3 -m agent.minikube_lab --execute to proceed."
        )


if __name__ == "__main__":
    main()
