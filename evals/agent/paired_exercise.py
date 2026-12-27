#!/usr/bin/env python3
"""Offline synthetic exercise of the paired controller on one pinned FeatureBench case (mt#5652).

    python3 -m agent.paired_exercise \\
        --evidence <private copy of mt5546> --v2 <v2 operator dir> --runs <lock directory> --out <new private dir> --task F1 \\
        --owner <uuid> --run-id <32 hex> --supervisor-fd <inherited socket>

A case whose container images are not reviewed yet (paired_client/settings.json) is refused before any lock or Docker
call. `--controls-only` still runs its grading controls: it starts no client and says so in the evidence.

Needs the mt#5653 grader modules (blind_*.py, blind_replay.py) importable as `agent.*`. No model, no network
beyond what the pinned loader already cached, no scoring. Both study locks are taken once and held for the whole
run (the controller's own run_entry never re-locks). Under them it: loads the digest-pinned image, derives
expectations from two reference runs, verifies the grader on reference/unchanged/defective controls, pins the staged
and baseline trees, then runs four matched scripted native probes (stock and minsky, claude and codex), each in the
reviewed containers with the client as a worker user, through `run_entry` with the real offline grader, checking
that the grader's argument surface carries no arm/provider/model.
"""
import argparse, contextlib, functools, json, os, secrets, subprocess, sys, tempfile, time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

import agent
from agent import paired_image as images
from agent.paired_supervisor import Gate, Refused

# Until the mt#5653 grader modules are in this tree, PAIRED_GRADER_DIR names a read-only copy of them.
for _extra in filter(None, os.environ.get('PAIRED_GRADER_DIR', '').split(os.pathsep)):
    agent.__path__.append(_extra)

from agent import (blind_grader as bg, blind_handoff as bh, blind_replay as brp, blind_runner as br,
                   paired_client, paired_client_settings, paired_controller as pc, paired_featurebench as fb,
                   paired_runner as pr)

PROBES = (('claude', 'claude-haiku-5-5'), ('codex', 'gpt-6-luna'))
ARMS = ('stock', 'minsky')
SUFFIX_MARK = '\nEdit the source files.'


STUDY_OPENER = functools.partial(fb.open_case, exact_prompt=True)  # frozen task bytes, no appended guidance
# F6's deletion control removes the first source file, so pytest cannot start and no report exists: the grader
# rightly holds it. The joined control for F6 is the complete wrong submission `semantic`; the deletion stays as a
# separate negative control that must seal `hold` with an evidence reason.
JOIN_VARIANT = dict(brp.VARIANT, F6='semantic')
NEGATIVE_VARIANT = dict(F6='deletion')

def code_revision():
    """(commit, tree hash of evals/) of the code being exercised. Refuses uncommitted or untracked changes under
    evals/, so recorded evidence always names code that exists in history. The tree hash stays valid across a
    later merge from main that leaves evals/ untouched."""
    root = Path(__file__).resolve().parents[2]

    def git(*a):
        return subprocess.run(['git', *a], cwd=root, capture_output=True, text=True, check=True,
                              timeout=60).stdout.strip()
    if git('status', '--porcelain', '--untracked-files=all', '--', 'evals'):
        raise RuntimeError('evals/ has uncommitted or untracked changes; commit before exercising')
    return dict(commit=git('rev-parse', 'HEAD'), evalsTree=git('rev-parse', 'HEAD:evals'))


def preflight(image, descriptor, base_archive, inspect=None):
    """Refuse a stale grader API, wrong archive bytes or an image that is not the loader-attested one BEFORE any
    control input is prepared or executed. The grader repeats these checks at construction and per job."""
    pr.require_grader_contract(br.Grader)
    br.verify_base_archive(base_archive, descriptor)
    br.verify_image_binding(image['id'], brp.attestation_from_loader(image), descriptor,
                            inspect or br.inspect_image_id)


def make_grader(image, spec, desc_bytes, exp, tree, secret, task, base_archive):
    """The grader per its CURRENT contract: loader attestation plus the verified public archive bytes."""
    pr.require_grader_contract(br.Grader)
    return br.Grader(task=task, image=image['id'], image_attestation=brp.attestation_from_loader(image), spec=spec,
                     descriptor_bytes=desc_bytes, expectations=exp, tree=tree, secret=secret,
                     base_archive=base_archive)


def client_pins(plan, task):
    """The reviewed container digests for this case's record, or a stop with the reason, before anything has started."""
    try:
        return paired_client_settings.for_plan(plan, task)
    except paired_client.Invalid as exc:
        raise SystemExit(f'{exc}. To run its grading controls without a client, add --controls-only.') from None


def measure_case(manifest, case_id, root):
    """(tree digest of the launched public workspace, prompt) from a freshly opened case; closed again after."""
    with STUDY_OPENER(manifest=manifest, case_id=case_id, root=root) as case:
        return pr.tree_oid(Path(case.workspace)), case.prompt


def controls(image, spec, descriptor, desc_bytes, secret, out, task, variant, tree_pin, base_archive,
             inspect=None, prepare=None, execute=None, *, check, grader_factory=make_grader):
    """Independent control verification: reference passes, unchanged and one defect fail, sealed before join."""
    preflight(image, descriptor, base_archive, inspect)
    prepare, execute = prepare or brp.prepare_controls, execute or br.execute
    check('prepare')
    prepared = prepare(image['id'], spec, variant)
    runs = []
    for i in range(2):
        check('reference')
        run = execute(image['id'], spec, descriptor, prepared['reference'], secret, secrets.token_hex(16))
        m = run['markers']
        if (m['TREE'], m['APPLY_RC'], m['CANONICAL_RC'], m['GOLD_TESTS_RC'], run['reasons']) != (
                prepared['tree'], '0', '0', '0', []):
            raise RuntimeError(f'reference control {i} is not clean')
        runs.append(dict(runId=f'control-{i}', **run['observed']))
    exp = bg.resolve_expectations(descriptor, runs)
    if exp['hold']:
        return prepared, exp, dict(expectationHold=exp['hold'])
    grader = grader_factory(image, spec, desc_bytes, exp, prepared['tree'], secret, task, base_archive)
    negative = negative_control(image, spec, descriptor, desc_bytes, exp, prepared['tree'], secret, out, task,
                                base_archive, NEGATIVE_VARIANT.get(task), prepare, check=check)
    patches = dict(reference=prepared['reference'], unchanged=b'', defective=prepared['defective'])
    jobs, sealed, labels = bh.shuffled_jobs(list(patches)), [], {}
    store = dict(grader=[str(out / 'grader-scratch')], worker=[str(out / 'worker-scratch')])
    for j in jobs:
        labels[j['blindId']] = j['item'] if j['item'] != 'defective' else f'defective:{variant}'
        patch = patches[j['item']]
        handoff = dict(version=1, blindId=j['blindId'], task=task, baseSha256=descriptor['baseArchiveSha256'],
                       graderSha256=bh.sha256(desc_bytes), patchSha256=bh.sha256(patch), treeOid=prepared['tree'])
        check('control_grade')
        sealed.append(grader.grade_candidate(handoff, patch, retirement=dict(blindId=j['blindId'], workerRetired=True),
                                             grader_writable=store['grader'], worker_writable=store['worker'])['sealed'])
    commitment = grader.commit()
    join = bg.join(sealed, labels, commitment, [j['blindId'] for j in jobs])
    return prepared, exp, dict(join=join, commitment=commitment, treePinMatches=prepared['tree'] == tree_pin,
                               patchFeatures={k: bh.patch_features(v) for k, v in patches.items()},
                               verdicts={labels[s['blindId']]: s['verdict'].get('verdict') for s in sealed},
                               sealedVerdicts={labels[s['blindId']]: s['verdict'] for s in sealed},
                               negativeControl=negative,
                               wholeSubmission=whole_submission_controls(image, spec, descriptor, desc_bytes, exp,
                                                                         prepared['tree'], secret, out, task, base_archive,
                                                                         prepared['reference'], check=check))


def grade_alone(image, spec, descriptor, desc_bytes, exp, tree, secret, out, task, base_archive, candidate, *, check):
    """One candidate's verdict from its own grader instance, so it never enters the three-tree join or commitment."""
    grader = make_grader(image, spec, desc_bytes, exp, tree, secret, task, base_archive)
    blind = secrets.token_hex(16)
    handoff = dict(version=1, blindId=blind, task=task, baseSha256=descriptor['baseArchiveSha256'],
                   graderSha256=bh.sha256(desc_bytes), patchSha256=bh.sha256(candidate), treeOid=tree)
    check('control_grade')
    return grader.grade_candidate(handoff, candidate, retirement=dict(blindId=blind, workerRetired=True),
                                  grader_writable=[str(out / 'grader-scratch')],
                                  worker_writable=[str(out / 'worker-scratch')])['sealed']['verdict']


def whole_submission_controls(image, spec, descriptor, desc_bytes, exp, tree, secret, out, task, base_archive, reference, *, check, builder=None):
    """Controller-made candidates: the reference with extra and protected changes must pass, and unchanged code with the
    same changes must fail on the tests. Both must list exactly the protected files as left out."""
    result = {}
    check('prepare')
    jobs = (builder or brp.whole_submissions)(base_archive, spec['tests'], reference)
    for label, (candidate, wanted, left) in jobs.items():
        verdict = grade_alone(image, spec, descriptor, desc_bytes, exp, tree, secret, out, task, base_archive, candidate, check=check)
        shape = {'patch-did-not-apply', 'patch-not-canonical', 'tests-differ-from-gold'} & set(verdict.get('reasons') or [])
        ok = (verdict.get('verdict') == wanted and not shape
              and (verdict.get('submission') or {}).get('leftOut') == left)
        result[label] = dict(verdict, ok=ok)
    return result


def negative_control(image, spec, descriptor, desc_bytes, exp, tree, secret, out, task, base_archive, variant,
                     prepare=None, *, check):
    """A candidate that must seal `hold` with an evidence reason, graded by its own grader instance so it never
    enters the three-tree join or its commitment. None when the task has no such control."""
    if not variant:
        return None
    check('prepare')
    candidate = (prepare or brp.prepare_controls)(image['id'], spec, variant)['defective']
    verdict = grade_alone(image, spec, descriptor, desc_bytes, exp, tree, secret, out, task, base_archive, candidate, check=check)
    reasons = verdict.get('reasons') or []
    ok = verdict.get('verdict') == 'hold' and any(str(r).startswith('evidence:') for r in reasons)
    return dict(variant=variant, verdict=verdict.get('verdict'), reasons=reasons, expectedHold=ok)


@dataclass(frozen=True)
class ExerciseDependencies:
    supervisor: Callable = Gate
    revision: Callable = code_revision
    loader: Callable = brp.supervised_mt5546
    spec_for: Callable = brp.spec_for
    locks: Callable = pr.study_locks
    measure: Callable = measure_case
    controls: Callable = controls
    grader: Callable = make_grader
    client: Callable = paired_client._run_client
    native_process: Callable = paired_client.process
    run_entry: Callable = pr.run_entry


def probes(image, spec, descriptor, desc_bytes, exp, prepared, secret, args, manifest, case_id, record, out, base_archive,
           dependencies, gate, receipt):
    grader = dependencies.grader(image, spec, desc_bytes, exp, prepared['tree'], secret, args.task, base_archive)
    entries = []
    for provider, model in PROBES:
        for arm in ARMS:
            entries.append(dict(blindId=secrets.token_hex(16), task=args.task, arm=arm, provider=provider,
                                modelCandidate=model, effort='low'))
    secrets.SystemRandom().shuffle(entries)
    forbidden = sorted({e['arm'] for e in entries} | {e['provider'] for e in entries}
                       | {e['modelCandidate'] for e in entries} | {'"effort"', 'modelCandidate', 'operator'})
    surface = pr.Surface(grader, forbidden)
    frozen_sha = bh.sha256(pr.frozen_prompt(record, args.runs))

    argv_prompts = {}

    def checked_grade(*args, **kwargs):
        gate.check('grade')
        return surface(*args, **kwargs)

    def checked_client(blind_id, **kwargs):
        """Reject a completed client whose actual native prompt differs from the frozen bytes, before grading."""
        @contextlib.contextmanager
        def record(command, *args, **options):
            gate.consume('native')
            prompt = command[-1].encode()
            argv_prompts[blind_id] = dict(
                sha256=bh.sha256(prompt), length=len(prompt), afterSeparator=command[-2] == '--')
            with dependencies.native_process(command, *args, **options) as running:
                yield running

        gate.check('client')
        result = dependencies.client(record, before_native=functools.partial(gate.check, 'native'),
                                     on_trial=receipt.trial, **kwargs)
        if result.get('status') == 'completed' and argv_prompts.get(blind_id, {}).get('sha256') != frozen_sha:
            return dict(result, status='invalid', reason='native task argument differs from the frozen bytes')
        return result

    digests = {args.task: dict(baseSha256=descriptor['baseArchiveSha256'], graderSha256=bh.sha256(desc_bytes))}
    workroot = out / 'worker'
    workroot.mkdir(mode=0o700, exist_ok=True)
    outcomes = {}
    with paired_client.container(record):
        for e in entries:
            gate.check('arm')
            blind_id = e['blindId']
            outcomes[blind_id] = dependencies.run_entry(
                e, manifest=manifest, case_ids={args.task: case_id}, digests=digests, workroot=workroot,
                opener=STUDY_OPENER, client=functools.partial(checked_client, blind_id), submission=pr.real_submission,
                grader=checked_grade, grader_writable=[str(out / 'grader-scratch')], records={args.task: record},
                public_root=Path(args.runs), env=dict(PATH=os.environ.get('PATH', '')),
                client_extra=dict(exact_task=True))
            gate.ensure()  # run_entry reports a refused client or grade as an invalid entry
            receipt.require_retired()
    commitment = grader.commit()
    seals = {b: o['sealed'] for b, o in outcomes.items() if 'sealed' in o}
    assert commitment == bg.commit_seals(list(seals.values())) or len(seals) != len(entries)
    own = pr.seal_commitment(seals)
    pair_of = {p: i for i, (p, _) in enumerate(PROBES)}
    scored, invalid = pr.join_pairs([dict(e, pair=pair_of[e['provider']]) for e in entries], outcomes, seals, own)
    return dict(entries=[{k: e[k] for k in ('blindId', 'arm', 'provider', 'modelCandidate')} for e in entries],
                outcomes={b: {k: v for k, v in o.items() if k != 'sealed'} | (
                    dict(verdict=o['sealed']['verdict'].get('verdict'), digest=o['sealed']['digest'])
                    if 'sealed' in o else {}) for b, o in outcomes.items()},
                graderCommitment=commitment, controllerCommitment=own, scored=scored, invalid=invalid,
                argvPrompts=argv_prompts, surface=surface.seen, leaks=sorted({w for s in surface.seen for w in s['leaks']}))


def exercise_loaded(image, spec, descriptor, desc_bytes, frozen, meta, pins, args, case_manifest, out, ev,
                    dependencies, gate, receipt):
    task = args.task
    secret = secrets.token_bytes(32)
    done = False
    gate.check('measure')
    staged, prompt = dependencies.measure(case_manifest, meta['id'], Path(tempfile.mkdtemp(dir=out, prefix='m1-')))
    gate.check('measure')
    staged2, _ = dependencies.measure(case_manifest, meta['id'], Path(tempfile.mkdtemp(dir=out, prefix='m2-')))
    if staged != staged2:
        raise RuntimeError('launched workspace tree is not deterministic')
    base_archive = pr.load_base_archive(frozen, args.runs, descriptor)
    pub = pr.frozen_prompt(frozen, args.runs).decode()
    ev['prompt'] = dict(frozenSha256=bh.sha256(pub.encode()), launchedSha256=bh.sha256(prompt.encode()),
                        startsWithFrozen=prompt.startswith(pub),
                        appended=prompt[len(pub):] if prompt.startswith(pub) else None)
    if prompt != pub:
        raise RuntimeError('launched prompt differs from the frozen task bytes')
    prepared, exp, ev['controls'] = dependencies.controls(
        image, spec, descriptor, desc_bytes, secret, out, task, JOIN_VARIANT[task], meta['tree'], base_archive,
        check=gate.check)
    ev['baselineTree'], ev['stagedTree'] = prepared['tree'], staged
    if prepared['tree'] != meta['tree']:  # the frozen pin is authoritative; never adopt the observed tree
        raise RuntimeError('observed baseline tree differs from the frozen pin')
    negative = ev['controls'].get('negativeControl')
    if negative is not None and not negative['expectedHold']:
        raise RuntimeError('negative control did not seal hold with an evidence reason')
    if not all(c['ok'] for c in ev['controls'].get('wholeSubmission', {}).values()):
        raise RuntimeError('a controller-made candidate was not graded as expected')
    graded = not ev['controls'].get('expectationHold') and ev['controls']['join']['ok']
    if graded and args.controls_only:
        done = True
    elif graded:
        record = dict(frozen, **pins, stagedTreeDigest=staged, baselineTreeOid=meta['tree'], ready=True)
        ev['probes'] = probes(image, spec, descriptor, desc_bytes, exp, prepared, secret, args,
                              case_manifest, meta['id'], record, out, base_archive, dependencies, gate, receipt)
        seen = ev['probes']['argvPrompts']
        ev['probes']['argvExact'] = {b: seen.get(b, {}).get('sha256') == ev['prompt']['frozenSha256']
                                     for b in ev['probes']['outcomes']}
        done = (all(o.get('status') == 'completed' for o in ev['probes']['outcomes'].values())
                and not ev['probes']['leaks'] and all(ev['probes']['argvExact'].values())
                and not ev['probes']['invalid']
                and len(ev['probes']['scored']) == len(PROBES))  # a valid blind join of every pair
    return done


def journal_event(stream, record):
    stream.write(json.dumps(record, sort_keys=True, separators=(',', ':')) + '\n')
    stream.flush()
    os.fsync(stream.fileno())


def main(argv=None, *, dependencies=None):
    ap = argparse.ArgumentParser()
    ap.add_argument('--evidence', required=True)
    ap.add_argument('--v2', required=True)
    ap.add_argument('--runs', required=True, help='parent of the mt5546 evidence tree (also holds the study locks)')
    ap.add_argument('--out', required=True)
    ap.add_argument('--task', default='F1', choices=sorted(brp.RANKS))
    ap.add_argument('--lock-wait', type=int, default=900)
    ap.add_argument('--supervisor-fd', type=int)
    ap.add_argument('--owner')
    ap.add_argument('--run-id')
    ap.add_argument('--keep-image', action='store_true')
    ap.add_argument('--controls-only', action='store_true', help='check the grader on this case and start no client')
    args = ap.parse_args(argv)
    args.runs = str(Path(args.runs).resolve())
    evidence, v2, out = Path(args.evidence).resolve(), Path(args.v2).resolve(), Path(args.out).absolute()
    task, rank = args.task, brp.RANKS[args.task]
    manifest = json.loads((v2 / 'manifest.json').read_text())
    pins = None if args.controls_only else client_pins(manifest, task)
    if dependencies is None:
        dependencies = ExerciseDependencies()
    out.mkdir(mode=0o700, parents=True, exist_ok=False)
    meta = next(t for t in manifest['tasks'] if t['key'] == task)
    desc_bytes = (v2 / 'offline-prep/grader' / f'{task}.json').read_bytes()
    descriptor = json.loads(desc_bytes)
    frozen = json.loads((v2 / 'offline-prep/controller' / f'{task}.json').read_text())
    fd = args.supervisor_fd
    if fd is not None and 3 <= fd < 2**31:
        try:
            os.set_inheritable(fd, False)  # before git or study locks can launch or reuse a descriptor
        except OSError:
            fd = None
    revision = dependencies.revision()
    ev = dict(task=task, revision=revision, started=time.ctime(), descriptorSha256=bh.sha256(desc_bytes),
              pinnedTree=meta['tree'], scope='controls only' if args.controls_only else 'controls and clients',
              clientImages=pins)
    binding = images.digest([manifest, frozen, ev['descriptorSha256'], pins, ev['scope']])
    done = False
    receipt = gate = None
    with dependencies.locks(args.runs, wait_s=args.lock_wait), contextlib.ExitStack() as stack:
        try:
            gate = stack.enter_context(dependencies.supervisor(
                fd, owner=args.owner, run=args.run_id, task=task, commit=revision['commit'],
                tree=revision['evalsTree'], pins=binding))
            ev['supervision'] = dict(run=args.run_id, owner=args.owner, pins=binding)
            gate.check('preflight')
            journal = stack.enter_context((out / 'ownership.jsonl').open('x', encoding='ascii'))
            journal_event(journal, dict(state='bound', task=task, revision=revision, **ev['supervision']))
            mt = dependencies.loader(str(evidence))  # chdirs into the private copy
            spec = dependencies.spec_for(evidence, rank)  # needs the copy's bin/ on sys.path
            receipt = images.Receipt(mt['snapshot'], mt['cleanup'], gate, functools.partial(journal_event, journal))
            image = mt['load'](rank, receipt=receipt, reviewed=descriptor['graderImage'])
            receipt.loaded(image)
            ev['imageId'] = image['id']
            done = exercise_loaded(image, spec, descriptor, desc_bytes, frozen, meta, pins, args,
                                   evidence / 'manifest.json', out, ev, dependencies, gate, receipt)
        except Refused as exc:
            ev['admission'] = exc.status
        except Exception as exc:
            ev['error'] = type(exc).__name__  # raw exceptions can contain private input or loader output
        finally:
            recovery = dict(state='not_started')
            if receipt is not None:
                try:
                    recovery = receipt.finish(done and not args.keep_image and not args.controls_only)
                except Exception:
                    recovery = dict(state='manual')  # even the ownership journal could be unavailable
            ev['recovery'] = recovery
            ev['teardown'] = dict(ok=recovery['state'] == 'retired', layersPurged=False)
            if gate is not None:
                ev['checks'] = gate.events
                try:
                    gate.ensure()
                except Refused as exc:
                    ev['admission'] = exc.status
            ev.setdefault('admission', 'accepted' if done else 'incomplete')
            done = done and ev['admission'] == 'accepted' and ev['teardown']['ok']
            if ev['admission'] in ('missing', 'invalid', 'stale', 'cancelled', 'denied') or not ev['teardown']['ok']:
                ev.get('probes', {}).pop('scored', None)
            ev['finished'] = time.ctime()
            with (out / 'evidence.json').open('x', encoding='utf-8') as record:
                json.dump(ev, record, indent=1, default=lambda b: b.decode('utf-8', 'replace'))
    return 0 if done else 1


if __name__ == '__main__':
    sys.exit(main())
