"""The development preflight's two containers as one admitted pair (mt#7057).

A stand-in `docker` on PATH keeps its own list of containers and records every call. No real Docker is asked."""
import contextlib, datetime, functools, json, os, signal, subprocess, sys, tempfile, unittest
from dataclasses import replace
from pathlib import Path
from unittest import mock

from agent import capacity, development, harness_preflight as hp, project

TASK = 'instance_element-hq__element-web-ecfd1736e5dd9808e87911fc264e6c816653e1a9-vnan'
PAIR_MB = 5120 + 512
VM_MB = 16009
STARTED = '2026-12-30T12:00:00'  # on Docker's clock

DOCKER = '''#!{python} -IS
import json, pathlib, sys
home = pathlib.Path({home!r}); args = sys.argv[1:]
with (home/'calls').open('a') as f: f.write(json.dumps(args) + '\\n')
state = home/'state.json'
db = json.loads(state.read_text())
def option(name):
    return next((a.split('=', 1)[1] for a in args if a.startswith(name + '=')), None)
def values(name):
    return [args[i+1] for i, a in enumerate(args) if a == name]
def mb(text): return int((text or '0m')[:-1])
def listed():
    out = []
    for cid, c in db['containers'].items():
        ok = c['running'] or '-aq' in args
        for f in values('--filter'):
            key, _, want = f.partition('=')
            if key == 'id': ok = ok and cid.startswith(want)
            else: ok = ok and any(l == want or l.startswith(want + '=') for l in c['labels'])
        if ok: out.append(cid)
    return out
def label(c, key): return next((l.split('=', 1)[1] for l in c['labels'] if l.startswith(key + '=')), '')
cmd = args[0]
if cmd == 'info': print('daemon1' if '.ID' in args[-1] else {vm} * 1048576)
elif cmd == 'ps': print('\\n'.join(listed()))
elif cmd == 'stats':
    named = [a for a in args if a in db['containers']] or list(db['containers'])
    print('\\n'.join(c + '\\t100MiB / 1GiB' for c in named))
elif cmd == 'inspect' and 'StartedAt' in args[2]: print('{started}.123456789Z')
elif cmd == 'inspect':
    for cid in args[3:]:
        c = db['containers'][cid]
        print('\\t'.join([cid, str(c['mb'] * 1048576), label(c, 'minsky.harbor'), label(c, 'minsky.trial'), '', label(c, 'minsky.reservation')]))
elif cmd == 'run':
    cid = format(len(db['containers']) + 1, 'x').rjust(64, 'a')
    db['containers'][cid] = dict(mb=mb(option('--memory')), labels=values('--label'), running=True)
    print(cid)
elif cmd == 'stop':
    if db.get('stubborn'): sys.exit(1)
    db['containers'].pop(args[-1], None)
elif cmd == 'rm':
    if not db.get('stubborn'):
        for a in args[2:]: db['containers'].pop(a, None)
elif cmd == 'exec' and 'archive' in args:
    import io, tarfile
    with tarfile.open(fileobj=sys.stdout.buffer, mode='w|') as t: t.addfile(tarfile.TarInfo('src/a.ts'), io.BytesIO())
elif cmd == 'exec' and 'rev-parse' in args: print(db['head'])
state.write_text(json.dumps(db))
'''


class Pair(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        docker = self.home/'bin/docker'
        docker.parent.mkdir()
        docker.write_text(DOCKER.format(python=sys.executable, home=str(self.home), vm=VM_MB, started=STARTED))
        docker.chmod(0o755)
        from agent import profile
        self.revision = profile.load(TASK).revision
        self.state()
        env = mock.patch.dict(os.environ, {'PATH': f"{docker.parent}:{os.environ['PATH']}", 'XDG_STATE_HOME': str(self.home/'locks')})
        env.start()
        self.addCleanup(env.stop)

    def state(self, containers=None, **kw):
        """CONTAINERS: id -> (MiB limit, labels)."""
        rows = {cid: dict(mb=mb, labels=labels, running=True) for cid, (mb, labels) in (containers or {}).items()}
        (self.home/'state.json').write_text(json.dumps(dict(containers=rows, head=self.revision, **kw)))

    def containers(self):
        return json.loads((self.home/'state.json').read_text())['containers']

    def calls(self, name=None):
        f = self.home/'calls'
        rows = [json.loads(l) for l in f.read_text().splitlines()] if f.exists() else []
        return [r for r in rows if name in (None, r[0])]

    def run_pair(self, grant=None, providers=('claude',), harbor=lambda: [], during=lambda: None, **kw):
        """The whole dev run, with an arm that configures no hooks and a project that is only its database."""
        @contextlib.contextmanager
        def started(d, level, env, **given):
            with project.database('secret', env, **given) as db:
                during()
                yield db
        def exercise(provider, profile, work, report):
            hp.dev_provider(provider, replace(profile, mounts=[], baseline=''), work, report,  # no tools to mount, no compiler
                            arm_for=lambda *a, **kw: dict(level='haiku', env=dict(os.environ), hooks={}), project=started)
        work = Path(tempfile.mkdtemp(dir=self.home))
        ran = hp.dev_run(TASK, work, providers=providers, grant=grant, exercise=exercise, harbor=harbor, **kw)
        for checks in ran[1].values():  # it got as far as looking for the hooks, so nothing before that failed
            self.assertIn('configures no typecheck-on-edit', checks['dev_edit_feedback']['detail'])
        return ran

    def test_both_containers_start_with_every_limit(self):
        self.run_pair()
        dev, db = self.calls('run')
        self.assertIn('--memory=5120m', dev)
        self.assertIn('--memory-swap=5120m', dev)
        self.assertEqual(dev[dev.index('--cpus') + 1], '2')
        self.assertEqual(dev[-1], '2400')
        self.assertIn('--memory=512m', db)
        self.assertIn('--memory-swap=512m', db)
        self.assertEqual(db[db.index('--cpus') + 1], '1')
        ends = int(datetime.datetime.fromisoformat(STARTED + '+00:00').timestamp()) + 2400
        self.assertEqual(db[db.index('--entrypoint'):], ['--entrypoint', 'sh', 'pgvector/pgvector:pg17', '-c', project.SERVE, 'sh', str(ends)])
        self.assertNotIn('secret', ' '.join(db))

    def test_the_database_is_admitted_too(self):
        """Every admission reads the memory of the Docker VM, so one reading lies between the two starts."""
        self.run_pair()
        calls = self.calls()
        dev, db = [i for i, c in enumerate(calls) if c[0] == 'run']
        self.assertIn(['info', '--format', '{{.MemTotal}}'], calls[dev:db])

    def test_the_whole_pair_is_reserved_first_and_charged_once(self):
        seen = {}
        def during():
            view = capacity.observe_view()
            external, held = view.charged()
            seen.update(reserved=[r['mb'] for r in view.reservations.values()], external=external, held=list(held.values()),
                        free=view.free())
        self.run_pair(during=during)
        self.assertEqual(seen, dict(reserved=[PAIR_MB], external=0, held=[PAIR_MB], free=VM_MB - capacity.HEADROOM_MB - PAIR_MB))
        self.assertEqual(self.containers(), {})
        self.assertEqual(capacity.observe_view().reservations, {})

    def test_whatever_the_run_leaves_behind_is_removed_before_its_memory_is_released(self):
        def leave_one():
            subprocess.run(['docker', 'run', *capacity.reservation_labels(), '--memory=1m', 'left'], check=True, stdout=subprocess.DEVNULL)
        self.run_pair(during=leave_one)
        self.assertEqual(self.containers(), {})
        self.assertEqual([r['event'] for r in map(json.loads, next(self.home.rglob('activity.jsonl')).read_text().splitlines())],
                         ['acquire', 'release'])

    def test_a_stop_signal_during_the_cleanup_waits_until_it_is_done(self):
        """Docker refuses the removal, then SIGTERM arrives, then Docker removes the containers."""
        previous = signal.getsignal(signal.SIGTERM)
        self.addCleanup(signal.signal, signal.SIGTERM, previous)
        hp.client.cancel_on_sigterm()  # as hp.main does for dev
        held = []
        def refuse():
            state = json.loads((self.home/'state.json').read_text())
            (self.home/'state.json').write_text(json.dumps(dict(state, stubborn=True)))
        def sleep(s):
            held.append(len(capacity.observe_view().reservations))
            if len(held) == 1:
                os.kill(os.getpid(), signal.SIGTERM)
            else:
                state = json.loads((self.home/'state.json').read_text())
                (self.home/'state.json').write_text(json.dumps(dict(state, stubborn=False)))
        with self.assertRaises(hp.client.Cancelled):
            self.run_pair(during=refuse, clear=functools.partial(capacity.clear_reservation, sleep=sleep))
        self.assertEqual(held, [1, 1, 1])  # reserved when the signal came, after it, and until the removal was confirmed
        self.assertEqual((self.containers(), capacity.observe_view().reservations), ({}, {}))

    def test_a_grant_that_is_one_mib_short_starts_nothing(self):
        with self.assertRaises(capacity.CapacityError):
            self.run_pair(grant=PAIR_MB - 1)
        self.assertEqual(self.calls('run'), [])
        self.run_pair(grant=PAIR_MB)
        self.assertEqual(len(self.calls('run')), 2)

    def test_a_grant_beyond_the_vm_less_headroom_is_refused(self):
        with self.assertRaisesRegex(capacity.CapacityError, 'grant'):
            self.run_pair(grant=VM_MB - capacity.HEADROOM_MB + 1)
        self.assertEqual(self.calls('run'), [])

    def test_a_granted_run_never_asks_about_another_container(self):
        production, trial = 'e' * 64, 'f' * 64
        others = {production: (8192, ['app=db']), trial: (512, ['minsky.harbor=pilot'])}
        self.state(others)
        self.run_pair(grant=PAIR_MB + 512)
        for call in self.calls():
            self.assertNotIn(production, call)
            if call[0] == 'ps':
                self.assertIn('--filter', call)
            if call[0] in ('stats', 'inspect'):
                self.assertTrue([a for a in call if len(a) == 64], call)
        self.assertEqual(set(self.containers()), {production, trial})
        with self.assertRaises(capacity.CapacityError):  # the benchmark's own other container counts against the grant
            self.run_pair(grant=PAIR_MB + 511)

    def test_another_live_reservation_lowers_what_the_grant_leaves(self):
        with capacity.reserve(capacity.fixed(1000), 'matrix', 'other'):
            with self.assertRaises(capacity.CapacityError):
                self.run_pair(grant=PAIR_MB + 999)
            self.run_pair(grant=PAIR_MB + 1000)

    def test_a_granted_run_refuses_beside_a_harbor_job_nobody_reserved(self):
        with self.assertRaisesRegex(capacity.CapacityError, 'Harbor'):
            self.run_pair(grant=PAIR_MB, harbor=lambda: [4242])
        self.assertEqual(self.calls('run'), [])

    def test_without_a_grant_every_container_is_counted_as_before(self):
        self.state({'e' * 64: (VM_MB - capacity.HEADROOM_MB - PAIR_MB + 1, ['app=db'])})
        with self.assertRaises(capacity.CapacityError):
            self.run_pair()
        self.assertEqual(self.calls('run'), [])

    def test_only_the_named_provider_runs(self):
        _, report = self.run_pair(providers=('claude',))
        self.assertEqual(list(report), ['claude'])
        self.assertEqual(len(self.calls('run')), 2)

    def test_a_container_that_stays_is_named_and_its_reservation_kept(self):
        from agent import profile
        self.state(stubborn=True)
        with self.assertRaisesRegex(RuntimeError, 'a{63}1'):
            with development.instance(replace(profile.load(TASK), mounts=[])):
                pass
        waits, said, held = [], [], []
        def refusing(args, timeout=60):
            """Docker refuses the removal for an hour, longer than any of these containers lives, then does it."""
            if args[1] == 'rm' and sum(waits) < 3600:
                raise capacity.CapacityError('docker rm failed')
            return '' if sum(waits) >= 3600 else 'd' * 64 + '\n'
        with capacity.reserve(capacity.fixed(100), 'harness-preflight', 'x') as res:
            def say(text):
                said.append(text)
                held.append(len(said) % 20 or list(capacity.observe_view().reservations) == [res.id])
            capacity.clear_reservation(res.id, run=refusing, sleep=waits.append, say=say)
        self.assertEqual((len(said), all(held)), (60, True))
        self.assertIn('d' * 12, said[0])


class ContainerId(unittest.TestCase):
    def test_the_development_container_carries_the_time_it_ends(self):
        self.assertIsNone(development.Container('abc').expires)
        self.assertEqual(development.Container('abc', 12).expires, 12)
        self.assertEqual(json.dumps(development.Container('abc', 12)), '"abc"')


class ReportAndGate(unittest.TestCase):
    def test_a_provider_that_did_not_run_does_not_pass_the_gate(self):
        with tempfile.TemporaryDirectory() as td:
            f = Path(td)/'dev.json'
            f.write_text(json.dumps(dict(generated_at='2026-01-01T00:00:00+00:00', task=TASK, providers=['claude'],
                                         checks=dict(claude={c: dict(status='verified') for c in hp.DEV}))))
            reasons = hp.dev_gate(TASK, f, pin=Path(td)/'none')
        self.assertFalse([r for r in reasons if r.startswith('claude.')])
        self.assertEqual(len([r for r in reasons if r.startswith('codex.') and r.endswith('missing')]), len(hp.DEV))

    def test_the_window_options_belong_to_the_dev_command(self):
        for argv in (['run', '--grant-mib', '5632'], ['dev-gate', TASK, '--provider', 'claude'], ['dev', TASK, '--grant-mib', '0']):
            with self.subTest(argv), self.assertRaises(SystemExit), mock.patch('sys.stderr'):
                hp.main(argv)


if __name__ == '__main__':
    unittest.main()
