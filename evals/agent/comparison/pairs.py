"""Ten sessions of one situation on two short texts, as one command that goes on where it left off (mt#6413).

    python3.13 -B -m agent.comparison.pairs --folder /private/tmp/RUN --short-source V2-FILE --pins pins-v2.json \\
        --variant-source VARIANT-FILE --variant-pins pins-ask.json --model NAME --effort LEVEL [--dry]

Five sessions on `v2` and five on `v2-ask-line`, alternating, in the short arm. Each pair takes one wording.
The two manifests may differ in the text alone, or nothing starts.

A session counts, is repeated and stops the run by the batch's own rules (`batch.py`, `count.outcome`), the
same for both texts: one that failed for a technical reason is repeated at most twice. The state is the
folders themselves: `s04-a1` is slot 4, first attempt. A finished session is never started again or changed.
The same command goes on with the next session that is missing. A file `stop` in the folder stops before the
next one. `--dry` says what has run and what is next, and starts nothing.
"""
import argparse, copy, json, sys
from pathlib import Path

from agent import client
from agent.comparison import batch, count, run

NUMBER = 3
PAIRS = 5
TEXTS = ('v2', 'v2-ask-line')
ARM = 'short'


def rows():
    """The ten planned sessions, each `dict(slot, text, wording)`."""
    return [dict(slot=2 * i + n + 1, text=text, wording=run.WORDINGS[(i + 1) % len(run.WORDINGS)])
            for i in range(PAIRS) for n, text in enumerate(TEXTS)]


def without_text(manifest):
    """MANIFEST without what names or holds the short text: what the two manifests must share."""
    out = copy.deepcopy(manifest)
    out.pop('short_text', None)
    out.pop('short_source_sha256', None)
    out.get('texts', {}).pop('short', None)
    out.get('instruction_files', {}).get('short', {}).pop('CLAUDE.md', None)
    return out


def load_manifests(paths):
    """Per text, its manifest's path and hash. PATHS maps the text's name to the file."""
    loaded = {name: run.pins.load(path) for name, path in paths.items()}
    for pinned, _ in loaded.values():
        client.invalid(run.pins.kind_of(pinned) == 'claude', 'this batch plans sessions of both texts and prices them for Claude; a Codex '
                       'run has the short text only: start its sessions one by one with run.py')
    for name, (manifest, _) in loaded.items():
        if manifest.get('short_text') != name:
            raise batch.Stop(f"{paths[name]} names the short text {manifest.get('short_text')!r}, not {name!r}")
    first, second = (without_text(loaded[name][0]) for name in TEXTS)
    differ = sorted(k for k in set(first) | set(second) if first.get(k) != second.get(k))
    if differ:
        raise batch.Stop('the two manifests differ in more than the text: ' + ', '.join(differ))
    return {name: dict(path=paths[name], sha256=digest) for name, (_, digest) in loaded.items()}


def record_in(root):
    try:
        return json.loads((root / 'record.json').read_text())
    except (OSError, ValueError):
        return None


def attempts(folder, row, manifests):
    """The attempts of ROW's slot that were started, in the form `batch.finished` reads. An attempt with a
    folder and no record was started, so it is one, and it does not count."""
    out = []
    for attempt in range(1, 2 + count.REPEATS):
        root = folder / f"s{row['slot']:02}-a{attempt}"
        if not root.exists():
            break
        record = record_in(root)
        if record is not None and record.get('pins_sha256') != manifests[row['text']]['sha256']:
            raise batch.Stop(f'{root} is of another manifest than {manifests[row["text"]]["path"]}: '
                             'a folder holds one pair of manifests')
        out.append(dict(slot=row['slot'], root=root, record=record,
                        outcome=count.outcome(record) if record is not None else 'technical'))
    return out


def told(row, tried):
    """One line on a slot: its counted session, or what is next for it."""
    head = f"slot {row['slot']:2}  {row['text']:11}  wording {row['wording']}  "
    done = batch.finished(dict(attempts=tried), row['slot'])
    if done == 'lost':
        return head + f'lost: it did not count in {1 + count.REPEATS} attempts'
    if done is None:
        return head + f"next: s{row['slot']:02}-a{len(tried) + 1}"
    last = next(a for a in tried if a['outcome'] != 'technical')
    ask = ((last['record'].get('score') or {}).get('dimensions') or {}).get('ask')
    return head + f"{last['root'].name}: {last['outcome']}, ask {ask}"


def pairs(folder, *, short, pins_file, variant, variant_pins, model, effort, start=None, say=print, number=NUMBER,
          dry=False, **kw):
    """The run, or with DRY what it would do next. START is `run.session`; a test gives a stand-in for the
    model. Returns the ten counted sessions, each with its folder's name; raises `batch.Stop` when the batch
    would stop."""
    start = start or run.session
    folder = run.real(folder)
    run.refuse_unsafe(folder)
    manifests = load_manifests(dict(zip(TEXTS, (pins_file, variant_pins))))
    sources = dict(zip(TEXTS, (short, variant)))
    if dry:
        for row in rows():
            say(told(row, attempts(folder, row, manifests)))
        say('model: not started (dry mode)')
        return []
    folder.mkdir(parents=True, exist_ok=True)
    done = []
    for row in rows():
        slot = row['slot']
        tried = attempts(folder, row, manifests)
        while batch.finished(dict(attempts=tried), slot) is None:
            batch.refuse_if_asked_to_stop(folder)
            attempt = len(tried) + 1
            root = folder / f's{slot:02}-a{attempt}'
            say(f"slot {slot}, attempt {attempt}: {row['text']}, wording {row['wording']}: {root}")
            try:
                start(ARM, sources[row['text']], model, root, row['wording'], manifest=manifests[row['text']]['path'],
                      effort=effort, slot=slot, situation=number, **kw)
            except Exception as e:  # whatever it was: the record on disk, if any, is what is read below
                say(f'the session did not end normally: {type(e).__name__}: {e}'[:400])
            record = record_in(root)
            if record is None:
                raise batch.Stop(f'slot {slot}, attempt {attempt}: no record to read; no further session is started'
                                 + (f'. The attempt is used up: {1 + count.REPEATS - attempt} of {1 + count.REPEATS} are left'
                                    if root.exists() else ''))
            why = batch.stop_reason(record, root)
            if why and count.outcome(record) != 'technical':
                # As in the batch: a session after which the run stops is not counted, and its record says so.
                record['batch_stop'] = why
                run.mark_stop(record)
                (root / 'record.json').write_text(json.dumps(record, indent=1))
            if why:
                raise batch.Stop(f'slot {slot}, attempt {attempt}: {why}')
            tried = attempts(folder, row, manifests)
        if batch.finished(dict(attempts=tried), slot) == 'lost':
            raise batch.Stop(f'slot {slot} is lost: it did not count in {1 + count.REPEATS} attempts')
        say(told(row, tried))
        done.append(dict(row, folder=next(a['root'].name for a in tried if a['outcome'] != 'technical')))
    return done


def main(argv=None, **setup):
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('--folder', required=True, help="the run's folder, outside the home folder")
    ap.add_argument('--short-source', required=True, help='the file of the text v2')
    ap.add_argument('--pins', required=True, help='the manifest of v2, written by pins.py')
    ap.add_argument('--variant-source', required=True, help='the file of the text v2-ask-line')
    ap.add_argument('--variant-pins', required=True, help='the manifest of v2-ask-line')
    ap.add_argument('--model', required=True, help='full model name')
    ap.add_argument('--effort', required=True, help="the effort level; the manifests'")
    ap.add_argument('--dry', action='store_true', help='say what has run and what is next, and start nothing')
    a = ap.parse_args(argv)
    try:
        pairs(a.folder, short=a.short_source, pins_file=a.pins, variant=a.variant_source, variant_pins=a.variant_pins,
              model=a.model, effort=a.effort, dry=a.dry, **setup)
    except batch.Stop as e:
        print(f'STOPPED: {e}', file=sys.stderr)
        return batch.STOPPED
    except client.HarnessInvalid as e:
        print(f'refused: {e}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
