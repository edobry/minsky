"""Trusted parent of the existing, locked, offline exercise. No ambient authority."""
from dataclasses import dataclass
import json
import socket
import threading
import time

from agent import paired_supervisor as wire


def _require(ok, status="invalid"):
    if not ok:
        raise wire.Refused(status)


@dataclass(frozen=True)
class Binding:
    owner: str
    run: str
    task: str
    commit: str
    tree: str
    pins: str
    # The real loader generates a private random tag after checking capacity.
    # Leave asset unset there and require the independently verified plan at load.
    asset: str | None
    overlap: int
    clients: bool

    def __post_init__(self):
        _require(type(self.owner) is str and wire.OWNER_PATTERN.fullmatch(self.owner))
        _require(type(self.task) is str and self.task in wire.TASKS)
        _require(type(self.clients) is bool and wire._integer(self.overlap) and self.overlap > 0)
        _require(self.asset is None or wire._hex(self.asset, 64))
        for value, length in ((self.run, 32), (self.commit, 40), (self.tree, 40), (self.pins, 64)):
            _require(wire._hex(value, length))

    def phases(self):
        controls = ("preflight", "capacity", "load", "post_load", "measure", "measure",
                    "prepare", "reference", "reference")
        if self.task == "F6":
            controls += ("prepare", "control_grade")
        controls += ("control_grade",) * 3 + ("prepare", "control_grade", "control_grade")
        return controls + (("arm", "client", "native", "grade") * 4 if self.clients else ())


@dataclass(frozen=True)
class Observed:
    """The digest comes from the local journal verified against the independent inventory."""

    readings: dict
    asset: str | None


def _remaining(deadline):
    left = deadline - time.monotonic_ns()
    _require(left > 0, "stale")
    return left / 10**9


def _receive(connection):
    deadline = time.monotonic_ns() + wire.WINDOW_NS
    frame = bytearray()
    while len(frame) < wire.FRAME_LIMIT:
        connection.settimeout(_remaining(deadline))
        chunk = connection.recv(wire.FRAME_LIMIT - len(frame))
        _require(chunk, "invalid" if frame else "missing")
        frame.extend(chunk)
        if b"\n" in chunk:
            _require(frame.find(b"\n") == len(frame) - 1)
            return json.loads(frame[:-1].decode("utf-8"), object_pairs_hook=wire._object,
                              parse_float=wire._no_noninteger, parse_constant=wire._no_noninteger)
    raise wire.Refused("invalid")


def _safe(readings):
    return (type(readings) is dict and readings.keys() == wire.OBSERVATION_FIELDS
            and all(type(readings[k]) is bool for k in wire.BOOLEAN_FIELDS)
            and all(wire._integer(readings[k]) for k in wire.NUMBER_FIELDS))


class Parent:
    """Serve a single private socket in order. Only the trusted parent supplies readers."""

    def __init__(self, binding, observe, *, cancelled=lambda: False):
        _require(type(binding) is Binding and callable(observe) and callable(cancelled))
        self.binding = binding
        self._observe = observe
        self._cancelled = cancelled
        self._order = binding.phases()
        self._cursor = 0
        self._nonces = set()
        self._asset = binding.asset
        self._paging = None
        self._load_attempt = self._load_allowed = self._post_load = False
        self._cleanup = self._retired = self._handback = False
        self._closed = False
        self._last = 0
        self.finished = False
        self.stopped = None

    def _validate(self, req):
        _require(not self._closed and not self._handback and type(req) is dict)
        fields = ("owner", "run", "task", "commit", "tree", "pins")
        _require(req.keys() == {*fields, "phase", "asset", "overlap", "sequence", "nonce", "requested_ns"})
        _require(all(type(req[k]) is str and req[k] == getattr(self.binding, k) for k in fields))
        nonce = req["nonce"]
        _require(wire._hex(nonce, 32) and nonce not in self._nonces)
        _require(wire._integer(req["sequence"]) and req["sequence"] == len(self._nonces) + 1)
        phase = req["phase"]
        _require(type(phase) is str and phase in wire.PHASES and wire._integer(req["overlap"]))
        if phase in wire.ASSET_PHASES:
            _require(req["overlap"] == self.binding.overlap and wire._hex(req["asset"], 64))
            _require(self._asset is None or req["asset"] == self._asset)
        else:
            _require(req["overlap"] == 0 and req["asset"] is None)
        if phase == "cleanup":
            _require(self._load_allowed and not self._cleanup)
        elif phase == "handback":
            # A load may fail before creating anything. The reader must prove
            # unchanged inventory or actual retirement before handback.
            _require(self._load_attempt and (self._retired or not self._cleanup and not self._post_load))
        else:
            _require(not self.stopped and not self._cleanup and self._cursor < len(self._order))
            _require(self._order[self._cursor] == phase)
        requested = req["requested_ns"]
        now = time.monotonic_ns()
        _require(wire._integer(requested) and self._last < requested < now)
        _remaining(requested + wire.WINDOW_NS)
        self._nonces.add(nonce)
        self._last = now
        return requested + wire.WINDOW_NS

    def _collect(self, phase, start, deadline):
        # Readers also enforce the supplied absolute deadline on all I/O. Never
        # reuse this channel after a stuck reader or start another alongside it.
        result = []

        def run():
            try:
                recovery = phase in wire.RECOVERY_PHASES
                if not recovery and self._cancelled() is not False:
                    result.append(("cancelled", None))
                    return
                sample = self._observe(phase, start, deadline)
                decision = "cancelled" if not recovery and self._cancelled() is not False else "allow"
                result.append((decision, sample))
            except Exception:
                # Local diagnostics can contain private paths and system state.
                result.append(("denied", None))

        reader = threading.Thread(target=run, daemon=True)
        _remaining(deadline)
        reader.start()
        reader.join(_remaining(deadline))
        _require(not reader.is_alive(), "stale")
        _remaining(deadline)
        _require(len(result) == 1, "missing")
        return result[0]

    def _check_observation(self, req, sample):
        phase = req["phase"]
        # A preselected digest constrains the observed plan. It cannot replace
        # the local checks of journal history, trial retirement and inventory.
        if type(sample) is not Observed:
            return None
        asset, readings = sample.asset, sample.readings
        if phase in wire.ASSET_PHASES:
            if not wire._hex(asset, 64) or asset != req["asset"]:
                return None
            self._asset = asset
        elif asset is not None:
            return None
        if not _safe(readings):
            return None
        return readings.copy()

    def _same_paging(self, paging):
        return self._paging == paging

    def _admissible(self, phase, readings):
        paging = readings["swapouts"], readings["pageouts"]
        if self._paging is None:
            self._paging = paging
        if (not self._same_paging(paging) or readings["pressure_level"] != 1 or readings["guest_swap_bytes"]
                or not all(readings[k] for k in wire.AUTHORITY_FIELDS)):
            return False
        if phase in ("preflight", "capacity", "load") and not readings["loader_approved"]:
            return False
        restored = readings["restore_bytes"]
        growth, overhead = readings["growth_bytes"], readings["overhead_bytes"]
        if not restored or min(growth, overhead) < wire.MINIMUM_MARGIN:
            return False
        floor = max(wire.DISK_FLOOR, restored + wire.RESTORE_RESERVE + growth)
        if phase == "load":
            floor = max(floor, wire.LOAD_DISK_FLOOR,
                        restored + wire.RESTORE_RESERVE + growth + overhead + self.binding.overlap)
        cap = (14 if phase in wire.CLIENT_PHASES else 8) * wire.GIB
        budget = readings["production_headroom_bytes"]
        return (readings["docker_free_bytes"] >= floor and budget > 0
                and readings["guest_available_bytes"] > budget + cap)

    def _record(self, phase, decision):
        allowed = decision == "allow"
        if not allowed:
            self.stopped = self.stopped or decision
        if phase in wire.RECOVERY_PHASES and self._cursor < len(self._order):
            self.stopped = self.stopped or "invalid"
        if phase == "cleanup":
            self._cleanup, self._retired = True, allowed
        elif phase == "handback":
            self._handback, self.finished = True, allowed
        elif allowed:
            self._cursor += 1
        if phase == "load":
            self._load_attempt, self._load_allowed = True, allowed
        if phase == "post_load":
            self._post_load = allowed

    def _stop(self, status):
        self._closed = True
        self.stopped = self.stopped or status
        raise wire.Refused(status) from None

    def answer(self, challenge):
        try:
            _require(type(challenge) is dict)
            req = challenge.copy()
            deadline = self._validate(req)
            phase, start = req["phase"], time.monotonic_ns()
            decision, sample = self._collect(phase, start, deadline)
            readings = self._check_observation(req, sample)
            if readings is None:
                # A refused reply still has the exact public schema. The gate
                # checks the paging baseline even for non-allow decisions.
                swapouts, pageouts = self._paging or (0, 0)
                readings = dict.fromkeys(wire.BOOLEAN_FIELDS, False) | dict.fromkeys(wire.NUMBER_FIELDS, 0)
                readings.update(swapouts=swapouts, pageouts=pageouts)
                if decision != "cancelled":
                    decision = "denied"
            elif decision == "allow" and not self._admissible(phase, readings):
                decision = "denied"
            _remaining(deadline)
            self._record(phase, decision)
            return dict(challenge=req, decision=decision, observed_ns=start, observation=readings)
        except wire.Refused as exc:
            self._stop(exc.status)
        except Exception:
            self._stop("invalid")

    def serve_one(self, connection):
        """Do not resync, retry or reflect malformed data. The caller owns the socket."""
        try:
            _require(connection.family == socket.AF_UNIX and connection.type == socket.SOCK_STREAM)
            connection.set_inheritable(False)
            request = _receive(connection)
            reply = self.answer(request)
            frame = (json.dumps(reply, separators=(",", ":")) + "\n").encode("utf-8")
            _require(len(frame) <= wire.FRAME_LIMIT)
            connection.settimeout(_remaining(request["requested_ns"] + wire.WINDOW_NS))
            connection.sendall(frame)
        except wire.Refused as exc:
            self._stop(exc.status)
        except TimeoutError:
            self._stop("stale")
        except OSError:
            self._stop("missing")
        except (ValueError, RecursionError, OverflowError):
            self._stop("invalid")
