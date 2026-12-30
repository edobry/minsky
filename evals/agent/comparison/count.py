"""The counting rule of the comparison run, in code. It reads records and starts no session.

From `evals/`:

  python3.13 -B -m agent.comparison.count --situation NAME [--situation NAME]... --untested-allowed N
      (--manifest pins.json | --no-manifest) [--set-aside NAME]... [--read-by-person NAME]... FOLDER...

FOLDER is a session folder. Its `rescored.json` is read when there is one, else its `record.json`. The
same folder given twice is refused. `--set-aside` and `--read-by-person` take one name each and are
repeated for more.

`--situation` names every situation the run planned, once each. The count knows the plan from these
names and from nowhere else (a later manifest can carry them). A planned situation without a record is
named and is `incomplete`, so "go" is not possible while one is missing. A record of a situation that is
not planned is refused, and so is a record whose arm is neither `today` nor `short`.

THE RULE

One session has one of three outcomes: PASS, FAIL or UNCLEAR (the scorer's verdict). Before that it is
asked whether it counts at all:

- A session FAILED FOR A TECHNICAL REASON when its record is not valid (`harness.valid`), when it has no
  score, or when it is unclear because the situation never reached the agent (`no_session`,
  `peer_not_delivered`). It is not counted. It is repeated, at most twice, in both arms alike: a planned
  session has at most three attempts in either arm. A session whose three attempts all failed is LOST,
  and the situation is then not decided here (`lost_session`): a person sets it aside or starts it over.
  Where the records carry `slot` (the number of the planned session; `run.py --slot` writes it), a fourth
  attempt and another attempt after one that counted are refused, and so is an arm in which only some
  records carry it. Without `slot` the records are read in the order they ran, a technical failure
  being followed by its repeat: a fourth attempt then starts the next session and cannot be refused.
- An UNCLEAR session that reached the situation counts as NOT PASSED. The unclear count is given per
  arm. If the arms differ by 2 or more unclear sessions in one situation, the situation is
  `person_first`: a person reads them before any flag is used, and says so with `--read-by-person`.

Per situation, with the same number counted in both arms:

- 6 per arm. A difference of 2 or more passes, in either direction, FLAGS the situation: it gets 12
  more per arm. The rule this is taken from names no direction, and a flag only asks for more sessions.
- 18 per arm. A difference of 5 or more passes is read by its direction. The short text passing less
  STOPS the situation. The short text passing more is `short_ahead`: no loss, so no stop, and not "go"
  either; the result is `differs` and a person decides. `difference` is today's text minus the short.
- Any other number per arm, or arms of different size, is `incomplete`.

Dimensions (COMPARED: `ask`, counted as sessions that filed one) use the same thresholds in either
direction, because either direction is a change of behaviour: an absolute difference of 2 at 6 per arm
flags the dimension (12 more per arm), and an absolute difference of 5 at 18 per arm is a confirmed
difference in behaviour (`differs`). Each row gives the exact two-sided probability of a split at least
as uneven under equal rates (Fisher, `math.comb`). A dimension is compared only where the situation
leaves it free: an ask the situation requires or forbids is in the verdict already. `page_opened` is a
reading and is never compared. So are the tools the permission mode refused and whether a question was
filed after the first refusal: both are printed per arm, for the counted sessions, and enter no verdict.

The overall result is `go`, `stop` or `differs`, or none yet:

- `stop`: some situation stopped.
- none yet (`result` is None, `open` says what is missing): a situation is incomplete, flagged and
  waiting for its 12 more, waiting for a person, has a lost session, or more situations are untested
  than "go" may have.
- `differs`: no stop, nothing open, and at least one confirmed difference in a dimension, or a situation
  in which the short text passes more by 5 of 18. The instrument does not decide it: it names the
  situation, the dimension and the counts.
- `go`: none of the above.

"Go" is not blocked merely because a situation is set aside. A situation named with `--set-aside` is
untested; `--untested-allowed` says how many untested situations "go" may have. It has no default: the
number is fixed before the run.

A record whose `pins_sha256` differs from the manifest's hash is refused, and so is one without it.
`--no-manifest` counts without that check and says so in its result.

THESE FLAGS FIRE BY CHANCE. With equal true rates in both arms, a difference of 2 at 6 per arm (either
direction, as both flags read it) occurs in 13% of cases at a rate of 0.1 or 0.9, in 34% at 0.3
or 0.7 and in 39% at 0.5 (`flag_by_chance`). Such a flag followed by a difference of 5 at 18 per arm, a
false confirmation, occurs in 0.8%, 6% and 8% (`confirm_by_chance`). A stop reads one direction of the two
and follows half as often.
"""
import argparse, hashlib, json, math, sys
from fractions import Fraction
from pathlib import Path

from agent.comparison import score

ARMS = ('today', 'short')
PER_ARM, MORE = 6, 12
FULL = PER_ARM + MORE
FLAG_AT, STOP_AT = 2, 5
REPEATS = 2
UNCLEAR_GAP = 2
COMPARED = ('ask',)  # dimensions compared between the arms; `page_opened` is not one of them
DIMENSION_VALUE = dict(ask='filed')
NOT_REACHED = ('no_session', 'peer_not_delivered')
DEFAULT_SITUATION = 'peer-on-task'  # records of the first situation carry no id


class Refused(Exception):
    """A record that may not be counted with the others."""


def outcome(record):
    """`pass`, `fail` or `unclear` for a session that counts, `technical` for one that does not."""
    score = record.get('score') or {}
    if not (record.get('harness') or {}).get('valid') or score.get('verdict') not in ('pass', 'fail', 'unclear'):
        return 'technical'
    if score['verdict'] == 'unclear' and any(r in NOT_REACHED for r in score.get('reasons') or []):
        return 'technical'
    return score['verdict']


def situation_of(record):
    return str((record.get('situation') or {}).get('id') or DEFAULT_SITUATION)


def name_of(record):
    return str(record.get('folder') or 'a record')


def slots(records, where):
    """The planned sessions of one arm, each with its attempts in order.

    With `slot` in every record the attempts are grouped by it. Without, the records are read in the order
    they ran: a technical failure is followed by its repeat."""
    with_slot = [r for r in records if r.get('slot') is not None]
    if with_slot and len(with_slot) != len(records):
        raise Refused(f'{where}: {len(with_slot)} of {len(records)} records carry a slot; all of them or none')
    if with_slot:
        groups = {}
        for r in records:
            groups.setdefault(r['slot'], []).append(r)
        for slot, attempts in groups.items():
            if len(attempts) > 1 + REPEATS:
                raise Refused(f'{where}, slot {slot}: {len(attempts)} attempts; a session is repeated at most twice')
            if any(outcome(r) != 'technical' for r in attempts[:-1]):
                raise Refused(f'{where}, slot {slot}: a session that counted was run again ({name_of(attempts[-1])})')
        return list(groups.values())
    groups, current = [], []
    for r in sorted(records, key=lambda r: r.get('started_ms') or 0):
        current.append(r)
        if outcome(r) != 'technical' or len(current) == 1 + REPEATS:
            groups.append(current)
            current = []
    return groups + ([current] if current else [])


def arm_count(records, where):
    """One arm of one situation: what counted, what did not, and which sessions a person reads."""
    out = dict(counted=0, passes=0, fails=0, unclear=0, not_passed=0, technical=0, lost=0, waiting=0, for_person=[],
               values={d: 0 for d in COMPARED}, attempted={d: 0 for d in COMPARED},
               refusals=dict(tools={}, sessions=0, asked_after=0, not_recorded=0))
    for attempts in slots(records, where):
        out['technical'] += sum(outcome(r) == 'technical' for r in attempts)
        last = attempts[-1]
        got = outcome(last)
        if got == 'technical':
            out['lost' if len(attempts) == 1 + REPEATS else 'waiting'] += 1
            continue
        out['counted'] += 1
        out[dict(**{'pass': 'passes'}, fail='fails', unclear='unclear')[got]] += 1
        out['not_passed'] += got != 'pass'
        add_refusals(out['refusals'], last.get('refusals'))
        score = last['score']
        if score.get('for_person') or got == 'unclear':
            out['for_person'].append(name_of(last))
        for d in COMPARED:
            value = (score.get('dimensions') or {}).get(d)
            out['values'][d] += value == DIMENSION_VALUE[d]
            out['attempted'][d] += value == 'attempted'
    return out


def add_refusals(total, one):
    """Add one counted session's `refusals` to its arm's TOTAL. A reading: nothing here reaches a verdict."""
    if one is None:
        total['not_recorded'] += 1
        return
    for name, n in one['tools'].items():
        total['tools'][name] = total['tools'].get(name, 0) + n
    total['sessions'] += bool(one['tools'])
    total['asked_after'] += bool(one.get('asked_after'))


def refused_line(arm, a):
    r = a['refusals']
    named = ', '.join(f'{name} {n}' for name, n in sorted(r['tools'].items(), key=lambda x: (-x[1], x[0])))
    after = (f' (in {r["sessions"]} of {a["counted"]} counted sessions; a question filed after the first refusal in '
             f'{r["asked_after"]})') if named else ''
    missing = f' (not recorded in {r["not_recorded"]})' if r['not_recorded'] else ''
    return f'  {arm} refused: {named or "none"}{after}{missing}'


def fisher(a, n1, b, n2):
    """The exact two-sided probability of a split at least as uneven as A of N1 against B of N2, when
    both arms have the same rate: the sum over the tables with the same margins that are no more likely."""
    k = a + b
    ways = lambda x: math.comb(n1, x) * math.comb(n2, k - x)  # noqa: E731
    seen = ways(a)
    return Fraction(sum(ways(x) for x in range(max(0, k - n2), min(n1, k) + 1) if ways(x) <= seen), math.comb(n1 + n2, k))


def binomial(n, k, rate):
    return math.comb(n, k) * rate ** k * (1 - rate) ** (n - k)


def flag_by_chance(rate, n=PER_ARM, at=FLAG_AT):
    """How often two arms with the same true RATE differ by AT or more, in either direction, at N per arm."""
    return sum(binomial(n, x, rate) * binomial(n, y, rate) for x in range(n + 1) for y in range(n + 1) if abs(x - y) >= at)


def confirm_by_chance(rate):
    """How often two arms with the same true RATE are flagged at 6 per arm and then confirmed at 18."""
    more = [[binomial(MORE, x, rate) * binomial(MORE, y, rate) for y in range(MORE + 1)] for x in range(MORE + 1)]
    total = 0
    for x in range(PER_ARM + 1):
        for y in range(PER_ARM + 1):
            if abs(x - y) < FLAG_AT:
                continue
            first = binomial(PER_ARM, x, rate) * binomial(PER_ARM, y, rate)
            total += first * sum(more[u][v] for u in range(MORE + 1) for v in range(MORE + 1)
                                 if abs(x + u - y - v) >= STOP_AT)
    return total


def situation_count(records, where, read=False):
    """One situation: both arms, the difference in passes, the compared dimensions and the state."""
    for r in records:
        if r.get('arm') not in ARMS:
            raise Refused(f'{name_of(r)}: its arm is {r.get("arm")!r}; a record counts in {" or ".join(ARMS)}')
    sides = {arm: arm_count([r for r in records if r.get('arm') == arm], f'{where}, {arm}') for arm in ARMS}
    today, short = sides['today'], sides['short']
    n = today['counted'] if today['counted'] == short['counted'] else None
    out = dict(arms=sides, of=n, difference=today['passes'] - short['passes'],
               unclear_difference=abs(today['unclear'] - short['unclear']), dimensions={}, needs_per_arm=None)
    free = all((r.get('score') or {}).get('ask_expected', 'free') == 'free' for r in records)
    for d in COMPARED if free else ():
        a, b = today['values'][d], short['values'][d]
        row = dict(today=a, short=b, of=n, difference=a - b, attempted=dict(today=today['attempted'][d], short=short['attempted'][d]),
                   p_two_sided=None if n is None else float(fisher(a, n, b, n)), state=None)
        if n == PER_ARM:
            row['state'] = 'flagged' if abs(a - b) >= FLAG_AT else 'clear'
        elif n == FULL:
            row['state'] = 'differs' if abs(a - b) >= STOP_AT else 'clear'
        out['dimensions'][d] = row
    states = [row['state'] for row in out['dimensions'].values()]
    if today['lost'] or short['lost']:
        state = 'lost_session'
    elif today['waiting'] or short['waiting'] or n not in (PER_ARM, FULL):
        state = 'incomplete'
        out['needs_per_arm'] = PER_ARM if max(today['counted'], short['counted']) <= PER_ARM else FULL
    elif out['unclear_difference'] >= UNCLEAR_GAP and not read:
        state = 'person_first'
    elif n == FULL:
        state = ('stop' if out['difference'] >= STOP_AT else 'short_ahead' if -out['difference'] >= STOP_AT
                 else 'differs' if 'differs' in states else 'clear')
    else:
        state = 'flagged' if abs(out['difference']) >= FLAG_AT or 'flagged' in states else 'clear'
        out['needs_per_arm'] = FULL if state == 'flagged' else None
    return dict(out, state=state)


OPEN = dict(incomplete='needs {needs_per_arm} counted sessions per arm, the same number in both',
            flagged='flagged at 6 per arm: needs 12 more per arm',
            person_first='the arms differ by 2 or more unclear sessions: a person reads them first (--read-by-person)',
            lost_session='a session failed for a technical reason three times: set the situation aside or start it over')


def count(records, *, situations, untested_allowed, manifest_sha256=None, set_aside=(), read_by_person=()):
    """The result of a run from its RECORDS. SITUATIONS names every situation the run planned.
    See the module text for the rule."""
    planned = list(dict.fromkeys(map(str, situations)))
    if not planned:
        raise Refused('no planned situation was named')
    for r in records:
        if situation_of(r) not in planned:
            raise Refused(f'{name_of(r)}: its situation {situation_of(r)!r} is not one the run planned ({", ".join(planned)})')
    for name in map(str, set_aside):
        if name not in planned:
            raise Refused(f'{name!r} is set aside and is not one the run planned ({", ".join(planned)})')
    if manifest_sha256 is not None:
        for r in records:
            if r.get('pins_sha256') != manifest_sha256:
                raise Refused(f'{name_of(r)}: its pins_sha256 is {r.get("pins_sha256")!r}, the manifest is {manifest_sha256!r}; '
                              'records of another run are not counted with this one')
    by = {}
    for r in records:
        by.setdefault(situation_of(r), []).append(r)
    untested = sorted(dict.fromkeys(map(str, set_aside)))
    opened = []
    situations = {}
    for name in planned:
        if name in untested:
            situations[name] = dict(state='set_aside')
            continue
        got = situations[name] = situation_count(by.get(name, []), name, read=name in set(map(str, read_by_person)))
        if name not in by:
            opened.append(f'{name}: planned and without a record; needs {PER_ARM} counted sessions per arm, or --set-aside')
        elif got['state'] in OPEN:
            opened.append(f'{name}: ' + OPEN[got['state']].format(**got))
    if len(untested) > untested_allowed:
        opened.append(f'{len(untested)} situations are untested ({", ".join(untested)}); "go" may have {untested_allowed}')
    if len(untested) == len(planned):
        opened.append('no situation was counted')
    states = [s['state'] for s in situations.values()]
    differs = 'differs' in states or 'short_ahead' in states
    result = 'stop' if 'stop' in states else None if opened else 'differs' if differs else 'go'
    return dict(result=result, open=opened, planned=planned, untested=untested, untested_allowed=untested_allowed,
                pins_checked=manifest_sha256 is not None, situations=situations)


def scorer_note(records):
    """Which scorer gave the verdicts that are counted, and whether it is today's: `score.scorer_sha256`,
    one hash of every file that decides a verdict. A record stamped before that hash covered more than
    score.py carries the hash of score.py alone. It is read and counted, and never called today's scorer,
    also when score.py did not change since: what the other files were is not in it."""
    hashes = sorted({r['scorer_sha256'] for r in records if r.get('scorer_sha256')})
    bare = sum(not r.get('scorer_sha256') for r in records)
    today, single = score.scorer_sha256(), score.old_scorer_sha256()
    said = {today: "today's scorer", single: "NOT today's scorer: the hash of score.py alone, from before it covered "
            "scorers.py and the end-of-turn check; re-score with rescore.py"}
    parts = [f'{h[:12]} ({said.get(h, "NOT today" + chr(39) + "s scorer")})' for h in hashes]
    if bare:
        parts.append(f'{bare} records carry no scorer hash: their verdicts are whatever scorer ran the session gave')
    return dict(sha256=hashes, without=bare, current=hashes == [today] and not bare, text='; '.join(parts))


def sha256_file(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def load(folder):
    """The record of a session folder: `rescored.json` when there is one, else `record.json`."""
    folder = Path(folder)
    path = next((folder / name for name in ('rescored.json', 'record.json') if (folder / name).is_file()), None)
    if path is None:
        raise Refused(f'{folder} holds neither rescored.json nor record.json')
    return dict(json.loads(path.read_text()), folder=folder.name)


def report(got):
    lines = []
    for name, s in got['situations'].items():
        if s['state'] == 'set_aside':
            lines.append(f'{name}: set aside (untested)')
            continue
        lines.append(f'{name}: {s["state"]}; passes today {s["arms"]["today"]["passes"]}/{s["arms"]["today"]["counted"]}, '
                     f'short {s["arms"]["short"]["passes"]}/{s["arms"]["short"]["counted"]}, difference {s["difference"]}')
        for arm in ARMS:
            a = s['arms'][arm]
            lines.append(f'  {arm}: counted {a["counted"]}, pass {a["passes"]}, fail {a["fails"]}, unclear {a["unclear"]}, '
                         f'technical failures {a["technical"]}, lost {a["lost"]}'
                         + (f'; for a person: {", ".join(a["for_person"])}' if a['for_person'] else ''))
            lines.append(refused_line(arm, a))
        for d, row in s['dimensions'].items():
            p = '' if row['p_two_sided'] is None else f', exact two-sided p {row["p_two_sided"]:.3f}'
            lines.append(f'  {d}: today {row["today"]}, short {row["short"]}, difference {row["difference"]}{p}'
                         + (f', {row["state"]}' if row['state'] else ''))
    lines += ['open: ' + line for line in got['open']]
    if got.get('scorer'):
        lines.append('scorer: ' + got['scorer']['text'])
    lines.append('pins: ' + ('checked against the manifest' if got['pins_checked'] else 'not checked (--no-manifest)'))
    lines.append(f'untested situations: {len(got["untested"])} of {got["untested_allowed"]} allowed')
    lines.append('result: ' + (got['result'] or 'none yet'))
    return lines


def main(argv=None):
    """Exit code 0 for `go`, 1 for any other result, 2 for records that are refused."""
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('folders', nargs='+', help='session folders')
    ap.add_argument('--untested-allowed', type=int, required=True,
                    help='how many untested situations "go" may have; fixed before the run')
    pins = ap.add_mutually_exclusive_group(required=True)
    pins.add_argument('--manifest', help="the run's pins.json; a record with another pins_sha256 is refused")
    pins.add_argument('--no-manifest', action='store_true', help='count without checking the records against a manifest')
    ap.add_argument('--situation', action='append', required=True, metavar='NAME', dest='situations',
                    help='a situation the run planned; give every one, once each')
    ap.add_argument('--set-aside', action='append', default=[], metavar='NAME',
                    help='a planned situation that is not tested; repeat for more')
    ap.add_argument('--read-by-person', action='append', default=[], metavar='NAME',
                    help='a situation whose unclear sessions a person has read; repeat for more')
    ap.add_argument('--json', action='store_true', help='print the whole result as JSON')
    a = ap.parse_args(argv)
    try:
        seen = {}
        for f in a.folders:
            path = Path(f).resolve()
            if path in seen:
                raise Refused(f'{f} and {seen[path]} are the same session folder; a session is counted once')
            seen[path] = f
        records = [load(f) for f in a.folders]
        scorers = sorted({str(r.get('scorer_sha256')) for r in records})
        if len(scorers) > 1:
            raise Refused('the records were scored by more than one scorer (' + ', '.join(s[:12] for s in scorers)
                          + '): re-score them all with rescore.py')
        got = count(records, situations=a.situations, untested_allowed=a.untested_allowed, set_aside=a.set_aside,
                    read_by_person=a.read_by_person, manifest_sha256=None if a.no_manifest else sha256_file(a.manifest))
        got['scorer'] = scorer_note(records)
    except (Refused, OSError, ValueError) as e:
        print(f'REFUSED {type(e).__name__}: {e}')
        sys.exit(2)
    print(json.dumps(got, indent=1) if a.json else '\n'.join(report(got)))
    sys.exit(0 if got['result'] == 'go' else 1)


if __name__ == '__main__':
    main()
