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


def fixture_evidence(tmp: Path, tasks):
    """Verified fixture reports for the real gate functions, so the offline run passes the same checks."""
    report = tmp/'report.json'
    now = datetime.datetime.now(datetime.UTC).isoformat(timespec='seconds')
    report.write_text(json.dumps(dict(generated_at=now, root=str(hp.ROOT), digest=hp.digests(), checks={
        p: {c: hp.result('verified', 'fixture') for c in hp.OFFLINE + hp.LIVE} for p in hp.PROVIDERS})))
    dev = {}
    for t in tasks:
        name, record = matrix.task_name(t), hp.record_for(matrix.task_name(t))
        if record and record.get('hook_typecheck'):
            dev[name] = tmp/f'dev-{name}.json'
            dev[name].write_text(json.dumps(dict(generated_at=now, root=str(hp.ROOT), task=name, revision=record['revision'],
                                                 profile_digest=hp.profile_digest(record), digest=hp.digests(), checks={
                p: {c: hp.result('verified', 'fixture') for c in hp.DEV} for p in hp.PROVIDERS})))
    return matrix.Evidence(harness=lambda: hp.gate(report), dev=lambda task: hp.dev_gate(task, dev.get(task)),
                           controls=lambda: 'All controls passed\n')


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
        row = dict(trial=d.name, task=task, arm=metrics.get('arm'), env=env, dev_rc=dev.get('rc'),
                   bridged=dev.get('bridged'), reward=(res.get('verifier_result') or {}).get('rewards'),
                   exception=(res.get('exception_info') or {}).get('exception_type'))
        rows.append(row)
        if row['exception']: problems.append(f"{d.name}: exception {row['exception']}")
        if env.get('harbor_dev') != '1' or env.get('task') != task: problems.append(f"{d.name}: client got task {env.get('task')!r}, dev={env.get('harbor_dev')!r}")
        if not env.get('development_prompt'): problems.append(f'{d.name}: prompt lacked the development instructions')
        if not dev.get('bridged'): problems.append(f'{d.name}: no Docker command reached the container')
        if row['reward'] is None: problems.append(f'{d.name}: not graded')
    return problems, rows


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument('--task', action='append', required=True)
    ap.add_argument('--provider', choices=sorted(matrix.PROVIDERS), default='claude')
    a = ap.parse_args(argv)
    job = f'verify-offline-{uuid.uuid4().hex[:8]}'
    with tempfile.TemporaryDirectory(prefix='matrix-verify-') as tmp:
        rc = matrix.main(['--provider', a.provider, '--models', 'offline', '--efforts', 'high', '--repeats', '1',
                          '--offline-client', '--execute', '--job-name', job, *[x for t in a.task for x in ('--task', t)]],
                         evidence=fixture_evidence(Path(tmp), a.task))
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
