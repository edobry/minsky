"""Check a benchmark task offline before any model session spends quota.

    uv run --locked python -m agent.task_preflight [--skip-controls] TASK...

TASK is a directory name under suite/v2/tasks. For each task this resolves the
development profile, verifies the pinned image and revision, records baseline
diagnostics, runs the public tests, compares the reference solution against the
original and the updated tests, proves that a new diagnostic still surfaces,
and runs Harbor's own nop and oracle agents through the independent verifier.
The result is written to pilot/preflight/<task>.json. A task is usable by
./dev-pilot only if that record says "supported". No model is called.
"""
import argparse, ast, datetime, hashlib, json, os, re, subprocess as sp, sys, time
from dataclasses import asdict
from pathlib import Path
from agent.profile import Profile, Unsupported, resolve, record_path, host, ROOT, SUITE, RECORDS, DEV
from agent.development import instance, delta, executed_tests, pytest_counts, COMMAND_SECONDS
from agent import capacity, golang, js_profiles

SUITE_COMMIT = '66f92766bba642462d4bbe5479e83f91f9211862'

class Failed(Exception):
    """A preflight check failed. The message is the reason."""

def pinned(*args):
    """git output from the suite checkout, which must be a clone at SUITE_COMMIT."""
    p = sp.run(['git','-c','core.hooksPath=/dev/null',*args], cwd=SUITE.parent.parent, stdout=sp.PIPE, stderr=sp.PIPE, timeout=120)
    if p.returncode: raise Failed(f'Cannot read the pinned suite ({args[0]}): {p.stderr.decode(errors="replace")[-200:]}')
    return p.stdout.decode()

def unexpected_entries(task_dir:Path, prefix:str, tree:set):
    """Entries Harbor would read from TASK_DIR that the pinned tree does not vouch for: files it does not hold
    (PREFIX/relative-path form), and anything that is not a plain file or directory, such as a symlink."""
    # mt#5461: the task directory and its two parents inside the checkout must be real directories, or Harbor would
    # read a byte-identical copy outside the isolated checkout.
    if any(p.is_symlink() for p in (task_dir, task_dir.parent, task_dir.parent.parent)): return [prefix]
    bad = []
    for path in sorted(task_dir.rglob('*')):
        rel = f'{prefix}/{path.relative_to(task_dir).as_posix()}'
        if path.is_symlink() or not (path.is_file() or path.is_dir()): bad.append(rel)
        elif path.is_file() and rel not in tree: bad.append(rel)
    return bad

def verify_hashes(task):
    """Hash every task file against SHA256SUMS as committed at SUITE_COMMIT (mt#5461: not the working-tree copy,
    which could be edited together with a file), and require the manifest to cover every file the commit holds."""
    sums = pinned('show', f'{SUITE_COMMIT}:v2/SHA256SUMS').splitlines()
    rows = [l for l in sums if f'tasks/{task}/' in l]
    if not rows: raise Failed('Task files are not listed in SHA256SUMS')
    listed = {row.split(maxsplit=1)[1].lstrip('*') for row in rows}
    tree = {l[len('v2/'):] for l in pinned('ls-tree','-r','--name-only',SUITE_COMMIT,'--',f'v2/tasks/{task}/').splitlines() if l.strip()}
    if tree - listed: raise Failed(f'{len(tree - listed)} task file(s) are not covered by SHA256SUMS')
    extra = unexpected_entries(SUITE/task, f'tasks/{task}', tree)
    if extra: raise Failed(f'{len(extra)} unexpected entr(ies) in the task directory: not in the pinned tree, or not regular files')
    for row in rows:
        digest, name = row.split(maxsplit=1)
        path = SUITE.parent/name.lstrip('*')
        if hashlib.sha256(path.read_bytes()).hexdigest() != digest: raise Failed(f'Hash mismatch for {name}')
    return len(rows)

def failing_files(profile:Profile, out):
    if profile.runner == 'jest':
        return sorted(set(re.findall(r'^FAIL (\S+)', out, re.M)))
    if profile.runner == 'mocha':
        start = out.find('{\n  "stats"')
        if start < 0: return None
        data, _ = json.JSONDecoder().raw_decode(out[start:])
        return sorted({str(Path(f['file']).relative_to('/app')) if f.get('file','').startswith('/app/') else f.get('file','?') for f in data.get('failures', [])})
    if profile.runner == 'pytest':
        if not pytest_counts(out): return None
        return sorted(set(re.findall(r'^(?:FAILED|ERROR) ([^\s:]+)', out, re.M)))
    if profile.runner == 'gotest':
        return golang.failing(profile.public_tests, out)
    if profile.runner in js_profiles.RUNNERS:
        return js_profiles.failing_files(profile.runner, out)
    raise ValueError(profile.runner)

def run(cid, cmd, timeout=900, stdin=None):
    p = sp.run(['docker','exec',*(['-i'] if stdin is not None else []),cid,*cmd],
               input=stdin, stdout=sp.PIPE, stderr=sp.STDOUT, timeout=timeout)
    return p.returncode, p.stdout.decode(errors='replace')

def run_tests(cid, profile, files, label, clock=None):
    clock = clock or time.monotonic
    start = clock()
    rc, out = run(cid, [*profile.test, *files])
    seconds = clock() - start
    # The agent runs the same command through the development bridge, which stops it at COMMAND_SECONDS. A run that
    # needs longer here (the first one is cold) would time out for the agent, so the task is not offered.
    if seconds > COMMAND_SECONDS:
        raise Failed(f'Public test run took {seconds:.0f} s ({label}), over the {COMMAND_SECONDS} s development command limit')
    return classify_tests(profile, rc, out, label)

def classify_tests(profile, rc, out, label):
    """The structured result of one public test run, or Failed when it executed nothing or crashed."""
    n = executed_tests(profile, out)
    if not n: raise Failed(f'Empty or unreadable test run ({label}): exit {rc}, {out[-300:]!r}')
    fails = failing_files(profile, out)
    if rc and fails is None: raise Failed(f'Test runner crashed ({label}): exit {rc}')
    result = dict(exit=rc, executed=n, failing_files=fails or [])
    obsolete = obsolete_snapshots_only(profile, rc, out)
    if obsolete: result['obsolete_snapshots'] = obsolete
    return result

def obsolete_snapshots_only(profile, rc, out):
    """Count of obsolete snapshots when they are a Jest run's ONLY reason for a non-zero exit, else 0.

    Under CI Jest fails a run that leaves snapshot entries no test checked. A grading patch that deletes or
    renames snapshot tests without touching the .snap file produces exactly that, while every test passes;
    the task's verifier scores per test, so the run is a pass for grading. Anything else in the summary
    (a failed suite or test, an unmatched or written snapshot) keeps the exit code meaningful."""
    if profile.runner != 'jest' or rc != 1: return 0
    suites = re.findall(r'^Test Suites:(.*)$', out, re.M)
    tests = re.findall(r'^Tests:(.*)$', out, re.M)
    snaps = re.findall(r'^Snapshots:(.*)$', out, re.M)
    if len(suites) != 1 or len(tests) != 1 or len(snaps) != 1: return 0
    if any(re.search(r'\b(failed|skipped)\b', line) for line in (suites[0], tests[0])): return 0
    if re.search(r'\b(failed|written|updated|removed)\b', snaps[0]): return 0
    m = re.search(r'(\d+) obsolete', snaps[0])
    return int(m.group(1)) if m else 0

def check_diagnostics(cid, profile, label):
    rc, out = run(cid, profile.check, timeout=600)
    if rc not in (0,1,2): raise Failed(f'Project check crashed ({label}): exit {rc}, {out[-300:]!r}')
    return rc, out

def diagnostics(text):
    """Group checker output into diagnostics. Indented lines continue the previous one."""
    out=[]
    for line in text.splitlines():
        if not line.strip(): continue
        if line[0].isspace() and out: out[-1]+='\n'+line
        else: out.append(line)
    return out

def classify(original_new, updated_new, public_tests):
    """Diagnostics introduced by the reference solution against the original tests
    that disappear once the grading test patch is applied, and lie in a public test
    file the patch replaces, are obsolete-test conflicts. Anything left after the
    test patch is a reference failure."""
    after = set(diagnostics(updated_new))
    gone = [d for d in diagnostics(original_new) if d not in after]
    obsolete = [d for d in gone if any(t in d.split('\n')[0] for t in public_tests)]
    other = [d for d in gone if d not in obsolete]
    return obsolete, other, diagnostics(updated_new)

def container_checks(profile:Profile, expected, result):
    task_dir = profile.path
    gold = (task_dir/'solution/gold_patch.diff').read_bytes()
    tests = (task_dir/'tests/test_patch.patch').read_bytes()
    with instance(profile, revision=expected.get('revision') or None) as cid:
        rc, head = run(cid, ['git','rev-parse','HEAD'])
        profile.revision = head.strip()
        rc, status = run(cid, ['git','status','--porcelain','--untracked-files=no'])
        if status.strip(): raise Failed('Image checkout is not clean at its revision')
        for t in profile.public_tests:
            if run(cid, ['test','-f',t])[0]: raise Failed(f'Public test {t} is missing from the checkout')
        for t in profile.hidden_tests:
            if not run(cid, ['test','-e',t])[0]: raise Failed(f'Hidden test {t} already exists in the checkout')

        rc, raw = check_diagnostics(cid, profile, 'baseline')
        if expected.get('baseline') is not None and raw != expected['baseline']:
            raise Failed('Unexpected baseline diagnostics: '+raw[:500])
        profile.baseline = raw
        result['baseline_lines'] = len(raw.splitlines())

        path, content, marker = profile.control
        run(cid, ['sh','-c','cat > "$0"', path], stdin=content.encode())
        rc, out = check_diagnostics(cid, profile, 'negative control')
        nrc, new = delta(rc, out, raw)
        if not nrc or marker not in new or Path(path).name not in new:
            raise Failed(f'Negative control did not surface: expected {marker} in {path}, got {new[:300]!r}')
        run(cid, ['rm','-f',path])
        rc, out = check_diagnostics(cid, profile, 'negative control repair')
        if out != raw: raise Failed('Check output did not return to baseline after removing the control')
        result['negative_control'] = new.strip()

        result['public_unchanged'] = run_tests(cid, profile, profile.public_tests, 'unchanged')

        if run(cid, ['git','apply','-'], stdin=gold)[0]: raise Failed('Reference patch does not apply')
        rc, out = check_diagnostics(cid, profile, 'reference, original tests')
        original_new = delta(rc, out, raw)[1]
        result['public_reference_original'] = run_tests(cid, profile, profile.public_tests, 'reference, original tests')

        if run(cid, ['git','apply','-'], stdin=tests)[0]: raise Failed('Grading test patch does not apply over the reference')
        rc, out = check_diagnostics(cid, profile, 'reference, updated tests')
        updated_new = delta(rc, out, raw)[1]
        result['public_reference_updated'] = run_tests(cid, profile, profile.public_tests, 'reference, updated tests')
        result['memory_peak_mib'] = memory_peak_mib(cid)

    obsolete, other, remaining = classify(original_new, updated_new, profile.public_tests)
    runtime_obsolete = sorted(set(result['public_reference_original']['failing_files']) - set(result['public_reference_updated']['failing_files']))
    result['reference_original_diagnostics'] = original_new
    result['reference_updated_diagnostics'] = updated_new
    result['obsolete_test_diagnostics'] = obsolete
    result['obsolete_test_files_runtime'] = runtime_obsolete
    if other: raise Failed('Reference diagnostics outside the replaced tests changed with the test patch: '+'; '.join(other)[:500])
    if remaining: raise Failed('Reference solution fails the project check with the updated tests: '+'; '.join(remaining)[:500])
    require_passing_update(result['public_reference_updated'])
    return result

def memory_peak_mib(cid):
    """The development container's cgroup memory peak so far, in MiB, or None if unreadable (mt#5466). It covers
    every check and test run above, so it is the measurement DEV_MEMORY_MB follows. Evidence only: never a gate."""
    rc, out = run(cid, ['cat', '/sys/fs/cgroup/memory.peak'], timeout=20)
    return round(int(out.strip())/1048576) if not rc and out.strip().isdigit() else None

def require_passing_update(updated):
    """The reference with the updated tests must exit 0 (mt#5461: unchanged). The message only diagnoses the case
    where obsolete snapshots were the sole cause, so the evidence for any later exception is kept."""
    if not updated['exit']: return
    parts = [', '.join(updated['failing_files'])] if updated['failing_files'] else []
    if updated.get('obsolete_snapshots'): parts.append(f'(only cause: {updated["obsolete_snapshots"]} obsolete snapshot(s))')
    raise Failed('Reference solution fails public tests after the grading patch: '+' '.join(parts))

def controls_config(profile:Profile, path:Path):
    env = {'type':'docker'}
    if profile.compose: env['extra_docker_compose'] = [host(c) for c in profile.compose]
    cfg = dict(schema_version=2, n_samples=1, n_concurrent_trials=2, agents=[{'name':'nop'},{'name':'oracle'}],
               environment=env, tasks=[{'path':str(profile.path.relative_to(ROOT)) if profile.path.is_relative_to(ROOT) else str(profile.path)}])
    path.write_text(json.dumps(cfg, indent=2)+'\n')   # JSON is valid YAML
    return path

def graded_tests(task_dir:Path):
    """The tests the task's verifier grades (fail_to_pass + pass_to_pass), or None if it lists none."""
    cfg = task_dir/'tests/config.json'
    if not cfg.is_file(): return None
    data = json.loads(cfg.read_text())
    names = []
    for key in ('fail_to_pass', 'pass_to_pass'):
        v = data.get(key) or []
        if isinstance(v, str):   # upstream stores these as JSON or as a Python list literal
            try: v = json.loads(v)
            except ValueError:
                try: v = ast.literal_eval(v)
                except (ValueError, SyntaxError): raise Failed(f'Unreadable {key} in tests/config.json')
        if not isinstance(v, list) or not all(isinstance(n, str) for n in v): raise Failed(f'Unreadable {key} in tests/config.json')
        names += v
    return frozenset(names) or None

def verify_controls(job:Path, graded=None):
    """Independent-verifier controls: nop scores 0, oracle 1, both with real test runs.

    Both trials must execute the same test set, and every test the oracle's verifier ran must pass; a skip is
    not a pass. With GRADED (the task's own graded set) every graded test must also be among those passes.
    skip_diagnosis() only explains a rejection caused by ungraded tests skipped on both trials (mt#5461:
    element-web 772df302 has one); it never accepts the task."""
    res = json.loads((job/'result.json').read_text())
    if res.get('finished_at') is None: raise Failed('Harbor controls did not finish')
    stats = res.get('stats', {})
    if stats.get('n_errored_trials') != 0 or stats.get('n_completed_trials') != 2: raise Failed(f'Harbor controls errored: {stats.get("n_errored_trials")} errored, {stats.get("n_completed_trials")} completed')
    seen, names, statuses = {}, {}, {}
    for trial in sorted(job.glob('*/config.json')):
        d = trial.parent
        agent = json.loads(trial.read_text())['agent']['name']
        tr = json.loads((d/'result.json').read_text())
        if tr.get('exception_info') is not None: raise Failed(f'{agent} trial raised: {str(tr["exception_info"])[:200]}')
        out = d/'verifier/output.json'
        if not out.is_file(): raise Failed(f'Verifier crashed for {agent}: no output.json')
        verdict = json.loads(out.read_text()).get('tests') or []
        if not verdict: raise Failed(f'Verifier executed no tests for {agent}')
        reward = (d/'verifier/reward.txt').read_text().strip()
        names[agent] = sorted(t['name'] for t in verdict)
        seen[agent] = dict(reward=reward, executed=len(verdict), passed=sum(t['status']=='PASSED' for t in verdict))
        statuses[agent] = {t['name']: t['status'] for t in verdict}
    if sorted(seen) != ['nop','oracle']: raise Failed(f'Expected nop and oracle trials, found {sorted(seen)}')
    if seen['nop']['reward'] != '0': raise Failed('Unchanged checkout scored '+seen['nop']['reward'])
    if seen['oracle']['reward'] != '1': raise Failed('Reference solution scored '+seen['oracle']['reward'])
    if names['nop'] != names['oracle']: raise Failed('nop and oracle executed different test sets')
    if seen['oracle']['passed'] != seen['oracle']['executed']:
        raise Failed('Reference solution failed verifier tests'+skip_diagnosis(statuses, graded))
    if graded is not None and any(statuses['oracle'].get(n) != 'PASSED' for n in graded):
        raise Failed('Reference solution did not pass every graded test')
    return seen

def skip_diagnosis(statuses, graded):
    """' (only cause: ...)' when every test the reference did not pass was skipped on both trials and is outside
    GRADED, else ''. Diagnosis only: the task is still rejected (mt#5461)."""
    missed = {n: s for n, s in statuses['oracle'].items() if s != 'PASSED'}
    if graded is None or not missed or any(s != 'SKIPPED' or n in graded or statuses['nop'].get(n) != 'SKIPPED' for n, s in missed.items()):
        return ''
    return f' (only cause: {len(missed)} test(s) skipped on both trials, outside the graded set)'

def harbor_env():
    """A clean environment for `harbor run`. MINSKY_EVALS_ROOT is the directory the
    allocator overlay (pilot/allocator/compose.yaml) mounts its library from (mt#5432)."""
    env = {k:v for k,v in os.environ.items() if k in ('HOME','PATH','USER','LOGNAME','TMPDIR')}
    env.update(DO_NOT_TRACK='1', HARBOR_DISABLE_TELEMETRY='1', UV_NO_PROGRESS='1', NO_COLOR='1', MINSKY_EVALS_ROOT=str(ROOT))
    return env

CONTROL_TRIALS = 2   # nop and oracle, run at once: controls_config's n_concurrent_trials

def controls_reservation(profile:Profile, job:str, **reserve):
    """Docker memory for the controls job (mt#5469): its two trials' task containers at Harbor's limit.

    Harbor creates those containers outside the admission lock, so the job reserves them first, beside
    whatever else this Docker daemon runs; they use no provider session. A reservation that does not fit
    raises capacity.CapacityError at once: preflight records the task as deferred and the caller retries."""
    from agent.profile import task_memory_mb
    mb = CONTROL_TRIALS * capacity.trial_demand(0, task_memory_mb(profile.task))
    return capacity.reserve(capacity.fixed(mb), 'preflight', job, job_dir=ROOT/'jobs'/job, **reserve)

def run_controls(profile:Profile, run=sp.run, lock=None):
    """`run` launches Harbor; tests pass a recorder to observe the environment it gets, and `lock` a
    stand-in for the reservation (controls_reservation) the Harbor job runs under."""
    stamp = datetime.datetime.now(datetime.UTC).strftime('%Y%m%dT%H%M%SZ')
    job = f'preflight-{profile.repository}-{hashlib.sha256(profile.task.encode()).hexdigest()[:8]}-{stamp}'
    (ROOT/'jobs').mkdir(exist_ok=True)
    cfg = controls_config(profile, ROOT/'jobs'/f'{job}.yaml')   # holds machine paths; jobs/ is not committed
    with (lock or (lambda: controls_reservation(profile, job)))() as reservation:
        # Harbor inherits the reservation's locks, so an orphaned controls job keeps its memory reserved.
        fds = capacity.inherited_fds(reservation) if isinstance(reservation, capacity.Reservation) else ()
        p = run(['uv','run','--locked','harbor','run','-c',str(cfg),'--job-name',job], cwd=ROOT, env=harbor_env(), stdout=sp.PIPE, stderr=sp.STDOUT, timeout=7200,
                **({'pass_fds': fds} if fds else {}))
    if isinstance(reservation, capacity.Reservation):   # beside the job, in uncommitted jobs/, never in the record
        capacity.write_record(ROOT/'jobs'/f'{job}.capacity.json', reservation, harbor_exit=p.returncode)
    (ROOT/'jobs'/f'{job}.log').write_bytes(p.stdout)
    jobdir = ROOT/'jobs'/job
    if not (jobdir/'result.json').is_file(): raise Failed(f'Harbor produced no result (exit {p.returncode})')
    return dict(job=str(jobdir.relative_to(ROOT)), **verify_controls(jobdir, graded_tests(profile.path)))

def portable(text):
    """Replace this machine's paths in a record with ones relative to evals/ or ~, so committed records stay portable."""
    root, home = str(ROOT), str(Path.home())
    return text.replace(root+'/', '').replace(root, '.').replace(home, '~')

def preflight(task, skip_controls=False):
    task = Path(task).name
    record = dict(task=task, status='rejected', reasons=[], checked_at=datetime.datetime.now(datetime.UTC).isoformat(timespec='seconds'), suite_commit=SUITE_COMMIT)
    previous = {}
    if record_path(task).is_file():
        prev = json.loads(record_path(task).read_text())
        if prev.get('status') == 'supported': previous = dict(revision=prev.get('revision'), baseline=prev.get('baseline'))
    try:
        record['hashed_files'] = verify_hashes(task)
        profile = resolve(task)
        if previous.get('baseline') is None and profile.repository=='element-web' and (DEV/'known.txt').is_file() and task.startswith('instance_element-hq__element-web-ecfd1736'):
            previous['baseline'] = (DEV/'known.txt').read_text()   # recorded before profiles existed
        if sp.run(['docker','image','inspect',profile.image], stdout=sp.DEVNULL, stderr=sp.DEVNULL).returncode:
            raise Unsupported(f'Image is not pulled: docker pull --platform linux/amd64 {profile.image}')
        record['checks'] = {}
        container_checks(profile, previous, record['checks'])
        if not skip_controls: record['controls'] = run_controls(profile)
        record['flags'] = (['obsolete-test'] if record['checks']['obsolete_test_diagnostics'] or record['checks']['obsolete_test_files_runtime'] else [])
        record.update(asdict(profile))
        record['status'] = 'supported' if not skip_controls else 'unverified'
        if skip_controls: record['reasons'] = ['Harbor controls skipped']
    except capacity.CapacityError as exc:
        # The host was busy (a launcher from before mt#5469 holding it, or no memory for the development
        # container or the controls beside what other launchers reserved). That says
        # nothing about the task, so an existing record is left as it was and a new one says deferred.
        record['status'] = 'deferred'
        record['reasons'] = [f'Docker host busy, retry later: {exc}'[:500]]
        if record_path(task).is_file(): return json.loads(portable(json.dumps(record)))
    except (Unsupported, Failed, RuntimeError, sp.SubprocessError) as exc:
        record['reasons'] = [str(exc) if isinstance(exc,(Unsupported,Failed)) else f'{type(exc).__name__}: {exc}']
        if 'profile' in locals(): record.update({k:v for k,v in asdict(profile).items() if k not in record})
        record['status'] = 'rejected'
    RECORDS.mkdir(parents=True, exist_ok=True)
    text = portable(json.dumps(record, indent=2)+'\n')
    record_path(task).write_text(text)
    return json.loads(text)

def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    ap.add_argument('--skip-controls', action='store_true', help='Skip Harbor nop/oracle (record stays "unverified")')
    ap.add_argument('tasks', nargs='+')
    a = ap.parse_args(argv)
    bad = 0
    for task in a.tasks:
        r = preflight(task, a.skip_controls)
        flags = (' flags='+','.join(r.get('flags', []))) if r.get('flags') else ''
        print(f'{r["task"][:60]}: {r["status"]}{flags}' + (' — '+'; '.join(r['reasons']) if r['reasons'] else ''), flush=True)
        bad += r['status'] != 'supported'
    return 1 if bad else 0

if __name__ == '__main__':
    sys.exit(main())
