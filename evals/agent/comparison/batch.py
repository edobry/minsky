"""The counted run as one command: the planned sessions in an order drawn from a recorded seed, one
session at a time, the record of each read before the next starts.

    python3.13 -B -m agent.comparison.batch --seed 20270104 --planned-today P --planned-short P --dry
    python3.13 -B -m agent.comparison.batch --seed 20270104 --planned-today P --planned-short P \\
        --short-source .../base-frozen-v1.md --pins .../pins.json --model NAME --effort LEVEL --folder /private/tmp/run-1

THE ORDER (`plan`). Six situations, two arms, six sessions per arm: 72. Within a situation the arms
alternate, the first one drawn; each arm of a situation gets wording 1 three times and wording 2 three
times, in a drawn order; and the situations take turns, each round in a drawn order. The same seed gives the
same 72 rows. A planned session is a slot, numbered 1 to 72; an attempt of it carries the slot in its record,
which is how `count.py` groups a session with its repeats.

`--dry` prints the rows, the seed, whether each situation counts (the check of its pattern, `scorers.py`),
and the planned cost when the two figures are given. It starts nothing: no session, no server, no client,
no scorer, no connection.

A RUN, in this order:
1. The folder's `batch.json` is written, or compared when it is there: a folder holds one seed, one
   manifest and one plan. A run continued in its folder starts no slot that is finished.
2. The gate: `rescore.self_check()`. Any difference stops the run before the first session.
3. One session (`run.session`), in a folder of its own under the run's folder. Its record is read, the
   attempt is written to `batch.json`, and the running cost is printed against the planned figure.
4. A session that did not count for a technical reason (`count.outcome`) is run again, at most twice
   (`count.REPEATS`).

THE RUN STOPS, and starts no further session, when (the first trial's stop conditions):
- a session cannot be started or leaves no record (the sign-in that cannot be shown to be the subscription
  with extra usage off is refused there, by `run.live_launch`);
- a record says `harness.valid` is false, or does not say `harness.subscription_only` is true;
- the rate-limit readings of the session, in its `.limits` file or its stream, do not all show overage off
  and unused (`accounting.claude_overage_ok`), or the `.limits` file is missing;
- a slot is lost: it did not count in three attempts.
A stopped run exits with code 2 and says why. Whether to continue is a person's call: the same command
with the same folder goes on with the slot that stopped, as its next attempt.

THE COST printed is the sum of `cost.points` of every attempt, also of the ones that did not count: they
used their tokens. The planned figure is the number of planned sessions per arm times the points per session
given with `--planned-today` and `--planned-short`. Those two come from the trial's measurements and are not
kept in this repository. A session without a cost is counted and named.
"""
import argparse, json, random, sys
from pathlib import Path

from agent import client
from agent.comparison import count, rescore, run, scorers, situations

NUMBERS = (3, 13, 14, 15, 19, 23)
PER_ARM = count.PER_ARM
STATE = 'batch.json'
STOPPED = 2
TODAY = run.ARMS[0]
# Fixed before the run, and stated with its figures in the pull request that added this file: a situation
# that today's text passes in 3 or fewer of its 6 sessions is set aside as untested, and "go" may have 2
# untested situations of the 6. Changing either starts the counted run over (both are in the manifest's hash).
SET_ASIDE_AT = 3
UNTESTED_ALLOWED = 2


class Stop(Exception):
    """A stop condition: no further session is started."""


def plan(seed, numbers=NUMBERS, per_arm=PER_ARM, arms=run.ARMS, wordings=run.WORDINGS):
    """The planned sessions in their order, each `dict(slot, situation, arm, wording)`."""
    if per_arm % len(wordings):
        raise ValueError(f'{per_arm} sessions per arm cannot hold {len(wordings)} wordings equally often')
    rng = random.Random(f'comparison-batch:{seed}')
    per = {}
    for number in numbers:
        first = rng.randrange(len(arms))
        words = {arm: rng.sample(list(wordings) * (per_arm // len(wordings)), per_arm) for arm in arms}
        order = [arms[(first + i) % len(arms)] for i in range(per_arm * len(arms))]
        per[number] = [(arm, words[arm].pop()) for arm in order]
    rows = []
    for turn in range(per_arm * len(arms)):
        for number in rng.sample(list(numbers), len(numbers)):
            rows.append((number, *per[number][turn]))
    return [dict(slot=i + 1, situation=n, arm=arm, wording=w) for i, (n, arm, w) in enumerate(rows)]


def planned_cost(rows, per_session):
    """The planned points of ROWS, with PER_SESSION points for a session of each arm."""
    return sum(per_session[r['arm']] for r in rows)


def counting():
    """Per situation: whether it counts, and the check of its scorer's pattern when it has one."""
    out = {}
    for number in NUMBERS:
        sit = situations.SITUATIONS[number]
        out[number] = dict(id=sit.id, name=sit.name, counts=situations.counts(number), pattern=scorers.pattern_check(sit.scorer))
    return out


def say_plan(seed, rows, per_session, say):
    say(f'seed: {seed}')
    say(f'planned sessions: {len(rows)}')
    for r in rows:
        say(f"  slot {r['slot']:2}  situation {r['situation']:2}  arm {r['arm']:5}  wording {r['wording']}")
    for number, c in counting().items():
        p = c['pattern']
        checked = ('no pattern to check' if p is None else
                   f"pattern agrees with {p['agree']} of {p['examples']} hand-marked examples, {p['allowed']} may differ")
        say(f"situation {number} ({c['name']}): {'counts' if c['counts'] else 'DOES NOT COUNT'}; {checked}")
    by_arm = {arm: sum(r['arm'] == arm for r in rows) for arm in run.ARMS}
    if per_session is None:
        say('planned cost: not given (--planned-today, --planned-short); '
            + ', '.join(f'{by_arm[arm]} sessions of the {arm} arm' for arm in run.ARMS))
        return
    say('planned cost, points of the weekly allowance: '
        + ' + '.join(f'{by_arm[arm]} x {per_session[arm]}' for arm in run.ARMS)
        + f' = {planned_cost(rows, per_session):.4f}')


def dry(seed, per_session=None, say=print):
    """Print the plan. Nothing is started. Without PER_SESSION the planned cost is said to be not given."""
    rows = plan(seed)
    say_plan(seed, rows, per_session, say)
    say(f"untested situations: set aside when today's text passes {SET_ASIDE_AT} or fewer of {PER_ARM}; "
        f'"go" may have {UNTESTED_ALLOWED} of {len(NUMBERS)}')
    say('self-check: not run in dry mode; a run makes it before the first session')
    say('model: not started (dry mode)')
    return rows


def limits_of(folder):
    """The rate-limit readings of the session in FOLDER: the `.limits` file, and the stream's own events."""
    path = Path(folder) / 'session.limits'
    try:
        filed = json.loads(path.read_text())
    except (OSError, ValueError):
        filed = None
    stream = [e.get('rate_limit_info') or {} for e in run.read_stream(Path(folder) / 'session')
              if isinstance(e, dict) and e.get('type') == 'rate_limit_event']
    return filed, stream


def stop_reason(record, folder):
    """Why no further session may start after this one, or None."""
    harness = record.get('harness') or {}
    if harness.get('valid') is not True:
        return f"the record says the session is not valid: {harness.get('why') or 'no reason given'}"
    if harness.get('subscription_only') is not True:
        return 'the record does not say the session ran on the subscription alone (harness.subscription_only)'
    filed, stream = limits_of(folder)
    if not isinstance(filed, list):
        return 'the session left no readable .limits file: overage cannot be ruled out'
    if not client.acct.claude_overage_ok(filed):
        return 'the .limits file does not show overage off and unused in every reading'
    if stream and not client.acct.claude_overage_ok(stream):
        return 'the stream does not show overage off and unused in every reading'
    return None


def load_state(folder, seed, rows, pins_sha256):
    """The run's state: read and compared when the folder holds one, new otherwise."""
    path = Path(folder) / STATE
    fresh = dict(seed=str(seed), pins_sha256=pins_sha256, plan=rows, attempts=[], stops=[])
    if not path.exists():
        return fresh
    state = json.loads(path.read_text())
    for key in ('seed', 'pins_sha256', 'plan'):
        if state.get(key) != fresh[key]:
            raise Stop(f'{path} is of another run: its {key} differs. A folder holds one seed, one manifest and one plan')
    return state


def save_state(folder, state):
    (Path(folder) / STATE).write_text(json.dumps(state, indent=1))


def spent(state):
    """Points of every attempt so far, and how many attempts have no cost."""
    points = [a.get('points') for a in state['attempts']]
    return sum(p for p in points if p is not None), sum(p is None for p in points)


def finished(state, slot):
    """Whether SLOT needs no further attempt: `counted`, `lost`, or None when it is still to run."""
    attempts = [a for a in state['attempts'] if a['slot'] == slot]
    if any(a['outcome'] != 'technical' for a in attempts):
        return 'counted'
    return 'lost' if len(attempts) >= 1 + count.REPEATS else None


def batch(seed, folder, *, short, model, effort, manifest, per_session, start=run.session, check=rescore.self_check,
          say=print, **kw):
    """The run. START is `run.session`; a test gives a stand-in, and no model is started. Returns the state;
    raises `Stop` with the reason when a stop condition holds."""
    folder = run.real(folder)
    run.refuse_unsafe(folder)
    rows = plan(seed)
    _, pins_sha256 = run.pins.load(manifest)
    folder.mkdir(parents=True, exist_ok=True)
    state = load_state(folder, seed, rows, pins_sha256)
    save_state(folder, state)
    say_plan(seed, rows, per_session, say)
    total = planned_cost(rows, per_session)

    def stop(why):
        state['stops'].append(why)
        save_state(folder, state)
        raise Stop(why)

    problems = check()[0]
    for problem in problems:
        say(f'self-check: {problem}')
    if problems:
        stop(f'the self-check found {len(problems)} differences: no session is started')
    say('self-check: every fixture gives its declared score')
    for position, row in enumerate(rows):
        slot = row['slot']
        while finished(state, slot) is None:
            attempt = 1 + sum(a['slot'] == slot for a in state['attempts'])
            root = folder / f's{slot:02}-a{attempt}'
            say(f"slot {slot}, attempt {attempt}: situation {row['situation']}, arm {row['arm']}, wording {row['wording']}: {root}")
            try:
                start(row['arm'], short, model, root, row['wording'], manifest=manifest, effort=effort, slot=slot,
                      situation=row['situation'], **kw)
            except Exception as e:  # whatever it was: the record on disk, if any, is what is read below
                say(f'the session did not end normally: {type(e).__name__}: {e}'[:400])
            # Read from the file, not from what the call returned: the file is what the count will read.
            try:
                record = json.loads((root / 'record.json').read_text())
            except (OSError, ValueError) as e:
                stop(f'slot {slot}, attempt {attempt}: no record to read ({type(e).__name__}); no further session is started')
            outcome = count.outcome(record)
            score = record.get('score') or {}
            state['attempts'].append(dict(slot=slot, attempt=attempt, folder=root.name, outcome=outcome,
                                          verdict=score.get('verdict'), reasons=score.get('reasons'),
                                          points=(record.get('cost') or {}).get('points')))
            save_state(folder, state)
            used, unpriced = spent(state)
            due = planned_cost(rows[:position + 1], per_session)
            say(f"  {outcome}" + (f" ({score.get('verdict')}: {', '.join(score.get('reasons') or []) or 'no reason'})"
                                  if outcome != 'pass' else ''))
            say(f'  cost so far: {used:.4f} points in {len(state["attempts"])} attempts; planned to this slot {due:.4f}, '
                f'for the whole run {total:.4f}' + (f'; {unpriced} attempts have no cost' if unpriced else ''))
            why = stop_reason(record, root)
            if why:
                stop(f'slot {slot}, attempt {attempt}: {why}')
        if finished(state, slot) == 'lost' and not any(s.startswith(f'slot {slot} is lost') for s in state['stops']):
            stop(f'slot {slot} is lost: it did not count in {1 + count.REPEATS} attempts')
    say(closing(state, folder, manifest))
    return state


def untested(state):
    """The situations that are untested after the run, each with why: its pattern is not fair, or today's
    text passed it in SET_ASIDE_AT or fewer of its planned sessions, which is too rarely to show a loss."""
    arm_of = {r['slot']: (r['situation'], r['arm']) for r in state['plan']}
    passed = {n: 0 for n in NUMBERS}
    for a in state['attempts']:
        number, arm = arm_of[a['slot']]
        passed[number] += a['outcome'] == 'pass' and arm == TODAY
    out = {}
    for number, c in counting().items():
        if not c['counts']:
            out[c['id']] = 'its pattern is not fair on the hand-marked examples'
        elif passed[number] <= SET_ASIDE_AT:
            out[c['id']] = f"today's text passed {passed[number]} of {PER_ARM}"
    return out


def closing(state, folder, manifest):
    """What to run next: the count over the folders of this run, with the untested situations set aside
    and the allowed number of them as it was fixed before the run."""
    aside = untested(state)
    names = ' '.join(f"--situation {situations.SITUATIONS[n].id}" for n in NUMBERS)
    return (''.join(f'situation {i} is untested: {why}\n' for i, why in aside.items())
            + 'all planned sessions have run. Count them with:\n  python3.13 -B -m agent.comparison.count '
            + ' '.join(str(Path(folder) / a['folder']) for a in state['attempts'])
            + f' --manifest {manifest} {names}' + ''.join(f' --set-aside {i}' for i in aside)
            + f' --untested-allowed {UNTESTED_ALLOWED}')


def main(argv=None, **setup):
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('--seed', required=True, help='the seed the order is drawn from; record it')
    ap.add_argument('--planned-today', type=float, help="planned points per session of today's arm; a run needs it")
    ap.add_argument('--planned-short', type=float, help='planned points per session of the short arm; a run needs it')
    ap.add_argument('--dry', action='store_true', help='print the plan and start nothing')
    ap.add_argument('--short-source', help='the frozen short text (base-frozen-v1.md)')
    ap.add_argument('--pins', help="the run's manifest, written by pins.py")
    ap.add_argument('--model', help='full model name')
    ap.add_argument('--effort', help="the effort level; the manifest's")
    ap.add_argument('--folder', help="the run's folder, outside the home folder; a stopped run is continued in it")
    a = ap.parse_args(argv)
    given = a.planned_today is not None and a.planned_short is not None
    per_session = dict(today=a.planned_today, short=a.planned_short) if given else None
    if a.dry:
        dry(a.seed, per_session)
        return 0
    if not (given and a.short_source and a.pins and a.model and a.effort and a.folder):
        ap.error('a run needs --planned-today, --planned-short, --short-source, --pins, --model, --effort and --folder '
                 '(or use --dry)')
    try:
        batch(a.seed, a.folder, short=a.short_source, model=a.model, effort=a.effort, manifest=a.pins,
              per_session=per_session, **setup)
    except Stop as e:
        print(f'STOPPED: {e}', file=sys.stderr)
        return STOPPED
    return 0


if __name__ == '__main__':
    sys.exit(main())
