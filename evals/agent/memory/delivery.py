"""Bind an agent's own memory reads, and what it was shown, to one pilot attempt.

Offline and synthetic only. The trusted controller holds an Attempt, injects a frozen
reader and hands the agent nothing but payloads. A return says what the source gave.
Only a separate observer's receipt says what became visible. There is no default store,
and nothing here launches a client, scores an action or admits a study attempt.
"""
from collections import Counter
from collections.abc import Callable
from copy import deepcopy
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from hashlib import sha256
import json
from math import isfinite
from secrets import token_hex
from threading import Lock

from .pilot import Evidence, aware, view
from .run import assign
from .trace import Event, opaque


BACKENDS = ("embeddings", "lexical", "none")
ISSUES = (None, "unsupported", "source-not-found", "source-unindexed", "embedding-unavailable",
          "storage-unavailable", "candidate-limit", "index-gap", "eligibility-changed")
OUTCOMES = (None, "current", "stale", "unresolved")
CLIPPABLE = ("content", "description", "note")


class Refused(ValueError):
    """Carries a fixed code, never an argument, source value or underlying exception."""


@dataclass(frozen=True, repr=False)
class Hit:
    key: str
    revision: str
    score: float | None
    description: str | None
    outcome: str | None = None
    note: str | None = None
    # Only what search returned. None leaves the body out of this page.
    content: str | None = None


@dataclass(frozen=True, repr=False)
class Page:
    """The reader's answer, echoing the snapshot and request it answered."""
    family: str
    corpus_digest: str
    search_revision: str
    query: str
    limit: int
    hits: tuple[Hit, ...] | None
    issue: str | None = None
    backend: str = "embeddings"
    degraded: bool = False


@dataclass(frozen=True, repr=False)
class Source:
    family: str
    corpus_digest: str
    corpus_at: datetime
    search_revision: str
    active: tuple[Evidence, ...]
    read: Callable[[str, int], Page]


@dataclass(frozen=True, repr=False)
class Trial:
    """What the launcher is about to run."""
    raw: str
    provider: str
    family: str
    position: int  # One-based, as in the frozen schedule.
    policy: str
    prompt: str
    attempt: str
    source: Source | None


@dataclass(frozen=True, repr=False)
class Reference:
    """What was archived. Obtain it independently, never by copying the trial."""
    digest: str
    provider: str
    family: str
    position: int
    policy: str
    request_digest: str
    request_at: datetime
    corpus_digest: str
    corpus_at: datetime
    attempt: str
    search_revision: str
    members: str  # fingerprint() of the authorized revision set
    limit: int


@dataclass(frozen=True, repr=False)
class Returned:
    """Give only the payload to the agent and the request reference to the observer."""
    request: str
    payload: dict


@dataclass(frozen=True, repr=False)
class Receipt:
    """An observer's copy of the visible part of a payload.

    Absent keys and rows were not shown. Clipped text is a contiguous excerpt
    without any truncation marker.
    """
    attempt: str
    request: str
    visible: dict


@dataclass(repr=False)
class _Read:
    request: str
    path: str
    status: str = "pending"
    payload: dict | None = None
    visible: dict | None = None
    # A lookup's records by source ID. A receipt without a record's row removes it.
    possible: dict[str, Event] = field(default_factory=dict)
    confirmed: dict[str, dict] = field(default_factory=dict)  # Rows seen with nonblank text.
    # A detail's record, and every lookup that had returned it by then, in return order.
    key: str = ""
    earlier: tuple["_Read", ...] = ()
    credited: bool = False

    def visibility(self):
        if self.visible is None:
            return "missing"
        return "full" if self.visible == self.payload else "clipped"

    def origins(self):
        """Lookups that could have supplied this detail's ID. A missing receipt rules out none."""
        return [read.possible[self.key] for read in self.earlier if self.key in read.possible]

    def opened(self):
        return None if self.visible is None else _text(self.visible.get("content"))


def fingerprint(active):
    """Digest of exact membership, revisions, times, sources and bodies."""
    rows = sorted([e.key, e.revision, aware(e.as_of).astimezone(UTC).isoformat(), e.source, e.body]
                  for e in active)
    return sha256(json.dumps(rows).encode()).hexdigest()


def _text(value):
    return type(value) is str and bool(value.strip())


def _same(*pairs):
    return all(type(left) is type(right) and left == right for left, right in pairs)


def _require(condition):
    if not condition:
        raise ValueError


def _bind(trial, reference):
    """Return the assigned policy and exact current records, or raise."""
    _require(type(trial) is Trial and type(reference) is Reference)
    schedule = assign(trial.raw)
    _require(_same(*((getattr(trial, name), getattr(reference, name))
                     for name in ("provider", "family", "position", "policy", "attempt")),
                   (schedule["digest"], reference.digest)))
    order = schedule["orders"][trial.provider][trial.family]
    _require(type(trial.position) is int and 1 <= trial.position <= len(order)
             and order[trial.position - 1] == trial.policy and opaque(trial.attempt))
    case = next(r for r in json.loads(trial.raw)["inputs"] if r["family"] == trial.family)
    request_at = datetime.fromisoformat(case["request_at"])
    corpus_at = datetime.fromisoformat(case["corpus_at"])
    _require(_same((sha256(trial.prompt.encode()).hexdigest(), case["request_digest"]),
                   (reference.request_digest, case["request_digest"]),
                   (reference.corpus_digest, case["corpus_digest"]),
                   (aware(reference.request_at), request_at),
                   (aware(reference.corpus_at), corpus_at)))
    source = trial.source
    if trial.policy == "A":
        _require(source is None)
        return {}
    _require(type(source) is Source and callable(source.read) and _text(source.search_revision)
             and type(source.active) is tuple and type(reference.limit) is int
             and reference.limit > 0)
    _require(_same((source.family, trial.family), (source.corpus_digest, case["corpus_digest"]),
                   (aware(source.corpus_at), corpus_at),
                   (source.search_revision, reference.search_revision)))
    for item in source.active:
        _require(type(item) is Evidence and _text(item.key) and _text(item.revision)
                 and _text(item.body) and aware(item.as_of) <= corpus_at)
    view(trial.policy, request_at, source.active)  # Rejects ambiguity and later evidence.
    _require(fingerprint(source.active) == reference.members)
    return {item.key: item for item in source.active}


def _row(hit):
    record = dict(id=hit.key, description=hit.description)
    if hit.content is not None:
        record["content"] = hit.content
    row = dict(record=record, score=hit.score)
    if hit.outcome is not None:
        row["staleness"] = dict(outcome=hit.outcome)
        if hit.note is not None:
            row["staleness"]["note"] = hit.note
    return row


def _within(returned, shown, field=""):
    """Whether shown is a faithful, possibly partial copy of returned."""
    if type(returned) is not type(shown):
        return False
    if type(shown) is dict:
        return all(key in returned and _within(returned[key], value, key)
                   for key, value in shown.items())
    if type(shown) is list:
        # Consuming one iterator keeps the source order and rejects repeated rows.
        rows = iter(returned)
        return all("id" in item["record"] and any(_within(row, item) for row in rows)
                   for item in shown)
    return returned == shown or (field in CLIPPABLE and type(shown) is str and shown in returned)


def _clipped(row, shown):
    # A renderer may omit the score. Losing text or a staleness warning is clipping.
    return any(shown.get(name) != row.get(name) for name in ("record", "staleness"))


class Attempt:
    """One prebound attempt. Construction is binding, so an unbound reader cannot exist."""

    def __init__(self, trial, reference):
        active = None
        try:
            active = _bind(trial, reference)
        except Exception:
            pass  # Raise below, outside the handler, so no private context is retained.
        if active is None:
            raise Refused("unbound")
        self._trial, self._limit, self._active = trial, reference.limit, active
        self._lock = Lock()
        self._state = "open"
        self._nonce = token_hex(8)  # A rebound attempt never reuses a request reference.
        self._reads = {}
        self._details = {}
        self._records = {}
        self._returned = []  # Lookups in the order the source answered.
        self._events = []
        self._refusals = Counter()

    def search(self, query, limit):
        """An explicit request, exactly as the agent wrote it."""
        return self._read("explicit", query, limit)

    def automatic(self, query, limit):
        """The hook's own request. Only the assigned Claude B position has one."""
        return self._read("automatic", query, limit)

    def detail(self, key):
        """Read any record already delivered here, whatever its rank."""
        with self._lock:
            self._check_access()
            rows = ([read.confirmed[key] for read in self._returned if key in read.confirmed]
                    if type(key) is str else [])
            if not rows:
                self._refuse("undelivered-detail")
            payload = deepcopy(rows[-1]["record"])
            payload["content"] = self._active[key].body
            # The source omits staleness when it has no verdict. That retracts no earlier warning.
            verdicts = [row["staleness"] for row in rows if "staleness" in row]
            if verdicts:
                payload["staleness"] = deepcopy(verdicts[-1])
            read = _Read(f"{self._nonce}.d{len(self._details) + 1}", "detail", "returned", payload,
                         key=key, earlier=tuple(r for r in self._returned if key in r.possible))
            self._details[read.request] = read
            return Returned(read.request, deepcopy(payload))

    def acknowledge(self, receipt):
        """Record what an independent observer saw. One valid receipt per return."""
        with self._lock:
            self._check_open()
            if type(receipt) is not Receipt or not _same((receipt.attempt, self._trial.attempt)):
                self._refuse("foreign-receipt")
            key = receipt.request if type(receipt.request) is str else ""
            read = self._reads.get(key) or self._details.get(key)
            if read is None or read.payload is None:
                self._refuse("unknown-receipt")
            if read.visible is not None:
                self._refuse("duplicate-receipt")
            is_detail = key in self._details
            visible = None
            try:
                shown = deepcopy(receipt.visible)
                if shown and _within(read.payload, shown) and (not is_detail or "id" in shown):
                    visible = shown
            except Exception:
                pass  # Refused below. The receipt's content must not reach the error.
            if visible is None:
                self._refuse("receipt-mismatch")
            read.visible = visible
            if is_detail:
                self._credit(read)
                return
            shown = {row["record"]["id"]: row for row in visible.get("results") or ()}
            for row in read.payload["results"] or ():
                key = row["record"]["id"]
                item = shown.get(key)
                if item is None:
                    del read.possible[key]
                elif any(_text(item["record"].get(k)) for k in ("content", "description")):
                    self._events.append(replace(read.possible[key], stage="delivered",
                                                clipped=_clipped(row, item)))
                    read.confirmed[key] = row
            for detail in self._details.values():
                self._credit(detail)  # Proven absence may leave an earlier opening one origin.

    def close(self):
        self._end("closed")

    def revoke(self):
        self._end("revoked")

    def visible(self):
        """Private observed values. Keep them apart from evidence."""
        with self._lock:
            self._check_open()
            return tuple(Returned(read.request, deepcopy(read.visible))
                         for read in (*self._reads.values(), *self._details.values())
                         if read.visible is not None)

    def evidence(self):
        """Content-free observations. A missing receipt stays missing."""
        with self._lock:
            lookups = tuple(dict(request=read.request, path=read.path, status=read.status,
                                 issue=(read.payload or {}).get("issue"),
                                 issue_visible=(None if read.visible is None
                                                or "issue" not in read.payload
                                                else "issue" in read.visible),
                                 visibility=read.visibility()) for read in self._reads.values())
            details = tuple(dict(request=read.request,
                                 lookup=origins[0].request if len(origins) == 1 else None,
                                 opened=read.opened(),
                                 record=origins[0].record, revision=origins[0].revision,
                                 visibility=read.visibility())
                            for read in self._details.values() for origins in (read.origins(),))
            return dict(synthetic=True, state=self._state, lookups=lookups, details=details,
                        refusals=dict(self._refusals), events=tuple(self._events))

    def _read(self, path, query, limit):
        with self._lock:
            self._check_access()
            if path == "automatic" and (self._trial.provider, self._trial.policy) != ("claude", "B"):
                self._refuse("automatic-off")
            if not _text(query) or type(limit) is not int or not 1 <= limit <= self._limit:
                self._refuse("malformed-request")
            read = _Read(f"{self._nonce}.q{len(self._reads) + 1}", path)
            self._reads[read.request] = read
            self._events.append(Event(read.request, path, "requested", synthetic=True))
        # Never hold the lock here. Revocation has to be able to overtake the reader.
        failure, page, payload = "reader-failed", None, None
        try:
            page = self._trial.source.read(query, limit)
            failure = "source-mismatch"
            payload = self._admit(page, query, limit)
        except Exception:
            pass  # Refused below, outside the handler, without the reader's exception.
        with self._lock:
            self._check_open()
            if payload is None:
                read.status = "failed"
                self._refuse(failure)
            rows = payload["results"]
            read.status = "null" if rows is None else "returned" if rows else "empty"
            read.payload = payload
            read.possible = {row["record"]["id"]: self._event(read, row["record"]["id"], rank)
                             for rank, row in enumerate(rows or (), 1)}
            self._events.extend(read.possible.values())
            self._returned.append(read)
            return Returned(read.request, deepcopy(payload))

    def _admit(self, page, query, limit):
        """Validate the whole page before any of it can be exposed."""
        source = self._trial.source
        _require(type(page) is Page and _same(
            (page.family, source.family), (page.corpus_digest, source.corpus_digest),
            (page.search_revision, source.search_revision), (page.query, query),
            (page.limit, limit)))
        _require(page.issue in ISSUES and page.backend in BACKENDS and type(page.degraded) is bool)
        rows = None
        if page.hits is not None:
            _require(type(page.hits) is tuple and len(page.hits) <= limit)
            rows, seen = [], set()
            for hit in page.hits:
                _require(type(hit) is Hit and hit.key not in seen
                         and _same((hit.revision, self._active[hit.key].revision))
                         and (hit.score is None
                              or type(hit.score) in (int, float) and isfinite(hit.score))
                         and (hit.description is None or type(hit.description) is str)
                         and (hit.content is None or (type(hit.content) is str
                              and hit.content in self._active[hit.key].body))
                         and hit.outcome in OUTCOMES
                         and (hit.note is None or hit.outcome is not None and _text(hit.note)))
                seen.add(hit.key)
                rows.append(_row(hit))
        payload = dict(results=rows, backend=page.backend, degraded=page.degraded)
        if page.issue is not None:
            payload["issue"] = page.issue
        return payload

    def _credit(self, detail):
        """Credit an observed opening once, and only to its sole possible origin.

        The confirmed return that unlocked the detail always remains possible, so a
        sole origin has its delivery event already.
        """
        origins = detail.origins()
        if detail.opened() and not detail.credited and len(origins) == 1:
            detail.credited = True
            self._events.append(replace(origins[0], stage="opened"))

    def _event(self, read, key, rank):
        number = self._records.setdefault(key, len(self._records) + 1)
        return Event(read.request, read.path, "returned", f"r{number}", f"v{number}",
                     self._active[key].source, rank, synthetic=True)

    def _end(self, state):
        with self._lock:
            if self._state != "open":
                return
            self._state = state
            for read in self._reads.values():
                if read.status == "pending":
                    read.status = "interrupted"

    def _check_open(self):
        if self._state != "open":
            raise Refused(self._state)

    def _check_access(self):
        self._check_open()
        if self._trial.policy not in ("E", "B"):
            self._refuse("memory-off")

    def _refuse(self, code):
        self._refusals[code] += 1
        raise Refused(code)
