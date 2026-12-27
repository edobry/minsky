"""Exclusive local control state. No operating-system sandbox, container or service actions."""

from contextlib import contextmanager
import fcntl
import os
from pathlib import Path
import re
import stat

from agent.paired_meter import Meter
from agent.paired_retirement import retirement_plan, verify_retired

IDENTIFIER = re.compile(r'[0-9a-f]{32}')
FINAL = {'owner', 'meter.db', 'closed'}
EDITS = {'candidate', 'guard-probe'}


def _validate(trial):
    if type(trial) is not str or not IDENTIFIER.fullmatch(trial):
        raise ValueError('invalid trial')


def _info(path, *, directory=False):
    info = path.lstat()
    kind = stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode)
    if not kind or info.st_uid != os.getuid() or (not directory and info.st_nlink != 1):
        raise ValueError('unexpected synthetic fixture identity')
    if directory and info.st_mode & 0o077:
        raise ValueError('private fixture directory required')
    return f'{info.st_dev}.{info.st_ino}'


def _sync(folder):
    fd = os.open(folder, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _create(path, data):
    with path.open('xb') as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())
    _sync(path.parent)


def _read(path):
    _info(path)
    with path.open('rb') as stream:
        return stream.read(256)


@contextmanager
def _exclusive(root):
    _info(root, directory=True)
    fd = os.open(root, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
    try:
        # Fixture lock only. It confers no permission to use the host study locks.
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
    finally:
        os.close(fd)


def _marker(trial, folder, journal, workspace_id):
    return f'local-v1 {trial} {_info(folder, directory=True)} {_info(journal)} {workspace_id}\n'.encode()


def _owned(trial, workspace_id):
    return [dict(kind='sandbox', id=workspace_id, trial_id=trial)]


def _check_journal(folder, trial):
    _info(folder, directory=True)
    marker = _read(folder / 'owner')
    labels = marker.decode('ascii').split()
    if len(labels) != 5 or not re.fullmatch(r'[0-9]+\.[0-9]+', labels[-1]):
        raise ValueError('invalid fixture receipt')
    if marker != _marker(trial, folder, folder / 'meter.db', labels[-1]):
        raise ValueError('local journal identity changed')
    return labels[-1]


def retired(root, trial):
    """Recheck the named local receipt without creating a missing journal."""
    try:
        _validate(trial)
        _info(root, directory=True)
        folder = root / trial
        _info(folder, directory=True)
        if {p.name for p in folder.iterdir()} != FINAL:
            return False
        workspace_id = _check_journal(folder, trial)
        if _read(folder / 'closed') != _read(folder / 'owner'):
            return False
        # An interrupted trial can be retired while incompletely accounted for.
        # Reconciliation checks journal integrity and closure even in that case.
        Meter(folder / 'meter.db', trial).reconcile([])
        verify_retired(trial_id=trial, before=[], owned=_owned(trial, workspace_id),
                       current=[], revoked=True)
        return True
    except (OSError, ValueError, IndexError):
        return False


class _Active:
    def __init__(self, folder, trial):
        self._trial = trial
        self.folder = folder
        self.workspace = folder / 'client'
        self.path = folder / 'meter.db'
        self._revoked = False
        self._workspace_id = _check_journal(folder, trial)
        self.meter = Meter(self.path, trial)

    def _check(self):
        _info(self.folder, directory=True)
        names = {item.name for item in self.folder.iterdir()}
        if names != {'owner', 'meter.db', 'client'}:
            raise ValueError('missing or unrecognized local resource')
        ws = _info(self.workspace, directory=True)
        if ws != self._workspace_id or ws != _check_journal(self.folder, self._trial):
            raise ValueError('local ownership changed')
        return ws

    def revoke(self):
        # An unexpected workspace must block removal without preventing cutoff.
        _check_journal(self.folder, self._trial)
        self.meter.close_access()
        self._revoked = True
        return True

    def retire(self):
        """Remove only exact local control outputs after the supervisor closes access."""
        ws = self._check()
        owned = _owned(self._trial, ws)
        plan = retirement_plan(trial_id=self._trial, before=[], owned=owned,
                               current=_owned(self._trial, ws), revoked=self._revoked)
        if plan != [('sandbox', ws)]:
            raise ValueError('unexpected targets')
        items = {}
        for path in self.workspace.iterdir():
            if path.name not in EDITS or _read(path) != b'control edit\n':
                raise ValueError('unexpected control output')
            items[path] = _info(path)
        for path, identity in items.items():
            if self._check() != ws or _info(path) != identity:
                raise ValueError('target changed')
            path.unlink()
        if self._check() != ws:
            raise ValueError('workspace changed')
        self.workspace.rmdir()
        verify_retired(trial_id=self._trial, before=[], owned=owned,
                       current=[], revoked=self._revoked)
        _create(self.folder / 'closed', _read(self.folder / 'owner'))
        return retired(self.folder.parent, self._trial)


def _previous(root, except_trial=None):
    for path in root.iterdir():
        if path.name != except_trial and not retired(root, path.name):
            raise ValueError('previous local trial unresolved')


@contextmanager
def Lease(root: Path, trial: str):
    """Fence every new start. An abrupt exit leaves a visible, unresolved directory."""
    _validate(trial)
    with _exclusive(root):
        _previous(root)
        folder = root / trial
        if folder.exists():
            raise ValueError('trial already used')
        folder.mkdir(mode=0o700)
        _sync(root)
        workspace = folder / 'client'
        workspace.mkdir(mode=0o700)
        journal = folder / 'meter.db'
        Meter(journal, trial)
        ws = _info(workspace, directory=True)
        _create(folder / 'owner', _marker(trial, folder, journal, ws))
        yield _Active(folder, trial)


def recover(root: Path, trial: str):
    """Explicit recovery under a fresh lock. Never credit an interrupted attempt."""
    _validate(trial)
    with _exclusive(root):
        folder = root / trial
        if not folder.exists():
            raise ValueError('unknown trial')
        lease = _Active(folder, trial)
        lease.revoke()
        _previous(root, trial)
        report = lease.meter.reconcile([])
        if not lease.retire():
            raise ValueError('retirement unconfirmed')
        return dict(report, complete=False, reasons=sorted({*report['reasons'], 'interrupted'}))
