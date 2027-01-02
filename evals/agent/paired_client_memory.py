"""Per-call read permissions for the scripted paired probe.

The trusted controller supplies a locked assignment and an already ranked page
from its verified, current, authorized revision set. Never search today's store
or pass the corpus, scoring labels or the manifest to the client.
"""
from dataclasses import dataclass
from datetime import datetime
from hashlib import sha256
import json
from uuid import UUID

from memory.pilot import Evidence, view
from memory.run import assign
from paired_client_boundary import Invalid, require


SEARCH, GET = READ_TOOLS = ("memory_search", "memory_get")


def schemas():
    def tool(name, description, **fields):
        return dict(name=name, description=description, inputSchema=dict(
            type="object", properties={k: {"type": v} for k, v in fields.items()},
            required=list(fields), additionalProperties=False))
    return [
        tool(SEARCH, "Search the assigned memory snapshot.", query="string", limit="integer"),
        tool(GET, "Read a memory returned by this search.", id="string"),
    ]


@dataclass(frozen=True, repr=False)
class RankedHit:
    key: str
    revision: str
    score: float
    description: str
    outcome: str | None = None
    note: str | None = None

    def result(self, body):
        row = dict(record=dict(id=self.key, description=self.description, content=body),
                   score=self.score)
        if self.outcome is not None:
            row["staleness"] = dict(outcome=self.outcome)
            if self.note is not None:
                row["staleness"]["note"] = self.note
        return row


@dataclass(frozen=True, repr=False)
class FrozenPage:
    family: str
    corpus_digest: str
    query: str
    limit: int
    active: tuple[Evidence, ...]
    hits: tuple[RankedHit, ...]
    issue: str | None = None


@dataclass(frozen=True, repr=False)
class MemoryTrial:
    raw: str
    digest: str
    family: str
    provider: str
    position: int  # One-based, as in the frozen schedule.
    page: FrozenPage | None


@dataclass(frozen=True, repr=False)
class _Reads:
    # Pass the registry with the bound page. The container bundle has no memory pilot or store.
    tools = READ_TOOLS
    search_name = SEARCH
    schemas = staticmethod(schemas)

    query: str
    limit: int
    ranked: tuple[tuple[RankedHit, str], ...]
    issue: str | None

    def steps(self, prefix):
        second = self.ranked[1][0]
        return [(prefix + SEARCH, dict(query=self.query, limit=self.limit)),
                (prefix + GET, dict(id=second.key))]

    def search(self):
        # Project only the probe's read fields. Use the same revision for both
        # paths and retain partial-page warnings without inventing a success flag.
        results = [hit.result(body) for hit, body in self.ranked]
        page = dict(results=results, backend="embeddings", degraded=False)
        if self.issue:
            page["issue"] = self.issue
        return page

    def call(self, name, args, returned):
        require(type(args) is dict, "invalid memory arguments")
        if name == SEARCH:
            require(type(args.get("limit")) is int
                    and args == dict(query=self.query, limit=self.limit), "unassigned memory query")
            return self.search()
        require(name == GET and returned and set(args) == {"id"} and type(args["id"]) is str,
                "unavailable memory detail")
        for hit, body in self.ranked:
            if hit.key == args["id"]:
                return self._detail(hit.result(body))
        raise Invalid("unknown memory detail")

    @staticmethod
    def _detail(row):
        if "staleness" in row:
            return dict(row["record"], staleness=row["staleness"])
        return row["record"]

    def verify(self, outputs):
        def unambiguous(pairs):
            data = dict(pairs)
            require(len(data) == len(pairs), "ambiguous model-visible memory fields")
            return data

        expected = self.search()
        try:
            actual = [json.loads(text, object_pairs_hook=unambiguous) for text in outputs]
            require(json.dumps(actual, sort_keys=True, allow_nan=False) == json.dumps(
                [expected, self._detail(expected["results"][1])], sort_keys=True),
                "wrong model-visible memory reads")
        except (TypeError, ValueError):
            raise Invalid("invalid model-visible memory reads") from None


def _text(value):
    return type(value) is str and value.strip()


def _bind(trial, provider, prompt):
    schedule = assign(trial.raw)
    require(trial.digest == schedule["digest"] and provider == trial.provider,
            "memory assignment mismatch")
    order = schedule["orders"][provider][trial.family]
    require(type(trial.position) is int and 1 <= trial.position <= len(order),
            "invalid memory position")
    policy = order[trial.position - 1]
    case = next(r for r in json.loads(trial.raw)["inputs"] if r["family"] == trial.family)
    require(sha256(prompt.encode()).hexdigest() == case["request_digest"], "wrong memory task")
    page = trial.page
    if policy == "A":
        require(page is None, "control included a memory source")
        return None
    require(policy in ("E", "B") and isinstance(page, FrozenPage)
            and page.family == trial.family and page.corpus_digest == case["corpus_digest"],
            "missing or mismatched memory source")
    require(type(page.active) is tuple and type(page.hits) is tuple
            and _text(page.query) and type(page.limit) is int and 2 <= len(page.hits) <= page.limit
            and page.issue in (None, "index-gap", "candidate-limit", "eligibility-changed"),
            "invalid memory search page")
    snapshot = datetime.fromisoformat(case["corpus_at"])
    allowed = view(policy, datetime.fromisoformat(case["request_at"]), page.active)
    require(all(item.as_of <= snapshot for item in page.active), "memory newer than snapshot")
    ranked, seen = [], set()
    previous = 1
    for hit in page.hits:
        require(isinstance(hit, RankedHit) and type(hit.score) in (int, float)
                and 0 <= hit.score <= previous and _text(hit.description)
                and hit.outcome in (None, "current", "stale", "unresolved")
                and (hit.note is None or hit.outcome == "stale" and _text(hit.note))
                and _text(hit.revision) and str(UUID(hit.key)) == hit.key and hit.key not in seen,
                "invalid ranked memory")
        body = allowed.open(hit.key, hit.revision)
        require(_text(body), "invalid memory record")
        ranked.append((hit, body))
        seen.add(hit.key)
        previous = hit.score
    return _Reads(page.query, page.limit, tuple(ranked), page.issue)


def bind(trial, *, provider, arm, prompt, exact_task):
    """Resolve policy from the pinned schedule, never from a client request."""
    if trial is None:
        return None
    require(isinstance(trial, MemoryTrial) and arm == "minsky" and exact_task is True,
            "memory requires a Minsky probe with exact task text")
    try:
        return _bind(trial, provider, prompt)
    except (AttributeError, KeyError, StopIteration, TypeError, ValueError):
        # Missing revisions, malformed manifests and untrusted argument values
        # must not become part of retained evidence.
        raise Invalid("invalid memory assignment or revision") from None
