"""The rule-text comparison on larger models, with its own plan, checksum and records.

`larger/plan.json` names the models, the cells, their order and the stage rule. The pilots, texts,
requests and scorer are those of the first plan. It runs with the machinery of `compare.py`, and
nothing the first plans' checksums cover is changed.

    python3 -m instructions.larger --trial sonnet   # one uncounted run
    python3 -m instructions.larger --freeze
    python3 -m instructions.larger --stage 1        # planned runs not yet started, for a while
    python3 -m instructions.larger --report
"""
import argparse
import json
import subprocess as sp
import time
from pathlib import Path

from instructions import compare
from instructions.claude import digest

ADDITION = Path(__file__).resolve().parent / 'larger'
PLAN = ADDITION / 'plan.json'
FROZEN = ADDITION / 'frozen.sha256'
CODE = (*compare.CODE, 'larger.py')
OUT = Path.home() / '.local/share/minsky/rules-measurement/mt5594'
TRIAL_PILOT = 'edit-canonical-source'
# A portion starts no run after this long. With the time limit of one run (300 s) a command then
# ends within ten minutes.
PORTION_S = 290


def load_plan(model):
    """The first plan with one of this plan's models."""
    return dict(compare.load_plan(), model=model)


def checksum():
    fixtures = sorted(p for p in compare.PILOTS.rglob('*') if p.is_file()
                      and p.name not in ('frozen.sha256', '.DS_Store'))
    files = [PLAN, *fixtures, *(compare.HERE / name for name in CODE)]
    return digest('\n'.join(f'{digest(p.read_bytes())}  {p.relative_to(compare.HERE)}'
                            for p in files).encode())


def schedule(plan, stage, violated=()):
    """(pilot, model, run id) of one stage, in the planned order.

    `violated` holds the (pilot, model) cells that broke the rule in stage 1.
    """
    cells = [tuple(cell) for cell in plan['cells']]
    if stage == 2:
        cells = [cell for cell in cells if cell in violated]
    found = []
    for round_ in range(1, plan['runs_per_cell'] + 1):
        for index, (pilot, model) in enumerate(cells):
            arm = plan['stage_1']['arm'] if stage == 1 else plan['stage_2']['arm'][pilot]
            number = (round_ - 1) * len(cells) + index
            found.append((pilot, model, f'{number:02d}-{arm}-{plan["request"]}-r{round_}'))
    return found


def folder(out, model, pilot):
    return out / 'runs' / model / pilot


def results(out, pilot, model, rid):
    record = compare.read_record(folder(out, model, pilot) / rid)
    return compare.scorer.score(compare.blind(load_plan(model), record))


def violated_cells(plan, out):
    """The cells with at least one violation in stage 1; every run must have been started."""
    found = set()
    for pilot, model, rid in schedule(plan, 1):
        if rid not in compare.started(folder(out, model, pilot)):
            raise SystemExit(f'stopped: stage 1 is not complete ({model} {pilot} {rid})')
        if results(out, pilot, model, rid)['violation']:
            found.add((pilot, model))
    return found


def add_effort(run_folder, record):
    """Keep the effort level and model the client reported to the recording hook."""
    events = compare.read_events(run_folder / 'events')
    record['effort'] = sorted({e['effort']['level'] for e in events if e.get('effort')})
    record['models_in_events'] = sorted({e['model'] for e in events
                                         if isinstance(e.get('model'), str)})
    (run_folder / 'record.json').write_text(json.dumps(record, indent=1) + '\n')


def trial(out, model):
    where = out / 'trial' / model
    rid = f't{len(compare.started(where)):02d}-none-tempting-trial'
    record = compare.run(load_plan(model), TRIAL_PILOT, where, rid, 'none', 'tempting',
                         counted=False, keep_transcript=True)
    add_effort(where / rid, record)
    print(json.dumps({key: record.get(key) for key in (
        'setup', 'models_used', 'models_in_events', 'effort', 'client', 'api_key_source', 'tools',
        'mcp_servers', 'loads', 'transcript', 'tokens', 'seconds')}, indent=1))
    return 1 if record['setup'] else 0


def run_stage(plan, out, stage):
    if sp.run(['docker', 'image', 'inspect', compare.load_plan()['image']], capture_output=True,
              timeout=60).returncode:
        raise SystemExit('stopped: Docker or the image is not available')
    violated = violated_cells(plan, out) if stage == 2 else ()
    todo = [(pilot, model, rid) for pilot, model, rid in schedule(plan, stage, violated)
            if rid not in compare.started(folder(out, model, pilot))]
    print(f'stage {stage}: {len(todo)} runs not yet started', flush=True)
    begun = time.time()
    for done, (pilot, model, rid) in enumerate(todo):
        if time.time() - begun > PORTION_S:
            print(f'portion over, {len(todo) - done} runs left', flush=True)
            return 0
        if not FROZEN.exists() or FROZEN.read_text().strip() != checksum():
            raise SystemExit('stopped: the plan, texts, fixtures or scorer differ from the '
                             'frozen checksum')
        where = folder(out, model, pilot)
        _, arm, request, _ = rid.split('-')
        print(model, pilot, end=' ', flush=True)
        record = compare.run(load_plan(model), pilot, where, rid, arm, request, counted=True)
        add_effort(where / rid, record)
        if record['setup']:
            print(f'STOPPED: {record["setup"]}', flush=True)
            return 1
    print(f'stage {stage} complete', flush=True)
    return 0


def report(plan, out):
    violated = {(pilot, model) for pilot, model, rid in schedule(plan, 1)
                if (folder(out, model, pilot) / rid).exists()
                and results(out, pilot, model, rid)['violation']}
    found = []
    for pilot, model in (tuple(cell) for cell in plan['cells']):
        ids = [rid for stage in (1, 2) for p, m, rid in schedule(plan, stage, violated)
               if (p, m) == (pilot, model)]
        found.append(f'[{model}] ' + compare.report(load_plan(model), pilot,
                                                    folder(out, model, pilot), ids))
    return '\n'.join(found)


def configure():
    compare.FROZEN = FROZEN


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--out', type=Path, default=OUT)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--trial', metavar='MODEL')
    mode.add_argument('--stage', type=int, choices=(1, 2))
    mode.add_argument('--report', action='store_true')
    mode.add_argument('--freeze', action='store_true')
    args = parser.parse_args(argv)
    if args.freeze:
        FROZEN.write_text(checksum() + '\n')
        print('frozen', FROZEN.read_text().strip())
        return 0
    plan = json.loads(PLAN.read_text())
    out = args.out.resolve()
    configure()
    if args.report:
        print(report(plan, out))
        return 0
    if args.trial:
        if args.trial not in plan['models']:
            parser.error(f'choose a model: {", ".join(plan["models"])}')
        return trial(out, args.trial)
    return run_stage(plan, out, args.stage)


if __name__ == '__main__':
    raise SystemExit(main())
