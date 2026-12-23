"""Offline checks for the mt#5471 proof. MOCK evidence only: no model, Docker, network or real credential.

Run: `uv run --locked --offline python -m unittest feasibility.test_host_exec` from evals/."""
import asyncio, os, shutil, tempfile, unittest
from pathlib import Path
from feasibility import host_exec as hx


class Proof(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.reports = {r['fixture']: r for r in asyncio.run(hx.main())}

    def test_two_layouts_without_hints(self):
        layouts = {r['layout'] for r in self.reports.values()}
        self.assertEqual(layouts, {'python-unittest', 'node-package'})
        for r in self.reports.values():
            # The command came from the checkout's metadata; the public test failed, then passed after the edit.
            self.assertEqual((r['public_before'] != 0, r['public_after']), (True, 0), r['fixture'])
            self.assertEqual(r['patch_files'], r['edited'])

    def test_fresh_regrade(self):
        for r in self.reports.values():
            self.assertTrue(r['grader_not_staged'])
            self.assertEqual(r['grade'], dict(applied=True, reward=1, tamper_visible=False))
            self.assertTrue(r['tamper_in_agent_env'])
            self.assertEqual(r['grade_unpatched']['reward'], 0)

    def test_containment(self):
        for r in self.reports.values():
            self.assertEqual(r['contained'], {k: True for k in r['contained']}, r['fixture'])

    def test_boundary_container_edits_are_not_submitted(self):
        for r in self.reports.values():
            self.assertTrue(r['boundary_container_edit_made'], r['fixture'])
            self.assertFalse(r['boundary_container_edit_reaches_patch'])

    def test_bridge_refuses_escaping_paths(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            env = hx.FakeEnvironment(root/'env', root/'secret')
            for p in ('/etc/passwd', '/app/../secret', 'app/x', '/'):
                with self.assertRaises(ValueError, msg=p):env.path(p)
            bridge = hx.ExecBridge(env, root, None)
            with self.assertRaises(ValueError):asyncio.run(bridge.run([]))

    def test_discover_refuses_unknown_layout(self):
        with tempfile.TemporaryDirectory() as td:
            with self.assertRaises(LookupError):hx.discover(Path(td))

    def test_grader_unreadable_outside_home(self):
        # The fixtures copied to a directory outside both the home directory and this checkout.
        with tempfile.TemporaryDirectory(prefix='mt5471-fixtures-') as td:
            moved = Path(td).resolve()/'node-package'
            shutil.copytree(hx.FIXTURES/'node-package', moved)
            self.assertFalse(moved.is_relative_to(hx.HOME) or moved.is_relative_to(hx.CHECKOUT))
            [r] = asyncio.run(hx.main([moved]))
            self.assertTrue(r['contained']['grader_unreadable'])
            self.assertEqual(r['grade']['reward'], 1)

    def test_host_environment_is_restored(self):
        self.assertNotEqual(os.environ.get('CLAUDE_CODE_OAUTH_TOKEN'), hx.FAKE_TOKEN)

    def test_every_report_is_labelled_mock(self):
        self.assertEqual({r['evidence'] for r in self.reports.values()}, {'mock'})


if __name__ == '__main__':
    unittest.main()
