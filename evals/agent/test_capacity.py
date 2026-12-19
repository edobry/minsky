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
        snap = Snapshot(total=MAC, others=700, development=0, containers=5)
        eff, rep = plan(4, 4, 5120, snap)
        self.assertEqual(eff, 2)  # (16009 - 1024 - 700) // 5120
        self.assertEqual(rep['reduced_because'], 'Docker memory')
        self.assertEqual(rep['budget_mib'], MAC - HEADROOM_MB - 700)
        self.assertEqual(plan(4, 4, 4096, snap)[0], 3)
        self.assertEqual(plan(2, 4, 1024, snap)[0], 2)  # never above the request
        self.assertEqual(plan(8, 4, 1024, snap)[0], 4)  # never above the provider cap
        self.assertEqual(plan(8, 4, 1024, snap)[1]['reduced_because'], 'provider cap')

    def test_running_development_containers_count_at_their_limit(self):
        busy = Snapshot(total=MAC, others=700, development=2 * 5120, containers=7)
        eff, rep = plan(4, 4, 5120, busy)
        self.assertEqual(eff, 0)
        why = refusal(rep)
        self.assertIn('one trial needs 5120 MiB', why)
        self.assertIn('10240 held by running development containers', why)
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
        snap = Snapshot(total=MAC, others=700, development=5120, containers=6)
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
        self.assertIn('"development": 10240', str(e.exception))

    def test_admission_is_serialized_across_callers(self):
        """Two admissions cannot both read the same free memory: the second sees the first's container."""
        held = {'dev': 0.0}
        order, inside = [], threading.Event()
        def observe():
            return Snapshot(MAC, 700, held['dev'], 0)
        def trial(name, hold):
            with admitted(5120, self.lock, wait_s=0, observe=observe, sleep=lambda s: None):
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
            trial('c', False)


class Snapshot_(unittest.TestCase):
    def test_reads_docker_and_counts_development_limits(self):
        calls = []
        def fake(args, timeout=60):
            calls.append(args[:2])
            if args[1] == 'info':
                return str(MAC * 1024**2) + '\n'
            if args[1] == 'ps':
                return 'aaa\n'
            if args[1] == 'inspect':
                return str(5120 * 1024**2) + '\n'
            return 'aaa\t3GiB / 5GiB\nbbb\t638MiB / 15.63GiB\nccc\t62MiB / 15.63GiB\n'
        snap = capacity.snapshot(run=fake)
        self.assertEqual((round(snap.total), round(snap.others), round(snap.development)), (MAC, 700, 5120))


if __name__ == '__main__':
    unittest.main()
