#!/usr/bin/env python3
"""Collect stock screen trials into per-trial rows and recompute solve rates from saved grades (mt#5456).

    uv run --locked python pilot/screen_collect.py --jobs-dir jobs --job dev-screen-d1-claude-fb6d935wt-1 \\
        --job dev-screen-d1-claude-fb6d935wt-2 ... --expect-trials 88 --out pilot/screen/trials.csv \\
        [--summary pilot/screen/summary.json]

Job names are exact Harbor job directories; a split job is named by each child. Each job must be finished and
hold exactly the trials its own `result.json` counts, every trial must be a stock-arm trial on a task in the
frozen split, and `--expect-trials` pins the planned total, so a partial archive is an error rather than a
smaller denominator. Every trial becomes one row, including errored and invalid ones. Nothing is copied from
transcripts: a row holds identifiers, the requested and observed configuration, the outcome, the independent
grade read from the verifier's own files, timings, token counts and API-equivalent estimates.

A trial is SCORED when its client reached a scored outcome (completed, turn_cap or timeout), Harbor recorded
no exception, and the verifier wrote a reward and a positive required-test count. Its grade then comes only from
`verifier/reward.txt` and `verifier/test-stdout.txt`. Anything else is an INFRASTRUCTURE row with its reason;
it is reported, never counted as a failed solve. A scored trial with no submitted patch is labelled
`no_patch`, because its grade then describes the unchanged checkout.
"""
import argparse, csv, json, math, re, sys
from collections import defaultdict
from datetime import datetime
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCORED = ('completed', 'turn_cap', 'timeout')
# Per million tokens: regular input, cached input, cache write, output. Astra's list price is not in
# agent/accounting.py (owned elsewhere), so it is applied here and marked; the source is
# https://developers.openai.com/api/docs/models/gpt-6.3-astra, the rate the mt#5445 report used.
ASTRA = dict(input=8.0, cached=0.40, cache_write=10.0, output=40.0)
FIELDS = ('split', 'job', 'trial', 'task', 'repository', 'provider', 'model_requested', 'models_observed',
          'effort_requested', 'effort_observed', 'status', 'reason', 'outcome', 'reward', 'solved',
          'required_tests', 'passed_tests', 'patch_submitted', 'client_seconds', 'trial_seconds',
          'tokens', 'input', 'cache_read', 'output', 'usd', 'usd_source', 'subscription_only',
          'actual_spend_usd', 'started_at', 'finished_at')


def read_json(p):
    try:
        return json.loads(Path(p).read_text())
    except (OSError, ValueError):
        return None


def grade(verifier):
    """(reward, required, passed) from the verifier's own files, or None where a file is absent."""
    try:
        reward = float((verifier/'reward.txt').read_text().strip())
    except (OSError, ValueError):
        reward = None
    try:
        text = (verifier/'test-stdout.txt').read_text()
        num = lambda k: int(re.search(rf'^{k}: (\d+)', text, re.M)[1])  # noqa: E731
        required, passed = num('Required tests'), num('Required tests that passed')
    except (OSError, TypeError):
        required = passed = None
    return reward, required, passed


def seconds(a, b):
    try:
        return round((datetime.fromisoformat(b.replace('Z', '+00:00')) -
                      datetime.fromisoformat(a.replace('Z', '+00:00'))).total_seconds(), 1)
    except (AttributeError, TypeError, ValueError):
        return None


def price(m):
    if m.get('usd') is not None:
        return m['usd'], m.get('usd_source')
    if m.get('model') == 'gpt-6.3-astra' or m.get('model_requested') == 'gpt-6.3-astra':
        u = m.get('usage') or {}
        write = u.get('cache_write_input_tokens', 0) or 0
        regular = (m.get('input') or 0) - (m.get('cache_read') or 0) - write
        usd = (regular*ASTRA['input'] + (m.get('cache_read') or 0)*ASTRA['cached'] + write*ASTRA['cache_write'] +
               (m.get('output') or 0)*ASTRA['output']) / 1e6
        return round(usd, 6), 'screen_collect-astra-list-price'
    return None, m.get('usd_source')


def trial_row(trial, job, split_of):
    r = read_json(trial/'result.json') or {}
    m = read_json(trial/'agent/session.metrics') or {}
    task = (r.get('task_name') or '').split('/')[-1] or (read_json(trial/'config.json') or {}).get('task', {}).get('path', '').split('/')[-1]
    reward, required, passed = grade(trial/'verifier')
    patch = (trial/'agent/model.patch')
    usd, usd_source = price(m)
    row = dict(split=split_of.get(task, 'unlisted'), job=job, trial=trial.name, task=task,
               repository='NodeBB' if 'NodeBB' in task else 'element-web' if 'element-web' in task else '',
               provider=m.get('provider'), model_requested=m.get('model_requested'),
               models_observed=';'.join(m.get('models_observed') or []),
               effort_requested=m.get('effort_requested'), effort_observed=m.get('effort_observed'),
               outcome=m.get('outcome'), reward=reward, required_tests=required, passed_tests=passed,
               patch_submitted=patch.is_file() and patch.stat().st_size > 0,
               client_seconds=m.get('seconds'), trial_seconds=seconds(r.get('started_at'), r.get('finished_at')),
               tokens=m.get('tokens'), input=m.get('input'), cache_read=m.get('cache_read'), output=m.get('output'),
               usd=usd, usd_source=usd_source, subscription_only=m.get('subscription_only'),
               actual_spend_usd=m.get('actual_spend_usd'), started_at=r.get('started_at'),
               finished_at=r.get('finished_at'))
    exc = r.get('exception_info')
    if not r:
        status, reason = 'infra', 'no result.json'
    elif exc:
        # The exception type only: its message can carry paths or command output, so it stays in the job.
        status, reason = 'infra', f"harbor exception: {exc.get('exception_type') or 'unknown'}"
    elif not m:
        status, reason = 'infra', 'no session.metrics'
    elif m.get('outcome') not in SCORED:
        status, reason = 'infra', f"outcome {m.get('outcome')}"
    elif reward is None or required is None:
        status, reason = 'infra', 'verifier wrote no reward or required-test count'
    elif required <= 0:
        status, reason = 'infra', 'verifier ran no required tests'
    elif m.get('subscription_only') is not True or m.get('actual_spend_usd') not in (0, 0.0):
        status, reason = 'infra', 'subscription-only usage not confirmed'
    else:
        status, reason = 'scored', '' if row['patch_submitted'] else 'no_patch'
    row.update(status=status, reason=reason, solved=(status == 'scored' and reward == 1.0))
    return row


class CollectError(Exception):
    """The requested jobs do not describe a stock screen over the frozen split."""


def resolve_jobs(jobs_dir, jobs):
    """The named Harbor job directories, each once. Names are exact: a split job is named by each of its
    children (`<name>-1`, `<name>-2`), so a missing child is a missing job rather than a smaller denominator.
    Each job must be finished and hold exactly the trials its own record counts."""
    problems, out = [], []
    for name in sorted(set(jobs)):
        d = Path(jobs_dir)/name
        record = read_json(d/'result.json') if d.is_dir() else None
        if record is None:
            problems.append(f'{name}: no job directory with a result.json')
            continue
        stats = record.get('stats') or {}
        trials = [p for p in d.iterdir() if p.is_dir()]
        if not record.get('finished_at') or stats.get('n_running_trials') or stats.get('n_pending_trials'):
            problems.append(f'{name}: job is not finished')
        if any(not (p/'config.json').is_file() for p in trials):
            problems.append(f'{name}: a trial directory has no config.json')
        if len(trials) != record.get('n_total_trials'):
            problems.append(f'{name}: {len(trials)} trial directories, job record counts {record.get("n_total_trials")}')
        out.append(d)
    if problems:
        raise CollectError('incomplete job collection:\n  ' + '\n  '.join(problems))
    return out


def stock_problem(trial, task, split_of):
    """Why TRIAL cannot count in the stock screen, or None. Reads the recorded arm, not the job name."""
    m = read_json(trial/'agent/session.metrics') or {}
    agent = ((read_json(trial/'config.json') or {}).get('agent') or {}).get('import_path') or ''
    if m and m.get('arm') != 'stock':
        return f'arm {m.get("arm")!r}'
    if not agent.endswith('Stock'):
        return f'agent {agent.rsplit(":", 1)[-1] or "unknown"} is not a stock adapter'
    if task not in split_of:
        return 'task is not in the frozen split'
    return None


def collect(jobs_dir, jobs, split_file, expect_trials=None):
    manifest = read_json(split_file) or {'splits': {}}
    split_of = {t['task']: s for s, rows in manifest['splits'].items() for t in rows}
    rows, problems = [], []
    for job in resolve_jobs(jobs_dir, jobs):
        for trial in sorted(p for p in job.iterdir() if (p/'config.json').is_file()):
            row = trial_row(trial, job.name, split_of)
            why = stock_problem(trial, row['task'], split_of)
            if why:
                problems.append(f'{job.name}/{trial.name}: {why}')
            rows.append(row)
    if problems:
        raise CollectError('not a stock screen trial:\n  ' + '\n  '.join(problems))
    if expect_trials is not None and len(rows) != expect_trials:
        raise CollectError(f'{len(rows)} trials collected, the frozen plan has {expect_trials}')
    return rows


def wilson(k, n, z=1.96):
    if not n:
        return None
    p = k/n
    d = 1 + z*z/n
    c = p + z*z/(2*n)
    h = z*math.sqrt(p*(1-p)/n + z*z/(4*n*n))
    return [round((c-h)/d, 3), round((c+h)/d, 3)]


def summarize(rows):
    """Solve rates over scored trials, by split and by each stratum; infrastructure rows counted apart."""
    keys = dict(split=('split',), config=('split', 'model_requested', 'effort_requested'),
                provider=('split', 'provider'), repository=('split', 'repository'),
                task=('split', 'task'))
    out = {}
    for label, cols in keys.items():
        groups = defaultdict(list)
        for r in rows:
            groups[' / '.join(str(r[c]) for c in cols)].append(r)
        out[label] = {}
        for k, rs in sorted(groups.items()):
            scored = [r for r in rs if r['status'] == 'scored']
            solved = sum(r['solved'] for r in scored)
            out[label][k] = dict(trials=len(rs), scored=len(scored), solved=solved, infra=len(rs) - len(scored),
                                 rate=round(solved/len(scored), 3) if scored else None,
                                 tasks=len({r['task'] for r in scored}),
                                 # Pools repeated trials of the same task as if independent: descriptive only.
                                 trial_wilson95=wilson(solved, len(scored)),
                                 no_patch=sum(r['reason'] == 'no_patch' for r in scored),
                                 tokens=sum(r['tokens'] or 0 for r in rs),
                                 usd=round(sum(r['usd'] or 0 for r in rs), 4),
                                 client_seconds=round(sum(r['client_seconds'] or 0 for r in rs), 1))
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--jobs-dir', default='jobs')
    ap.add_argument('--job', action='append', required=True)
    ap.add_argument('--split-file', default=str(HERE/'screen/split.json'))
    ap.add_argument('--out', required=True)
    ap.add_argument('--summary')
    ap.add_argument('--expect-trials', type=int, help='the frozen plan\'s trial count; anything else is an error')
    a = ap.parse_args(argv)
    try:
        rows = collect(a.jobs_dir, a.job, a.split_file, a.expect_trials)
    except CollectError as e:
        print(e, file=sys.stderr)
        return 1
    with open(a.out, 'w', newline='') as f:
        w = csv.DictWriter(f, fieldnames=FIELDS)
        w.writeheader()
        w.writerows(rows)
    s = summarize(rows)
    if a.summary:
        Path(a.summary).write_text(json.dumps(s, indent=2) + '\n')
    json.dump(s['split'], sys.stdout, indent=2)
    print()
    return 0 if rows else 1


if __name__ == '__main__':
    sys.exit(main())
