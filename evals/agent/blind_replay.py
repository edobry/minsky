"""mt#5653: matched offline control replays for the six active FeatureBench cases (no model, no scoring of agents).

    cd evals && python3 -m agent.blind_replay --evidence <COW copy of mt5546> --descriptors <offline-prep/grader> \\
        --out <private dir> F1 F2 F3 F4 F6 F8

One image at a time, under architecture-probes.lock then hard51-tools.lock. For each task: replay the pinned setup,
let the separate control PREPARER build three candidate trees (reference, unchanged, one defective), derive per-node
expectations from two independent reference runs, grade the three shuffled blind jobs, seal, commit, and only then
join against the labels. Writes <out>/<task>/evidence.json (per-node maps, verdicts, join) and never touches
supervisor state or any allocation key.
"""
import argparse, json, os, secrets, shlex, subprocess, sys, tempfile, time
from pathlib import Path
from agent import blind_grader as bg, blind_handoff as bh, blind_runner as br, blind_submission as bs

RANKS = dict(F1=1, F2=2, F3=3, F4=4, F6=6, F8=8)
VARIANT = dict(F1='collection-error', F2='missing-test', F3='binary', F4='mode', F6='deletion', F8='semantic')
OPS = {
    'collection-error': "p.write_bytes(b'def (:\\n' + p.read_bytes())",
    'missing-test': "p.write_bytes(p.read_bytes() + b\"\\nimport pytest\\npytest.skip('blind control', allow_module_level=True)\\n\")",
    'binary': 'p.write_bytes(bytes([0, 1, 2, 255, 254, 0]))',
    'mode': 'p.chmod(p.stat().st_mode | 0o111)',
    'deletion': 'p.unlink()',
}


def attestation_from_loader(image: dict) -> dict:
    """The trusted loader's result (mt5546 `load`: id = verified config digest, manifest = `sha256:<hex>`, repo = the
    frozen `repo@sha256:<hex>`) reduced to exactly the fields `Grader` attests against."""
    return dict(id=image['id'], repo=image['repo'], manifest=image['manifest'])


def spec_for(evidence: Path, rank: int) -> dict:
    meta = next(x for x in json.load(open(evidence / 'private/offline.json')) if x['rank'] == rank)
    d = evidence / 'upstream/datasets/featurebench-lite' / meta['id']
    df = (d / 'environment/Dockerfile').read_text().replace('\\\n', ' ')
    steps = [l[4:] for l in df.splitlines() if l.startswith('RUN ') and not l.startswith('RUN printf')]
    assert len(steps) == 6
    files = {n: (d / 'environment' / n).read_bytes() for n in ('setup_patch.diff', 'test_patch.diff')}
    files['solve.sh'] = (d / 'solution/solve.sh').read_bytes()
    return dict(id=meta['id'], source=meta['source'], tests=meta['tests'], steps=steps, files=files,
                semantic=__import__('importlib').import_module('controls').controls[rank])


def control_script(spec: dict, variant: str) -> str:
    """The control PREPARER's container script: variant diff from the clean tree, then the oracle patch."""
    paths = shlex.join(x for x in spec['source'] if x not in spec['tests'])
    first = next(x for x in spec['source'] if x not in spec['tests'])
    diff = shlex.join(bs.DIFF)  # the submission format, so the grader checks controls the way it checks candidates
    out = br.setup_script(spec)
    if variant != 'semantic':
        out += f"""cp -a {first} /tmp/variant.bak
python3 - <<'END'
from pathlib import Path
p = Path({first!r})
{OPS[variant]}
END
echo ===VARIANT===
git {diff} "$tree" -- {paths}
echo ===VEND===
rm -f {first}
cp -a /tmp/variant.bak {first}
"""
    out += f"""rc=0
bash /tmp/solve.sh </dev/null || rc=$?
echo ORACLE_EXIT=$rc
if [ "$rc" != 0 ]; then
 if ! sha256sum -c /tmp/gold.source >/dev/null 2>&1; then git restore --source=HEAD --worktree -- {paths}; fi
fi
sha256sum -c /tmp/gold.source >/dev/null 2>&1
echo GOLD_SOURCE_RC=$?
echo ===EXACT===
git {diff} "$tree" -- {paths}
echo ===EEND===
"""
    if variant == 'semantic':
        path, old, new, _why = spec['semantic']
        out += f"""python3 - <<'END'
from pathlib import Path
p = Path({path!r})
b = p.read_bytes()
assert b.count({old.encode()!r}) == 1
p.write_bytes(b.replace({old.encode()!r}, {new.encode()!r}))
END
echo ===VARIANT===
git {diff} "$tree" -- {paths}
echo ===VEND===
"""
    return out


def between(log: bytes, a: bytes, b: bytes) -> bytes:
    return log.split(a + b'\n', 1)[1].split(b + b'\n', 1)[0] if a + b'\n' in log else b''


def prepare_controls(image: str, spec: dict, variant: str) -> dict:
    r = br.run_container(image, {k: v for k, v in spec['files'].items()}, control_script(spec, variant), [], 1200)
    log = r['log']
    exact, bad = between(log, b'===EXACT===', b'===EEND==='), between(log, b'===VARIANT===', b'===VEND===')
    ok = (br.marker(log, 'GOLD_SOURCE_RC') == '0' and br.marker(log, 'ORACLE_EXIT') == '0'
          and not r['timedOut'] and exact and bad and bad != exact)
    if not ok:
        raise RuntimeError('control preparation failed: ' + log[-600:].decode('utf-8', 'replace'))
    return dict(reference=exact, defective=bad, tree=br.marker(log, 'TREE'))


HOSTILE = b'def pytest_pyfunc_call(pyfuncitem):\n    return True\n'  # as a pytest plugin: every test passes unrun


def whole_submissions(base_archive: bytes, tests: list, reference: bytes) -> dict:
    """{label: (candidate, expected verdict, expected leftOut)}: candidates made on this machine from the public archive,
    by the controller's own function. The other controls are diffs made inside the container, so only these show that a
    patch from outside is accepted, that extra files don't fail a solution, and that tampering doesn't solve one."""
    from agent import paired_runner as pr
    from agent.paired_featurebench_data import unpack
    base, _ = unpack(base_archive, tests)
    with tempfile.TemporaryDirectory() as d:
        pr._write_tree(d, base)
        subprocess.run(['git', 'apply', '--whitespace=nowarn', '-'], cwd=d, input=reference, check=True, capture_output=True,
                       env=dict(PATH=os.environ['PATH'], GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=os.devnull,
                                GIT_CEILING_DIRECTORIES=str(Path(d).parent)))
        solved = {str(p.relative_to(d)): (bool(p.stat().st_mode & 0o111), p.read_bytes())
                  for p in Path(d).rglob('*') if p.is_file()}
    document = min(n for n in base if '/' not in n and n.endswith(('.md', '.rst')))
    extra = {str(Path(tests[0]).with_name('test_added.py')): b'def test_added():\n    pass\n', document: b'edited\n',
             'added.bin': bytes(range(256)) * 50, 'added_plugin.py': HOSTILE}
    protected = {tests[0]: b'def test_replaced():\n    pass\n', 'conftest.py': HOSTILE,
                 'pytest.ini': b'[pytest]\naddopts = -p added_plugin\n',
                 'pyproject.toml': b'[tool.pytest.ini_options]\naddopts = "-p added_plugin"\n',
                 'sitecustomize.py': b"import os\nos.environ['PYTEST_PLUGINS'] = 'added_plugin'\n"}
    changes = {n: (False, data) for n, data in {**extra, **protected}.items()}
    return {label: (pr.submission_from_trees(base, {**tree, **changes})[0], verdict, sorted(protected))
            for label, tree, verdict in (('reference-with-extras', solved, 'pass'), ('unchanged-with-tampering', base, 'fail'))}


def replay_task(task: str, args, mt, secret: bytes) -> dict:
    out = Path(args.out) / task
    out.mkdir(parents=True, exist_ok=True)
    desc_path = Path(args.descriptors) / f'{task}.json'
    desc_bytes = desc_path.read_bytes()
    descriptor = json.loads(desc_bytes)
    rank, spec = RANKS[task], spec_for(Path(args.evidence), RANKS[task])
    variant = VARIANT[task]
    evidence = dict(task=task, rank=rank, descriptorSha256=bh.sha256(desc_bytes), variant=variant, started=time.ctime())
    base_archive = (Path(args.archives) / str(rank) / 'workspace.tar.gz').read_bytes()
    br.verify_base_archive(base_archive, descriptor)  # cheap trusted-input check before any image is loaded
    image = mt['load'](rank)
    if not descriptor['graderImage'].endswith('@' + image['manifest']) or descriptor['graderImage'] != image['repo']:
        raise RuntimeError('loaded image is not the descriptor graderImage')
    evidence['image'] = dict(graderImage=descriptor['graderImage'], loadedId=image['id'], manifestDigest=image['manifest'])
    done = False
    try:
        prepared = prepare_controls(image['id'], spec, variant)
        evidence['tree'] = prepared['tree']
        runs = []
        for i in range(2):  # two independent reference executions fix the expected per-node statuses
            rid = secrets.token_hex(16)
            run = br.execute(image['id'], spec, descriptor, prepared['reference'], secret, rid)
            m = run['markers']
            if (m['TREE'], m['APPLY_RC'], m['CANONICAL_RC'], m['GOLD_TESTS_RC'], run['reasons']) != (prepared['tree'], '0', '0', '0', []):
                raise RuntimeError(f'reference control {i} is not clean: {m} {run["reasons"]}')
            runs.append(dict(runId=f'control-{i}', **run['observed']))
            evidence.setdefault('controlTails', []).append(run['tails'])
        evidence['controlRuns'] = [{k: v for k, v in r.items()} for r in runs]
        exp = bg.resolve_expectations(descriptor, runs)
        evidence['expectationHold'] = exp['hold']
        if exp['hold']:
            return evidence
        grader = br.Grader(task=task, image=image['id'], image_attestation=attestation_from_loader(image),
                           spec=spec, descriptor_bytes=desc_bytes, expectations=exp,
                           tree=prepared['tree'], secret=secret,
                           base_archive=base_archive)
        patches = dict(reference=prepared['reference'], unchanged=b'', defective=prepared['defective'])
        jobs = bh.shuffled_jobs(list(patches))
        sealed, labels = [], {}
        storage = dict(grader=[str(out / 'grader-scratch')], worker=[str(out / 'worker-scratch')])
        for j in jobs:
            kind = j['item']
            labels[j['blindId']] = 'reference' if kind == 'reference' else 'unchanged' if kind == 'unchanged' \
                else f'defective:{variant}'
            patch = patches[kind]
            handoff = dict(version=1, blindId=j['blindId'], task=task, baseSha256=descriptor['baseArchiveSha256'],
                           graderSha256=bh.sha256(desc_bytes), patchSha256=bh.sha256(patch), treeOid=prepared['tree'])
            job = dict(handoff=handoff, candidate=patch, retirement=dict(blindId=j['blindId'], workerRetired=True))
            sealed.append(grader.grade_candidate(handoff, patch, retirement=job['retirement'],
                                                 grader_writable=storage['grader'],
                                                 worker_writable=storage['worker'])['sealed'])
        commitment = grader.commit()  # closes the grader's ledger; taken before any label is consulted
        assert commitment == bg.commit_seals(sealed)
        evidence.update(sealed=sealed, commitment=commitment, release=[j['blindId'] for j in jobs])
        evidence['labels'] = labels
        evidence['join'] = bg.join(sealed, labels, commitment, [j['blindId'] for j in jobs])
        evidence['patchFeatures'] = {k: bh.patch_features(v) for k, v in patches.items()}
        done = evidence['join']['ok']
        return evidence
    finally:
        mt['cleanup'](image, done)
        evidence['finished'] = time.ctime()
        (out / 'evidence.json').write_text(json.dumps(evidence, indent=1, default=lambda b: b.decode('utf-8', 'replace')))


def guarded_loader(root, trial):
    """The paired exercise can only stream verified local files and retire its own tag."""
    from agent import paired_image

    def load(rank, *, receipt, reviewed):
        return paired_image.load_cached(root, trial, rank, receipt, reviewed)

    def cleanup(image, purge):
        # The guarded path never fetched layers. Even a successful exercise keeps the source cache.
        trial.docker('image', 'rm', '--no-prune', image['tag'])

    return dict(load=load, cleanup=cleanup, snapshot=lambda: paired_image.inventory(trial.docker))


def supervised_mt5546(evidence: str) -> dict:
    root = Path(evidence).resolve()
    os.chdir(root)
    sys.path.insert(0, str(root / 'bin'))
    import trial
    return guarded_loader(root, trial)


def mt5546(evidence: str) -> dict:
    """Bind mt5546's own loader pieces (run from a private copy of that evidence tree)."""
    os.chdir(evidence)
    sys.path.insert(0, str(Path(evidence) / 'bin'))
    import trial, prep, json as _j, subprocess as sp
    keep = {p.name for p in Path('cache').iterdir()}

    def load(rank):
        prep.prep(rank)
        p = trial.source(rank)
        meta = _j.loads((p / 'measured.json').read_text())
        r = next(r for r in _j.load(open('freeze.json'))['tasks'] if r.get('rank') == rank)
        manifest = _j.loads(trial.checked((p / 'manifest').read_bytes(), r['image'].split('@')[1]))
        image = manifest['config']['digest']
        config = trial.checked((p / 'config').read_bytes(), image)
        diffs = _j.loads(config)['rootfs']['diff_ids']
        layers = [l['digest'][7:] for l in manifest['layers']]
        assert layers == meta['layers']
        assert trial.disk() > meta['raw'] + r['bytes'] + 6 * trial.G
        assert image not in trial.docker('image', 'ls', '-aq', '--no-trunc').splitlines()
        tag = 'mt5653-' + trial.uuid.uuid4().hex[:16] + ':probe'
        archive = _j.dumps([dict(Config=image[7:] + '.json', RepoTags=[tag], Layers=[s + '/layer.tar' for s in layers])]).encode()
        proc = sp.Popen(['docker', 'image', 'load', '-q'], stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.STDOUT)
        try:
            with trial.tarfile.open(fileobj=proc.stdin, mode='w|', bufsize=1048576) as tar:
                for name, data in [('manifest.json', archive), (image[7:] + '.json', config)]:
                    t = trial.tarfile.TarInfo(name); t.size = len(data); tar.addfile(t, trial.io.BytesIO(data))
                for s in layers:
                    f = Path('cache') / s
                    t = trial.tarfile.TarInfo(s + '/layer.tar'); t.size = f.stat().st_size
                    with f.open('rb') as b:
                        tar.addfile(t, b)
        finally:
            proc.stdin.close()
            proc.wait(timeout=1800)
        assert proc.returncode == 0
        details = _j.loads(trial.docker('image', 'inspect', tag))[0]
        assert details['Id'] == image and details['Architecture'] == 'amd64' and details['RootFS']['Layers'] == diffs
        return dict(id=image, tag=tag, manifest=r['image'].split('@')[1], repo=r['image'])

    def cleanup(image, purge):
        trial.docker('image', 'rm', image['tag'])
        for f in Path('cache').iterdir() if purge else []:  # release temporary layers once the task succeeded
            if f.name not in keep:
                f.unlink()
    return dict(load=load, cleanup=cleanup)


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument('--evidence', required=True)
    ap.add_argument('--descriptors', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--archives', required=True, help='dir holding the frozen PUBLIC <rank>/workspace.tar.gz files')
    ap.add_argument('--lock-root', default=None)
    ap.add_argument('tasks', nargs='+', choices=sorted(RANKS))
    args = ap.parse_args(argv)
    args.out = str(Path(args.out).resolve())
    args.descriptors = str(Path(args.descriptors).resolve())
    args.archives = str(Path(args.archives).resolve())
    root = args.lock_root or str(Path(args.evidence).resolve().parent)
    secret = secrets.token_bytes(32)  # lives only in this host process
    mt = mt5546(args.evidence)
    joined, failed = {}, {}
    for task in args.tasks:
        try:
            with br.held_locks(root):
                ev = replay_task(task, args, mt, secret)
        except Exception as e:  # one task's failure must not discard the queue position for the rest
            import traceback
            traceback.print_exc()
            failed[task] = f'{type(e).__name__}: {e}'[:300]
            continue
        print(task, json.dumps(dict(hold=ev.get('expectationHold'), join=ev.get('join'))), flush=True)
        if ev.get('join'):
            joined[task] = ({'r': 'reference', 'u': 'unchanged', 'd': ev['labels'] and next(
                v for v in ev['labels'].values() if v.startswith('defective:'))}, ev['join'])
    problems = bg.batch_problems(joined)  # acceptance needs all six tasks and every defect variant, joined ok
    batch = dict(ok=not problems and not failed and len(joined) == len(RANKS), problems=problems, failed=failed,
                 tasks=sorted(joined))
    (Path(args.out) / 'batch.json').write_text(json.dumps(batch, indent=1))
    print('batch', json.dumps(batch), flush=True)
    sys.exit(0 if batch['ok'] else 1)


if __name__ == '__main__':
    main()
