"""The run manifest: what every session of one counted run must share, and the check against it.

One commit for both arms and every session, both always-loaded texts and the listed name of the short one,
the scoped rules, one client by its absolute path and version, the full model name, the effort level,
whether the hooks run, the hook entries left out, the turn limit, and the scorer and the runner.

From `evals/`, in a clean checkout:

  python3.13 -B -m agent.comparison.pins --short-source FILE [--text NAME] --client /ABSOLUTE/PATH --model FULL-NAME \
      --effort LEVEL [--no-hooks] [--max-turns N] [--codex] --out pins.json

With `--codex` the client is Codex and the run is one of Codex sessions: the manifest says so in `client.kind`,
and run.py and batch.py go by it. A manifest without that entry is a Claude run's.

`run.py --pins pins.json` checks the manifest before each session (a difference starts no model) and after
it (a difference makes the record not valid). Every record carries the SHA-256 of the manifest file as
`pins_sha256`; `count.py --manifest pins.json` refuses a record with another one. A change to anything in
the manifest gives another hash, so the counted run starts over.
"""
import argparse, hashlib, json, subprocess as sp, sys, tempfile
from pathlib import Path

from agent import client
from agent.comparison import arms, codex_live, score, situations

HERE = Path(__file__).resolve().parent
# The files that make up the runner; `runner_sha256` is run.py's, as rescore.py writes it.
RUNNER_FILES = ('run.py', 'arms.py', 'pins.py', 'score.py', 'cost.ts', 'situations.py', 'scorers.py', 'closing_question.ts',
                'examples.py', 'batch.py', 'pairs.py', 'transcript.py', 'behaviours.json', 'readings.py',
                'retry_check.py', 'failed_check.py', 'asked_check.py', 'repair_check.py', 'asked_files.py',
                'second_message.py')
# What a Codex session runs besides.
CODEX_FILES = ('codex_live.py', 'codex_events.py', 'codex_hook.py')
# `scripts/cli-entry.ts` runs this build of the shim in place of the commit's source when it exists.
SHIM_BUNDLE = 'dist/mcp-shim.js'


def sha256_file(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def kind_of(manifest):
    """The client a run is of: `claude`, or what its manifest says."""
    return manifest.get('client', {}).get('kind', 'claude')


def client_version(path, kind='claude'):
    """What the client at the absolute PATH answers to `--version`, with the number first."""
    client.invalid(path and Path(path).is_absolute(), f'the client must be given by its absolute path, not {path!r}')
    client.invalid(Path(path).is_file(), f'there is no client at {path}')
    try:
        p = sp.run([str(path), '--version'], capture_output=True, text=True, timeout=60)
    except (OSError, sp.SubprocessError) as e:
        raise client.HarnessInvalid(f'{path} --version did not run: {type(e).__name__}: {e}'[:300]) from e
    client.invalid(p.returncode == 0 and p.stdout.strip(), f'{path} --version gave no version')
    return p.stdout.strip() if kind == 'claude' else codex_live.version(p.stdout)


HOOKS = {True: 'on', False: 'off by request'}  # as `harness.hooks` in a record
MAX_TURNS = 50


def build(short_source, client_path, model, effort, *, hooks=True, max_turns=MAX_TURNS, root=None,
          text=arms.DEFAULT_TEXT, kind='claude'):
    """The manifest of the checkout ROOT as it is now. Refused for a tree that differs from its commit.
    HOOKS and MAX_TURNS are what `run.py --no-hooks` and `--max-turns` set: a session without hooks or with
    another turn limit is another kind of session, so it belongs to another run."""
    root = root or client.ROOT
    client.invalid(model and effort, 'a manifest needs the full model name and the effort level')
    client.invalid(hooks or kind == 'claude', 'a Codex run needs its hooks: they are how its calls are recorded')
    arms.refuse_dirty(root)
    client.invalid(not (Path(root) / SHIM_BUNDLE).exists(),
                   f'{Path(root) / SHIM_BUNDLE} exists: the shim would run from that build, not from the commit. Remove it.')
    commit = arms.head(root)
    with tempfile.TemporaryDirectory() as t:
        told = {}
        for arm in arms.ARMS:
            (Path(t) / arm).mkdir()
            arms.write(Path(t) / arm, arm, short_source, commit, root, text)
            told[arm] = arms.describe(Path(t) / arm)
        differ = arms.difference(Path(t) / 'today', Path(t) / 'short')
        left = arms.split_hooks(json.loads((Path(t) / 'today/.claude/settings.json').read_text()))[1]
        if kind != 'claude':
            codex_live.stage(Path(t) / 'short', 'short', short_source, text)
            told, left = dict(short=arms.describe(Path(t) / 'short', kind)), []
    client.invalid(differ == arms.allowed_difference(),
                   'the arms differ in other files than the listed ones: ' + ', '.join(differ))
    files = told['short']['instruction_files']
    return dict(
        version=1, commit=commit,
        texts={arm: got['text'] for arm, got in told.items()},
        short_source_sha256=sha256_file(short_source),
        short_text=text,
        hooks_left_out=left,
        scoped_rules={name: dict(globs=globs, scope_from=source,
                                 files={p: files[p] for p in (f'.minsky/rules/{name}.mdc', f'.claude/rules/{name}.md')})
                      for name, (globs, source) in arms.SCOPED.items()},
        differing_paths=differ,
        instruction_files={arm: got['instruction_files'] for arm, got in told.items()},
        skills={arm: got['skills'] for arm, got in told.items()},
        client=dict(path=str(client_path), version=client_version(client_path, kind), **({} if kind == 'claude' else dict(kind=kind))),
        model=model, effort=effort, hooks=HOOKS[bool(hooks)], max_turns=int(max_turns),
        opening_note=situations.OPENING_NOTES[kind],
        scorer_sha256=score.scorer_sha256(), runner_sha256=sha256_file(HERE / 'run.py'),
        runner_files={name: sha256_file(HERE / name) for name in RUNNER_FILES + (() if kind == 'claude' else CODEX_FILES)},
        shim_bundle='absent')


def write(path, manifest):
    """Write MANIFEST to PATH and return the hash the records carry."""
    Path(path).write_text(json.dumps(manifest, indent=1, sort_keys=True) + '\n')
    return sha256_file(path)


def load(path):
    """The manifest in the file PATH and the SHA-256 of that file."""
    client.invalid(path is not None and Path(path).is_file(), 'a session needs --pins FILE, the manifest of its run')
    try:
        manifest = json.loads(Path(path).read_text())
    except ValueError as e:
        raise client.HarnessInvalid(f'{path} is not a manifest: {e}'[:300]) from e
    client.invalid(isinstance(manifest, dict) and isinstance(manifest.get('client'), dict) and manifest.get('commit'),
                   f'{path} is not a manifest')
    return manifest, sha256_file(path)


def differences(manifest, now):
    """The top-level entries in which two manifests differ, each with both values, shortened."""
    return [f'{k}: the manifest has {json.dumps(manifest.get(k), sort_keys=True)[:120]}, now it is '
            f'{json.dumps(now.get(k), sort_keys=True)[:120]}'
            for k in sorted(manifest.keys() | now.keys()) if manifest.get(k) != now.get(k)]


def problems(manifest, short_source, model, effort, *, hooks=True, max_turns=MAX_TURNS, root=None):
    """Why a session may not start under MANIFEST: what differs now. Empty when nothing does."""
    try:
        now = build(short_source, manifest['client'].get('path'), model, effort, hooks=hooks, max_turns=max_turns, root=root,
                    text=manifest.get('short_text'), kind=kind_of(manifest))
    except client.HarnessInvalid as e:
        return [str(e)]
    return differences(manifest, now)


def require(manifest, short_source, model, effort, **kw):
    found = problems(manifest, short_source, model, effort, **kw)
    client.invalid(not found, 'the session differs from the manifest, no model is started: ' + '; '.join(found)[:900])


def after(manifest, record, root=None):
    """Why a finished session's RECORD does not belong to MANIFEST: the head moved or the tree changed
    while it ran, it ran another text, or the client that answered names another version."""
    found = []
    try:
        if arms.head(root) != manifest['commit']:
            found.append(f"the checkout's head is no longer {manifest['commit'][:12]}")
        if arms.dirty(root):
            found.append('the checkout no longer equals its commit')
    except client.HarnessInvalid as e:
        found.append(str(e)[:200])
    text = manifest['texts'].get(record.get('arm'))
    if record.get('text') != text:
        found.append(f"the session's text is {record.get('text')}, the manifest has {text}")
    pinned, ran = manifest['client']['version'].split()[0], record.get('client_version')
    if ran is None:
        found.append('the stream does not name the client version')
    elif ran != pinned:
        found.append(f'the client that ran is {ran}, the manifest has {pinned}')
    return found


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('--short-source', required=True, help='the file of the short text')
    ap.add_argument('--text', default=arms.DEFAULT_TEXT, help='the listed name of the short text (arms.TEXTS)')
    ap.add_argument('--client', required=True, help="the client's absolute path, for example .../claude/versions/2.1.355")
    ap.add_argument('--model', required=True, help='full model name')
    ap.add_argument('--effort', required=True, help='effort level')
    ap.add_argument('--no-hooks', action='store_true', help='a run of sessions without any hook')
    ap.add_argument('--max-turns', type=int, default=MAX_TURNS)
    ap.add_argument('--codex', action='store_true', help='the client is Codex, and the run one of Codex sessions')
    ap.add_argument('--out', required=True, help='the manifest file to write; an existing one is not replaced')
    a = ap.parse_args(argv)
    client.invalid(not Path(a.out).exists(), f'{a.out} exists: a manifest is not replaced, a changed one starts a new run')
    manifest = build(a.short_source, a.client, a.model, a.effort, hooks=not a.no_hooks, max_turns=a.max_turns, text=a.text,
                     kind='codex' if a.codex else 'claude')
    digest = write(a.out, manifest)
    print(json.dumps(manifest, indent=1, sort_keys=True))
    print(f'pins_sha256 {digest}')


if __name__ == '__main__':
    try:
        main()
    except client.HarnessInvalid as e:
        sys.exit(f'refused: {e}')
