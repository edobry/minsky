"""Separate app, hook and service profiles. All paths are disposable except trusted programs."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import stat
import sys
import subprocess as sp
from contextlib import contextmanager

import client

# The harness checkout that client.py stages from: this one, or in the trusted container the image's own copy
# (paired_client_trusted.py points client.ROOT at it before importing anything else).
ROOT = client.ROOT
BUN = Path(shutil.which("bun") or "/missing/bun").resolve()
SANDBOX = "/usr/bin/sandbox-exec"


class Invalid(RuntimeError):
    pass


def require(ok, reason):
    if not ok:
        raise Invalid(reason)


def bun(config=None):
    """Start of a Bun command line. Without an explicit config Bun runs the `preload` of a bunfig.toml in its working
    directory, so a process started in the task tree would run the worker's code."""
    return [str(BUN), *([f"--config={config}"] if config else []), "--no-env-file"]


def open_beneath(top, path, flags):
    """A descriptor for top/path, refusing a link at every step. Unlike a path check, this cannot be raced."""
    *folders, name = path.split("/")
    fd = os.open(top, os.O_RDONLY | os.O_DIRECTORY)
    try:
        for folder in folders:
            fd, parent = os.open(folder, os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY, dir_fd=fd), fd
            os.close(parent)
        return os.open(name, flags | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
    except OSError as exc:
        raise Invalid("path left the tree") from exc
    finally:
        os.close(fd)


def plain(f):
    """The opened file itself, not its path, is a regular file without a second name elsewhere."""
    st = os.fstat(f.fileno())
    require(stat.S_ISREG(st.st_mode) and st.st_nlink == 1, "unsafe tool path")


def read_beneath(top, path):
    with os.fdopen(open_beneath(top, path, os.O_RDONLY), "rb") as f:
        plain(f)
        return f.read()


def overwrite(fd, data):
    os.lseek(fd, 0, os.SEEK_SET)
    rest = memoryview(data)
    while rest:
        rest = rest[os.write(fd, rest):]
    os.ftruncate(fd, len(data))


def replace_beneath(top, path, before, after):
    """Change the content of top/path in place, only if it is still a plain file with the content `before`.

    In place, so that the file keeps its owner and mode. A write by the client in the instant between the check and the
    write can still be lost, as with any editor. The service alone would leave the whole call open to that."""
    with os.fdopen(open_beneath(top, path, os.O_RDWR), "r+b", buffering=0) as f:
        plain(f)
        require(f.readall() == before, "file changed during the edit")
        try:
            overwrite(f.fileno(), after)
        except OSError:  # a full disk, for example. The old content still has its room, because cutting comes last
            overwrite(f.fileno(), before)
            raise


def environment(home, workspace):
    for sub in [".codex", ".claude", "tmp"]:
        (home / sub).mkdir(parents=True, mode=0o700)
    return dict(HOME=str(home), PATH=f"{BUN.parent}:/Library/Developer/CommandLineTools/usr/bin:/usr/bin:/bin:/usr/sbin:/sbin",
                TMPDIR=str(home / "tmp"), CODEX_HOME=str(home / ".codex"),
                CLAUDE_CONFIG_DIR=str(home / ".claude"), LANG="en_US.UTF-8",
                BUN_CONFIG_NO_INSTALL="1", BUN_RUNTIME_TRANSPILER_CACHE_PATH="0",
                BUN_INSTALL_CACHE_DIR=str(home / "tmp/cache"), GOMAXPROCS="3",
                GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL="/dev/null",
                GIT_CEILING_DIRECTORIES=str(workspace.parent), TERM="dumb", NO_COLOR="1")


def sandbox(read, write, ports=(), literals=()):
    """Deny by default for file content, writes, process inspection and connections."""
    # /etc, /tmp and /var are links into /private. Without /var no launcher in /usr/bin (git, cc, make) reaches
    # /var/select/developer_dir, and one that cannot find the developer tools asks macOS to install them.
    profile = ['(version 1)(allow default)(deny network*)(deny file-write*)(deny file-read*)',
               '(allow file-read* (literal "/"))'
               '(allow file-read-metadata (literal "/etc") (literal "/tmp") (literal "/var"))',
               '(deny process-info* (target others))',
               '(deny mach-lookup (global-name "com.apple.SecurityServer")'
               ' (global-name "com.apple.securityd"))',
               '(allow file-write* (literal "/dev/null") (subpath "/dev/fd"))']
    for port in ports:
        profile.append(f'(allow network-outbound (remote ip "localhost:{int(port)}"))')
    system = [Path(p) for p in ("/System", "/usr/lib", "/usr/bin", "/usr/share", "/bin",
                                "/sbin", "/usr/sbin", "/dev/fd", "/dev/null", "/dev/zero", "/dev/random", "/dev/urandom",
                                "/dev/tty", "/private/etc/hosts", "/private/etc/passwd",
                                "/private/etc/group", "/private/etc/paths", "/private/etc/localtime",
                                "/private/var/db/timezone", "/Library/Apple",
                                "/private/var/select", "/Library/Developer/CommandLineTools")]
    for path in [*system, BUN, *read, *write, *literals]:
        q = json.dumps(str(path))
        match = "literal" if path in literals or path == BUN else "subpath"
        ops = "file-read* file-write*" if path in write or path in literals else "file-read*"
        profile.append(f"(allow {ops} ({match} {q}))")
        for parent in path.parents:
            profile.append(f"(allow file-read-metadata (literal {json.dumps(str(parent))}))")
    profile.append('(deny file-read* (subpath "/System/Volumes/Data"))')
    return [SANDBOX, "-p", "".join(dict.fromkeys(profile))]


@contextmanager
def process(command, cwd, env, **kwargs):
    p = sp.Popen(command, cwd=cwd, env=env, start_new_session=True, **kwargs)
    try:
        yield p
    finally:
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass  # The entire group already exited.
        p.wait()
        for stream in (p.stdin, p.stdout, p.stderr):
            if stream:
                stream.close()


def changed(before, after):
    return sorted(k for k in before.keys() | after.keys() if before.get(k) != after.get(k))


def snapshot(w, paths):
    result = {}
    for key in paths:
        top = w / key
        require(not top.is_symlink(), "linked overlay")
        for p in [top, *top.rglob("*")]:
            st = p.lstat()
            require(not p.is_symlink() and (p.is_file() or p.is_dir()), "unsafe overlay")
            digest = hashlib.sha256(p.read_bytes()).hexdigest() if p.is_file() else ""
            result[str(p.relative_to(w))] = (st.st_mode, digest)
    return result


@contextmanager
def overlays(w, root, paths, evidence):
    """Only reserved, previously absent paths can be removed. Retain conflicts privately."""
    owned = []
    for key in paths:
        p = w / key
        require(p.resolve() == p and not p.exists() and not p.is_symlink(), "overlay collision")
        owned.append(key)
    before = {}
    try:
        yield before
    finally:
        conflict = []
        try:
            if before:
                conflict = changed(before, snapshot(w, owned))
        finally:
            saved = root / "overlays"
            saved.mkdir()
            for key in owned:
                p = w / key
                require(p.parent.resolve() == p.parent, "overlay parent replaced")
                if p.exists() or p.is_symlink():
                    dest = saved / key
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    p.rename(dest)
            evidence["overlay_changes"] = conflict
        if sys.exception() is None:
            require(not conflict, "overlay changed, retained for inspection")
