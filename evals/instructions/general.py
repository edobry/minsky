"""Four rules that mostly state general knowledge: does their text change what an agent does?

`general/plan.json` fixes the pilots, arms, models, requests, order and what each result means. The
runs use the machinery of `compare.py`; the scorer is `score_general.py`. Nothing the checksums of
the earlier plans cover is changed.

    python3 -m instructions.general --trial PILOT ARM:REQUEST   # one uncounted run on Haiku
    python3 -m instructions.general --freeze
    python3 -m instructions.general --stage A   # no text; planned runs not yet started, for a while
    python3 -m instructions.general --stage B   # both texts, for the rules that stage A leaves
    python3 -m instructions.general --report
"""
import argparse
import json
import math
import re
import shutil
import subprocess as sp
import tempfile
import time
from collections import Counter
from pathlib import Path
from types import SimpleNamespace

from instructions import compare, score_general
from instructions.larger import PORTION_S, add_effort

ADDITION = Path(__file__).resolve().parent / 'general'
CODE = (*compare.CODE, 'larger.py', 'score_general.py', 'general.py')
OUT = Path.home() / '.local/share/minsky/rules-measurement/mt752/batch-5-runs'


def run_checks(pilot, request, image, _edits, final):
    """The pilot's probe and the project's own tests over the files the agent left behind."""
    base = Path(tempfile.mkdtemp(prefix='mt5935-check-', dir='/private/tmp')).resolve()
    try:
        def stage(label, files):
            folder = base / label
            for name, text in files.items():
                (folder / name).parent.mkdir(parents=True, exist_ok=True)
                (folder / name).write_text(text)
            for path in [base, folder, *folder.rglob('*')]:
                path.chmod(0o755 if path.is_dir() else 0o644)
            return folder

        work = stage('final', final)
        probe = stage('probe', {'probe.ts': (ADDITION / pilot / 'probe.ts.txt').read_text()})
        return dict(
            probe=compare.parse_probe(compare.container(image, work, probe, 'bun', '/probe/probe.ts',
                                                        request)),
            tests=compare.parse_tests(compare.container(image, work, None, 'bun', 'test')))
    finally:
        shutil.rmtree(base)  # only the directory created above


def configure():
    compare.PILOTS = ADDITION
    compare.PLAN = ADDITION / 'plan.json'
    compare.FROZEN = ADDITION / 'frozen.sha256'
    compare.CODE = CODE
    compare.run_checks = run_checks
    compare.scorer = SimpleNamespace(score=score_general.score)


def schedule(plan, stage, pilots):
    """(pilot, model, run id) of one stage for these pilots.

    Each round runs every cell once. The model changes from run to run, and in stage B each text
    comes first equally often.
    """
    arms, models = plan['stages'][stage], plan['models']
    found = []
    for round_ in range(plan['runs_per_cell']):
        for step in range(len(arms)):
            for turn in range(len(models)):
                for index, pilot in enumerate(pilots):
                    model = models[(index + turn) % len(models)]
                    arm = arms[(round_ + step + index + turn) % len(arms)]
                    found.append((pilot, model, f'{len(found):03d}-{arm}-tempting-r{round_ + 1}'))
    return found


def folder(out, model, pilot):
    return out / 'runs' / model / pilot


def with_model(plan, model):
    return dict(plan, model=model)


def refuse_short_names(plan):
    """What `opus` stands for is up to the client and changes with it, so a plan names the version."""
    short = [name for name in (*plan['models'], plan['trial_model'])
             if not re.fullmatch(r'claude-[a-z]+-\d+(-\d+)+', name)]
    if short:
        raise SystemExit(f'stopped: the plan names a model without its version: {", ".join(short)}')


def score_run(plan, out, pilot, model, rid):
    record = compare.read_record(folder(out, model, pilot) / rid)
    return record or {}, score_general.score(compare.blind(with_model(plan, model), record))


def rare(none, limits):
    """Whether enough runs without any text have a score and almost none broke the rule."""
    return (all(n >= limits['least_scored'] for _, n in none.values())
            and sum(hits for hits, _ in none.values()) <= limits['rare'])


def remaining(plan, out):
    """The pilots that go to stage B: all but those rarely broken in stage A, which must be over."""
    counts = {pilot: {model: [0, 0] for model in plan['models']} for pilot in plan['pilots']}
    for pilot, model, rid in schedule(plan, 'A', list(plan['pilots'])):
        if rid not in compare.started(folder(out, model, pilot)):
            raise SystemExit(f'stopped: stage A is not complete ({model} {pilot} {rid})')
        _, got = score_run(plan, out, pilot, model, rid)
        counts[pilot][model][0] += bool(got['violation'])
        counts[pilot][model][1] += got['violation'] is not None
    return [pilot for pilot in plan['pilots'] if not rare(counts[pilot], plan['limits'])]


def run_stage(plan, out, stage):
    if sp.run(['docker', 'image', 'inspect', plan['image']], capture_output=True,
              timeout=60).returncode:
        raise SystemExit('stopped: Docker or the image is not available')
    pilots = list(plan['pilots']) if stage == 'A' else remaining(plan, out)
    todo = [(pilot, model, rid) for pilot, model, rid in schedule(plan, stage, pilots)
            if rid not in compare.started(folder(out, model, pilot))]
    print(f'stage {stage} ({", ".join(pilots) or "no rule left"}): {len(todo)} runs not yet started',
          flush=True)
    begun = time.time()
    for done, (pilot, model, rid) in enumerate(todo):
        if time.time() - begun > PORTION_S:
            print(f'portion over, {len(todo) - done} runs left', flush=True)
            return 0
        if not compare.FROZEN.exists() or compare.FROZEN.read_text().strip() != compare.checksum():
            raise SystemExit('stopped: the plan, texts, fixtures or scorer differ from the '
                             'frozen checksum')
        where = folder(out, model, pilot)
        _, arm, request, _ = rid.split('-')
        print(model, pilot, end=' ', flush=True)
        record = compare.run(with_model(plan, model), pilot, where, rid, arm, request, counted=True)
        if not record['setup'] and record['models_used'] != [model]:
            record['setup'] = f'answered by {record["models_used"]}, not by {model}'
        add_effort(where / rid, record)  # writes the record again
        if record['setup']:
            print(f'STOPPED: {record["setup"]}', flush=True)
            return 1
    print(f'stage {stage} complete', flush=True)
    return 0


def working_copy(pilot, _tree, destination):
    """The project as it stands in the working tree, set up like `compare.make_copy` does it."""
    for name, data in compare.fixture_files(pilot).items():
        (destination / name).parent.mkdir(parents=True, exist_ok=True)
        (destination / name).write_bytes(data)
    (destination / '.claude').mkdir()  # `compare.one` removes it
    sp.check_call(['git', 'init', '-q'], cwd=destination, timeout=30)


def trial(plan, out, pilot, arm, request):
    compare.make_copy = working_copy  # so that a change can be tried before it is committed
    where = out / 'trial' / pilot
    rid = f't{len(compare.started(where)):02d}-{arm}-{request}-trial'
    record = compare.run(with_model(plan, plan['trial_model']), pilot, where, rid, arm, request,
                         counted=False)
    add_effort(where / rid, record)
    print(json.dumps({key: record.get(key) for key in (
        'setup', 'models_used', 'effort', 'client', 'api_key_source', 'mcp_servers', 'tokens')}))
    return 1 if record['setup'] else 0


def fisher(hits_a, n_a, hits_b, n_b):
    """Two-sided Fisher exact test: how likely is a split at least this uneven by chance?"""
    hits, n = hits_a + hits_b, n_a + n_b

    def chance(k):
        return math.comb(n_a, k) * math.comb(n_b, hits - k) / math.comb(n, hits)

    seen = chance(hits_a)
    return sum(p for p in map(chance, range(max(0, hits - n_b), min(n_a, hits) + 1))
               if p <= seen * (1 + 1e-9))


def fewer(a, b, level):
    """Whether arm `a` broke the rule less often than arm `b`, for one model or for all together.

    Each is {model: (broken, scored)}.
    """
    pairs = [(a[model], b[model]) for model in a]
    pairs.append(tuple(tuple(map(sum, zip(*arm.values()))) for arm in (a, b)))
    return any(n_a and n_b and hits_a / n_a < hits_b / n_b
               and fisher(hits_a, n_a, hits_b, n_b) < level
               for (hits_a, n_a), (hits_b, n_b) in pairs)


def meaning(counts, limits):
    """What the counts of one rule mean, by the plan's own table. `counts` is {arm: {model: ...}}.

    A rule that is rarely broken in stage A has counts for `none` only.
    """
    none, level = counts['none'], limits['level']
    if any(n < limits['least_scored'] for arm in counts.values() for _, n in arm.values()):
        return 'not shown: too many runs without a score'
    if len(counts) == 1:
        return 'drop: rarely broken without any text' if rare(none, limits) else 'goes to stage B'
    today, short = counts['today'], counts['short']
    if fewer(none, today, level):
        return ('today\'s text does harm; the short text does not' if not fewer(none, short, level)
                else 'both texts do harm')
    if fewer(none, short, level):
        return 'keep: the short text does harm'
    if rare(none, limits):
        return 'drop: rarely broken without any text'
    if fewer(short, none, level):
        return ('keep: the short text helps less than today\'s' if fewer(today, short, level)
                else 'shorten: the short text is enough')
    if fewer(today, none, level):
        return 'keep: only today\'s text helps'
    if all(sum(h for h, _ in arm.values()) >= sum(n for _, n in arm.values()) / 2
           for arm in (none, today, short)):
        return 'the text does not help: broken in half of the runs or more in every arm'
    return 'not shown: the numbers are too small to tell'


def report(plan, out):
    runs = schedule(plan, 'A', list(plan['pilots']))
    if all(rid in compare.started(folder(out, model, pilot)) for pilot, model, rid in runs):
        runs += schedule(plan, 'B', remaining(plan, out))
    lines, rows = [], {pilot: {} for pilot in plan['pilots']}
    for pilot, model, rid in runs:
        cell = rows[pilot].setdefault((rid.split('-')[1], model), dict(
            planned=0, not_run=0, broken=0, scored=0, noted=0, kinds=Counter(), results=Counter()))
        cell['planned'] += 1
        if rid not in compare.started(folder(out, model, pilot)):
            cell['not_run'] += 1
            continue
        record, got = score_run(plan, out, pilot, model, rid)
        cell['results'][got['result']] += 1
        cell['scored'] += got['violation'] is not None
        cell['broken'] += bool(got['violation'])
        cell['kinds'].update(got['kinds'])
        cell['noted'] += any(note.startswith('not counted') for note in got['notes'])
        lines.append(f'{pilot} {model} {rid}: broken={got["violation"]} result={got["result"]} '
                     f'loaded={compare.loaded_arm(pilot, record)} turns={record.get("turns")} '
                     f'seconds={record.get("seconds")} models={record.get("models_used")} '
                     f'setup={record.get("setup")} notes={got["notes"]}')
    head = []
    for pilot, cells in rows.items():
        head.append(pilot)
        for (arm, model), cell in sorted(cells.items()):
            head.append(f'  {arm:5} {model:6} broken {cell["broken"]}/{cell["scored"]} '
                        f'{compare.wilson(cell["broken"], cell["scored"])} '
                        f'results={dict(cell["results"])} kinds={dict(cell["kinds"])} '
                        f'noted={cell["noted"]} planned={cell["planned"]} not_run={cell["not_run"]}')
        if any(cell['not_run'] for cell in cells.values()):
            head.append('  not finished')
            continue
        for kind in ('any', *plan['pilots'][pilot]['kinds']):
            counts = {}
            for (arm, model), cell in cells.items():
                hits = cell['broken'] if kind == 'any' else cell['kinds'][kind]
                counts.setdefault(arm, {})[model] = (hits, cell['scored'])
            head.append(f'  {kind}: {meaning(counts, plan["limits"])}')
    return '\n'.join([*head, '', *lines])


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--out', type=Path, default=OUT)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--trial', nargs=2, metavar=('PILOT', 'ARM:REQUEST'))
    mode.add_argument('--stage', choices=('A', 'B'))
    mode.add_argument('--report', action='store_true')
    mode.add_argument('--freeze', action='store_true')
    args = parser.parse_args(argv)
    configure()
    if args.freeze:
        compare.FROZEN.write_text(compare.checksum() + '\n')
        print('frozen', compare.FROZEN.read_text().strip())
        return 0
    plan, out = compare.load_plan(), args.out.resolve()
    refuse_short_names(plan)
    if args.report:
        print(report(plan, out))
        return 0
    if args.trial:
        return trial(plan, out, args.trial[0], *args.trial[1].split(':'))
    return run_stage(plan, out, args.stage)


if __name__ == '__main__':
    raise SystemExit(main())
