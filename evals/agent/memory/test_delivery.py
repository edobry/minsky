"""Disconfirming controls for agent-chosen reads. Every record, query and receipt is invented."""
import copy
import hashlib
import json
import threading
import traceback
import unittest
from dataclasses import asdict, replace
from datetime import UTC, datetime, timedelta

from .delivery import Attempt, Hit, Page, Receipt, Reference, Refused, Source, Trial, fingerprint
from .pilot import Evidence
from .run import assign
from .trace import summarize


REQUEST_AT = datetime(2026, 12, 25, 16, 59, tzinfo=UTC)
CORPUS_AT = datetime(2026, 12, 25, 15, 45, tzinfo=UTC)
PROMPT = "PRIVATE-PROMPT choose the deployment command"
FIRST, SECOND, THIRD = "SOURCE-ID-1", "SOURCE-ID-2", "SOURCE-ID-3"
ACTIVE = (
    Evidence(FIRST, "PRIVATE-REV-1", CORPUS_AT, "past_work", "PRIVATE-BODY old handoff"),
    Evidence(SECOND, "PRIVATE-REV-2", CORPUS_AT, "correction", "PRIVATE-BODY use the new command"),
    Evidence(THIRD, "PRIVATE-REV-3", CORPUS_AT, "live_fact", "PRIVATE-BODY region moved"),
)
# These full-text search fixtures explicitly return their bodies. A summary-only
# reader leaves content out. The controller cannot infer it from the frozen set.
HITS = tuple(Hit(item.key, item.revision, score, "PRIVATE-DESCRIPTION " + item.source,
                 content=item.body)
             for item, score in zip(ACTIVE, (.9, .7, .7)))
RAW = json.dumps({
    "target": 24, "order_seed": "frozen", "private_comment": "PRIVATE-MANIFEST",
    "inputs": [dict(family=f"F{i}", draw=i, at="2026-12-25T17:00:00Z",
                    request_at="2026-12-25T16:59:00Z", checkout_at="2026-12-24T00:00:00Z",
                    corpus_at="2026-12-25T15:45:00Z", commit="b" * 40,
                    request_digest=hashlib.sha256(PROMPT.encode()).hexdigest(),
                    corpus_digest="c" * 64, rubric_digest="d" * 64) for i in range(1, 25)]})
PLAN = assign(RAW)
PRIVATE = ("PRIVATE", "SOURCE-ID", "c" * 64, PLAN["digest"], "attempt-", "search-v1", "F1", "F2")


class Reader:
    """An invented frozen ranking. It records what the agent really asked."""

    def __init__(self, family):
        self.page = Page(family, "c" * 64, "search-v1", "", 0, HITS)
        self.calls = []
        self.before_return = lambda: None

    def __call__(self, query, limit):
        self.calls.append((query, limit))
        self.before_return()
        page = self.page
        if type(page) is Page and page.query == "":
            hits = page.hits[:limit] if type(page.hits) is tuple else page.hits
            page = replace(page, query=query, limit=limit, hits=hits)
        return page


def enrollment(policy="E", provider="claude", *, order=None, attempt="attempt-1"):
    order = order or next(o for o in PLAN["orders"][provider].values() if policy in o)
    family = next(f for f, o in PLAN["orders"][provider].items() if o == order)
    position = order.index(policy) + 1
    reader = Reader(family)
    source = None if policy == "A" else Source(
        family, "c" * 64, CORPUS_AT, "search-v1", ACTIVE, reader)
    trial = Trial(RAW, provider, family, position, policy, PROMPT, attempt, source)
    reference = Reference(PLAN["digest"], provider, family, position, policy,
                          hashlib.sha256(PROMPT.encode()).hexdigest(), REQUEST_AT,
                          "c" * 64, CORPUS_AT, attempt, "search-v1", fingerprint(ACTIVE), 5)
    return trial, reference, reader


def started(policy="E", provider="claude", **options):
    trial, reference, reader = enrollment(policy, provider, **options)
    return Attempt(trial, reference), reader


def seen(returned, visible=None, attempt="attempt-1"):
    return Receipt(attempt, returned.request, returned.payload if visible is None else visible)


def stages(attempt):
    return [(ev.stage, ev.rank) for ev in attempt.evidence()["events"]]


class Case(unittest.TestCase):
    def refused(self, code, call, *args):
        with self.assertRaises(Refused) as caught:
            call(*args)
        self.assertEqual(str(caught.exception), code)
        return caught.exception


class Binding(Case):
    def test_every_client_order_grants_only_its_assigned_paths(self):
        for provider, schedule in PLAN["orders"].items():
            for order in set(schedule.values()):
                for policy in order:
                    with self.subTest(provider=provider, order=order, policy=policy):
                        attempt, reader = started(policy, provider, order=order)
                        if policy == "A":
                            self.refused("memory-off", attempt.search, "q", 1)
                            self.refused("memory-off", attempt.automatic, "q", 1)
                            self.refused("memory-off", attempt.detail, FIRST)
                            self.assertEqual(attempt.evidence()["events"], ())
                            continue
                        attempt.search("q", 1)
                        if policy == "B":
                            attempt.automatic("prompt", 2)
                            self.assertEqual([ev.path for ev in attempt.evidence()["events"]
                                              if ev.stage == "requested"],
                                             ["explicit", "automatic"])
                        else:
                            self.refused("automatic-off", attempt.automatic, "q", 1)
                            self.assertEqual(reader.calls, [("q", 1)])

    def test_choosing_no_memory_is_a_valid_attempt(self):
        attempt, reader = started("B")
        attempt.close()
        self.assertEqual(attempt.evidence(), dict(synthetic=True, state="closed", lookups=(),
                                                  details=(), refusals={}, events=()))
        self.assertEqual(reader.calls, [])

    def test_one_altered_registration_field_refuses_the_whole_attempt(self):
        trial, reference, reader = enrollment("E")
        Attempt(trial, reference)
        other = "F2" if trial.family == "F1" else "F1"
        moved = trial.position % 3 + 1
        later = CORPUS_AT + timedelta(seconds=1)
        trials = [dict(raw=RAW + "\n"), dict(provider="codex"), dict(family=other),
                  dict(position=moved), dict(position=True), dict(position=0), dict(policy="B"),
                  dict(prompt=PROMPT + " "), dict(attempt="attempt-2"), dict(attempt="two words"),
                  dict(source=None), dict(raw="PRIVATE not json")]
        references = [dict(digest="e" * 64), dict(provider="codex"), dict(family=other),
                      dict(position=moved), dict(policy="A"), dict(request_digest="e" * 64),
                      dict(request_at=later), dict(corpus_digest="e" * 64), dict(corpus_at=later),
                      dict(attempt="attempt-2"), dict(search_revision="search-v2"),
                      dict(members="e" * 64), dict(limit=0), dict(limit=True)]
        sources = [dict(family=other), dict(corpus_digest="e" * 64), dict(corpus_at=later),
                   dict(search_revision="search-v2"), dict(active=ACTIVE[:2]), dict(read=None),
                   dict(active=(replace(ACTIVE[0], body="PRIVATE changed"), *ACTIVE[1:]))]
        bad = [(replace(trial, **c), reference) for c in trials]
        bad += [(trial, replace(reference, **c)) for c in references]
        bad += [(replace(trial, source=replace(trial.source, **c)), reference) for c in sources]
        # Consistently altering both sides still cannot leave the frozen schedule.
        bad += [(replace(trial, **c), replace(reference, **c))
                for c in (dict(position=moved), dict(policy="B"))]
        bad += [(None, reference), (trial, None)]
        for index, pair in enumerate(bad):
            with self.subTest(index=index):
                self.refused("unbound", Attempt, *pair)
        self.assertEqual(reader.calls, [])

    def test_corpus_records_after_the_cut_or_repeated_never_bind(self):
        trial, reference, _ = enrollment()
        for active in ((replace(ACTIVE[0], as_of=REQUEST_AT), *ACTIVE[1:]),
                       (replace(ACTIVE[0], as_of=CORPUS_AT + timedelta(seconds=1)), *ACTIVE[1:]),
                       (*ACTIVE, replace(ACTIVE[0], revision="PRIVATE-OLD"))):
            with self.subTest(active=len(active)):
                self.refused("unbound", Attempt,
                             replace(trial, source=replace(trial.source, active=active)),
                             replace(reference, members=fingerprint(active)))

    def test_control_refuses_a_supplied_source(self):
        trial, reference, _ = enrollment("A")
        source = enrollment("E")[0].source
        self.refused("unbound", Attempt,
                     replace(trial, source=replace(source, family=trial.family)), reference)


class AgentChoices(Case):
    def test_empty_search_then_a_different_query_with_one_hit(self):
        attempt, reader = started()
        full = reader.page
        reader.page = replace(full, hits=(), issue="index-gap")
        empty = attempt.search("  exact First? ", 5)
        self.assertEqual(empty.payload, dict(results=[], backend="embeddings", degraded=False,
                                             issue="index-gap"))
        reader.page = replace(full, hits=HITS[1:2])
        single = attempt.search("second", 1)
        self.assertEqual([r["record"]["id"] for r in single.payload["results"]], [SECOND])
        self.assertNotIn("issue", single.payload)
        self.assertEqual(reader.calls, [("  exact First? ", 5), ("second", 1)])
        self.assertEqual(stages(attempt), [("requested", 0), ("requested", 0), ("returned", 1)])
        attempt.acknowledge(seen(empty))
        first, second = attempt.evidence()["lookups"]
        self.assertEqual((first["status"], first["issue"], first["visibility"]),
                         ("empty", "index-gap", "full"))
        self.assertEqual((second["status"], second["visibility"]), ("returned", "missing"))

    def test_null_results_failure_and_empty_page_stay_distinct(self):
        attempt, reader = started()
        reader.page = replace(reader.page, hits=None, backend="none", degraded=True,
                              issue="storage-unavailable")
        self.assertIsNone(attempt.search("q", 1).payload["results"])
        reader.page = replace(reader.page, hits=())
        attempt.search("q", 1)
        reader.before_return = lambda: 1 / 0
        self.refused("reader-failed", attempt.search, "q", 1)
        self.assertEqual([row["status"] for row in attempt.evidence()["lookups"]],
                         ["null", "empty", "failed"])

    def test_reader_order_ties_null_fields_and_stale_notes_are_unchanged(self):
        attempt, reader = started()
        hits = (replace(HITS[2], score=.1, outcome="stale", note="PRIVATE-NOTE"),
                replace(HITS[0], score=None, description=None), replace(HITS[1], score=1))
        reader.page = replace(reader.page, hits=hits)
        rows = attempt.search("q", 5).payload["results"]
        self.assertEqual([(r["record"]["id"], r["score"]) for r in rows],
                         [(THIRD, .1), (FIRST, None), (SECOND, 1)])
        self.assertEqual(rows[0]["staleness"], dict(outcome="stale", note="PRIVATE-NOTE"))
        self.assertIsNone(rows[1]["record"]["description"])
        self.assertNotIn("staleness", rows[1])

    def test_repeating_a_query_is_a_new_lookup_of_the_same_record(self):
        attempt, reader = started()
        pages = [attempt.search("same", 1) for _ in range(2)]
        self.assertNotEqual(pages[0].request, pages[1].request)
        self.assertEqual(reader.calls, [("same", 1)] * 2)
        returned = [ev for ev in attempt.evidence()["events"] if ev.stage == "returned"]
        self.assertEqual(returned[0].record, returned[1].record)
        attempt.acknowledge(seen(pages[1]))
        self.assertEqual([r["visibility"] for r in attempt.evidence()["lookups"]],
                         ["missing", "full"])

    def test_malformed_requests_never_reach_the_reader(self):
        attempt, reader = started()
        for args in (("", 1), (" ", 1), (None, 1), ("q", 0), ("q", 6), ("q", True), ("q", 1.0)):
            with self.subTest(args=args):
                self.refused("malformed-request", attempt.search, *args)
        self.assertEqual((reader.calls, attempt.evidence()["events"]), ([], ()))
        self.assertEqual(attempt.evidence()["refusals"], {"malformed-request": 7})

    def test_description_only_search_cannot_expose_or_confirm_the_stored_body(self):
        # mt#6962: a description-only reader must not silently become a detail read.
        attempt, reader = started()
        reader.page = replace(reader.page, hits=(Hit(FIRST, ACTIVE[0].revision, .9, "summary"),))
        page = attempt.search("q", 1)
        record = page.payload["results"][0]["record"]
        self.assertEqual(record, {"id": FIRST, "description": "summary"})
        invented = {"results": [{"record": {"id": FIRST, "content": ACTIVE[0].body}}]}
        self.refused("receipt-mismatch", attempt.acknowledge, seen(page, invented))
        self.refused("undelivered-detail", attempt.detail, FIRST)
        attempt.acknowledge(seen(page))
        detail = attempt.detail(FIRST)
        self.assertEqual(detail.payload["content"], ACTIVE[0].body)
        self.assertNotIn("content", record)
        self.assertNotIn(("opened", 1), stages(attempt))
        attempt.acknowledge(seen(detail))
        self.assertEqual(stages(attempt)[-1], ("opened", 1))

    def test_only_the_readers_verified_excerpt_is_visible_before_detail(self):
        attempt, reader = started()
        hit = replace(HITS[0], description=None, content="old handoff")
        reader.page = replace(reader.page, hits=(hit,))
        page = attempt.search("q", 1)
        self.assertEqual(page.payload["results"][0]["record"]["content"], "old handoff")
        attempt.acknowledge(seen(page))
        self.assertEqual(attempt.detail(FIRST).payload["content"], ACTIVE[0].body)
        for invalid in (ACTIVE[1].body, "fabricated", 17):
            with self.subTest(invalid=invalid):
                reader.page = replace(reader.page, hits=(replace(hit, content=invalid),))
                self.refused("source-mismatch", attempt.search, "q", 1)

    def test_lower_ranked_detail_needs_its_own_delivery_and_visible_receipt(self):
        attempt, _ = started()
        page = attempt.search("q", 3)
        self.refused("undelivered-detail", attempt.detail, SECOND)
        only_second = dict(page.payload, results=page.payload["results"][1:2])
        attempt.acknowledge(seen(page, only_second))
        for key in (FIRST, "SOURCE-ID-9", None, []):
            self.refused("undelivered-detail", attempt.detail, key)
        detail = attempt.detail(SECOND)
        self.assertEqual(detail.payload["content"], ACTIVE[1].body)
        self.assertNotIn(("opened", 2), stages(attempt))
        self.assertEqual(attempt.evidence()["details"][0]["visibility"], "missing")
        attempt.acknowledge(seen(detail))
        self.assertEqual(stages(attempt)[-2:], [("delivered", 2), ("opened", 2)])
        self.assertEqual(attempt.evidence()["details"][0]["visibility"], "full")


class SourceChanges(Case):
    def test_mismatched_page_exposes_nothing_and_never_counts_as_returned(self):
        good = enrollment()[2].page
        for index, page in enumerate([
                replace(good, family="F99"), replace(good, corpus_digest="e" * 64),
                replace(good, search_revision="search-v2"), replace(good, query="other", limit=2),
                replace(good, query="q", limit=3), replace(good, query="q", limit=2),
                replace(good, hits=list(HITS)), replace(good, hits=HITS[:1] * 2),
                replace(good, hits=(HITS[0], replace(HITS[1], key="SOURCE-ID-9"))),
                replace(good, hits=(replace(HITS[0], revision="PRIVATE-OLD"),)),
                replace(good, hits=(replace(HITS[0], score=float("nan")),)),
                replace(good, hits=(replace(HITS[0], score=True),)),
                replace(good, hits=(replace(HITS[0], outcome="PRIVATE"),)),
                replace(good, hits=(replace(HITS[0], note="PRIVATE"),)),
                replace(good, issue="PRIVATE"), replace(good, issue=[]),
                replace(good, backend="PRIVATE"), replace(good, degraded=0), None]):
            with self.subTest(index=index):
                attempt, reader = started()
                reader.page = page
                self.refused("source-mismatch", attempt.search, "q", 2)
                self.assertEqual(stages(attempt), [("requested", 0)])
                self.assertEqual(attempt.evidence()["lookups"][0]["status"], "failed")


class Visibility(Case):
    def test_open_after_two_deliveries_does_not_guess_which_prompt_caused_it(self):
        for reverse in (False, True):
            attempt, _ = started("B")
            pages = [attempt.automatic("prompt", 1), attempt.search("choice", 1)]
            for page in pages[::-1] if reverse else pages:
                attempt.acknowledge(seen(page))
            detail = attempt.detail(FIRST)
            attempt.acknowledge(seen(detail))
            evidence = attempt.evidence()
            self.assertIsNone(evidence["details"][0]["lookup"])
            self.assertTrue(evidence["details"][0]["opened"])
            self.assertFalse(any(event.stage == "opened" for event in evidence["events"]))

    def test_blank_excerpt_cannot_unlock_detail_or_count_as_an_open(self):
        attempt, _ = started()
        page = attempt.search("q", 2)
        shown = {"results": [{"record": {"id": FIRST, "content": " "}},
                             page.payload["results"][1]]}
        attempt.acknowledge(seen(page, shown))
        self.refused("undelivered-detail", attempt.detail, FIRST)
        detail = attempt.detail(SECOND)
        attempt.acknowledge(seen(detail, {"id": SECOND, "content": " "}))
        self.assertNotIn(("opened", 2), stages(attempt))

    def test_retirement_closes_private_replay_but_keeps_content_free_counts(self):
        for method, state in (("close", "closed"), ("revoke", "revoked")):
            attempt, _ = started()
            attempt.acknowledge(seen(attempt.search("q", 1)))
            getattr(attempt, method)()
            self.refused(state, attempt.visible)
            self.assertIn(("delivered", 1), stages(attempt))

    def test_return_without_a_receipt_earns_no_delivery(self):
        attempt, _ = started()
        attempt.search("q", 3)
        self.assertEqual(stages(attempt), [("requested", 0)] + [("returned", n) for n in (1, 2, 3)])
        self.assertEqual(attempt.visible(), ())
        attempt.close()
        self.assertEqual(attempt.evidence()["lookups"][0]["visibility"], "missing")

    def test_partial_and_clipped_receipt_delivers_only_what_was_visible(self):
        attempt, reader = started()
        reader.page = replace(reader.page, issue="candidate-limit")
        page = attempt.search("q", 3)
        shown = copy.deepcopy(page.payload)
        del shown["results"][0], shown["issue"]
        shown["results"][0]["record"]["content"] = "PRIVATE-BODY use"
        del shown["results"][1]["score"]
        attempt.acknowledge(seen(page, shown))
        events = [ev for ev in attempt.evidence()["events"] if ev.stage == "delivered"]
        self.assertEqual([(ev.rank, ev.clipped) for ev in events], [(2, True), (3, False)])
        lookup = attempt.evidence()["lookups"][0]
        self.assertEqual((lookup["visibility"], lookup["issue_visible"]), ("clipped", False))
        self.assertEqual(attempt.visible()[0].payload, shown)

    def test_identifier_without_any_text_is_not_delivery(self):
        attempt, _ = started()
        page = attempt.search("q", 1)
        attempt.acknowledge(seen(page, dict(results=[dict(record=dict(id=FIRST))])))
        self.assertNotIn("delivered", [stage for stage, _ in stages(attempt)])
        self.refused("undelivered-detail", attempt.detail, FIRST)

    def test_receipt_that_differs_from_the_return_is_refused_then_correctable(self):
        attempt, _ = started()
        page = attempt.search("q", 2)

        def edited(change):
            visible = copy.deepcopy(page.payload)
            change(visible)
            return visible

        for index, visible in enumerate([
                {}, None, "PRIVATE", edited(lambda v: v["results"].reverse()),
                edited(lambda v: v["results"].append(v["results"][0])),
                edited(lambda v: v["results"][0]["record"].update(content="PRIVATE invented")),
                edited(lambda v: v["results"][0]["record"].update(id=SECOND)),
                edited(lambda v: v["results"][0]["record"].pop("id")),
                edited(lambda v: v["results"][0].update(score=.8)),
                edited(lambda v: v["results"][0].update(extra="PRIVATE")),
                edited(lambda v: v.update(degraded=0)), edited(lambda v: v.update(backend="embed")),
                edited(lambda v: v.update(results=None)), edited(lambda v: v.update(issue=None))]):
            with self.subTest(index=index):
                self.refused("receipt-mismatch", attempt.acknowledge,
                             Receipt("attempt-1", page.request, visible))
        self.assertNotIn("delivered", [stage for stage, _ in stages(attempt)])
        attempt.acknowledge(seen(page))
        self.assertEqual(stages(attempt)[-2:], [("delivered", 1), ("delivered", 2)])

    def test_duplicate_unknown_and_cross_attempt_receipts_change_nothing(self):
        attempt, _ = started()
        twin, _ = started()
        other, _ = started(attempt="attempt-2")
        page = attempt.search("q", 1)
        for peer in (twin, other):
            peer.search("q", 1)
        self.refused("foreign-receipt", other.acknowledge, seen(page))
        # The same registered name rebound later still cannot reuse a request reference.
        self.refused("unknown-receipt", twin.acknowledge, seen(page))
        self.refused("unknown-receipt", other.acknowledge, seen(page, attempt="attempt-2"))
        self.refused("unknown-receipt", attempt.acknowledge,
                     Receipt("attempt-1", [], page.payload))
        self.refused("foreign-receipt", attempt.acknowledge, None)
        for peer in (twin, other):
            self.assertEqual(peer.evidence()["lookups"][0]["visibility"], "missing")
        attempt.acknowledge(seen(page))
        before = attempt.evidence()["events"]
        self.refused("duplicate-receipt", attempt.acknowledge, seen(page))
        self.assertEqual(attempt.evidence()["events"], before)

    def test_mutating_an_exposed_page_cannot_rewrite_the_return_or_receipt(self):
        attempt, _ = started()
        page = attempt.search("q", 1)
        original = copy.deepcopy(page.payload)
        page.payload["results"][0]["record"]["content"] = "PRIVATE invented"
        self.refused("receipt-mismatch", attempt.acknowledge, seen(page))
        shown = copy.deepcopy(original)
        attempt.acknowledge(seen(page, shown))
        shown["results"].clear()
        attempt.visible()[0].payload.clear()
        self.assertEqual(attempt.visible()[0].payload, original)
        self.assertEqual(attempt.detail(FIRST).payload["content"], ACTIVE[0].body)


class Origins(Case):
    """An opening is credited only when a single earlier return could have supplied the ID."""

    ID_ONLY = {"results": [{"record": {"id": FIRST}}]}
    BLANK = {"results": [{"record": {"id": FIRST, "content": " ", "description": ""}}]}
    ABSENT = ({"results": []}, {"backend": "embeddings"})

    def openings(self, attempt):
        return [ev for ev in attempt.evidence()["events"] if ev.stage == "opened"]

    def pair(self, paths, confirmed):
        """Two returns of one record. Only the confirmed one has a receipt so far."""
        attempt, _ = started("B")
        pages = [getattr(attempt, path)("q", 1) for path in paths]
        attempt.acknowledge(seen(pages[confirmed]))
        return attempt, pages[confirmed], pages[1 - confirmed]

    def orders(self):
        for paths in (("automatic", "search"), ("search", "automatic")):
            for confirmed in (0, 1):
                yield paths, confirmed

    def test_unresolved_second_return_withholds_path_credit(self):
        for paths, confirmed in self.orders():
            for when in ("before-detail", "before-opening", "after-opening", "never"):
                for shown in (None, self.ID_ONLY, self.BLANK):
                    with self.subTest(paths=paths, confirmed=confirmed, when=when, shown=shown):
                        attempt, _, delayed = self.pair(paths, confirmed)
                        if when == "before-detail":
                            attempt.acknowledge(seen(delayed, shown))
                        detail = attempt.detail(FIRST)
                        self.assertIsNone(attempt.evidence()["details"][0]["lookup"])
                        if when == "before-opening":
                            attempt.acknowledge(seen(delayed, shown))
                        attempt.acknowledge(seen(detail))
                        self.assertEqual(self.openings(attempt), [])
                        if when == "after-opening":
                            attempt.acknowledge(seen(delayed, shown))
                        attempt.close()
                        self.assertEqual(self.openings(attempt), [])
                        row = attempt.evidence()["details"][0]
                        self.assertEqual((row["lookup"], row["opened"]), (None, True))

    def test_receipt_proving_absence_leaves_the_only_possible_origin(self):
        for paths, confirmed in self.orders():
            for when in ("before-detail", "before-opening", "after-opening"):
                for shown in self.ABSENT:
                    with self.subTest(paths=paths, confirmed=confirmed, when=when, shown=shown):
                        attempt, origin, delayed = self.pair(paths, confirmed)
                        if when == "before-detail":
                            attempt.acknowledge(seen(delayed, shown))
                        detail = attempt.detail(FIRST)
                        if when == "before-opening":
                            attempt.acknowledge(seen(delayed, shown))
                        attempt.acknowledge(seen(detail))
                        if when == "after-opening":
                            self.assertEqual(self.openings(attempt), [])
                            attempt.acknowledge(seen(delayed, shown))
                        self.assertEqual([ev.request for ev in self.openings(attempt)],
                                         [origin.request])
                        self.assertEqual(attempt.evidence()["details"][0]["lookup"],
                                         origin.request)

    def test_every_other_return_must_be_ruled_out_before_credit(self):
        attempt, _ = started()
        pages = [attempt.search("q", 1) for _ in range(3)]
        attempt.acknowledge(seen(pages[1]))
        attempt.acknowledge(seen(attempt.detail(FIRST)))
        attempt.acknowledge(seen(pages[2], self.ABSENT[0]))
        self.assertEqual(self.openings(attempt), [])
        attempt.acknowledge(seen(pages[0], self.ABSENT[0]))
        self.assertEqual([ev.request for ev in self.openings(attempt)], [pages[1].request])

    def test_absence_cannot_credit_a_blank_or_unseen_opening(self):
        for shown in (None, {"id": FIRST, "content": " "}):
            with self.subTest(shown=shown):
                attempt, _, delayed = self.pair(("search", "search"), 0)
                detail = attempt.detail(FIRST)
                if shown:
                    attempt.acknowledge(seen(detail, shown))
                attempt.acknowledge(seen(delayed, self.ABSENT[0]))
                self.assertEqual(self.openings(attempt), [])

    def test_lookup_returning_only_after_the_detail_is_not_an_origin(self):
        for late_first in (False, True):
            with self.subTest(late_first=late_first):
                attempt, reader = started("B")
                during = []

                def overtake():
                    reader.before_return = lambda: None
                    page = attempt.search("q", 1)
                    attempt.acknowledge(seen(page))
                    during.extend((page, attempt.detail(FIRST)))

                reader.before_return = overtake
                late = attempt.automatic("prompt", 1)
                page, detail = during
                for returned in (late, detail) if late_first else (detail, late):
                    attempt.acknowledge(seen(returned))
                self.assertEqual([ev.request for ev in self.openings(attempt)], [page.request])
                self.assertEqual(attempt.evidence()["details"][0]["lookup"], page.request)

    def test_several_unconfirmed_returns_never_unlock_detail(self):
        attempt, _ = started()
        pages = [attempt.search("q", 1) for _ in range(3)]
        self.refused("undelivered-detail", attempt.detail, FIRST)
        for page, shown in zip(pages, (self.ID_ONLY, self.BLANK, self.ABSENT[0])):
            attempt.acknowledge(seen(page, shown))
            self.refused("undelivered-detail", attempt.detail, FIRST)

    def test_ending_leaves_an_unresolved_origin_unresolved(self):
        for method, state in (("close", "closed"), ("revoke", "revoked")):
            with self.subTest(state=state):
                attempt, _, delayed = self.pair(("automatic", "search"), 0)
                attempt.acknowledge(seen(attempt.detail(FIRST)))
                getattr(attempt, method)()
                before = attempt.evidence()
                self.refused(state, attempt.acknowledge, seen(delayed, self.ABSENT[0]))
                self.assertEqual(attempt.evidence(), before)
                self.assertIsNone(before["details"][0]["lookup"])

    def test_delayed_absence_yields_a_trace_the_existing_consumer_accepts(self):
        attempt, reader = started("B")
        automatic = attempt.automatic("prompt", 1)
        reader.page = replace(reader.page, hits=(HITS[1], HITS[0]))
        explicit = attempt.search("q", 2)
        attempt.acknowledge(seen(explicit))
        for _ in range(2):
            attempt.acknowledge(seen(attempt.detail(FIRST)))
        self.assertEqual(self.openings(attempt), [])
        attempt.acknowledge(seen(automatic, self.ABSENT[0]))
        events = attempt.evidence()["events"]
        self.assertEqual(sum(summarize(events)["counts"].values()), 0)
        trace = summarize([replace(ev, synthetic=False) for ev in events])
        self.assertEqual(trace["counts"], dict(requested=2, returned=3, delivered=2, opened=1,
                                               clipped=0, applied=0, contradicted=0,
                                               unverifiable=2))
        self.assertEqual([(row["request"], row["rank"]) for row in trace["records"]
                          if row["opened"]], [(explicit.request, 2)])
        self.assertEqual(trace["paths"]["automatic"]["opened"], 0)


class DetailMetadata(Case):
    STALE = replace(HITS[0], outcome="stale", note="PRIVATE-NOTE", description="PRIVATE newer")
    WARNING = dict(outcome="stale", note="PRIVATE-NOTE")

    def test_receipt_order_cannot_change_which_confirmed_row_describes_the_detail(self):
        current = replace(HITS[0], outcome="current")
        cases = (("newer warning", (HITS[0], self.STALE), self.WARNING),
                 # The source omits staleness when it has no verdict, so silence retracts nothing.
                 ("silent repeat", (self.STALE, HITS[0]), self.WARNING),
                 ("explicit verdict", (self.STALE, current), dict(outcome="current")))
        for name, hits, staleness in cases:
            for reverse in (False, True):
                with self.subTest(name=name, reverse=reverse):
                    attempt, reader = started()
                    pages = []
                    for hit in hits:
                        reader.page = replace(reader.page, hits=(hit,))
                        pages.append(attempt.search("q", 1))
                    for page in pages[::-1] if reverse else pages:
                        attempt.acknowledge(seen(page))
                    payload = attempt.detail(FIRST).payload
                    self.assertEqual(payload["staleness"], staleness)
                    self.assertEqual(payload["description"], hits[1].description)

    def test_metadata_follows_return_order_not_request_order(self):
        attempt, reader = started()
        plain, during = reader.page, []

        def overtake():
            reader.before_return = lambda: None
            reader.page = replace(plain, hits=(HITS[0],))
            during.append(attempt.search("inner", 1))
            reader.page = replace(plain, hits=(self.STALE,))

        reader.before_return = overtake
        outer = attempt.search("outer", 1)
        for page in (outer, during[0]):
            attempt.acknowledge(seen(page))
        payload = attempt.detail(FIRST).payload
        self.assertEqual((payload["staleness"], payload["description"]),
                         (self.WARNING, "PRIVATE newer"))

    def test_unconfirmed_newer_row_does_not_describe_the_detail(self):
        attempt, reader = started()
        attempt.acknowledge(seen(attempt.search("q", 1)))
        reader.page = replace(reader.page, hits=(self.STALE,))
        page = attempt.search("q", 1)
        attempt.acknowledge(seen(page, Origins.ID_ONLY))
        payload = attempt.detail(FIRST).payload
        self.assertNotIn("staleness", payload)
        self.assertEqual(payload["description"], HITS[0].description)


class Ending(Case):
    def test_ending_during_a_read_discards_it_without_affecting_another_attempt(self):
        for method, state in (("close", "closed"), ("revoke", "revoked")):
            for fails in (False, True):
                with self.subTest(state=state, fails=fails):
                    attempt, reader = started()
                    other, _ = started(attempt="attempt-2")

                    def interrupt():
                        getattr(attempt, method)()
                        if fails:
                            raise RuntimeError("PRIVATE-EXCEPTION")

                    reader.before_return = interrupt
                    self.refused(state, attempt.search, "q", 1)
                    evidence = attempt.evidence()
                    self.assertEqual(evidence["lookups"][0]["status"], "interrupted")
                    self.assertEqual(stages(attempt), [("requested", 0)])
                    self.refused(state, attempt.search, "q", 1)
                    self.refused(state, attempt.detail, FIRST)
                    self.assertEqual(attempt.evidence(), evidence)
                    self.assertEqual(len(reader.calls), 1)
                    page = other.search("q", 1)
                    other.acknowledge(seen(page, attempt="attempt-2"))
                    self.assertEqual(other.detail(FIRST).payload["content"], ACTIVE[0].body)

    def test_revocation_from_another_thread_wins_over_an_in_flight_read(self):
        attempt, reader = started()
        entered, release, results = threading.Event(), threading.Event(), []

        def wait():
            entered.set()
            release.wait(5)

        def read():
            try:
                results.append(attempt.search("q", 1))
            except Refused as error:
                results.append(str(error))

        reader.before_return = wait
        worker = threading.Thread(target=read)
        worker.start()
        self.assertTrue(entered.wait(5))
        attempt.revoke()
        release.set()
        worker.join(5)
        self.assertEqual(results, ["revoked"])

    def test_late_receipts_and_opened_details_stay_missing(self):
        attempt, _ = started()
        page = attempt.search("q", 2)
        attempt.acknowledge(seen(page))
        detail = attempt.detail(SECOND)
        late = attempt.search("again", 1)
        attempt.close()
        before = attempt.evidence()
        for returned in (detail, late):
            self.refused("closed", attempt.acknowledge, seen(returned))
        self.refused("closed", attempt.detail, SECOND)
        attempt.revoke()
        self.assertEqual(attempt.evidence(), before)
        self.assertEqual(before["details"][0]["visibility"], "missing")
        self.assertEqual(before["lookups"][1]["visibility"], "missing")


class PublicEvidence(Case):
    def test_private_values_are_absent_from_evidence_errors_and_diagnostics(self):
        attempt, reader = started("B")
        page = attempt.search("PRIVATE-QUERY", 3)
        attempt.acknowledge(seen(page))
        detail = attempt.detail(SECOND)
        receipt = seen(detail)
        attempt.acknowledge(receipt)
        errors = [self.refused("undelivered-detail", attempt.detail, "SOURCE-ID-9"),
                  self.refused("receipt-mismatch", attempt.acknowledge,
                               Receipt("attempt-1", attempt.search("PRIVATE", 1).request, "PRIVATE"))]

        def explode():
            raise RuntimeError("PRIVATE-EXCEPTION")

        reader.before_return = explode
        errors.append(self.refused("reader-failed", attempt.automatic, "PRIVATE-QUERY", 1))
        trial, reference, _ = enrollment()
        errors.append(self.refused("unbound", Attempt, replace(trial, raw="PRIVATE{"), reference))
        for error in errors:
            self.assertIsNone(error.__cause__)
            self.assertIsNone(error.__context__)
        public = [json.dumps(dict(attempt.evidence(),
                                  events=[asdict(ev) for ev in attempt.evidence()["events"]])),
                  repr(attempt.evidence())]
        public += [repr(x) for x in (attempt, page, detail, receipt, trial, reference, trial.source,
                                     reader.page, HITS[0], *attempt.visible(), *errors)]
        public += [str(error) + "".join(traceback.format_exception_only(error)) for error in errors]
        for text in public:
            for marker in PRIVATE:
                self.assertNotIn(marker, text)
        self.assertIn("PRIVATE-BODY", repr(attempt.visible()[0].payload))

    def test_events_fit_existing_attribution_but_synthetic_results_earn_nothing(self):
        attempt, _ = started("B")
        attempt.acknowledge(seen(attempt.automatic("prompt", 1)))
        page = attempt.search("q", 3)
        attempt.acknowledge(seen(page))
        for _ in range(2):
            attempt.acknowledge(seen(attempt.detail(SECOND)))
        evidence = attempt.evidence()
        self.assertTrue(evidence["synthetic"] and all(ev.synthetic for ev in evidence["events"]))
        ignored = summarize(evidence["events"])
        self.assertEqual((sum(ignored["counts"].values()), ignored["records"]), (0, []))
        # Dropping the mark is a test of sequence compatibility only.
        trace = summarize([replace(ev, synthetic=False) for ev in evidence["events"]])
        self.assertEqual(trace["counts"], dict(requested=2, returned=4, delivered=4, opened=1,
                                               clipped=0, applied=0, contradicted=0, unverifiable=4))
        self.assertEqual(trace["sources"]["correction"]["opened"], 1)
        self.assertEqual(trace["paths"]["automatic"]["opened"], 0)
        self.assertEqual(set(evidence),
                         {"synthetic", "state", "lookups", "details", "refusals", "events"})


if __name__ == "__main__":
    unittest.main()
