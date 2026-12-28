"""Durable request accounting for a single synthetic trial.

The controller supplies a path in its own directory outside the child's
workspace. Only opaque request IDs, kinds, and completion state are retained.
"""

import os
import re
import sqlite3
import stat
import tempfile
from collections.abc import Iterable, Mapping
from contextlib import closing, contextmanager
from dataclasses import dataclass
from pathlib import Path

KINDS = ("model", "nested", "warmup", "discovery")
APPLICATION_ID = 0x4D534B4D  # Minsky meter
LOCK_TIMEOUT_SECONDS = 5
SQLITE_HEADER = b"SQLite format 3\x00"
APPLICATION_ID_OFFSET = 68
APPLICATION_ID_END = APPLICATION_ID_OFFSET + 4


class Meter:
    _application_id = APPLICATION_ID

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
        if not header.startswith(SQLITE_HEADER) or application_id != self._application_id:
            raise ValueError("path does not contain a meter journal")

    def _create(self) -> None:
        # Publish a complete database without replacing another writer or file.
        with tempfile.TemporaryDirectory(prefix=".meter-", dir=self._path.parent) as directory:
            source = Path(directory) / "journal"
            source.touch(mode=0o600, exist_ok=False)
            with closing(_connect(source)) as connection, connection:
                connection.executescript(f"""
                    BEGIN IMMEDIATE;
                    PRAGMA application_id = {self._application_id};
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
                self._initialize(connection)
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

    def _initialize(self, connection):
        """Only called for brand-new journals, before publishing the file."""

    @contextmanager
    def _transaction(self, *, write=False):
        with closing(_connect(self._path)) as connection, connection:
            connection.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            if connection.execute("PRAGMA application_id").fetchone() != (self._application_id,):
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


@dataclass(frozen=True)
class Operation:
    """One attempt to send a message, including over an established connection."""
    trial: str
    request: str
    actor: str
    via: str
    kind: str
    channel: str
    source: str

    def validate(self, trial):
        if (self.trial != trial or not _hex_id(self.trial, 32)
                or not all(_hex_id(v, 64) for v in (self.request, self.channel, self.source))
                or type(self.actor) is not str or type(self.via) is not str or type(self.kind) is not str
                or self.via not in ("http", "ws") or self.kind not in KINDS
                or self.actor != ("child" if self.kind == "nested" else "parent")):
            raise ValueError("invalid operation identity")


@dataclass(frozen=True)
class Decision:
    operation: Operation
    sequence: int
    decision: str


def _hex_id(value, width):
    return type(value) is str and len(value) == width and re.fullmatch("[0-9a-f]+", value) is not None


class DecisionMeter(Meter):
    """Keep decisions and intentions in the same transaction as the closure check.

    This is a separate format. The legacy interface cannot reopen or upgrade it.
    Rejection by this authority is distinct from an observed transport refusal.
    """

    _application_id = 0x4D534B41  # Minsky admission

    def __init__(self, path, trial_id):
        if not _hex_id(trial_id, 32):
            raise ValueError("invalid bound trial")
        super().__init__(path, trial_id)

    def _initialize(self, connection):
        connection.execute("""
            CREATE TABLE decisions (
                sequence INTEGER PRIMARY KEY,
                request_id TEXT NOT NULL UNIQUE,
                actor TEXT NOT NULL,
                via TEXT NOT NULL,
                kind TEXT NOT NULL,
                channel TEXT NOT NULL,
                source TEXT NOT NULL,
                decision TEXT NOT NULL CHECK(decision IN ('admit', 'deny', 'unknown'))
            )
        """)
        connection.execute("CREATE TABLE binding (id INTEGER PRIMARY KEY CHECK (id=1), digest TEXT NOT NULL)")

    def bind(self, trial, digest):
        """Bind a new plan before any operation. A reopen must match that exact plan."""
        if trial != self._trial_id or not _hex_id(digest, 64):
            raise ValueError("invalid admission binding")
        with self._transaction(write=True) as (conn, closed):
            stored = conn.execute("SELECT digest FROM binding WHERE id=1").fetchone()
            if stored is not None:
                if stored != (digest,):
                    raise ValueError("different admission binding")
                return
            if closed or conn.execute("SELECT 1 FROM decisions LIMIT 1").fetchone():
                raise ValueError("cannot bind a previous trial")
            conn.execute("INSERT INTO binding(id, digest) VALUES (1, ?)", (digest,))

    def require_binding(self, trial, digest, *, active=False):
        with self._transaction() as (conn, closed):
            if (trial != self._trial_id or not _hex_id(digest, 64) or (active and closed)
                    or conn.execute("SELECT digest FROM binding WHERE id=1").fetchone() != (digest,)):
                raise ValueError("unavailable admission binding")

    def admit(self, request_id, kind):
        raise ValueError("bound operation required")

    def decide(self, operation, authority):
        """Sample the independent owner once under serialization, then commit before returning.

        authority is a bounded local check of ownership, loss and expiry for this
        exact operation. Only strict False is an observed negative. An unknown
        result cuts off the trial too but cannot count as evidence of denial.
        """
        if type(operation) is not Operation:
            raise ValueError("missing operation")
        operation.validate(self._trial_id)
        with self._transaction(write=True) as (conn, closed):
            if conn.execute("SELECT 1 FROM decisions WHERE request_id=?", (operation.request,)).fetchone():
                raise ValueError("duplicate request ID")
            signal = False
            if not closed:
                try:
                    signal = authority(operation)
                except Exception:
                    # Preserve the unknown outcome durably, without any private diagnostic text.
                    signal = None
            if signal is True:
                result = "admit"
                conn.execute("INSERT INTO requests(request_id, kind) VALUES (?, ?)",
                             (operation.request, operation.kind))
            else:
                result = "deny" if signal is False else "unknown"
                if not closed:
                    conn.execute("UPDATE meter SET closed=1 WHERE singleton=1")
            inserted = conn.execute("""
                INSERT INTO decisions(request_id, actor, via, kind, channel, source, decision)
                VALUES (?, ?, ?, ?, ?, ?, ?)
            """, (operation.request, operation.actor, operation.via, operation.kind,
                  operation.channel, operation.source, result))
            receipt = Decision(operation, inserted.lastrowid, result)
        return receipt

    def decisions(self):
        """Read a closed trial in order and reject disagreement with the actual meter."""
        with self._transaction() as (conn, closed):
            if not closed:
                raise ValueError("open decision journal")
            rows = conn.execute("""
                SELECT sequence, request_id, actor, via, kind, channel, source, decision
                FROM decisions ORDER BY sequence
            """).fetchall()
            requests = conn.execute("SELECT request_id, kind FROM requests ORDER BY rowid").fetchall()
        records = []
        admitted = []
        stopped = False
        for sequence, request, actor, via, kind, channel, source, result in rows:
            operation = Operation(self._trial_id, request, actor, via, kind, channel, source)
            operation.validate(self._trial_id)
            if sequence != len(records) + 1 or result not in ("admit", "deny", "unknown"):
                raise ValueError("invalid decision history")
            if result == "admit":
                if stopped:
                    raise ValueError("admission after cutoff")
                admitted.append((request, kind))
            else:
                stopped = True
            records.append(Decision(operation, sequence, result))
        if requests != admitted:
            raise ValueError("inconsistent admissions")
        return tuple(records)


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
