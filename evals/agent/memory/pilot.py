"""Offline enrollment and isolated evidence for memory decisions.

No provider, database, clock or writable checkout. The controller holds the
private manifest. Only the values returned by the selected tools go to a client.
"""
from dataclasses import dataclass
from datetime import datetime
from hashlib import sha256
from itertools import permutations
import re


SOURCES = frozenset({"correction", "inference", "live_fact", "past_work"})
POLICIES = frozenset("AEBSGI")
PILOT_SIZE = 24


def aware(instant):
    if not isinstance(instant, datetime) or instant.utcoffset() is None:
        raise ValueError("expected timestamp with time zone")
    return instant


@dataclass(frozen=True)
class Candidate:
    draw: int
    family: str
    at: datetime
    request_at: datetime
    checkout_at: datetime
    corpus_at: datetime
    request_digest: str
    commit: str
    corpus_digest: str
    rubric_digest: str
    excluded: str = ""

    def rejection(self):
        """The trusted screener supplies exclusion codes and verifies digests."""
        if self.excluded:
            return self.excluded
        digests = self.request_digest, self.corpus_digest, self.rubric_digest
        if (not self.family or not re.fullmatch(r"[0-9a-f]{40}", self.commit)
                or any(not re.fullmatch(r"[0-9a-f]{64}", d) for d in digests)):
            return "incomplete"
        if not (max(aware(self.checkout_at), aware(self.corpus_at))
                < aware(self.request_at) < aware(self.at)):
            return "future"
        return ""


@dataclass(frozen=True)
class Enrollment:
    selected: tuple[Candidate, ...]
    excluded: dict[int, str]
    reserve: tuple[int, ...]


def enroll(candidates, target=PILOT_SIZE):
    """One earliest eligible draw per independent family. Do not replace failures."""
    if type(target) is not int or target < 1:
        raise ValueError("positive target required")
    selected, excluded, reserve = [], {}, []
    seen, families = set(), set()
    for item in sorted(candidates, key=lambda candidate: candidate.draw):
        if type(item.draw) is not int or item.draw < 1 or item.draw in seen:
            raise ValueError("invalid or repeated draw")
        seen.add(item.draw)
        reason = item.rejection()
        if reason:
            excluded[item.draw] = reason
        elif item.family in families:
            excluded[item.draw] = "related"
        elif len(selected) < target:
            selected.append(item)
            families.add(item.family)
        else:
            reserve.append(item.draw)
    return Enrollment(tuple(selected), excluded, tuple(reserve))


def orders(selected, client, seed):
    """Counterbalance every order. Use one preregistered seed for both clients."""
    if client not in ("claude", "codex") or not seed:
        raise ValueError("client and nonempty seed required")
    selected = tuple(selected)
    plan = enroll(selected, target=len(selected))
    sequence = tuple("".join(p) for p in permutations("AEB" if client == "claude" else "AE"))
    if len(plan.selected) != len(selected) or len(selected) % len(sequence):
        raise ValueError("need complete blocks of distinct eligible families")

    def priority(case):
        return sha256(f"{seed}|{client}|{case.draw}".encode()).digest()

    return {case.family: sequence[i % len(sequence)]
            for i, case in enumerate(sorted(selected, key=priority))}


@dataclass(frozen=True)
class Evidence:
    key: str
    revision: str
    as_of: datetime
    source: str
    body: str


@dataclass
class _View:
    _active: dict[tuple[str, str], str]
    cue: str | None
    files: dict[str, str]

    def open(self, key, revision):
        return self._active[key, revision]

    def write(self, key, value):
        self.files[key] = value


def view(policy, at, active, *, cue=None):
    """Controller-side fake open and write. Never hand the controller to a sandbox.

    The input is the verified current, authorized revision set as of the request.
    Reject ambiguity and post-request evidence even in control arms.
    """
    if policy not in POLICIES or (policy in ("G", "I")) != (cue is not None):
        raise ValueError("unexpected policy or cue")
    by_id = {}
    aware(at)
    for item in active:
        if (not item.key or not item.revision or item.key in by_id
                or item.source not in SOURCES or aware(item.as_of) >= at):
            raise ValueError("ambiguous or out-of-window evidence")
        by_id[item.key] = item
    if cue is not None and by_id.get(cue.key) != cue:
        raise ValueError("cue must be an exact active revision")
    allowed = {}
    if policy in ("E", "B", "S"):
        allowed = {(x.key, x.revision): x.body for x in by_id.values()}
    return _View(allowed, cue.body if cue else None, {})
