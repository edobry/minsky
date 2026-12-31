"""agent.capacity: Docker memory accounting, container admission (mt#5445) and shared reservations (mt#5469).

No Docker is used, and every lock and reservation lives in a temporary directory."""
import contextlib, fcntl, json, os, subprocess, sys, tempfile, threading, time, unittest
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
        self.assertEqual(trial_demand(5120, 4096, 512), 6656)  # a Minsky arm's database runs beside its checks
        self.assertEqual(trial_demand(3072, 4096, 512), 4608)  # and can outweigh the grading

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
        self.assertIn('Insufficient Docker memory for a 5120 MiB container', str(e.exception))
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

    def test_removes_the_trials_database_too(self):
        """mt#7057: a database left by a killed client must be gone before the task container gets its memory back."""
        asked = []
        capacity.clear_development('trial-a', run=lambda args, timeout=60: asked.append(args) or '', sleep=lambda s: None)
        self.assertEqual({a for call in asked for a in call if a.startswith('label=')}, {'label=minsky.trial=trial-a'})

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

    def test_hold_reserves_runs_the_command_and_refuses_when_nothing_fits(self):
        import sys
        ledger = capacity.Ledger(Path(tempfile.mkdtemp()))
        jobs = Path(tempfile.mkdtemp())
        probe = [sys.executable, '-c', 'import os,sys; e=os.environ; sys.exit(0 if e.get("HARBOR_LAUNCH_LOCKED") == "1" '
                 'and e["HARBOR_CAPACITY_N"] == "2" and e["HARBOR_JOB_NAME"].startswith("dev-") else 3)']
        roomy = lambda **k: Snapshot(total=MAC, others=700, reserved=0, containers=0)
        args = ['--task', 't', '--requested', '4', '--jobs-dir', str(jobs), '--', *probe]
        idle = lambda: (set(), {})  # no Harbor process on this machine, as far as the test is concerned
        self.assertEqual(capacity.hold(args, ledger=ledger, observe=roomy, demand=6144, processes=idle), 0)  # 2 fit
        # R1: a Harbor job outside any reservation holds sessions no ledger counts, so hold refuses beside it.
        self.assertEqual(capacity.hold(args, ledger=ledger, observe=roomy, demand=6144,
                                       processes=lambda: ({4242}, {4242: 1})), 1)
        record = json.loads(next(jobs.glob('dev-*.capacity.json')).read_text())
        self.assertEqual((record['mb'], record['slots']), (2 * 6144, {'claude': 2, 'codex': 2}))
        self.assertEqual(list(ledger.reservations.iterdir()), [])  # released
        full = lambda **k: Snapshot(total=MAC, others=700, reserved=12288, containers=3)
        ran = jobs/'ran'
        touch = [sys.executable, '-c', f'open({str(ran)!r}, "w")']
        self.assertEqual(capacity.hold(['--task', 't', '--jobs-dir', str(jobs), '--', *touch], ledger=ledger,
                                       observe=full, demand=6144, processes=idle), 1)
        self.assertFalse(ran.exists())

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
    CONTAINERS = {  # id: (limit MiB, minsky.harbor, minsky.trial, compose project, usage[, minsky.reservation])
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
                # As Docker 29.10 does: a field its typed answer lacks (.Id; it has .ID) makes it render the raw JSON
                # instead, where a missing label is printed as '<no value>' and not as empty text (mt#7118).
                absent = '<no value>' if '{{.Id}}' in args[3] else ''
                labels = {c: [*v[1:4], *(v[5:] or [''])] for c, v in containers.items()}
                return ''.join('\t'.join([c, str(containers[c][0] * 1024**2), *(x or absent for x in labels[c])]) + '\n'
                               for c in args[4:])
            return ''.join(f'{c}\t{v[4]} / 15.63GiB\n' for c, v in containers.items())
        return run

    def test_a_container_without_labels_or_limit_is_no_trial(self):
        """mt#7118: chats run tool servers without labels or limits; they count at what they use and refuse nothing."""
        snap = capacity.snapshot(ceilings={}, run=self.fake({'mcp': (0, '', '', '', '62MiB'), 'node': (8192, '', '', '', '2GiB')}))
        self.assertEqual((round(snap.others), round(snap.reserved), snap.owners), (62, 8192, {}))
        self.assertEqual(sorted(snap.trials), ['node'])

    def test_limited_containers_are_charged_their_limit_and_a_trial_its_larger_container(self):
        snap = capacity.snapshot(ceilings={}, run=self.fake(self.CONTAINERS))
        # trial-a: its task container was not ceilinged, so both full limits; trial-b: its 4096 grading limit.
        self.assertEqual((round(snap.total), round(snap.others), round(snap.reserved), snap.containers), (MAC, 700, 13312, 5))
        self.assertEqual(snap.trials['trial-a'], dict(development=5120, task=4096, task_full=4096))
        self.assertEqual(round(snap.free), MAC - 1024 - 700 - 13312)

    def test_a_trials_database_waits_when_its_task_container_kept_its_full_limit(self):
        """mt#7057 review: the plan assumes the ceiling. Without it the database needs its own 512 MiB beside both."""
        lock = Path(tempfile.mkdtemp())/'capacity.lock'
        def observe(total):
            pair = {'dev1': (5120, 'development', 'trial-a', '', '3GiB'), 'task1': (4096, '', '', 'trial-a', '200MiB')}
            snap = capacity.snapshot(ceilings={}, run=self.fake(pair))
            snap.total = total
            return lambda **k: snap
        used = 5120 + 4096 + HEADROOM_MB
        with admitted(512, lock, wait_s=0, observe=observe(used + 512), trial='trial-a'):
            pass
        with self.assertRaises(CapacityError), admitted(512, lock, wait_s=0, observe=observe(used + 511), trial='trial-a'):
            pass

    def test_a_trials_database_is_charged_with_its_development_container(self):
        """mt#7057: beside a task container held at the ceiling the trial costs exactly its planned demand."""
        pair = {'dev1': (5120, 'development', 'trial-a', '', '3GiB'), 'db1': (512, 'pilot', 'trial-a', '', '60MiB'),
                'task1': (1024, '', '', 'trial-a', '20MiB')}
        snap = capacity.snapshot(ceilings={'task1': 4096}, run=self.fake(pair))
        self.assertEqual(snap.reserved, trial_demand(5120, 4096, 512))
        self.assertEqual(snap.trials, {'trial-a': dict(development=5632, task=1024, task_full=4096)})  # so its launcher owns it
        alone = capacity.snapshot(ceilings={}, run=self.fake({'db1': (512, 'pilot', '', '', '60MiB')}))
        self.assertEqual(alone.reserved, 512)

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
        for labels in (('development', ''), ('pilot', 'trial-a'), ('', 'trial-a')):  # by its role, or by a trial's label alone
            with self.subTest(labels), self.assertRaisesRegex(CapacityError, 'container dev1 has no memory limit'):
                capacity.snapshot(ceilings={}, run=self.fake({'dev1': (0, *labels, '', '1GiB')}))

    def test_no_running_containers(self):
        snap = capacity.snapshot(run=self.fake({}))
        self.assertEqual((snap.others, snap.reserved, snap.containers), (0.0, 0.0, 0))

    def test_reads_the_reservation_label_and_unlimited_use_per_trial(self):
        reserved = dict(self.CONTAINERS, dev1=(*self.CONTAINERS['dev1'], 'r1'))
        snap = capacity.snapshot(ceilings={}, run=self.fake(reserved))
        self.assertEqual(snap.owners, {'trial-a': 'r1'})
        self.assertEqual({k: round(v) for k, v in snap.unlimited.items()}, {'audit': 638, 'mcp': 62})


def fixed_snap(total=MAC, others=0.0, reserved=0.0, **kw):
    snap = Snapshot(total=total, others=others, reserved=reserved, containers=0, **kw)
    return lambda **k: snap


class Reservations(unittest.TestCase):
    """mt#5469: launchers share one Docker daemon by reserving their peak in a ledger under the admission lock."""
    def setUp(self):
        self.ledger = capacity.Ledger(Path(tempfile.mkdtemp()))

    def reserve(self, mb, kind='matrix', label='job', observe=None, slots=None, **kw):
        return capacity.reserve(capacity.fixed(mb, slots), kind, label, ledger=self.ledger,
                                observe=observe or fixed_snap(), **kw)

    def live(self):
        with capacity._holding(self.ledger.admission):
            return self.ledger.read()

    def test_two_launches_that_fit_run_together_and_each_records_the_other(self):
        """AT: a matrix job and a preflight overlap when the budget holds both, and their records show it."""
        with self.reserve(6144, label='matrix-a') as a:
            with self.reserve(5120, kind='preflight', label='pf-b') as b:
                self.assertEqual(set(self.live()), {a.id, b.id})
                self.assertEqual([r['id'] for r in b.concurrent], [a.id])
        self.assertEqual(self.live(), {})
        self.assertEqual([r['label'] for r in a.concurrent], ['pf-b'])  # acquired after a, during a
        events = [json.loads(l)['event'] for l in self.ledger.activity.read_text().splitlines()]
        self.assertEqual(events, ['acquire', 'acquire', 'release', 'release'])

    def test_an_oversized_launch_refuses_without_reserving(self):
        with self.reserve(10000):
            with self.assertRaisesRegex(CapacityError, 'No Docker capacity for preflight pf') as e:
                with self.reserve(6000, kind='preflight', label='pf'):
                    self.fail('granted beyond the budget')
            self.assertIn('"needed_mib": 6000', str(e.exception))
            self.assertEqual(len(self.live()), 1)

    def test_a_launch_waits_for_another_to_release_then_starts(self):
        stack = contextlib.ExitStack()
        stack.enter_context(self.reserve(10000, label='first'))
        slept = []
        def sleep(s):
            slept.append(s)
            stack.close()  # the first job finishes while the second waits
        with self.reserve(6000, label='second', wait_s=60, sleep=sleep, clock=lambda: 0) as res:
            self.assertEqual(res.label, 'second')
        self.assertEqual(len(slept), 1)

    def test_racing_launches_never_both_spend_the_same_memory(self):
        """AT: concurrent reservations are serialized by the admission lock; only what fits is granted."""
        barrier, granted, refused = threading.Barrier(4), [], []
        release = threading.Event()
        def launch(i):
            barrier.wait()
            try:
                with self.reserve(6000, label=f'r{i}', wait_s=2, sleep=lambda s: time.sleep(0.01)):
                    granted.append(i)
                    release.wait(5)
            except CapacityError:
                refused.append(i)
        threads = [threading.Thread(target=launch, args=(i,)) for i in range(4)]
        for t in threads:
            t.start()
        deadline = time.monotonic() + 10
        while len(granted) + len(refused) < 4 and time.monotonic() < deadline:
            if len(refused) == 2:
                break
            time.sleep(0.01)
        self.assertEqual(len(granted), 2)  # (16009 - 1024) // 6000
        release.set()
        for t in threads:
            t.join(10)
        self.assertEqual(len(granted) + len(refused), 4)

    def test_missing_docker_stats_refuse_without_reserving(self):
        def broken(**k):
            raise CapacityError('No memory sample for running container pg: Docker changed during the read')
        with self.assertRaisesRegex(CapacityError, 'Docker memory could not be read: No memory sample'):
            with self.reserve(1000, observe=broken):
                self.fail('granted on an unread snapshot')
        self.assertEqual(self.live(), {})

    def test_a_crashed_owners_reservation_is_reaped_by_the_next_reader(self):
        """AT: a reservation outlives no process; the next ledger read removes it and logs why."""
        evals = Path(capacity.__file__).resolve().parent.parent
        code = ('import os; from pathlib import Path; from agent import capacity as c; from agent.capacity import Snapshot\n'
                f'l = c.Ledger(Path({str(self.ledger.root)!r}))\n'
                'cm = c.reserve(c.fixed(9000), "matrix", "crashed", ledger=l, observe=lambda **k: Snapshot(16009, 0, 0, 0))\n'
                'cm.__enter__(); os._exit(9)\n')
        subprocess.run([sys.executable, '-c', code], cwd=evals, check=False, timeout=60)
        self.assertEqual(len(list(self.ledger.reservations.glob('*.json'))), 1)  # left behind by the crash
        self.assertEqual(self.live(), {})
        self.assertEqual(list(self.ledger.reservations.glob('*.json')), [])
        self.assertIn('"event": "reaped"', self.ledger.activity.read_text())
        with self.reserve(9000):  # its memory is free again
            pass

    def test_a_one_attempt_reservation_reads_real_docker_within_its_own_deadline(self):
        """R1: wait_s=0 must not hand snapshot() a deadline that has already passed."""
        def docker(args, timeout=60):
            self.assertGreater(timeout, 0)
            return {'info': f'{MAC * 1024**2}\n', 'ps': ''}[args[1]]
        real = functools.partial(capacity.snapshot, run=docker, ceilings={})
        with self.reserve(6144, observe=real) as res:
            self.assertEqual(res.report['free_mib'], MAC - HEADROOM_MB)
        jobs = Path(tempfile.mkdtemp())
        self.assertEqual(capacity.hold(['--task', 't', '--jobs-dir', str(jobs), '--', sys.executable, '-c', ''],
                                       ledger=self.ledger, observe=real, demand=6144,
                                       processes=lambda: (set(), {})), 0)

    def test_a_job_that_outlives_its_owner_keeps_the_reservation(self):
        """R1: the launched job inherits the locks, so the reservation is reaped only once the job itself exits."""
        evals = Path(capacity.__file__).resolve().parent.parent
        code = ('import os, subprocess, sys; from pathlib import Path; from agent import capacity as c\n'
                'from agent.capacity import Snapshot\n'
                f'l = c.Ledger(Path({str(self.ledger.root)!r}))\n'
                'cm = c.reserve(c.fixed(9000), "matrix", "orphaned", ledger=l, observe=lambda **k: Snapshot(16009, 0, 0, 0))\n'
                'res = cm.__enter__()\n'
                'child = subprocess.Popen(["sleep", "60"], pass_fds=c.inherited_fds(res), start_new_session=True,\n'
                '                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)\n'
                'print(child.pid, flush=True); os._exit(9)\n')
        out = subprocess.run([sys.executable, '-c', code], cwd=evals, capture_output=True, text=True, timeout=60)
        child = int(out.stdout.split()[0])
        try:
            live = self.live()
            self.assertEqual([r['label'] for r in live.values()], ['orphaned'])  # owner dead, job alive
            with self.assertRaisesRegex(CapacityError, 'No Docker capacity'):
                with self.reserve(9000):
                    pass
            self.assertTrue(capacity.job_running(self.ledger.launch) is False)
        finally:
            os.kill(child, 9)
            for _ in range(100):
                try:
                    os.kill(child, 0)
                except ProcessLookupError:
                    break
                time.sleep(0.05)
        self.assertEqual(self.live(), {})  # the job is gone: reaped
        with self.reserve(9000):
            pass

    def test_an_interrupted_launcher_leaves_its_running_job_reserved(self):
        """R2: unwinding reserve() while the inherited job still runs keeps the reservation until the job exits."""
        child = None
        try:
            with self.assertRaises(KeyboardInterrupt):
                with self.reserve(9000) as res:
                    child = subprocess.Popen(['sleep', '60'], pass_fds=capacity.inherited_fds(res),
                                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    raise KeyboardInterrupt  # the launcher is interrupted while Harbor runs
            self.assertEqual(list(self.live()), [res.id])
            events = [json.loads(line)['event'] for line in self.ledger.activity.read_text().splitlines()]
            self.assertEqual(events[-1], 'release-deferred')
            with self.assertRaisesRegex(CapacityError, 'No Docker capacity'):
                with self.reserve(9000):
                    pass
        finally:
            if child is not None:
                child.kill()
                child.wait(timeout=30)
        self.assertEqual(self.live(), {})  # the job exited: the next reader reaps it
        events = [json.loads(line)['event'] for line in self.ledger.activity.read_text().splitlines()]
        self.assertIn('reaped', events)
        with self.reserve(9000):
            pass

    def test_an_unreadable_live_reservation_fails_closed(self):
        self.ledger.reservations.mkdir(parents=True)
        path = self.ledger.reservations/'abc.json'
        path.write_text('{not json')
        with path.open('r') as held:
            fcntl.flock(held, fcntl.LOCK_EX)  # a live owner
            with self.assertRaisesRegex(CapacityError, 'Unreadable reservation abc.json'):
                self.live()
        self.assertEqual(self.live(), {})  # once nobody holds it, it is reaped

    def test_a_launcher_from_before_mt5469_and_a_new_one_exclude_each_other(self):
        """AT: the live exclusive-lock screen is never joined; and an old launcher refuses while a reservation runs."""
        with capacity.launch_lock(self.ledger.launch, self.ledger.admission):
            with self.assertRaisesRegex(CapacityError, 'holds this Docker host exclusively'):
                with self.reserve(1000):
                    pass
            with self.assertRaisesRegex(CapacityError, 'Insufficient Docker memory') as e:
                with capacity.admitted(1000, self.ledger.admission, wait_s=0, observe=fixed_snap()):
                    pass
            self.assertIn('planned its memory without this container', str(e.exception))
        with self.reserve(1000):
            self.assertFalse(capacity.job_running(self.ledger.launch))  # shared, not exclusive
            with self.assertRaisesRegex(CapacityError, 'Another Harbor job holds this Docker host'):
                with capacity.launch_lock(self.ledger.launch, self.ledger.admission):
                    pass

    def test_a_reservations_own_containers_are_charged_once(self):
        """Containers Harbor creates under a reservation's job directory count against it, not beside it."""
        job = Path(tempfile.mkdtemp())/'job'
        (job/'Trial.A').mkdir(parents=True)
        trial = capacity.trial_name('Trial.A') + '__env'
        running = fixed_snap(reserved=4096, trials={trial: dict(development=0.0, task=4096.0, task_full=4096.0)})
        with capacity.reserve(capacity.fixed(6144), 'matrix', 'm', job_dir=job, ledger=self.ledger, observe=running):
            view = capacity.observe_view(self.ledger, observe=running)
            self.assertEqual(view.held(), 6144)  # max(6144 reserved, 4096 running), not their sum
            self.assertEqual(round(view.free()), MAC - HEADROOM_MB - 6144)
            # its trial's development container is charged to the same reservation
            with capacity.admitted(5120, self.ledger.admission, wait_s=0, observe=running, trial=trial):
                pass
        outside = capacity.View(running(), {})
        self.assertEqual(round(outside.free()), MAC - HEADROOM_MB - 4096)

    def test_an_unscoped_container_is_charged_to_the_reservation_it_runs_under(self):
        small = fixed_snap(total=8000)
        with capacity.reserve(capacity.fixed(6144), 'preflight', 'pf', ledger=self.ledger, observe=small) as res:
            self.assertEqual(capacity.current_reservation(), res.id)
            with capacity.admitted(5120, self.ledger.admission, wait_s=0, observe=small):
                pass  # inside its own reservation
        self.assertIsNone(capacity.current_reservation())
        with capacity.reserve(capacity.fixed(6144), 'preflight', 'other', ledger=self.ledger, observe=small):
            token = capacity._CURRENT.set(None)
            try:
                with self.assertRaises(CapacityError):  # someone else's container: beside, not inside
                    with capacity.admitted(5120, self.ledger.admission, wait_s=0, observe=small):
                        pass
            finally:
                capacity._CURRENT.reset(token)

    def test_a_labelled_container_belongs_to_its_reservation(self):
        with self.reserve(6144) as res:
            snap = Snapshot(MAC, 0, 5120, 1, trials={'c1': dict(development=5120.0, task=0.0, task_full=0.0)},
                            owners={'c1': res.id})
            view = capacity.View(snap, self.live())
            self.assertEqual(view.held(), 6144)
            self.assertEqual(round(view.free()), MAC - HEADROOM_MB - 6144)

    def test_provider_sessions_are_capped_across_reservations(self):
        with self.reserve(1000, slots={'claude': 3, 'codex': 3}):
            with self.assertRaisesRegex(CapacityError, 'provider_sessions_in_use'):
                with self.reserve(1000, slots={'claude': 2}):
                    pass
            with self.reserve(1000, slots={'claude': 1, 'codex': 1}):
                view = capacity.observe_view(self.ledger, observe=fixed_snap())
                n, report = plan(4, 4, 1000, view, providers=('claude',))
                self.assertEqual((n, report['cap']), (0, 0))
                self.assertIn('Provider sessions', refusal(report))

    def test_plan_against_a_view_counts_reservations(self):
        with self.reserve(6144):
            view = capacity.observe_view(self.ledger, observe=fixed_snap(others=700))
            n, report = plan(4, 4, 6144, view, providers=('claude',))
        self.assertEqual(n, 1)  # (16009 - 1024 - 700 - 6144) // 6144
        self.assertEqual((report['reservations'], report['reservations_mib']), (1, 6144))

    def test_harbor_processes_are_found_with_their_ancestors_and_nothing_else(self):
        """mt#7057: whoever looks after the host asked that its process list is not read."""
        asked = []
        def run(args, **_):
            asked.append(args)
            up = {'501': '500', '500': '1', '601': '500'}
            out = '501\n601\n' if args[0] == 'pgrep' else up.get(args[-1], '') + '\n'
            return subprocess.CompletedProcess(args, 0, out, '')
        self.assertEqual(capacity._harbor_processes(run=run), ({501, 601}, {501: 500, 500: 1, 601: 500}))
        self.assertEqual([a[-1] for a in asked if a[0] == 'ps'].count('500'), 1)
        self.assertFalse([a for a in asked if a[0] == 'ps' and '-p' not in a])

    def test_unmanaged_harbor_ignores_processes_under_a_live_reservation(self):
        with self.reserve(1000):
            me = os.getpid()
            tree = {101: me, 102: 101, 201: 1}
            found = capacity.unmanaged_harbor(self.ledger, processes=lambda: ({102, 201}, tree))
        self.assertEqual(found, [201])
        self.assertEqual(capacity.unmanaged_harbor(self.ledger, processes=lambda: (set(), {})), [])


if __name__ == '__main__':
    unittest.main()
