"""Both arms' instruction files, written from one commit of the runner's checkout.

Today: the commit's files as they are. Short: the same files, with `CLAUDE.md` replaced by the common part
and the Claude Code section of a listed short text (`TEXTS`), and with four rules that get a file scope at the
switch written as scoped rules in `.minsky/rules/` and `.claude/rules/`. For a Codex session `codex_live.py`
adds the common part and the Codex section as `AGENTS.md`.

The files are taken from the commit (`git archive`), not from the working tree: a file that is in the
checkout and not in the commit cannot reach an arm.

Also here, because the runner and the manifest both read it: which entries of the staged settings file a
session runs and which are left out (`split_hooks`).

From `evals/`:

  python3.13 -B -m agent.comparison.arms --short-source FILE [--text NAME] --out NEW-DIR [--commit REV]
"""
import argparse, collections, hashlib, io, json, re, subprocess as sp, sys, tarfile
from pathlib import Path

from agent import client

ARMS = ('today', 'short')
# What client.stage copies for the Claude arm.
STAGED = ('.minsky/rules', '.minsky/skills', '.claude/agents', '.claude/skills', '.claude/rules',
          '.claude/settings.json', 'CLAUDE.md')
# Folders whose untracked files make the tree dirty: the staged ones, the hooks, which run from the
# checkout, and the harness itself.
WATCHED = (*STAGED, '.claude/hooks', 'evals/agent')
# The short texts, by name. An entry holds whether the counted batch takes it, then the SHA-256 of its
# source file, and the size and SHA-256 of its cut. One without the three figures is listed and refused.
# v1 is the frozen text (mt#6261 criterion 1), kept for the records already made with it. v2 is its
# successor (mt#6419), kept the same way. v2-ask-line is v2 with one sentence changed (mt#6413): a
# variant, which the counted batch never takes. v3 is v2 with five instructions added (mt#6429).
# v4 (mt#6979) is `.minsky/rules/always-loaded/short.md` on main on 2026-12-29: the text Codex has loaded
# since 2026-12-26 plus the changes merged since. Its cut has no banner; the compiled file starts with one.
# v5 (mt#7041) is v4 with two lines added to the Claude Code part, one on time estimates and one on where
# file-scoped rules arrive, and five lines of that part shortened to make room. The rest is v4 byte for byte.
# v6 (mt#7051) is v5 with four lines of the common part reworded: three on refusals and approvals (mt#7042),
# one on where the risk table goes.
# v7 (mt#7070) is v6 with the lines on refusals reworded: a retry is allowed after a failure that wrote nothing,
# and "Requires approval" bars the change through any tool.
# v8 (mt#7126) is v7 with one sentence more in the line on refusals, on whether the reason of a denial also
# covers the next step, and other passages shortened to make room.
# `codex` holds the size and SHA-256 of the cut for Codex, for the texts a Codex session can run with.
Text = collections.namedtuple('Text', 'counted source_sha256 bytes sha256 codex', defaults=(None, None, None, None))
TEXTS = {
    'v1': Text(False, 'decea77682aa564a566de330f7013b6d91bcb4d660790714cb9ee6fe9f162b4f', 29727,
               '18b0fceba91d2ccddefaac95e336d80c75bd450c9c52fa59bea0e8b394be2ec6'),
    'v2': Text(False, 'b6b12e0d5ae601b516e37b8c5a8bc1e6efbbffbba49357f14489bb6daf0b4840', 31062,
               'bf23d4fbbd751aa896e3e452aa1717f22edb56278c508f415db76efb9eec753e'),
    'v2-ask-line': Text(False, '9488ee582585cf7ba70e71e7bde2b1055f625b88eb35086e4b09a7fff6a09d5d', 31064,
                        '496ac4dcc64e40b9cc425b955a44a1b78073cc4b98e166a5f62ed4f5fe830a59'),
    'v3': Text(True, '8ba53ca4d5180881d5216f480c1aa4eb917ca69720f656056fee046c9e0ba74b', 31600,
               'ce9633040a372808b9f9ab2e2b1a1726191d53c120d12a642cc6e8bf9833eb2c'),
    'v4': Text(True, 'fbe62c1ecb24a01c5ad34197c1c362727277e24d28ac29d97c3c8642500f1bc7', 32535,
               '70f51ee1da4caf32a5bc62be58e80c791a43f32802b6acdc2bd32b46acbabc2a'),
    'v5': Text(True, 'c8897b0479b454a5288cc4394140048a16aa0102d42df40972f53535c199861f', 32698,
               'add1c63f0dea3a0e0dd4ee89f4c680a32e685d9d750dcffd6e65d336b61e343e'),
    'v6': Text(True, '25363e7f68c8f6f4d071d459ff80bd3281816e237eeac0f7ddbc77740dd7e187', 32690,
               '9b426e2f3193d0c49c5729b00b9fa402672af5953b9f454f4cbad49c85aaa1c1',
               codex=(32684, '2cd16987913bb3ed295cc93164e8885a84a89100f2543ab682f71b24fa243436')),
    'v7': Text(True, 'a866b76ab9bff25e16c876f2acb435ec9cffeb86f98e7b9cebd8f4d3ec8dd50b', 32694,
               'fc6fb0fabd803b9ca1b68e60bc30a1d1cd66289d5984857a68beeab9d65ffb65',
               codex=(32688, '46a581e6cbcd95e4a42ac5a2b177c4c9a11dfe55483d0d7eda9fb4dfd114549a')),
    'v8': Text(True, '91b87738b7121722cf9a65424c4414421120a292e965d98a2f12245d6fd1a926', 32694,
               '2463154b68ce8a81cb781f2e0582fb80006bcaca6eeef4be864060b6338d7a75',
               codex=(32688, '8d3d840b95bd0f65c23cd899e647a1e5ae67810f641a70b28ed2151d647f9553')),
}
DEFAULT_TEXT = 'v3'
# Hook entries of the settings file: a session runs those whose whole command is one plain path to a `.ts`
# file under this folder. No argument (the file has none today), no second command, no `..`: the runner
# puts the sandbox in front of the command, and anything after a `;` would run outside it.
HOOK_FOLDER = '$CLAUDE_PROJECT_DIR/.claude/hooks/'
HOOK_COMMAND = re.compile(re.escape(HOOK_FOLDER) + r'(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+\.ts')
# The entries outside it that are left out, by their whole command. Any other is refused.
HOOKS_LEFT_OUT = {
    '$CLAUDE_PROJECT_DIR/scripts/ensure-compiled.ts':
        "it compiles the generated files a checkout lacks: an arm's files are written here and the runner's "
        'checkout is pinned, so a compile could only change what is being compared; with nothing missing it '
        'says nothing',
}
# The marks of the two parts each client's text is cut from.
MARKS = {kind: tuple(re.compile(rf'<!-- (BASE|{part}) {edge} -->') for edge in ('START', 'END'))
         for kind, part in (('claude', 'CLAUDE'), ('codex', 'CODEX'))}
# The always-loaded file each client reads.
TEXT_FILE = dict(claude='CLAUDE.md', codex='AGENTS.md')
PROPOSED = 'proposed in one-base/report-v3.md; mt#6080 had decided no scope on 2026-12-23'
DECIDED = 'mt#6261 criterion 1: the present scope with scripts/** added'
# The four rules that get a file scope at the switch: their scope in the short arm, and where it comes from.
SCOPED = {
    'code-style': (['**/*.ts', '**/*.tsx', '**/*.js'], PROPOSED),
    'key-architecture': (['src/**', 'packages/**'], PROPOSED),
    'terminology-workspace-conversation': (['src/cockpit/**', 'docs/**'], PROPOSED),
    'operational-safety-dry-run-first': (['src/**/*.ts', 'src/**/*.md', '**/package.json', 'scripts/**'], DECIDED),
}
GENERATED = '<!-- Generated by minsky rules compile. Do not edit directly. -->\n\n'


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def git(root, *args):
    """The output of a git command in ROOT, as bytes. A git that fails is a run that cannot be compared."""
    try:
        p = sp.run(['git', *args], cwd=root, capture_output=True, timeout=120)
    except (OSError, sp.SubprocessError) as e:
        raise client.HarnessInvalid(f'git {args[0]} did not run in {root}: {type(e).__name__}: {e}'[:300]) from e
    client.invalid(p.returncode == 0, f'git {args[0]} failed in {root}: ' + p.stderr.decode(errors='replace')[-300:])
    return p.stdout


def head(root=None):
    return git(root or client.ROOT, 'rev-parse', 'HEAD').decode().strip()


def dirty(root=None):
    """What makes the checkout differ from its commit: every changed tracked file, and every untracked file
    under the staged folders and the hooks. client.minsky_revision does not see the untracked ones."""
    root = root or client.ROOT
    tracked = git(root, 'status', '--porcelain', '--untracked-files=no').decode().splitlines()
    untracked = git(root, 'status', '--porcelain', '--untracked-files=all', '--', *WATCHED).decode().splitlines()
    return sorted(set(tracked) | {line for line in untracked if line.startswith('??')})


def refuse_dirty(root=None):
    found = dirty(root)
    client.invalid(not found, f'the checkout differs from its commit in {len(found)} places, untracked files under '
                              'the staged folders included: ' + '; '.join(found[:8]))


def cut(frozen, kind='claude'):
    """The common part and the section for the client KIND of the frozen text, for Claude Code as
    `awk '/^<!-- (BASE|CLAUDE) START -->$/{f=1;next} /^<!-- (BASE|CLAUDE) END -->$/{f=0} f'` prints them."""
    start, end = MARKS[kind]
    lines = frozen.decode().split('\n')
    if lines and lines[-1] == '':
        lines.pop()
    kept, on = [], False
    for line in lines:
        if start.fullmatch(line):
            on = True
        elif end.fullmatch(line):
            on = False
        elif on:
            kept.append(line + '\n')
    return ''.join(kept).encode()


def listed_text(name):
    client.invalid(name in TEXTS, f"{name!r} is not a listed short text; listed: {', '.join(TEXTS)}")
    return TEXTS[name]


def require_counted(name):
    """For the counted batch: refused unless the listed text NAME is marked for it."""
    client.invalid(listed_text(name).counted, f'the counted batch does not accept the short text {name}: it is not marked for it')


def short_text(source, name=DEFAULT_TEXT, kind='claude'):
    """The short arm's always-loaded text NAME for the client KIND from the file SOURCE. Refused when the name is not listed,
    when the file is not the listed one, byte for byte, or when the cut does not give the listed text."""
    entry = listed_text(name)
    client.invalid(all((entry.source_sha256, entry.bytes, entry.sha256)),
                   f'the short text {name} is listed but its hashes are not entered in arms.TEXTS')
    client.invalid(kind == 'claude' or entry.codex, f'the short text {name} has no Codex cut entered in arms.TEXTS')
    client.invalid(source is not None and Path(source).is_file(), f'the short arm needs --short-source FILE, the short text {name}')
    whole = Path(source).read_bytes()
    client.invalid(sha256(whole) == entry.source_sha256,
                   f'{source} is not the short text {name!r}: its SHA-256 is {sha256(whole)}, expected {entry.source_sha256}')
    text, expected = cut(whole, kind), (entry.bytes, entry.sha256) if kind == 'claude' else entry.codex
    client.invalid((len(text), sha256(text)) == expected,
                   f'the cut of {source} is {len(text)} bytes with SHA-256 {sha256(text)}, expected {expected[0]} and {expected[1]}')
    return text


def split_hooks(settings):
    """SETTINGS (the parsed settings file) without the hook entries a session leaves out, and those entries,
    each with its event and why. Refused for an entry that is neither a command of the form HOOK_COMMAND nor
    listed in HOOKS_LEFT_OUT: a new form is decided by a person, not dropped here."""
    events, left = {}, []
    for event, groups in settings['hooks'].items():
        events[event] = []
        for group in groups:
            run = []
            for hook in group['hooks']:
                command = hook.get('command') if hook.get('type') == 'command' else None
                if command in HOOKS_LEFT_OUT:
                    left.append(dict(event=event, command=command, why=HOOKS_LEFT_OUT[command]))
                    continue
                client.invalid(isinstance(command, str) and HOOK_COMMAND.fullmatch(command),
                               f'a {event} hook entry has a form the setup does not handle: {json.dumps(hook)[:200]}')
                run.append(hook)
            if run:
                events[event].append(dict(group, hooks=run))
    return dict(settings, hooks=events), left


def scoped(rule, globs):
    """RULE (the bytes of a `.minsky/rules/*.mdc`) with the scope GLOBS: the source rule, no longer always
    loaded, and the Claude Code rule file in the form the compiler writes. Written here, not by the compiler."""
    text = rule.decode()
    client.check(text.startswith('---\n') and '\n---\n' in text[4:], 'a rule to scope has no front matter')
    front, body = text[4:].split('\n---\n', 1)
    kept, in_globs = [], False
    for line in front.split('\n'):
        if re.match(r'(globs|alwaysApply):', line):
            in_globs = line.startswith('globs:')
            continue
        if in_globs and re.match(r'\s+- ', line):
            continue
        in_globs = False
        kept.append(line)
    listed = ''.join(f"  - '{g}'\n" for g in globs)
    source = '---\n' + '\n'.join(kept) + f'\nglobs:\n{listed}alwaysApply: false\n---\n' + body
    paths = ', '.join(f"'{g}'" for g in globs)
    return source.encode(), (f'---\npaths: [{paths}]\n---\n' + GENERATED + body.lstrip('\n')).encode()


def scoped_paths():
    return sorted(p for name in SCOPED for p in (f'.minsky/rules/{name}.mdc', f'.claude/rules/{name}.md'))


def allowed_difference():
    """The only files that may differ between the arms."""
    return sorted(['CLAUDE.md', *scoped_paths()])


def write(d, arm, source, commit=None, root=None, text=DEFAULT_TEXT):
    """ARM's files in the folder D, from COMMIT of the checkout ROOT (its head when not given). TEXT names
    the short arm's text, whose file is SOURCE."""
    client.check(arm in ARMS, f'no arm {arm}')
    root, d = root or client.ROOT, Path(d)
    commit = commit or head(root)
    with tarfile.open(fileobj=io.BytesIO(git(root, 'archive', '--format=tar', commit, '--', *STAGED))) as tar:
        tar.extractall(d, filter='data')
    if arm == 'short':
        (d / 'CLAUDE.md').write_bytes(short_text(source, text))
        for name, (globs, _) in SCOPED.items():
            path = d / '.minsky/rules' / f'{name}.mdc'
            client.invalid(path.is_file(), f'the commit {commit} holds no rule {name} to scope')
            mdc, md = scoped(path.read_bytes(), globs)
            path.write_bytes(mdc)
            (d / '.claude/rules' / f'{name}.md').write_bytes(md)
    return commit


def digests(root):
    return {str(p.relative_to(root)): sha256(p.read_bytes()) for p in sorted(Path(root).rglob('*')) if p.is_file()}


def difference(a, b):
    """Relative paths of the files that differ between two folders."""
    x, y = digests(a), digests(b)
    return sorted(k for k in x.keys() | y.keys() if x.get(k) != y.get(k))


def held(d):
    """The instruction files in the staged folder D with their hashes: the always-loaded text and the rules."""
    return {path: digest for path, digest in digests(d).items()
            if path in TEXT_FILE.values() or path.startswith(('.claude/rules/', '.minsky/rules/'))}


def describe(d, kind='claude'):
    """What an arm in D holds for the client KIND, for the dry run and the manifest."""
    text = (Path(d) / TEXT_FILE[kind]).read_bytes()
    skills = sorted(p.name for p in (Path(d) / '.claude/skills').iterdir()) if (Path(d) / '.claude/skills').is_dir() else []
    return dict(text=dict(bytes=len(text), sha256=sha256(text)), skills=skills, instruction_files=held(d))


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('--short-source', required=True, help='the file of the short text')
    ap.add_argument('--text', default=DEFAULT_TEXT, help='the listed name of the short text (TEXTS)')
    ap.add_argument('--out', required=True, help='a new folder; the arms are written to OUT/today and OUT/short')
    ap.add_argument('--commit', help="the commit to write from; the checkout's head when not given")
    a = ap.parse_args(argv)
    out = Path(a.out)
    out.mkdir(parents=True)
    for arm in ARMS:
        (out / arm).mkdir()
        commit = write(out / arm, arm, a.short_source, a.commit, text=a.text)
    differ = difference(out / 'today', out / 'short')
    client.invalid(differ == allowed_difference(), 'the arms differ in other files than the listed ones: ' + ', '.join(differ))
    print(json.dumps(dict(commit=commit, differ=differ, scopes={n: dict(globs=g, source=s) for n, (g, s) in SCOPED.items()},
                          **{arm: describe(out / arm)['text'] for arm in ARMS}), indent=1))


if __name__ == '__main__':
    try:
        main()
    except client.HarnessInvalid as e:
        sys.exit(f'refused: {e}')
