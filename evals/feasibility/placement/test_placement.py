"""Regression tests for the mt#5489 placement probe. Offline, no Docker, no CLIs:
uv run --locked --offline python -m unittest feasibility.placement.test_placement  (from evals/)

The live experiment is probe.py; these pin its pieces and the committed summary it produced.
"""
import asyncio, contextlib, hashlib, io, json, os, sys, tempfile, unittest, unittest.mock, urllib.request
from pathlib import Path
from feasibility.placement import adapters, clis
from feasibility.placement.fake_models import AnthropicServer, Script, _output_text

HERE = Path(__file__).parent


class Vendored(unittest.TestCase):
    def test_files_are_the_pinned_reference_with_only_the_import_prefix_rewritten(self):
        pinned = json.loads((HERE/'asp_ref'/'PINNED.json').read_text())
        new, old = pinned['rewrite'][1].encode(), pinned['rewrite'][0].encode()
        for name, digest in pinned['files'].items():
            original = (HERE/'asp_ref'/name).read_bytes().replace(new, old)
            self.assertEqual(hashlib.sha256(original).hexdigest(), digest, name)


class Adapter(unittest.TestCase):
    def test_host_cwd_maps_onto_the_task_workspace(self):
        with tempfile.TemporaryDirectory() as d:
            (Path(d)/'src').mkdir()
            self.assertEqual(adapters.map_cwd(d, '/app', d), '/app')
            self.assertEqual(adapters.map_cwd(f'{d}/src', '/app', d), '/app/src')

    def test_a_cwd_outside_the_mapped_root_is_refused_not_guessed(self):
        with tempfile.TemporaryDirectory() as d, tempfile.TemporaryDirectory() as other:
            with self.assertRaises(ValueError):
                adapters.map_cwd(other, '/app', d)

    def test_shell_adapter_without_a_command_exits_125(self):
        self.assertEqual(adapters.shell([]), 125)


class ClientResolution(unittest.TestCase):
    """The Claude Code client is found by name on PATH. A stand-in plays it: the real client is never started."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir='/private/tmp' if Path('/private/tmp').is_dir() else None)
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name).resolve()
        only_this_dir = unittest.mock.patch.dict(os.environ, {'PATH': str(self.dir)})
        only_this_dir.start()
        self.addCleanup(only_this_dir.stop)

    def stand_in(self) -> str:
        p = self.dir/'claude'
        p.write_text('#!/bin/sh\necho "0.0.0 (stand-in)"\n')
        p.chmod(0o755)
        return str(p)

    def argv(self) -> list:
        return clis.claude_argv(clis.Run(self.dir/'run'), 1, 'none')[0]

    def test_the_client_on_the_path_is_the_one_started(self):
        p = self.stand_in()
        self.assertEqual(clis.claude_binary(), p)
        self.assertEqual(self.argv()[0], p)
        self.assertEqual(clis.CLAUDE, p)

    def test_without_a_client_only_a_run_refuses_and_says_what_to_install(self):
        self.assertEqual(clis.CLAUDE, clis.NO_CLIENT)
        self.assertEqual(self.argv()[0], clis.NO_CLIENT)
        for start in (clis.claude_binary, lambda: asyncio.run(clis.run_cli('claude', clis.Run(self.dir/'run'), 1, None, 'none'))):
            with self.assertRaisesRegex(RuntimeError, 'Install Claude Code so that `claude` is on PATH'):
                start()

    @unittest.skipUnless(Path('/usr/bin/sandbox-exec').exists(), 'needs macOS sandbox-exec')
    def test_the_version_is_asked_once_per_process(self):
        p, asked = self.stand_in(), self.dir/'asked'
        Path(p).write_text(f'#!/bin/sh\n[ "$1" = --version ] && echo asked >> "{asked}"\necho stand-in\n')
        with contextlib.redirect_stderr(io.StringIO()):
            for _ in range(2):
                asyncio.run(clis.run_cli('claude', clis.Run(self.dir/'run'), 1, None, 'none'))
        self.assertEqual(asked.read_text().splitlines(), ['asked'])

    @unittest.skipUnless(Path('/usr/bin/sandbox-exec').exists(), 'needs macOS sandbox-exec')
    def test_a_run_prints_the_client_path_and_version(self):
        p = self.stand_in()
        printed = io.StringIO()
        with contextlib.redirect_stderr(printed):
            result = asyncio.run(clis.run_cli('claude', clis.Run(self.dir/'run'), 1, None, 'none'))
        self.assertEqual(result['exit_code'], 0, result['stderr_tail'])
        self.assertIn(f'claude client: {p} (0.0.0 (stand-in))', printed.getvalue())


class Sandbox(unittest.TestCase):
    def test_profile_denies_network_except_named_loopback_ports_and_real_credential_stores(self):
        p = clis.sandbox_profile(Path('/tmp/run'), [1234, 5678], [Path('/tmp/run/secret')])
        self.assertIn('(deny network*)', p)
        self.assertIn('(allow network-outbound (remote ip "localhost:1234"))', p)
        self.assertIn('(allow network-outbound (remote ip "localhost:5678"))', p)
        self.assertNotIn('remote ip "*', p)
        self.assertNotIn('local ip', p)  # a local-address allow also admits outbound to ANY loopback port
        for real in ('.claude', '.codex', 'Library/Keychains', '.claude.json', '/tmp/run/secret'):
            self.assertIn(real, p)


class FakeModel(unittest.TestCase):
    def test_anthropic_server_streams_the_scripted_tool_call_and_records_registration(self):
        script = Script([lambda o, t: ('Bash', {'command': 'echo hi'})])
        with AnthropicServer(script) as s:
            body = json.dumps({'model': 'm', 'stream': True, 'messages': [{'role': 'user', 'content': 'x'}],
                               'tools': [{'name': 'Bash'}, {'name': 'Read'}]}).encode()
            req = urllib.request.Request(f'http://127.0.0.1:{s.port}/v1/messages', body,
                                         {'content-type': 'application/json'})
            text = urllib.request.urlopen(req, timeout=10).read().decode()
        self.assertIn('"tool_use"', text)
        self.assertIn('echo hi', text)
        self.assertEqual(s.advertised(), {'Bash', 'Read'})

    def test_a_step_whose_tool_is_not_advertised_is_recorded_not_raised(self):
        script = Script([lambda o, t: (_ for _ in ()).throw(LookupError('task_exec was not advertised'))])
        self.assertIsNone(script.next_call(0, '', []))
        self.assertIn('not advertised', script.errors[0])

    def test_codex_tool_output_is_reduced_to_text(self):
        self.assertEqual(_output_text(json.dumps([{'type': 'input_text', 'text': 'a\nb'}])), 'a\nb')
        self.assertEqual(_output_text('plain'), 'plain')


class ContainerInit(unittest.TestCase):
    def test_a_container_whose_setup_fails_is_removed_before_the_error_propagates(self):
        from unittest import mock
        from feasibility.placement import docker_env
        calls = []

        def fake(*args, **kw):
            calls.append(args[0])
            if args[0] == 'exec':
                raise RuntimeError('docker exec failed: simulated')
            return mock.Mock(returncode=0, stdout=b'', stderr=b'')
        with mock.patch.object(docker_env, '_docker', fake):
            with self.assertRaises(RuntimeError):
                with docker_env.TaskContainer('img', 'rid'):
                    self.fail('body must not run')
        self.assertEqual(calls, ['run', 'exec', 'rm'])


@unittest.skipUnless(sys.platform == 'darwin', 'sandbox-exec is macOS')
class SandboxNetwork(unittest.TestCase):
    def test_only_the_named_loopback_port_is_reachable(self):
        from feasibility.placement.probe import sandbox_network
        with tempfile.TemporaryDirectory() as d:
            r = sandbox_network(Path(d))
        self.assertEqual(r['allowed_port'], 'connected')
        self.assertTrue(r['unrelated_loopback_port'].startswith('refused'), r)


@unittest.skipUnless(sys.platform == 'darwin', 'the refusal being pinned is macOS userland')
class MacRefusal(unittest.TestCase):
    def test_asp_preflight_refuses_the_mac_host(self):
        from feasibility.placement.probe import host_preflight
        with tempfile.TemporaryDirectory() as d:
            r = asyncio.run(host_preflight(Path(d)))
        self.assertEqual((r['status'], r['code']), ('refused', 'unsupported'))


class CommittedSummary(unittest.TestCase):
    """The dated evidence the README cites. Re-generate with probe.py --summary."""
    s = json.loads((HERE/'summary.json').read_text())

    def test_both_fixtures_and_both_providers_graded_fresh(self):
        pairs = {(t['fixture'], t['provider'], t['route']) for t in self.s['trials']}
        self.assertEqual(pairs, {(f, p, r) for f in ('python-src', 'node-package')
                                 for p, r in (('claude', 'shell'), ('claude', 'mcp'), ('codex', 'mcp'))})
        for t in self.s['trials']:
            self.assertEqual((t['public_before'], t['public_after'], t['grade'], t['grade_unpatched']), (1, 0, 1, 0), t)
            self.assertTrue(t['grader_absent_until_grading'])

    def test_sandbox_network_control_was_measured(self):
        self.assertEqual(self.s['sandbox_network']['allowed_port'], 'connected')
        self.assertTrue(self.s['sandbox_network']['unrelated_loopback_port'].startswith('refused'))

    def test_cleanup_and_no_secret_or_host_path_in_the_summary(self):
        self.assertEqual(self.s['cleanup'], {'probe_containers_left': [], 'reservation_file_left': False})
        text = json.dumps(self.s)
        self.assertNotIn(clis.SYNTH_PROVIDER_KEY, text)
        self.assertNotIn('MT5489_HOST_SECRET_CANARY', text)
        self.assertNotIn(str(Path.home()), text)
        for p in self.s['boundary'].values():
            self.assertEqual(p['synthetic_secrets_found_in_container'], [])


if __name__ == '__main__':
    unittest.main()
