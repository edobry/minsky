"""Synthetic inventory and load failures. No image engine is started."""
from copy import deepcopy
from pathlib import Path
import io
import json
import tempfile
import unittest
from types import SimpleNamespace

from agent import blind_replay as replay, paired_image as images
from agent.paired_supervisor import Refused

OLD = "sha256:" + "1" * 64
NEW = "sha256:" + "2" * 64
LAYER = "sha256:" + "3" * 64
TAG = "mt5653-0123456789abcdef:probe"
LAYERS = (LAYER,)
BASE = (("kept:v1",), (), "amd64", LAYERS, ())
EXACT = ((TAG,), (), "amd64", LAYERS, ())
SPEC = dict(id=NEW, tag=TAG, repo="test@sha256:" + "4" * 64, manifest="sha256:" + "4" * 64)


class ProjectedLoader(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self.container = "e" * 64

    def docker(self, *args):
        self.calls.append(args)
        if args[:1] == ("info",):
            return "fixture\n"
        if args[:2] == ("image", "ls"):
            return OLD + "\n" + OLD + "\n"
        if args[0] == "ps":
            return self.container + "\n"
        if args[:2] == ("container", "inspect"):
            self.assertEqual(args[2:], ("--format", "{{.Id}} {{.Image}}", self.container))
            return self.container + " " + OLD + "\n"
        if args[:2] == ("image", "inspect"):
            self.assertEqual(args[2], "--format")
            self.assertNotIn("Config", args[3])
            self.assertEqual(args[4:], (OLD,))
            return "\t".join(map(json.dumps, [OLD, ["kept:v1"], None, "amd64", LAYERS])) + "\n"
        if args[:2] == ("image", "rm"):
            self.assertEqual(args, ("image", "rm", "--no-prune", TAG))
            return ""
        self.fail("unexpected invocation")

    def test_only_the_guarded_adapter_is_bound_and_cache_is_never_purged(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            (root / "cache").mkdir()
            layer = root / "cache" / "keep"
            loader = replay.guarded_loader(root, SimpleNamespace(docker=self.docker))
            layer.write_bytes(b"retain")
            self.assertEqual(loader["snapshot"](), ("fixture", {OLD: (*BASE[:4], (self.container,))}))
            loader["cleanup"](SPEC, True)
            self.assertEqual(layer.read_bytes(), b"retain")
            self.assertEqual(self.calls[-1], ("image", "rm", "--no-prune", TAG))
            with self.assertRaises(TypeError):
                loader["load"](1)

    def test_an_incomplete_container_projection_is_never_an_empty_reference_set(self):
        def incomplete(*args):
            return "" if args[:2] == ("container", "inspect") else self.docker(*args)

        with self.assertRaises(RuntimeError):
            images.inventory(incomplete)


class Ownership(unittest.TestCase):
    def setUp(self):
        self.images = {OLD: BASE}
        self.engine = "fixture"
        self.calls, self.removed, self.writes = [], [], []
        self.busy = False
        self.before_retire = None
        self.operation = "normal"
        self.late = None
        self.receipt = images.Receipt(self.snapshot, self.remove, self, self.writes.append)

    def snapshot(self):
        return self.engine, dict(self.images)

    def check(self, phase, *, asset, overlap):
        self.assertEqual(len(asset), 64)
        self.assertEqual(overlap, 1024)
        self.calls.append(phase)
        if self.before_retire and phase == "cleanup":
            self.before_retire()

    def consume(self, phase):
        if phase == self.late:
            raise Refused("stale")

    def remove(self, image, purge):
        self.removed.append((deepcopy(image), purge))
        if self.operation == "error":
            raise OSError("sensitive diagnostic")
        if self.operation == "noop":
            return
        del self.images[image["id"]]
        if self.operation == "drift":
            self.images.clear()

    def begin(self):
        self.receipt.plan(SPEC, LAYERS, 1024)
        self.receipt.started(SimpleNamespace(poll=lambda: None if self.busy else 0))

    def test_a_missing_trial_result_is_not_a_clean_image_handback(self):
        self.begin()
        self.images[NEW] = EXACT
        self.receipt.loaded(SPEC)
        self.receipt.trial("a" * 32, None)
        record = self.receipt.finish(False)
        self.assertEqual(record["trials"], {"a" * 32: None})
        self.assertEqual((record["state"], record["reason"]), ("manual", "trial_unverified"))
        self.assertEqual(self.removed, [])
        self.assertNotIn("handback", self.calls)

    def test_trial_ids_cannot_be_reused_or_reassigned(self):
        self.begin()
        self.images[NEW] = EXACT
        self.receipt.loaded(SPEC)
        self.receipt.trial("a" * 32, None)
        self.receipt.trial("a" * 32, True)
        with self.assertRaises(RuntimeError):
            self.receipt.trial("a" * 32, None)
        self.assertEqual(self.receipt.finish(False)["state"], "manual")
        self.assertEqual(self.removed, [])

    def test_private_plan_survives_loss_of_the_in_memory_receipt(self):
        self.begin()
        self.images[NEW] = EXACT
        saved = json.loads(json.dumps(self.writes[0]))
        self.assertEqual(saved["state"], "planned")
        self.assertEqual(images.digest(saved["plan"]), saved["asset"])
        (engine, protected), image, expected = saved["plan"]
        self.assertEqual(engine, self.engine)
        self.assertEqual(image, SPEC)
        self.assertEqual({**protected, image["id"]: expected}, json.loads(json.dumps(self.images)))
        self.assertNotIn("plan", self.receipt.finish(False))

    def test_timeout_with_a_late_exact_image_still_requires_manual_recovery(self):
        self.begin()
        self.images[NEW] = EXACT
        self.receipt.uncertain()
        self.assertEqual(self.receipt.finish(False)["reason"], "import_uncertain")
        self.assertEqual(self.removed, [])

    def test_oversized_protected_inventory_stops_before_the_loader(self):
        self.images[OLD] = (("x" * images.PLAN_LIMIT,), *BASE[1:])
        with self.assertRaises(RuntimeError):
            self.receipt.plan(SPEC, LAYERS, 1024)
        self.assertEqual(self.calls, [])
        self.assertFalse(self.writes)

    def test_the_exact_new_tag_can_be_retired_on_failure_before_a_handle_returns(self):
        self.begin()
        self.images[NEW] = EXACT
        self.assertEqual(self.writes[0]["id"], NEW)
        self.assertEqual(self.writes[0]["tag"], TAG)
        result = self.receipt.finish(False)
        self.assertEqual(self.calls, ["load", "cleanup", "handback"])
        self.assertEqual(result["state"], "retired")
        self.assertEqual(self.images, {OLD: BASE})
        self.assertEqual(self.removed, [(SPEC, False)])
        self.assertEqual(self.writes[-1], result)

    def test_a_failed_post_load_inspection_does_not_turn_into_automatic_deletion(self):
        self.begin()
        self.images[NEW] = EXACT
        def unavailable():
            raise OSError("private diagnostic")
        self.receipt.snapshot = unavailable
        with self.assertRaises(OSError):
            self.receipt.loaded(SPEC)
        self.receipt.snapshot = self.snapshot
        result = self.receipt.finish(False)
        self.assertEqual((result["state"], self.removed), ("manual", []))
        self.assertEqual(result["reason"], "identity_unverified")
        self.assertNotIn("private diagnostic", str(self.writes))

    def test_import_exit_and_handback_are_distinct_journal_events(self):
        self.begin()
        self.receipt.exited(1, 17)
        record = self.receipt.finish(False)
        self.assertEqual(record["state"], "unchanged")
        self.assertEqual((record["loaderExit"], record["outputBytes"]), (1, 17))
        self.assertEqual([r["state"] for r in self.writes], ["planned", "started", "exited", "unchanged"])

    def test_nothing_added_is_distinct_from_an_unverified_import(self):
        self.begin()
        self.assertEqual(self.receipt.finish(False)["state"], "unchanged")
        self.assertFalse(self.removed)

    def test_a_foreign_or_uncertain_image_cannot_be_retired(self):
        cases = dict(
            alias=((TAG, "foreign:v1"), (), "amd64", LAYERS, ()),
            digest=((TAG,), ("other@" + NEW,), "amd64", LAYERS, ()),
            moved=(("foreign:v1",), (), "amd64", LAYERS, ()),
            dangling=((), (), "amd64", LAYERS, ()),
            wrong_layers=((TAG,), (), "amd64", (NEW,), ()),
            wrong_arch=((TAG,), (), "arm64", LAYERS, ()),
            referenced=((TAG,), (), "amd64", LAYERS, ("a"*64,)),
        )
        for case in [*cases, "wrong_id", "extra", "missing_baseline", "engine", "busy", "not_started"]:
            with self.subTest(case):
                self.setUp()
                if case == "not_started":
                    self.receipt.plan(SPEC, LAYERS, 1024)
                else:
                    self.begin()
                self.images[NEW] = cases.get(case, EXACT)
                if case in {"wrong_id", "extra"}:
                    self.images[LAYER] = self.images.pop(NEW) if case == "wrong_id" else BASE
                if case == "missing_baseline":
                    self.images.pop(OLD)
                if case == "engine":
                    self.engine = "another"
                self.busy = case == "busy"
                with self.assertRaises(RuntimeError):
                    self.receipt.loaded(SPEC)
                before = dict(self.images)
                self.assertEqual(self.receipt.finish(False)["state"], "manual")
                self.assertEqual(self.images, before)
                self.assertEqual(self.removed, [])

    def test_a_slow_final_inventory_blocks_launch_and_cleanup(self):
        self.late = "load"
        with self.assertRaises(Refused):
            self.receipt.plan(SPEC, LAYERS, 1024)
        self.assertIsNone(self.receipt.process)
        self.setUp()
        self.begin()
        self.images[NEW] = EXACT
        self.receipt.loaded(SPEC)
        self.late = "cleanup"
        self.assertEqual(self.receipt.finish(True)["state"], "manual")
        self.assertEqual(self.removed, [])

    def test_identity_can_change_while_permission_is_pending(self):
        self.begin()
        self.images[NEW] = EXACT
        self.receipt.loaded(SPEC)
        self.before_retire = lambda: self.images.update({NEW: BASE})
        self.assertEqual(self.receipt.finish(True)["state"], "manual")
        self.assertFalse(self.removed)

    def test_failed_cleanup_or_failed_handback_is_never_reported_as_success(self):
        for action in ("error", "noop", "drift", "denied"):
            with self.subTest(action):
                self.setUp()
                self.operation = action
                self.begin()
                self.images[NEW] = EXACT
                self.receipt.loaded(SPEC)
                if action == "denied":
                    def refuse():
                        raise Refused("denied")
                    self.before_retire = refuse
                result = self.receipt.finish(True)
                self.assertEqual(result["state"], "manual")
                self.assertEqual(len(self.removed), int(action != "denied"))
                self.assertNotIn("sensitive", str(self.writes))

    def test_existing_id_or_preexisting_tag_prevents_import(self):
        for key in (OLD, NEW):
            with self.subTest(key):
                self.setUp()
                self.images[key] = EXACT
                with self.assertRaises(RuntimeError):
                    self.receipt.plan(SPEC, LAYERS, 1024)
                self.assertEqual((self.calls, self.removed), ([], []))

    def test_streams_are_read_through_the_individual_descriptor_and_closed(self):
        calls = []
        with tempfile.TemporaryDirectory() as d:
            source = Path(d) / "layer"
            source.write_bytes(b"example")
            with images.layer_stream(source, configure=calls.append) as f:
                self.assertEqual(calls, [f.fileno()])
                self.assertEqual(f.read(4), b"exam")
            self.assertTrue(f.closed)
            link = source.with_name("link")
            link.symlink_to(source)
            with self.assertRaises(OSError):
                with images.layer_stream(link, configure=calls.append):
                    self.fail("followed a symlink")


if __name__ == "__main__":
    unittest.main()
