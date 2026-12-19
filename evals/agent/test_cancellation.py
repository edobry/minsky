"""Offline fixtures for mt#5458: multi-result Claude accounting, sleep-aware client deadlines,
cancellation that keeps usage, and reaping the model session's process group. No model, Docker or quota."""
import asyncio, json, os, signal, subprocess as sp, sys, tempfile, textwrap, time, unittest
from pathlib import Path
from agent import accounting as acct
from agent import adapter
from agent import client

AGENT = Path(__file__).resolve().parent


def seg(cr, out, inp=2, cw=10):
    return dict(input_tokens=inp, output_tokens=out, cache_read_input_tokens=cr, cache_creation_input_tokens=cw)


def cumulative(inp, cr, cw, out, model='claude-opus-5-5'):
    return {model: dict(inputTokens=inp, cacheReadInputTokens=cr, cacheCreationInputTokens=cw, outputTokens=out)}


def result(usage, model_usage, usd, turns=1, subtype='success'):
    return dict(type='result', subtype=subtype, is_error=False, num_turns=turns, usage=usage,
                modelUsage=model_usage, total_cost_usd=usd)


def msg(mid, cr=100, out=5):
    return dict(type='assistant', message=dict(id=mid, model='claude-opus-5-5', usage=seg(cr, out)))


INIT = dict(type='system', subtype='init', model='claude-opus-5-5', apiKeySource='none', session_id='s',
            tools=[], mcp_servers=[])

# The token counts of trial WgCMBLp's five results (no trace content). Per-segment `usage`, cumulative
# `modelUsage` and `total_cost_usd`, as Claude Code 2.x reports them.
SEGMENTS = [(68, 3548333, 117720, 16317, 1.9780386), (4, 265620, 1674, 255, 2.0496706),
            (2, 133849, 947, 46, 2.0849444), (24, 1642957, 4155, 3881, 2.5244918), (6, 420220, 2110, 778, 2.6409998)]


def observed_trial():
    ev, run = [INIT], [0, 0, 0, 0]
    for i, (inp, cr, cw, out, usd) in enumerate(SEGMENTS):
        run = [run[0] + inp, run[1] + cr, run[2] + cw, run[3] + out]
        ev += [INIT, msg(f'm{i}'), result(seg(cr, out, inp, cw), cumulative(*run), usd)]
    return ev


class MultipleResults(unittest.TestCase):
    def test_last_cumulative_result_is_the_total_and_is_not_double_counted(self):
        u = acct.claude_usage(observed_trial())
        self.assertEqual(u['source'], 'result.modelUsage')
        self.assertEqual(u['results'], 5)
        total = u['usage']['input_tokens'] + u['usage']['output_tokens']
        self.assertEqual(total, 6158966)
        self.assertEqual(u['usage']['cached_input_tokens'], 6010979)
        self.assertEqual(u['usd'], 2.6409998)

    def test_first_result_alone_would_undercount(self):
        # The defect this replaces: the first result covered 3.68M of 6.16M tokens.
        first = acct.claude_usage(observed_trial()[:4])
        self.assertLess(first['usage']['input_tokens'] + first['usage']['output_tokens'], 3_700_000)

    def test_single_result(self):
        ev = [INIT, msg('a'), result(seg(200, 10, 20, 14), cumulative(20, 200, 14, 10), 0.01, turns=3)]
        u = acct.claude_usage(ev)
        self.assertEqual((u['usage']['input_tokens'], u['usage']['output_tokens'], u['results']), (234, 10, 1))
        self.assertEqual(acct.classify_claude(ev, False), 'completed')

    def test_per_segment_usage_is_summed_when_model_usage_has_no_counts(self):
        ev = [INIT, result(seg(100, 5), {'m': {}}, 0.1), INIT, result(seg(50, 3), {'m': {}}, 0.2)]
        u = acct.claude_usage(ev)
        self.assertEqual(u['source'], 'result')
        self.assertEqual(u['usage']['cached_input_tokens'], 150)
        self.assertEqual(u['usage']['output_tokens'], 8)
        self.assertEqual(u['usd'], 0.2)

    def test_outcome_comes_from_the_last_result(self):
        ev = [INIT, result(seg(1, 1), {}, 0.1), INIT, result(seg(1, 1), {}, 0.2, subtype='error_max_turns')]
        self.assertEqual(acct.classify_claude(ev, False), 'turn_cap')
        self.assertEqual(acct.classify_claude(ev, True), 'timeout')
        self.assertEqual(acct.classify_claude(ev, False, cancelled=True), 'cancelled')

    def test_incomplete_stream_after_the_last_result_adds_only_new_messages(self):
        lines = [json.dumps(e) for e in observed_trial()] + [
            json.dumps(INIT), json.dumps(msg('m4')), json.dumps(msg('late', cr=1000, out=7)),
            json.dumps(msg('late', cr=1000, out=7)), '{"type": "assistant", "mess']  # killed mid-write
        u = acct.claude_usage(acct._parse_lines(lines))
        self.assertEqual(u['source'], 'result.modelUsage+assistant.tail')
        self.assertEqual(u['tail_messages'], 1)
        self.assertEqual(u['usage']['cached_input_tokens'], 6010979 + 1000)
        self.assertEqual(u['usd'], 2.6409998)

    def test_no_result_falls_back_to_messages(self):
        u = acct.claude_usage([INIT, msg('a'), msg('a'), msg('b')])
        self.assertEqual((u['source'], u['usage']['cached_input_tokens']), ('assistant.messages', 200))


class SleepAwareDeadline(unittest.TestCase):
    def test_wall_clock_time_spent_asleep_counts(self):
        # The monotonic clock barely moves (the host slept); wall time jumps past the budget.
        p = sp.Popen([sys.executable, '-c', 'import time; time.sleep(30)'])
        try:
            now = [1000.0]

            def clock():
                now[0] += 600
                return now[0]
            t = time.monotonic()
            with self.assertRaises(sp.TimeoutExpired):
                client.wait_deadline(p, 1100, clock=clock, poll=0.05)
            self.assertLess(time.monotonic() - t, 5)
        finally:
            p.kill()
            p.wait()

    def test_a_finished_process_returns_its_code(self):
        p = sp.Popen([sys.executable, '-c', 'raise SystemExit(3)'])
        self.assertEqual(client.wait_deadline(p, 30, poll=0.05), 3)


def alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    # A zombie still answers kill(0); it no longer runs.
    st = sp.run(['ps', '-o', 'stat=', '-p', str(pid)], capture_output=True, text=True).stdout.strip()
    return bool(st) and not st.startswith('Z')


def wait_for(pred, seconds=10):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if pred():
            return True
        time.sleep(0.05)
    return pred()


FAKE_SESSION = textwrap.dedent('''
    import json, subprocess, sys, time
    from pathlib import Path
    # A background command, as `claude -p` starts one, sharing the session's process group.
    bg = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])
    Path(sys.argv[1]).write_text(str(bg.pid))
    for e in json.loads(sys.argv[2]):
        print(json.dumps(e), flush=True)
    time.sleep(float(sys.argv[3]))
''')


class ProcessGroups(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        self.root = Path(self.td.name)
        (self.root / 'fake.py').write_text(FAKE_SESSION)
        client.RECORD.clear()

    def tearDown(self):
        client.RECORD.clear()
        self.td.cleanup()

    def run_fake(self, sleep_s, timeout):
        ev = [INIT, msg('a'), result(seg(100, 5), cumulative(2, 100, 10, 5), 0.5)]
        opts = [sys.executable, str(self.root / 'fake.py'), str(self.root / 'bg.pid'), json.dumps(ev), str(sleep_s)]
        return client.runproc(opts, self.root, dict(os.environ), self.root / 'session', timeout)

    def test_success_reaps_background_commands_the_session_left(self):
        seconds, ev = self.run_fake(0, 30)
        self.assertFalse(client.RECORD['timed_out'])
        self.assertEqual(acct.classify_claude(ev, False), 'completed')
        bg = int((self.root / 'bg.pid').read_text())
        self.assertTrue(wait_for(lambda: not alive(bg)), 'background command outlived the session')
        self.assertEqual(int((self.root / 'session.pgid').read_text()) > 1, True)

    def test_timeout_kills_the_group_and_keeps_the_partial_trace(self):
        seconds, ev = self.run_fake(60, 1)
        self.assertTrue(client.RECORD['timed_out'])
        self.assertEqual(acct.classify_claude(ev, True), 'timeout')
        self.assertEqual(acct.claude_usage(ev)['usage']['cached_input_tokens'], 100)
        self.assertTrue(wait_for(lambda: not alive(int((self.root / 'bg.pid').read_text()))))


HARNESS = textwrap.dedent('''
    import json, os, sys
    from pathlib import Path
    sys.path.insert(0, sys.argv[1])
    from agent import client
    client.LEVEL = 'haiku'
    client.cancel_on_sigterm()
    root = Path(sys.argv[2])
    ev = json.loads(sys.argv[3])
    def session(d, full, env, base, prompt):
        opts = [sys.executable, str(root / 'fake.py'), str(root / 'bg.pid'), json.dumps(ev), '60']
        client.runproc(opts, d, env, base, 600)
        raise AssertionError('the fake session should have been cancelled')
    client.run_trial(root, root / 'session', 'prompt', dict(os.environ), False, session=session)
''')


class ClientCancellation(unittest.TestCase):
    def test_sigterm_reaps_the_session_and_writes_a_cancelled_record_with_usage(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / 'fake.py').write_text(FAKE_SESSION)
            (root / 'harness.py').write_text(HARNESS)
            ev = observed_trial()
            h = sp.Popen([sys.executable, str(root / 'harness.py'), str(AGENT.parent), str(root), json.dumps(ev)],
                         stdout=sp.DEVNULL, stderr=sp.DEVNULL)
            try:
                self.assertTrue(wait_for(lambda: (root / 'session.jsonl').exists()
                                         and (root / 'session.jsonl').read_text().count('"result"') == 5))
                session_pid = int((root / 'session.pgid').read_text())
                bg = int((root / 'bg.pid').read_text())
                h.send_signal(signal.SIGTERM)
                h.wait(timeout=20)
            finally:
                if h.poll() is None:
                    h.kill()
            self.assertNotEqual(h.returncode, 0)
            row = json.loads((root / 'session.metrics').read_text())
            self.assertEqual(row['outcome'], 'cancelled')
            self.assertNotIn(row['outcome'], acct.SCORED_OUTCOMES)
            self.assertEqual(row['usage_source'], 'result.modelUsage')
            self.assertEqual(row['tokens'], 6158966)
            self.assertEqual(row['usd'], 2.6409998)
            self.assertTrue(wait_for(lambda: not alive(session_pid)), 'model session outlived its client')
            self.assertTrue(wait_for(lambda: not alive(bg)), 'background command outlived its client')


LAUNCH_WINDOW = textwrap.dedent('''
    # SIGTERM arrives after the session starts but before its process group is recorded.
    import os, signal, subprocess as sp, sys
    from pathlib import Path
    sys.path.insert(0, sys.argv[1])
    from agent import client
    client.cancel_on_sigterm()
    root = Path(sys.argv[2])
    real = sp.Popen
    def popen(*a, **k):
        p = real(*a, **k)
        (root / 'launched.pid').write_text(str(p.pid))
        os.kill(os.getpid(), signal.SIGTERM)  # handled at the next bytecode, inside the launch window
        return p
    client.sp.Popen = popen
    try:
        client.runproc([sys.executable, '-c', 'import time; time.sleep(60)'], root, dict(os.environ), root / 'session', 600)
    except client.Cancelled:
        raise SystemExit(7)
    raise SystemExit(0)
''')


class LaunchWindow(unittest.TestCase):
    def test_sigterm_before_the_group_is_recorded_still_reaps_the_session(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / 'h.py').write_text(LAUNCH_WINDOW)
            r = sp.run([sys.executable, str(root / 'h.py'), str(AGENT.parent), str(root)], timeout=30)
            launched = int((root / 'launched.pid').read_text())
            self.addCleanup(lambda: os.killpg(launched, signal.SIGKILL) if alive(launched) else None)
            self.assertEqual(r.returncode, 7)
            self.assertEqual(int((root / 'session.pgid').read_text()), launched)
            self.assertTrue(wait_for(lambda: not alive(launched)), 'session started in the launch window survived')


STUBBORN_CLIENT = textwrap.dedent('''
    import signal, subprocess, sys, time
    from pathlib import Path
    signal.signal(signal.SIGTERM, signal.SIG_IGN)  # a client that cannot clean up
    s = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'], start_new_session=True)
    Path(sys.argv[1]).write_text(str(s.pid))
    time.sleep(60)
''')


class AdapterReap(unittest.TestCase):
    def test_a_client_that_ignores_sigterm_is_killed_and_its_session_group_reaped(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / 'client.py').write_text(STUBBORN_CLIENT)
            pgid = root / 'session.pgid'

            async def go():
                p = await asyncio.create_subprocess_exec(sys.executable, str(root / 'client.py'), str(pgid))
                while not pgid.exists():
                    await asyncio.sleep(0.05)
                await adapter.reap(p, pgid, grace_s=0.5, wait_s=5)
                return p
            p = asyncio.run(go())
            session = int(pgid.read_text())
            # Whatever the assertions conclude, leave no fixture process behind.
            self.addCleanup(lambda: os.killpg(session, signal.SIGKILL) if alive(session) else None)
            self.assertEqual(p.returncode, -signal.SIGKILL)
            self.assertTrue(wait_for(lambda: not alive(session)), 'orphaned model session')

    def test_reap_tolerates_a_missing_or_corrupt_pgid_file(self):
        with tempfile.TemporaryDirectory() as td:
            bad = Path(td) / 'session.pgid'
            adapter.kill_recorded_group(None)
            adapter.kill_recorded_group(bad)
            bad.write_text('not a pid')
            adapter.kill_recorded_group(bad)


class UnsubmittedPatch(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        self.log = Path(self.td.name)
        (self.log / 'session.jsonl').write_text('\n'.join(json.dumps(e) for e in observed_trial()))

    def tearDown(self):
        self.td.cleanup()

    def test_cancelled_without_metrics_recovers_usage_from_the_trace(self):
        row = adapter.unsubmitted({}, 'haiku', self.log, cancelled=True)
        self.assertEqual((row['outcome'], row['delivery'], row['patch_submitted']), ('cancelled', 'cancelled', False))
        self.assertEqual(row['usage_recovered_by'], 'adapter')
        self.assertEqual(row['usage_source'], 'result.modelUsage')
        self.assertEqual(row['tokens'], 6158966)
        self.assertEqual(row['usd'], 2.6409998)

    def test_the_clients_own_usage_is_kept(self):
        row = adapter.unsubmitted(dict(outcome='cancelled', usage_source='result', tokens=7), 'haiku', self.log, True)
        self.assertEqual(row['tokens'], 7)
        self.assertNotIn('usage_recovered_by', row)

    def test_harness_and_infrastructure_failures_are_not_relabelled(self):
        for outcome in ('harness_invalid', 'infra_error'):
            row = adapter.unsubmitted(dict(outcome=outcome, usage_source='result'), 'haiku', self.log, True)
            self.assertEqual(row['outcome'], outcome)
            self.assertEqual(row['delivery'], 'cancelled')

    def test_unsubmitted_is_distinct_from_a_graded_failure(self):
        # A graded failure is a scored outcome with a submitted patch; a cancelled trial is never scored.
        self.assertIn('cancelled', acct.OUTCOMES)
        self.assertNotIn('cancelled', acct.SCORED_OUTCOMES)
        with self.assertRaises(ValueError):
            adapter.validate('stock', dict(hooks=0, mcp_tools=0, outcome='cancelled'))
        adapter.validate('stock', dict(hooks=0, mcp_tools=0, outcome='completed'))

    def test_client_metrics_label_sigterm_as_cancelled(self):
        out = client.metrics({}, client.Cancelled('SIGTERM'))
        self.assertEqual(out['outcome'], 'cancelled')
        self.assertEqual(client.metrics({}, client.HarnessInvalid('x'))['outcome'], 'harness_invalid')
        self.assertEqual(client.metrics({}, RuntimeError('x'))['outcome'], 'infra_error')


STUB_CLIENT = textwrap.dedent('''
    # Stands in for agent/client.py: argv is LEVEL ARM BASE, the prompt arrives on stdin, cwd is the checkout.
    import json, os, signal, subprocess, sys, time
    from pathlib import Path
    mode = os.environ['STUB_MODE']
    base = Path(sys.argv[3])
    sys.stdin.read()
    s = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'], start_new_session=True)
    base.with_suffix('.pgid').write_text(str(s.pid))
    base.with_suffix('.jsonl').write_text(os.environ['STUB_TRACE'])
    usage = dict(usage_source='result.modelUsage', tokens=6158966, input=6137689, cache_read=6010979,
                 output=21277, usd=2.6409998)
    if mode in ('success', 'empty'):
        if mode == 'success':
            Path('fix.ts').write_text('edited')
        base.with_suffix('.metrics').write_text(json.dumps(dict(usage, outcome='completed', hooks=0, mcp_tools=0)))
        raise SystemExit(0)
    def stop(signum, frame):
        os.killpg(s.pid, signal.SIGKILL)
        base.with_suffix('.metrics').write_text(json.dumps(dict(usage, outcome='cancelled')))
        raise SystemExit(1)
    signal.signal(signal.SIGTERM, stop if mode == 'cooperative' else signal.SIG_IGN)
    Path(str(base) + '.ready').touch()
    time.sleep(60)
''')


class FakeEnvironment:
    """The parts of a Harbor environment MacAgent.run calls, without Docker."""
    def __init__(self, root):
        self.environment_dir = root / 'task' / 'environment'
        self.environment_dir.mkdir(parents=True)
        self.calls = []

    async def exec(self, cmd, timeout_sec=None):
        return await self.exec_replay(cmd, timeout_sec)

    async def download_file(self, src, dst):
        import io, tarfile
        with tarfile.open(dst, 'w') as tar:
            data = b'original'
            info = tarfile.TarInfo('fix.ts')
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))

    upload_delay = 0
    replay_code = 0

    async def upload_file(self, src, dst):
        self.calls.append(('upload', dst))
        await asyncio.sleep(self.upload_delay)

    async def exec_replay(self, cmd, timeout_sec=None):
        from types import SimpleNamespace
        self.calls.append(cmd)
        if 'git apply' in cmd:
            return SimpleNamespace(return_code=self.replay_code, stdout='', stderr='patch does not apply')
        return SimpleNamespace(return_code=0, stdout='abc123\n', stderr='')


class AdapterRun(unittest.TestCase):
    """MacAgent.run end to end with a stub client: success, and Harbor's deadline cancelling a trial."""
    def setUp(self):
        from harbor.models.agent.context import AgentContext
        self.td = tempfile.TemporaryDirectory()
        self.root = Path(self.td.name)
        (self.root / 'client.py').write_text(STUB_CLIENT)
        self.env = FakeEnvironment(self.root)
        self.ctx = AgentContext()
        self.old = {k: os.environ.get(k) for k in ('STUB_MODE', 'STUB_TRACE', 'HARBOR_DEV')}
        os.environ.pop('HARBOR_DEV', None)
        os.environ['STUB_TRACE'] = '\n'.join(json.dumps(e) for e in observed_trial())

    def tearDown(self):
        for k, v in self.old.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self.td.cleanup()

    def run_agent(self, mode, deadline):
        os.environ['STUB_MODE'] = mode
        agent = adapter.HaikuStock(logs_dir=self.root / 'agent')
        agent.client = self.root / 'client.py'
        coro = agent.run('Fix the bug in the `/app` directory.', self.env, self.ctx)
        asyncio.run(asyncio.wait_for(coro, deadline))
        return self.root / 'agent'

    def session_pid(self):
        return int((self.root / 'agent' / 'session.pgid').read_text())

    def test_success_submits_the_patch(self):
        log = self.run_agent('success', 30)
        self.assertEqual((self.ctx.metadata['delivery'], self.ctx.metadata['patch_submitted']), ('submitted', True))
        self.assertIn('+edited', (log / 'model.patch').read_text())
        self.assertIn(('upload', '/tmp/submission.patch'), self.env.calls)
        self.assertEqual(self.ctx.n_input_tokens, 6137689)
        self.assertTrue(wait_for(lambda: not alive(self.session_pid())))

    def test_an_empty_patch_is_not_submitted_and_not_uploaded(self):
        log = self.run_agent('empty', 30)
        self.assertEqual((self.ctx.metadata['delivery'], self.ctx.metadata['patch_submitted']), ('empty', False))
        self.assertEqual((log / 'model.patch').read_bytes(), b'')
        self.assertNotIn(('upload', '/tmp/submission.patch'), self.env.calls)

    def test_a_patch_that_fails_to_replay_is_not_submitted(self):
        self.env.replay_code = 1
        with self.assertRaisesRegex(RuntimeError, 'Patch replay failed'):
            self.run_agent('success', 30)
        self.assertEqual((self.ctx.metadata['delivery'], self.ctx.metadata['patch_submitted']), ('replay_failed', False))

    def test_cancellation_during_upload_is_not_submitted(self):
        self.env.upload_delay = 60
        with self.assertRaises(TimeoutError):
            self.run_agent('success', 4)
        self.assertIn(('upload', '/tmp/submission.patch'), self.env.calls)
        self.assertEqual((self.ctx.metadata['delivery'], self.ctx.metadata['patch_submitted']), ('cancelled', False))
        self.assertEqual(self.ctx.n_input_tokens, 6137689)

    def check_cancelled(self, log, recovered):
        m = self.ctx.metadata
        self.assertEqual((m['outcome'], m['delivery'], m['patch_submitted']), ('cancelled', 'cancelled', False))
        self.assertEqual(m['source_revision'], 'abc123')
        self.assertEqual(m['usage_source'], 'result.modelUsage')
        self.assertEqual(m.get('usage_recovered_by'), 'adapter' if recovered else None)
        self.assertEqual((self.ctx.n_input_tokens, self.ctx.n_cache_tokens, self.ctx.n_output_tokens, self.ctx.cost_usd),
                         (6137689, 6010979, 21277, 2.6409998))
        self.assertFalse((log / 'model.patch').exists())
        self.assertNotIn(('upload', '/tmp/submission.patch'), self.env.calls)
        self.assertTrue(wait_for(lambda: not alive(self.session_pid())), 'model session outlived the trial')

    def test_cancellation_with_a_cooperative_client_keeps_its_metrics(self):
        with self.assertRaises(TimeoutError):
            self.run_agent('cooperative', 3)
        self.check_cancelled(self.root / 'agent', recovered=False)

    def test_cancellation_with_a_stuck_client_recovers_usage_from_the_trace(self):
        old, adapter.REAP_GRACE_S = adapter.REAP_GRACE_S, 0.5  # a short grace keeps the fixture fast
        try:
            with self.assertRaises(TimeoutError):
                self.run_agent('stuck', 3)
        finally:
            adapter.REAP_GRACE_S = old
        self.check_cancelled(self.root / 'agent', recovered=True)


if __name__ == '__main__':
    unittest.main()
