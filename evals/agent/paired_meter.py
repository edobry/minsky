"""Durable request accounting for a single synthetic trial.

The controller supplies a path in its own directory outside the child's
workspace. Only opaque request IDs, kinds, and completion state are retained.
"""

import os
import sqlite3
import stat
import tempfile
from collections.abc import Iterable, Mapping
from contextlib import closing, contextmanager
from pathlib import Path

KINDS = ("model", "nested", "warmup", "discovery")
APPLICATION_ID = 0x4D534B4D  # Minsky meter
LOCK_TIMEOUT_SECONDS = 5
SQLITE_HEADER = b"SQLite format 3\x00"
APPLICATION_ID_OFFSET = 68
APPLICATION_ID_END = APPLICATION_ID_OFFSET + 4


class Meter:
    def __init__(self, path: str | Path, trial_id: str):
        if not _valid_id(trial_id):
            raise ValueError("invalid trial ID")
        self._path = Path(path).absolute()
        self._trial_id = trial_id

        if not self._path.exists():
            self._create()
        self._check_journal_header()
        try:
            with self._transaction():
                pass
        except sqlite3.DatabaseError as exc:
            raise ValueError("unable to open meter journal") from exc

    def _check_journal_header(self) -> None:
        # Inspect without letting SQLite recover an unrelated database's hot journal.
        if not stat.S_ISREG(self._path.lstat().st_mode):
            raise ValueError("meter path must be a regular file")
        with self._path.open("rb") as file:
            header = file.read(APPLICATION_ID_END)
        application_id = int.from_bytes(header[APPLICATION_ID_OFFSET:], "big")
        if not header.startswith(SQLITE_HEADER) or application_id != APPLICATION_ID:
            raise ValueError("path does not contain a meter journal")

    def _create(self) -> None:
        # Publish a complete database without replacing another writer or file.
        with tempfile.TemporaryDirectory(prefix=".meter-", dir=self._path.parent) as directory:
            source = Path(directory) / "journal"
            source.touch(mode=0o600, exist_ok=False)
            with closing(_connect(source)) as connection, connection:
                connection.executescript(f"""
                    BEGIN IMMEDIATE;
                    PRAGMA application_id = {APPLICATION_ID};
                    CREATE TABLE meter (
                        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
                        trial_id TEXT NOT NULL,
                        closed INTEGER NOT NULL DEFAULT 0 CHECK (closed IN (0, 1))
                    );
                    CREATE TABLE requests (
                        request_id TEXT NOT NULL PRIMARY KEY,
                        kind TEXT NOT NULL CHECK (kind IN ('model', 'nested', 'warmup', 'discovery')),
                        completed INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0, 1))
                    );
                """)
                connection.execute(
                    "INSERT INTO meter (singleton, trial_id) VALUES (1, ?)",
                    (self._trial_id,),
                )

            try:
                self._path.hardlink_to(source)
            except FileExistsError:
                # Another initializer won. The constructor validates its journal.
                return
            descriptor = os.open(self._path.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(descriptor)
            finally:
                os.close(descriptor)

    @contextmanager
    def _transaction(self, *, write=False):
        with closing(_connect(self._path)) as connection, connection:
            connection.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            if connection.execute("PRAGMA application_id").fetchone() != (APPLICATION_ID,):
                raise ValueError("path does not contain a meter journal")
            trial = connection.execute(
                "SELECT trial_id, closed FROM meter WHERE singleton = 1"
            ).fetchone()
            if trial is None or trial[0] != self._trial_id:
                raise ValueError("meter journal belongs to a different trial")
            yield connection, bool(trial[1])

    def admit(self, request_id: str, kind: str) -> None:
        """Commit an intention before the controller releases a request."""
        _check_request_id(request_id)
        if kind not in KINDS:
            raise ValueError("unknown request kind")
        with self._transaction(write=True) as (connection, closed):
            if closed:
                raise ValueError("meter is closed to new requests")
            inserted = connection.execute(
                "INSERT INTO requests (request_id, kind) VALUES (?, ?) "
                "ON CONFLICT(request_id) DO NOTHING",
                (request_id, kind),
            )
            if inserted.rowcount == 0:
                raise ValueError("duplicate request ID")

    def complete(self, request_id: str) -> None:
        """Record completion, including for requests already in flight at closure."""
        _check_request_id(request_id)
        with self._transaction(write=True) as (connection, _):
            entry = connection.execute(
                "SELECT completed FROM requests WHERE request_id = ?", (request_id,)
            ).fetchone()
            if entry is None:
                raise ValueError("unknown request ID")
            if entry[0]:
                raise ValueError("request already completed")
            connection.execute(
                "UPDATE requests SET completed = 1 WHERE request_id = ?", (request_id,)
            )

    def close_access(self) -> None:
        with self._transaction(write=True) as (connection, closed):
            if not closed:
                connection.execute("UPDATE meter SET closed = 1 WHERE singleton = 1")

    def reconcile(self, receiver_ids: Iterable[str]) -> dict:
        """Compare the durable admission snapshot with receiver-observed IDs."""
        with self._transaction() as (connection, closed):
            if not closed:
                raise ValueError("meter must be closed before reconciliation")
            entries = connection.execute(
                "SELECT request_id, kind, completed FROM requests ORDER BY rowid"
            ).fetchall()

        admitted = [request_id for request_id, _, _ in entries]
        counts = dict.fromkeys(KINDS, 0)
        for _, kind, _ in entries:
            counts[kind] += 1

        reasons = set()
        seen = set()
        if isinstance(receiver_ids, (str, bytes, Mapping)) or not isinstance(
            receiver_ids, Iterable
        ):
            reasons.add("invalid_receiver_id")
        else:
            for request_id in receiver_ids:
                if not _valid_id(request_id):
                    reasons.add("invalid_receiver_id")
                elif request_id in seen:
                    reasons.add("duplicate_receiver_id")
                else:
                    seen.add(request_id)
        expected = set(admitted)
        if expected - seen:
            reasons.add("missing_receiver_id")
        if seen - expected:
            reasons.add("unknown_receiver_id")
        if any(not completed for _, _, completed in entries):
            reasons.add("pending_completion")

        return {
            "admitted": admitted,
            "counts": counts,
            "complete": not reasons,
            "reasons": sorted(reasons),
        }


def _connect(path: Path) -> sqlite3.Connection:
    connection = sqlite3.connect(
        f"{path.as_uri()}?mode=rw",
        uri=True,
        timeout=LOCK_TIMEOUT_SECONDS,
        isolation_level=None,
    )
    try:
        connection.execute("PRAGMA synchronous = EXTRA")
        connection.execute("PRAGMA fullfsync = ON")
    except BaseException:
        connection.close()
        raise
    return connection


def _valid_id(value: object) -> bool:
    return isinstance(value, str) and bool(value) and "\x00" not in value


def _check_request_id(request_id: str) -> None:
    if not _valid_id(request_id):
        raise ValueError("invalid request ID")
