"""Record which instruction files Claude Code loads, and why, from its own InstructionsLoaded hook.

Each run exports a pinned revision into disposable checkouts, replaces their Claude settings with
measurement hooks, and starts one headless session limited to the tool under test. No Minsky hook,
MCP server or live service takes part. The results hold paths, reasons, sizes and hashes only.
"""
import argparse
import hashlib
import io
import json
import os
import re
import shutil
import subprocess as sp
import tarfile
import tempfile
from pathlib import Path

ROOT_FILE = 'CLAUDE.md'
RESULTS = Path(__file__).with_name('claude-baseline.json')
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
}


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


def read_events(directory):
    """One file per hook call. A file that does not parse raises rather than being dropped."""
    files = sorted(Path(directory).glob('event.*'), key=lambda p: (p.stat().st_mtime_ns, p.name))
    return [json.loads(p.read_text()) for p in files]


def compare_loads(first, second):
    def keys(loads):
        return {(row['checkout'], row['path'], row['reason']) for row in loads}
    one, two = keys(first), keys(second)
    return dict(only_first=sorted(map(list, one - two)), only_second=sorted(map(list, two - one)))


def assess(events, *, checkouts, home, cwd_checkout, target, expected, rules,
           subagent=False, problem=None):
    """Compare one run's events with the rules its target should bring in.

    `failed` and `unmeasured` carry no observed or missing list, so neither can be read as
    "no rules loaded".
    """
    loads, reads, agents, target_read = [], [], [], False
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
        elif kind == 'PostToolUse' and event.get('tool_name') == 'Read':
            path = event.get('tool_input', {}).get('file_path', '')
            checkout, name, resolved = locate(path, checkouts, home)
            entry = dict(checkout=checkout, path=name)
            if 'agent_id' in event:
                entry['agent_type'] = event.get('agent_type')
            reads.append(entry)
            by = event.get('agent_type') == 'implementer' if subagent else 'agent_id' not in event
            if resolved == target.resolve() and by:
                target_read = True
    row = dict(loads=loads, reads=reads, **(dict(agents=agents) if agents else {}))

    def stop(status, reason):
        return dict(status=status, reason=reason, **row)

    if problem:
        return stop('failed', f'export is {problem}')
    fired = {event.get('hook_event_name') for event in events}
    for control in ('SessionStart', 'PostToolUse'):
        if control not in fired:
            return stop('unmeasured', f'control hook {control} did not fire')
    if not any(load['checkout'] == cwd_checkout and load['path'] == ROOT_FILE
               and load['reason'] == 'session_start' for load in loads):
        return stop('failed', 'control hooks fired but the root file did not load')
    if not target_read:
        who = 'the subagent' if subagent else 'the session'
        return stop('unmeasured', f'{who} did not read the target with Read')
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
                 PostToolUse=[dict(matcher='', hooks=hook)])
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


def run_case(case, path, checkouts, rules, events, model, home):
    cwd_checkout, file_checkout, add_dir, subagent = CASES[case]
    target = checkouts[file_checkout]/path
    tools = ['Read', 'Agent'] if subagent else ['Read']
    args = ['--model', model, *FLAGS, '--tools', *tools, '--allowedTools', *tools]
    if add_dir:
        args += ['--add-dir', str(checkouts['workspace'])]
    env = clean_env(events)
    if subagent:
        env['CLAUDE_CODE_SUBAGENT_MODEL'] = model
    usage, failure = {}, None
    try:
        done = sp.run(['claude', '-p', prompt(target, subagent, model), *args], env=env,
                      cwd=checkouts[cwd_checkout], stdin=sp.DEVNULL, capture_output=True,
                      timeout=100)
        report = json.loads(done.stdout)
        # Never keep the reply text.
        usage = dict(exit=done.returncode, turns=report.get('num_turns'),
                     cost_usd=report.get('total_cost_usd'),
                     models=sorted(report.get('modelUsage', {})))
    except (OSError, sp.SubprocessError, ValueError) as exc:
        failure = type(exc).__name__
    expected = {name for name, globs in rules.items() if any(matches(g, path) for g in globs)}
    row = assess(read_events(events), checkouts=checkouts, home=home, cwd_checkout=cwd_checkout,
                 target=target, expected=expected, rules=set(rules), subagent=subagent)
    flags = dict(tools=tools, add_dir=add_dir, subagent_model=model if subagent else None)
    return dict(case=case, cwd=cwd_checkout, file_in=file_checkout, target=path,
                flags=flags, run=usage, **(dict(client_error=failure) if failure else {}), **row)


def merge(previous, header, rows):
    """Add rows to earlier ones only when they were measured under the same conditions."""
    if previous and any(previous.get(key) != value for key, value in header.items()):
        raise SystemExit('the results file was measured under other conditions; choose --out')
    old = previous.get('runs', []) if previous else []
    replaced = {(row['case'], row['target']) for row in rows}
    kept = [row for row in old if (row['case'], row['target']) not in replaced]
    runs = (previous or {}).get('model_runs', 0) + len(rows)
    return dict(header, model_runs=runs, runs=kept + rows)


def main():
    from agent.client import ROOT
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--revision', default='HEAD')
    parser.add_argument('--model', default='haiku')
    parser.add_argument('--case', action='append', choices=CASES, required=True)
    parser.add_argument('--target', action='append', choices=TARGETS)
    parser.add_argument('--out', type=Path, default=RESULTS)
    args = parser.parse_args()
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
        header = dict(revision=sha, client=client, model=args.model, flags=FLAGS,
                      scoped_rules=rules)
        previous = json.loads(args.out.read_text()) if args.out.exists() else None
        merge(previous, header, [])  # refuse a mismatch before spending a run
        for case in args.case:
            for label in args.target or TARGETS:
                events = base/f'events-{case}-{label}'
                events.mkdir()
                row = run_case(case, TARGETS[label], checkouts, rules, events, args.model, home)
                previous = merge(previous, header, [row])
                args.out.write_text(json.dumps(previous, indent=1) + '\n')
                print(json.dumps({key: row.get(key) for key in (
                    'case', 'target', 'status', 'reason', 'expected', 'observed_from', 'run')}))
                if row['status'] == 'failed':
                    raise SystemExit(f'stopped: {row["reason"]}')
    finally:
        shutil.rmtree(base)  # only the directory created above
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
