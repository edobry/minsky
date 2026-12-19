"""agent.capacity: Docker memory accounting and container admission (mt#5445). No Docker is used."""
import tempfile, threading, unittest
from pathlib import Path
from agent import capacity
from agent.capacity import Snapshot, CapacityError, plan, refusal, trial_demand, admitted, mib, HEADROOM_MB

MAC = 16009  # MiB the Docker VM reports on the 16 GiB Mac where the OOM was observed


class Plan(unittest.TestCase):
    def test_trial_demand_is_the_larger_limit_not_the_sum(self):
        self.assertEqual(trial_demand(5120, 4096), 5120)
        self.assertEqual(trial_demand(3072, 4096), 4096)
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
        with admitted(5120, self.lock, observe=lambda: snap) as got:
            self.assertIs(got, snap)
        self.assertTrue(self.lock.exists())

    def test_waits_for_memory_then_admits(self):
        states = iter([Snapshot(MAC, 700, 10240, 7), Snapshot(MAC, 700, 10240, 7), Snapshot(MAC, 700, 5120, 6)])
        slept = []
        with admitted(5120, self.lock, wait_s=60, observe=lambda: next(states), sleep=slept.append, clock=lambda: 0):
            pass
        self.assertEqual(len(slept), 2)

    def test_refuses_after_the_wait_without_overcommitting(self):
        t = [0]
        def clock():
            t[0] += 10
            return t[0]
        ran = []
        with self.assertRaises(CapacityError) as e:
            with admitted(5120, self.lock, wait_s=30, observe=lambda: Snapshot(MAC, 700, 10240, 7),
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
        def observe():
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
            with admitted(5120, self.lock, wait_s=60, observe=lambda: observed.append(1) or Snapshot(MAC, 0, 0, 0),
                          sleep=lambda s: None, clock=clock):
                ran.append('container created')
        self.assertEqual((ran, observed), ([], []))  # never admitted, memory never even read
        self.assertIn('lock was held by another process', str(e.exception))

    def test_an_unreadable_docker_is_retried_until_the_deadline(self):
        reads = iter([CapacityError('docker inspect failed: No such object'), Snapshot(MAC, 700, 0, 5)])
        def observe():
            r = next(reads)
            if isinstance(r, Exception):
                raise r
            return r
        with admitted(5120, self.lock, wait_s=60, observe=observe, sleep=lambda s: None, clock=lambda: 0) as snap:
            self.assertEqual(snap.reserved, 0)

    def test_a_trials_development_container_needs_only_what_it_adds_to_its_grader(self):
        snap = Snapshot(MAC, 700, 4096 * 3, 3, trials={'p1': dict(development=0, task=4096),
                                                       'p2': dict(development=0, task=4096),
                                                       'p3': dict(development=0, task=4096)})
        self.assertEqual((snap.extra(5120, 'p1'), snap.extra(3072, 'p1'), snap.extra(5120)), (1024, 0, 5120))
        with admitted(5120, self.lock, observe=lambda: snap, trial='p1'):
            pass  # 16009 - 1024 - 700 - 12288 = 1997 free; joining p1 adds 1024
        with self.assertRaises(CapacityError):  # an unpaired container (a preflight) needs all 5120
            with admitted(5120, self.lock, wait_s=0, observe=lambda: snap):
                pass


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
        snap = capacity.snapshot(run=self.fake(self.CONTAINERS))
        self.assertEqual((round(snap.total), round(snap.others), round(snap.reserved), snap.containers), (MAC, 700, 9216, 5))
        self.assertEqual(snap.trials['trial-a'], dict(development=5120, task=4096))
        self.assertEqual(round(snap.free), MAC - 1024 - 700 - 9216)

    def test_idle_graders_hold_their_limit_against_a_new_development_container(self):
        """Review finding: three 4 GiB graders using little memory now must still refuse a 5 GiB preflight."""
        graders = {f'g{i}': (4096, '', '', f'trial-{i}', '150MiB') for i in range(3)}
        graders['pg'] = (0, '', '', 'audit', '700MiB')
        snap = capacity.snapshot(run=self.fake(graders))
        self.assertEqual(round(snap.reserved), 12288)
        lock = Path(tempfile.mkdtemp())/'capacity.lock'
        with self.assertRaises(CapacityError):
            with admitted(5120, lock, wait_s=0, observe=lambda: snap):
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
