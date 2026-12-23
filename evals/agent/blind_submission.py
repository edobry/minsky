"""Which parts of a FeatureBench submission are graded, and the step that puts the reviewed test files back.

Every changed path falls in one class, decided by its name alone and the same way for every submission:

    generated  a new file that running tests creates; ignored
    protected  a file that decides HOW the graded tests run; put back to the reviewed original and listed
    the rest   graded exactly as submitted: new files, edits, deletions, modes, binary content

The controller imports this module to record what it sends. The grader copies it into its own container and runs it as
a script, with the image's isolated Python, before any submitted code runs. Only the grader's copy decides anything.
Standard library only, and no newer syntax than the images' own Python supports.
"""
import base64, hashlib, json, os, shlex, stat, subprocess, sys

TEST_DIRS = {'test', 'tests', 'testing'}
# Settings files are protected whole. They also hold project settings, but the grader never reinstalls the project, so
# pytest and tox settings are the only part of them that a graded run reads.
CONFIG = {'pytest.ini', '.pytest.ini', 'pytest.toml', '.pytest.toml', 'tox.ini', 'tox.toml', 'setup.cfg',
          'pyproject.toml'}
# Modules that pytest or Python loads by itself, whatever form they take: x.py, x/__init__.py, x.cpython-311.so
STARTUP = {'conftest', 'sitecustomize', 'usercustomize'}
# Python runs .pth lines at startup, and pytest loads plugins that package metadata names.
METADATA = ('.pth', '.egg-link', '.egg-info', '.dist-info')

GENERATED = {'__pycache__', '.pytest_cache', '.hypothesis', '.mypy_cache', '.ruff_cache', '.tox', '.nox', '.venv',
             '.coverage'}
# Reviewed per case against its own test settings, tests and .gitignore. Empty: nothing beyond the list above.
CASE_GENERATED = {
    'mwaskom__seaborn.7001ebe7.test_algorithms.1f0181c2.lv1': (),
    'netflix__metaflow.b390a8d4.test_stub_generator.7bf08c98.lv1': ('.metaflow', '.metaflow_spin'),  # local run stores
    'sphinx-doc__sphinx.e347e59c.test_domain_c.4068b9e8.lv1': (),
    'sympy__sympy.c1097516.test_nullspace.f14fc970.lv1': (),
    'pydantic__pydantic.e1dcaf9e.test_deprecated_fields.40a2ec54.lv1': (),
    'pandas-dev__pandas.82fa2715.test_concat.ebe5de39.lv1': ('test-data.xml',),  # its pytest settings: --junitxml
}

# One spelling for every candidate diff. Full blob ids let the grader compare what a patch claims with what it did.
DIFF = ('diff', '--binary', '--full-index', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color')
CLAIMS = (b'diff --git ', b'index ', b'old mode ', b'new mode ', b'new file mode ', b'deleted file mode ',
          b'similarity ', b'dissimilarity ', b'rename ', b'copy ')
# Bytes in, bytes out: no line-ending, encoding, ident or filter rule from a checkout's own .gitattributes applies.
RAW_ATTRIBUTES = '* -text !eol !ident !filter !working-tree-encoding !diff !merge\n'


def rules_for(case_id, commands, tests):
    """Rules arguments for one case: the test files its reviewed commands name, and its own generated files."""
    graded = set(tests) | {a for c in commands for a in shlex.split(c) if a.endswith('.py')}
    return dict(graded=sorted(graded), generated=list(CASE_GENERATED.get(case_id, ())))


class Rules:
    def __init__(self, graded, generated=()):
        self.names, self.files, self.folders = GENERATED | set(generated), set(), set()
        for name in graded:
            *parents, last = name.casefold().split('/')
            self.files.add(('/'.join(parents), last.split('.')[0]))  # also a package or built module that hides the test
            for i in range(1, len(parents) + 1):
                self.folders.add('/'.join(parents[:i]))
                # Package files of test folders run together with the graded test. Those above a test folder, such as
                # pandas/__init__.py, are the product's own code: a solution may have to change them.
                if TEST_DIRS & set(parents[:i]):
                    self.files.add(('/'.join(parents[:i]), '__init__'))

    def generated(self, name):
        """Only meaningful for a path that the reviewed checkout does not have."""
        *_, last = parts = name.split('/')
        return bool(self.names & set(parts)) or last.endswith(('.pyc', '.pyo')) or last.startswith('.coverage.')

    def protected(self, name):
        parts = name.casefold().split('/')
        return '/'.join(parts) in self.folders or any(  # a file where a graded test's folder goes
            part in CONFIG or part.endswith(METADATA) or part.split('.')[0] in STARTUP
            or ('/'.join(parts[:i]), part.split('.')[0]) in self.files for i, part in enumerate(parts))


# ---- the grading container's step -----------------------------------------------------------------------------------

def text(raw):
    return raw.decode('utf-8', 'surrogateescape')


def regular(path):
    try:
        return stat.S_ISREG(os.lstat(path).st_mode)
    except FileNotFoundError:
        return False


def claims(patch):
    """A git patch's own statement of its result: each path with its modes and full blob ids. Hunk and binary lines
    never start with these words, and compressed content (which varies between zlib builds) is not compared."""
    return [line for line in patch.split(b'\n') if line.startswith(CLAIMS)]


class Checkout:
    """The container's checkout, tracked in a scratch repository so the checkout's own git data is never used."""

    def __init__(self, root, tmp):
        self.root = root
        self.env = dict(PATH=os.environ['PATH'], HOME=tmp, GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null')
        scratch = os.path.join(tmp, 'submission.git')
        self.git('init', '-q', '--bare', scratch)
        self.env.update(GIT_DIR=scratch, GIT_WORK_TREE=root)
        os.makedirs(os.path.join(scratch, 'info'), exist_ok=True)
        with open(os.path.join(scratch, 'info', 'attributes'), 'w') as f:
            f.write(RAW_ATTRIBUTES)

    def git(self, *args, data=b'', check=True):
        r = subprocess.run(['git', *args], input=data, stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=self.root,
                           env=self.env)
        if r.returncode and check:
            raise RuntimeError('git %s: %s' % (args[0], r.stderr[-300:]))
        return r if not check else r.stdout

    def tree(self):
        return self.git('write-tree').decode().strip()

    def changes(self, old, new):
        """{path: (status, old mode, new mode, old id)} between two trees."""
        fields = self.git('diff-tree', '-r', '-z', '--raw', '--no-abbrev', '--no-renames', old, new).split(b'\0')[:-1]
        rows = zip(fields[::2], fields[1::2])
        return {path: (status, old_mode[1:], new_mode, old_id)
                for (old_mode, new_mode, old_id, _, status), path in ((row.split(), path) for row, path in rows)}

    def protected_files(self, rules):
        """Path, executable bit and digest of every protected file on disk, tracked or not."""
        found = {}
        for folder, dirs, files in os.walk(os.fsencode(self.root)):
            dirs[:] = [d for d in dirs if d != b'.git']
            for path in (os.path.join(folder, f) for f in files):
                name = os.path.relpath(path, os.fsencode(self.root))
                if rules.protected(text(name)) and regular(path):
                    with open(path, 'rb') as f:
                        found[name] = bool(os.lstat(path).st_mode & 0o111), hashlib.sha256(f.read()).hexdigest()
        return found


def install(root, tmp):
    """Apply the submission to `root`, leave out its protected and generated parts, put the graded tests back, and
    check the result against the whole tree. Raises when the checkout is not exactly what this function intended;
    the grader then has no record and holds the job."""
    def read(name):
        with open(os.path.join(tmp, name), 'rb') as f:
            return f.read()

    os.umask(0o022)
    patch, given = read('input.diff'), json.loads(read('rules.json').decode())
    rules, repo = Rules(**given), Checkout(root, tmp)
    reviewed = repo.protected_files(rules)
    # The baseline is the public checkout byte for byte. It is read from disk because some images differ from their own
    # commit (re-encoded files, a link that is a folder); entries that are not regular files are not in the checkout.
    tracked = [n for n in read('baseline.files').split(b'\0')[:-1] if regular(os.path.join(os.fsencode(root), n))]
    repo.git('update-index', '--add', '-z', '--stdin', data=b'\0'.join(tracked) + b'\0')
    base = sent = repo.tree()

    applied = not patch
    if patch:
        applied = not repo.git('apply', '--cached', '--whitespace=nowarn', os.path.join(tmp, 'input.diff'),
                               check=False).returncode
        sent = repo.tree()
        if any(mode not in (b'000000', b'100644', b'100755') for _, _, mode, _ in repo.changes(base, sent).values()):
            applied = False  # links and submodules cannot come from a workspace
        if not applied:
            repo.git('read-tree', base)
            sent = base
    canonical = claims(patch) == claims(repo.git(*DIFF, base, sent))

    # Put the reviewed entries back, then see what is left. A file that stands where a reviewed file's folder goes is
    # displaced by --replace and so counts as left out too.
    changed = repo.changes(base, sent)
    ignored = {p for p, (status, *_) in changed.items() if status == b'A' and rules.generated(text(p))}
    drop = ignored | {p for p in changed if rules.protected(text(p))}
    undo = [b'0 ' + b'0' * 40 + b'\t' + p for p in drop if changed[p][0] == b'A']
    undo += [changed[p][1] + b' ' + changed[p][3] + b'\t' + p for p in drop if changed[p][0] != b'A']
    if undo:
        repo.git('update-index', '--replace', '-z', '--index-info', data=b'\0'.join(undo) + b'\0')
    graded = repo.changes(base, repo.tree())

    path = lambda name: os.path.join(os.fsencode(root), name)
    replaced = {p for p, (status, *_) in graded.items() if status == b'A' and os.path.lexists(path(p))}
    for name in (p for p, (status, *_) in graded.items() if status == b'D'):
        os.unlink(path(name))
        folder = os.path.dirname(path(name))
        while folder != os.fsencode(root) and not os.listdir(folder):
            os.rmdir(folder)
            folder = os.path.dirname(folder)
    written = [p for p, (status, *_) in graded.items() if status != b'D']
    if written:
        repo.git('checkout-index', '-f', '-z', '--stdin', data=b'\0'.join(written) + b'\0')
    # The masked graded tests are not in the public checkout: undo the patch that deleted them.
    repo.git('apply', '-R', '--whitespace=nowarn', os.path.join(tmp, 'test_patch.diff'))

    repo.git('update-index', '-q', '--refresh', check=False)
    differs = repo.git('diff-files', '-z', '--name-only')
    now = repo.protected_files(rules)
    masked = set(now) - set(reviewed)
    if differs or {p: v for p, v in now.items() if p not in masked} != reviewed or \
            not {text(p) for p in masked} <= set(given['graded']):
        raise RuntimeError('the graded checkout is not the reviewed files plus the submission')
    listed = lambda paths: sorted(map(text, paths))
    return applied, canonical, dict(graded=listed(graded), leftOut=listed(set(changed) - set(graded) - ignored),
                                    ignored=listed(ignored), replaced=listed(replaced))


if __name__ == '__main__':
    ok, same, record = install(*sys.argv[1:])
    print('APPLY_RC=%d\nCANONICAL_RC=%d' % (not ok, not same))
    print('SUBMISSION=' + base64.b64encode(json.dumps(record).encode()).decode(), flush=True)
