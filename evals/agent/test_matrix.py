"""pilot/matrix.py gates, job split and launch environment (mt#5443). No model, Docker or quota is used.

The evidence checks run the real agent.harness_preflight gate functions over fixture reports; only the
report files, the subscription probe and the launcher are substituted."""
import contextlib, datetime, io, json, shutil, sys, tempfile, unittest, uuid
from pathlib import Path
from unittest import mock

EVALS = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(EVALS/'pilot'))
import matrix  # noqa: E402
from agent import adapter, harness_preflight as hp  # noqa: E402
from agent.capacity import Snapshot, CapacityError  # noqa: E402
from agent import capacity as _capacity  # noqa: E402
import functools  # noqa: E402

ELEMENT = 'instance_element-hq__element-web-ecfd1736e5dd9808e87911fc264e6c816653e1a9-vnan'
NODEBB = 'instance_NodeBB__NodeBB-8168c6c40707478f71b8af60300830fe554c778c-vf2cf3cbd463b7ad942381f1c6d077626485a1e9e'
TASKS = [f'suite/v2/tasks/{ELEMENT}', f'suite/v2/tasks/{NODEBB}']
SUITE = (EVALS/'suite/v2/tasks'/ELEMENT).is_dir() and (EVALS/'suite/v2/tasks'/NODEBB).is_dir()
PLAN = ['--models', 'm1', 'm2', '--efforts', 'medium', 'high', '--repeats', '3'] + [a for t in TASKS for a in ('--task', t)]


def stamp(age_h=0):
    return (datetime.datetime.now(datetime.UTC) - datetime.timedelta(hours=age_h)).isoformat(timespec='seconds')


class Fixtures:
    """Harness reports written where the real gate functions read them."""
    def __init__(self, test):
        self.tmp = Path(tempfile.mkdtemp())
        test.addCleanup(shutil.rmtree, self.tmp)

    def harness(self, status='verified', age_h=0):
        checks = {p: {c: hp.result(status, 'x') for c in hp.OFFLINE + hp.LIVE} for p in hp.PROVIDERS}
        f = self.tmp/f'report-{uuid.uuid4()}.json'
        f.write_text(json.dumps(dict(generated_at=stamp(age_h), root=str(hp.ROOT), digest=hp.digests(), checks=checks)))
        return lambda: hp.gate(f)

    def dev(self, failing=(), age_h=0):
        record = hp.record_for(ELEMENT)
        checks = {p: {c: hp.result('failed' if f'{p}.{c}' in failing else 'verified', 'x') for c in hp.DEV}
                  for p in hp.PROVIDERS}
        f = self.tmp/f'dev-{uuid.uuid4()}.json'
        f.write_text(json.dumps(dict(generated_at=stamp(age_h), root=str(hp.ROOT), task=ELEMENT, revision=record['revision'],
                                     profile_digest=hp.profile_digest(record), digest=hp.digests(), checks=checks)))
        # mt#5457: pin the hooks of the checkout under test. The committed pin speaks for the checkout
        # verify_dev last ran in, which these tests used to read implicitly through a home-relative root.
        pin = self.tmp/f'hook-sha256-{uuid.uuid4()}'
        pin.write_text(hp.hook_pin())
        return lambda task: hp.dev_gate(task, f, pin=pin)

    def evidence(self, harness=None, dev=None, record=None, controls='All controls passed\n'):
        return matrix.Evidence(harness=harness or self.harness(), dev=dev or self.dev(),
                               record=record or hp.record_for, controls=lambda: controls)


class Launches:
    def __init__(self):
        self.calls = []

    def __call__(self, path, job, env, **kw):
        self.calls.append(dict(config=json.loads(Path(path).read_text()), job=job, env=env, pass_fds=kw.get('pass_fds')))
        return 0


def ok(_provider):
    return []


# Docker memory for the tests: ROOMY fits every trial at the cap; MAC is the 16 GiB Mac of the mt#5445 OOM.
ROOMY = Snapshot(total=64000, others=0, reserved=0, containers=0)
MAC = Snapshot(total=16009, others=700, reserved=0, containers=5)


def memory_of(*snaps):
    """Docker memory as successive matrix.main reads see it; the last value repeats."""
    seen = list(snaps)
    def read():
        return seen.pop(0) if len(seen) > 1 else seen[0]
    return read


@unittest.skipUnless(SUITE, 'needs the pinned suite checkout under evals/suite')
class Matrix(unittest.TestCase):
    def setUp(self):
        self.fx = Fixtures(self)
        self.jobs = self.fx.tmp/'jobs'
        self.ledger = _capacity.Ledger(self.fx.tmp/'ledger')  # never this machine's lock directory

    def main(self, provider, *extra, evidence=None, subscription=ok, launch=None, memory=None, sleep=None):
        out = io.StringIO()
        launch = launch or Launches()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            name = f"{'' if '--source-only' in extra else 'dev-'}test-{uuid.uuid4().hex[:8]}"
            rc = matrix.main(['--provider', provider, *PLAN, '--job-name', name, *extra],
                             evidence=evidence or self.fx.evidence(), launch=launch, subscription=subscription,
                             jobs_dir=self.jobs, out=self.fx.tmp/'matrix', memory=memory or memory_of(ROOMY),
                             ledger=self.ledger, sleep=sleep or (lambda s: self.fail('waited without --wait-s')))
        return rc, json.loads(out.getvalue()), launch

    def finish(self, launch, planned):
        """Harbor's record of a finished job, as matrix.finished reads it."""
        def run(path, job, env, **kw):
            launch(path, job, env, **kw)
            (self.jobs/job).mkdir(parents=True)
            (self.jobs/job/'result.json').write_text(json.dumps(dict(finished_at=stamp(), n_total_trials=planned)))
            return 0
        return run

    def test_mixed_plan_is_48_per_provider_and_scopes_the_allocator_to_nodebb(self):
        for provider in ('claude', 'codex'):
            rc, out, launch = self.main(provider)
            self.assertEqual(rc, 0, out['preflight_blockers'])
            self.assertEqual((out['planned_trials'], out['harbor_trials']), (48, 48))
            self.assertEqual(out['environment'], 'development')
            by_task = {tuple(j['tasks']): j for j in out['jobs']}
            self.assertEqual(by_task[(ELEMENT,)]['compose'], [])
            self.assertEqual(by_task[(NODEBB,)]['compose'], ['pilot/allocator/compose.yaml'])
            self.assertEqual(out['concurrency']['combined'], 4)
            for j in out['jobs']:
                cfg = json.loads(Path(j['config']).read_text())
                overlays = cfg['environment'].get('extra_docker_compose', [])
                self.assertEqual(bool(overlays), j['tasks'] == [NODEBB])
                self.assertTrue(all(a['n_concurrent'] <= matrix.CAP for a in cfg['agents']))
                self.assertLessEqual(cfg['n_concurrent_trials'], matrix.CAP)
            self.assertEqual(launch.calls, [])  # a dry run launches nothing

    def agents_of(self, out):
        return [a for j in out['jobs'] for a in json.loads(Path(j['config']).read_text())['agents']]

    def test_default_plan_stays_paired(self):
        """mt#5456: --arms is opt-in; without it every model and effort still gets both arms."""
        rc, out, _ = self.main('claude')
        self.assertEqual(rc, 0, out['preflight_blockers'])
        self.assertEqual(out['dimensions']['arms'], ['stock', 'minsky'])
        cells = {(a['import_path'], a['kwargs']['pilot_model'], a['kwargs']['pilot_effort']) for a in self.agents_of(out)}
        self.assertEqual(len(cells), 2 * 2 * 2)
        self.assertTrue(any(p.endswith('HaikuMinsky') for p, _, _ in cells))

    def test_stock_only_plan_is_the_exact_cross_product_without_treatment(self):
        """mt#5456: tasks x models x efforts x repeats, stock only."""
        for provider, cls in (('claude', 'HaikuStock'), ('codex', 'LunaStock')):
            rc, out, launch = self.main(provider, '--arms', 'stock')
            self.assertEqual(rc, 0, out['preflight_blockers'])
            self.assertEqual(out['dimensions']['arms'], ['stock'])
            self.assertEqual((out['planned_trials'], out['harbor_trials']), (24, 24))  # 2 tasks x 2 x 2 x 3
            agents = self.agents_of(out)
            self.assertTrue(all(a['import_path'] == f'agent.adapter:{cls}' for a in agents))
            for j in out['jobs']:
                self.assertEqual(j['per_cell'], {f'{cls}/{m}/{e}': 3 for m in ('m1', 'm2') for e in ('high', 'medium')})
            self.assertEqual(launch.calls, [])

    def test_split_guard_refuses_a_task_outside_the_named_split(self):
        manifest = self.fx.tmp/'split.json'
        manifest.write_text(json.dumps(dict(splits=dict(discovery=[dict(task=ELEMENT)], heldout=[dict(task=NODEBB)]))))
        rc, out, launch = self.main('claude', '--arms', 'stock', '--split', 'discovery', '--split-file', str(manifest),
                                    '--execute')
        self.assertEqual(rc, 1)
        self.assertIn(f'{NODEBB} belongs to another split than discovery', out['preflight_blockers']['global'])
        self.assertEqual(launch.calls, [])
        manifest.write_text(json.dumps(dict(splits=dict(discovery=[dict(task=ELEMENT), dict(task=NODEBB)], heldout=[]))))
        rc, out, _ = self.main('claude', '--arms', 'stock', '--split', 'discovery', '--split-file', str(manifest))
        self.assertEqual(rc, 0, out['preflight_blockers'])
        rc, out, _ = self.main('claude', '--arms', 'stock', '--split', 'nope', '--split-file', str(manifest))
        self.assertEqual(rc, 1)

    def test_stock_only_run_still_refuses_failed_controls(self):
        """A task whose preflight controls did not pass blocks a stock screen too."""
        failed = lambda t: dict(hp.record_for(t) or {}, status='failed')  # noqa: E731
        rc, out, launch = self.main('codex', '--arms', 'stock', '--execute', evidence=self.fx.evidence(record=failed))
        self.assertEqual(rc, 1)
        self.assertIn("task preflight record is 'failed', not supported", out['preflight_blockers']['tasks'][ELEMENT])
        self.assertEqual(launch.calls, [])

    def test_failing_codex_dev_report_blocks_codex_before_any_session(self):
        """The 1330872d1 discrepancy: the dry run passed while codex.dev_edit_feedback had failed."""
        ev = self.fx.evidence(dev=self.fx.dev(failing=('codex.dev_edit_feedback',)))
        rc, out, launch = self.main('codex', '--execute', evidence=ev)
        self.assertEqual(rc, 1)
        self.assertIn('development harness: codex.dev_edit_feedback: failed', out['preflight_blockers']['tasks'][ELEMENT])
        self.assertEqual(out['preflight_blockers']['tasks'][NODEBB], [])  # NodeBB runs no TypeScript hooks
        self.assertEqual(launch.calls, [])
        # The other provider's failure does not gate this one.
        rc, out, _ = self.main('claude', evidence=ev)
        self.assertEqual(rc, 0, out['preflight_blockers'])

    def test_expired_or_skipped_evidence_blocks(self):
        for ev, expect in ((self.fx.evidence(dev=self.fx.dev(age_h=30)), 'development harness: report is 30h old'),
                           (self.fx.evidence(harness=self.fx.harness(age_h=30)), 'harness: report is 30h old'),
                           (self.fx.evidence(harness=self.fx.harness(status='skipped')), 'harness: codex.live_activation: skipped')):
            rc, out, launch = self.main('codex', '--execute', evidence=ev)
            blockers = out['preflight_blockers']
            self.assertEqual(rc, 1)
            self.assertIn(expect, blockers['global'] + blockers['tasks'][ELEMENT])
            self.assertEqual(launch.calls, [])

    def test_missing_or_unsupported_record_and_missing_controls_block(self):
        missing = self.fx.evidence(record=lambda t: None if t == NODEBB else hp.record_for(t))
        rejected = self.fx.evidence(record=lambda t: {**hp.record_for(t), 'status': 'rejected'})
        no_controls = self.fx.evidence(controls='1 control failed\n')
        for ev, task, expect in ((missing, NODEBB, 'no task preflight record'),
                                 (rejected, ELEMENT, "is 'rejected', not supported"),
                                 (no_controls, ELEMENT, 'hook controls')):
            rc, out, launch = self.main('claude', '--execute', evidence=ev)
            self.assertEqual(rc, 1)
            self.assertTrue(any(expect in r for r in out['preflight_blockers']['tasks'][task]), out['preflight_blockers'])
            self.assertEqual(launch.calls, [])

    def test_api_credentials_and_paid_overage_refuse(self):
        home = self.fx.tmp/'home'
        (home/'.codex').mkdir(parents=True)
        (home/'.codex/auth.json').write_text(json.dumps(dict(auth_mode='chatgpt')))
        max_plan = mock.Mock(stdout=json.dumps(dict(authMethod='claude.ai', subscriptionType='max', apiProvider='firstParty')))
        idle = mock.Mock(stdout='')
        cases = (('codex', {'OPENAI_API_KEY': 'x'}, False, 'OPENAI_API_KEY is set'),
                 ('claude', {'ANTHROPIC_API_KEY': 'x'}, False, 'ANTHROPIC_API_KEY is set'),
                 ('claude', {}, True, 'extra (paid) usage is not confirmed off'))
        for provider, env, extra, expect in cases:
            (home/'.claude.json').write_text(json.dumps(dict(oauthAccount=dict(hasExtraUsageEnabled=extra))))
            with mock.patch.object(matrix, 'run', side_effect=lambda args, **kw: max_plan if args[0] == 'claude' else idle):
                rc, out, launch = self.main(provider, '--execute',
                                            subscription=lambda p: matrix.preflight(p, env=env, home=home,
                                                                                    unmanaged=lambda: []))
            self.assertEqual(rc, 1)
            self.assertTrue(any(expect in r for r in out['preflight_blockers']['global']), out['preflight_blockers'])
            self.assertEqual(launch.calls, [])

    def test_gemini_plans_both_arms_in_its_own_pool(self):
        """mt#7119"""
        models = ['--models', 'gemini-4-neon', '--efforts', 'medium', '--repeats', '1']
        rc, out, _ = self.main('gemini', *models)
        self.assertEqual(rc, 0, out['preflight_blockers'])
        cells = {c for j in out['jobs'] for c in j['per_cell']}
        self.assertEqual(cells, {'GeminiStock/gemini-4-neon/medium', 'GeminiMinsky/gemini-4-neon/medium'})
        config = json.loads(next((self.fx.tmp/'matrix').glob('*.yaml')).read_text())
        self.assertEqual({a['concurrency_group'] for a in config['agents']}, {'gemini'})
        from agent import adapter, offline
        for arm in ('Stock', 'Minsky'):
            self.assertEqual(getattr(adapter, f'Gemini{arm}').name(), f'gemini-{arm.lower()}')
            self.assertEqual(getattr(offline, f'OfflineGemini{arm}').name(), f'offline_gemini-{arm.lower()}')

    def test_gemini_refuses_a_model_or_effort_agy_does_not_have(self):
        for model, effort in (('gemini-4-carbon', 'xhigh'), ('gemini-9', 'low'), ('gemini-4-neon', 'max')):
            with self.subTest((model, effort)), self.assertRaises(SystemExit):
                self.main('gemini', '--models', model, '--efforts', effort)

    def test_the_offline_client_plans_gemini_with_its_placeholder_model(self):
        """agent.verify_matrix_launch names its model 'offline'."""
        rc, out, _ = self.main('gemini', '--models', 'offline', '--efforts', 'high', '--repeats', '1', '--offline-client')
        self.assertEqual(rc, 0, out['preflight_blockers'])
        self.assertEqual({c for j in out['jobs'] for c in j['per_cell']}, {'OfflineGeminiStock/offline/high', 'OfflineGeminiMinsky/offline/high'})

    def test_each_provider_is_judged_by_its_own_setup_report(self):
        evidence = matrix.Evidence()
        with mock.patch.object(hp, 'gate', lambda path, provider=None: [f'{path.name} for {provider}']):
            self.assertEqual(evidence.harness_reasons('gemini'), ['harness: report-gemini.json for gemini'])
            for covered in hp.PROVIDERS:
                self.assertEqual(evidence.harness_reasons(covered), [f'harness: report.json for {covered}'])

    def test_the_container_report_asked_for_is_the_providers_own(self):
        evidence = matrix.Evidence(hashes=lambda task: None, load=lambda task: None, controls=lambda: 'All controls passed')
        evidence.record = lambda task: dict(status='supported', suite_commit=evidence.suite_commit, hook_typecheck=True)
        with mock.patch.object(hp, 'dev_gate', lambda task, provider=None: [f'{task} for {provider}']):
            for provider in ('gemini', *hp.PROVIDERS):
                self.assertEqual(evidence.task('t', provider)[0], [f'development harness: t for {provider}'])

    def test_gemini_needs_the_plans_sign_in_and_no_key(self):
        from agent import gemini
        for env, signed_in, expect in (({}, True, None), ({}, False, 'agy is not signed in'), ({'GEMINI_API_KEY': 'x'}, True, 'GEMINI_API_KEY is set')):
            with self.subTest(expect), mock.patch.object(gemini, 'signed_in', lambda env: signed_in):
                problems = matrix.preflight('gemini', env=env, unmanaged=lambda: [])
                self.assertEqual(len(problems), 0 if expect is None else 1, problems)
                self.assertTrue(expect is None or expect in problems[0])

    def test_valid_evidence_launches_each_job_in_development_mode_one_after_another(self):
        launch = Launches()
        rc, out, _ = self.main('codex', '--execute', launch=self.finish(launch, 24))
        self.assertEqual(rc, 0, out['preflight_blockers'])
        self.assertEqual([c['job'] for c in launch.calls], [j['job'] for j in out['jobs']])
        self.assertTrue(all(c['job'].startswith('dev-') for c in launch.calls))  # pilot/summary.ts: development
        # One frozen harness for the whole matrix, so a fingerprint pinned in the first job binds the second.
        self.assertEqual(len({c['env']['HARBOR_FROZEN_DIR'] for c in launch.calls}), 1)
        for call in launch.calls:
            env = call['env']
            self.assertEqual(env['HARBOR_DEV'], '1')
            self.assertTrue(Path(env['HARBOR_FROZEN_DIR']).is_dir())
            self.assertFalse(set(matrix.API_KEY_VARS) & set(env))
            self.assertEqual({a['kwargs']['pilot_model'] for a in call['config']['agents']}, {'m1', 'm2'})
            self.assertEqual({a['import_path'] for a in call['config']['agents']},
                             {'agent.adapter:LunaStock', 'agent.adapter:LunaMinsky'})

    def test_evidence_is_rechecked_before_each_later_job(self):
        launch, state = Launches(), {'expired': False}
        fresh = self.fx.evidence()
        def harness():
            return ['report is 25h old'] if state['expired'] else []
        fresh.harness = harness
        def first(path, job, env, **kw):
            self.finish(launch, 24)(path, job, env)
            state['expired'] = True  # the evidence ages out while the first job runs
            return 0
        rc, _, _ = self.main('codex', '--execute', evidence=fresh, launch=first)
        self.assertEqual(rc, 1)
        self.assertEqual(len(launch.calls), 1)

    def test_unfinished_harbor_job_stops_the_run(self):
        launch = Launches()  # writes no result.json
        rc, _, _ = self.main('codex', '--execute', launch=launch)
        self.assertEqual(rc, 1)
        self.assertEqual(len(launch.calls), 1)

    def test_source_only_is_explicit_and_needs_no_development_evidence(self):
        ev = self.fx.evidence(dev=self.fx.dev(failing=('codex.dev_edit_feedback',)), record=lambda t: None)
        launch = Launches()
        rc, out, _ = self.main('codex', '--source-only', '--execute', evidence=ev, launch=self.finish(launch, 48))
        self.assertEqual(rc, 0, out['preflight_blockers'])
        self.assertEqual(out['environment'], 'source-only')
        self.assertEqual(len(out['jobs']), 1)
        self.assertFalse(launch.calls[0]['job'].startswith('dev-'))
        self.assertNotIn('HARBOR_DEV', launch.calls[0]['env'])

    def test_offline_client_replaces_only_the_agent_classes(self):
        _, out, _ = self.main('claude', '--offline-client')
        cfg = json.loads(Path(out['jobs'][0]['config']).read_text())
        self.assertEqual({a['import_path'] for a in cfg['agents']},
                         {'agent.offline:OfflineHaikuStock', 'agent.offline:OfflineHaikuMinsky'})
        self.assertEqual(out['client'], 'offline')

    def test_task_path_must_be_the_pinned_suite_copy(self):
        copy = self.fx.tmp/'elsewhere'/NODEBB
        shutil.copytree(EVALS/'suite/v2/tasks'/NODEBB, copy, symlinks=True)
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            rc = matrix.main(['--provider', 'claude', '--models', 'm1', '--efforts', 'high', '--repeats', '1',
                              '--task', str(copy), '--job-name', 'dev-copy'], evidence=self.fx.evidence(),
                             launch=Launches(), subscription=ok, jobs_dir=self.jobs, out=self.fx.tmp/'matrix',
                             memory=memory_of(ROOMY))
        self.assertEqual(rc, 1)
        self.assertTrue(any('not the pinned suite directory' in r
                            for r in json.loads(out.getvalue())['preflight_blockers']['tasks'][NODEBB]))

    def test_docker_memory_lowers_each_jobs_concurrency_and_keeps_the_trials(self):
        """mt#5445: on the 16 GiB Mac, Element (5 GiB checks) runs 2 at once and NodeBB (3 GiB checks) 3."""
        rc, out, launch = self.main('claude', memory=memory_of(MAC))
        self.assertEqual(rc, 0, out['preflight_blockers'])
        self.assertEqual((out['planned_trials'], out['harbor_trials']), (48, 48))
        by_task = {tuple(j['tasks']): j for j in out['jobs']}
        element, nodebb = by_task[(ELEMENT,)], by_task[(NODEBB,)]
        self.assertEqual((element['n_concurrent_trials'], nodebb['n_concurrent_trials']), (2, 3))
        self.assertEqual((element['memory']['trial_demand_mib'], nodebb['memory']['trial_demand_mib']), (6656, 4608))
        # mt#7057: 512 MiB of each is a Minsky arm's database. A job without that arm does not need it.
        rc, out, _ = self.main('claude', '--arms', 'stock', memory=memory_of(MAC))
        self.assertEqual(rc, 0, out['preflight_blockers'])
        self.assertEqual({j['memory']['trial_demand_mib'] for j in out['jobs']}, {6144, 4096})

    def test_a_lowered_job_says_so_and_writes_it_into_its_config(self):
        rc, out, launch = self.main('claude', memory=memory_of(MAC))
        by_task = {tuple(j['tasks']): j for j in out['jobs']}
        element, nodebb = by_task[(ELEMENT,)], by_task[(NODEBB,)]
        self.assertEqual(element['memory']['reduced_because'], 'Docker memory')
        self.assertEqual(out['concurrency']['effective'], {element['job']: 2, nodebb['job']: 3})
        self.assertEqual(out['concurrency']['per_provider'], 4)
        for j in (element, nodebb):
            cfg = json.loads(Path(j['config']).read_text())
            self.assertEqual({a['n_concurrent'] for a in cfg['agents']}, {j['n_concurrent_trials']})
            self.assertEqual(cfg['n_concurrent_trials'], j['n_concurrent_trials'])
        self.assertEqual(launch.calls, [])

    def test_insufficient_or_unknown_docker_memory_refuses_before_any_session(self):
        small = Snapshot(total=5000, others=700, reserved=0, containers=1)
        busy = Snapshot(total=16009, others=700, reserved=3 * 5120, containers=8)
        def down():
            raise CapacityError('docker info failed: Cannot connect to the Docker daemon')
        for memory, expect in ((memory_of(small), 'one trial needs 6656 MiB but only 3276 MiB is free'),
                               (memory_of(busy), '15360 reserved by running memory-limited containers'),
                               (down, 'Docker memory could not be assessed: docker info failed')):
            for f in (self.fx.tmp/'matrix').glob('*.yaml'):
                f.unlink()
            rc, out, launch = self.main('codex', '--execute', memory=memory, launch=self.finish(Launches(), 24))
            self.assertEqual(rc, 1)
            self.assertTrue(any(expect in r for r in out['preflight_blockers']['global']), out['preflight_blockers'])
            # Review finding: a refused job reports its real 0 and leaves no launchable config behind.
            self.assertEqual(set(out['concurrency']['effective'].values()), {0})
            self.assertEqual(out['concurrency']['combined'], 0)
            self.assertTrue(all(j['config'] is None and j['n_concurrent_trials'] == 0 for j in out['jobs']), out['jobs'])
            self.assertTrue(all(j['memory']['effective'] == 0 for j in out['jobs']), out['jobs'])
            self.assertEqual(sorted((self.fx.tmp/'matrix').glob('*.yaml')), [])
        # A refused run never reaches Harbor, so no client and no subscription session starts.
        launch = Launches()
        self.main('codex', '--execute', memory=memory_of(small), launch=launch)
        self.assertEqual(launch.calls, [])

    def test_docker_memory_is_rechecked_before_each_later_job(self):
        # Reads: plan Element, plan NodeBB, then before launching each job.
        tight = Snapshot(total=16009, others=700, reserved=2 * 4096, containers=7)  # one 4 GiB trial fits
        launch = Launches()
        rc, out, _ = self.main('claude', '--execute', memory=memory_of(ROOMY, ROOMY, ROOMY, tight),
                               launch=self.finish(launch, 24))
        self.assertEqual(rc, 0, out['preflight_blockers'])
        self.assertEqual([c['config']['n_concurrent_trials'] for c in launch.calls], [4, 1])
        self.assertEqual({a['n_concurrent'] for a in launch.calls[1]['config']['agents']}, {1})
        launch = Launches()
        full = Snapshot(total=16009, others=700, reserved=3 * 5120, containers=8)
        rc, _, _ = self.main('claude', '--execute', memory=memory_of(ROOMY, ROOMY, ROOMY, full),
                             launch=self.finish(launch, 24))
        self.assertEqual(rc, 1)
        self.assertEqual(len(launch.calls), 1)  # the second job is refused, not overcommitted

    def test_a_launcher_from_before_mt5469_holding_the_host_launches_nothing(self):
        """Review finding (R2), kept for the live exclusive screen: a new matrix never joins an old exclusive job."""
        held = functools.partial(_capacity.launch_lock, self.ledger.launch, self.ledger.admission)
        launch = Launches()
        with held():
            rc, out, _ = self.main('claude', '--execute', launch=self.finish(launch, 24))
        self.assertEqual(rc, 1)
        self.assertEqual(launch.calls, [])
        rc, out, _ = self.main('claude', '--execute', launch=self.finish(launch, 24))
        self.assertEqual(rc, 0, out['preflight_blockers'])
        self.assertEqual(len(launch.calls), 2)

    def test_a_job_runs_beside_another_reservation_that_leaves_room_and_records_it(self):
        """mt#5469 AT: two launchers overlap when the budget holds both; each job's record names the other."""
        launch = Launches()
        with _capacity.reserve(_capacity.fixed(20000), 'preflight', 'pf-x', ledger=self.ledger,
                               observe=lambda **k: ROOMY):
            rc, out, _ = self.main('claude', '--execute', launch=self.finish(launch, 24))
        self.assertEqual(rc, 0, out['preflight_blockers'])
        self.assertEqual(len(launch.calls), 2)
        for j in out['jobs']:
            record = json.loads((self.fx.tmp/'matrix'/f"{j['job']}.capacity.json").read_text())
            self.assertEqual([r['label'] for r in record['concurrent']], ['pf-x'])
            self.assertEqual(record['harbor_exit'], 0)
        self.assertEqual(list(self.ledger.reservations.glob('*.json')), [])

    def test_a_reservation_that_fills_the_host_lowers_or_refuses_later_jobs(self):
        """mt#5469 AT: an oversized or racing launch is sized under the lock and never overcommits."""
        launch = Launches()
        # 64000 - 1024 - 52000 leaves 10976 MiB: one Element trial (6656) or two NodeBB trials (4608).
        with _capacity.reserve(_capacity.fixed(52000), 'matrix', 'other', ledger=self.ledger,
                               observe=lambda **k: ROOMY):
            rc, out, _ = self.main('claude', '--execute', launch=self.finish(launch, 24))
        self.assertEqual(rc, 0, out['preflight_blockers'])
        self.assertEqual(sorted(c['config']['n_concurrent_trials'] for c in launch.calls), [1, 2])
        launch = Launches()
        with _capacity.reserve(_capacity.fixed(60000), 'matrix', 'other', ledger=self.ledger,
                               observe=lambda **k: ROOMY):
            rc, out, _ = self.main('claude', '--execute', launch=self.finish(launch, 24))
        self.assertEqual(rc, 1)
        self.assertEqual(launch.calls, [])

    def test_wait_s_lets_a_job_start_when_the_host_is_full_at_planning(self):
        """R1: --execute --wait-s waits for another reservation to release instead of refusing at planning."""
        launch = Launches()
        blocker = contextlib.ExitStack()
        blocker.enter_context(_capacity.reserve(_capacity.fixed(60000), 'matrix', 'other', ledger=self.ledger,
                                                observe=lambda **k: ROOMY))
        waited = []
        def sleep(s):
            waited.append(s)
            blocker.close()  # the other job finishes while this one waits
        rc, out, _ = self.main('claude', '--execute', '--wait-s', '60', launch=self.finish(launch, 24), sleep=sleep)
        self.assertEqual(rc, 0, out['preflight_blockers'])
        self.assertEqual(len(waited), 1)
        self.assertTrue(all('waits_for_capacity' in j['memory'] for j in out['jobs']))
        self.assertEqual([c['config']['n_concurrent_trials'] for c in launch.calls], [4, 4])
        self.assertTrue(all(len(c['pass_fds']) == 2 for c in launch.calls))  # Harbor holds the reservation
        # Without --wait-s, a full host still refuses before any session.
        blocker = contextlib.ExitStack()
        blocker.enter_context(_capacity.reserve(_capacity.fixed(60000), 'matrix', 'other', ledger=self.ledger,
                                                observe=lambda **k: ROOMY))
        with blocker:
            launch = Launches()
            rc, out, _ = self.main('claude', '--execute', launch=self.finish(launch, 24))
            self.assertEqual(rc, 1)
            self.assertEqual(launch.calls, [])

    def test_provider_sessions_reserved_elsewhere_lower_this_job(self):
        launch = Launches()
        with _capacity.reserve(_capacity.fixed(1000, {'claude': 3}), 'dev-pilot', 'dp', ledger=self.ledger,
                               observe=lambda **k: ROOMY):
            rc, out, _ = self.main('claude', '--execute', launch=self.finish(launch, 24))
            self.assertEqual(rc, 0, out['preflight_blockers'])
            self.assertEqual({c['config']['n_concurrent_trials'] for c in launch.calls}, {1})
            launch = Launches()
            rc, out, _ = self.main('codex', '--execute', launch=self.finish(launch, 24))  # codex is not held
            self.assertEqual({c['config']['n_concurrent_trials'] for c in launch.calls}, {4})

    def test_harbor_outside_any_reservation_refuses(self):
        problems = matrix.preflight('codex', env={}, home=self.fx.tmp, unmanaged=lambda: [4242])
        self.assertTrue(any('1 Harbor process(es) run outside any capacity reservation' in p for p in problems))
        problems = matrix.preflight('codex', env={}, home=self.fx.tmp, unmanaged=lambda: [])
        self.assertFalse(any('Harbor process' in p for p in problems))

    def test_job_name_must_carry_the_execution_mode(self):
        for extra in (['--job-name', 'matrix-x'], ['--source-only', '--job-name', 'dev-x']):
            with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
                matrix.main(['--provider', 'claude', *PLAN, *extra], evidence=self.fx.evidence(), launch=Launches(),
                            subscription=ok, jobs_dir=self.jobs, out=self.fx.tmp/'matrix')


class ClientEnvironment(unittest.TestCase):
    def test_development_task_and_settings_reach_the_client(self):
        env = adapter.child_environment(ELEMENT, 'm1', 'high', base=dict(HARBOR_DEV='1', PATH='/bin'))
        self.assertEqual((env['HARBOR_DEV_TASK'], env['HARBOR_MODEL'], env['HARBOR_EFFORT']), (ELEMENT, 'm1', 'high'))

    def test_source_only_client_gets_no_development_task(self):
        self.assertNotIn('HARBOR_DEV_TASK', adapter.child_environment(ELEMENT, base=dict(PATH='/bin')))

    def test_development_protocol_comes_from_this_checkout_only(self):
        from agent.development import PROTOCOL
        env = adapter.child_environment(ELEMENT, base=dict(HARBOR_DEV='1', HARBOR_DEV_PROTOCOL='stale', PATH='/bin'))
        self.assertEqual(env['HARBOR_DEV_PROTOCOL'], PROTOCOL)
        self.assertNotIn('HARBOR_DEV_PROTOCOL', adapter.child_environment(ELEMENT, base=dict(HARBOR_DEV_PROTOCOL='x', PATH='/bin')))

    def test_every_approved_task_prompt_hides_its_grading_tests(self):
        # The adapter's own composition over every supported preflight record: the arms and providers share
        # task_prompt(), so one prompt per task is what each of them receives.
        from agent import offline, profile as profiles
        issue = 'Fix the reported bug in the current checkout.'
        records = [r for r in profiles.RECORDS.glob('*.json') if json.loads(r.read_text()).get('status') == 'supported']
        self.assertTrue(records)
        for r in records:
            p = profiles.Profile(**{k: v for k, v in json.loads(r.read_text()).items() if k in profiles.Profile.__dataclass_fields__})
            with self.subTest(p.task):
                text = adapter.task_prompt(issue, p)
                self.assertIn('./dev check', text)
                self.assertEqual(offline.grading_tests_in_prompt(p, text), [])
                self.assertNotIn('held by the evaluator', text)
        self.assertIn('held by the evaluator', adapter.task_prompt(issue))

    def test_offline_client_reports_grading_tests_in_the_harness_instructions(self):
        from types import SimpleNamespace
        from agent import offline
        p = SimpleNamespace(public_tests=['test/a-test.js'], hidden_tests=['test/b-test.js'])
        issue = 'Fix the bug test/a-test.js exposes.\n\n'
        self.assertEqual(offline.grading_tests_in_prompt(p, issue + offline.HARNESS_INSTRUCTIONS + ' Run ./dev check.'), [])
        self.assertEqual(offline.grading_tests_in_prompt(p, issue + offline.HARNESS_INSTRUCTIONS + ' Run ./dev test test/b-test.js.'),
                         ['test/b-test.js'])

    def test_offline_agent_names_its_provider_and_checks_its_own_outcome(self):
        from agent import offline
        a = offline.OfflineLunaMinsky(logs_dir=Path(tempfile.mkdtemp()))
        self.assertEqual(a.name(), 'offline_luna-minsky')
        self.assertEqual(a.client, Path(offline.__file__).resolve())
        a.validate('minsky', dict(offline=True, outcome='completed'))
        with self.assertRaises(ValueError):
            a.validate('minsky', dict(offline=True, outcome='infra_error'))


if __name__ == '__main__':
    unittest.main()


class OfflineVerification(unittest.TestCase):
    """agent/verify_matrix_launch.inspect over trial records shaped like Harbor's."""
    def trial(self, root, name='t1', dev_rc=0, bridge_rc=0, reward=0.0, model='offline', log=None, tests=3, oom_kill=0, docker=True,
              protocol=None, leaked=None):
        from agent import verify_matrix_launch as v
        d = root/name
        (d/'agent').mkdir(parents=True); (d/'verifier').mkdir()
        (d/'result.json').write_text(json.dumps(dict(task_name=f'swebench-pro/{NODEBB}', verifier_result=dict(rewards=dict(reward=reward)))))
        (d/'agent/session.metrics').write_text(json.dumps(dict(arm='stock', environment=dict(
            harbor_dev='1', task=NODEBB, model=model, effort=v.EFFORT, frozen_dir=True, development_prompt=True,
            dev_protocol=protocol if protocol is not None else v.PROTOCOL),
            dev_command=dict(rc=dev_rc, bridged=[dict(via='cli', args=['check'], rc=bridge_rc)]),
            **({} if leaked == 'absent' else dict(grading_tests_in_prompt=leaked or [])))))
        (d/'verifier/output.json').write_text(json.dumps(dict(tests=[{}]*tests)))
        if docker:
            mem = {} if oom_kill is None else dict(oom_kill=oom_kill, peak_bytes=3 << 30, limit_bytes=5 << 30)
            (d/'agent/session.docker').write_text(json.dumps(dict(via='baseline', rc=0, memory=mem)) + '\n' +
                                                  json.dumps(dict(via='cli', rc=0, memory=mem)) + '\n')
        (d/'verifier/test-stdout.txt').write_text(log if log is not None else 'Required tests: 9\nRequired tests that passed: 2\nRESULT: FAILED\n')
        return v

    def test_clean_offline_trial_passes(self):
        root = Path(tempfile.mkdtemp()); self.addCleanup(shutil.rmtree, root)
        v = self.trial(root)
        self.assertEqual(v.inspect(root)[0], [])

    def test_failed_check_wrong_settings_or_bogus_grading_fail(self):
        cases = (dict(dev_rc=1), dict(bridge_rc=2), dict(model='haiku'), dict(reward=1.0), dict(tests=0),
                 dict(protocol=''), dict(protocol='guided'), dict(leaked=['test/groups.js']), dict(leaked='absent'),  # mt#5470
                 dict(oom_kill=1), dict(docker=False), dict(oom_kill=None),  # unreadable counters are not zero kills
                 dict(log='Required tests: 9\nRequired tests that passed: 9\nRESULT: PASSED\n'), dict(log=''))
        for case in cases:
            root = Path(tempfile.mkdtemp()); self.addCleanup(shutil.rmtree, root)
            v = self.trial(root, **case)
            self.assertTrue(v.inspect(root)[0], case)
