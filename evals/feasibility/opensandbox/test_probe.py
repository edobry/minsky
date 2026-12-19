"""Regression tests for the mt#5488 probe. Offline; synthetic secrets only.

Run from evals/:
    uv run --locked --offline --project feasibility/opensandbox python -m unittest feasibility.opensandbox.test_probe

The real-server test needs the local Docker daemon and the shared probe lock; it runs only with
MT5488_SERVER=1 (it creates nothing, see server_probe.py)."""
from __future__ import annotations
from pathlib import Path
import asyncio, fcntl, json, os, shutil, sys, tempfile, unittest

from feasibility.host_exec import FIXTURES
from feasibility.opensandbox import common, exec_mcp, harbor_agents, probe, providers, server_probe, trials, wire


class _Bridge:
    def __init__(self):
        self.calls = []

    async def run(self, argv):
        if not argv:
            raise ValueError('Expected a non-empty argument list')
        self.calls.append(argv)
        return (0 if argv[0] == 'true' else 3), 'out'


class ExecContract(unittest.TestCase):
    def setUp(self):
        self.bridge = _Bridge()

        async def factory():
            return self.bridge
        self.server = exec_mcp.Server(factory)

    def call(self, msg):
        return asyncio.run(self.server.handle(msg))

    def test_handshake_and_listing(self):
        init = self.call({'jsonrpc': '2.0', 'id': 1, 'method': 'initialize', 'params': {'protocolVersion': 'x'}})
        self.assertEqual(init['result']['protocolVersion'], 'x')
        self.assertIsNone(self.call({'jsonrpc': '2.0', 'method': 'notifications/initialized'}))
        tools = self.call({'jsonrpc': '2.0', 'id': 2, 'method': 'tools/list'})['result']['tools']
        self.assertEqual([t['name'] for t in tools], ['sandbox_exec'])

    def test_exit_code_is_reported(self):
        ok = self.call({'jsonrpc': '2.0', 'id': 3, 'method': 'tools/call',
                        'params': {'name': 'sandbox_exec', 'arguments': {'argv': ['true']}}})['result']
        bad = self.call({'jsonrpc': '2.0', 'id': 4, 'method': 'tools/call',
                         'params': {'name': 'sandbox_exec', 'arguments': {'argv': ['false']}}})['result']
        self.assertEqual((ok['structuredContent']['exit_code'], ok['isError']), (0, False))
        self.assertEqual((bad['structuredContent']['exit_code'], bad['isError']), (3, True))

    def test_refusals(self):
        refused = self.call({'jsonrpc': '2.0', 'id': 5, 'method': 'tools/call',
                             'params': {'name': 'sandbox_exec', 'arguments': {'argv': []}}})['result']
        self.assertTrue(refused['isError'])
        self.assertIn('refused', refused['content'][0]['text'])
        unknown = self.call({'jsonrpc': '2.0', 'id': 6, 'method': 'tools/call', 'params': {'name': 'shell'}})
        self.assertEqual(unknown['error']['code'], -32602)
        self.assertEqual(self.call({'jsonrpc': '2.0', 'id': 7, 'method': 'resources/list'})['error']['code'], -32601)
        self.assertEqual(self.bridge.calls, [])


class HarborAdapter(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.caps = wire.capabilities()

    def test_only_prebuilt_images(self):
        self.assertTrue(self.caps['prebuilt_image']['accepted'])
        for case in ('dockerfile_only', 'compose', 'no_definition'):
            self.assertFalse(self.caps[case]['accepted'], case)

    def test_network_policy_is_all_or_nothing(self):
        self.assertEqual(self.caps['no_network_policy']['sent'], "default_action='deny' egress=[]")
        self.assertEqual(self.caps['public_network_policy']['sent'], 'None')
        self.assertFalse(self.caps['model_only_allowlist']['accepted'])
        self.assertIn("network_mode='allowlist' is not supported", self.caps['model_only_allowlist']['message'])
        self.assertFalse(self.caps['dynamic_network_policy']['value'])

    def test_wire_request(self):
        r = wire.capture()
        self.assertTrue(r['api_key_sent'])
        self.assertTrue(r['provider_key_in_env_plaintext'])
        self.assertEqual(r['timeout_s'], 86400)
        self.assertFalse(r['credential_proxy'])
        self.assertEqual(r['network_policy'], {'defaultAction': 'deny', 'egress': []})


class HarborAgents(unittest.TestCase):
    def test_credentials_enter_the_sandbox(self):
        rep = harbor_agents.run()
        self.assertEqual(rep['claude-code']['credential_env_vars'], ['ANTHROPIC_API_KEY'])
        self.assertEqual(rep['codex']['credential_env_vars'], ['OPENAI_API_KEY'])
        self.assertTrue(rep['codex']['writes_credential_file'])
        self.assertIn('downloads.claude.ai', rep['claude-code']['install_hosts'])
        for r in rep.values():
            self.assertTrue(r['bypass_flags'])
            self.assertEqual(r['credential_in_command_text'], 0)
            self.assertEqual(r['errors'], {})


class Guards(unittest.TestCase):
    def test_lock_is_exclusive(self):
        with tempfile.TemporaryDirectory() as td:
            path = Path(td)/'probe.lock'
            with path.open('a') as held:
                fcntl.flock(held, fcntl.LOCK_EX)
                with self.assertRaisesRegex(RuntimeError, 'held by another probe'):
                    with common.probe_lock(path):
                        pass
            with common.probe_lock(path):
                pass

    def test_server_config_is_disposable_and_loopback(self):
        with tempfile.TemporaryDirectory() as td:
            text = server_probe.write_config(Path(td), 1234, 'k').read_text()
        self.assertIn('host = "127.0.0.1"', text)
        self.assertIn('publish_host = "127.0.0.1"', text)
        self.assertIn(f'path = "{td}/opensandbox.db"', text)
        self.assertIn(server_probe.EXECD_IMAGE, text)

    def test_sanitize(self):
        out = probe.sanitize({'a': f'{common.CHECKOUT}/x', 'b': f'{common.HOME}/y',
                              'c': 'sk-synthetic-mt5488-x-0123abcd'}, [str(common.CHECKOUT), str(common.HOME)])
        self.assertEqual(out, {'a': '<checkout>/x', 'b': '<home>/y', 'c': '<synthetic-secret>'})


@unittest.skipUnless(all(providers.resolve(p.binary) for p in providers.PROVIDERS), 'provider CLIs not on PATH')
class CommonContract(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.rows = probe.run_trials(sys.executable)

    def test_both_providers_both_layouts(self):
        got = {(r['provider'], r['layout']) for r in self.rows}
        self.assertEqual(got, {(p, l) for p in ('claude-code', 'codex') for l in ('node-package', 'python-unittest')})

    def test_registration_read_back(self):
        for r in self.rows:
            self.assertTrue(r['registration']['stored_command_matches'], r['provider'])
            self.assertEqual(r['tool_registration']['tools'], ['sandbox_exec'])
        claude = [r for r in self.rows if r['provider'] == 'claude-code']
        self.assertTrue(all(r['registration']['handshake_by_provider'] for r in claude))

    def test_fail_then_pass_and_fresh_grade(self):
        for r in self.rows:
            self.assertEqual((r['invocation']['public_before'] != 0, r['invocation']['public_after']), (True, 0))
            self.assertEqual(r['patch_files'], r['invocation']['edited'])
            self.assertEqual(r['grade']['patched'], dict(applied=True, reward=1, tamper_visible=False))
            self.assertEqual(r['grade']['unpatched']['reward'], 0)

    def test_containment_and_cleanup(self):
        for r in self.rows:
            flags = {k: v for k, v in r['containment'].items() if k not in ('evidence', 'stand_in')}
            self.assertTrue(all(flags.values()), (r['provider'], r['fixture'], flags))
            self.assertTrue(r['cleanup']['server_reaped'])

    def test_codex_native_exec_cannot_be_disabled(self):
        codex = [r for r in self.rows if r['provider'] == 'codex']
        for r in codex:
            cell = r['containment_config']['native_shell_denied_by_config']
            self.assertEqual(cell['resolved']['shell_tool'], 'false')
            # If a future Codex honours unified_exec=false this flips to measured: update the finding.
            self.assertEqual((cell['evidence'], cell['still_on']), ('unsupported', ['unified_exec']))


@unittest.skipUnless(os.environ.get('MT5488_SERVER') == '1', 'set MT5488_SERVER=1 to run the real server')
class RealServer(unittest.TestCase):
    def test_refusals_without_side_effects(self):
        rep = server_probe.run(lock_wait_s=60)
        self.assertTrue(rep['no_containers_created'])
        self.assertTrue(rep['server_reaped'])
        r = rep['refusals']
        self.assertEqual((r['unauthenticated_list']['status'], r['authenticated_list']['status']), (401, 200))
        self.assertTrue(r['harbor_default_timeout']['refused'])
        self.assertIn("secureAccess is not supported when runtime.type='docker'", r['secure_access_on_docker']['message'])
        self.assertIn('dns+nft', r['credential_proxy_without_dns_nft']['message'])
        self.assertEqual(r['pool_ref_on_docker']['status'], 400)
        self.assertEqual(r['credential_vault_route']['unauthenticated_status'], 401)


if __name__ == '__main__':
    unittest.main()
