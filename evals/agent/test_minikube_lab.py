import unittest

from agent import minikube_lab as lab
from agent.capacity import Snapshot, View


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
        node = {
            "Id": "node",
            "HostConfig": {"Memory": 4096 * 1024**2, "NanoCpus": 2000000000},
            "NetworkSettings": {
                "Networks": {"lab": {}},
                "Ports": {"8443/tcp": [{"HostIp": "127.0.0.1", "HostPort": "38153"}]},
            },
        }
        self.assertEqual(lab.identity(node, "lab"), ("node", 38153))
        for key in ("Memory", "NanoCpus"):
            with self.assertRaises(ValueError):
                lab.identity(
                    dict(node, HostConfig={**node["HostConfig"], key: 0}), "lab"
                )
        with self.assertRaises(ValueError):
            lab.identity(node, "other")
        node["NetworkSettings"]["Ports"]["22/tcp"] = [
            {"HostIp": "0.0.0.0", "HostPort": "3334"}
        ]
        with self.assertRaises(ValueError):
            lab.identity(node, "lab")

    def test_preview_does_not_start_or_reserve(self):
        calls = []
        lab.main([], launch=calls.append)
        self.assertEqual(calls, [])

    def test_resource_check_for_cleanup_ignores_unrelated_partial_peer(self):
        resources = {
            "container": {"minsky-pair-other"},
            "network": set(),
            "volume": set(),
        }
        self.assertFalse(lab.remaining(resources, "minsky-pair-mine"))
        self.assertTrue(lab.remaining(resources, "minsky-pair-other"))

    def test_only_the_default_capacity_ledger_is_eligible(self):
        self.assertFalse(lab.default_settings({"XDG_STATE_HOME": "/unshared"}))
        self.assertFalse(lab.default_settings({"DOCKER_HOST": "tcp://other"}))
        self.assertTrue(lab.default_settings({}))

    def test_admission_and_cleanup_with_real_locks_and_ledger(self):
        import fcntl
        import json
        import tempfile
        from pathlib import Path

        from agent import capacity

        nodes = {}

        def command(tool, action, *args, **kwargs):
            if tool == "docker":
                if action == "context":
                    return "desktop-linux" if args[0] == "show" else "unix:///local"
                if action == "run":
                    return "overlay 1 2 99999999 1% /"
                if action == "info":
                    return "8"
                if action in ("network", "container", "volume"):
                    return "\n".join(nodes)
                if action == "inspect":
                    name = args[-1]
                    ports = {
                        "8443/tcp": [{"HostIp": "127.0.0.1", "HostPort": nodes[name]}]
                    }
                    return json.dumps(
                        [
                            {
                                "Id": name,
                                "HostConfig": {
                                    "Memory": 4096 * 1024**2,
                                    "NanoCpus": 2000000000,
                                },
                                "NetworkSettings": {
                                    "Networks": {name: {}},
                                    "Ports": ports,
                                },
                            }
                        ]
                    )
            if tool == "minikube":
                name = args[args.index("--profile") + 1]
                if action == "start":
                    nodes[name] = 40000 + len(nodes)
                elif action == "delete":
                    del nodes[name]
                else:
                    self.fail(action)
                return ""
            if tool == "kubectl":
                name = args[args.index("--context") + 1]
                self.assertEqual(Path(args[0]), root / name / "config")
                return f"https://127.0.0.1:{nodes[name]}"
            self.fail(tool)

        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / "new"
            ledger = capacity.Ledger(Path(temp) / "ledger")

            def observe(**kwargs):
                return Snapshot(32768, 0, 2048, 2)

            def launch():
                return lab.isolated(
                    root=root,
                    run=command,
                    ledger=ledger,
                    observe=observe,
                    host_free=lambda _: 100,
                    environ={},
                )

            architecture = root / "architecture-probes.lock"
            setup = root / "hard51-tools.lock"
            with launch() as (one, query):
                with (
                    self.assertRaisesRegex(RuntimeError, "busy"),
                    lab.lock(architecture, fcntl.LOCK_EX),
                ):
                    self.fail("exclusive owner entered")
                with (
                    lab.lock(setup, fcntl.LOCK_EX),
                    self.assertRaisesRegex(RuntimeError, "busy"),
                    launch(),
                ):
                    self.fail("setup raced")
                with (
                    self.assertRaisesRegex(ValueError, "probe failed"),
                    launch() as (two, _),
                ):
                    self.assertNotEqual(nodes[one], nodes[two])
                    with self.assertRaisesRegex(RuntimeError, "slots full"), launch():
                        self.fail("third admitted")
                    raise ValueError("probe failed")
                self.assertEqual(set(nodes), {one})
                self.assertEqual(query("get", "node"), "https://127.0.0.1:40000")
            self.assertFalse(nodes)
            self.assertFalse(list(root.glob(lab.PREFIX + "*")))
            self.assertFalse(capacity.observe_view(ledger, observe).reservations)
            with (
                lab.lock(architecture, fcntl.LOCK_EX),
                self.assertRaisesRegex(RuntimeError, "busy"),
                launch(),
            ):
                self.fail("shared lab entered")
