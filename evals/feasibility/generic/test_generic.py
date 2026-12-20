"""Offline tests for the generic runner: no Docker, no model, no network.

`LocalEnv` implements the three Harbor environment calls the runner uses (exec, upload_file, download_file) over a
host temp directory, so discovery, tree extraction, the reversible check, replay, the bridge and the MCP server are
exercised for real. The CLI tests additionally run the signed-in Claude Code and Codex binaries offline against
the scripted model; they skip when a binary or sandbox-exec is absent.

    uv run --locked --offline python -m unittest feasibility.generic.test_generic
"""
from __future__ import annotations
import asyncio, json, os, shutil, subprocess as sp, tempfile, unittest, urllib.request
from pathlib import Path
from types import SimpleNamespace
from feasibility.generic import workspace as W, mcp_server, clis
from feasibility.generic.bridge import Bridge
from feasibility.generic.probe import corrupt
from feasibility.generic.summary import verdicts, scrub


class LocalEnv:
    def __init__(self, cwd: Path):
        self.cwd = cwd
        self.task_env_config = SimpleNamespace(workdir=None)

    async def exec(self, command, cwd=None, env=None, timeout_sec=None, user=None):
        p = await asyncio.create_subprocess_shell(command, cwd=cwd or self.cwd, stdout=sp.PIPE, stderr=sp.PIPE)
        out, err = await asyncio.wait_for(p.communicate(), timeout=timeout_sec or 120)
        return SimpleNamespace(stdout=out.decode(), stderr=err.decode(), return_code=p.returncode)

    async def upload_file(self, source_path, target_path):
        Path(target_path).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source_path, target_path)

    async def download_file(self, source_path, target_path):
        shutil.copyfile(source_path, target_path)


def git(*a, cwd):
    sp.run(['git', '-c', 'user.email=t@e', '-c', 'user.name=t', *a], cwd=cwd, check=True, capture_output=True)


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


CAN_RUN_CLIS = shutil.which('sandbox-exec') or Path('/usr/bin/sandbox-exec').exists()


@unittest.skipUnless(CAN_RUN_CLIS, 'needs macOS sandbox-exec')
class CliRoutes(unittest.TestCase):
    """Both real CLIs, offline, against a local 'task' directory they can reach only through the bridge."""

    def route(self, provider: str):
        binary = clis.CLAUDE if provider == 'claude' else clis.CODEX
        if not Path(binary).exists():
            self.skipTest(f'{provider} not installed')
        from feasibility.generic.agents import GenericAgent, PROBE_FILE
        tmp = Path(tempfile.mkdtemp(dir='/private/tmp'))
        repo = make_repo(tmp)
        agent = GenericAgent(logs_dir=tmp/'logs', route=provider)

        async def go():
            env = LocalEnv(repo)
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
