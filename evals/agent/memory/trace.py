"""Content-free attribution. The producer supplies opaque, trial-local IDs only."""
from dataclasses import dataclass
import re

from .pilot import SOURCES


@dataclass(frozen=True)
class Event:
    request: str
    path: str
    stage: str
    record: str = ""
    revision: str = ""
    source: str = ""
    rank: int = 0
    clipped: bool = False
    proof: str = ""
    synthetic: bool = False


def _counts():
    return dict(requested=0, returned=0, delivered=0, opened=0, clipped=0,
                applied=0, contradicted=0, unverifiable=0)


def opaque(value):
    return isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,79}", value)


def _validate(ev):
    if not opaque(ev.request) or ev.path not in ("explicit", "automatic", "direct"):
        raise ValueError("invalid request")
    if type(ev.synthetic) is not bool or type(ev.clipped) is not bool or type(ev.rank) is not int:
        raise ValueError("invalid attribution flags")
    if ev.stage == "requested":
        if ev != Event(ev.request, ev.path, "requested", synthetic=ev.synthetic):
            raise ValueError("request carries hit fields")
        return
    if not opaque(ev.record) or not opaque(ev.revision) or ev.rank < 1 or ev.source not in SOURCES:
        raise ValueError("invalid hit")
    if ev.clipped and ev.stage != "delivered":
        raise ValueError("only visible excerpts count as clipped")
    if ev.stage in ("applied", "contradicted"):
        if not opaque(ev.proof):
            raise ValueError("blind action record required")
    elif ev.proof or ev.stage not in ("returned", "delivered", "opened"):
        raise ValueError("invalid stage or proof")


def summarize(events):
    """One attempt, canonical request IDs, ordered events. No implicit reads.

    Replay of an identical event for the same request is idempotent. An actual
    new lookup has a new ID. An item dropped by a budget has no delivery event.
    """
    paths, sources, counts = {}, {}, _counts()
    requests, hits, ranks, seen = {}, {}, {}, set()
    synthetic = {}

    def count(stage, path, source=None):
        counts[stage] += 1
        paths.setdefault(path, _counts())[stage] += 1
        if source is not None:
            sources.setdefault(source, _counts())[stage] += 1

    for ev in events:
        _validate(ev)
        if synthetic.setdefault(ev.request, ev.synthetic) != ev.synthetic:
            raise ValueError("mixed synthetic and live request")
        if ev.synthetic or ev in seen:
            continue
        seen.add(ev)
        if ev.stage == "requested":
            if ev.request in requests:
                raise ValueError("request identity changed")
            requests[ev.request] = ev.path
            count("requested", ev.path)
            continue
        if requests.get(ev.request) != ev.path:
            raise ValueError("missing or mismatched request")
        key = ev.request, ev.record
        identity = ev.revision, ev.source, ev.rank
        if ev.stage == "returned":
            if key in hits or (ev.request, ev.rank) in ranks:
                raise ValueError("ambiguous result or rank")
            ranks[ev.request, ev.rank] = ev.record
            hits[key] = dict(request=ev.request, path=ev.path, record=ev.record,
                             revision=ev.revision, source=ev.source, rank=ev.rank,
                             delivered=False, clipped=False, opened=False,
                             finding=None, proof=None)
        else:
            item = hits.get(key)
            if item is None or identity != (item["revision"], item["source"], item["rank"]):
                raise ValueError("hit does not match returned revision")
            if ev.stage == "delivered":
                if item["delivered"]:
                    raise ValueError("conflicting delivery")
                item.update(delivered=True, clipped=ev.clipped)
                if ev.clipped:
                    count("clipped", ev.path, ev.source)
            elif not item["delivered"]:
                raise ValueError("no evidence of delivery")
            elif ev.stage == "opened":
                item["opened"] = True
            elif item["finding"]:
                raise ValueError("inconsistent action evidence")
            else:
                item.update(finding=ev.stage, proof=ev.proof)
        count(ev.stage, ev.path, ev.source)
    for item in hits.values():
        if item["delivered"] and not item["finding"]:
            count("unverifiable", item["path"], item["source"])
            item["finding"] = "unverifiable"
    return dict(counts=counts, sources=sources, paths=paths, records=list(hits.values()))
