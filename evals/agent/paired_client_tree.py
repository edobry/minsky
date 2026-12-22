"""Host side: the task tree on its way into and out of the containers. In memory only, and never executed.

A tree is a map of name -> (bytes, executable), plus the empty folders that belong to it.
"""
import hashlib
import io
import os
import tarfile

from paired_client_boundary import Invalid, read_beneath, require
from paired_client_layout import NOT_TASK, WORKER, ignored
from paired_client_trusted import TREE_LIMIT, listing_digest
from paired_featurebench_data import check_name

HELPERS = ("dev", ".bench")  # the case adapter's own files in the host workspace: neither task content nor offered here
LIMIT = TREE_LIMIT + (8 << 20)  # of the exported archive, headers included


def sha(data):
    return hashlib.sha256(data).hexdigest()


def checked(name):
    try:
        check_name(name)
    except ValueError as exc:
        raise Invalid("unsafe name in the task tree") from exc
    return name


def read(w):
    """(files, empty folders) of the host workspace."""
    files, empty = {}, []
    for base, dirs, names in os.walk(w):
        rel = os.path.relpath(base, w)
        if rel == ".":
            dirs[:] = [d for d in dirs if d not in HELPERS]
            names = [n for n in names if n not in HELPERS]
            require(not {*dirs, *names} & set(NOT_TASK), "the task collides with a protected mount")
        elif not dirs and not names:
            empty.append(checked(rel))
        require(not any(os.path.islink(os.path.join(base, d)) for d in dirs), "linked folder in the task tree")
        for name in (os.path.normpath(os.path.join(rel, n)) for n in names):
            data = read_beneath(w, checked(name))
            files[name] = (data, bool(os.stat(os.path.join(w, name)).st_mode & 0o111))
    require(files, "empty task tree")
    return files, sorted(empty)


def git_tree(files):
    """Git tree id of name -> (bytes, executable), or (link target, "symlink")."""
    root = {}
    for name, (data, kind) in files.items():
        *parents, leaf = name.split("/")
        node = root
        for part in parents:
            node = node.setdefault(part, {})
        mode = b"120000" if kind == "symlink" else b"100755" if kind else b"100644"
        node[leaf] = (mode, hashlib.sha1(b"blob %d\0" % len(data) + data).digest())

    def tree(node):
        rows = [((k + "/").encode(), b"40000 " + k.encode() + b"\0" + tree(v)) if isinstance(v, dict)
                else (k.encode(), v[0] + b" " + k.encode() + b"\0" + v[1]) for k, v in node.items()]
        body = b"".join(row for _, row in sorted(rows))
        return hashlib.sha1(b"tree %d\0" % len(body) + body).digest()
    return tree(root).hex()


def as_stored(files, empty, differences):
    """The files as git stores them. The archive holds the checked-out form, and the pinned tree id hashes the stored
    one, so the reviewed differences (line endings, an encoding, one link) are undone first."""
    out = dict(files)
    for d in differences:
        if d["index"] == "symlink":
            require(d["path"] in empty, "expected an empty folder")
            out[d["path"]] = (d["target"].encode(), "symlink")
        else:
            require(d["path"] in files, "missing case file")
            data, executable = files[d["path"]]
            if "encoding" in d:
                data = data.decode(d["encoding"]).encode()
            out[d["path"]] = (data.replace(b"\r\n", b"\n"), executable)
    return out


def verify_case(files, empty, case):
    require(git_tree(as_stored(files, empty, case["pin_differences"])) == case["tree"],
            "the workspace is not the reviewed public tree of this case")


def pack(files, empty=()):
    """A tar for one user to unpack. Folders are listed, so that the shared group can write to them."""
    buffer, done = io.BytesIO(), set()
    with tarfile.open(fileobj=buffer, mode="w") as tar:
        for name in [*sorted(files), *(e + "/" for e in empty)]:
            parts = name.split("/")
            require(not name.startswith("/") and ".." not in parts, "unsafe name")
            for i in range(1, len(parts)):
                folder = "/".join(parts[:i])
                if folder not in done:
                    done.add(folder)
                    info = tarfile.TarInfo(folder)
                    info.type, info.mode = tarfile.DIRTYPE, 0o775
                    tar.addfile(info)
            if name in files:
                data, executable = files[name]
                info = tarfile.TarInfo(name)
                info.size, info.mode = len(data), 0o775 if executable else 0o664
                tar.addfile(info, io.BytesIO(data))
    return buffer.getvalue()


def unpack(raw):
    """Files of a worker-made tar. Regular files and folders are the only accepted entries."""
    files = {}
    with tarfile.open(fileobj=io.BytesIO(raw)) as tar:
        for m in tar:
            if not m.isdir():
                require(m.isfile(), "the task tree holds a link or special file")
                files[m.name.removeprefix("./")] = (tar.extractfile(m).read(), bool(m.mode & 0o111))
    return files


def start_digest(files):
    """What the trusted side must find in the container before the client starts."""
    return listing_digest({n: [sha(data), "0o775" if x else "0o664", WORKER] for n, (data, x) in files.items()})


def change(before, after, skip=()):
    """What a trial hands over: name -> (bytes, executable), or None for a deleted file."""
    names = {n for n in before.keys() | after.keys() if not ignored(n, skip)}
    return {n: after.get(n) for n in sorted(names) if before.get(n) != after.get(n)}


def apply(w, changes):
    """Bring the host workspace to the client's result. `w` is private to the host, so nothing can race this."""
    for name in changes:
        checked(name)
    for name in changes:
        p = w / name
        if p.is_file():
            p.unlink()
            for parent in p.relative_to(w).parents:  # a file may take the place of a folder it emptied
                if parent.name and not any((w / parent).iterdir()):
                    (w / parent).rmdir()
    for name, entry in changes.items():
        if entry:
            data, executable = entry
            (w / name).parent.mkdir(parents=True, exist_ok=True)
            (w / name).write_bytes(data)
            (w / name).chmod(0o755 if executable else 0o644)
