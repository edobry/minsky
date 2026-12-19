#!/usr/bin/env python3
"""Plan a reproducible benchmark matrix (mt#5428, mt#5443). Dry run by default.

    uv run --locked python pilot/matrix.py --provider claude --models haiku sonnet \\
        --efforts medium high --repeats 3 [--task suite/v2/tasks/<id>]... [--arms stock] [--split discovery] [--execute]

Every trial runs in Docker development mode, as ./dev-pilot does: each client gets
the task's network-disabled development container and grading stays independent.
A source-only run (no dependencies, no container) needs --source-only and says so
in its output.

The dry run writes one Harbor job config per distinct task environment, expands
each with Harbor's own planner, and checks the trial count, the per-provider
concurrency cap, the subscription-only preflight and, for every task, the
evidence a development run needs: the pinned suite and task hashes, a current
`supported` preflight record, the harness report and, where the task runs
TypeScript hooks, the development-mode report and the hook controls. Blockers are
listed per task and nothing launches. `--execute` launches only when every check
passes, runs the jobs one after another so the provider never exceeds its cap,
and re-checks the evidence before each job.
"""
import argparse, asyncio, datetime, json, os, subprocess as sp, sys, uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent
if str(REPO) not in sys.path:
    sys.path.insert(0, str(REPO))

# Provider -> the adapter class prefix. The class picks the client; the model is a kwarg.
PROVIDERS = {'claude': 'Haiku', 'codex': 'Luna'}
EFFORTS = {'claude': ('low', 'medium', 'high', 'xhigh', 'max'),
           'codex': ('minimal', 'low', 'medium', 'high', 'xhigh')}
ARMS = ('stock', 'minsky')
CAP = 4  # concurrent sessions per provider subscription
API_KEY_VARS = ('ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX',
                'OPENAI_API_KEY', 'CODEX_API_KEY')
# agent.harness_preflight names checks '<provider>.<check>'; another provider's checks do not gate this one.
HARNESS_PROVIDERS = ('claude', 'codex')
# Verification only: these classes run agent/offline.py instead of a model client. See --offline-client.
OFFLINE = 'agent.offline:Offline'  # + Haiku/Luna + Stock/Minsky


def task_name(t):
    return Path(t).name


def agent_import(provider, arm, offline=False):
    cls = f'{PROVIDERS[provider]}{arm.capitalize()}'
    return f'{OFFLINE}{cls}' if offline else f'agent.adapter:{cls}'


def job_config(provider, models, efforts, repeats, tasks, concurrency, compose=(), offline=False, arms=ARMS):
    agents = [dict(import_path=agent_import(provider, arm, offline),
                   n_concurrent=concurrency, concurrency_group=provider,
                   kwargs=dict(pilot_model=m, pilot_effort=e))
              for m in models for e in efforts for arm in arms]
    environment = dict(type='docker')
    if compose:
        # Harbor applies compose overlays per job, so a job only ever holds tasks that share them.
        environment['extra_docker_compose'] = [str(REPO/c) for c in compose]
    return dict(schema_version=2, n_samples=repeats, n_concurrent_trials=concurrency,
                retry=dict(max_retries=0), environment=environment, agents=agents,
                tasks=[dict(path=t) for t in tasks])


def expand(cfg):
    """Count trials the way Harbor will, so the plan cannot drift from the run."""
    from harbor.models.job.config import JobConfig
    from harbor.job_plan import JobPlan
    config = JobConfig.model_validate(cfg)
    tasks = asyncio.run(JobPlan.resolve_task_configs(config))
    trials = JobPlan.build_trial_configs(config, tasks, job_id=uuid.uuid4())
    return config, trials


def check_plan(cfg, trials, expected):
    problems = []
    if len(trials) != expected:
        problems.append(f'Harbor expands {len(trials)} trials, plan expects {expected}')
    pools = {}
    for a in cfg['agents']:
        pools.setdefault(a['concurrency_group'], set()).add(a['n_concurrent'])
    for group, limits in pools.items():
        if max(limits) > CAP:
            problems.append(f'{group} pool allows {max(limits)} concurrent sessions; cap is {CAP}')
    if cfg['n_concurrent_trials'] > CAP * len(pools):
        problems.append(f"job allows {cfg['n_concurrent_trials']} trials at once for {len(pools)} provider(s)")
    if cfg['retry']['max_retries'] != 0:
        problems.append('retries would replace a failed trial; every attempt must be kept')
    return problems


def trial_memory(tasks, dev):
    """MiB one trial of any of TASKS needs at its peak (mt#5445): its development container's limit or
    Harbor's grading container's limit, whichever is larger, since the client stops the first before grading."""
    from agent import capacity, profile as profiles
    return max(capacity.trial_demand(profiles.task_dev_memory_mb(t) if dev else 0, profiles.task_memory_mb(t))
               for t in tasks)


def memory_plan(name, tasks, dev, requested, memory):
    """(effective concurrency, report, blocker or None) for one job against Docker's memory as observed now."""
    from agent import capacity
    try:
        demand = trial_memory(tasks, dev)
        effective, report = capacity.plan(requested, CAP, demand, memory())
    except Exception as e:  # Docker down, unreadable task.toml, unknown repository: refuse, never guess
        return 0, {'effective': 0, 'error': str(e)[:300]}, f'{name}: Docker memory could not be assessed: {str(e)[:300]}'
    why = capacity.refusal(report)
    return effective, report, (f'{name}: {why}' if why else None)


def run(args, **kw):
    try:
        return sp.run(args, capture_output=True, text=True, timeout=60, **kw)
    except (OSError, sp.SubprocessError) as e:
        return sp.CompletedProcess(args, 127, '', str(e))


def preflight(provider, env=os.environ, home=Path.home()):
    """Refuse API-key auth, paid overage or credits, and a second running job."""
    problems = [f'{v} is set; only subscription auth may run' for v in API_KEY_VARS if env.get(v)]
    if provider == 'claude':
        p = run(['claude', 'auth', 'status'])
        try:
            auth = json.loads(p.stdout)
        except ValueError:
            auth = {}
        if (auth.get('authMethod'), auth.get('subscriptionType'), auth.get('apiProvider')) != ('claude.ai', 'max', 'firstParty'):
            problems.append('claude is not signed in with a claude.ai Max subscription: ' +
                            json.dumps({k: auth.get(k) for k in ('authMethod', 'subscriptionType', 'apiProvider')}))
        try:
            extra = json.loads((home / '.claude.json').read_text())['oauthAccount']['hasExtraUsageEnabled']
        except (OSError, ValueError, KeyError, TypeError):
            extra = None
        if extra is not False:
            problems.append(f'Claude extra (paid) usage is not confirmed off: hasExtraUsageEnabled={extra}')
    else:
        try:
            mode = json.loads((home / '.codex/auth.json').read_text()).get('auth_mode')
        except (OSError, ValueError):
            mode = None
        if mode != 'chatgpt':
            problems.append(f'codex auth_mode is {mode!r}, not chatgpt')
        # Paid credits are only visible in a session's rate-limit meter; the client refuses them per trial.
    running = run(['pgrep', '-f', 'harbor run'])
    if running.stdout.split():
        problems.append(f'another Harbor job is running ({len(running.stdout.split())} process(es)); sessions would exceed the cap')
    return problems


# ---------- per-task evidence ----------

def for_provider(reasons, provider):
    """Drop the other provider's '<provider>.<check>' reasons; keep this provider's and global ones."""
    others = {p for p in HARNESS_PROVIDERS if p != provider}
    return [r for r in reasons if r.split('.', 1)[0] not in others]


class Evidence:
    """The checks that decide whether a task may spend quota. Every method returns reasons; empty means pass.

    The defaults read the real records; tests replace individual sources, never the decision logic."""
    def __init__(self, suite_head=None, hashes=None, record=None, load=None, harness=None, dev=None, controls=None):
        from agent import harness_preflight as hp, task_preflight as tp, profile as profiles
        self.suite_commit = tp.SUITE_COMMIT
        self.suite_head = suite_head or (lambda: run(['git', '-C', str(REPO/'suite'), 'rev-parse', 'HEAD']).stdout.strip())
        self.hashes = hashes or tp.verify_hashes
        self.record = record or hp.record_for
        self.load = load or profiles.load
        self.harness = harness or (lambda: hp.gate(hp.OUT/'report.json'))
        self.dev = dev or hp.dev_gate
        self.controls = controls or (lambda: (REPO/'pilot/dev/verified.log').read_text())
        self.failed, self.unsupported = tp.Failed, profiles.Unsupported
        self.suite_dir = profiles.SUITE

    def suite(self):
        head = self.suite_head()
        return [] if head == self.suite_commit else [f'suite checkout is at {head or "nothing"}, not the pinned {self.suite_commit}']

    def harness_reasons(self, provider):
        return [f'harness: {r}' for r in for_provider(self.harness(), provider)]

    def task(self, task, provider, dev=True, path=None):
        """Reasons TASK must not run for PROVIDER, and its record (None when there is no usable one).

        PATH is the directory Harbor will be given; it must be the pinned suite's copy of TASK, because
        the hashes and the record below are checked against that copy."""
        reasons = []
        if path is not None and (REPO/path).resolve() != (self.suite_dir/task).resolve():
            reasons.append(f'task path {path} is not the pinned suite directory suite/v2/tasks/{task}')
        try:
            self.hashes(task)
        except (self.failed, OSError) as e:
            reasons.append(f'task files: {e}')
        if not dev:
            return reasons, None
        record = self.record(task)
        if record is None:
            return reasons + [f'no task preflight record; run agent.task_preflight {task}'], None
        if record.get('status') != 'supported':
            return reasons + [f'task preflight record is {record.get("status")!r}, not supported'], None
        if record.get('suite_commit') != self.suite_commit:
            reasons.append(f'task preflight record checked suite {record.get("suite_commit")}, not {self.suite_commit}')
        try:
            self.load(task)
        except (self.unsupported, OSError, ValueError, KeyError) as e:
            reasons.append(f'task preflight record: {e}')
        if record.get('hook_typecheck'):
            reasons += [f'development harness: {r}' for r in for_provider(self.dev(task), provider)]
            try:
                verified = 'All controls passed' in self.controls().splitlines()
            except OSError:
                verified = False
            if not verified:
                reasons.append('hook controls: pilot/dev/verified.log does not say "All controls passed"; '
                               'run agent.verify_dev')
        return reasons, record


def assess(tasks, provider, evidence, dev=True):
    """Blockers by task (plus global ones) and the compose overlays each task needs."""
    blockers = {'global': evidence.suite() + evidence.harness_reasons(provider), 'tasks': {}}
    compose = {}
    for t in tasks:
        name = task_name(t)
        reasons, record = evidence.task(name, provider, dev, path=t)
        blockers['tasks'][name] = reasons
        compose[t] = tuple(record.get('compose') or ()) if (dev and record) else ()
    return blockers, compose


def blocked(blockers):
    return bool(blockers['global']) or any(blockers['tasks'].values())


def split(tasks, compose):
    """One job per distinct compose set, in first-seen order; a task's overlay never reaches another's job."""
    groups = {}
    for t in tasks:
        groups.setdefault(compose[t], []).append(t)
    return list(groups.items())


# ---------- launch ----------

def launch_env(frozen, dev):
    env = {k: os.environ[k] for k in ('USER', 'LOGNAME', 'TMPDIR', 'HOME', 'PATH') if k in os.environ}
    # MINSKY_EVALS_ROOT: pilot/allocator/compose.yaml mounts from it if a task attaches that overlay (mt#5432).
    env.update(PYTHONPATH=str(REPO), HARBOR_FROZEN_DIR=str(frozen), DO_NOT_TRACK='1', HARBOR_DISABLE_TELEMETRY='1',
               UV_NO_PROGRESS='1', NO_COLOR='1', MINSKY_EVALS_ROOT=str(REPO))
    if dev:
        env['HARBOR_DEV'] = '1'  # agent/adapter.py gives each client its task's development container only when set
    return env


def harbor(path, job, env):
    return sp.call(['caffeinate', '-i', 'uv', 'run', '--locked', 'harbor', 'run', '-c', str(path), '--job-name', job], env=env)


def finished(job, expected, jobs_dir=None):
    """Harbor can exit 0 after a Docker error, so the job's own record decides whether it ran."""
    try:
        res = json.loads(((jobs_dir or REPO/'jobs')/job/'result.json').read_text())
    except (OSError, ValueError):
        return 'no result.json'
    if res.get('finished_at') is None:
        return 'job did not finish'
    if res.get('n_total_trials') != expected:
        return f"job ran {res.get('n_total_trials')} trials, plan expects {expected}"
    return None


def split_reasons(tasks, split, split_file):
    """Reasons TASKS may not run as part of SPLIT in SPLIT_FILE (pilot/screen_split.py's frozen manifest).

    A screen names the split it spends quota on, so a held-out task cannot be run as discovery, or the
    reverse, by passing the wrong --task (mt#5456)."""
    try:
        manifest = json.loads(Path(split_file).read_text())
        members = {t['task'] for t in manifest['splits'][split]}
        others = {t['task'] for name, rows in manifest['splits'].items() if name != split for t in rows}
    except (OSError, ValueError, KeyError, TypeError) as e:
        return [f'split manifest {split_file} has no readable split {split!r}: {str(e)[:200]}']
    reasons = []
    for t in tasks:
        name = task_name(t)
        if name in others:
            reasons.append(f'{name} belongs to another split than {split}')
        elif name not in members:
            reasons.append(f'{name} is not in split {split}')
    return reasons


def docker_memory():
    from agent import capacity
    return capacity.snapshot()


def main(argv=None, evidence=None, launch=harbor, subscription=preflight, jobs_dir=None, out=None, memory=docker_memory,
         host_lock=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--provider', choices=sorted(PROVIDERS), required=True)
    ap.add_argument('--models', nargs='+', required=True)
    ap.add_argument('--efforts', nargs='+', required=True)
    ap.add_argument('--repeats', type=int, default=3)
    ap.add_argument('--arms', nargs='+', choices=ARMS, default=list(ARMS),
                    help='arms to run (default: both, paired); a stock-only screen passes --arms stock')
    ap.add_argument('--split', help='refuse any --task outside this split of --split-file (mt#5456)')
    ap.add_argument('--split-file', default=str(HERE/'screen/split.json'))
    ap.add_argument('--task', action='append', help='task directory; repeatable; default: task.path')
    ap.add_argument('--concurrency', type=int, default=CAP)
    ap.add_argument('--job-name')
    ap.add_argument('--source-only', action='store_true',
                    help='run without the development container (the original source-only setup)')
    ap.add_argument('--offline-client', action='store_true',
                    help='verification only: agent/offline.py replaces the model client; no model is called')
    ap.add_argument('--execute', action='store_true', help='launch the jobs (default: dry run)')
    a = ap.parse_args(argv)
    bad = [e for e in a.efforts if e not in EFFORTS[a.provider]]
    if bad:
        ap.error(f'{a.provider} efforts are {EFFORTS[a.provider]}; got {bad}')
    arms = tuple(arm for arm in ARMS if arm in a.arms)  # canonical order; duplicates collapse
    dev = not a.source_only
    tasks = a.task or [(REPO / 'task.path').read_text().strip()]
    stamp = f"{datetime.datetime.now(datetime.UTC):%Y%m%dT%H%M%SZ}"
    # pilot/summary.ts reports jobs/dev-* as development trials and every other job as source-only,
    # so the job name carries the execution mode, whoever chose it.
    prefix = '' if a.source_only else 'dev-'
    job = a.job_name or f"{prefix}matrix-{'offline-' if a.offline_client else ''}{a.provider}-{stamp}"
    if job.startswith('dev-') != (not a.source_only):
        ap.error(f"--job-name must {'not ' if a.source_only else ''}start with 'dev-' for a "
                 f"{'source-only' if a.source_only else 'development'} run; pilot/summary.ts classifies jobs by it")
    os.chdir(REPO)
    evidence = evidence or Evidence()
    blockers, compose = assess(tasks, a.provider, evidence, dev)
    blockers['global'] += subscription(a.provider)
    if a.split:
        blockers['global'] += split_reasons(tasks, a.split, a.split_file)
    out = out or HERE / 'matrix'
    out.mkdir(parents=True, exist_ok=True)
    jobs, problems = [], []
    groups = split(tasks, compose)
    for i, (overlays, group) in enumerate(groups):
        name = job if len(groups) == 1 else f'{job}-{i+1}'
        effective, mem, refused = memory_plan(name, group, dev, a.concurrency, memory)
        if refused:
            blockers['global'].append(refused)
        # A refused job still has its trial plan checked, at a placeholder concurrency of 1 that Harbor's schema
        # requires, but it reports its real 0 and writes no launchable config (mt#5445).
        cfg = job_config(a.provider, a.models, a.efforts, a.repeats, group, max(1, effective), overlays, a.offline_client,
                         arms)
        expected = len(group) * len(a.models) * len(a.efforts) * len(arms) * a.repeats
        _, trials = expand(cfg)
        problems += [f'{name}: {p}' for p in check_plan(cfg, trials, expected)]
        path = None if refused else out / f'{name}.yaml'  # holds machine paths; pilot/matrix/ is not committed
        if path:
            path.write_text(json.dumps(cfg, indent=2))  # JSON is valid YAML
        cells = {}
        for t in trials:
            k = (t.agent.import_path.split(':')[1], t.agent.kwargs.get('pilot_model'), t.agent.kwargs.get('pilot_effort'))
            cells[k] = cells.get(k, 0) + 1
        config = None if path is None else path.relative_to(REPO) if path.is_relative_to(REPO) else path
        jobs.append(dict(job=name, config=config and str(config), tasks=[task_name(t) for t in group],
                         compose=list(overlays), planned_trials=expected, harbor_trials=len(trials),
                         n_concurrent_trials=0 if refused else cfg['n_concurrent_trials'], memory=mem,
                         per_cell={f'{c}/{m}/{e}': n for (c, m, e), n in sorted(cells.items())}, path=path))
    planned = sum(j['planned_trials'] for j in jobs)
    print(json.dumps(dict(
        mode='execute' if a.execute else 'dry-run', environment='source-only' if a.source_only else 'development',
        client='offline' if a.offline_client else 'model', job=job,
        dimensions=dict(tasks=len(tasks), models=a.models, efforts=a.efforts, arms=list(arms), repeats=a.repeats,
                        split=a.split),
        planned_trials=planned, harbor_trials=sum(j['harbor_trials'] for j in jobs),
        jobs=[{k: v for k, v in j.items() if k != 'path'} for j in jobs],
        # The jobs run one after another, so the provider's combined concurrency is the largest single job's.
        # per_provider is what was requested; each job's n_concurrent_trials is what Docker memory allows (mt#5445).
        concurrency=dict(per_provider=a.concurrency, cap=CAP, jobs_run='sequentially',
                         effective={j['job']: j['n_concurrent_trials'] for j in jobs},
                         combined=max(j['n_concurrent_trials'] for j in jobs)),
        retries=0, plan_problems=problems, preflight_blockers=blockers), indent=2))
    if problems or blocked(blockers):
        return 1
    if not a.execute:
        print('Dry run only. Re-run with --execute to launch.', file=sys.stderr)
        return 0
    # One frozen directory for every job: the first trial of a configuration pins its harness fingerprint,
    # and trials in later jobs must match it, so nothing fingerprinted can change between split jobs.
    frozen = out / f'{job}.frozen'
    frozen.mkdir()
    from agent import capacity
    # mt#5445: hold this Docker host for every job, so no other launcher plans against the same memory and a
    # development container outside these trials (a preflight) waits instead of joining mid-job.
    try:
        with (host_lock or capacity.launch_lock)():
            return run_jobs(jobs, tasks, a, evidence, dev, memory, launch, jobs_dir, frozen, subscription)
    except capacity.CapacityError as e:
        print(json.dumps(dict(refused=dict(global_=[str(e)])), indent=2), file=sys.stderr)
        return 1


def run_jobs(jobs, tasks, a, evidence, dev, memory, launch, jobs_dir, frozen, subscription):
    """Launch each job in turn; refuse a job whose evidence or Docker memory no longer holds."""
    for j in jobs:
        # Evidence can age past its 24-hour limit while an earlier job runs; check again before each one.
        again, _ = assess([t for t in tasks if task_name(t) in j['tasks']], a.provider, evidence, dev)
        again['global'] += subscription(a.provider)
        # Docker memory can change while an earlier job runs: re-plan, and only ever lower this job's concurrency.
        effective, mem, refused = memory_plan(j['job'], [t for t in tasks if task_name(t) in j['tasks']], dev,
                                              j['n_concurrent_trials'], memory)
        if refused:
            again['global'].append(refused)
        elif effective < j['n_concurrent_trials']:
            cfg = json.loads(j['path'].read_text())
            cfg['n_concurrent_trials'] = effective
            for agent in cfg['agents']:
                agent['n_concurrent'] = effective
            j['path'].write_text(json.dumps(cfg, indent=2))
            print(json.dumps(dict(job=j['job'], concurrency_lowered_to=effective, memory=mem)), file=sys.stderr)
        if blocked(again):
            print(json.dumps(dict(job=j['job'], refused=again), indent=2), file=sys.stderr)
            return 1
        rc = launch(j['path'], j['job'], launch_env(frozen, dev))
        why = f'harbor exited {rc}' if rc else finished(j['job'], j['planned_trials'], jobs_dir)
        if why:
            print(f"{j['job']}: {why}; later jobs not started", file=sys.stderr)
            return rc or 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
