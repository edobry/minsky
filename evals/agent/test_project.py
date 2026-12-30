"""agent.project: the disposable database's memory limit, and what a trial records about it (mt#7036). No Docker."""
import contextlib, json, subprocess as sp, sys, tempfile, unittest
from pathlib import Path
from unittest import mock

from agent import client, project

CID = 'c' * 64
EVENTS = 'low 0\nhigh 0\nmax 4\noom {kills}\noom_kill {kills}\noom_group_kill 0\npeak_bytes 201326592\nlimit_bytes 536870912\n'


def answers(**by_command):
    """A stand-in for subprocess.run: `docker exec`, `docker inspect` and `docker ps` each give (exit code, output)."""
    def run(args, **_):
        rc, out = by_command[args[1]]
        return sp.CompletedProcess(args, rc, out, '')
    return run


GONE = answers(exec=(1, ''), inspect=(1, ''), ps=(0, ''))
UNREADABLE = answers(exec=(1, ''), inspect=(1, ''), ps=(0, CID + '\n'))


class DatabaseLimit(unittest.TestCase):
    def test_the_container_starts_with_one_limit_for_memory_and_swap(self):
        started = []

        def docker(args, **_):
            started.append(args)
            raise InterruptedError  # nothing after the start matters here

        with tempfile.TemporaryDirectory() as td, mock.patch.object(project.sp, 'check_output', docker):
            d = Path(td)/'sessions/task'
            d.mkdir(parents=True)
            with self.assertRaises(InterruptedError), project.project(d, 'haiku', {}):
                pass
        self.assertEqual(started, [['docker', 'run', '--pull', 'never', '-d', '--rm', '--label', 'minsky.harbor=pilot',
                                    '--memory=512m', '--memory-swap=512m', '--tmpfs', '/var/lib/postgresql/data',
                                    '-e', 'POSTGRES_PASSWORD', '-p', '127.0.0.1::5432', 'pgvector/pgvector:pg17']])

    def test_the_module_loads_where_only_its_own_folder_is_importable(self):
        """client.py runs as a plain script. Without PYTHONPATH the agent package is not importable there."""
        with tempfile.TemporaryDirectory() as td:
            p = sp.run([sys.executable, '-c', f'import sys; sys.path.insert(0, {str(Path(project.__file__).parent)!r}); '
                        'import project; print(project.Database("x").memory)'], cwd=td, env={}, capture_output=True, text=True)
        self.assertEqual(p.returncode, 0, p.stderr)


class DatabaseInTheTrialRecord(unittest.TestCase):
    def setUp(self):
        client.RECORD.clear()
        self.addCleanup(client.RECORD.clear)

    def trial(self, run, session=lambda *a: dict(outcome='completed'), full=True):
        @contextlib.contextmanager
        def running(d, level, env):
            yield project.Database(CID, run)

        with tempfile.TemporaryDirectory() as td, mock.patch.object(client, 'project', running):
            base = Path(td)/'session'
            error = None
            try:
                client.run_trial(Path(td), base, 'prompt', {}, full, session=session)
            except BaseException as e:  # noqa: BLE001 — the raised error is part of what is checked
                error = e
            return error, json.loads(base.with_suffix('.metrics').read_text())

    def test_a_healthy_database_leaves_its_peak_and_the_outcome_alone(self):
        error, row = self.trial(answers(exec=(0, EVENTS.format(kills=0))))
        self.assertIsNone(error)
        self.assertEqual(row['outcome'], 'completed')
        memory = row['database_memory']
        self.assertEqual((memory['peak_bytes'], memory['limit_bytes'], memory['oom_kill']), (192 << 20, 512 << 20, 0))

    def test_a_killed_or_missing_database_is_an_infrastructure_failure(self):
        for label, run, why in (('killed', answers(exec=(0, EVENTS.format(kills=1))), 'killed for memory at its 512 MiB limit'),
                                ('gone', GONE, 'no longer running after the session')):
            with self.subTest(label):
                client.RECORD.clear()
                error, row = self.trial(run)
                self.assertIsInstance(error, RuntimeError)
                self.assertEqual(row['outcome'], 'infra_error')
                self.assertIn(f'Disposable database {why}', row['error'])

    def test_counters_that_cannot_be_read_are_named_and_do_not_fail_the_trial(self):
        def silent(args, **_):
            raise sp.TimeoutExpired(args, 20)

        for label, run in (('refused', UNREADABLE), ('timed out', silent)):
            with self.subTest(label):
                client.RECORD.clear()
                error, row = self.trial(run)
                self.assertIsNone(error)
                self.assertEqual((row['outcome'], row['database_memory']), ('completed', {'unreadable': True}))

    def test_a_failed_session_keeps_its_own_error_beside_the_counters(self):
        def fails(*_):
            raise ValueError('session broke')

        error, row = self.trial(GONE, fails)
        self.assertIsInstance(error, ValueError)
        self.assertIn('session broke', row['error'])
        self.assertEqual(row['database_memory'], {'container_running': 0})

    def test_a_cancelled_trial_does_not_ask_docker(self):
        def cancelled(*_):
            raise client.Cancelled('SIGTERM')

        def unexpected(args, **_):
            raise AssertionError(f'asked {args}')

        error, row = self.trial(unexpected, cancelled)
        self.assertIsInstance(error, client.Cancelled)
        self.assertEqual(row['outcome'], 'cancelled')
        self.assertNotIn('database_memory', row)

    def test_the_stock_arm_has_no_database_record(self):
        error, row = self.trial(GONE, full=False)
        self.assertIsNone(error)
        self.assertNotIn('database_memory', row)


if __name__ == '__main__':
    unittest.main()
