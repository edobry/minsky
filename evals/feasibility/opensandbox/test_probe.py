"""Regression tests for the mt#5488 probe. Offline; synthetic secrets only.

Run from evals/:
    uv run --locked --offline --project feasibility/opensandbox python -m unittest feasibility.opensandbox.test_probe

The real-server test needs the local Docker daemon and the shared probe lock; it runs only with
MT5488_SERVER=1 (it creates nothing, see server_probe.py)."""
from __future__ import annotations
from pathlib import Path
import asyncio, contextlib, fcntl, gc, http.client, json, os, shutil, socket, socketserver, subprocess, sys, tempfile, time
import unittest, warnings
from http.server import BaseHTTPRequestHandler
from unittest import mock

from feasibility import host_exec as hx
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


    def test_lock_wait_has_a_deadline(self):
        with tempfile.TemporaryDirectory() as td:
            path = Path(td)/'probe.lock'
            with path.open('a') as held:
                fcntl.flock(held, fcntl.LOCK_EX)
                t = time.monotonic()
                with self.assertRaisesRegex(RuntimeError, 'waited 1'):
                    with common.probe_lock(path, wait_s=1):
                        pass
                self.assertLess(time.monotonic() - t, 5)

    def test_pins_are_enforced(self):
        with mock.patch.object(server_probe, 'PINNED', {**common.PINNED, 'harbor': '0.0.0'}):
            with self.assertRaises(server_probe.ProbeAbort):
                server_probe.check_pins()
        self.assertEqual(server_probe.check_pins(), common.PINNED)

    def test_remote_docker_endpoint_is_refused(self):
        fake = subprocess.CompletedProcess([], 0, stdout='tcp://10.0.0.5:2376\n', stderr='')
        with mock.patch.object(server_probe.subprocess, 'run', return_value=fake):
            with self.assertRaisesRegex(server_probe.ProbeAbort, 'not a local Unix socket'):
                server_probe.local_docker_socket()

    def test_forwarding_detector_sees_a_forwarded_token(self):
        """Negative control for token_absent_from_env: when an exec DOES pass the token, `env` shows it."""
        token = common.synthetic('control')
        with tempfile.TemporaryDirectory() as td:
            work = Path(td).resolve()
            fake = hx.build_image(FIXTURES/'python-src', work/'env', work/'secret')
            forwarded = asyncio.run(fake.exec('env', env={'ANTHROPIC_API_KEY': token}))
            clean = asyncio.run(fake.exec('env'))
        self.assertEqual((forwarded.return_code, clean.return_code), (0, 0))
        self.assertIn(token, forwarded.stdout)
        self.assertNotIn(token, clean.stdout)


class _Upstream(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.0'

    def do_GET(self):
        body = b'{"ok":true}'
        self.send_response(200); self.send_header('Content-Length', str(len(body))); self.end_headers()
        self.wfile.write(body)

    do_POST = do_DELETE = do_GET

    def log_message(self, *a):
        pass


class _UnixHTTP(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True


def _unix_request(path, method):
    conn = http.client.HTTPConnection('docker', timeout=10)
    conn.sock = socket.socket(socket.AF_UNIX); conn.sock.connect(str(path))
    conn.request(method, '/containers/json')
    r = conn.getresponse(); data = r.read(); conn.close()
    return r.status, data


class ReportGate(unittest.TestCase):
    def test_failed_trial_withholds_the_recommendation(self):
        rows = [dict(provider='codex', fixture='x', layout='python-unittest', error='boom')]
        failures = probe.validate_trials(rows)
        self.assertTrue(any('boom' in f for f in failures))
        self.assertTrue(any('coverage' in f for f in failures))
        rec = probe.recommendation(dict(validation=dict(failures=failures)))
        self.assertEqual(rec['verdict'], 'withheld')

    def test_registration_failure_through_the_full_report_path(self):
        """An error row (as run_trial returns on a read-back mismatch) yields a written, withheld report."""
        good_versions = dict(pinned_match={k: True for k in common.PINNED}, packages=dict(common.PINNED),
                             **{n: dict(version=f'{v} (x)') for n, v in common.PROVIDER_PINS.items()})
        rows = [dict(provider=p, fixture=f, layout=l, error='provider did not store the registered command')
                for p, (f, l) in [('codex', ('python-src', 'python-unittest'))]]
        rep = probe.finalize(dict(versions=good_versions, trials=rows))
        self.assertEqual(rep['recommendation']['verdict'], 'withheld')
        self.assertIn('skipped', rep['matrix'])
        json.dumps(rep)

    def test_one_failed_row_beside_successful_rows(self):
        ok = dict(provider='codex', fixture='node-package', layout='node-package')
        bad = dict(provider='codex', fixture='python-src', error='provider did not store the registered command')
        failures = probe.validate_trials([ok, bad])  # mixed None/str identities must not crash the sort
        self.assertTrue(any('did not store' in f for f in failures))

    def _main_with(self, td, **patches):
        summary = Path(td)/'summary.json'
        summary.write_text('{"recommendation": {"verdict": "partial"}}')  # a stale earlier result
        with contextlib.ExitStack() as st:
            for target, value in patches.items():
                st.enter_context(mock.patch(target, **value))
            rep = probe.main(['--summary', str(summary), '--skip-server'])
        written = json.loads(summary.read_text())
        self.assertEqual((rep['recommendation']['verdict'], written['recommendation']['verdict']),
                         ('withheld', 'withheld'))
        return written

    def test_main_mismatched_cli_collects_nothing(self):
        stale = {'claude-code': dict(version='2.1.353 (Claude Code)'), 'codex': dict(version='codex-cli 0.152.1')}
        tripwire = dict(side_effect=AssertionError('evidence collected after a version mismatch'))
        with tempfile.TemporaryDirectory() as td:
            w = self._main_with(td, **{'feasibility.opensandbox.providers.versions': dict(return_value=stale),
                                       'feasibility.opensandbox.wire.capabilities': tripwire,
                                       'feasibility.opensandbox.probe.run_trials': tripwire})
        self.assertIn('version check failed', w['aborted'])
        self.assertTrue(any('codex CLI version' in f for f in w['validation']['failures']))

    def test_main_missing_cli_collects_nothing(self):
        only_claude = {'claude-code': dict(version='2.1.353 (Claude Code)')}
        tripwire = dict(side_effect=AssertionError('evidence collected without a CLI'))
        with tempfile.TemporaryDirectory() as td:
            w = self._main_with(td, **{'feasibility.opensandbox.providers.versions': dict(return_value=only_claude),
                                       'feasibility.opensandbox.wire.capabilities': tripwire})
        self.assertTrue(any("codex CLI version None" in f for f in w['validation']['failures']))

    def test_main_section_failure_is_withheld_not_crashed(self):
        good = {n: dict(version=f'{v} (x)') for n, v in common.PROVIDER_PINS.items()}
        with tempfile.TemporaryDirectory() as td:
            w = self._main_with(td, **{
                'feasibility.opensandbox.providers.versions': dict(return_value=good),
                'feasibility.opensandbox.wire.capabilities': dict(return_value={}),
                'feasibility.opensandbox.wire.capture': dict(return_value={}),
                'feasibility.opensandbox.harbor_agents.run': dict(return_value={}),
                'feasibility.opensandbox.probe.run_trials': dict(side_effect=KeyError('layout'))})
        self.assertIn('KeyError', w['aborted'])
        self.assertIn('skipped', w['matrix'])

    def test_main_version_probe_exception_is_withheld(self):
        tripwire = dict(side_effect=AssertionError('evidence collected after a failed version probe'))
        with tempfile.TemporaryDirectory() as td:
            w = self._main_with(td, **{
                'feasibility.opensandbox.providers.versions': dict(side_effect=subprocess.TimeoutExpired('codex', 30)),
                'feasibility.opensandbox.wire.capabilities': tripwire})
        self.assertIn('version collection failed: TimeoutExpired', w['aborted'])

    def test_empty_wire_capture_withholds(self):
        good = {n: dict(version=f'{v} (x)') for n, v in common.PROVIDER_PINS.items()}
        empty_wire = dict(create_attempts=0, timeout_s=None, provider_key_in_env_plaintext=False,
                          credential_proxy=False, secure_access=False)
        with tempfile.TemporaryDirectory() as td:
            w = self._main_with(td, **{
                'feasibility.opensandbox.providers.versions': dict(return_value=good),
                'feasibility.opensandbox.wire.capabilities': dict(return_value={}),
                'feasibility.opensandbox.wire.capture': dict(return_value=empty_wire),
                'feasibility.opensandbox.harbor_agents.run': dict(return_value={}),
                'feasibility.opensandbox.probe.run_trials': dict(return_value=[])})
        self.assertIsNone(w['aborted'])
        self.assertTrue(any(f.startswith('wire: no create request') for f in w['validation']['failures']))

    def test_contradicting_observation_withholds(self):
        """Start from the real, valid report and change one finding-bearing observation at a time."""
        base = json.loads((common.HERE/'summary.json').read_text())
        self.assertEqual(probe.validate_evidence(base), [])
        mutations = {
            'wire.network_policy': lambda r: r['wire'].__setitem__('network_policy', None),
            'harbor.no_network_policy.sent': lambda r: r['harbor']['no_network_policy'].__setitem__('sent', 'None'),
            'agents.codex.writes_credential_file': lambda r: r['agents']['codex'].__setitem__(
                'writes_credential_file', False),
            'agents.codex.credential_env_vars': lambda r: r['agents']['codex'].__setitem__(
                'credential_env_vars', ['SOMETHING_ELSE']),
            'agents.claude-code.bypass_flags': lambda r: r['agents']['claude-code'].pop('bypass_flags'),
        }
        for path, mutate in mutations.items():
            rep = json.loads(json.dumps(base))
            mutate(rep)
            failures = probe.validate_evidence(rep)
            self.assertEqual([f.split(':')[0] for f in failures], [path], failures)
            rep['validation'] = dict(failures=failures)
            self.assertEqual(probe.recommendation(rep)['verdict'], 'withheld')

    def test_provider_version_mismatch_withholds(self):
        v = dict(pinned_match={k: True for k in common.PINNED}, packages=dict(common.PINNED),
                 **{'claude-code': dict(version='2.1.353 (Claude Code)'), 'codex': dict(version='codex-cli 0.152.1')})
        failures = probe.validate_versions(v)
        self.assertEqual(len(failures), 1)
        self.assertIn('codex', failures[0])
        v['codex'] = dict(version='codex-cli 0.179.0')
        self.assertEqual(probe.validate_versions(v), [])

    def test_missing_codex_feature_row_is_unverified(self):
        listing = 'shell_tool  stable  false\n'  # unified_exec row absent
        with tempfile.TemporaryDirectory() as td, \
                mock.patch.object(providers, '_cli', return_value=dict(rc=0, out=listing)), \
                mock.patch.object(providers, 'resolve', return_value='/bin/true'):
            home = Path(td)/'home'; (home/'.codex').mkdir(parents=True)
            (home/'.codex'/'config.toml').write_text('')
            cell = providers.Codex().contain(Path(td), home)['native_shell_denied_by_config']
        self.assertEqual((cell['evidence'], cell['still_on']), ('unverified', []))


class ReadOnlyDockerProxy(unittest.TestCase):
    def test_reads_forwarded_mutations_refused(self):
        d = Path(tempfile.mkdtemp(prefix='mt5488t-', dir='/tmp'))
        up = _UnixHTTP(str(d/'up.sock'), _Upstream)
        import threading
        threading.Thread(target=up.serve_forever, daemon=True).start()
        proxy = server_probe.ReadOnlyDocker(d/'proxy.sock', d/'up.sock')
        try:
            self.assertEqual(_unix_request(proxy.path, 'GET'), (200, b'{"ok":true}'))
            self.assertEqual(_unix_request(proxy.path, 'POST')[0], 403)
            self.assertEqual(_unix_request(proxy.path, 'DELETE')[0], 403)
            self.assertEqual(proxy.refused, ['POST /containers/json', 'DELETE /containers/json'])
            self.assertEqual(proxy.forwarded, 1)
        finally:
            proxy.close(); up.shutdown(); up.server_close(); shutil.rmtree(d)


class McpClientDeadline(unittest.TestCase):
    def test_silent_server_times_out_and_is_reaped(self):
        client = providers.McpClient([sys.executable, '-c', 'import time; time.sleep(120)'], cwd=Path.cwd(),
                                     env={'PATH': os.environ['PATH']}, timeout_s=1)
        self.addCleanup(McpClientClose.reap, client.p)
        t = time.monotonic()
        with self.assertRaises(TimeoutError):
            client.handshake()
        self.assertLess(time.monotonic() - t, 10)
        rc = client.close(grace_s=1)  # the child never reads stdin, so EOF does not end it: kill and reap
        self.assertEqual(rc, -9)
        self.assertIsNotNone(client.p.poll())
        self.assertEqual((client.p.stdin.closed, client.p.stdout.closed), (True, True))


class McpClientClose(unittest.TestCase):
    SERVER = ('import json, sys\nfor line in sys.stdin:\n'
              '    print(json.dumps({"id": json.loads(line)["id"], "result": {}}), flush=True)')

    def start(self):
        return providers.McpClient([sys.executable, '-c', self.SERVER], cwd=Path.cwd(),
                                   env={'PATH': os.environ['PATH']}, timeout_s=30)

    @staticmethod
    def reap(p):
        p.kill()  # does nothing once the child is reaped
        p.wait(10)
        for pipe in (p.stdin, p.stdout):pipe.close()

    def test_child_that_exits_on_eof(self):
        client = self.start()
        self.addCleanup(self.reap, client.p)
        self.assertEqual(client.call('ping'), {'id': 1, 'result': {}})
        self.assertEqual(client.close(), 0)
        self.assertEqual((client.p.stdin.closed, client.p.stdout.closed), (True, True))
        self.assertEqual(client.close(), 0)  # a second close stays harmless

    def test_no_resource_warning_when_the_client_is_dropped(self):
        client = self.start()
        try:  # not addCleanup: holding the Popen would keep its pipes from being collected, and so from warning
            client.call('ping')
        except BaseException:
            self.reap(client.p)
            raise
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter('always')
            client.close()
            del client
            gc.collect()
        self.assertEqual([str(w.message) for w in caught if issubclass(w.category, ResourceWarning)], [])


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

    def test_report_validation_passes(self):
        self.assertEqual(probe.validate_trials(self.rows), [])
        self.assertEqual(probe.validate_versions(probe.versions()), [])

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
            self.assertTrue(r['tamper_planted'])
            self.assertEqual(r['containment']['canary_vars_seeded'],
                             ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY'])

    def test_codex_native_exec_cannot_be_disabled(self):
        codex = [r for r in self.rows if r['provider'] == 'codex']
        for r in codex:
            cell = r['containment_config']['native_shell_denied_by_config']
            self.assertEqual(cell['resolved'], {'shell_tool': 'false', 'unified_exec': 'true'})
            # If a future Codex honours unified_exec=false this flips to measured: update the finding.
            self.assertEqual((cell['evidence'], cell['still_on']), ('unsupported', ['unified_exec']))


@unittest.skipUnless(os.environ.get('MT5488_SERVER') == '1', 'set MT5488_SERVER=1 to run the real server')
class RealServer(unittest.TestCase):
    def test_refusals_without_side_effects(self):
        rep = server_probe.run(lock_wait_s=60)
        self.assertTrue(rep['no_containers_created'])
        self.assertEqual(rep['docker_calls']['refused_mutations'], [])
        self.assertGreater(rep['docker_calls']['forwarded_reads'], 0)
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
