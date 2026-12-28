"""Private synchronous admission channel for the offline paired exercise.

One LF-terminated UTF-8 JSON object per frame, at most 4096 bytes including
the LF. The trusted parent must share the driver's local monotonic clock and
hold responsibility for the authoritative observations. This module neither
measures resources nor authenticates the caller of the inherited descriptor.

Challenge fields: owner (canonical lowercase UUID), run (32 hex), task
(F1/F2/F3/F4/F6/F8), commit and tree (40 hex), pins (64 hex), phase, sequence
(integer starting at 1), asset (64 hex or null), overlap (bytes), requested_ns
(local monotonic nanoseconds), nonce (32 hex). Load, post_load, cleanup and
handback carry an asset and positive overlap.

Reply fields: challenge (exact typed echo), decision ("allow", "denied" or
"cancelled"), observed_ns (local monotonic nanoseconds strictly after the
challenge, at the start of collecting the observations) and observation,
with exactly these fields:

* Booleans: owner_current, locks_held, slot_approved, jobs_clear, import_idle,
  backup_idle, restore_idle, services_healthy, pins_current, loader_approved.
  Loader approval is a separate host signoff required at load. It does not
  establish a loader memory bound.
* Unsigned integers: pressure_level, swapouts, pageouts, guest_swap_bytes,
  guest_available_bytes, production_headroom_bytes, docker_free_bytes,
  restore_bytes, growth_bytes, overhead_bytes. Integer values fit in a
  nonnegative signed 64-bit integer.

Only a matching, fresh, healthy allow releases that call. The journal contains
phase, sequence, status and, for validated fresh receipts, numeric observation
fields. A failed check latches its first status. Subsequent cleanup and
handback can receive their own fresh allow while ensure() retains that status.
"""
import json
import os
import re
import secrets
import socket
import time
from collections.abc import Callable

GIB = 1 << 30
RESTORE_RESERVE = 22 * GIB
MINIMUM_MARGIN = 3 * GIB // 2
DISK_FLOOR = 50 * GIB
LOAD_DISK_FLOOR = 79_671_643_341
FRAME_LIMIT = 4096
WINDOW_NS = 30 * 10**9
MAX_INTEGER = 2**63 - 1
MAX_DESCRIPTOR = 2**31 - 1

TASKS = frozenset(("F1", "F2", "F3", "F4", "F6", "F8"))
RECOVERY_PHASES = frozenset(("cleanup", "handback"))
ASSET_PHASES = RECOVERY_PHASES | {"load", "post_load"}
CLIENT_PHASES = frozenset(("arm", "client", "native"))
PHASES = ASSET_PHASES | CLIENT_PHASES | {
    "preflight", "capacity", "measure", "prepare", "reference", "control_grade", "grade",
}
AUTHORITY_FIELDS = (
    "owner_current", "locks_held", "slot_approved", "jobs_clear", "import_idle",
    "backup_idle", "restore_idle", "services_healthy", "pins_current",
)
BOOLEAN_FIELDS = (*AUTHORITY_FIELDS, "loader_approved")
NUMBER_FIELDS = (
    "pressure_level", "swapouts", "pageouts", "guest_swap_bytes",
    "guest_available_bytes", "production_headroom_bytes", "docker_free_bytes",
    "restore_bytes", "growth_bytes", "overhead_bytes",
)
OBSERVATION_FIELDS = frozenset((*BOOLEAN_FIELDS, *NUMBER_FIELDS))
REPLY_FIELDS = frozenset(("challenge", "decision", "observed_ns", "observation"))
STATUSES = frozenset(("accepted", "missing", "stale", "invalid", "denied", "cancelled"))
OWNER_PATTERN = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
HEX_PATTERN = re.compile(r"[0-9a-f]+")


class Refused(Exception):
    """The fixed status is safe to surface even when the peer misbehaves."""

    def __init__(self, status: str):
        if type(status) is not str or status not in STATUSES or status == "accepted":
            status = "invalid"
        self.status = status
        super().__init__(status)


def _integer(value):
    return type(value) is int and 0 <= value <= MAX_INTEGER


def _hex(value, length):
    return type(value) is str and len(value) == length and HEX_PATTERN.fullmatch(value) is not None


def _object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate JSON key")
        result[key] = value
    return result


def _no_noninteger(_):
    raise ValueError("non-integer JSON number")


def _nonce():
    return secrets.token_hex(16)


def _private_socket(fd):
    if fd is None:
        raise Refused("missing")
    if type(fd) is not int or not 3 <= fd <= MAX_DESCRIPTOR:
        raise Refused("invalid")
    try:
        connection = socket.socket(fileno=fd)
    except OSError:
        try:
            os.close(fd)
        except OSError:
            # The invalid descriptor can already be closed.
            pass
        raise Refused("missing") from None
    try:
        connection.set_inheritable(False)
        if connection.family != socket.AF_UNIX or connection.type != socket.SOCK_STREAM:
            raise Refused("invalid")
        connection.getpeername()
    except OSError:
        connection.close()
        raise Refused("missing") from None
    except Refused:
        connection.close()
        raise
    return connection


class Gate:
    """Own the connected descriptor and check every transition synchronously."""

    def __init__(self, fd: int, *, owner: str, run: str, task: str, commit: str, tree: str,
                 pins: str, clock: Callable[[], int] = time.monotonic_ns,
                 nonce: Callable[[], str] = _nonce):
        self._connection = _private_socket(fd)
        if (type(owner) is not str or OWNER_PATTERN.fullmatch(owner) is None
                or type(task) is not str or task not in TASKS
                or not all(_hex(value, length)
                           for value, length in ((run, 32), (commit, 40), (tree, 40), (pins, 64)))):
            self.close()
            raise Refused("invalid")
        self._binding = dict(owner=owner, run=run, task=task, commit=commit, tree=tree, pins=pins)
        self._clock = clock
        self._nonce = nonce
        self._nonces = set()
        self._sequence = 0
        self._latch = None
        self._paging = None
        self._pending = None
        self.events = []

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    def close(self):
        connection = self._connection
        self._connection = None
        if connection is not None:
            connection.close()

    def ensure(self):
        if self._latch is not None:
            raise Refused(self._latch)

    def check(self, phase, *, asset=None, overlap=0):
        named = type(phase) is str and phase in PHASES
        if not named or phase not in RECOVERY_PHASES:
            self.ensure()
        self._pending = None
        event = {"phase": phase if named else "invalid", "sequence": self._sequence + 1}
        try:
            request = self._challenge(phase, asset, overlap, named)
            payload = self._exchange(request)
            observation = self._observation(request, payload)
            event.update({key: observation[key] for key in NUMBER_FIELDS})
            self._admit(request["phase"], request["overlap"], payload["decision"], observation)
        except Refused as refusal:
            if self._latch is None:
                self._latch = refusal.status
            self.events.append({**event, "status": refusal.status})
            raise
        self.events.append({**event, "status": "accepted"})
        if phase in ASSET_PHASES or phase == "native":
            self._pending = (phase, request["requested_ns"])

    def consume(self, phase):
        """Expire late approvals at the final engine or native launch boundary."""
        pending, self._pending = self._pending, None
        try:
            if not pending or pending[0] != phase:
                raise Refused("invalid")
            self._timeout(pending[1])
        except Refused as refusal:
            if self._latch is None:
                self._latch = refusal.status
            if pending:
                self.events[-1]["status"] = refusal.status
            raise

    def _challenge(self, phase, asset, overlap, named):
        if (not named or not _integer(overlap) or (asset is not None and not _hex(asset, 64))
                or (overlap > 0 and asset is None)
                or (phase in ASSET_PHASES and (asset is None or overlap == 0))):
            raise Refused("invalid")
        if self._connection is None:
            raise Refused("missing")
        try:
            nonce = self._nonce()
        except OSError:
            raise Refused("missing") from None
        if not _hex(nonce, 32) or nonce in self._nonces:
            raise Refused("invalid")
        self._nonces.add(nonce)
        self._sequence += 1
        return {
            **self._binding, "phase": phase, "sequence": self._sequence,
            "asset": asset, "overlap": overlap, "requested_ns": self._now(), "nonce": nonce,
        }

    def _now(self):
        try:
            value = self._clock()
        except OSError:
            raise Refused("missing") from None
        if not _integer(value):
            raise Refused("invalid")
        return value

    def _timeout(self, requested):
        elapsed = self._now() - requested
        if elapsed < 0:
            raise Refused("invalid")
        if elapsed >= WINDOW_NS:
            raise Refused("stale")
        return (WINDOW_NS - elapsed) / 10**9

    def _exchange(self, request):
        """Use one deadline for send and all reads. Never resync a lost stream."""
        connection = self._connection
        requested = request["requested_ns"]
        frame = (json.dumps(request, separators=(",", ":")) + "\n").encode("utf-8")
        received = bytearray()
        try:
            connection.settimeout(self._timeout(requested))
            connection.sendall(frame)
            while len(received) < FRAME_LIMIT:
                connection.settimeout(self._timeout(requested))
                chunk = connection.recv(FRAME_LIMIT - len(received))
                if not chunk:
                    raise Refused("invalid" if received else "missing")
                received.extend(chunk)
                if b"\n" in chunk:
                    if received.find(b"\n") != len(received) - 1:
                        raise Refused("invalid")
                    return json.loads(received[:-1].decode("utf-8"), object_pairs_hook=_object,
                                      parse_constant=_no_noninteger, parse_float=_no_noninteger)
            raise Refused("invalid")
        except OSError:
            self.close()
            raise Refused("missing") from None
        except (ValueError, RecursionError):
            self.close()
            raise Refused("invalid") from None
        except Refused:
            self.close()
            raise

    def _observation(self, request, reply):
        if type(reply) is not dict or reply.keys() != REPLY_FIELDS:
            raise Refused("invalid")
        echo = reply["challenge"]
        if type(echo) is not dict or echo.keys() != request.keys():
            raise Refused("invalid")
        if any(type(echo[key]) is not type(value) or echo[key] != value
               for key, value in request.items()):
            raise Refused("invalid")
        decision = reply["decision"]
        if type(decision) is not str or decision not in ("allow", "denied", "cancelled"):
            raise Refused("invalid")
        observation = reply["observation"]
        if (type(observation) is not dict or observation.keys() != OBSERVATION_FIELDS
                or any(type(observation[key]) is not bool for key in BOOLEAN_FIELDS)
                or any(not _integer(observation[key]) for key in NUMBER_FIELDS)):
            raise Refused("invalid")
        now = self._now()
        observed = reply["observed_ns"]
        requested = request["requested_ns"]
        if not _integer(observed) or now < requested or observed > now:
            raise Refused("invalid")
        if observed <= requested or now - requested > WINDOW_NS:
            raise Refused("stale")
        return observation

    def _same_paging(self, paging):
        return self._paging == paging

    def _admit(self, phase, overlap, decision, readings):
        paging = readings["swapouts"], readings["pageouts"]
        if self._paging is None:
            self._paging = paging
        if any(current < baseline for current, baseline in zip(paging, self._paging)):
            raise Refused("invalid")
        if decision != "allow":
            raise Refused(decision)
        if (not self._same_paging(paging) or readings["pressure_level"] != 1
                or readings["guest_swap_bytes"] or not all(readings[key] for key in AUTHORITY_FIELDS)):
            raise Refused("denied")
        guest_cap = (14 if phase in CLIENT_PHASES else 8) * GIB
        headroom = readings["production_headroom_bytes"]
        if not headroom or readings["guest_available_bytes"] <= guest_cap + headroom:
            raise Refused("denied")
        restored = readings["restore_bytes"]
        growth, overhead = readings["growth_bytes"], readings["overhead_bytes"]
        if not restored or min(growth, overhead) < MINIMUM_MARGIN:
            raise Refused("denied")
        reserve = restored + RESTORE_RESERVE + growth
        disk_floor = max(DISK_FLOOR, reserve)
        if phase in ("preflight", "capacity", "load") and not readings["loader_approved"]:
            raise Refused("denied")
        if phase == "load":
            disk_floor = max(LOAD_DISK_FLOOR, reserve + overhead + overlap)
        if readings["docker_free_bytes"] < disk_floor:
            raise Refused("denied")
