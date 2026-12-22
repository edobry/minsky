import unittest
from agent.capacity import Snapshot, View
from agent import minikube_lab as lab


class PrivateLabs(unittest.TestCase):
    def test_resource_envelope_includes_both_profiles_and_existing_load(self):
        self.assertTrue(lab.fits(16, 28, 50))
        for resources in [(3, 80, 100), (16, 27, 100), (16, 80, 49), (0, 0, 0)]:
            self.assertFalse(lab.fits(*resources))
        grant = lab.size(View(Snapshot(8192, 1024, 2048, 2)))
        self.assertEqual(grant[:2], (4096, {}))
        self.assertIsNone(lab.size(View(Snapshot(8192, 1025, 2048, 2)))[0])

    def test_stale_or_unknown_lab_blocks_shared_start(self):
        self.assertTrue(lab.available(set(), set(), set()))
        one = {"minsky-a"}
        self.assertTrue(lab.available(one, one, one))
        self.assertFalse(lab.available(one, set(), one))
        self.assertFalse(lab.available(set(), one, one))
        self.assertFalse(lab.available(one, one, set()))
        pair = one | {"minsky-b"}
        self.assertFalse(lab.available(pair, pair, pair))

    def test_only_private_distinct_ports_and_bounded_node(self):
        node = dict(Id="node", HostConfig=dict(Memory=4096*1024**2, NanoCpus=2000000000),
                    NetworkSettings=dict(Networks={"lab": {}}, Ports={
                        "8443/tcp": [dict(HostIp="127.0.0.1", HostPort="38153")]}))
        self.assertEqual(lab.identity(node, "lab"), ("node", 38153))
        for key in ("Memory", "NanoCpus"):
            with self.assertRaises(ValueError):
                lab.identity(dict(node, HostConfig={**node["HostConfig"], key: 0}), "lab")
        with self.assertRaises(ValueError):
            lab.identity(node, "other")
        node["NetworkSettings"]["Ports"]["22/tcp"] = [dict(HostIp="0.0.0.0", HostPort="3334")]
        with self.assertRaises(ValueError):
            lab.identity(node, "lab")

    def test_preview_does_not_start_or_reserve(self):
        calls = []
        lab.main([], launch=calls.append)
        self.assertEqual(calls, [])

    def test_resource_check_for_cleanup_ignores_unrelated_partial_peer(self):
        resources = {"container": {"minsky-pair-other"}, "network": set(), "volume": set()}
        self.assertFalse(lab.remaining(resources, "minsky-pair-mine"))
        self.assertTrue(lab.remaining(resources, "minsky-pair-other"))

    def test_only_the_default_capacity_ledger_is_eligible(self):
        self.assertFalse(lab.default_settings({"XDG_STATE_HOME": "/unshared"}))
        self.assertFalse(lab.default_settings({"DOCKER_HOST": "tcp://other"}))
        self.assertTrue(lab.default_settings({}))
