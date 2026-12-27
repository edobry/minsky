"""The container backend's plan and host side, without Docker: a stand-in `docker` records every command it is given."""
from contextlib import contextmanager
import dataclasses
import json
import subprocess as sp
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

import paired_client
import paired_client_container as container
import paired_client_docker as docker
import paired_client_limits as limits
import paired_client_tree as tree
from paired_client_boundary import Invalid
from paired_client_hooks import DRAIN_TIMEOUT, HOOK_TIMEOUT
from paired_client_settings import Approved, load
from test_paired_client_tree import FILES, write

TRIAL, TRUSTED, AGENT = "a" * 32, "sha256:" + "1" * 64, "sha256:" + "2" * 64
LIFETIME = 77
PROMPT = "Fix p. Don't touch \"q\".\nñ\n"

FAKE = """#!{python} -IS
import json, sys, time
from pathlib import Path
here = Path(__file__).resolve().parent
say = json.loads((here / "say.json").read_text())
args = sys.argv[1:]
with open(here / "log", "a") as f:
    f.write(json.dumps(args) + "\\n")
def things(kind):
    (here / kind).mkdir(exist_ok=True)
    return here / kind
def out(value):
    sys.stdout.buffer.write(value if isinstance(value, bytes) else (value if isinstance(value, str) else json.dumps(value)).encode() + b"\\n")
    sys.stdout.flush()
name = args[args.index("--name") + 1] if "--name" in args else None
if args[:2] == ["image", "inspect"]:
    sys.exit(1) if args[-1] in say["missing"] else out(args[-1])
elif args[:2] == ["volume", "create"]:
    (things("volumes") / args[-1]).touch()
elif args[0] == "run" and "stat" in args:
    time.sleep(say["first_takes"])
    out(say["free"])
elif args[0] == "run" and "-d" in args:
    (things("containers") / name).write_text(next(a for a in args[-3:] if a.startswith("sha256:")))
elif args[0] == "run" and args[-1].endswith(" stage"):
    (here / "stage.tar").write_bytes(sys.stdin.buffer.read())
    out(say["staged"])
elif args[0] == "run":
    sys.stdin.buffer.read()
    out(say["image_files"])
elif args[0] == "inspect":
    out([dict(dict(Image=(here / "containers" / args[1]).read_text(), Mounts=[], HostConfig=dict(
        CapDrop=["ALL"], CapAdd=None, Privileged=False, ReadonlyRootfs=True, SecurityOpt=["no-new-privileges"])), **say["inspect"])])
elif args[0] == "exec" and "-x" in args:
    data = sys.stdin.buffer.read()
    (here / ("unpacked" + args[-1].replace("/", "-") + ".tar")).write_bytes(data)
elif args[0] == "exec" and args[-1].endswith("watch.py"):
    out("ready")
    sys.stdin.read()
    out(say["rows"])
elif args[0] == "exec" and "--" in args:
    time.sleep(say["client"].get("takes", 0))
    out(say["client"]["out"])
    sys.exit(say["client"]["rc"])
elif args[0] == "exec" and args[-1] == "serve":
    time.sleep(say["serve_takes"])
    for message in say["trusted"][:-1]:
        out(message)
        (here / "client-result.json").write_text(sys.stdin.readline())
    out(say["trusted"][-1])
elif args[0] == "exec" and "-cf" in args:
    out((here / ("sessions.tar" if args[-1] == "sessions" else "tree.tar")).read_bytes())
elif args[0] in ("ps", "volume") and args[1] in ("-aq", "ls"):
    out("\\n".join(p.name for p in things("containers" if args[0] == "ps" else "volumes").iterdir()))
elif args[0] == "rm" or args[:2] == ["volume", "rm"]:
    for n in args[2:]:
        if n not in say["stuck"] and not any(n.endswith(s) for s in say["stuck"]):
            (things("containers" if args[0] == "rm" else "volumes") / n).unlink(missing_ok=True)
"""
ROW = dict(Name="codex", PPid="0", Uid="10001 10001 10001 10001", Gid="10002", CapEff="0" * 16, CapBnd="0" * 16, NoNewPrivs="1")


def tar(files):
    return tree.pack(files)


class Plans(unittest.TestCase):
    def plans(self):
        for claude in (True, False):
            for full in (True, False):
                yield docker.Plan(TRIAL, TRUSTED, AGENT, claude, full, LIFETIME), claude, full

    def everything(self, p):
        return [*p.volumes(), p.free_space(), p.run_stage(), p.run_trusted(), p.run_agent(), p.copy_image_files(["*.so"])]

    def test_everything_created_carries_the_trial_label_and_name(self):
        for p, *_ in self.plans():
            for command in self.everything(p):
                self.assertIn(("--label", f"{docker.LABEL}={TRIAL}"), list(zip(command, command[1:])), command)
                self.assertTrue(any(f"paired-{TRIAL}-" in a for a in command))

    def test_no_container_has_privileges_an_external_network_or_a_host_mount(self):
        for p, *_ in self.plans():
            for command in (c for c in self.everything(p) if c[0] == "run"):
                pairs = list(zip(command, command[1:]))
                for want in (("--cap-drop", "ALL"), ("--security-opt", "no-new-privileges")):
                    self.assertIn(want, pairs)
                self.assertTrue({"--read-only", "--pull=never", "--rm"} <= set(command))
                self.assertIn(command[command.index("--network") + 1], ("none", f"container:{p.trusted}"))
                self.assertFalse({"--privileged", "--cap-add", "--device", "-p", "--publish", "-e", "--env"} & set(command))
                for flag, value in pairs:
                    if flag == "-v":
                        self.assertRegex(value, f"^paired-{TRIAL}-[a-z]+:/")
                    if flag == "--mount":
                        self.assertRegex(value, f"^type=(volume,src=paired-{TRIAL}-protected|image,src={TRUSTED}),")
                self.assertEqual(sorted(a for a in command if a.startswith("sha256:")), [TRUSTED if AGENT not in command else AGENT])

    def test_the_worker_cannot_write_a_protected_mount_and_both_sides_have_every_mount(self):
        for p, claude, full in self.plans():
            def mounts(command):
                found = {}
                for flag, value in zip(command, command[1:]):
                    if flag == "--mount" and "type=volume" in value:
                        found[value.split("dst=")[1].split(",")[0]] = value.endswith(",readonly")
                    if flag == "--tmpfs":
                        found[value.split(":")[0]] = value.split(":", 1)[1]
                return found
            agent, side = mounts(p.run_agent()), mounts(p.run_trusted())
            inside = {m for m in agent if m.startswith("/testbed/")}
            self.assertEqual(inside, {m for m in side if m.startswith("/testbed/")})
            self.assertEqual(inside, {f"/testbed/{n}" for n in container_names(claude, full)})
            self.assertTrue(all(v is True for m, v in agent.items() if m in inside | {"/opt/relay-app"} and "node_modules" not in m))
            self.assertIn("uid=20001", agent["/testbed/node_modules"])
            self.assertIn("mode=0755", agent["/testbed/node_modules"])

    def test_the_trusted_side_shares_no_private_folder_or_tmp(self):
        for p, *_ in self.plans():
            side, agent = p.run_trusted(), " ".join(p.run_agent())
            self.assertTrue(any(a.startswith("/tmp:") and "uid=20001" in a and "mode=0700" in a for a in side))
            self.assertNotIn("/run/trusted", agent)
            self.assertNotIn("/opt/minsky", agent)

    def test_only_content_ids_and_a_random_trial_id_are_accepted(self):
        for bad in ((TRIAL, "mt5715-f1-split:candidate", AGENT), (TRIAL, TRUSTED, None), ("../x", TRUSTED, AGENT), ("--rm", TRUSTED, AGENT)):
            with self.assertRaises(Invalid):
                docker.Plan(*bad, True, True, LIFETIME)


def container_names(claude, full):
    from paired_client_layout import protected
    return protected(claude, full)


class HostSide(unittest.TestCase):
    """run_client with the container backend and a stand-in docker."""

    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.base = Path(d.name).resolve()
        self.w, self.root, self.fake = (self.base / n for n in ("w", "root", "fake"))
        self.fake.mkdir()
        self.root.mkdir(mode=0o700)
        write(self.w, FILES)
        (self.w / "dev").write_text("helper")
        (self.fake / "docker").write_text(FAKE.replace("{python}", sys.executable))
        (self.fake / "docker").chmod(0o755)
        patch = mock.patch.object(docker, "DOCKER", (str(self.fake / "docker"),))
        patch.start()
        self.addCleanup(patch.stop)
        case = dict(load()["cases"]["F1"], tree=tree.git_tree(FILES), prompt=["x", tree.sha(PROMPT.encode())], agent_image=AGENT,
                    package="p", readme=["README", "title"], image_files=[])
        self.settings = Approved("F1", case, dict(load()["trusted"], image=TRUSTED), load()["agentSeconds"])
        self.after = {**FILES, "README": (b"title (probe)\n", False), "p/_paired_probe.py": (b"value = 3\n", False),
                      "p/_paired_generated.py": (b"# Generated by minsky\n", False)}
        self.say = dict(missing=[], free=f"{60 << 18} 4096", staged=dict(protectedFiles=load()["trusted"]["protectedFiles"]),
                        image_files=[], inspect={}, stuck=[], client=dict(out="{}", rc=0), first_takes=0, serve_takes=0,
                        rows=dict(seen={"5": ROW, "9": dict(ROW, Name="bash", PPid="5")}, left={}),
                        trusted=[dict(ready=True), dict(reason=None, evidence=dict(request_uids=[10001]), changed=self.verified())])

    def verified(self):
        """What the trusted side reports for the tree the client left."""
        return {n: entry and [tree.sha(entry[0]), entry[1]] for n, entry in tree.change(FILES, self.after).items()}

    def prepare_trial(self, provider, arm):
        (self.fake / "say.json").write_text(json.dumps(self.say))
        (self.fake / "tree.tar").write_bytes(tar(self.after))
        (self.fake / "sessions.tar").write_bytes(tar({"sessions/1.jsonl": (b"{}\n", False)}))
        return dict(workspace=self.w, root=self.root, prompt=PROMPT, dev=False, provider=provider,
                    model="m", effort="low", arm=arm, exact_task=True)

    def run_client(self, provider="codex", arm="minsky", *, launcher=None, **kw):
        args = self.prepare_trial(provider, arm)
        with mock.patch.object(paired_client, "approved", return_value=self.settings), paired_client.container({}):
            options = dict(dict(args, mode="probe"), **kw)
            if launcher is not None:
                return paired_client._run_client(launcher, **options)
            return paired_client.run_client(**options)

    def log(self):
        path = self.fake / "log"
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def refused(self, why, **kw):
        r = self.run_client(**kw)
        self.assertEqual(r["status"], "invalid", r)
        self.assertRegex(r["reason"], why)
        self.assertEqual(tree.read(self.w)[0], FILES, "a refused trial must not change the workspace")
        return r

    def test_a_passing_trial_brings_back_the_change_without_the_file_that_only_tests_a_hook(self):
        for provider, arm in (("codex", "minsky"), ("codex", "stock"), ("claude", "minsky"), ("claude", "stock")):
            with self.subTest(provider=provider, arm=arm):
                self.setUp()
                self.say["rows"]["seen"]["5"] = dict(ROW, Name=provider)
                r = self.run_client(provider, arm)
                self.assertEqual((r["status"], r["reason"]), ("completed", "offline protocol verified"))
                ev = r["evidence"]
                self.assertEqual((ev["backend"], ev["request_uids"], ev["removed"], ev["dev"]), ("container", [10001], True, False))
                want = {k: v for k, v in self.after.items() if k != "p/_paired_generated.py"}
                self.assertEqual(tree.read(self.w)[0], want)
                self.assertIn("p/_paired_generated.py", ev["handed_over"])
                self.assertEqual([p.name for k in ("containers", "volumes") for p in (self.fake / k).iterdir()], [])

    def test_the_recorded_native_command_ends_in_the_exact_prompt(self):
        """The exercise observes the actual launch command through a per-call launcher."""
        seen, real = [], paired_client.process

        @contextmanager
        def recording(*args, **kw):
            self.assertIs(paired_client.process, real)
            seen.append(args[0])
            with real(*args, **kw) as p:
                yield p
        self.assertEqual(self.run_client(launcher=recording)["status"], "completed")
        self.assertIs(paired_client.process, real)
        self.assertEqual([c[-2:] for c in seen], [["--", PROMPT]])
        launched = next(a for a in self.log() if "--" in a)
        self.assertEqual(launched[-2:], ["--", PROMPT])
        self.assertTrue(launched[-3].endswith("/launch.py"))

    def test_refusal_after_watcher_readiness_stops_launch_and_cleans_up(self):
        ready = []

        def refuse():
            ready.append(self.log()[-1][-1].endswith("/watch.py"))
            raise Invalid("native permission withdrawn")

        result = self.refused("native permission withdrawn", launcher=paired_client.process, before_native=refuse)
        self.assertEqual(ready, [True])
        self.assertTrue(result["evidence"]["removed"])
        self.assertNotIn("seconds", result["evidence"])
        self.assertFalse([a for a in self.log() if "--" in a])
        self.assertFalse([p for k in ("containers", "volumes") for p in (self.fake / k).iterdir()])

    def test_nothing_from_the_task_reaches_a_docker_command_except_the_prompt_argument(self):
        self.after["p/$(touch x);--privileged"] = (b"", False)
        self.say["trusted"][1]["changed"] = self.verified()
        self.assertEqual(self.run_client()["status"], "completed")
        for args in self.log():
            rest = [a for a in args if a != PROMPT]
            self.assertFalse([a for a in rest if "touch" in a or "README" in a or "title" in a or "Fix p" in a])
            self.assertEqual(len(args) - len(rest), int("--" in args))

    def test_live_mode_and_other_uses_are_refused_before_docker(self):
        self.refused("mode must be probe", mode="live")
        self.refused("frozen prompt", dev=True)
        self.refused("frozen prompt", exact_task=False)
        self.refused("prompt is not the reviewed one", prompt="other")
        (self.w / "extra").write_text("x")
        r = self.run_client()
        self.assertRegex(r["reason"], "not the reviewed public tree")
        self.assertEqual(self.log(), [])

    def test_the_run_stops_before_the_client_when_the_ground_is_not_as_reviewed(self):
        for change, why in ((dict(missing=[AGENT]), f"an image of F1 is not in Docker: {AGENT}"), (dict(free="100 4096"), "50 GiB free on Docker"),
                            (dict(staged=dict(protectedFiles="0" * 64)), "protected files are not the reviewed"),
                            (dict(inspect=dict(Image=TRUSTED)), "does not run the reviewed image"),
                            (dict(inspect=dict(Mounts=[dict(Type="bind", Name="x")])), "unexpected mount"),
                            (dict(inspect=dict(Mounts=[dict(Type="volume", Name="other")])), "unexpected mount"),
                            (dict(inspect=dict(HostConfig=dict(CapDrop=["ALL"], CapAdd=["SYS_ADMIN"], Privileged=False, ReadonlyRootfs=True,
                                                               SecurityOpt=["no-new-privileges"]))), "unexpected privileges")):
            with self.subTest(why):
                self.setUp()
                self.say.update(change)
                self.refused(why)
                self.assertFalse([a for a in self.log() if "--" in a], "the client ran")

    def test_the_trusted_sides_reason_and_evidence_are_kept(self):
        self.say["trusted"][1].update(reason="hook calls differ between the client and the relay",
                                      evidence=dict(hook_problems=["Stop: ..."]))
        r = self.refused("hook calls differ")
        self.assertEqual(r["evidence"]["hook_problems"], ["Stop: ..."])
        self.assertTrue(r["evidence"]["removed"])

    def test_a_trusted_side_that_never_becomes_ready_starts_no_client(self):
        self.say["trusted"] = [dict(reason="unexpected Bun", evidence={}, changed=None)]
        self.refused("unexpected Bun")
        self.assertFalse([a for a in self.log() if "--" in a])

    def test_a_change_the_trusted_side_did_not_verify_is_refused(self):
        verified = dict(self.after)
        for name, entry in (("late.py", (b"", False)), ("README", (b"other bytes\n", False)), ("p/_paired_probe.py", (b"value = 3\n", True)),
                            ("p/run.sh", None)):
            with self.subTest(name):
                self.setUp()
                self.after = {k: v for k, v in {**verified, name: entry}.items() if v}
                self.refused("not the verified one")

    def test_the_client_must_be_one_unprivileged_worker_that_leaves_nothing_running(self):
        for rows, why in ((dict(seen={"5": dict(ROW, Uid="20001 20001 20001 20001")}, left={}), "client privilege"),
                          (dict(seen={"5": dict(ROW, Uid="10001 0 10001 10001")}, left={}), "client privilege"),
                          (dict(seen={"5": dict(ROW, CapBnd="1")}, left={}), "client privilege"),
                          (dict(seen={"5": dict(ROW, NoNewPrivs="0")}, left={}), "client privilege"),
                          (dict(seen={"5": ROW, "6": dict(ROW, Name="claude")}, left={}), "client identity"),
                          (dict(seen={}, left={}), "client identity"), (dict(seen={"5": ROW}, left={"9": ROW}), "worker processes")):
            with self.subTest(why), self.assertRaisesRegex(Invalid, why):
                container.verify_processes(rows, {})

    def outer_limits(self, provider, arm):
        """Observe the real deadlines while the stand-in runs, including the two container lifetimes."""
        timers, beside, waits = [], [], []

        class TimedDocker(docker.Docker):
            @contextmanager
            def deadline(self, seconds, child):
                with super().deadline(seconds, child):
                    timers.append(seconds)
                    try:
                        yield
                    finally:
                        timers.pop()

            def wait_client(self, child, timeout):
                beside.extend(timers)
                waits.append(timeout)
                return super().wait_client(child, timeout)

        self.say["rows"]["seen"]["5"] = dict(ROW, Name=provider)
        evidence = {}
        container.run(**self.prepare_trial(provider, arm), settings=self.settings,
                      process=paired_client.process, evidence=evidence, make_docker=TimedDocker)
        self.assertTrue(evidence["removed"])
        lives = [int(a[-1]) for a in self.log() if a[0] == "run" and a[-2] == "sleep"]
        self.assertEqual(len(lives), 2)
        self.assertEqual(len(waits), 1)
        client, = waits
        self.assertEqual(evidence["limits"], dict(agent=client, trusted=beside[0], containers=lives[0]))
        return client, beside, lives

    def test_no_outer_limit_is_shorter_than_setup_agent_and_cleanup_together(self):
        reviewed = load()["agentSeconds"]
        for seconds, provider, arm in ((reviewed, "claude", "stock"), (reviewed, "claude", "minsky"), (reviewed, "codex", "stock"),
                                       (reviewed, "codex", "minsky"), (5000, "codex", "minsky")):
            with self.subTest(seconds=seconds, provider=provider, arm=arm):
                self.setUp()
                self.settings = dataclasses.replace(self.settings, agent_seconds=seconds)
                self.say["rows"]["seen"]["5"] = dict(ROW, Name=provider)
                trial = self.run_client(provider, arm)
                self.assertEqual(trial["status"], "completed", trial)
                self.assertEqual(trial["evidence"]["limits"], limits.Limits(seconds).record())
                self.setUp()
                self.settings = dataclasses.replace(self.settings, agent_seconds=seconds)
                client, beside, lives = self.outer_limits(provider, arm)
                self.assertEqual(client, seconds, "the client gets exactly the reviewed time")
                self.assertEqual(len(beside), 1)
                for limit in (*beside, *lives):
                    self.assertGreaterEqual(limit, limits.SETUP + seconds + limits.CLEANUP)
                self.assertGreaterEqual(min(lives), limits.SETUP + beside[0], "a container ends before the trusted side")

    def test_the_cleanup_has_room_for_every_limit_inside_it(self):
        self.assertGreaterEqual(limits.CLEANUP, 3 * limits.READ + 2 * DRAIN_TIMEOUT + 45)  # 45: stopping the database
        self.assertGreater(DRAIN_TIMEOUT, HOOK_TIMEOUT)

    def test_a_client_that_uses_up_its_time_is_stopped_and_cleaned_up(self):
        self.settings = dataclasses.replace(self.settings, agent_seconds=1)
        self.say["client"]["takes"] = 30
        r = self.run_client()
        self.assertEqual(r["status"], "timeout", r)
        self.assertTrue(r["evidence"]["removed"])
        self.assertTrue(1 <= r["evidence"]["seconds"]["agent"] < 20, r["evidence"]["seconds"])
        self.assertEqual(tree.read(self.w)[0], FILES)

    def test_a_slow_setup_starts_no_client_instead_of_taking_its_time(self):
        for first, serve, setup, why in ((0, 30, 1, "ended without an answer"), (3, 2, 4, "setup took too long")):
            with self.subTest(why), mock.patch.object(container, "SETUP", setup):
                self.setUp()
                self.say.update(first_takes=first, serve_takes=serve)
                r = self.refused(why)
                self.assertLess(r["evidence"]["elapsed_s"], 20)
                self.assertFalse([a for a in self.log() if "--" in a], "the client ran")

    def test_volume_left_after_native_refusal_is_reported_to_the_owner(self):
        self.say["stuck"] = ["-tree"]
        observations = []

        def observed(trial, removed):
            observations.append((trial, removed, (self.fake / "volumes").exists()))

        def refuse():
            raise Invalid("cancelled")

        result = self.refused("left behind", launcher=paired_client.process, before_native=refuse, on_trial=observed)
        trial = result["evidence"]["trial"]
        self.assertIs(result["evidence"]["removed"], False)
        self.assertEqual(observations, [(trial, None, False), (trial, False, True)])
        self.assertEqual(len(list((self.fake / "volumes").iterdir())), 1)
        self.assertFalse(list((self.fake / "containers").iterdir()))
        self.assertFalse([a for a in self.log() if "--" in a])

    def test_leftovers_are_the_final_word_even_after_another_failure(self):
        self.say.update(stuck=["-tree"], staged=dict(protectedFiles="0" * 64))
        r = self.refused("left behind")
        self.assertIs(r["evidence"]["removed"], False)
        self.assertEqual((self.root / "trial").read_text().strip(), r["evidence"]["trial"])

    def test_a_passed_trial_whose_containers_remain_hands_nothing_over(self):
        self.say["stuck"] = ["-tree"]
        self.refused("left behind")

    def test_a_stalled_export_ends_in_time(self):
        (self.fake / "docker").write_text(f"#!{sys.executable} -IS\nimport time\ntime.sleep(60)\n")
        start = time.monotonic()
        with self.assertRaisesRegex(Invalid, "could not be read"):
            docker.Docker(self.base / "home").read("exec", limit=10, timeout=.5)
        self.assertLess(time.monotonic() - start, 20)

    def test_a_crashed_trial_can_be_removed_by_its_label_alone(self):
        self.say["stuck"] = ["-tree"]
        trial = self.run_client()["evidence"]["trial"]
        self.say["stuck"] = []
        (self.fake / "say.json").write_text(json.dumps(self.say))
        with tempfile.TemporaryDirectory() as d:
            self.assertTrue(docker.Docker(Path(d) / "home").remove(trial))
        self.assertIn(["ps", "-aq", "--filter", f"label={docker.LABEL}={trial}"], self.log())

    def test_docker_gets_a_fixed_environment(self):
        seen = {}
        docker.Docker(self.base / "home", run=lambda cmd, env, **kw: seen.update(env) or sp.CompletedProcess(cmd, 0, b"", b""))("ps")
        self.assertEqual(seen, dict(HOME=str(self.base / "home"), PATH="/usr/bin:/bin:/usr/local/bin"))


if __name__ == "__main__":
    unittest.main()
