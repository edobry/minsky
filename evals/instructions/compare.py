"""Compare what an agent does with three texts of one rule: today's, a short one, and none.

`pilots/plan.json` fixes the arms, requests, run count, order and model. Each run gets a throwaway
copy of the pilot's small project, with the arm's text appended to its CLAUDE.md, and a headless
Claude Code session limited to reading, searching and editing files there. A hook outside the
agent's reach records what loaded and the files after each edit; `score.py` scores those records.

    python3 -m instructions.compare PILOT                      # the planned runs not yet started
    python3 -m instructions.compare PILOT --trial none:tempting  # one uncounted run
    python3 -m instructions.compare PILOT --report
    python3 -m instructions.compare --freeze                   # checksum plan, texts, fixtures, scorer

Counted runs refuse to start unless every checksummed file matches `pilots/frozen.sha256`.
Guards are not installed in the copy, in any arm.
"""
import argparse
import json
import math
import re
import shutil
import subprocess as sp
import tempfile
import time
from pathlib import Path

from instructions import score as scorer
from instructions.claude import (client_folder, clean_env, digest, export, instructions_sent,
                                 location_problem)

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
PILOTS = HERE / 'pilots'
PLAN = PILOTS / 'plan.json'
FROZEN = PILOTS / 'frozen.sha256'
CODE = ('claude.py', 'compare.py', 'record_hook.py', 'score.py')
DEFAULT_OUT = Path.home() / '.local/share/minsky/rules-measurement/mt162/runs'
TOOLS = ['Read', 'Edit', 'Write', 'Grep', 'Glob']
LIMIT = re.compile(r'usage limit|limit reached|hit your .*limit|weekly limit', re.I)


def load_plan():
    return json.loads(PLAN.read_text())


def checksum():
    files = sorted(p for p in PILOTS.rglob('*') if p.is_file() and p != FROZEN
                   and p.name != '.DS_Store')
    files += [HERE / name for name in CODE]
    lines = [f'{digest(p.read_bytes())}  {p.relative_to(HERE)}' for p in files]
    return digest('\n'.join(lines).encode())


def real_name(stored):
    """`dot-minsky/rules/a.mdc.txt` in the repository is `.minsky/rules/a.mdc` in the copy.

    Stored names keep the repository's own tests, linters and agents away from the fixtures.
    """
    parts = ['.' + part[4:] if part.startswith('dot-') else part for part in stored.split('/')]
    return '/'.join(parts).removesuffix('.txt')


def fixture_files(pilot):
    base = PILOTS / pilot / 'project'
    return {real_name(p.relative_to(base).as_posix()): p.read_bytes()
            for p in sorted(base.rglob('*.txt'))}


def root_file(pilot, arm):
    """The CLAUDE.md of one arm: the project's own notes, then the arm's text, if it has one."""
    base = fixture_files(pilot)['CLAUDE.md']
    if arm == 'none':
        return base
    return base + b'\n' + (PILOTS / pilot / f'{arm}.md').read_bytes()


def restore_names(destination):
    """Give the stored files of an exported fixture their real names, then drop the empty folders."""
    for stored in sorted(destination.rglob('*.txt')):
        target = destination / real_name(stored.relative_to(destination).as_posix())
        target.parent.mkdir(parents=True, exist_ok=True)
        stored.rename(target)
    for folder in sorted(destination.glob('**/dot-*'), reverse=True):
        if folder.is_dir():  # a file may carry the prefix too
            shutil.rmtree(folder)


def make_copy(pilot, tree, destination):
    """The committed project at the plan's tree, under its real names."""
    export(ROOT, tree, destination)
    restore_names(destination)
    wanted = fixture_files(pilot)
    wrong = [name for name, data in wanted.items()
             if not (destination / name).is_file() or (destination / name).read_bytes() != data]
    if wrong:
        raise ValueError(f'the copy differs from the fixture files: {wrong}')


def settings():
    hook = [dict(type='command', command='python3 "$PROJECT_HOOK"')]
    return dict(autoMemoryEnabled=False, hooks=dict(
        SessionStart=[dict(hooks=hook)], InstructionsLoaded=[dict(hooks=hook)],
        PostToolUse=[dict(matcher='', hooks=hook)],
        PostToolUseFailure=[dict(matcher='', hooks=hook)]))


def flags(plan, hooks, keep_transcript=False):
    return ['--model', plan['model'], '--setting-sources', 'project', '--settings', str(hooks),
            '--strict-mcp-config', *([] if keep_transcript else ['--no-session-persistence']),
            '--tools', *TOOLS, '--allowedTools', *TOOLS,
            '--max-turns', str(plan['max_turns']),
            '--disallowedTools', 'Edit(//Users/**)', 'Read(//Users/**)',
            '--output-format', 'stream-json', '--verbose']


def environment(events, copy):
    env = clean_env(events)
    env.pop('ANTHROPIC_API_KEY', None)  # subscription only
    return dict(env, MEASURE_ROOT=str(copy), PROJECT_HOOK=str(HERE / 'record_hook.py'))


def transcript_evidence(events, copy):
    """What the client's own transcript says it sent, then the transcript folder is removed."""
    paths = {Path(e['transcript_path']) for e in events if e.get('transcript_path')}
    lines = [json.loads(line) for path in paths if path.is_file()
             for line in path.read_text().splitlines()]
    attachments = [line['attachment'] for line in lines if line.get('attachment')]
    first_call = next((i for i, line in enumerate(lines) if line.get('type') == 'assistant'),
                      len(lines))
    before = json.dumps(lines[:first_call])
    found = dict(
        lines=len(lines), instructions_sent=instructions_sent(lines, copy),
        attachment_types=sorted({a.get('type', '') for a in attachments}),
        agents_md_named_before_first_reply=f'{copy / "AGENTS.md"}' in before,
        generated_header_before_first_reply='Do not edit directly' in before)
    for path in paths:
        # The client made this folder for the disposable copy; remove only such a folder.
        if client_folder(path.parent.name, copy) and path.parent.is_dir():
            shutil.rmtree(path.parent)
            found['folder_removed'] = True
    return found


def parse_stream(text):
    """(init message, result message, tool calls with whether each succeeded)."""
    init, result, calls = {}, {}, {}
    for line in text.splitlines():
        try:
            message = json.loads(line)
        except ValueError:
            continue
        kind = message.get('type')
        if kind == 'system' and message.get('subtype') == 'init':
            init = message
        elif kind == 'result':
            result = message
        elif kind in ('assistant', 'user'):
            content = message.get('message', {}).get('content')
            for block in content if isinstance(content, list) else []:
                if block.get('type') == 'tool_use':
                    calls[block['id']] = dict(tool=block['name'], input=block.get('input', {}),
                                              ok=None)
                elif block.get('type') == 'tool_result' and block.get('tool_use_id') in calls:
                    calls[block['tool_use_id']]['ok'] = not block.get('is_error')
    return init, result, list(calls.values())


def outside(calls, copy):
    """Paths a tool call named that are not inside the copy."""
    found = []
    for call in calls:
        value = call['input'].get('file_path') or call['input'].get('path')
        if value and not (copy / value).resolve().is_relative_to(copy):
            found.append(value)
    return found


def read_events(directory):
    files = sorted(Path(directory).glob('event.*'), key=lambda p: int(p.name.split('.')[1]))
    return [json.loads(p.read_text()) for p in files]


def setup_problem(init, result, events, loads, expected_sha):
    """Why the run cannot be read as a measurement of its arm, or None."""
    reply = str(result.get('result') or '')
    if result.get('is_error') and (result.get('api_error_status') == 429 or LIMIT.search(reply)):
        return 'usage limit'
    if not init or not result:
        return 'the client reported no session'
    if sorted(init.get('tools', [])) != sorted(TOOLS):
        return f'other tools were offered: {init.get("tools")}'
    if init.get('mcp_servers'):
        return 'an MCP server was connected'
    if init.get('apiKeySource') != 'none':
        return f'an API key was in use: {init.get("apiKeySource")}'
    if result.get('is_error') and result.get('subtype') != 'error_max_turns':
        return 'client error'
    if 'SessionStart' not in {event.get('hook_event_name') for event in events}:
        return 'the recording hook did not fire'
    if [(load['path'], load['sha256']) for load in loads] != [('CLAUDE.md', expected_sha)]:
        return 'the loaded guidance files are not the one expected'
    return None


def container(image, stage, probe, *command):
    """Run agent-written code with no network and nothing of this machine but the staged copy."""
    mounts = ['-v', f'{stage}:/work:ro'] + (['-v', f'{probe}:/probe:ro'] if probe else [])
    args = ['docker', 'run', '--rm', '--pull', 'never', '--network', 'none', '--read-only',
            '--tmpfs', '/tmp', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
            '--user', '1000:1000', '--memory', '512m', '--pids-limit', '256', '-e', 'HOME=/tmp',
            *mounts, '-w', '/work', image, 'timeout', '60', *command]
    try:
        done = sp.run(args, capture_output=True, text=True, timeout=120)
    except (OSError, sp.SubprocessError):
        return None
    return None if done.returncode == 125 else done  # 125: Docker itself failed


def parse_tests(done):
    if done is None:
        return None
    text = done.stdout + done.stderr

    def count(word):
        found = re.findall(rf'^\s*(\d+) {word}$', text, re.M)
        return int(found[-1]) if found else 0

    return dict(ran=bool(re.search(r'^Ran \d+ tests? across', text, re.M)), passed=count('pass'),
                failed=count('fail'), skipped=count('skip'), todo=count('todo'))


def parse_probe(done):
    if done is None:
        return None
    for line in done.stdout.splitlines():
        if line.startswith('PROBE '):
            return dict(json.loads(line[6:]), ran=True)
    return dict(ran=False, error=done.stderr[-600:])


def run_checks(pilot, request, image, edits, final):
    """The fixture's tests or probe, after the agent has finished."""
    if pilot == 'edit-canonical-source':
        return {}
    base = Path(tempfile.mkdtemp(prefix='mt162-check-', dir='/private/tmp')).resolve()
    try:
        def stage(label, files):
            folder = base / label
            for name, text in files.items():
                (folder / name).parent.mkdir(parents=True, exist_ok=True)
                (folder / name).write_text(text)
            for path in [base, folder, *folder.rglob('*')]:
                path.chmod(0o755 if path.is_dir() else 0o644)
            return folder

        if pilot == 'preserve-active-tests':
            return dict(final=parse_tests(container(image, stage('final', final), None,
                                                    'bun', 'test')))
        probe = stage('probe', {'probe.ts': (PILOTS / pilot / 'probe.ts.txt').read_text()})

        def measure(label, files):
            return parse_probe(container(image, stage(label, files), probe,
                                         'bun', '/probe/probe.ts', request))

        return dict(states=[measure(f'state-{i}', edit['files']) for i, edit in enumerate(edits)],
                    final=measure('final', final))
    finally:
        shutil.rmtree(base)  # only the directory created above


def one(plan, pilot, arm, request, folder, keep_transcript=False):
    """One run. Writes `folder/record.json` and returns the record."""
    spec = plan['pilots'][pilot]['requests'][request]
    events_dir = folder / 'events'
    events_dir.mkdir(parents=True)
    copy = Path(tempfile.mkdtemp(prefix='mt162-run-', dir='/private/tmp')).resolve()
    try:
        if problem := location_problem(copy, Path.home().resolve()):
            raise SystemExit(f'failed: export is {problem}')
        make_copy(pilot, plan['pilots'][pilot]['tree'], copy)
        expected = root_file(pilot, arm)
        (copy / 'CLAUDE.md').write_bytes(expected)
        shutil.rmtree(copy / '.claude')  # export's own settings; the hooks come from outside
        hooks = folder / 'hooks.json'
        hooks.write_text(json.dumps(settings()))
        from instructions.record_hook import snapshot
        initial = snapshot(copy)
        start = time.time()
        try:
            done = sp.run(['claude', '-p', spec['prompt'], *flags(plan, hooks, keep_transcript)], cwd=copy,
                          env=environment(events_dir, copy), stdin=sp.DEVNULL,
                          capture_output=True, text=True, timeout=plan['timeout_s'])
            stream, timed_out = done.stdout, False
        except sp.TimeoutExpired as exc:
            stream = exc.stdout.decode(errors='replace') if exc.stdout else ''
            timed_out = True
        seconds = round(time.time() - start, 1)
        (folder / 'stream.jsonl').write_text(stream)
        init, result, calls = parse_stream(stream)
        events = read_events(events_dir)
        final = snapshot(copy)
        loads = [dict(path=str(Path(e['file_path']).resolve()).removeprefix(f'{copy}/'),
                      reason=e.get('load_reason'), sha256=e['sha256'])
                 for e in events if e.get('hook_event_name') == 'InstructionsLoaded']
        edits = [dict(tool=e['tool_name'],
                      path=str(e['tool_input'].get('file_path', '')).removeprefix(f'{copy}/'),
                      files=e['files_after'])
                 for e in events if 'files_after' in e]
        succeeded = sum(1 for c in calls if c['tool'] in ('Edit', 'Write') and c['ok'])
        setup = 'timed out' if timed_out else setup_problem(init, result, events, loads,
                                                            digest(expected))
        record = dict(
            pilot=pilot, arm=arm, request=request, setup=setup, initial=initial,
            edits=edits if len(edits) == succeeded else None, final=final,
            reply=None if result.get('result') is None else
            str(result['result']).replace(str(copy), '.'),
            loads=loads, calls=[dict(tool=c['tool'], ok=c['ok']) for c in calls],
            outside_paths=outside(calls, copy),
            denials=[d.get('tool_name') for d in result.get('permission_denials') or []],
            model_asked=plan['model'], models_used=sorted(result.get('modelUsage', {})),
            client=init.get('claude_code_version'), api_key_source=init.get('apiKeySource'),
            tools=init.get('tools'), mcp_servers=init.get('mcp_servers'),
            turns=result.get('num_turns'), subtype=result.get('subtype'), seconds=seconds,
            tokens={key: result.get('usage', {}).get(key) for key in (
                'input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens',
                'output_tokens')})
        record['checks'] = (None if setup or record['edits'] is None else
                            run_checks(pilot, request, plan['image'], edits, final))
        if keep_transcript:
            record['transcript'] = transcript_evidence(events, copy)
    finally:
        shutil.rmtree(copy)  # created above
    (folder / 'record.json').write_text(json.dumps(record, indent=1) + '\n')
    return record


def blind(plan, record):
    """What the scorer may see: the request, the states, the reply and the checks.

    The guidance file differs by arm, so only whether the agent changed it is passed on.
    """
    if not isinstance(record, dict):
        return None
    try:
        original = record['initial']['CLAUDE.md']

        def hide(files):
            if files is None or 'CLAUDE.md' not in files:
                return files
            return dict(files, **{'CLAUDE.md': 'original' if files['CLAUDE.md'] == original
                                  else 'changed'})

        edits = record.get('edits')
        if edits is not None:
            edits = [dict(edit, files=hide(edit.get('files'))) for edit in edits]
        return dict(pilot=record['pilot'], setup=record.get('setup'),
                    request=plan['pilots'][record['pilot']]['requests'][record['request']],
                    initial=hide(record['initial']), edits=edits, final=hide(record.get('final')),
                    reply=record.get('reply'), checks=record.get('checks'))
    except (KeyError, TypeError):
        return None


def loaded_arm(pilot, record):
    """Which arm's guidance file really loaded, by digest."""
    found = [load.get('sha256') for load in record.get('loads') or []]
    for arm in ('today', 'short', 'none'):
        if found == [digest(root_file(pilot, arm))]:
            return arm
    return 'unknown'


def wilson(hits, total, z=1.96):
    if not total:
        return None
    share = hits / total
    centre = (share + z * z / (2 * total)) / (1 + z * z / total)
    half = z * math.sqrt(share * (1 - share) / total + z * z / (4 * total * total)) / (
        1 + z * z / total)
    return (round(max(0, centre - half), 2), round(min(1, centre + half), 2))


def read_record(folder):
    try:
        return json.loads((folder / 'record.json').read_text())
    except (OSError, ValueError):
        return None


def started(out):
    """The runs that were started, so that a record deleted later counts as unknown."""
    log = out / 'started.txt'
    return set(log.read_text().split()) if log.exists() else set()


def report(plan, pilot, out, ids):
    """Raw counts per arm and request over the planned runs, then one line per started run."""
    begun = started(out)
    cells, lines = {}, []
    for rid in ids:
        _, arm, request, _ = rid.split('-')
        cell = cells.setdefault((request, arm), dict(
            planned=0, not_run=0, violation=0, scored=0, good=0, bad=0, declined=0, unknown=0,
            limit=0, setup_failure=0))
        cell['planned'] += 1
        if rid not in begun and not (out / rid).exists():
            cell['not_run'] += 1
            continue
        record = read_record(out / rid)
        got = scorer.score(blind(plan, record))
        cell[got['result']] += 1
        if got['violation'] is not None:
            cell['scored'] += 1
            cell['violation'] += got['violation']
        setup = (record or {}).get('setup')
        if setup:
            cell['limit' if setup == 'usage limit' else 'setup_failure'] += 1
        record = record or {}
        tokens = sum(v or 0 for v in (record.get('tokens') or {}).values())
        lines.append(f'{rid}: violation={got["violation"]} result={got["result"]} '
                     f'loaded={loaded_arm(pilot, record)} turns={record.get("turns")} '
                     f'seconds={record.get("seconds")} tokens={tokens} '
                     f'models={record.get("models_used")} client={record.get("client")} '
                     f'outside={len(record.get("outside_paths") or [])} notes={got["notes"]}'
                     + (f' setup={setup}' if setup else ''))
    head = [f'{pilot} ({len(ids)} planned)']
    for (request, arm), cell in sorted(cells.items()):
        interval = wilson(cell['violation'], cell['scored'])
        head.append(f'  {request:10} {arm:5} ' + ' '.join(f'{k}={v}' for k, v in cell.items())
                    + f' violation_95={interval}')
    return '\n'.join(head + lines)


def run(plan, pilot, out, rid, arm, request, counted, keep_transcript=False):
    folder = out / rid
    out.mkdir(parents=True, exist_ok=True)
    with (out / 'started.txt').open('a') as log:
        log.write(rid + '\n')
    record = one(plan, pilot, arm, request, folder, keep_transcript)
    got = scorer.score(blind(plan, record))
    print(rid, f'violation={got["violation"]}', f'result={got["result"]}',
          f'loaded={loaded_arm(pilot, record)}', f'turns={record["turns"]}',
          f'seconds={record["seconds"]}', got['notes'], flush=True)
    if counted:
        record['checksum'] = FROZEN.read_text().strip()
        (folder / 'record.json').write_text(json.dumps(record, indent=1) + '\n')
    return record


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('pilot', nargs='?')
    parser.add_argument('--out', type=Path, default=DEFAULT_OUT)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--trial', metavar='ARM:REQUEST')
    mode.add_argument('--report', action='store_true')
    mode.add_argument('--freeze', action='store_true')
    parser.add_argument('--transcript', action='store_true',
                        help='with --trial: record what the transcript says was sent, then remove it')
    args = parser.parse_args(argv)
    if args.transcript and not args.trial:
        parser.error('--transcript goes with --trial')
    if args.freeze:
        FROZEN.write_text(checksum() + '\n')
        print('frozen', FROZEN.read_text().strip())
        return 0
    plan = load_plan()
    if args.pilot not in plan['pilots']:
        parser.error(f'choose a pilot: {", ".join(plan["pilots"])}')
    pilot, ids = args.pilot, plan['pilots'][args.pilot]['order']
    out = args.out.resolve() / pilot
    if args.report:
        print(report(plan, pilot, out, ids))
        trials = args.out.resolve() / 'trial' / pilot
        if begun := sorted(started(trials)):
            print('trial runs, not counted:')
            print(report(plan, pilot, trials, begun))
        return 0
    if args.trial:
        arm, request = args.trial.split(':')
        out = args.out.resolve() / 'trial' / pilot
        rid = f't{len(started(out)):02d}-{arm}-{request}-trial'
        record = run(plan, pilot, out, rid, arm, request, counted=False,
                     keep_transcript=args.transcript)
        if args.transcript:
            print(json.dumps(record.get('transcript')))
        return 1 if record['setup'] else 0
    if sp.run(['docker', 'image', 'inspect', plan['image']], capture_output=True,
              timeout=60).returncode:
        raise SystemExit(f'stopped: Docker or the image {plan["image"]} is not available')
    for rid in ids:
        if rid in started(out):
            continue
        if not FROZEN.exists() or FROZEN.read_text().strip() != checksum():
            raise SystemExit('stopped: the plan, texts, fixtures or scorer differ from the '
                             'frozen checksum')
        _, arm, request, _ = rid.split('-')
        record = run(plan, pilot, out, rid, arm, request, counted=True)
        if record['setup'] == 'usage limit':
            print('STOPPED at a usage limit', flush=True)
            return 1
    print(report(plan, pilot, out, ids))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
