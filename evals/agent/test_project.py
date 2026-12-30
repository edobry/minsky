"""agent.project: the disposable database's memory limit, and what a trial records about it (mt#7036). No Docker."""
import contextlib, json, subprocess as sp, sys, tempfile, unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from agent import capacity, client, project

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
ONLY_STATE = answers(exec=(1, ''), inspect=(0, 'true false 0'))
COUNTERS = ['oom_kill', 'peak_bytes', 'limit_bytes']


class DatabaseLimit(unittest.TestCase):
    def test_the_container_starts_with_one_limit_for_memory_and_swap(self):
        with tempfile.TemporaryDirectory() as td:
            d, docker = Path(td)/'sessions/task', Path(td)/'bin/docker'
            d.mkdir(parents=True)
            docker.parent.mkdir()
            # Records its arguments and refuses, so nothing after the start runs.
            docker.write_text(f'#!/bin/sh\nprintf "%s\\n" "$@" >>"{td}/argv"\nexit 1\n')
            docker.chmod(0o755)
            with self.assertRaises(sp.CalledProcessError), project.project(d, 'haiku', {'PATH': str(docker.parent)}):
                pass
            started = (Path(td)/'argv').read_text().splitlines()
        self.assertEqual(started, ['run', '--pull', 'never', '-d', '--rm', '--label', 'minsky.harbor=pilot',
                                   '--memory=512m', '--memory-swap=512m', '--cpus', '1', '--tmpfs', '/var/lib/postgresql/data',
                                   '-e', 'POSTGRES_PASSWORD', '-p', '127.0.0.1::5432', '--entrypoint', 'sh',
                                   'pgvector/pgvector:pg17', '-c', *project.SERVE.split('\n'), 'sh', '0'])

    def test_a_refused_admission_starts_no_database(self):
        @contextlib.contextmanager
        def refused():
            raise capacity.CapacityError('no room')
            yield
        with tempfile.TemporaryDirectory() as td:
            docker = Path(td)/'docker'
            docker.write_text(f'#!/bin/sh\ntouch "{td}/asked"\n')
            docker.chmod(0o755)
            with self.assertRaisesRegex(capacity.CapacityError, 'no room'), mock.patch.dict('os.environ', PATH=td), \
                    project.database('x', {'PATH': td}, admission=refused):
                pass
            self.assertFalse((Path(td)/'asked').exists())

    def test_the_module_loads_where_only_its_own_folder_is_importable(self):
        """client.py runs as a plain script. Without PYTHONPATH the agent package is not importable there."""
        with tempfile.TemporaryDirectory() as td:
            p = sp.run([sys.executable, '-c', f'import sys; sys.path.insert(0, {str(Path(project.__file__).parent)!r}); '
                        'import project; print(project.Database("x").memory)'], cwd=td, env={}, capture_output=True, text=True)
        self.assertEqual(p.returncode, 0, p.stderr)


class DatabaseLifetime(unittest.TestCase):
    """What the container runs, run here by the same kind of shell, with a clock and a `timeout` that only report."""
    def serve(self, until, now):
        with tempfile.TemporaryDirectory() as td:
            for name, body in (('date', f'echo {now}'), ('timeout', 'echo "$@"')):
                (Path(td)/name).write_text(f'#!/bin/sh\n{body}\n')
                (Path(td)/name).chmod(0o755)
            p = sp.run(['/bin/sh', '-c', project.SERVE, 'sh', str(until)], env={'PATH': td}, capture_output=True, text=True)
        return p.returncode, p.stdout.strip()

    def test_it_ends_before_its_development_container_however_late_it_starts(self):
        for late, left in ((0, 1800), (590, 1800), (591, 1799), (1500, 890), (2090, 300)):
            with self.subTest(late):
                rc, ran = self.serve(until=100000 + 2400, now=100000 + late)
                self.assertEqual((rc, ran), (0, f'-s INT -k 10 {left} docker-entrypoint.sh postgres'))
                self.assertLessEqual(late + left + 10, 2400)

    def test_too_little_time_left_starts_no_database(self):
        for late in (2091, 2400, 9000):
            self.assertEqual(self.serve(until=100000 + 2400, now=100000 + late), (1, ''))

    def test_without_a_development_container_it_has_its_full_time(self):
        self.assertEqual(self.serve(until=0, now=100000), (0, '-s INT -k 10 1800 docker-entrypoint.sh postgres'))


class DatabaseInTheTrialRecord(unittest.TestCase):
    def setUp(self):
        client.RECORD.clear()
        self.addCleanup(client.RECORD.clear)

    def trial(self, run, session=lambda *a: dict(outcome='completed'), full=True, **kw):
        @contextlib.contextmanager
        def running(d, level, env, **given):
            self.given = given
            yield project.Database(CID, run)

        with tempfile.TemporaryDirectory() as td:
            base = Path(td)/'session'
            error = None
            try:
                client.run_trial(Path(td), base, 'prompt', {}, full, session=session, start_database=running, **kw)
            except BaseException as e:  # noqa: BLE001 — the raised error is part of what is checked
                error = e
            return error, json.loads(base.with_suffix('.metrics').read_text())

    def test_a_healthy_database_leaves_its_peak_and_the_outcome_alone(self):
        error, row = self.trial(answers(exec=(0, EVENTS.format(kills=0))))
        self.assertIsNone(error)
        self.assertEqual(row['outcome'], 'completed')
        memory = row['database_memory']
        self.assertEqual((memory['peak_bytes'], memory['limit_bytes'], memory['oom_kill']), (192 << 20, 512 << 20, 0))

    def test_a_development_trials_database_is_charged_to_it_and_ends_before_its_container(self):
        """mt#7057: the trial's label pairs the database with its development container; without a trial there is none."""
        bridge = SimpleNamespace(expires=2400, infra=[], invoke=lambda *a: (0, ''))
        healthy = answers(exec=(0, EVENTS.format(kills=0)))
        error, _ = self.trial(healthy, dev_task='task', trial='trial-a', develop=lambda *a: bridge)
        self.assertIsNone(error)
        self.assertEqual((self.given['labels'], self.given['until']), (['--label', f'{capacity.TRIAL_LABEL}=trial-a'], 2400))
        with mock.patch.object(capacity, 'admitted') as admitted, mock.patch.object(capacity, 'admission_lock_path'):
            self.given['admission']()
        self.assertEqual((admitted.call_args.args[0], admitted.call_args.kwargs), (512, dict(trial='trial-a')))
        self.trial(healthy)
        self.assertEqual(self.given, {})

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

        state = {'container_running': 1, 'container_oom_killed': 0, 'container_exit': 0}
        for label, run, known in (('refused', UNREADABLE, {}), ('timed out', silent, {}), ('only its state', ONLY_STATE, state)):
            with self.subTest(label):
                client.RECORD.clear()
                error, row = self.trial(run)
                self.assertIsNone(error)
                self.assertEqual((row['outcome'], row['database_memory']), ('completed', {**known, 'unreadable': COUNTERS}))

    def test_a_partial_reading_names_what_is_missing_and_keeps_the_rest(self):
        """The reading command ends with an echo, so it exits 0 even when one of its files could not be read."""
        kill = EVENTS.format(kills=1)
        for label, out, missing, outcome in (
                ('no peak', EVENTS.format(kills=0).replace('peak_bytes 201326592', 'peak_bytes'), ['peak_bytes'], 'completed'),
                ('no events', 'peak_bytes 201326592\nlimit_bytes 536870912\n', ['oom_kill'], 'completed'),
                ('no peak, but a kill', kill.replace('peak_bytes 201326592', 'peak_bytes'), ['peak_bytes'], 'infra_error')):
            with self.subTest(label):
                client.RECORD.clear()
                _, row = self.trial(answers(exec=(0, out)))
                self.assertEqual((row['outcome'], row['database_memory']['unreadable']), (outcome, missing))
                self.assertEqual(row['database_memory']['limit_bytes'], 512 << 20)

    def test_a_failed_session_keeps_its_own_error_beside_the_counters(self):
        def fails(*_):
            raise ValueError('session broke')

        error, row = self.trial(GONE, fails)
        self.assertIsInstance(error, ValueError)
        self.assertIn('session broke', row['error'])
        self.assertEqual(row['database_memory'], {'container_running': 0, 'unreadable': COUNTERS})
        self.assertIn('no longer running', row['database_failure'])

    def test_a_lost_database_decides_the_outcome_over_a_failed_activation_check(self):
        def not_activated(*_):
            raise client.HarnessInvalid('MCP tools missing')

        for label, run, outcome in (('lost', GONE, 'infra_error'),
                                    ('healthy', answers(exec=(0, EVENTS.format(kills=0))), 'harness_invalid')):
            with self.subTest(label):
                client.RECORD.clear()
                error, row = self.trial(run, not_activated)
                self.assertIsInstance(error, client.HarnessInvalid)
                self.assertEqual((row['outcome'], 'database_failure' in row), (outcome, label == 'lost'))
                self.assertIn('MCP tools missing', row['error'])

    def test_a_cancellation_while_asking_docker_still_writes_the_record(self):
        def told_to_stop(args, **_):
            raise client.Cancelled('SIGTERM')

        for label, session in (('after a good session', lambda *a: dict(outcome='completed', input_tokens=7)),
                               ('after a failed session', mock.Mock(side_effect=ValueError('session broke')))):
            with self.subTest(label):
                client.RECORD.clear()
                error, row = self.trial(told_to_stop, session)
                self.assertIsInstance(error, client.Cancelled)
                self.assertEqual(row['outcome'], 'cancelled')
                self.assertNotIn('database_memory', row)
                self.assertIn('SIGTERM', row['error'])
                if label == 'after a good session':
                    self.assertEqual(row['input_tokens'], 7)
                    self.assertNotIn('session_error', row)
                else:
                    self.assertEqual(row['session_error'], 'ValueError: session broke')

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
