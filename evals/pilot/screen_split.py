#!/usr/bin/env python3
"""Freeze the stock difficulty screen's discovery and held-out split before any inference (mt#5456).

    uv run --locked python pilot/screen_split.py            # print the manifest; writes nothing
    uv run --locked python pilot/screen_split.py --write    # write pilot/screen/split.json
    uv run --locked python pilot/screen_split.py --check    # fail if the committed manifest differs

Everything here comes from the pinned suite's task files: the repository, the reference patch's file list
and size, the grading patch, the HARD-51 list and the length of the public instruction. No model output,
grade or treatment result is read, so the split cannot depend on how any client did.

Pool. A task is eligible when `agent.profile.resolve` accepts it (its repository has a development
toolchain, its patches stay inside the synced and editable roots, it has a public test), and its reference
patch edits at least two production files. Every other task is listed under `excluded` with the reason.
Tasks a model has already attempted (`PRIOR_MODEL_RUNS`) and the two kept controls (`CONTROLS`) are excluded
by name.

Split. Within each repository, tasks are grouped into families: the directory of the production files the
reference patch edits most, cut to four path components. Whole families go to one split, so a held-out task
never shares a family with a discovery task. Families are ordered by sha256(SEED|repository|family) and
dealt to whichever split of that repository has fewer tasks so far (discovery on ties). Inside each split,
tasks are ordered by sha256(SEED|task); a batch takes the first tasks of each repository in that order, and
a task that fails its task preflight is recorded and replaced by the next one. Changing SEED, the pool rule
or the order after a result exists would make the held-out rate selection-dependent; `--check` keeps the
committed manifest honest.
"""
import argparse, collections, hashlib, json, subprocess, sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
EVALS = HERE.parent
if str(EVALS) not in sys.path:
    sys.path.insert(0, str(EVALS))

SEED = 'mt5456-stock-screen-2026-12-19'
MIN_PRODUCTION_FILES = 2
FAMILY_DEPTH = 4
# Attempted by a model in an earlier pilot (pilot/all-attempts.csv, pilot/summary.csv and the mt#5445
# matched run's results). A screen measures unseen tasks.
PRIOR_MODEL_RUNS = {
    'instance_element-hq__element-web-ecfd1736e5dd9808e87911fc264e6c816653e1a9-vnan': 'search grouping: mt#5428 paired pilot',
    'instance_element-hq__element-web-66d0b318bc6fee0d17b54c1781d6ab5d5d323135-vnan': 'voice seekbar: December 18 screen',
    'instance_element-hq__element-web-5dfde12c1c1c0b6e48f17e3405468593e39d9492-vnan': 'device state: December 18 screen',
    'instance_element-hq__element-web-404c412bcb694f04ba0c4d5479541203d701bca0-vnan': 'IndexedDB: December 18 screen',
}
# Kept as integration controls only, never screened (mt#5456 spec).
CONTROLS = {
    'instance_element-hq__element-web-1077729a19c0ce902e713cf6fab42c91fb7907f1-vnan': 'Element Web room list control (mt#5445 matched run)',
    'instance_NodeBB__NodeBB-8168c6c40707478f71b8af60300830fe554c778c-vf2cf3cbd463b7ad942381f1c6d077626485a1e9e': 'NodeBB image cleanup control (December 18 screen, mt#5445 matched run)',
}
SPLITS = ('discovery', 'heldout')


def rank(*parts):
    return hashlib.sha256('|'.join((SEED,) + parts).encode()).hexdigest()


def patch_lines(text):
    return sum(1 for line in text.splitlines()
               if line[:1] in '+-' and not line.startswith(('+++', '---')))


def family(files):
    dirs = collections.Counter('/'.join(f.split('/')[:-1][:FAMILY_DEPTH]) or '.' for f in files)
    top = max(dirs.values())
    return min(d for d, n in dirs.items() if n == top)  # ties break by name, never by order on disk


def describe(task, profiles, suite):
    """(row, None) for an eligible task or (None, reason)."""
    if task in CONTROLS:
        return None, f'control: {CONTROLS[task]}'
    if task in PRIOR_MODEL_RUNS:
        return None, f'already attempted by a model: {PRIOR_MODEL_RUNS[task]}'
    try:
        p = profiles.resolve(task)
    except profiles.Unsupported as e:
        return None, f'unsupported: {e}'
    d = suite/task
    gold = (d/'solution/gold_patch.diff').read_text()
    modified, created = profiles.patch_files(gold)
    production = sorted(modified + created)
    if len(production) < MIN_PRODUCTION_FILES:
        return None, f'single-file reference patch ({len(production)} production file)'
    return dict(task=task, repository=p.repository, family=family(production),
                production_files=len(production), reference_lines=patch_lines(gold),
                public_tests=len(p.public_tests), hidden_tests=len(p.hidden_tests),
                instruction_chars=len((d/'instruction.md').read_text())), None


def build(suite=None, profiles=None, hard51=None):
    from agent import profile as default_profiles
    profiles = profiles or default_profiles
    suite = Path(suite or profiles.SUITE)
    hard = set(hard51 if hard51 is not None else (suite.parent/'hard51_ids.txt').read_text().split())
    rows, excluded = [], []
    for d in sorted(p for p in suite.iterdir() if p.is_dir()):
        row, why = describe(d.name, profiles, suite)
        if row is None:
            excluded.append(dict(task=d.name, reason=why))
        else:
            row['hard51'] = d.name in hard
            rows.append(row)
    return dict(seed=SEED, rule=RULE, suite_commit=_suite_commit(), splits=assign(rows),
                excluded=sorted(excluded, key=lambda e: e['task']))


def assign(rows):
    """Deal the eligible ROWS into splits by family, in frozen order. Pure: reads nothing else."""
    rows = [{k: v for k, v in r.items() if k not in ('split', 'order')} for r in rows]
    splits = {s: [] for s in SPLITS}
    families = collections.defaultdict(list)
    for r in rows:
        families[(r['repository'], r['family'])].append(r)
    for repo in sorted({r['repository'] for r in rows}):
        count = dict.fromkeys(SPLITS, 0)
        for fam in sorted((f for (r, f) in families if r == repo), key=lambda f: rank(repo, f)):
            target = min(SPLITS, key=lambda s: (count[s], SPLITS.index(s)))
            for r in families[(repo, fam)]:
                splits[target].append(dict(r, split=target))
            count[target] += len(families[(repo, fam)])
    for s in SPLITS:
        splits[s].sort(key=lambda r: (r['repository'], rank(r['task'])))
        for i, r in enumerate(splits[s]):
            r['order'] = sum(1 for x in splits[s][:i] if x['repository'] == r['repository']) + 1
    return splits


def check(manifest, current=None, suite_tasks=None):
    """Problems with a committed MANIFEST, judged against what it froze rather than today's profile.

    Eligibility (which tasks are in the pool) was decided by `agent.profile` as of FROZEN_COMMIT, and `main`
    pins the manifest itself to FROZEN_SHA256 before calling this.
    A later change to the profile, such as widening the editable roots, must not rewrite which tasks were
    held out after results exist, so it is reported by `drift` and is not a problem here. What must hold:
    the seed and rule are unchanged, the suite commit is the pinned one, every suite task is either in the
    pool or excluded exactly once, the splits re-derive exactly from the manifest's own pool, and no task or
    family is in two splits."""
    problems = list(overlap(manifest))
    if manifest.get('seed') != SEED:
        problems.append(f"seed {manifest.get('seed')!r} is not {SEED!r}")
    if manifest.get('rule') != RULE:
        problems.append('rule differs from RULE')
    if current is not None and manifest.get('suite_commit') != current['suite_commit']:
        problems.append(f"suite_commit {manifest.get('suite_commit')} is not the pinned {current['suite_commit']}")
    pool = [r for rows in manifest['splits'].values() for r in rows]
    names = [r['task'] for r in pool] + [e['task'] for e in manifest['excluded']]
    dupes = sorted({n for n in names if names.count(n) > 1})
    if dupes:
        problems.append(f'listed more than once: {dupes}')
    if suite_tasks is not None and set(names) != set(suite_tasks):
        problems.append(f'pool and exclusions do not cover the suite: missing {sorted(set(suite_tasks) - set(names))}, '
                        f'extra {sorted(set(names) - set(suite_tasks))}')
    if assign(pool) != manifest['splits']:
        problems.append('splits do not re-derive from the frozen pool with this seed and rule')
    return problems


def drift(manifest, current):
    """Tasks whose eligibility under the current profile differs from the frozen manifest."""
    frozen = {r['task'] for rows in manifest['splits'].values() for r in rows}
    now = {r['task'] for rows in current['splits'].values() for r in rows}
    return sorted(now - frozen), sorted(frozen - now)


RULE = dict(min_production_files=MIN_PRODUCTION_FILES, family_depth=FAMILY_DEPTH,
            order='sha256(seed|repository|family) for families, sha256(seed|task) within a split',
            replacement='a task failing task preflight is excluded and the next task in order is taken')
# The pre-inference anchor. FROZEN_COMMIT first committed screen/split.json (2026-12-19T15:02Z; the first
# screen trial started at 17:08Z), and FROZEN_SHA256 is the digest of those exact bytes. `--check` requires the
# committed manifest to carry that digest, so no edit to the pool, exclusions or order can pass by re-deriving a
# consistent split. Eligibility was decided by `agent/profile.py` at that commit; later profile changes are
# reported as drift and never applied.
FROZEN_COMMIT = '4ab9d08538f9729f49675e2032bfbba291933ec2'
FROZEN_SHA256 = 'e20f3dd5500ca6e73a477eddaaa49ba1851cc8a2507cc6a8b5357bb9dcbd61db'
SPLIT_PATH = 'evals/pilot/screen/split.json'


def digest(data):
    return hashlib.sha256(data).hexdigest()


def frozen_bytes():
    """The manifest as committed at FROZEN_COMMIT, or None when git history is not available."""
    try:
        out = subprocess.run(['git', 'show', f'{FROZEN_COMMIT}:{SPLIT_PATH}'], cwd=EVALS, capture_output=True,
                             timeout=30, check=True)
    except (OSError, subprocess.SubprocessError):
        return None
    return out.stdout


def _suite_commit():
    from agent import task_preflight
    return task_preflight.SUITE_COMMIT


def overlap(manifest):
    """Tasks or families that appear in more than one split; empty when the split is clean."""
    seen, problems = {}, []
    for s, rows in manifest['splits'].items():
        for r in rows:
            for key in (('task', r['task']), ('family', r['repository'], r['family'])):
                if seen.setdefault(key, s) != s:
                    problems.append(f'{key} is in {seen[key]} and {s}')
    return problems


def batch(manifest, split, per_repository, skip=()):
    """The first PER_REPOSITORY tasks of each repository in SPLIT, in frozen order, passing over SKIP
    (tasks that failed preflight)."""
    out = []
    for repo in sorted({r['repository'] for r in manifest['splits'][split]}):
        rows = [r for r in manifest['splits'][split] if r['repository'] == repo and r['task'] not in skip]
        out += [r['task'] for r in sorted(rows, key=lambda r: r['order'])[:per_repository]]
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--write', action='store_true')
    ap.add_argument('--check', action='store_true')
    ap.add_argument('--out', default=str(HERE/'screen/split.json'))
    a = ap.parse_args(argv)
    manifest = build()
    problems = overlap(manifest)
    if problems:
        print('\n'.join(problems), file=sys.stderr)
        return 1
    text = json.dumps(manifest, indent=2) + '\n'
    out = Path(a.out)
    if a.check:
        if not out.is_file():
            print(f'{out} is missing', file=sys.stderr)
            return 1
        data = out.read_bytes()
        if digest(data) != FROZEN_SHA256:
            print(f'{out} is not the manifest frozen at {FROZEN_COMMIT[:9]} (sha256 {digest(data)[:12]}, '
                  f'expected {FROZEN_SHA256[:12]})', file=sys.stderr)
            return 1
        committed = json.loads(data)
        from agent import profile
        suite = Path(profile.SUITE)
        problems = check(committed, manifest, [d.name for d in suite.iterdir() if d.is_dir()])
        if problems:
            print('\n'.join(problems), file=sys.stderr)
            return 1
        added, removed = drift(committed, manifest)
        if added or removed:
            print(f'note: eligibility frozen at {FROZEN_COMMIT[:9]}; under the current profile '
                  f'{len(added)} more and {len(removed)} fewer tasks would be eligible (not applied)', file=sys.stderr)
        return 0
    if a.write:
        if out.exists():
            print(f'{out} exists and is frozen; results depend on it, so it is never rewritten', file=sys.stderr)
            return 1
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(text)
    else:
        sys.stdout.write(text)
    return 0


if __name__ == '__main__':
    sys.exit(main())
