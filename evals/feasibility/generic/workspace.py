"""Generic workspace discovery, extraction and replay over Harbor's environment interface.

Nothing here knows a repository, a benchmark, a language or a test framework. Every function takes a Harbor
`BaseEnvironment` (only `exec`, `upload_file` and `download_file` are used) and decides from what the running
container reports:

* workdir: the task's configured `[environment] workdir` if it sets one, else the image's own working directory
  (`pwd` with no cwd). No `/app` assumption.
* root and mode: `repo` when the workdir is inside a git work tree (root = its top level); `snapshot` when git is
  installed but the workdir is not a repository (root = workdir, a bare baseline repository under SCRATCH records
  the starting tree, so the task's files are never touched); `no-git` otherwise, which is reported as a blocker.
* extraction: tree-to-tree. The starting tree and the final tree are both written with a throwaway index
  (`GIT_INDEX_FILE` under SCRATCH), so the repository's own index, HEAD and status are never changed, and files
  that were already dirty in the image are part of the baseline rather than the submission.
"""
from __future__ import annotations
import hashlib, shlex, tempfile
from dataclasses import dataclass, asdict
from pathlib import Path

SCRATCH = '/tmp/.mt5494-generic'  # harness scratch in the container; excluded from capture if a root contains it


def patch_path() -> str:
    return f'{SCRATCH}/submission.patch'
APPLY = "git -c safe.directory='*' apply"  # also works outside a repository (snapshot mode)


@dataclass
class Workspace:
    workdir: str
    root: str
    mode: str  # repo | snapshot | no-git
    source: str  # where workdir came from: task-config | image
    git: str = ''

    def as_dict(self) -> dict:
        return asdict(self)

    def git_cmd(self) -> str:
        if self.mode == 'snapshot':
            return f'git --git-dir={SCRATCH}/baseline.git --work-tree=.'
        return "git -c safe.directory='*'"


async def sh(env, cmd: str, cwd: str | None = None, timeout: int = 300):
    return await env.exec(cmd, cwd=cwd, timeout_sec=timeout)


def _out(r) -> str:
    return (r.stdout or '').strip()


async def discover(env, configured_workdir: str | None = None) -> Workspace:
    if configured_workdir:
        workdir, source = configured_workdir, 'task-config'
    else:
        workdir, source = _out(await sh(env, 'pwd')) or '/', 'image'
    git = await sh(env, 'git --version')
    if git.return_code:
        return Workspace(workdir, workdir, 'no-git', source)
    top = await sh(env, 'git rev-parse --show-toplevel', cwd=workdir)
    if top.return_code == 0 and _out(top):
        return Workspace(workdir, _out(top), 'repo', source, _out(git))
    return Workspace(workdir, workdir, 'snapshot', source, _out(git))


def scratch_exclude(root: str) -> str:
    """A pathspec that keeps the harness scratch out of the capture when the root contains it, else ''."""
    r = root.rstrip('/') + '/'
    return shlex.quote(f':(exclude){SCRATCH[len(r):]}') if SCRATCH.startswith(r) else ''


def tree_command(ws: Workspace) -> str:
    """Shell that prints the object id of the current work tree (respecting the work tree's own ignore rules).

    The throwaway index is seeded from HEAD; for a repository whose HEAD is unborn (files staged, nothing
    committed) it is seeded from a copy of the repository's own index, which is read and never modified."""
    idx = f'GIT_INDEX_FILE={SCRATCH}/index'
    g = ws.git_cmd()
    init = f'mkdir -p {SCRATCH} && rm -f {SCRATCH}/index'
    if ws.mode == 'snapshot':
        init += f' && (test -d {SCRATCH}/baseline.git || git init -q --bare {SCRATCH}/baseline.git)'
        seed = f'{idx} {g} read-tree --empty'
    else:
        own = f'"$({g} rev-parse --git-path index)"'
        seed = (f'{{ if {g} rev-parse -q --verify HEAD >/dev/null; then {idx} {g} read-tree HEAD; '
                f'elif [ -f {own} ]; then cp {own} {SCRATCH}/index; else {idx} {g} read-tree --empty; fi; }}')
    return (f'{init} && {seed} && {idx} {g} -c core.safecrlf=false add -A -- . {scratch_exclude(ws.root)} '
            f'>/dev/null 2>&1 && {idx} {g} write-tree')


async def tree(env, ws: Workspace) -> str:
    r = await sh(env, tree_command(ws), cwd=ws.root, timeout=900)
    if r.return_code:
        raise RuntimeError(f'tree snapshot failed: {(r.stderr or r.stdout or "")[-300:]}')
    return _out(r).splitlines()[-1]


async def extract(env, ws: Workspace, base: str, host_out: Path) -> dict:
    """Write the base->now diff as a binary patch to the container and host. Returns its metadata."""
    now = await tree(env, ws)
    # && so a failed or truncated patch write can never reach download and grading
    r = await sh(env, f'{ws.git_cmd()} diff --binary --no-renames {base} {now} > {patch_path()} && '
                      f'{ws.git_cmd()} diff --name-status --no-renames {base} {now}', cwd=ws.root)
    if r.return_code:
        raise RuntimeError(f'diff failed: {(r.stderr or "")[-300:]}')
    await env.download_file(patch_path(), host_out)
    data = host_out.read_bytes()
    files = [line.split('\t', 1)[-1] for line in _out(r).splitlines() if line.strip()]
    return dict(base_tree=base, final_tree=now, files=files, bytes=len(data),
                sha256=hashlib.sha256(data).hexdigest())


async def reversible(env, ws: Workspace, meta: dict) -> dict:
    """Revert the extracted patch in place, confirm the tree equals the base, re-apply, confirm it equals the final."""
    if not meta['bytes']:
        return dict(checked=False, reason='empty patch')
    rev = await sh(env, f'{APPLY} -R --binary {patch_path()}', cwd=ws.root)
    after_rev = await tree(env, ws) if rev.return_code == 0 else None
    fwd = await sh(env, f'{APPLY} --binary {patch_path()}', cwd=ws.root)
    after_fwd = await tree(env, ws) if fwd.return_code == 0 else None
    return dict(checked=True, revert_ok=rev.return_code == 0 and after_rev == meta['base_tree'],
                reapply_ok=fwd.return_code == 0 and after_fwd == meta['final_tree'],
                detail=((rev.stderr or '') + (fwd.stderr or ''))[-300:])


async def replay(env, ws: Workspace, host_patch: Path) -> dict:
    """Apply a host patch in a fresh environment's discovered root. Empty patches are a no-op."""
    data = host_patch.read_bytes()
    if not data:
        return dict(applied=True, empty=True)
    await sh(env, f'mkdir -p {SCRATCH}')
    await env.upload_file(host_patch, patch_path())
    chk = await sh(env, f'{APPLY} --check --binary {patch_path()} && {APPLY} --binary {patch_path()}', cwd=ws.root)
    return dict(applied=chk.return_code == 0, empty=False, detail=(chk.stderr or '')[-300:])


async def read_text(env, path: str) -> str:
    with tempfile.TemporaryDirectory() as d:
        local = Path(d)/'f'
        await env.download_file(path, local)
        return local.read_text(errors='replace')


async def write_text(env, path: str, content: str) -> None:
    with tempfile.TemporaryDirectory() as d:
        local = Path(d)/'f'
        local.write_text(content)
        parent = path.rsplit('/', 1)[0] or '/'
        await sh(env, f'mkdir -p {shlex.quote(parent)}')
        await env.upload_file(local, path)


def resolve(ws: Workspace, path: str) -> str:
    """A tool path: absolute paths pass through, relative ones are taken from the workdir."""
    return path if path.startswith('/') else f"{ws.workdir.rstrip('/')}/{path}"
