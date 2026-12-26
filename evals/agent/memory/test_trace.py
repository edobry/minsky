"""Check the boundary between candidate generation and observed agent actions."""
import unittest
from dataclasses import replace

from .trace import Event, summarize


QUERY = Event("call-1", "explicit", "requested")
HIT = Event("call-1", "explicit", "returned", "r1", "v2", "correction", 1)


def stage(hit, name, **changes):
    return replace(hit, stage=name, **changes)


class Delivery(unittest.TestCase):
    def test_clipping_and_ancestor_replay_do_not_invent_reads(self):
        second = replace(HIT, record="r2", rank=2, source="past_work")
        seen = stage(HIT, "delivered", clipped=True)
        result = summarize([QUERY, HIT, second, seen, QUERY, seen,
                            replace(QUERY, request="canary", synthetic=True)])
        self.assertEqual(result["counts"],
                         dict(requested=1, returned=2, delivered=1, clipped=1,
                              opened=0, applied=0, contradicted=0, unverifiable=1))
        self.assertEqual(result["sources"]["past_work"]["delivered"], 0)
        with self.assertRaises(ValueError):
            summarize([QUERY, HIT, second, seen, stage(second, "opened")])

    def test_opened_second_rank_correction_is_attributed_to_its_revision(self):
        second = replace(HIT, record="r2", rank=2, source="live_fact")
        events = [QUERY, HIT, second, stage(HIT, "delivered"), stage(second, "delivered"),
                  stage(second, "opened"), stage(second, "applied", proof="act-2"),
                  stage(HIT, "contradicted", proof="act-2")]
        result = summarize(events)
        self.assertEqual(result["counts"]["applied"], 1)
        self.assertEqual(result["counts"]["contradicted"], 1)
        self.assertEqual(result["counts"]["unverifiable"], 0)
        self.assertEqual(result["sources"]["live_fact"]["opened"], 1)
        self.assertEqual(result["records"][1]["revision"], "v2")
        self.assertEqual(result["records"][1]["rank"], 2)
        self.assertEqual(result["records"][1]["finding"], "applied")

    def test_identical_content_from_two_independent_calls_counts_twice(self):
        events = [QUERY, HIT, stage(HIT, "delivered")]
        other = [replace(ev, request="call-2", path="automatic") for ev in events]
        result = summarize(events + other)
        self.assertEqual(result["counts"]["delivered"], 2)
        self.assertEqual(result["counts"]["unverifiable"], 2)
        self.assertEqual(result["paths"]["automatic"]["requested"], 1)
        self.assertEqual(result["paths"]["explicit"]["requested"], 1)

    def test_rejects_conflicting_identity_unobserved_actions_and_raw_text(self):
        delivered = stage(HIT, "delivered")
        for bad in [replace(HIT, rank=3), replace(HIT, source="inference"),
                    replace(delivered, revision="v3"), replace(HIT, path="automatic"),
                    stage(HIT, "applied"), replace(delivered, clipped=True),
                    replace(HIT, record="raw prompt or body"), replace(HIT, rank=True),
                    replace(HIT, proof="not-applicable")]:
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                summarize([QUERY, HIT, delivered, bad])
        with self.assertRaises(ValueError):
            summarize([QUERY, HIT, delivered, stage(HIT, "applied", proof="act"),
                       stage(HIT, "contradicted", proof="act")])
        with self.assertRaises(ValueError):
            summarize([replace(QUERY, synthetic=True), HIT])
        with self.assertRaises(ValueError):
            summarize([HIT])

    def test_empty_success_and_direct_evidence_remain_distinct(self):
        self.assertEqual(summarize([QUERY])["counts"]["returned"], 0)
        events = [replace(e, path="direct") for e in (QUERY, HIT, stage(HIT, "delivered"))]
        self.assertEqual(summarize(events)["paths"]["direct"]["delivered"], 1)

    def test_never_mixes_live_events_with_a_probe_using_the_same_request(self):
        for events in ([QUERY, replace(HIT, synthetic=True)],
                       [replace(QUERY, synthetic=True), QUERY, HIT]):
            with self.subTest(events=events), self.assertRaises(ValueError):
                summarize(events)
