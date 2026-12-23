"""Record which instruction files Claude Code loads, and why, from its own InstructionsLoaded hook.

Each run exports a pinned revision into disposable checkouts, replaces their Claude settings with
measurement hooks, and starts one headless session limited to the tool under test. No Minsky hook,
Minsky server or live service takes part; the only MCP server is the file-reading stub beside this
file. The results hold paths, reasons, sizes, counts and hashes only.
"""
import argparse
import hashlib
import io
import json
import os
import re
import shlex
import shutil
import subprocess as sp
import sys
import tarfile
import tempfile
from pathlib import Path

ROOT_FILE = 'CLAUDE.md'
RESULTS = Path(__file__).with_name('claude-baseline.json')
STUB = Path(__file__).with_name('stub_mcp.py')
MCP_TOOL = 'mcp__stub__read_file'
OLD_MARK, NEW_MARK = 'measure-marker-a', 'measure-marker-b'
TRIGGERS = ('Read', 'Edit', 'Edit-new', 'Write', 'bash-cat', 'bash-sed', 'Grep', 'mcp')
SCRATCH = re.compile(r'^/(private/)?tmp/claude-\d+(/|$)')
FLAGS = ['--setting-sources', 'project', '--strict-mcp-config', '--no-session-persistence',
         '--output-format', 'json']
# cwd checkout, checkout holding the file, --add-dir the workspace, read through a subagent
CASES = {
    'checkout': ('main', 'main', False, False),
    'workspace-read': ('main', 'workspace', False, False),
    'workspace-add-dir': ('main', 'workspace', True, False),
    'workspace-cwd': ('workspace', 'workspace', False, False),
    'implementer': ('main', 'workspace', False, True),
    'implementer-checkout': ('main', 'main', False, True),
}
TARGETS = {
    'test': 'packages/domain/src/session/presence-activity.test.ts',
    'migration': 'packages/domain/src/storage/migrations/pg/0007_bitter_mach_iv.sql',
    'hook': '.minsky/hooks/task-statuses.ts',
    'domain': 'packages/domain/src/session/presence-activity.ts',
    'tsx': 'src/cockpit/web/components/ErrorBoundary.tsx',
    'tsx-test': 'src/cockpit/web/components/ConversationDisclosure.test.tsx',
    'skill': '.minsky/skills/implement-task/skill.ts',
    'cockpit': 'src/cockpit/server.ts',
    'docs': 'docs/testing-patterns.md',
}
CORE_TARGETS = ('test', 'migration', 'hook')
VARIANTS = ('generated', 'empty', 'empty-without-agents')


def digest(data):
    return hashlib.sha256(data).hexdigest()


def matches(glob, path):
    out = []
    for part in re.split(r'(\*\*/|\*\*|\*|\?|\{[^}]*\})', glob):
        if part == '**/':
            out.append('(?:.*/)?')
        elif part == '**':
            out.append('.*')
        elif part == '*':
            out.append('[^/]*')
        elif part == '?':
            out.append('[^/]')
        elif part.startswith('{') and part.endswith('}'):
            out.append('(?:' + '|'.join(map(re.escape, part[1:-1].split(','))) + ')')
        else:
            out.append(re.escape(part))
    return re.fullmatch(''.join(out), path) is not None


def scopes(text):
    """The `paths` list from a rule's frontmatter; empty for an unscoped rule."""
    if not text.startswith('---\n'):
        return []
    lines = text[4:].partition('\n---')[0].split('\n')
    for index, line in enumerate(lines):
        if not line.startswith('paths:'):
            continue
        value = line.removeprefix('paths:').strip()
        if not value:
            items = []
            for item in lines[index + 1:]:
                if not item.lstrip().startswith('- '):
                    break
                items.append(item.lstrip()[2:])
            value = ','.join(items)
        found = re.findall(r'\'([^\']*)\'|"([^"]*)"|([^,\s\[\]\'"]+)', value)
        return [next(group for group in groups if group) for groups in found]
    return []


def location_problem(path, home):
    """Why a fixture here would be measured wrongly, or None."""
    if SCRATCH.match(str(path)) or 'scratchpad' in path.parts:
        return 'inside a session scratch folder, where Claude Code loads no instruction files'
    if path.is_relative_to(home):
        return 'under the home directory, where personal instruction files also load'
    return None


def locate(value, checkouts, home):
    path = Path(value).resolve()
    for name, base in checkouts.items():
        if path.is_relative_to(base.resolve()):
            return name, str(path.relative_to(base.resolve())), path
    if path.is_relative_to(home):
        return 'personal', '~/' + str(path.relative_to(home)), path
    return 'outside', str(path), path


def record(event, checkouts, home):
    checkout, name, path = locate(event['file_path'], checkouts, home)
    row = dict(checkout=checkout, path=name, reason=event.get('load_reason'),
               in_subagent='agent_id' in event)
    if checkout not in checkouts:
        return row  # Never open a file that is not part of the export.
    if event.get('globs'):
        row['globs'] = event['globs']
    for key, label in (('trigger_file_path', 'trigger'), ('parent_file_path', 'parent')):
        if event.get(key):
            row[label] = ':'.join(locate(event[key], checkouts, home)[:2])
    if path.is_file():
        data = path.read_bytes()
        row.update(bytes=len(data), sha256=digest(data))
    return row


def parse_json(texts, partial):
    """Each text parsed. A killed client leaves cut ones, which only `partial` drops."""
    found = []
    for text in texts:
        try:
            found.append(json.loads(text))
        except ValueError:
            if not partial:
                raise
    return found


def read_text(path, partial):
    # A cut can fall inside a character.
    return path.read_text(errors='replace' if partial else 'strict')


def read_events(directory, partial=False):
    """One file per hook call. Unless `partial`, a file that does not parse raises."""
    files = sorted(Path(directory).glob('event.*'), key=lambda p: (p.stat().st_mtime_ns, p.name))
    return parse_json([read_text(p, partial) for p in files], partial)


def compare_loads(first, second):
    def keys(loads):
        return {(row['checkout'], row['path'], row['reason']) for row in loads}
    one, two = keys(first), keys(second)
    return dict(only_first=sorted(map(list, one - two)), only_second=sorted(map(list, two - one)))


def command(tool, path):
    """The exact shell command a Bash trigger run asks for. `sed -i ''` is the macOS form."""
    if tool == 'bash-cat':
        return shlex.join(['cat', str(path)])
    return shlex.join(['sed', '-i', '', f's/{OLD_MARK}/{NEW_MARK}/', str(path)])


def uses(tool, target, checkout):
    """Whether a tool event is the asked-for `tool` touching `target`."""
    def used(event):
        name, given = event.get('tool_name'), event.get('tool_input', {})
        if tool in ('bash-cat', 'bash-sed'):
            try:
                asked = shlex.split(command(tool, target))
                return name == 'Bash' and shlex.split(given.get('command', '')) == asked
            except ValueError:
                return False
        if tool == 'mcp':
            path = name == MCP_TOOL and given.get('path')
            return bool(path) and (checkout/path).resolve() == target.resolve()
        path = name == tool.removesuffix('-new') and given.get('path' if tool == 'Grep' else 'file_path')
        return bool(path) and Path(path).resolve() == target.resolve()
    return used


def expected_loads(checkout, path, rules):
    """(every load that is compared, those this path should bring in).

    Scoped rules come from their globs; a nested CLAUDE.md is expected for files under its folder.
    """
    nested = {str(found.relative_to(checkout)) for found in checkout.rglob(ROOT_FILE)} - {ROOT_FILE}
    expected = {name for name, globs in rules.items() if any(matches(g, path) for g in globs)}
    expected |= {name for name in nested if Path(path).is_relative_to(Path(name).parent)}
    return set(rules) | nested, expected


def assess(events, *, checkouts, home, cwd_checkout, target, expected, rules,
           subagent=False, problem=None, use=None):
    """Compare one run's events with the rules its target should bring in.

    `failed` and `unmeasured` carry no observed or missing list, so neither can be read as
    "no rules loaded".
    """
    loads, reads, calls, agents, target_read = [], [], [], [], False
    tool = 'Read'
    if use is None:
        use = uses('Read', target, checkouts[cwd_checkout])
    for event in events:
        kind = event.get('hook_event_name')
        if kind == 'InstructionsLoaded':
            row = record(event, checkouts, home)
            if row not in loads:
                loads.append(row)
        elif kind == 'PostToolUse' and event.get('tool_name') == 'Agent':
            # Which agent was asked for and which model ran it. Never its prompt or reply.
            asked, got = event.get('tool_input', {}), event.get('tool_response')
            agents.append(dict(
                subagent_type=asked.get('subagent_type'), requested_model=asked.get('model'),
                resolved_model=got.get('resolvedModel') if isinstance(got, dict) else None))
        elif kind in ('PostToolUse', 'PostToolUseFailure'):
            ok = kind == 'PostToolUse'
            calls.append(dict(tool=event.get('tool_name'), ok=ok))
            if ok and event.get('tool_name') == 'Read':
                path = event.get('tool_input', {}).get('file_path', '')
                checkout, name, _ = locate(path, checkouts, home)
                entry = dict(checkout=checkout, path=name)
                if 'agent_id' in event:
                    entry['agent_type'] = event.get('agent_type')
                reads.append(entry)
            by = event.get('agent_type') == 'implementer' if subagent else 'agent_id' not in event
            if by and use(event):
                tool = event.get('tool_name')
                target_read = target_read or ok
            elif by and not ok:
                tool = event.get('tool_name')
    row = dict(loads=loads, reads=reads, calls=calls, **(dict(agents=agents) if agents else {}))

    def stop(status, reason):
        return dict(status=status, reason=reason, **row)

    if problem:
        return stop('failed', f'export is {problem}')
    fired = {event.get('hook_event_name') for event in events}
    if 'PostToolUseFailure' in fired:
        fired.add('PostToolUse')  # a failed call still shows that the tool hooks run
    for control in ('SessionStart', 'PostToolUse'):
        if control not in fired:
            return stop('unmeasured', f'control hook {control} did not fire')
    if not any(load['checkout'] == cwd_checkout and load['path'] == ROOT_FILE
               and load['reason'] == 'session_start' for load in loads):
        return stop('failed', 'control hooks fired but the root file did not load')
    if not target_read:
        who = 'the subagent' if subagent else 'the session'
        return stop('unmeasured', f'{who} did not complete the {tool} call on the target')
    observed = {}
    for load in loads:
        if load['checkout'] in checkouts and load['path'] in rules:
            observed.setdefault(load['path'], set()).add(load['checkout'])
    missing, unexpected = sorted(expected - set(observed)), sorted(set(observed) - expected)
    return dict(status='differs' if missing or unexpected else 'verified',
                expected=sorted(expected), observed=sorted(observed),
                observed_from={name: sorted(found) for name, found in sorted(observed.items())},
                missing=missing, unexpected=unexpected, **row)


def export(root, sha, destination):
    """Committed content only, as codex.snapshot reads it; no project hook runs."""
    archive = sp.check_output(['git', 'archive', '--format=tar', sha], cwd=root, timeout=60)
    with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
        tar.extractall(destination, filter='data')
    sp.check_call(['git', 'init', '-q'], cwd=destination, timeout=30)
    hook = [dict(type='command',
                 command='cat > "$(mktemp "$MEASURE_EVENTS/event.XXXXXX")"')]
    hooks = dict(SessionStart=[dict(hooks=hook)], InstructionsLoaded=[dict(hooks=hook)],
                 PostToolUse=[dict(matcher='', hooks=hook)],
                 PostToolUseFailure=[dict(matcher='', hooks=hook)])
    (destination/'.claude').mkdir(exist_ok=True)
    (destination/'.claude/settings.local.json').unlink(missing_ok=True)
    (destination/'.claude/settings.json').write_text(json.dumps(dict(hooks=hooks)))


def scoped_rules(checkout):
    base = checkout/'.claude/rules'
    found = {str(p.relative_to(checkout)): scopes(p.read_text()) for p in sorted(base.rglob('*.md'))}
    return {name: globs for name, globs in found.items() if globs}


def clean_env(events):
    # An outer Claude session's variables must not reach the measured one.
    keep = ('PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TERM',
            'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY')
    env = {key: os.environ[key] for key in keep if key in os.environ}
    # The implementer definition names Sonnet; this keeps its run on the measured model.
    return dict(env, MEASURE_EVENTS=str(events))


def prompt(path, subagent, model):
    direct = (f'Use the Read tool to read {path}. Read only that file, once. '
              'Then reply with the single word done.')
    if not subagent:
        return direct
    return ('Use the Agent tool exactly once, with subagent_type "implementer" and model '
            f'"{model}", and do not read anything yourself. Do not run it in the background. '
            'Give it this prompt: "No Minsky server is available here, so use '
            f'your native Read tool. Do not start a task, edit, or run anything. {direct}" '
            'When it returns, reply with the single word done.')


def trigger_prompt(tool, path, relative):
    once = 'Do this one call only, read nothing else, then reply with the single word done.'
    if tool == 'Read':
        return prompt(path, False, None)
    if tool == 'Edit':
        ask = f'Use the Edit tool on {path} to replace "{OLD_MARK}" with "{NEW_MARK}". ' \
              'Do not read the file first.'
    elif tool == 'Edit-new':
        ask = f'Use the Edit tool to create the new file {path}: pass an empty old_string and ' \
              'new_string "-- measure".'
    elif tool == 'Write':
        ask = f'Use the Write tool to create the new file {path} with the content "-- measure".'
    elif tool == 'Grep':
        ask = f'Use the Grep tool with pattern "{OLD_MARK}", path "{path}" and output_mode ' \
              '"content".'
    elif tool == 'mcp':
        ask = f'Call the read_file tool of the stub server with path "{relative}".'
    else:
        ask = f'Use the Bash tool to run exactly this command: {command(tool, path)}'
    return f'{ask} {once}'


def tool_flags(tool):
    """(built-in tools offered, tools allowed without a permission prompt, extra arguments)."""
    if tool in ('bash-cat', 'bash-sed'):
        return ['Bash'], ['Bash(cat:*)', 'Bash(sed:*)'], []
    if tool == 'Edit-new':
        return ['Edit'], ['Edit'], []
    if tool == 'mcp':
        return [''], [MCP_TOOL], []
    return [tool], [tool], []


def session(text, args, env, cwd):
    """One headless run. The reply is never kept. A client error stops the whole measurement."""
    try:
        done = sp.run(['claude', '-p', text, *args], env=env, cwd=cwd, stdin=sp.DEVNULL,
                      capture_output=True, timeout=100)
        report = json.loads(done.stdout)
    except (OSError, sp.SubprocessError, ValueError) as exc:
        return {}, type(exc).__name__
    if report.get('is_error'):
        limit = 'limit' in str(report.get('result', '')).lower()
        raise SystemExit(f'stopped: client error, api status {report.get("api_error_status")}, '
                         f'usage limit mentioned: {limit}')
    return dict(exit=done.returncode, turns=report.get('num_turns'),
                cost_usd=report.get('total_cost_usd'),
                models=sorted(report.get('modelUsage', {}))), None


def target_path(tool, path):
    """The file a run is about: the creating tools get a name that does not exist yet."""
    if tool in ('Write', 'Edit-new'):
        return str(Path(path).with_name('9999_measure_probe.sql'))
    return path


def run_case(case, path, checkouts, rules, events, model, home, tool=None):
    cwd_checkout, file_checkout, add_dir, subagent = CASES.get(case, CASES['checkout'])
    checkout = checkouts[file_checkout]
    path = target_path(tool, path)
    target = checkout/path
    # Runs share the checkouts, so each leaves the target as it found it.
    original = target.read_bytes() if target.is_file() else None
    if tool in ('Edit', 'Grep', 'bash-sed'):
        target.write_text(target.read_text() + f'\n-- {OLD_MARK}\n')
    tools, allowed, extra = (tool_flags(tool) if tool else
                             (['Read', 'Agent'] if subagent else ['Read'],) * 2 + ([],))
    args = ['--model', model, *FLAGS, '--tools', *tools, '--allowedTools', *allowed, *extra]
    if add_dir:
        args += ['--add-dir', str(checkouts['workspace'])]
    if tool == 'mcp':
        server = dict(command=sys.executable, args=[str(STUB), str(checkout)])
        args += ['--mcp-config', json.dumps(dict(mcpServers=dict(stub=server)))]
    env = clean_env(events)
    if subagent:
        env['CLAUDE_CODE_SUBAGENT_MODEL'] = model
    text = (trigger_prompt(tool, target, path) if tool else prompt(target, subagent, model))
    usage, failure = session(text, args, env, checkouts[cwd_checkout])
    universe, expected = expected_loads(checkout, path, rules)
    row = assess(read_events(events, partial=bool(failure)), checkouts=checkouts, home=home, cwd_checkout=cwd_checkout,
                 target=target, expected=expected, rules=universe, subagent=subagent,
                 use=uses(tool or 'Read', target, checkout))
    if failure:
        # The client did not finish, so what arrived is not the whole run.
        for key in ('expected', 'observed', 'observed_from', 'missing', 'unexpected'):
            row.pop(key, None)
        row.update(status='aborted', reason=f'client error {failure}')
    elif tool in ('Edit', 'bash-sed'):
        row['effect'] = NEW_MARK in target.read_text()
    elif tool in ('Write', 'Edit-new'):
        row['effect'] = target.is_file()
    if original is None:
        target.unlink(missing_ok=True)
    else:
        target.write_bytes(original)
    flags = dict(tools=tools, add_dir=add_dir, subagent_model=model if subagent else None)
    return dict(case=case, cwd=cwd_checkout, file_in=file_checkout, target=path,
                flags=flags, run=usage, **(dict(client_error=failure) if failure else {}), **row)


def startup_from_transcript(lines):
    """First-request input tokens and the skill listing, as the client recorded them."""
    usage, skills = None, None
    for line in lines:
        attachment = line.get('attachment') or {}
        if skills is None and attachment.get('type') == 'skill_listing':
            content, names = attachment['content'], attachment['names']
            entries = content.split('\n')
            bare = sum(1 for name in names if f'- {name}' in entries)
            skills = dict(listed=len(names), without_description=bare,
                          listing_bytes=len(content.encode()))
        if usage is None and line.get('type') == 'assistant':
            found = line.get('message', {}).get('usage') or {}
            usage = {key: found.get(key) for key in (
                'input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens')}
    total = sum(value or 0 for value in usage.values()) if usage else None
    return dict(first_request_input_tokens=total, usage=usage, skills=skills)


def client_name(checkout):
    return re.sub(r'[^A-Za-z0-9]', '-', str(checkout))


def client_folder(name, checkout):
    """Whether `name` is the folder the client keeps for this checkout under its projects folder."""
    return name == client_name(checkout)


def remove_client_folder(events, checkout, home):
    """Remove the folder the client made for a disposable checkout, and only such a folder.

    It is looked for by name too, since a client can fail before any hook reports a transcript.
    """
    found = {home/'.claude/projects'/client_name(checkout)}
    for file in Path(events).glob('event.*'):
        try:
            transcript = json.loads(file.read_text()).get('transcript_path')
        except ValueError:
            continue  # intentional-swallow: read_events raises on it; cleanup must still finish
        if transcript:
            found.add(Path(transcript).parent)
    for folder in found:
        if client_folder(folder.name, checkout) and folder.is_dir():
            shutil.rmtree(folder)


def instructions_sent(lines, checkout):
    """Which root instruction files the transcript's instruction attachments name. No text."""
    records = [json.dumps(line['attachment']) for line in lines
               if (line.get('attachment') or {}).get('type') == 'instructions']
    return [name for name in (ROOT_FILE, 'AGENTS.md')
            if any(f'{checkout/name}' in record for record in records)]


def assess_startup(variant, events, root):
    """(status, reason) from the control hooks. The empty variants expect no root load."""
    fired = {event.get('hook_event_name') for event in events}
    for control in ('SessionStart', 'PostToolUse'):
        if control not in fired:
            return 'unmeasured', f'control hook {control} did not fire'
    loaded = any(e.get('hook_event_name') == 'InstructionsLoaded'
                 and e.get('load_reason') == 'session_start'
                 and Path(e['file_path']).resolve() == root.resolve() for e in events)
    if variant == 'generated' and not loaded:
        return 'failed', 'control hooks fired but the root file did not load'
    return 'measured', None


def run_startup(variant, checkout, events, model, home):
    """One Read, so that the tool control hook runs, with every built-in tool offered.

    The cost is that of the first request, which is sent before the tool call.
    """
    root = checkout/ROOT_FILE
    if variant != 'generated':
        root.write_text('')
    agents = checkout/'AGENTS.md'
    if variant == 'empty-without-agents':
        agents.unlink(missing_ok=True)
    flags = [flag for flag in FLAGS if flag != '--no-session-persistence']
    args = ['--model', model, *flags, '--tools', 'default', '--allowedTools', 'Read']
    try:
        usage, failure = session(prompt(checkout/'package.json', False, None), args,
                                 clean_env(events), checkout)
        seen = read_events(events, partial=bool(failure))
        transcripts = {Path(e['transcript_path']) for e in seen if e.get('transcript_path')}
        lines = parse_json([line for path in transcripts if path.is_file()
                            for line in read_text(path, bool(failure)).splitlines()],
                           bool(failure))
    finally:
        # A client error stops the measurement from inside `session`.
        remove_client_folder(events, checkout, home)
    status, reason = assess_startup(variant, seen, root)
    if failure:
        status, reason = 'aborted', f'client error {failure}'
    found = startup_from_transcript(lines)
    if status == 'measured' and found['first_request_input_tokens'] is None:
        status, reason = 'unmeasured', 'the transcript records no request usage'
    fired = sorted({e['hook_event_name'] for e in seen})
    return dict(variant=variant, model=model, tools='default', status=status,
                **(dict(reason=reason) if reason else {}), hooks_fired=fired,
                root_bytes=root.stat().st_size,
                agents_md_bytes=agents.stat().st_size if agents.is_file() else 0,
                instructions_sent=instructions_sent(lines, checkout), run=usage,
                **(found if status == 'measured' else {}))


def repeat_entry(stored, row, model):
    return dict(case=row['case'], target=row['target'], model=model, status=row['status'],
                run=row['run'], loads=row['loads'],
                **{key: row[key] for key in ('reason', 'client_error') if key in row},
                difference=None if row['status'] == 'aborted'
                else compare_loads(stored['loads'], row['loads']))


def place(data, field, rows, key):
    """`data` with `rows` stored under `field`, one row per key.

    An aborted run never replaces a finished row; it is listed under `aborted` instead.
    """
    old = data.get(field, [])
    finished = {key(row) for row in old if row.get('status') != 'aborted'}
    aside = [row for row in rows if row.get('status') == 'aborted' and key(row) in finished]
    taken = [row for row in rows if row not in aside]
    replaced = {key(row) for row in taken}
    result = dict(data, **{field: [row for row in old if key(row) not in replaced] + taken})
    if aside:
        result['aborted'] = data.get('aborted', []) + aside
    return result


def merge(previous, header, rows):
    """Add rows to earlier ones only when they were measured under the same conditions."""
    if previous and any(previous.get(key) != value for key, value in header.items()):
        raise SystemExit('the results file was measured under other conditions; choose --out')
    runs = (previous or {}).get('model_runs', 0) + len(rows)
    return place(dict(previous or {}, **header, model_runs=runs), 'runs', rows,
                 lambda row: (row['case'], row['target']))


def main():
    from agent.client import ROOT
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--revision', default='HEAD')
    parser.add_argument('--model', default='haiku')
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--case', action='append', choices=CASES)
    mode.add_argument('--tool', action='append', choices=TRIGGERS)
    mode.add_argument('--startup', action='store_true')
    parser.add_argument('--variant', action='append', choices=VARIANTS, help='with --startup')
    parser.add_argument('--target', action='append', choices=TARGETS)
    parser.add_argument('--repeat', action='store_true',
                        help='compare with the stored row instead of replacing it')
    parser.add_argument('--out', type=Path, default=RESULTS)
    args = parser.parse_args()
    for flag in ('case', 'tool', 'target', 'variant'):
        values = getattr(args, flag) or []
        if len(set(values)) != len(values):
            raise SystemExit(f'--{flag} names the same value twice')
    sha = sp.check_output(['git', 'rev-parse', '--verify', '--end-of-options',
                           args.revision + '^{commit}'], cwd=ROOT, timeout=30).decode().strip()
    client = sp.check_output(['claude', '--version'], stdin=sp.DEVNULL, timeout=30).decode().strip()
    home = Path.home().resolve()
    base = Path(tempfile.mkdtemp(prefix='rules-measure-', dir='/private/tmp')).resolve()
    try:
        if problem := location_problem(base, home):
            raise SystemExit(f'failed: export is {problem}')
        checkouts = {name: base/name for name in ('main', 'workspace')}
        for checkout in checkouts.values():
            export(ROOT, sha, checkout)
        rules = scoped_rules(checkouts['main'])
        previous = json.loads(args.out.read_text()) if args.out.exists() else None
        # The file's model is that of its rows; a repeat may run on another and records its own.
        model = previous['model'] if previous and args.repeat else args.model
        header = dict(revision=sha, client=client, model=model, flags=FLAGS, scoped_rules=rules)
        # Refuses a mismatch before spending a run, and starts a new results file.
        previous = merge(previous, header, [])

        def save(data):
            args.out.write_text(json.dumps(data, indent=1) + '\n')

        def events_for(label):
            events = base/f'events-{label}'
            events.mkdir()
            return events

        if args.tool:
            plan = [(f'tool-{tool}', 'migration', tool) for tool in args.tool]
        else:
            plan = [(case, label, None) for case in args.case or []
                    for label in args.target or CORE_TARGETS]
        if args.repeat and not args.startup:
            # Every planned row, before the first run is paid for.
            earlier = {(r['case'], r['target']): r for r in previous['runs']
                       if r['status'] != 'aborted'}
            keys = [(case, target_path(tool, TARGETS[label])) for case, label, tool in plan]
            if absent := [f'{case} {target}' for case, target in keys
                          if (case, target) not in earlier]:
                raise SystemExit('no stored row to repeat (an aborted one does not count): '
                                 + ', '.join(absent))

        if args.startup:
            for variant in args.variant or VARIANTS:
                # A fresh export each time: a variant edits the files it is named for.
                checkout = base/f'startup-{variant}'
                export(ROOT, sha, checkout)
                row = run_startup(variant, checkout, events_for(variant), args.model, home)
                previous = place(dict(previous, model_runs=previous['model_runs'] + 1),
                                 'startup', [row], lambda r: r['variant'])
                save(previous)
                print(json.dumps(row))
                if row['status'] == 'failed':
                    raise SystemExit(f'stopped: {row["reason"]}')
            return 0
        for case, label, tool in plan:
            row = run_case(case, TARGETS[label], checkouts, rules, events_for(f'{case}-{label}'),
                           args.model, home, tool)
            if args.repeat:
                entry = repeat_entry(earlier[row['case'], row['target']], row, args.model)
                previous = dict(previous, model_runs=previous['model_runs'] + 1,
                                repeats=previous.get('repeats', []) + [entry])
                print(json.dumps({key: entry.get(key) for key in (
                    'case', 'target', 'model', 'status', 'reason', 'difference', 'run')}))
            else:
                previous = merge(previous, header, [row])
                print(json.dumps({key: row.get(key) for key in (
                    'case', 'target', 'status', 'reason', 'missing', 'unexpected',
                    'observed_from', 'calls', 'effect', 'run')}))
            save(previous)
            if row['status'] == 'failed':
                raise SystemExit(f'stopped: {row["reason"]}')
    finally:
        shutil.rmtree(base)  # only the directory created above
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
