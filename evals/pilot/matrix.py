#!/usr/bin/env python3
"""Plan a reproducible benchmark matrix (mt#5428). Dry run by default.

    uv run --locked python pilot/matrix.py --provider claude --models haiku sonnet \\
        --efforts medium high --repeats 3 [--task suite/v2/tasks/<id>] [--execute]

The dry run writes the Harbor job config, expands it with Harbor's own planner,
and checks the trial count, the per-provider concurrency cap and the
subscription-only preflight. `--execute` launches only when every check passes,
with a frozen-harness directory so a changed harness invalidates later trials.
"""
import argparse, asyncio, datetime, json, os, subprocess as sp, sys, uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent
# Provider -> the adapter class prefix. The class picks the client; the model is a kwarg.
PROVIDERS = {'claude': 'Haiku', 'codex': 'Luna'}
EFFORTS = {'claude': ('low', 'medium', 'high', 'xhigh', 'max'),
           'codex': ('minimal', 'low', 'medium', 'high', 'xhigh')}
ARMS = ('stock', 'minsky')
CAP = 4  # concurrent sessions per provider subscription
API_KEY_VARS = ('ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX',
                'OPENAI_API_KEY', 'CODEX_API_KEY')


def job_config(provider, models, efforts, repeats, tasks, concurrency):
    agents = [dict(import_path=f'agent.adapter:{PROVIDERS[provider]}{arm.capitalize()}',
                   n_concurrent=concurrency, concurrency_group=provider,
                   kwargs=dict(pilot_model=m, pilot_effort=e))
              for m in models for e in efforts for arm in ARMS]
    return dict(schema_version=2, n_samples=repeats, n_concurrent_trials=concurrency,
                retry=dict(max_retries=0), environment=dict(type='docker'), agents=agents,
                tasks=[dict(path=t) for t in tasks])


def expand(cfg):
    """Count trials the way Harbor will, so the plan cannot drift from the run."""
    sys.path.insert(0, str(REPO))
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


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--provider', choices=sorted(PROVIDERS), required=True)
    ap.add_argument('--models', nargs='+', required=True)
    ap.add_argument('--efforts', nargs='+', required=True)
    ap.add_argument('--repeats', type=int, default=3)
    ap.add_argument('--task', action='append', help='task directory; default: task.path')
    ap.add_argument('--concurrency', type=int, default=CAP)
    ap.add_argument('--job-name')
    ap.add_argument('--execute', action='store_true', help='launch the job (default: dry run)')
    a = ap.parse_args(argv)
    bad = [e for e in a.efforts if e not in EFFORTS[a.provider]]
    if bad:
        ap.error(f'{a.provider} efforts are {EFFORTS[a.provider]}; got {bad}')
    tasks = a.task or [(REPO / 'task.path').read_text().strip()]
    job = a.job_name or f"matrix-{a.provider}-{datetime.datetime.now(datetime.UTC):%Y%m%dT%H%M%SZ}"
    cfg = job_config(a.provider, a.models, a.efforts, a.repeats, tasks, a.concurrency)
    expected = len(tasks) * len(a.models) * len(a.efforts) * len(ARMS) * a.repeats
    os.chdir(REPO)
    config, trials = expand(cfg)
    problems = check_plan(cfg, trials, expected)
    blockers = preflight(a.provider)
    out = HERE / 'matrix'
    out.mkdir(exist_ok=True)
    path = out / f'{job}.yaml'
    path.write_text(json.dumps(cfg, indent=2))  # JSON is valid YAML
    cells = {}
    for t in trials:
        k = (t.agent.import_path.split(':')[1], t.agent.kwargs.get('pilot_model'), t.agent.kwargs.get('pilot_effort'))
        cells[k] = cells.get(k, 0) + 1
    print(json.dumps(dict(
        mode='execute' if a.execute else 'dry-run', job=job, config=str(path.relative_to(REPO)),
        dimensions=dict(tasks=len(tasks), models=a.models, efforts=a.efforts, arms=list(ARMS), repeats=a.repeats),
        planned_trials=expected, harbor_trials=len(trials),
        per_cell={f'{c}/{m}/{e}': n for (c, m, e), n in sorted(cells.items())},
        concurrency=dict(per_provider=a.concurrency, cap=CAP, job=cfg['n_concurrent_trials']),
        retries=0, plan_problems=problems, preflight_blockers=blockers), indent=2))
    if problems or blockers:
        return 1
    if not a.execute:
        print('Dry run only. Re-run with --execute to launch.', file=sys.stderr)
        return 0
    frozen = out / f'{job}.frozen'
    frozen.mkdir()
    env = {k: os.environ[k] for k in ('USER', 'LOGNAME', 'TMPDIR', 'HOME', 'PATH') if k in os.environ}
    # MINSKY_EVALS_ROOT: pilot/allocator/compose.yaml mounts from it if a task attaches that overlay (mt#5432).
    env.update(PYTHONPATH=str(REPO), HARBOR_FROZEN_DIR=str(frozen), DO_NOT_TRACK='1', HARBOR_DISABLE_TELEMETRY='1',
               UV_NO_PROGRESS='1', NO_COLOR='1', MINSKY_EVALS_ROOT=str(REPO))
    return sp.call(['caffeinate', '-i', 'uv', 'run', '--locked', 'harbor', 'run', '-c', str(path), '--job-name', job], env=env)


if __name__ == '__main__':
    sys.exit(main())
