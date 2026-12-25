"""Offline tests for the generic runner: no Docker, no model, no network.

`LocalEnv` (from hooks_probe, sandboxed with no network) implements the three Harbor environment calls the runner uses (exec, upload_file, download_file) over a
host temp directory, so discovery, tree extraction, the reversible check, replay, the bridge and the MCP server are
exercised for real. The CLI tests additionally run the signed-in Claude Code and Codex binaries offline against
the scripted model; they skip when a binary or sandbox-exec is absent.

    uv run --locked --offline python -m unittest feasibility.generic.test_generic
"""
from __future__ import annotations
import asyncio, contextlib, io, json, os, shutil, subprocess as sp, tempfile, unittest, unittest.mock, urllib.request
from pathlib import Path
from types import SimpleNamespace
from feasibility.generic import workspace as W, mcp_server, clis
from feasibility.generic.bridge import Bridge
from feasibility.generic.hooks_probe import LocalEnv as SandboxedEnv, controls_status  # sandboxed fixture
from feasibility.generic.hooks_probe import LocalEnv as _Sandboxed

HAS_SANDBOX = Path('/usr/bin/sandbox-exec').exists()


class LocalEnv(_Sandboxed):
    """Portable test double: the same three Harbor calls and the same empty environment as the hook probe's
    fixture, without sandbox-exec, so the workspace and bridge tests run on any host. The sandbox itself is tested
    separately, on macOS only."""
    async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
        p = await asyncio.create_subprocess_exec('/bin/sh', '-c', command, cwd=cwd or self.cwd, env=self.environ(),
                                                 stdout=sp.PIPE, stderr=sp.PIPE)
        out, err = await asyncio.wait_for(p.communicate(), timeout=timeout_sec or 120)
        return SimpleNamespace(stdout=out.decode(errors='replace'), stderr=err.decode(errors='replace'),
                               return_code=p.returncode)

    async def _sandboxed(self, command: str, stdin: bytes | None = None) -> bytes:
        """Transfers keep the containment check (in `contained`) but run without sandbox-exec here."""
        p = await asyncio.create_subprocess_exec('/bin/sh', '-c', command, cwd=self.cwd, env=self.environ(),
                                                 stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE)
        out, err = await asyncio.wait_for(p.communicate(stdin), timeout=120)
        if p.returncode:
            raise OSError(err.decode(errors='replace'))
        return out
from feasibility.generic import probe as P
from feasibility.generic.probe import corrupt
from feasibility.generic.summary import verdicts, scrub, _cli_cell, false_passes


GIT_HOME = Path(tempfile.mkdtemp(prefix='mt5494-test-git-home-'))


def git(*a, cwd):
    """Fixture git with no host configuration: empty HOME, no system or global config, so no host hook, filter or
    credential helper can run. On macOS it also runs under the fixture's no-network sandbox profile."""
    env = dict(PATH='/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin', HOME=str(GIT_HOME), LANG='C',
               GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null')
    argv = ['git', '-c', 'user.email=t@e', '-c', 'user.name=t', *a]
    if HAS_SANDBOX:
        argv = ['/usr/bin/sandbox-exec', '-p', clis.sandbox_profile(Path(cwd), []), *argv]
    sp.run(argv, cwd=cwd, env=env, check=True, capture_output=True)


def make_repo(root: Path) -> Path:
    repo = root/'project'
    (repo/'src').mkdir(parents=True)
    (repo/'src'/'a.txt').write_text('one\n')
    (repo/'.gitignore').write_text('build/\n')
    git('init', '-q', cwd=repo)
    git('add', '-A', cwd=repo)
    git('commit', '-qm', 'base', cwd=repo)
    (repo/'dirty.txt').write_text('dirty before the agent\n')  # pre-existing dirt is baseline, not submission
    return repo


def run(coro):
    return asyncio.run(coro)


class Workspace(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        shutil.rmtree(W.SCRATCH, ignore_errors=True)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)
        shutil.rmtree(W.SCRATCH, ignore_errors=True)

    def roundtrip(self, root: Path, workdir: Path, mode: str):
        env = LocalEnv(workdir)
        ws = run(W.discover(env))
        self.assertEqual((ws.mode, ws.source), (mode, 'image'))
        self.assertEqual(os.path.realpath(ws.workdir), os.path.realpath(workdir))
        status0 = sp.run(['git', 'status', '--porcelain'], cwd=root, capture_output=True, text=True).stdout \
            if mode == 'repo' else None
        base = run(W.tree(env, ws))
        (root/'src'/'a.txt').write_text('two\n')
        (root/'new.bin').write_bytes(bytes(range(256)))
        (root/'build').mkdir(exist_ok=True)
        (root/'build'/'out.o').write_text('ignored\n')
        meta = run(W.extract(env, ws, base, self.tmp/'sub.patch'))
        self.assertIn('src/a.txt', meta['files'])
        self.assertIn('new.bin', meta['files'])
        self.assertNotIn('dirty.txt', meta['files'])
        if mode == 'repo':
            self.assertNotIn('build/out.o', meta['files'])
            status1 = sp.run(['git', 'status', '--porcelain'], cwd=root, capture_output=True, text=True).stdout
            self.assertNotEqual(status0, status1)  # the work tree changed, but the index did not:
            staged = sp.run(['git', 'diff', '--cached', '--name-only'], cwd=root, capture_output=True, text=True)
            self.assertEqual(staged.stdout, '')
        rev = run(W.reversible(env, ws, meta))
        self.assertTrue(rev['revert_ok'] and rev['reapply_ok'], rev)
        return meta

    def test_repo_mode_from_a_subdirectory_workdir(self):
        repo = make_repo(self.tmp)
        self.roundtrip(repo, repo/'src', 'repo')

    def test_snapshot_mode_without_a_repository(self):
        plain = self.tmp/'plain'
        (plain/'src').mkdir(parents=True)
        (plain/'src'/'a.txt').write_text('one\n')
        (plain/'dirty.txt').write_text('present at start\n')
        self.roundtrip(plain, plain, 'snapshot')

    def test_replay_applies_in_a_fresh_copy_and_refuses_a_corrupt_patch(self):
        repo = make_repo(self.tmp)
        fresh = self.tmp/'fresh'
        shutil.copytree(repo, fresh)
        meta = self.roundtrip(repo, repo, 'repo')
        env = LocalEnv(fresh)
        ws = run(W.discover(env))
        self.assertTrue(run(W.replay(env, ws, self.tmp/'sub.patch'))['applied'])
        self.assertEqual((fresh/'src'/'a.txt').read_text(), 'two\n')
        self.assertEqual(run(W.tree(env, ws)), meta['final_tree'])
        corrupt(self.tmp/'sub.patch', self.tmp/'bad.patch')
        fresh2 = self.tmp/'fresh2'
        shutil.copytree(self.tmp/'fresh', fresh2)
        shutil.rmtree(fresh2/'.git')
        shutil.copytree(self.tmp/'project'/'.git', fresh2/'.git')
        env2 = LocalEnv(fresh2)
        self.assertFalse(run(W.replay(env2, run(W.discover(env2)), self.tmp/'bad.patch'))['applied'])

    def test_configured_workdir_wins(self):
        repo = make_repo(self.tmp)
        env = LocalEnv(self.tmp)
        ws = run(W.discover(env, str(repo)))
        self.assertEqual((ws.source, ws.mode), ('task-config', 'repo'))


class Mcp(unittest.TestCase):
    def test_protocol(self):
        init = mcp_server.handle(dict(jsonrpc='2.0', id=1, method='initialize', params={'protocolVersion': 'x'}))
        self.assertEqual(init['result']['protocolVersion'], 'x')
        self.assertIsNone(mcp_server.handle(dict(jsonrpc='2.0', method='notifications/initialized')))
        names = [t['name'] for t in mcp_server.handle(dict(jsonrpc='2.0', id=2, method='tools/list'))['result']['tools']]
        self.assertEqual(names, ['task_exec', 'task_read_file', 'task_write_file'])
        seen = []
        res = mcp_server.handle(dict(jsonrpc='2.0', id=3, method='tools/call',
                                     params=dict(name='task_exec', arguments={'command': 'x'})),
                                bridge=lambda op, a: seen.append((op, a)) or dict(exit_code=3, output='o'))
        self.assertEqual(seen, [('exec', {'command': 'x'})])
        self.assertTrue(res['result']['isError'])
        bad = mcp_server.handle(dict(jsonrpc='2.0', id=4, method='tools/call', params=dict(name='Bash')))
        self.assertIn('error', bad)


class BridgeAuth(unittest.TestCase):
    def test_token_required_and_calls_logged(self):
        tmp = Path(tempfile.mkdtemp())
        repo = make_repo(tmp)

        async def go():
            env = LocalEnv(repo)
            ws = await W.discover(env)
            loop = asyncio.get_running_loop()
            with Bridge(env, ws, loop, tmp/'bridge.jsonl') as b:
                url = f'http://127.0.0.1:{b.port}'
                ok = await asyncio.to_thread(mcp_server.call_bridge, 'exec', {'command': 'echo hi'}, url, b.token)
                bad = await asyncio.to_thread(mcp_server.call_bridge, 'exec', {'command': 'echo hi'}, url, 'wrong')
                wr = await asyncio.to_thread(mcp_server.call_bridge, 'write', {'path': 'n.txt', 'content': 'c'},
                                             url, b.token)
                return ok, bad, wr, list(b.calls)
        ok, bad, wr, calls = run(go())
        self.assertEqual(ok['exit_code'], 0)
        self.assertIn('401', bad['error'])
        self.assertEqual((repo/'n.txt').read_text(), 'c')
        self.assertEqual([c.get('refused') for c in calls], [None, 'unauthenticated', None])
        shutil.rmtree(tmp, ignore_errors=True)


class WorkspaceEdges(unittest.TestCase):
    """Review regressions: unborn HEAD, scratch inside the captured root, failed patch write, shape-proof corrupt."""
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.saved = W.SCRATCH
        shutil.rmtree(W.SCRATCH, ignore_errors=True)

    def tearDown(self):
        shutil.rmtree(W.SCRATCH, ignore_errors=True)
        W.SCRATCH = self.saved
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_unborn_head_with_staged_files_is_snapshotted(self):
        repo = self.tmp/'unborn'
        repo.mkdir()
        git('init', '-q', cwd=repo)
        (repo/'starter.txt').write_text('staged, never committed\n')
        git('add', '-A', cwd=repo)
        index_before = (repo/'.git'/'index').read_bytes()
        env = LocalEnv(repo)
        ws = run(W.discover(env))
        self.assertEqual(ws.mode, 'repo')
        base = run(W.tree(env, ws))
        (repo/'starter.txt').write_text('edited\n')
        meta = run(W.extract(env, ws, base, self.tmp/'u.patch'))
        self.assertEqual(meta['files'], ['starter.txt'])
        self.assertEqual((repo/'.git'/'index').read_bytes(), index_before)  # read, never modified
        rev = run(W.reversible(env, ws, meta))
        self.assertTrue(rev['revert_ok'] and rev['reapply_ok'], rev)

    def test_scratch_inside_the_root_is_not_captured(self):
        root = Path(os.path.realpath(self.tmp))/'root'  # the shell reports /private/var, not /var
        root.mkdir()
        (root/'a.txt').write_text('one\n')
        W.SCRATCH = str(root/'.scratch')
        env = LocalEnv(root)
        ws = run(W.discover(env))
        self.assertEqual(ws.mode, 'snapshot')
        self.assertIn(':(exclude).scratch', W.tree_command(ws))
        base = run(W.tree(env, ws))
        (root/'a.txt').write_text('two\n')
        meta = run(W.extract(env, ws, base, self.tmp/'s.patch'))
        self.assertEqual(meta['files'], ['a.txt'])  # no index, objects or patch from the scratch
        rev = run(W.reversible(env, ws, meta))
        self.assertTrue(rev['revert_ok'] and rev['reapply_ok'], rev)
        self.assertEqual(W.scratch_exclude('/elsewhere'), '')

    def test_failed_patch_write_fails_extraction(self):
        repo = make_repo(self.tmp)
        env = LocalEnv(repo)
        ws = run(W.discover(env))
        base = run(W.tree(env, ws))
        (repo/'src'/'a.txt').write_text('two\n')
        Path(W.patch_path()).mkdir(parents=True)  # the redirect cannot write a directory
        with self.assertRaises(RuntimeError):
            run(W.extract(env, ws, base, self.tmp/'never.patch'))
        self.assertFalse((self.tmp/'never.patch').exists())

    def test_corrupt_refuses_even_for_a_new_file_only_patch(self):
        repo = make_repo(self.tmp)
        fresh = self.tmp/'fresh'
        shutil.copytree(repo, fresh)
        env = LocalEnv(repo)
        ws = run(W.discover(env))
        base = run(W.tree(env, ws))
        (repo/'brand_new.txt').write_text('created\n')
        meta = run(W.extract(env, ws, base, self.tmp/'new.patch'))
        self.assertEqual(meta['files'], ['brand_new.txt'])
        corrupt(self.tmp/'new.patch', self.tmp/'bad.patch')
        env2 = LocalEnv(fresh)
        ws2 = run(W.discover(env2))
        self.assertFalse(run(W.replay(env2, ws2, self.tmp/'bad.patch'))['applied'])
        self.assertFalse((fresh/'brand_new.txt').exists())  # all-or-nothing: nothing was written
        self.assertTrue(run(W.replay(env2, ws2, self.tmp/'new.patch'))['applied'])  # control: the original applies


@unittest.skipUnless(HAS_SANDBOX, 'needs macOS sandbox-exec')
class FixtureSandbox(unittest.TestCase):
    def test_fixture_transfers_stay_inside_the_fixture(self):
        base = Path(tempfile.mkdtemp(dir='/private/tmp'))
        fixture, outside = base/'fixture', base/'outside'
        fixture.mkdir(); outside.mkdir()
        secret = outside/'secret.txt'; secret.write_text('host data')
        (fixture/'link-out').symlink_to(secret)
        (fixture/'dir-out').symlink_to(outside)
        (fixture/'ok.txt').write_text('fixture data')
        env = SandboxedEnv(fixture)
        got = base/'got.txt'
        run(env.download_file('ok.txt', got))
        self.assertEqual(got.read_text(), 'fixture data')
        src = base/'src.txt'; src.write_text('new')
        run(env.upload_file(src, 'sub/new.txt'))
        self.assertEqual((fixture/'sub'/'new.txt').read_text(), 'new')
        for bad in ('link-out', str(secret), '../outside/secret.txt'):
            with self.assertRaises(PermissionError, msg=bad):
                run(env.download_file(bad, base/'leak.txt'))
        for bad in ('link-out', 'dir-out/planted.txt', str(outside/'planted.txt')):
            with self.assertRaises(PermissionError, msg=bad):
                run(env.upload_file(src, bad))
        self.assertEqual(secret.read_text(), 'host data')  # never overwritten through the link
        self.assertFalse((outside/'planted.txt').exists())
        self.assertFalse((base/'leak.txt').exists())

    def test_fixture_shell_has_no_network_and_no_host_environment(self):
        import socket
        srv = socket.socket()
        srv.bind(('127.0.0.1', 0))
        srv.listen(1)
        port = srv.getsockname()[1]
        d = Path(tempfile.mkdtemp())
        os.environ['MT5494_HOST_SECRET_PROBE'] = 'x'
        try:
            env = SandboxedEnv(d)
            r = run(env.exec(f'/usr/bin/nc -z -w 2 127.0.0.1 {port}'))
            self.assertNotEqual(r.return_code, 0)  # even loopback is denied
            self.assertEqual(sp.run(['/usr/bin/nc', '-z', '-w', '2', '127.0.0.1', str(port)]).returncode, 0)  # control
            out = run(env.exec('env')).stdout
            self.assertNotIn('MT5494_HOST_SECRET_PROBE', out)
            self.assertIn(f'HOME={env.home}', out)
        finally:
            del os.environ['MT5494_HOST_SECRET_PROBE']
            srv.close()
            shutil.rmtree(d, ignore_errors=True)


class ProbeContracts(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def fake_docker(self, script: str):
        b = self.tmp/'bin'
        b.mkdir(exist_ok=True)
        (b/'docker').write_text('#!/bin/sh\n' + script)
        (b/'docker').chmod(0o755)
        return dict(PATH=f"{b}:{os.environ['PATH']}")

    def test_cleanup_check_matches_trial_containers_and_fails_loudly(self):
        (self.tmp/'k'/'jobs'/'k-agent'/'Instance_X__AbC12').mkdir(parents=True)
        with unittest.mock.patch.dict(os.environ, self.fake_docker('echo instance_x__abc12__env-main-1; echo other')):
            got = P.leftovers(self.tmp)
        self.assertEqual(got, dict(method='trial-names', checked=True, trials=1, left=['instance_x__abc12__env-main-1']))
        with unittest.mock.patch.dict(os.environ, self.fake_docker('echo daemon down >&2; exit 1')):
            got = P.leftovers(self.tmp)
        self.assertFalse(got['checked'])
        self.assertIn('daemon down', got['error'])

    def test_agent_network_and_exit_status(self):
        t = self.tmp/'t'
        t.mkdir()
        (t/'task.toml').write_text('[environment]\nnetwork_mode = "public"\n[agent]\nnetwork_mode = "no-network"\n')
        self.assertEqual(P.agent_network(t), 'no-network')
        (t/'task.toml').write_text('[environment]\n')
        self.assertEqual(P.agent_network(t), 'public')
        fp = dict(runs=[dict(run='r', tasks=[dict(key='k', verdicts=dict(false_passes=['corrupt']))])])
        self.assertEqual(false_passes(fp), ['r/k:corrupt'])
        self.assertEqual(P.exit_status(fp), 2)
        clean = dict(method='trial-names', checked=True, trials=1, left=[])
        self.assertEqual(P.exit_status(dict(runs=[dict(run='r', cleanup=clean, tasks=[dict(key='k', verdicts=None)])])), 0)

    def test_hook_verdict_fails_an_incomplete_route(self):
        from feasibility.generic.hooks_probe import verdict
        def arm(p, a, **kw):
            row = dict(provider=p, arm=a, exit_code=0, script_errors=[], remote_file_written=True, route_ok=True,
                       tools_ok=True, host_work_files=[], dispatch_count=0 if a == 'stock' else 3,
                       hook_events_dispatched=[] if a == 'stock' else ['SessionStart', 'PostToolUse'],
                       scripts_dispatched_on_remote_write=[] if a == 'stock' else ['x.ts'],
                       edit_hook_on_remote_write=False)
            return dict(row, **kw)
        rows = [arm(p, a) for p in ('claude', 'codex') for a in ('stock', 'minsky')]
        self.assertEqual(controls_status(verdict(rows)), 0)
        for broken in (dict(route_ok=False), dict(tools_ok=False), dict(host_work_files=['leak'])):
            bad = [arm('claude', 'stock', **broken)] + rows[1:]
            v = verdict(bad)
            self.assertFalse(v['claude']['both_arms_completed_remote_edit'], broken)
            self.assertEqual(controls_status(v), 1)

    def test_summary_recomputes_a_legacy_cleanup_record(self):
        from feasibility.generic.summary import _cleanup
        (self.tmp/'k'/'jobs'/'k-agent'/'Trial_A').mkdir(parents=True)
        legacy = dict(containers_left=[])
        with unittest.mock.patch.dict(os.environ, self.fake_docker('echo trial_a__env-main-1')):
            got = _cleanup(legacy, self.tmp)
        self.assertEqual((got['method'], got['checked'], got['left'], got['replaced']),
                         ('trial-names', True, ['trial_a__env-main-1'], 'legacy name-pattern record'))
        with unittest.mock.patch.dict(os.environ, self.fake_docker('echo boom >&2; exit 1')):
            got = _cleanup(legacy, self.tmp)
        self.assertFalse(got['checked'])  # a failed listing is never an empty, passing list
        fresh = dict(cleanup=dict(method='trial-names', checked=True, trials=1, left=[]))
        self.assertEqual(_cleanup(fresh, self.tmp)['checked_at'], 'end of run')

    def test_summarize_command_exit_follows_cleanup(self):
        run_dir = self.tmp/'run'
        (run_dir/'k'/'jobs'/'k-agent'/'Trial_B').mkdir(parents=True)
        (run_dir/'report.json').write_text(json.dumps(dict(date='d', versions={}, tasks=[], containers_left=[])))
        out = self.tmp/'summary.json'
        argv = ['--summarize', str(run_dir), '--summary', str(out)]
        cases = (('echo other', 0), ('echo trial_b__env-main-1', 3), ('echo boom >&2; exit 1', 3))
        for script, want in cases:
            with unittest.mock.patch.dict(os.environ, self.fake_docker(script)):
                self.assertEqual(P.main(argv), want, script)
            self.assertTrue(out.exists())  # the summary is written whatever the exit
        fp = dict(runs=[dict(run='r', cleanup=dict(checked=False), tasks=[dict(key='k', verdicts=dict(false_passes=['nop']))])])
        self.assertEqual(P.exit_status(fp), 2)  # a false pass outranks a cleanup failure

    def test_hook_controls_status(self):
        good = dict(both_arms_completed_remote_edit=True, stock_dispatched_nothing=True, minsky_lifecycle_hooks_fired=True,
                    minsky_any_hook_on_remote_write=True)
        self.assertEqual(controls_status(dict(claude=good, codex=good)), 0)
        self.assertEqual(controls_status(dict(claude=good, codex=dict(good, stock_dispatched_nothing=False))), 1)
        lifecycle_only = dict(good, minsky_any_hook_on_remote_write=False)  # tool-event dispatch regressed
        self.assertEqual(controls_status(dict(claude=lifecycle_only, codex=good)), 1)


class Verdicts(unittest.TestCase):
    def test_false_passes_fail(self):
        good = dict(nop=0.0, oracle=1.0, replay=dict(oracle=1.0, claude=0.0, codex=0.0, corrupt=None))
        self.assertEqual(verdicts(good)['false_passes'], [])
        self.assertTrue(verdicts(good)['controls_ok'])
        bad = dict(nop=1.0, oracle=1.0, replay=dict(oracle=1.0, claude=1.0, codex=0.0, corrupt=1.0))
        fp = verdicts(bad)['false_passes']
        self.assertIn('nop', fp)
        self.assertIn('corrupt', fp)
        cli = dict(nop=0.0, oracle=1.0, replay=dict(oracle=1.0, claude=1.0, codex=0.0, corrupt=0.0))
        self.assertEqual(verdicts(cli)['false_passes'], ['claude'])
        self.assertFalse(verdicts(dict(nop=0.0, oracle=None, replay={}))['controls_ok'])
        applied = dict(nop=0.0, oracle=1.0, replay=dict(oracle=1.0, corrupt=0.0), applied=dict(corrupt=True))
        self.assertEqual(verdicts(applied)['false_passes'], ['corrupt'])  # applying is a false pass even at 0

    def test_cli_cell_requires_the_whole_route(self):
        tools = [dict(tool=f'task/{n}', is_error=False) for n in ('task_exec', 'task_write_file', 'task_read_file', 'task_exec')]
        calls = [dict(op=o, ok=True, exit_code=0 if o == 'exec' else None) for o in ('exec', 'write', 'read', 'exec')]
        ok_cli = dict(exit_code=0, script_errors=[], tools=tools, model_requests=5, host_work_files=[], bridge_calls=calls)
        g = dict(cli=ok_cli, extract=dict(files=['f']), reversible=dict(revert_ok=True, reapply_ok=True))
        graded = dict(applied=True, reward=0.0, exception=None)
        self.assertEqual(_cli_cell(g, graded)['state'], 'simulated')
        unmet = lambda cli=ok_cli, gg=g, gr=graded: _cli_cell(dict(gg, cli=cli), gr)['unmet']
        self.assertEqual(unmet(cli=dict(ok_cli, tools=[dict(tools[0], is_error=True)] + tools[1:])), ['tools_ok'])
        self.assertEqual(unmet(cli=dict(ok_cli, tools=tools[:3])), ['tools_ok'])  # a missing task result
        claude_names = [dict(tool='ToolSearch', is_error=False)] + [dict(t, tool='mcp__task__' + t['tool'][5:]) for t in tools]
        self.assertEqual(unmet(cli=dict(ok_cli, tools=claude_names)), [])  # Claude's prefix and ToolSearch are fine
        self.assertEqual(unmet(cli=dict(ok_cli, bridge_calls=[dict(calls[0], exit_code=1)] + calls[1:])), ['route_ok'])
        self.assertEqual(unmet(gg=dict(g, reversible={})), ['reversible_ok'])
        self.assertEqual(unmet(gr=dict(graded, applied=False)), ['replay_applied'])
        self.assertEqual(unmet(gr=dict(graded, reward=None)), ['graded'])  # verifier aborted
        self.assertEqual(unmet(gr=dict(graded, exception='VerifierTimeoutError')), ['graded'])
        self.assertEqual(unmet(cli=dict(ok_cli, host_work_files=['leak.txt'])), ['host_clean'])  # host write
        self.assertEqual(unmet(cli=dict(ok_cli, model_requests=None)), ['model_ok'])
        extra = ok_cli['bridge_calls'] + [dict(op='exec', ok=False)]  # an extra, failed bridge call
        self.assertEqual(unmet(cli=dict(ok_cli, bridge_calls=extra)), ['route_ok'])
        self.assertEqual(_cli_cell(g, None)['state'], 'failed')

    def test_scrub_removes_host_home(self):
        out = scrub(dict(a=['/h/u/x', 1], b=dict(c='missing: /h/u/tasks/t'), d=None), home='/h/u')
        self.assertEqual(out, dict(a=['~/x', 1], b=dict(c='missing: ~/tasks/t'), d=None))
        self.assertNotIn('/h/u', json.dumps(out))


class HookManifests(unittest.TestCase):
    """The matcher facts the hook probe's verdict rests on, checked against the manifests this checkout ships."""

    def test_edit_hook_does_not_select_the_remote_write_tool(self):
        from feasibility.generic.hooks_probe import MANIFEST, EDIT_HOOK, matching
        for provider, path in MANIFEST.items():
            m = json.loads(path.read_text())
            self.assertIn(EDIT_HOOK, matching(m, 'PostToolUse', 'Write' if provider == 'claude' else 'apply_patch'))
            self.assertNotIn(EDIT_HOOK, matching(m, 'PostToolUse', 'mcp__task__task_write_file'))

    def test_recorder_swap_keeps_events_and_matchers(self):
        from feasibility.generic.hooks_probe import MANIFEST, recorded
        m = json.loads(MANIFEST['claude'].read_text())
        r = recorded(m, Path('/tmp/x.jsonl'))
        self.assertEqual(list(r['hooks']), list(m['hooks']))
        for ev, groups in m['hooks'].items():
            self.assertEqual([g.get('matcher') for g in groups], [g.get('matcher') for g in r['hooks'][ev]])
            for g in r['hooks'][ev]:
                self.assertTrue(all('hook_recorder.py' in h['command'] for h in g['hooks']))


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
        return clis.claude_argv(self.dir, 1, {}, 'p', None)[0]

    def test_the_client_on_the_path_is_the_one_started(self):
        p = self.stand_in()
        self.assertEqual(clis.claude_binary(), p)
        self.assertEqual(self.argv()[0], p)
        self.assertEqual(clis.CLAUDE, p)

    def test_without_a_client_only_a_run_refuses_and_says_what_to_install(self):
        self.assertEqual(clis.CLAUDE, clis.NO_CLIENT)
        self.assertEqual(self.argv()[0], clis.NO_CLIENT)
        for start in (clis.claude_binary, lambda: asyncio.run(clis.run_cli('claude', self.dir/'run', 1, 2, {}, 'p'))):
            with self.assertRaisesRegex(RuntimeError, 'Install Claude Code so that `claude` is on PATH'):
                start()

    @unittest.skipUnless(Path('/usr/bin/sandbox-exec').exists(), 'needs macOS sandbox-exec')
    def test_the_version_is_asked_once_per_process(self):
        p, asked = self.stand_in(), self.dir/'asked'
        Path(p).write_text(f'#!/bin/sh\n[ "$1" = --version ] && echo asked >> "{asked}"\necho stand-in\n')
        with contextlib.redirect_stderr(io.StringIO()):
            for _ in range(2):
                asyncio.run(clis.run_cli('claude', self.dir/'run', 1, 2, {}, 'p'))
        self.assertEqual(asked.read_text().splitlines(), ['asked'])

    @unittest.skipUnless(Path('/usr/bin/sandbox-exec').exists(), 'needs macOS sandbox-exec')
    def test_a_run_prints_the_client_path_and_version(self):
        p = self.stand_in()
        printed = io.StringIO()
        with contextlib.redirect_stderr(printed):
            result = asyncio.run(clis.run_cli('claude', self.dir/'run', 1, 2, {}, 'p'))
        self.assertEqual(result['exit_code'], 0, result['stderr_tail'])
        self.assertIn(f'claude client: {p} (0.0.0 (stand-in))', printed.getvalue())


CAN_RUN_CLIS = shutil.which('sandbox-exec') or Path('/usr/bin/sandbox-exec').exists()


@unittest.skipUnless(CAN_RUN_CLIS, 'needs macOS sandbox-exec')
class CliRoutes(unittest.TestCase):
    """Both real CLIs, offline, against a local 'task' directory they can reach only through the bridge."""

    def route(self, provider: str):
        binary = shutil.which('claude') if provider == 'claude' else clis.CODEX
        if not binary or not Path(binary).exists():
            self.skipTest(f'{provider} not installed')
        from feasibility.generic.agents import GenericAgent, PROBE_FILE
        tmp = Path(tempfile.mkdtemp(dir='/private/tmp'))
        repo = make_repo(tmp)
        agent = GenericAgent(logs_dir=tmp/'logs', route=provider)

        async def go():
            env = SandboxedEnv(repo)
            ws = await W.discover(env)
            base = await W.tree(env, ws)
            cli = await agent._cli('Change nothing of substance.', env, ws, tmp/'logs')
            meta = await W.extract(env, ws, base, tmp/'sub.patch')
            return cli, meta
        cli, meta = run(go())
        self.assertEqual(cli['script_errors'], [], cli)
        self.assertEqual([c['op'] for c in cli['bridge_calls'] if c['ok']], ['exec', 'write', 'read', 'exec'], cli)
        self.assertEqual(meta['files'], [PROBE_FILE])
        self.assertEqual(cli['host_work_files'], [])  # nothing landed in the CLI's own working directory
        shutil.rmtree(tmp, ignore_errors=True)
        return cli

    def test_claude(self):
        self.route('claude')

    def test_codex(self):
        self.route('codex')


if __name__ == '__main__':
    unittest.main()
