"""Run pilot/matrix.py's real launch path with the offline client and check what each trial received (mt#5443).

    uv run --locked python -m agent.verify_matrix_launch --task suite/v2/tasks/<id> [--provider claude]

No model is called and no subscription quota is used, but Harbor and Docker run for real: each arm's
offline client gets the task's development container and runs `./dev check` through the bridge, the
patch replay runs, and the independent grader scores the unchanged checkout. The harness reports the
gates read are generated fixtures marked verified in a temporary directory, because a passing live
harness report needs model sessions; the gate functions themselves are the real ones, and the task's
own hashes and preflight record are checked for real. Exit 0 only if every trial carried the task's ID
and development settings, reached the container, and was graded without an exception.
"""
import argparse, datetime, json, sys, tempfile, uuid
from pathlib import Path

EVALS = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(EVALS/'pilot'))
import matrix  # noqa: E402
from agent import harness_preflight as hp  # noqa: E402
from agent.development import PROTOCOL  # noqa: E402


def fixture_evidence(tmp: Path, tasks, provider=None):
    """Verified fixture reports for the real gate functions, so the offline run passes the same checks."""
    report = tmp/'report.json'
    now = datetime.datetime.now(datetime.UTC).isoformat(timespec='seconds')
    report.write_text(json.dumps(dict(generated_at=now, root=str(hp.ROOT), digest=hp.digests(), checks={
        p: {c: hp.result('verified', 'fixture') for c in (hp.EXTRA_OFFLINE if p in hp.EXTRA else hp.OFFLINE + hp.LIVE)}
        for p in ([provider] if provider in hp.EXTRA else hp.PROVIDERS)})))
    dev = {}
    for t in tasks:
        name, record = matrix.task_name(t), hp.record_for(matrix.task_name(t))
        if record and record.get('hook_typecheck'):
            dev[name] = tmp/f'dev-{name}.json'
            dev[name].write_text(json.dumps(dict(generated_at=now, root=str(hp.ROOT), task=name, revision=record['revision'],
                                                 profile_digest=hp.profile_digest(record), digest=hp.digests(), checks={
                p: {c: hp.result('verified', 'fixture') for c in hp.DEV} for p in ([provider] if provider in hp.EXTRA else hp.PROVIDERS)})))
    return matrix.Evidence(harness=lambda: hp.gate(report, provider=provider), dev=lambda task: hp.dev_gate(task, dev.get(task), provider=provider),
                           controls=lambda: 'All controls passed\n')


MODEL, EFFORT = 'offline', 'high'


def required_tests(verifier: Path):
    """(required, passed, outcome) from the grader's own log, as pilot/summary.ts reads it."""
    import re
    log = (verifier/'test-stdout.txt').read_text() if (verifier/'test-stdout.txt').exists() else ''
    num = lambda pat: int(m.group(1)) if (m := re.search(pat, log, re.M)) else None
    outcome = re.search(r'^RESULT: (PASSED|FAILED)', log, re.M)
    return num(r'^Required tests: (\d+)'), num(r'^Required tests that passed: (\d+)'), outcome and outcome.group(1)


def inspect(job: Path):
    """Problems with each trial of a finished job; empty means every trial checked out."""
    problems, trials = [], [d for d in job.iterdir() if (d/'result.json').exists()]
    if not trials:
        return ['no trials recorded'], []
    rows = []
    for d in sorted(trials):
        res = json.loads((d/'result.json').read_text())
        metrics = json.loads((d/'agent/session.metrics').read_text()) if (d/'agent/session.metrics').exists() else {}
        env, dev = metrics.get('environment', {}), metrics.get('dev_command', {})
        task = Path(res.get('task_name') or '').name  # Harbor prefixes the dataset: 'swebench-pro/<task>'
        try:
            executed = len(json.loads((d/'verifier/output.json').read_text()).get('tests') or [])
        except (OSError, ValueError):
            executed = 0
        required, passed, outcome = required_tests(d/'verifier')
        # mt#5445: the bridge records each command's cgroup counters; any OOM kill fails the trial.
        bridge = [json.loads(l) for l in ((d/'agent/session.docker').read_text().splitlines()
                                          if (d/'agent/session.docker').exists() else []) if l.strip()]
        commands = [r for r in bridge if 'via' in r]  # bridge 'failure' rows carry no command
        mem = [r.get('memory') or {} for r in commands]
        # A row without oom_kill had no readable cgroup: that is missing evidence, never a measured zero.
        unreadable = sum(1 for m in mem if 'oom_kill' not in m and 'container_oom_killed' not in m)
        kills = [m['oom_kill'] for m in mem if 'oom_kill' in m] + [m['container_oom_killed'] for m in mem if 'container_oom_killed' in m]
        oom_kills = max(kills) if kills else None
        peak = max((m.get('peak_bytes', 0) for m in mem), default=0) // 1048576 or None
        row = dict(trial=d.name, task=task, arm=metrics.get('arm'), env=env, dev_rc=dev.get('rc'),
                   bridged=dev.get('bridged'), reward=(res.get('verifier_result') or {}).get('rewards'),
                   tests_executed=executed, required=required, required_passed=passed, result=outcome,
                   exception=(res.get('exception_info') or {}).get('exception_type'),
                   dev_peak_mib=peak, dev_limit_mib=max((m.get('limit_bytes', 0) for m in mem), default=0) // 1048576 or None,
                   oom_kills=oom_kills, unreadable_memory_rows=unreadable)
        rows.append(row)
        fail = lambda why: problems.append(f'{d.name}: {why}')
        if row['exception']: fail(f"exception {row['exception']}")
        if not commands: fail('bridge log records no development command')
        if unreadable: fail(f'{unreadable} development command(s) have no readable OOM counters')
        if oom_kills: fail(f'development container recorded {oom_kills} OOM kill(s)')
        if any(r.get('crash') for r in bridge): fail('a development command crashed: ' + next(r['crash'] for r in bridge if r.get('crash')))
        if env.get('harbor_dev') != '1' or env.get('task') != task: fail(f"client got task {env.get('task')!r}, dev={env.get('harbor_dev')!r}")
        if (env.get('model'), env.get('effort')) != (MODEL, EFFORT): fail(f"client got {env.get('model')}/{env.get('effort')}, not {MODEL}/{EFFORT}")
        if not env.get('frozen_dir'): fail('client ran without the frozen-harness directory')
        if not env.get('development_prompt'): fail('prompt lacked the development instructions')
        if env.get('dev_protocol') != PROTOCOL: fail(f"client recorded protocol {env.get('dev_protocol')!r}, not {PROTOCOL!r}")
        # The client must report the check it ran: a missing observation is not a clean one.
        if metrics.get('grading_tests_in_prompt') != []: fail(f"prompt leak check: {metrics.get('grading_tests_in_prompt', 'not recorded')}")
        if dev.get('rc') != 0: fail(f"./dev check exited {dev.get('rc')}")
        if not dev.get('bridged') or any(b.get('rc') != 0 for b in dev['bridged']): fail(f"bridge did not run ./dev check cleanly: {dev.get('bridged')}")
        # The client edits nothing, so a correct grader fails the unchanged checkout, as the nop control does.
        if not executed: fail('grader executed no tests')
        if not (required and outcome == 'FAILED' and passed is not None and passed < required):
            fail(f'grader did not fail the unchanged checkout: {passed}/{required} required tests, {outcome}')
        if row['reward'] != {'reward': 0.0}: fail(f"reward {row['reward']}, expected 0.0 for the unchanged checkout")
    return problems, rows


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument('--task', action='append', required=True)
    ap.add_argument('--provider', choices=sorted(matrix.PROVIDERS), default='claude')
    a = ap.parse_args(argv)
    job = f'dev-verify-offline-{uuid.uuid4().hex[:8]}'  # dev-: a development-mode job, as pilot/summary.ts expects
    with tempfile.TemporaryDirectory(prefix='matrix-verify-') as tmp:
        rc = matrix.main(['--provider', a.provider, '--models', MODEL, '--efforts', EFFORT, '--repeats', '1',
                          '--offline-client', '--execute', '--job-name', job, *[x for t in a.task for x in ('--task', t)]],
                         evidence=fixture_evidence(Path(tmp), a.task, a.provider))
    jobs = sorted((EVALS/'jobs').glob(f'{job}*'))
    problems, rows = [], []
    for j in jobs:
        p, r = inspect(j)
        problems += [f'{j.name}: {x}' for x in p]
        rows += r
    print(json.dumps(dict(matrix_exit=rc, jobs=[j.name for j in jobs], trials=rows, problems=problems), indent=2))
    return 0 if rc == 0 and jobs and not problems else 1


if __name__ == '__main__':
    sys.exit(main())
