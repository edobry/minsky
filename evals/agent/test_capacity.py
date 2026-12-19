"""agent.capacity: Docker memory accounting and container admission (mt#5445). No Docker is used."""
import tempfile, threading, unittest
from pathlib import Path
from agent import capacity
from agent.capacity import Snapshot, CapacityError, plan, refusal, trial_demand, admitted, mib, HEADROOM_MB
import functools
admitted = functools.partial(admitted, busy=lambda: False)  # no Harbor job holds the host unless a test says so

MAC = 16009  # MiB the Docker VM reports on the 16 GiB Mac where the OOM was observed


class Plan(unittest.TestCase):
    def test_trial_demand_is_development_beside_the_ceilinged_grader_or_the_grading_limit(self):
        self.assertEqual(capacity.TASK_CEILING_MB, 1024)
        self.assertEqual(trial_demand(5120, 4096), 6144)  # checks run beside the task container held at its ceiling
        self.assertEqual(trial_demand(3072, 4096), 4096)  # grading dominates
        self.assertEqual(trial_demand(0, 4096), 4096)  # source-only: grading only

    def test_effective_concurrency_is_bounded_by_memory_request_and_cap(self):
        snap = Snapshot(total=MAC, others=700, reserved=0, containers=5)
        eff, rep = plan(4, 4, 5120, snap)
        self.assertEqual(eff, 2)  # (16009 - 1024 - 700) // 5120
        self.assertEqual(rep['reduced_because'], 'Docker memory')
        self.assertEqual(rep['budget_mib'], MAC - HEADROOM_MB - 700)
        self.assertEqual(plan(4, 4, 4096, snap)[0], 3)
        self.assertEqual(plan(2, 4, 1024, snap)[0], 2)  # never above the request
        self.assertEqual(plan(8, 4, 1024, snap)[0], 4)  # never above the provider cap
        self.assertEqual(plan(8, 4, 1024, snap)[1]['reduced_because'], 'provider cap')

    def test_running_development_containers_count_at_their_limit(self):
        busy = Snapshot(total=MAC, others=700, reserved=2 * 5120, containers=7)
        eff, rep = plan(4, 4, 5120, busy)
        self.assertEqual(eff, 0)
        why = refusal(rep)
        self.assertIn('one trial needs 5120 MiB', why)
        self.assertIn('10240 reserved by running memory-limited containers', why)
        self.assertIsNone(refusal(plan(4, 4, 5120, Snapshot(MAC, 700, 0, 5))[1]))

    def test_units(self):
        self.assertEqual(mib('3GiB'), 3072)
        self.assertAlmostEqual(mib('638MiB'), 638)
        self.assertAlmostEqual(mib('1.5GiB'), 1536)
        self.assertAlmostEqual(mib('0B'), 0)
        with self.assertRaises(CapacityError):
            mib('lots')


class Admission(unittest.TestCase):
    def setUp(self):
        self.lock = Path(tempfile.mkdtemp())/'nested'/'capacity.lock'

    def test_admits_when_the_limit_fits(self):
        snap = Snapshot(total=MAC, others=700, reserved=5120, containers=6)
        with admitted(5120, self.lock, observe=lambda **k: snap) as got:
            self.assertIs(got, snap)
        self.assertTrue(self.lock.exists())

    def test_waits_for_memory_then_admits(self):
        states = iter([Snapshot(MAC, 700, 10240, 7), Snapshot(MAC, 700, 10240, 7), Snapshot(MAC, 700, 5120, 6)])
        slept = []
        with admitted(5120, self.lock, wait_s=60, observe=lambda **k: next(states), sleep=slept.append, clock=lambda: 0):
            pass
        self.assertEqual(len(slept), 2)

    def test_refuses_after_the_wait_without_overcommitting(self):
        t = [0]
        def clock():
            t[0] += 10
            return t[0]
        ran = []
        with self.assertRaises(CapacityError) as e:
            with admitted(5120, self.lock, wait_s=30, observe=lambda **k: Snapshot(MAC, 700, 10240, 7),
                          sleep=lambda s: None, clock=clock):
                ran.append('container created')
        self.assertEqual(ran, [])
        self.assertIn('Insufficient Docker memory for a 5120 MiB development container', str(e.exception))
        self.assertIn('"reserved": 10240', str(e.exception))
        self.assertIn('"needed": 5120', str(e.exception))

    def test_admission_is_serialized_across_callers(self):
        """Two admissions cannot both read the same free memory: the second sees the first's container."""
        held = {'dev': 0.0}
        order, inside = [], threading.Event()
        def observe(**k):
            return Snapshot(MAC, 700, held['dev'], 0)
        def trial(name, hold, wait=5):
            with admitted(5120, self.lock, wait_s=wait, poll_s=0.01, observe=observe):
                order.append(name)
                held['dev'] += 5120  # the container this admission created
                if hold:
                    inside.set()
                    threading.Event().wait(0.2)
        a = threading.Thread(target=trial, args=('a', True))
        a.start()
        inside.wait(2)
        trial('b', False)
        a.join()
        self.assertEqual(order, ['a', 'b'])
        self.assertEqual(held['dev'], 10240)
        with self.assertRaises(CapacityError):  # a third would exceed (16009 - 1024 - 700 - 10240 < 5120)
            trial('c', False, wait=0)

    def test_the_deadline_covers_waiting_for_the_lock(self):
        """A holder that never releases (e.g. a hung docker run) cannot make a waiter outlive its deadline."""
        import fcntl
        self.lock.parent.mkdir(parents=True)
        holder = self.lock.open('a')
        fcntl.flock(holder, fcntl.LOCK_EX)
        self.addCleanup(holder.close)
        t, observed, ran = [0], [], []
        def clock():
            t[0] += 10
            return t[0]
        with self.assertRaises(CapacityError) as e:
            with admitted(5120, self.lock, wait_s=60, observe=lambda **k: observed.append(1) or Snapshot(MAC, 0, 0, 0),
                          sleep=lambda s: None, clock=clock):
                ran.append('container created')
        self.assertEqual((ran, observed), ([], []))  # never admitted, memory never even read
        self.assertIn('lock was held by another process', str(e.exception))

    def test_an_unreadable_docker_is_retried_until_the_deadline(self):
        reads = iter([CapacityError('docker inspect failed: No such object'), Snapshot(MAC, 700, 0, 5)])
        def observe(**k):
            r = next(reads)
            if isinstance(r, Exception):
                raise r
            return r
        with admitted(5120, self.lock, wait_s=60, observe=observe, sleep=lambda s: None, clock=lambda: 0) as snap:
            self.assertEqual(snap.reserved, 0)

    def test_a_development_container_is_charged_beside_its_ceilinged_grader(self):
        # p1's task container is at its ceiling while its client works; p2 and p3 are grading at 4 GiB.
        snap = Snapshot(MAC, 0, 1024 + 4096 * 2, 3, trials={'p1': dict(development=0, task=1024),
                                                             'p2': dict(development=0, task=4096),
                                                             'p3': dict(development=0, task=4096)})
        self.assertEqual((snap.extra(5120, 'p1'), snap.extra(5120)), (5120, 5120))  # no discount: both limits hold
        with admitted(5120, self.lock, wait_s=0, observe=lambda **k: snap, trial='p1'):
            pass  # 16009 - 1024 - 9216 = 5769 free
        full = Snapshot(MAC, 0, 4096 * 3, 3, trials={'p1': dict(development=0, task=4096)})  # ceiling not applied
        with self.assertRaises(CapacityError):  # 16009 - 1024 - 12288 = 2697 < 5120: wait or refuse, never overcommit
            with admitted(5120, self.lock, wait_s=0, observe=lambda **k: full, trial='p1'):
                pass

    def test_never_granted_after_the_deadline(self):
        """Review finding (R2): a read that returns late, or a lock freed late, cannot admit a container."""
        t = [0]
        def slow_read(**k):
            t[0] = 61  # the Docker read finished past the 60 s deadline, with room to spare
            return Snapshot(MAC, 0, 0, 0)
        ran = []
        with self.assertRaises(CapacityError):
            with admitted(5120, self.lock, wait_s=60, observe=slow_read, sleep=lambda s: None, clock=lambda: t[0]):
                ran.append('container created')
        self.assertEqual(ran, [])

    def test_reads_are_bounded_by_the_remaining_time(self):
        seen = []
        with admitted(5120, self.lock, wait_s=30, observe=lambda **k: seen.append(k['deadline']) or Snapshot(MAC, 0, 0, 0),
                      clock=lambda: 0):
            pass
        self.assertEqual(seen, [30])  # one absolute deadline for the whole snapshot

    def test_one_deadline_covers_every_docker_call_in_a_snapshot(self):
        """Review finding (R3): info, ps, stats and inspect share the time left, not a fresh timeout each."""
        t, timeouts = [0], []
        def slow(args, timeout=60):
            timeouts.append(round(timeout))
            t[0] += 200
            return {'info': f'{MAC * 1024**2}', 'ps': 'a\n'}.get(args[1], '')
        with self.assertRaisesRegex(CapacityError, 'ran out of time before docker inspect'):
            capacity.snapshot(run=slow, deadline=500, clock=lambda: t[0], ceilings={})
        self.assertEqual(timeouts, [500, 300, 100])

    def test_a_running_job_holds_back_containers_outside_its_trials(self):
        snap = Snapshot(MAC, 0, 0, 0, trials={'p1': dict(development=0, task=4096, task_use=100)})
        ran = []
        with self.assertRaisesRegex(CapacityError, 'a Harbor job holds this Docker host'):
            with capacity.admitted(5120, self.lock, wait_s=0, observe=lambda **k: snap, busy=lambda: True):
                ran.append('preflight container')
        with capacity.admitted(5120, self.lock, wait_s=0, observe=lambda **k: snap, busy=lambda: True, trial='p1'):
            ran.append('the job\'s own trial')
        self.assertEqual(ran, ["the job's own trial"])


class ClearDevelopment(unittest.TestCase):
    def test_removes_the_trials_development_containers_and_confirms_none_remain(self):
        live, calls = {'d1'}, []
        def run(args, timeout=60):
            calls.append(args[:3])
            if args[1] == 'rm':
                live.difference_update(args[3:])
                return ''
            self.assertIn('label=minsky.trial=trial-a', args)
            return ''.join(f'{i}\n' for i in sorted(live))
        capacity.clear_development('trial-a', run=run, sleep=lambda s: None)
        self.assertEqual(live, set())
        self.assertIn(['docker', 'rm', '-f'], calls)

    def test_fails_when_a_development_container_survives_removal(self):
        def run(args, timeout=60):
            return '' if args[1] == 'rm' else 'stuck0123456789\n'
        with self.assertRaisesRegex(CapacityError, 'stuck0123456 still running for trial trial-a'):
            capacity.clear_development('trial-a', run=run, sleep=lambda s: None)


class LaunchLock(unittest.TestCase):
    def test_a_second_launcher_is_refused_while_the_first_holds_the_host(self):
        path = Path(tempfile.mkdtemp())/'launch.lock'
        self.assertFalse(capacity.job_running(path))
        with capacity.launch_lock(path):
            self.assertTrue(capacity.job_running(path))
            with self.assertRaisesRegex(CapacityError, 'Another Harbor job holds this Docker host \\(pid \\d+\\)'):
                with capacity.launch_lock(path):
                    pass
        self.assertFalse(capacity.job_running(path))
        with capacity.launch_lock(path):  # released: the next job may start
            pass

    def test_hold_runs_the_command_under_the_lock_and_refuses_when_held(self):
        import os, sys
        from unittest import mock
        path = Path(tempfile.mkdtemp())/'launch.lock'
        probe = [sys.executable, '-c', 'import os,sys; sys.exit(0 if os.environ.get("HARBOR_LAUNCH_LOCKED") == "1" else 3)']
        lock = functools.partial(capacity.launch_lock, path)
        self.assertEqual(capacity.hold(probe, lock=lock), 0)
        with lock():
            self.assertEqual(capacity.hold(probe, lock=lock), 1)

    def test_locks_are_keyed_to_the_docker_daemon_not_the_checkout(self):
        """Review finding (R3): two worktrees using one Docker daemon must exclude each other."""
        import os
        from unittest import mock
        state = Path(tempfile.mkdtemp())
        daemon = lambda args, timeout=60: 'ABCD:EF12:3456\n'
        dirs = []
        for checkout in (Path(tempfile.mkdtemp()), Path(tempfile.mkdtemp())):
            with mock.patch.dict(os.environ, {'XDG_STATE_HOME': str(state)}):
                old = os.getcwd()
                os.chdir(checkout)
                try:
                    dirs.append(capacity.lock_dir(run=daemon))
                finally:
                    os.chdir(old)
        self.assertEqual(dirs[0], dirs[1])
        self.assertEqual(dirs[0], state/'minsky-evals/docker/ABCD-EF12-3456')
        with capacity.launch_lock(dirs[0]/'launch.lock'):
            with self.assertRaisesRegex(CapacityError, 'Another Harbor job'):
                with capacity.launch_lock(dirs[1]/'launch.lock'):
                    pass
        with self.assertRaisesRegex(CapacityError, 'Unreadable Docker daemon id'):
            capacity.lock_dir(run=lambda args, timeout=60: '\n')


class TaskCeiling(unittest.TestCase):
    """capacity.task_ceiling over a fake docker CLI that keeps each container's limits."""
    def setUp(self):
        self.records = Path(tempfile.mkdtemp())/'ceilings'

    def ceiling(self, run, **k):
        return capacity.task_ceiling('trial-a', run=run, records=self.records, **k)

    def test_records_the_original_limit_while_held_and_clears_it_after_a_verified_restore(self):
        run, state, _ = self.docker()
        with self.ceiling(run):
            self.assertEqual(capacity.read_ceilings(self.records), {'task': 4096})
        self.assertEqual(capacity.read_ceilings(self.records), {})

    def test_settles_before_restoring_and_keeps_the_ceiling_when_a_development_container_survives(self):
        """Review finding (R4): the limit comes back only after the development container is confirmed gone."""
        run, state, _ = self.docker()
        order = []
        def settle():
            order.append(state['task'][0])
        with self.ceiling(run, settle=settle):
            pass
        self.assertEqual(order, [1 << 30])  # settled while still at the ceiling
        run, state, _ = self.docker()
        def survives():
            raise CapacityError('Development container dev1 still running for trial trial-a')
        with self.assertRaisesRegex(capacity.MemoryLimitExceededError, 'kept at 1024 MiB, not graded: Development container dev1'):
            with self.ceiling(run, settle=survives):
                raise RuntimeError('cancelled mid-client')
        self.assertEqual(state['task'][0], 1 << 30)  # never restored under a live development container
        self.assertEqual(capacity.read_ceilings(self.records), {'task': 4096})  # still charged its full limit
        self.assertEqual(capacity.MemoryLimitExceededError.__name__, 'MemoryLimitExceededError')
        from harbor.models.trial.error_policy import policy_for
        self.assertFalse(policy_for('MemoryLimitExceededError').should_grade)
    def docker(self, use='20MiB', restore_to=None):
        state = {'task': [4 << 30, 8 << 30], 'side': [0, 0]}
        calls = []
        def run(args, timeout=60):
            calls.append(args)
            if args[1] == 'ps':
                return 'task\nside\n'
            if args[1] == 'stats':
                return f'task\t{use} / 4GiB\nside\t25MiB / 15.63GiB\n'
            if args[1] == 'inspect' and '{{.HostConfig.MemorySwap}}' in args[3]:
                return ''.join(f'{c}\t{state[c][0]}\t{state[c][1]}\n' for c in args[4:])
            if args[1] == 'inspect':
                return f'{state[args[4]][0]}\n'
            if args[1] == 'update':
                mem = args[2].split('=')[1]
                state[args[-1]][0] = (int(mem[:-1]) << 20) if mem.endswith('m') else (restore_to or int(mem))
                return ''
            raise AssertionError(args)
        return run, state, calls

    def test_holds_the_task_container_at_the_ceiling_and_restores_it_before_grading(self):
        run, state, calls = self.docker()
        with self.ceiling(run) as held:
            self.assertEqual(state['task'][0], 1 << 30)
            self.assertEqual(held, [dict(container='task', ceiling_mib=1024, limit_mib=4096)])
        self.assertEqual(state['task'], [4 << 30, 8 << 30])
        self.assertIn(['docker', 'update', f'--memory={4 << 30}', f'--memory-swap={8 << 30}', 'task'], calls)
        self.assertEqual(state['side'], [0, 0])  # an unlimited sidecar is left alone

    def test_restores_even_when_the_client_fails(self):
        run, state, _ = self.docker()
        with self.assertRaises(RuntimeError):
            with self.ceiling(run):
                raise RuntimeError('client crashed')
        self.assertEqual(state['task'][0], 4 << 30)

    def test_a_busy_task_container_keeps_its_limit(self):
        run, state, _ = self.docker(use='900MiB')
        with self.ceiling(run) as held:
            self.assertEqual(state['task'][0], 4 << 30)  # so admission charges both full limits
        self.assertEqual(held, [dict(container='task', kept_mib=4096, use_mib=900)])

    def test_an_unverified_restore_fails_the_trial(self):
        run, _, _ = self.docker(restore_to=2 << 30)
        with self.assertRaisesRegex(capacity.MemoryLimitExceededError, 'not restored before grading: task is at 2147483648 bytes'):
            with self.ceiling(run):
                pass
        from harbor.models.trial.error_policy import policy_for
        self.assertFalse(policy_for(capacity.MemoryLimitExceededError.__name__).should_grade)  # Review finding (R5)

    def test_limit_and_record_change_together_under_the_admission_lock(self):
        """Review finding (R5): a snapshot taken under the admission lock never sees a limit without its record."""
        run, state, _ = self.docker()
        seen = []
        def observed(args, timeout=60):
            if args[1] == 'update':
                with open(self.records.parent/'capacity.lock', 'a') as f:  # as admitted() would try to snapshot now
                    seen.append((args[2], capacity._try_lock(f), sorted(capacity.read_ceilings(self.records))))
            return run(args, timeout)
        with self.ceiling(observed):
            pass
        self.assertEqual(seen, [('--memory=1024m', False, ['task']), (f'--memory={4 << 30}', False, ['task'])])
        self.assertEqual(capacity.read_ceilings(self.records), {})



class Snapshot_(unittest.TestCase):
    """capacity.snapshot over a fake docker CLI shaped like the 16 GiB Mac mid-matrix."""
    CONTAINERS = {  # id: (limit MiB, minsky.harbor, minsky.trial, compose project, usage)
        'dev1': (5120, 'development', 'trial-a', '', '3GiB'),
        'task1': (4096, '', '', 'trial-a', '200MiB'),         # its grader, idle while the client works
        'task2': (4096, '', '', 'trial-b', '100MiB'),         # another trial grading, still ramping up
        'pg': (0, '', '', 'audit', '638MiB'),
        'mcp': (0, '', '', '', '62MiB'),
    }

    def fake(self, containers):
        def run(args, timeout=60):
            if args[1] == 'info':
                return str(MAC * 1024**2) + '\n'
            if args[1] == 'ps':
                return ''.join(f'{c}\n' for c in containers)
            if args[1] == 'inspect':
                return ''.join(f'{c}\t{containers[c][0] * 1024**2}\t{containers[c][1]}\t{containers[c][2]}\t{containers[c][3]}\n'
                               for c in args[4:])
            return ''.join(f'{c}\t{v[4]} / 15.63GiB\n' for c, v in containers.items())
        return run

    def test_limited_containers_are_charged_their_limit_and_a_trial_its_larger_container(self):
        snap = capacity.snapshot(ceilings={}, run=self.fake(self.CONTAINERS))
        # trial-a: its task container was not ceilinged, so both full limits; trial-b: its 4096 grading limit.
        self.assertEqual((round(snap.total), round(snap.others), round(snap.reserved), snap.containers), (MAC, 700, 13312, 5))
        self.assertEqual(snap.trials['trial-a'], dict(development=5120, task=4096, task_full=4096))
        self.assertEqual(round(snap.free), MAC - 1024 - 700 - 13312)

    def test_charges_are_enforced_limits_so_growth_after_admission_cannot_exceed_them(self):
        """Review finding (R3): a charge is the kernel's limit, never current use, so later growth stays inside it."""
        for use in ('20MiB', '900MiB'):  # the same charge whether the task container is idle or busy
            ceilinged = dict(self.CONTAINERS, task1=(1024, '', '', 'trial-a', use))
            snap = capacity.snapshot(ceilings={'task1': 4096}, run=self.fake(ceilinged))
            self.assertEqual(round(capacity.charge(snap.trials['trial-a'])), 5120 + 1024)

    def test_a_ceilinged_sibling_is_charged_the_limit_it_gets_back(self):
        """Review finding (R4): a skipped ceiling must not be admitted against memory a sibling's restore reclaims."""
        mid = {'dev1': (5120, 'development', 'trial-a', '', '3GiB'),
               'task1': (4096, '', '', 'trial-a', '900MiB'),     # busy, so its ceiling was skipped: both full limits
               'task2': (1024, '', '', 'trial-b', '20MiB'),      # held at the ceiling, its client not started yet
               'pg': (0, '', '', 'audit', '638MiB')}
        snap = capacity.snapshot(ceilings={'task2': 4096}, run=self.fake(mid))
        self.assertEqual(round(capacity.charge(snap.trials['trial-b'])), 4096)  # not 1024: its restore is reserved
        self.assertEqual(round(snap.reserved), 5120 + 4096 + 4096)
        # trial-b's development container then adds only what exceeds that reservation
        self.assertEqual(round(snap.extra(5120, 'trial-b')), 5120 + 1024 - 4096)
        unrecorded = capacity.snapshot(ceilings={}, run=self.fake(mid))
        self.assertEqual(round(unrecorded.reserved), 5120 + 4096 + 1024)  # what R3 charged

    def test_a_running_container_missing_its_usage_sample_refuses_the_snapshot(self):
        """Review finding (R4): an unlimited service absent from docker stats is not charged zero."""
        base = self.fake(self.CONTAINERS)
        def run(args, timeout=60):
            out = base(args, timeout)
            return ''.join(l + '\n' for l in out.splitlines() if not l.startswith('pg\t')) if args[1] == 'stats' else out
        with self.assertRaisesRegex(CapacityError, 'No memory sample for running container pg'):
            capacity.snapshot(ceilings={}, run=run)

    def test_idle_graders_hold_their_limit_against_a_new_development_container(self):
        """Review finding: three 4 GiB graders using little memory now must still refuse a 5 GiB preflight."""
        graders = {f'g{i}': (4096, '', '', f'trial-{i}', '150MiB') for i in range(3)}
        graders['pg'] = (0, '', '', 'audit', '700MiB')
        snap = capacity.snapshot(run=self.fake(graders))
        self.assertEqual(round(snap.reserved), 12288)
        lock = Path(tempfile.mkdtemp())/'capacity.lock'
        with self.assertRaises(CapacityError):
            with admitted(5120, lock, wait_s=0, observe=lambda **k: snap):
                pass
        _, report = plan(4, 4, 5120, snap)
        self.assertEqual(report['effective'], 0)

    def test_a_development_container_without_a_limit_is_an_error(self):
        with self.assertRaisesRegex(CapacityError, 'has no memory limit'):
            capacity.snapshot(run=self.fake({'dev1': (0, 'development', '', '', '1GiB')}))

    def test_no_running_containers(self):
        snap = capacity.snapshot(run=self.fake({}))
        self.assertEqual((snap.others, snap.reserved, snap.containers), (0.0, 0.0, 0))


if __name__ == '__main__':
    unittest.main()
