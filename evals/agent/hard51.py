"""HARD-51 coverage inventory from an isolated, pinned SWE-bench Pro checkout (mt#5461).

    uv run --locked python -m agent.hard51 checkout DEST
    uv run --locked python -m agent.hard51 inventory --suite DEST [--screen-split FILE] [--out FILE]

`checkout` makes a new partial clone of the public suite in DEST (which must not exist), pinned to
SUITE_COMMIT, with only the v2 metadata and the 51 HARD-51 task directories checked out. It never
reads or writes the shared `suite/` checkout another worker may be using.

`inventory` accounts for every HARD-51 id. The denominator comes from the commit's own tree
(`hard51_ids.txt` and `git ls-tree` at SUITE_COMMIT), not from the working tree, so a missing or
sparse directory becomes a row with a reason instead of silently shrinking the count. Each row says
whether the task's files match SHA256SUMS, whether its repository has a development toolchain, why
the static profile rejects it, how many production files the reference edits, whether a model or a
control has already used it, and what its preflight record says.

Rows carry ids, counts, repository-level roots and reason codes only. No instruction, test or
reference text, and no file name from a test or reference patch, is written to the output.
"""
from pathlib import Path
import argparse, collections, contextlib, copy, hashlib, json, os, re, subprocess as sp, sys, tomllib
from agent import profile as profiles
from agent import task_preflight as tp
from agent.task_preflight import SUITE_COMMIT

URL = 'https://github.com/scaleapi/SWE-bench_Pro-os.git'
EXPECTED = 51
META = ['v2/README.md', 'v2/SHA256SUMS', 'v2/hard51_ids.txt']

# Tasks whose outcome a model or a control has already exposed. Source: mt#5456's frozen split
# (pilot/screen/split.json exclusions) and the mt#5445 matched run. Matched on the 8-hex prefix after
# the repository name, which is unique within the suite.
PRIOR = {
    'element-web-ecfd1736': 'prior attempt (source-only pilot and mt#5445 matched run)',
    'element-web-66d0b318': 'prior attempt (December 18 screen)',
    'element-web-5dfde12c': 'prior attempt (December 18 screen)',
    'element-web-404c412b': 'prior attempt (December 18 screen)',
}
CONTROLS = {
    'element-web-1077729a': 'control: Element Web room list (mt#5445 matched run)',
    'NodeBB-8168c6c4': 'control: NodeBB image cleanup (December 18 screen, mt#5445)',
}

# Category precedence: the first that applies is the row's category.
ORDER = ['missing', 'hash-mismatch', 'unreadable', 'control', 'prior-exposure', 'screen-split', 'no-toolchain',
         'test-outside-roots', 'edit-restriction', 'no-public-test', 'image-mismatch', 'profile-other', 'single-file',
         'preflight-rejected', 'preflight-unverified', 'preflight-stale', 'preflight-incomplete', 'needs-preflight',
         'supported']


def git(repo, *args, check=True):
    p = sp.run(['git', '-c', 'core.hooksPath=/dev/null', *args], cwd=repo, stdout=sp.PIPE, stderr=sp.PIPE, timeout=1800)
    if check and p.returncode:
        raise RuntimeError(f'git {args[0]} failed: {p.stderr.decode(errors="replace")[-400:]}')
    return p.stdout.decode()


def short(task):
    """'instance_element-hq__element-web-772df302...-vnan' -> 'element-web-772df302'."""
    m = re.match(r'instance_[^_]+(?:-[^_]+)*__(.+?)-([0-9a-f]{8})[0-9a-f]*(?:-v|$)', task)
    if not m: raise ValueError(f'Unrecognized task name {task}')
    return f'{m.group(1)}-{m.group(2)}'


def checkout(dest, url=URL, commit=SUITE_COMMIT):
    """New sparse partial clone of URL at COMMIT in DEST with the v2 metadata and HARD-51 directories."""
    dest = Path(dest)
    if dest.exists(): raise FileExistsError(f'{dest} exists; checkout makes a fresh directory')
    dest.parent.mkdir(parents=True, exist_ok=True)
    git(dest.parent, 'clone', '--quiet', '--filter=blob:none', '--no-checkout', '--sparse', url, dest.name)
    ids = ids_at(dest, commit)
    git(dest, 'sparse-checkout', 'set', '--no-cone', *[f'/{m}' for m in META], *[f'/v2/tasks/{t}/' for t in ids])
    git(dest, 'checkout', '--quiet', '--detach', commit)
    head = git(dest, 'rev-parse', 'HEAD').strip()
    if head != commit: raise RuntimeError(f'Checkout is at {head}, expected {commit}')
    return dest


def ids_at(repo, commit=SUITE_COMMIT):
    """HARD-51 ids from the commit itself (not the working tree)."""
    return [l.strip() for l in git(repo, 'show', f'{commit}:v2/hard51_ids.txt').splitlines() if l.strip()]


def tree_tasks(repo, commit=SUITE_COMMIT):
    return set(filter(None, git(repo, 'ls-tree', '--name-only', f'{commit}:v2/tasks').splitlines()))


def sums(suite, commit=SUITE_COMMIT):
    """SHA256SUMS rows grouped by task, read from COMMIT's tree: the working-tree copy could be edited with the files."""
    rows = collections.defaultdict(list)
    for line in git(suite, 'show', f'{commit}:v2/SHA256SUMS').splitlines():
        digest, name = line.split(maxsplit=1)
        name = name.lstrip('*')
        m = re.match(r'tasks/([^/]+)/', name)
        rows[m.group(1) if m else None].append((digest, name))
    return rows


def task_files(suite, task, commit=SUITE_COMMIT):
    """Paths (relative to v2/) of every file the commit's tree holds for TASK."""
    out = git(suite, 'ls-tree', '-r', '--name-only', commit, '--', f'v2/tasks/{task}/')
    return {l[len('v2/'):] for l in out.splitlines() if l.strip()}


def verify(suite, rows):
    """(checked, missing, mismatched) for the SHA256SUMS rows of one task or of the metadata."""
    missing, bad = [], []
    for digest, name in rows:
        path = suite/'v2'/name
        if not path.is_file(): missing.append(name)
        elif hashlib.sha256(path.read_bytes()).hexdigest() != digest: bad.append(name)
    return len(rows), len(missing), len(bad)


def roots_of(paths, depth=2):
    """Counts of repository-level prefixes, e.g. {'res/css': 3}. Never file names."""
    c = collections.Counter('/'.join(Path(p).parts[:min(depth, len(Path(p).parts) - 1)]) or '.' for p in paths)
    return dict(sorted(c.items()))


def static(d, task):
    """Static facts and the profile's verdict, without reading any instruction text."""
    out = dict(repository=profiles.repository(task))
    tool = profiles.TOOLCHAINS.get(out['repository'])
    out['toolchain'] = tool is not None
    test_mod, test_new = profiles.patch_files((d/'tests/test_patch.patch').read_text())
    gold_mod, gold_new = profiles.patch_files((d/'solution/gold_patch.diff').read_text())
    production = gold_mod + gold_new
    runnable = profiles.PUBLIC_TEST.get(out['repository'])
    public = [p for p in test_mod if runnable is None or runnable.match(p)]
    out.update(production_files=len(production), production_roots=roots_of(production),
               public_tests=len(public), hidden_tests=len(test_new))
    image = tomllib.loads((d/'task.toml').read_text())['environment']['docker_image']
    out['image_matches_task'] = image.endswith(':'+task)
    codes = []
    if tool is None: codes.append('no-toolchain')
    else:
        editable = tool['editable'] + tool.get('assets', [])
        under = profiles.under
        outside_tests = [p for p in test_mod+test_new if not under(p, tool['roots'])]
        if outside_tests: codes.append('test-outside-roots'); out['test_roots_outside'] = roots_of(outside_tests)
        noneditable = [p for p in production if not under(p, editable)]
        if noneditable: codes.append('edit-restriction'); out['edit_roots_outside'] = roots_of(noneditable)
        if not public: codes.append('no-public-test')
        try:
            profiles.resolve(task, suite=d.parent)
            out['profile'] = 'resolves'
        except profiles.Unsupported as e:
            out['profile'] = 'unsupported'
            if not codes: codes.append('profile-other'); out['profile_reason'] = str(e).split(':')[0]
    if not out['image_matches_task']: codes.append('image-mismatch')
    out['codes'] = codes
    return out


def exposure(task, screen=frozenset()):
    key = short(task)
    if key in CONTROLS: return 'control', CONTROLS[key]
    if key in PRIOR: return 'prior-exposure', PRIOR[key]
    if task in screen: return 'screen-split', 'selected into the mt#5456 screen split'
    return None, None


def integrity_ok(h):
    """Every file the pinned tree holds for the task is listed in the pinned SHA256SUMS, present and matching."""
    return h['files'] > 0 and not (h['missing'] or h['mismatched'] or h['uncovered'] or h.get('unexpected'))


def record_staleness(path, suite_tasks, task, commit):
    """None when a supported record still matches this suite commit and the current profile, else why not."""
    data = json.loads(path.read_text())
    if data.get('suite_commit') != commit: return 'suite_commit'
    return profiles.stale_field(data, profiles.resolve(task, suite=suite_tasks)) or missing_evidence(data)


def missing_evidence(data):
    """'evidence: ...' naming the first control a supported record cannot show, else None. A status alone is not
    a receipt: the development checks and both independent controls must be on the record and agree."""
    checks, controls = data.get('checks') or {}, data.get('controls') or {}
    nop, oracle = controls.get('nop') or {}, controls.get('oracle') or {}
    if not checks.get('negative_control'): return 'evidence: negative control'
    for k in ('public_unchanged', 'public_reference_original', 'public_reference_updated'):
        if not (checks.get(k) or {}).get('executed'): return f'evidence: {k}'
    for k in ('public_unchanged', 'public_reference_updated'):
        if checks[k].get('exit') != 0 or checks[k].get('failing_files'): return f'evidence: {k} did not pass'
    if nop.get('reward') != '0' or oracle.get('reward') != '1': return 'evidence: control rewards'
    if not nop.get('executed') or nop.get('executed') != oracle.get('executed'): return 'evidence: control test sets'
    if oracle.get('passed') != oracle.get('executed'): return 'evidence: oracle passes'
    return None


def preflight_state(task, records=profiles.RECORDS):
    p = records/(task+'.json')
    if not p.is_file(): return None, [], None
    data = json.loads(p.read_text())
    return data.get('status'), [r.split(':')[0][:120] for r in data.get('reasons') or []], receipt(data)


def receipt(data):
    """Counts and outcomes from a preflight record: what each control ran and scored. No test names or output."""
    checks, controls = data.get('checks') or {}, data.get('controls') or {}
    run = lambda r: None if not isinstance(r, dict) else {'exit': r.get('exit'), 'executed': r.get('executed'),
                                                          'failing_files': len(r.get('failing_files') or [])}
    return {'revision': data.get('revision'), 'flags': data.get('flags') or [],
            'negative_control': bool(checks.get('negative_control')),
            'public_unchanged': run(checks.get('public_unchanged')),
            'reference_original': run(checks.get('public_reference_original')),
            'reference_updated': run(checks.get('public_reference_updated')),
            'nop': {k: controls['nop'].get(k) for k in ('reward', 'executed', 'passed')} if controls.get('nop') else None,
            'oracle': {k: controls['oracle'].get(k) for k in ('reward', 'executed', 'passed')} if controls.get('oracle') else None}


def screen_tasks(path):
    """Task ids mt#5456 selected into its discovery/held-out splits (read-only)."""
    if not path: return frozenset()
    data = json.loads(Path(path).read_text())
    found = set()
    def walk(x):
        if isinstance(x, str) and x.startswith('instance_'): found.add(x)
        elif isinstance(x, dict): [walk(v) for k, v in x.items() if k != 'excluded']
        elif isinstance(x, list): [walk(v) for v in x]
    walk(data.get('splits', {}))
    return frozenset(found)


def classify(row):
    if not row['present']: return 'missing'
    if not integrity_ok(row['hash']): return 'hash-mismatch'
    if row.get('unreadable'): return 'unreadable'
    if row.get('exposure'): return row['exposure']
    for code in ('no-toolchain', 'test-outside-roots', 'edit-restriction', 'no-public-test', 'image-mismatch', 'profile-other'):
        if code in row['codes']: return code
    if row['production_files'] < 2: return 'single-file'
    status = row.get('preflight')
    if status == 'supported':
        if row.get('profile') != 'resolves': return 'profile-other'
        reason = row.get('preflight_stale')
        if not reason: return 'supported'
        return 'preflight-incomplete' if reason.startswith('evidence') else 'preflight-stale'
    if status == 'rejected': return 'preflight-rejected'
    if status == 'unverified': return 'preflight-unverified'
    return 'needs-preflight'


def inventory(suite, commit=SUITE_COMMIT, screen=frozenset(), records=profiles.RECORDS):
    suite = Path(suite)
    head = git(suite, 'rev-parse', 'HEAD').strip()
    if head != commit: raise RuntimeError(f'Suite checkout is at {head}, expected {commit}')
    ids = ids_at(suite, commit)
    dupes = sorted(t for t, n in collections.Counter(ids).items() if n > 1)
    if dupes or len(ids) != EXPECTED:
        raise RuntimeError(f'HARD-51 list has {len(ids)} entries and duplicates {dupes}; expected {EXPECTED} unique')
    tree = tree_tasks(suite, commit)
    allsums = sums(suite, commit)
    meta = verify(suite, [r for r in allsums[None] if r[1] in ('README.md', 'hard51_ids.txt')])
    rows = []
    for task in ids:
        d = suite/'v2/tasks'/task
        listed = allsums.get(task, [])
        checked, missing, bad = verify(suite, listed)
        expected = task_files(suite, task, commit) if task in tree else set()
        uncovered = len(expected - {name for _, name in listed})
        unexpected = len(tp.unexpected_entries(d, f'tasks/{task}', expected)) if d.is_dir() else 0
        row = dict(task=task, short=short(task), in_tree=task in tree,
                   present=d.is_dir() and (d/'task.toml').is_file(),
                   hash=dict(files=checked, missing=missing, mismatched=bad, uncovered=uncovered, unexpected=unexpected), codes=[])
        if not row['in_tree']: row['codes'].append('not-in-tree')
        row['repository'] = profiles.repository(task)
        row['production_files'] = None
        if row['present'] and integrity_ok(row['hash']):
            # Only verified files are parsed; a parse failure is a row, never an aborted inventory.
            try: row.update(static(d, task))
            except Exception as e: row['unreadable'] = type(e).__name__
        row['exposure'], row['exposure_reason'] = exposure(task, screen)
        row['preflight'], row['preflight_reasons'], row['receipt'] = preflight_state(task, records)
        if row['preflight'] == 'supported' and row.get('profile') == 'resolves':
            row['preflight_stale'] = record_staleness(records/(task+'.json'), d.parent, task, commit)
        row['category'] = classify(row)
        rows.append(row)
    by = collections.Counter(r['category'] for r in rows)
    repos = collections.defaultdict(collections.Counter)
    for r in rows: repos[r['repository']][r['category']] += 1
    fresh_multi = [r['short'] for r in rows if not r.get('exposure') and (r.get('production_files') or 0) >= 2]
    return dict(suite_commit=commit, url=URL, total=len(rows), in_tree=sum(r['in_tree'] for r in rows),
                metadata_hashes=dict(zip(('files', 'missing', 'mismatched'), meta)),
                categories=dict(sorted(by.items(), key=lambda kv: ORDER.index(kv[0]))),
                repositories={k: dict(v) for k, v in sorted(repos.items())},
                fresh_multi_file=len(fresh_multi), rows=rows)


# The repositories that had a development profile before mt#5461, and the keys their profiles had then. The 'before'
# half of the coverage diff keeps exactly these, so a profile or a profile key added later (mt#5461 ansible and
# asset roots; mt#5466-mt#5468 language groups) never leaks into it without an edit here (mt#5467).
BEFORE_REPOS = ('element-web', 'NodeBB')
BEFORE_KEYS = ('language', 'roots', 'editable', 'check', 'lint', 'test', 'runner', 'mounts', 'env', 'compose',
               'hook_typecheck', 'control')


def historical(toolchains):
    """The toolchain map as it stood before mt#5461: only BEFORE_REPOS, each with only BEFORE_KEYS. Pure."""
    return {r: {k: copy.deepcopy(v) for k, v in toolchains[r].items() if k in BEFORE_KEYS} for r in BEFORE_REPOS}


@contextlib.contextmanager
def before_toolchains():
    """Profiles as they stood before mt#5461, for the 'before' half of the coverage diff. Repositories added
    since (the Go ones, mt#5466) are removed as well, so before.json keeps one fixed baseline."""
    saved_tools, saved_public = copy.deepcopy(profiles.TOOLCHAINS), dict(profiles.PUBLIC_TEST)
    try:
        kept = historical(profiles.TOOLCHAINS)
        profiles.TOOLCHAINS.clear(); profiles.TOOLCHAINS.update(kept)
        profiles.PUBLIC_TEST.clear()
        yield
    finally:
        profiles.TOOLCHAINS.clear(); profiles.TOOLCHAINS.update(saved_tools)
        profiles.PUBLIC_TEST.clear(); profiles.PUBLIC_TEST.update(saved_public)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    sub = ap.add_subparsers(dest='cmd', required=True)
    c = sub.add_parser('checkout'); c.add_argument('dest')
    i = sub.add_parser('inventory')
    i.add_argument('--suite', required=True)
    i.add_argument('--screen-split', help="mt#5456's split.json, read only")
    i.add_argument('--out')
    i.add_argument('--commit', default=SUITE_COMMIT, help='suite commit (default: the pinned one)')
    i.add_argument('--before', action='store_true',
                   help='classify with the toolchains as they were before mt#5461 (element-web and NodeBB only, no asset '
                        'roots) and no records')
    a = ap.parse_args(argv)
    if a.cmd == 'checkout':
        print(checkout(a.dest)); return 0
    if a.before:
        with before_toolchains():
            inv = inventory(a.suite, a.commit, screen=screen_tasks(a.screen_split), records=Path(os.devnull)/'none')
        inv['note'] = ('Toolchains as before mt#5461 (element-web without res/css, NodeBB; no later repository); '
                       'no preflight records read.')
    else:
        inv = inventory(a.suite, a.commit, screen=screen_tasks(a.screen_split))
    text = json.dumps(inv, indent=2) + '\n'
    if a.out: Path(a.out).write_text(text)
    print(json.dumps({k: v for k, v in inv.items() if k != 'rows'}, indent=2))
    return 0 if inv['total'] == EXPECTED else 1


if __name__ == '__main__':
    sys.exit(main())
