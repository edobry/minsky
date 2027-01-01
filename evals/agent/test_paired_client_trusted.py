"""The trusted side's own code, on this machine and without its container."""
import io
import json
import os
import subprocess as sp
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import paired_client_container as container
import paired_client_trusted as trusted
from paired_client_boundary import Invalid


class TrustedSide(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.d = Path(d.name).resolve()

    def test_the_bundle_is_complete_and_uses_the_images_harness(self):
        """In the container nothing else of this repository exists. The harness root must be the image's, not the bundle's."""
        with tarfile.open(fileobj=io.BytesIO(container.bundle(dict(claude=True)))) as t:
            t.extractall(self.d, filter="data")
        code = self.d / "code"
        self.assertEqual(json.loads((code / "job.json").read_text()), dict(claude=True))
        script = f"""
import sys
sys.path.insert(0, {str(code / 'agent')!r})
import paired_client_trusted as t
from pathlib import Path
t.use_harness(Path('/opt/minsky'))
import paired_client_stage, paired_client_script, paired_client_trust, paired_client_postgres, paired_client_reports, paired_client_boundary as b
import paired_client_split, paired_client_service as s
assert str(b.ROOT) == str(paired_client_stage.ROOT) == '/opt/minsky' and str(s.CLI) == '/opt/minsky/src/cli.ts'
assert all(m.__file__.startswith({str(self.d)!r}) for n, m in sys.modules.items() if n.startswith(('paired', 'client', 'account')))
"""
        sp.run([sys.executable, "-I", "-B", "-c", script], cwd=self.d, check=True, timeout=60)

    def test_trusted_relay_reads_the_images_relative_codex_hooks(self):
        """The pinned harness predates .codex/hooks.json. Only its relay may accept relative commands."""
        with tarfile.open(fileobj=io.BytesIO(container.bundle({}))) as t:
            t.extractall(self.d, filter="data")
        code = self.d / "code/agent"
        hook = ".codex/hooks/one.ts"
        harness, work = self.d / "image", self.d / "task"
        for p in (harness / ".codex/hooks", harness / "evals/agent", work / ".codex", self.d / "app"):
            p.mkdir(parents=True)
        (harness / hook).write_text("")
        for name in (".claude/rules", ".claude/skills", ".claude/agents", ".claude/hooks", ".codex/agents",
                     ".minsky/rules", ".minsky/skills"):
            (harness / name).mkdir(parents=True)
        for name in ("CLAUDE.md", "AGENTS.md"):
            (harness / name).write_text("instructions")
        (harness / ".claude/settings.json").write_text('{"hooks": {}}')
        manifest = harness / "evals/agent/codex-hooks.json"
        manifest.write_text(json.dumps({"hooks": {"Stop": [{"hooks": [{"command": hook}]}]}}))
        script = f"""
import sys
from pathlib import Path
sys.path.insert(0, {str(code)!r})
import paired_client_trusted as t
image, task = Path('image').resolve(), Path('task').resolve()
t.use_harness(image)
from paired_client_split import SplitRelay
from paired_client_stage import digest
before, after = Path('before'), Path('after')
before.mkdir()
after.mkdir()
first = digest(before)
with (image / 'evals/agent/codex-hooks.json').open('a') as f:
    f.write(' ')
assert digest(after) != first
relay = SplitRelay(Path('root'), task, None, {{}}, config=Path('bunfig.toml'), sample=None)
relay.install(False, Path('app'), 1)
assert relay.hooks == [('Stop', image / {hook!r})]
"""
        sp.run([sys.executable, "-I", "-B", "-c", script], cwd=self.d, check=True, timeout=60)

    def test_image_hooks_are_not_interchangeable_with_host_hooks(self):
        import client
        from paired_client_stage import image_codex_hooks
        hook = self.d / ".codex/hooks/one.ts"
        hook.parent.mkdir(parents=True)
        hook.write_text("")
        manifest = self.d / "evals/agent/codex-hooks.json"
        manifest.parent.mkdir(parents=True)

        def config(command):
            return json.dumps({"hooks": {"Stop": [{"hooks": [{"command": command}]}]}})

        current = config(client.CODEX_HOOK_PREFIX + 'one.ts"')
        (self.d / ".codex/hooks.json").write_text(current)
        with self.assertRaises(Invalid):  # No image manifest. Never substitute the host's.
            image_codex_hooks(self.d)
        for command in (client.CODEX_HOOK_PREFIX + 'one.ts"', ".codex/hooks/../one.ts", ".codex/hooks/one.ts; id",
                        str(hook), ".codex/hooks/missing.ts"):
            manifest.write_text(config(command))
            with self.subTest(command=command), self.assertRaises(Invalid):
                image_codex_hooks(self.d)
        manifest.write_text(config(".codex/hooks/one.ts"))
        self.assertEqual(image_codex_hooks(self.d)["hooks"]["Stop"][0]["hooks"][0]["command"], str(hook))
        hook.rename(hook.with_name("other.ts"))
        hook.symlink_to("other.ts")
        with self.assertRaises(Invalid):
            image_codex_hooks(self.d)
        hook.unlink()
        hook.with_name("other.ts").rename(hook)
        manifest.rename(manifest.with_name("other.json"))
        manifest.symlink_to("other.json")
        with self.assertRaises(Invalid):
            image_codex_hooks(self.d)

    def test_locked_files_cannot_be_written_even_by_their_owner_and_any_change_shows(self):
        """The service runs as the owner and follows links, so a swapped link may point at any of these."""
        top = self.d / "app"
        (top / "sub").mkdir(parents=True)
        for name in ("a", "sub/b"):
            (top / name).write_text("safe")
        trusted.make_read_only([top])
        self.addCleanup(lambda: [p.chmod(0o700) for p in (top, top / "sub")])
        safe = trusted.fingerprint([top])
        for attempt in (lambda: (top / "a").write_text("x"), lambda: (top / "new").touch(), lambda: (top / "sub/b").unlink()):
            with self.assertRaises(PermissionError):
                attempt()
        self.assertEqual(trusted.fingerprint([top]), safe)
        (top / "a").chmod(0o600)
        self.assertNotEqual(trusted.fingerprint([top]), safe)

    def test_the_listing_shows_a_link_as_a_link_and_skips_what_is_not_the_tasks(self):
        for name in ("a", "p/__pycache__/x", ".git/config", "egg/PKG", "CLAUDE.md", "p/CLAUDE.md"):
            (self.d / name).parent.mkdir(parents=True, exist_ok=True)
            (self.d / name).write_text("x")
        (self.d / "l").symlink_to("/etc/passwd")
        got = trusted.tree_listing(self.d, ["egg/PKG"])
        self.assertEqual(sorted(got), ["a", "l", "p/CLAUDE.md"])
        self.assertEqual(got["l"][0], "link:/etc/passwd")

    def test_a_special_file_or_too_much_data_is_refused_before_it_is_read(self):
        os.mkfifo(self.d / "pipe")
        with self.assertRaisesRegex(Invalid, "special file"):
            trusted.tree_listing(self.d, [])
        (self.d / "pipe").unlink()
        (self.d / "big").write_bytes(b"x" * 100)
        with mock.patch.object(trusted, "TREE_LIMIT", 99), self.assertRaisesRegex(Invalid, "size limit"):
            trusted.tree_listing(self.d, [])

    def test_the_database_starts_nothing_outside_linux(self):
        """The exemption in tests/architecture/no-native-postgres-start.test.ts rests on this. It fails if the platform
        check is removed, or moved after anything that is run or written."""
        import paired_client_postgres as postgres
        started = mock.Mock(side_effect=AssertionError("a command ran"))
        with mock.patch.object(postgres.sys, "platform", "darwin"), mock.patch.object(postgres.sp, "run", started):
            with self.assertRaisesRegex(Invalid, "only inside the trusted container"), postgres.database(self.d, "synthetic", {}):
                self.fail("started")
        started.assert_not_called()
        self.assertEqual(list(self.d.iterdir()), [])

    def test_a_failure_is_reported_without_quoting_service_output(self):
        for error, reason in ((Invalid("MCP round trip"), "MCP round trip"), (RuntimeError("password=x"), "RuntimeError")):
            sent = []

            class Trial:
                def __init__(self, job, evidence):
                    self.stack = mock.MagicMock()
                    self.stack.__exit__.return_value = False

                def start(self):
                    raise error
            with mock.patch.object(trusted, "Trial", Trial):
                trusted.serve({}, sent.append, lambda: self.fail("no client ran"))
            self.assertEqual([m["reason"] for m in sent], [reason])
            self.assertNotIn("password", json.dumps(sent))


if __name__ == "__main__":
    unittest.main()
