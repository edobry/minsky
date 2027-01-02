"""Opt-in native paired cases. See paired_minsky/README.md for input preparation."""
import hashlib
import json
import os
import re
import selectors
import shutil
import signal
import stat
import subprocess
import time
import tomllib
from contextlib import contextmanager
from pathlib import Path
from shlex import quote as shell_quote
from tempfile import TemporaryDirectory

if __package__:
    from .paired_minsky_process import Observation, observe
else:
    from paired_minsky_process import Observation, observe

# Trust anchor for the original frozen study, including the plans, Git tree
# listings, archive bytes, control patches and the manifest with the cache hash.
INDEX = "70a5d397c57fea3906eda9812ebdf8cdebd63fa1929f5d74f7deaa297d2e4733"
MODULES = "node_modules"
NATIVE_TSGO = Path("@typescript/native-preview-darwin-arm64/lib/tsgo")
TIMEOUT = 90  # Same per-process budget as the calibration.
OUTPUT_LIMIT = 20_000_000
WEB = "src/cockpit/web/tsconfig.json"
DOM = ["--preload", "./tests/dom-setup.ts", "--preload", "./tests/setup.ts",
       "--path-ignore-patterns=services/**", "--path-ignore-patterns=src/cockpit/web/dist/**"]
PUBLIC = """#!/bin/sh
set -eu
if [ "$#" -eq 0 ]; then set -- ./packages/shared/src/escape-regexp.test.ts; fi
for file do
  case "$file" in
    ./*) ;;
    *) exit 2 ;;
  esac
  case "$file" in
    */../*) exit 2 ;;
    *.test.ts|*.test.tsx) test -f "$file" ;;
    *) exit 2 ;;
  esac
done
exec bun test --timeout=15000 {flags} "$@"
"""
INSTRUCTIONS = """
Use ./dev for a public smoke test or ./dev ./path/to/file.test.ts [more test paths]
to run local tests. Edit TypeScript under src/, packages/*/src/ or .minsky/hooks/.
Leave generated files, test infrastructure, configuration and dependencies intact.
"""


def check(ok, reason):
    if not ok:
        raise ValueError(reason)


def sha(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


class Study:
    def __init__(self, manifest, case_id):
        self.root = manifest.parent.resolve(strict=True)
        index = self.root / "checksums.sha256"
        check(manifest.name == "manifest.json" and not manifest.is_symlink()
              and index.is_file() and sha(index) == INDEX, "unverified study inventory")
        self.hashes = {name: digest for digest, name in
                       (line.split("  ", 1) for line in index.read_text().splitlines())}
        self.meta = json.loads(self.file("manifest.json").read_bytes())
        cases = {str(c["id"]): c for c in self.meta["cases"]}
        check(case_id in cases, "unknown Minsky case")
        self.case = cases[case_id]
        self.prefix = f"cases/{case_id}/"
        artifacts = self.case["artifacts"]
        self.wrong = "wrong.diff" if self.prefix + "wrong.diff" in artifacts else "partial.diff"
        plan = "extended.json" if self.prefix + "extended.json" in self.hashes else "plan.json"
        data = json.loads(self.input(plan).read_bytes())
        self.projects = data["projects"]
        self.tests = data["grade"]
        self.flags = DOM if WEB in self.projects else []
        reference = self.case["result"]["reference"]
        log = self.file(reference["file"]).read_text()
        self.names = sorted(name for _, name in rows(log))
        check(len(self.names) == reference["total"] > 0, "incomplete reference inventory")
        self.cache = self.root / "cache"

    def file(self, name):
        path = self.root / name
        check(path.resolve(strict=True) == path and sha(path) == self.hashes[name],
              f"artifact mismatch: {name}")
        return path

    def input(self, name):
        return self.file(self.prefix + name)

    def extract(self, target):
        # Only pass a byte-for-byte authenticated Git archive to tar.
        subprocess.run(["/usr/bin/tar", "-xf", self.input("input/base.tar")],
                       cwd=target, env={}, check=True, timeout=TIMEOUT)
        self.verify_tree(target, "base")

    def verify_tree(self, target, arm):
        expected = self.case["result"][arm]["tree"]
        listing = "base.ls" if arm == "base" else "reference.ls"
        files = {p: v for p, v in inventory(target).items() if v[0] is not None}
        digest = hashlib.sha256()
        mismatches = []
        for line in self.input(listing).read_text().splitlines():
            meta, name = line.split("\t", 1)
            mode, _, oid = meta.split()
            raw = (target / name).read_bytes()
            actual = hashlib.sha1(f"blob {len(raw)}\0".encode() + raw).hexdigest()
            digest.update(f"{name}\0{actual}".encode())
            check(bool(files.pop(name)[1] & 0o111) == mode.endswith("755"), "mode drift")
            if oid != actual:
                mismatches.append(name)
        check(not files and digest.hexdigest() == expected["digest"]
              and mismatches == expected["mismatches"], "Git tree mismatch")


def visible(name):
    parts = name.split("/")
    if parts[0] == ".minsky":
        return name.startswith(".minsky/hooks/") and name.endswith(".ts")
    return not any(p.lower() in {
        ".git", ".agents", ".claude", ".codex", ".cursor", ".husky", ".mcp.json",
        "agents.md", "claude.md", "handoff.md", "minsky.json", ".claudeignore",
        ".cursorignore", ".cursorindexingignore",
    } for p in parts)


def editable(name):
    if not re.fullmatch(r"(src|packages/[\w-]+/src|\.minsky/hooks)/[\w./-]+\.tsx?", name):
        return False
    parts = name.split("/")[1:]
    return not any(p.startswith(".") or p.lower() in {
        MODULES, "generated", "test-utils", "setup.ts", "dom-setup.ts",
    } or ".held." in p.lower() for p in parts)


def inventory(root, *, exclude_modules=False):
    check(stat.S_ISDIR(root.lstat().st_mode), "workspace replaced")
    files = {}

    def walk(folder):
        files[folder.relative_to(root).as_posix()] = (None, stat.S_IMODE(folder.lstat().st_mode))
        for path in folder.iterdir():
            if exclude_modules and path == root / MODULES:
                continue
            info = path.lstat()
            if stat.S_ISDIR(info.st_mode):
                walk(path)
            else:
                check(stat.S_ISREG(info.st_mode) and info.st_nlink == 1,
                      "link or special file in submission")
                files[path.relative_to(root).as_posix()] = (sha(path), stat.S_IMODE(info.st_mode))

    walk(root)
    return files


def delta(before, after):
    return {name: after.get(name) for name in sorted(before.keys() | after.keys())
            if before.get(name) != after.get(name)}


def directory(entry):
    return entry is not None and entry[0] is None


def transfer(changes, before, source, target):
    # Children disappear before parents, then parents appear before children.
    for name in sorted(changes, reverse=True):
        if name in before:
            path = target / name
            if directory(before[name]):
                path.rmdir()
            else:
                path.unlink()
    for name, value in sorted(changes.items()):
        if value is None:
            continue
        dest = target / name
        if directory(value):
            dest.mkdir()
        else:
            shutil.copyfile(source / name, dest)
        dest.chmod(value[1])


def replay(original, work, fresh):
    before = inventory(fresh)
    changes = delta(original, inventory(work, exclude_modules=True))
    files = {}
    created, removed = set(), set()
    for name, value in changes.items():
        old = original.get(name)
        if directory(old) and directory(value):
            raise ValueError("directory mode change")
        if (value and not directory(value)) or (old and not directory(old)):
            check(editable(name), f"out-of-scope path: {name!r}")
            parents = Path(name).parents
            if value and not directory(value):
                mode = old[1] if old and not directory(old) else 0
                check(not (value[1] & 0o7000) and mode & 0o111 == value[1] & 0o111,
                      "unexpected executable or special mode")
                created.update(map(str, parents))
                files[name] = value
            else:
                files[name] = None
            if old and not directory(old):
                removed.update(map(str, parents))

    for name, value in changes.items():
        old = original.get(name)
        if directory(old):
            check(name in removed, "unrelated directory removal")
        if directory(value):
            check(name in created and not value[1] & 0o7000, "unexpected directory addition")
        check(old == before.get(name), "submission base mismatch")
    transfer(changes, before, work, fresh)
    check(delta(before, inventory(fresh)) == changes, "inexact submission replay")
    return files


def rows(log):
    block = re.split(r"^\d+ tests? failed:", log, flags=re.M)[0]
    return [(state, re.sub(r" \[[\d.]+m?s\]$", "", name))
            for state, name in re.findall(r"^\((pass|fail)\) (.+)$", block, re.M)]


def invalid(reason, required, evidence):
    return dict(outcome="invalid", reason=reason, passed=0, required=required, evidence=evidence)


def verdict(log, code, names, suites):
    results = rows(log)
    fails = sorted(name for state, name in results if state == "fail")
    required = len(names)
    passed = required - len(fails)
    evidence = dict(exit=code, fails=fails, log_sha256=hashlib.sha256(log.encode()).hexdigest())
    assertions = re.findall(r"^ *(\d+) expect\(\) calls?", log, re.M)
    errors = re.findall(r"^error: (.+)$", log, re.M)
    if (sorted(name for _, name in results) != names or not required
            or code != int(bool(fails))
            or re.findall(r"^Ran (\d+) tests? across (\d+) files?\.", log, re.M)
            != [(str(required), str(suites))]
            or re.findall(r"^ *(\d+) pass$", log, re.M) != [str(passed)]
            or re.findall(r"^ *(\d+) fail$", log, re.M) != [str(len(fails))]
            # Bound the decimal field before parsing. Even an unsigned 64-bit count fits in 20 digits.
            or len(assertions) != 1 or len(assertions[0]) > 20 or int(assertions[0]) < required
            or len(errors) != len(fails)
            or any(not e.startswith(("expect(received)", "Received value must be ")) for e in errors)
            or re.search(r"^(?:\w+Error:|Unhandled| *\d+ (?:errors?|skip|todo)\b)"
                         r"|Cannot find module|timed out after \d+ms", log, re.M)):
        return invalid("abnormal Bun exit, diagnostics or incomplete test inventory", required, evidence)
    return dict(outcome="unsolved" if fails else "solved", passed=passed, required=required,
                reason="assertion failures" if fails else "all checks passed", evidence=evidence)


def attempted_verdict(run, names, suites, *, setup=None):
    """Only the bounded launcher can supply the separate lifecycle observation."""
    if not isinstance(run, Observation):
        # A bare transcript from a legacy injected runner has no independent start evidence.
        code, log = run
        return verdict(log, code, names, suites)

    marks = run.marks
    required = len(names)
    # P proves the observer loaded. C records a changed module reached by
    # setup. On the clean tree we watch specifically for removed modules,
    # which cannot emit C when Bun attempts to resolve them after deletion.
    started = marks.removeprefix(b"P")
    lifecycle = started.removeprefix(b"C")
    early = (marks in (b"P", b"PC") and setup is not None
             and (started == b"C" or setup.marks == b"PCS"))
    check(early or lifecycle.startswith(b"S"), "Bun test environment did not attest start")
    check(not lifecycle[1:].strip(b"BEA"), "invalid Bun lifecycle marker")
    result = verdict(run.log, run.code, names, suites)
    evidence = result["evidence"]
    evidence.update(attempted=True, timed_out=run.timed_out, completed_tests=marks.count(b"E"),
                    lifecycle_sha256=hashlib.sha256(marks).hexdigest())
    evidence.update(log_decoded=run.undecodable_sha256 is None, setup_submission=started.startswith(b"C"))
    if setup is not None:
        evidence.update(setup_control=True, deleted_preload=setup.marks == b"PCS",
                        setup_log_sha256=hashlib.sha256(setup.log.encode()).hexdigest())
    if run.undecodable_sha256 is not None:
        evidence["log_sha256"] = run.undecodable_sha256
    if run.timed_out:
        reason = "submission timeout"
    elif run.undecodable_sha256 is not None:
        reason = "undecodable submission output"
    elif lifecycle != b"S" + b"BE" * required + b"A":
        reason = "incomplete test execution after start"
    elif result["outcome"] == "invalid":
        reason = "submission failed to produce an exact Bun result"
    else:
        return result
    # Partial or noisy rows cannot establish a passed count, even on exit zero.
    return dict(outcome="unsolved", reason=reason, passed=0, required=required, evidence=evidence)


def module_stamp(modules):
    """Reject edits to local dependencies. Never replay them in the judge."""
    check(stat.S_ISDIR(modules.lstat().st_mode), "dependency directory replaced")
    digest = hashlib.sha256()
    for folder, dirs, files in os.walk(modules, onerror=raise_io):
        dirs.sort()
        for name in dirs + sorted(files):
            path = Path(folder) / name
            info = path.lstat()
            if stat.S_ISLNK(info.st_mode):
                check(path.resolve().is_relative_to(modules.parent), "external dependency link")
            data = (str(path.relative_to(modules)), info.st_ino, info.st_mode,
                    info.st_size, info.st_ctime_ns, info.st_mtime_ns)
            digest.update(repr(data).encode())
    return digest.hexdigest()


def fingerprint(cache):
    """Match the study's sorted dependency fingerprint, including link targets."""
    check(cache.resolve(strict=True) == cache, "redirected dependency tree")
    digest = hashlib.sha256()
    paths = []
    for folder, dirs, files in os.walk(cache, onerror=raise_io):
        for entry in dirs + files:
            paths.append((Path(folder) / entry).relative_to(cache).as_posix())
    for name in sorted(paths):
        path = cache / name
        info = path.lstat()
        if stat.S_ISDIR(info.st_mode):
            continue
        digest.update(f"{name}\0{info.st_mode & 0o111}\0".encode())
        if stat.S_ISLNK(info.st_mode):
            link = os.readlink(path)
            check(not os.path.isabs(link) and path.resolve().is_relative_to(cache),
                  "external dependency link")
            digest.update(f"link:{link}\0".encode())
        else:
            check(stat.S_ISREG(info.st_mode), "special dependency file")
            digest.update(f"{info.st_size}\0".encode())
            digest.update(path.read_bytes())
    return digest.hexdigest()


def raise_io(error):
    raise error


def environment(home, cache):
    return dict(HOME=str(home), TMPDIR=str(home), PATH=f"{cache}/bin:/usr/bin:/bin",
                BUN_CONFIG_NO_INSTALL="1", BUN_RUNTIME_TRANSPILER_CACHE_PATH="0",
                BUN_INSTALL_CACHE_DIR=str(home / "bun"), GIT_CONFIG_NOSYSTEM="1",
                GIT_CONFIG_GLOBAL="/dev/null", GIT_CEILING_DIRECTORIES=str(home.parent),
                CI="1", TZ="UTC", NODE_ENV="test", NO_COLOR="1", GOMAXPROCS="2",
                BUN_JSC_useConcurrentJIT="0")


PROFILE = """
(version 1)
(deny default)
(import "dyld-support.sb")
(allow signal (target self))
(allow sysctl-read mach-lookup process-fork)
(allow file-read* file-map-executable
       (subpath "/System/Library") (subpath "/usr/lib") (subpath "/usr/share")
       (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random")
       (subpath (param "REPO")) (subpath (param "CACHE")) (subpath (param "HOME")))
(allow file-write* (subpath (param "HOME")) (literal "/dev/null"))
(allow file-read* file-map-executable process-exec
       (literal "/bin/sh") (literal "/bin/bash") (literal "/private/var/select/sh") (literal (param "FIXTURE")))
(allow process-exec (literal (param "BUN")) (literal (param "TSGO")))
"""


# A protected preload can itself import a submitted application module.
# Observe that boundary without replacing the module, resolver or loader.
ENTRY = r"""import { writeSync } from "node:fs";
writeSync(MARKER_FD, "P");
const changed = new Set(CHANGED_FILES);
let observing = true;
Bun.plugin({
  name: "historical-setup-observer",
  setup(build) {
    build.onLoad({ filter: /\.tsx?$/ }, ({ path }) => {
      if (observing && changed.has(path)) {
        observing = false;
        writeSync(MARKER_FD, "C");
      }
    });
  },
});
export function ready() { observing = false; }
"""

# S begins test loading only after configured and explicit setup preloads.
# B/E bracket each test, A is the final suite hook.
LIFECYCLE = """import { ready } from "./grade-entry.js";
import { beforeEach, afterEach, afterAll } from "bun:test";
import { writeSync } from "node:fs";
const mark = (event) => { writeSync(MARKER_FD, event); };
beforeEach(() => mark("B"));
afterEach(() => mark("E"));
afterAll(() => mark("A"));
ready();
mark("S");
"""


# Only in the unchanged, independently extracted tree. Stop before any held
# tests run. The candidate is never executed to diagnose its own failure.
SETUP_ONLY = """import { ready } from "./grade-entry.js";
import { writeSync } from "node:fs";
ready();
writeSync(MARKER_FD, "S");
process.exit(0);
"""


def observed_config(tree):
    """Prepend one passive observer in a private config, preserving Bun's configured preload order."""
    config = tree / "bunfig.toml"
    text = config.read_text(encoding="utf-8") if config.exists() else ""
    expected = tomllib.loads(text)
    test = expected.setdefault("test", {})
    check(type(test) is dict, "invalid test configuration")
    original = test.get("preload", [])
    if type(original) is str:
        original = [original]
    check(type(original) is list and all(type(p) is str for p in original), "invalid suite preloads")
    test["preload"] = ["./.git/grade-entry.js", *original]
    line = "preload = " + json.dumps(test["preload"])
    if "preload" in tomllib.loads(text).get("test", {}):
        text, count = re.subn(r"(?m)^([ \t]*)preload\s*=[^\n]*$", lambda _: line, text)
        check(count == 1, "ambiguous suite preloads")
    elif re.search(r"(?m)^\s*\[test\]\s*(?:#.*)?$", text):
        text = re.sub(r"(?m)^[ \t]*\[test\][^\n]*$", lambda m: m.group() + "\n" + line, text)
    else:
        text += "\n[test]\n" + line + "\n"
    check(tomllib.loads(text) == expected, "test configuration drift")
    return text


def run_checked(tree, cache, home, argv, *, changes=(), setup_only=False):
    settings = dict(REPO=tree, CACHE=cache, HOME=home, FIXTURE=home / "minsky",
                    BUN=cache / "bin/bun",
                    TSGO=cache / MODULES / NATIVE_TSGO)
    args = ["/usr/bin/sandbox-exec"]
    for key, value in settings.items():
        args.extend(["-D", f"{key}={value}"])
    ancestors = set(tree.parents) | set(cache.parents)
    for i, path in enumerate(sorted(ancestors)):
        args.extend(["-D", f"P{i}={path}"])
    parents = " ".join(f'(literal (param "P{i}"))' for i in range(len(ancestors)))
    profile = PROFILE + f"(allow file-read-metadata {parents})"
    args.extend(["-p", profile, settings[argv[0]]])
    env = environment(home, cache)
    if argv[:2] == ["BUN", "test"]:
        def with_observer(fd):
            changed = [str(tree / name) for name in changes]
            entry = ENTRY.replace("MARKER_FD", str(fd)).replace("CHANGED_FILES", json.dumps(changed))
            final = SETUP_ONLY if setup_only else LIFECYCLE
            files = {"grade-entry.js": entry, "grade-lifecycle.js": final.replace("MARKER_FD", str(fd)),
                     "grade.toml": observed_config(tree)}
            for name, contents in files.items():
                with (tree / ".git" / name).open("x", encoding="utf-8") as script:
                    script.write(contents)
            return [*args, "test", "--config=./.git/grade.toml", *argv[2:],
                    "--preload", "./.git/grade-lifecycle.js"]

        return observe(with_observer, tree, env, timeout=TIMEOUT, limit=OUTPUT_LIMIT,
                       marker_limit=OUTPUT_LIMIT)
    return bounded_run([*args, *argv[1:]], tree, env)


def bounded_run(args, tree, env, *, limit=OUTPUT_LIMIT):
    """Apply the calibration's maxBuffer while draining, even without newlines."""
    deadline = time.monotonic() + TIMEOUT
    output = bytearray()
    with subprocess.Popen(args, cwd=tree, env=env, start_new_session=True,
                          stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.STDOUT) as child:
        try:
            with selectors.DefaultSelector() as selector:
                selector.register(child.stdout, selectors.EVENT_READ)
                while True:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0 or not selector.select(remaining):
                        raise subprocess.TimeoutExpired(args, TIMEOUT)
                    block = os.read(child.stdout.fileno(), min(65536, limit + 1 - len(output)))
                    if not block:
                        break
                    output.extend(block)
                    check(len(output) <= limit, "grader output limit exceeded")
            child.wait(timeout=deadline - time.monotonic())
        finally:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass  # No descendants remained.
        return child.returncode, output.decode()


def dependencies(tree, cache):
    # Trusted grader only. Workspace links must resolve against the submission.
    modules = tree / MODULES
    local = modules / "@minsky"
    local.mkdir(parents=True)
    for path in (cache / MODULES).iterdir():
        if path.name == local.name:
            for package in path.iterdir():
                (local / package.name).symlink_to(os.readlink(package))
        else:
            (modules / path.name).symlink_to(path)


def check_preloads(study, root, command, changes):
    """Prove trusted setup works on the same base, flags and dependency cache."""
    tree, home = root / "setup-base", root / "setup-home"
    tree.mkdir()
    home.mkdir()
    study.extract(tree)
    (tree / ".git").mkdir()
    dependencies(tree, study.cache)
    for name in study.tests:
        path = tree / name
        check(not path.exists(), "setup control test collision")
        path.write_text('throw Error("past the setup boundary");', encoding="utf-8")
    removed = [name for name, value in changes.items() if value is None]
    control = run_checked(tree, study.cache, home, command, changes=removed, setup_only=True)
    check(control.code == 0 and not control.timed_out and control.undecodable_sha256 is None
          and control.marks in (b"PS", b"PCS"), "trusted preload startup failed")
    return control


class Case:
    dev = True

    def __init__(self, study, folder, *, runner=run_checked):
        self.run = runner
        self.study = study
        self.held_inventory = (tuple(study.names), tuple(study.tests))
        self.folder = folder
        self.workspace = folder / "workspace"
        self.prompt = study.input("input/request.md").read_text().strip() + "\n" + INSTRUCTIONS
        self.workspace.mkdir()
        study.extract(self.workspace)
        for path in sorted(self.workspace.rglob("*"), reverse=True):
            if not visible(path.relative_to(self.workspace).as_posix()) and not path.is_dir():
                path.unlink()
            elif path.is_dir() and not any(path.iterdir()):
                path.rmdir()
        dev = self.workspace / "dev"
        dev.write_text(PUBLIC.replace("{flags}", " ".join(map(shell_quote, study.flags))))
        dev.chmod(0o700)
        self.original = inventory(self.workspace)
        # APFS copy-on-write. Never link the client's writable modules to the judge cache.
        subprocess.run(["/bin/cp", "-cR", study.cache / MODULES, self.workspace],
                       env={}, timeout=TIMEOUT, check=True)

        # Both client arms need the same compiler as the judge. The frozen
        # wrapper requires an interpreter absent from the isolated PATH.
        modules = self.workspace / MODULES
        native = modules / NATIVE_TSGO
        frozen = study.cache / MODULES / NATIVE_TSGO
        check(native.resolve() == native and native.is_file() and os.access(native, os.X_OK)
              and not native.samefile(frozen) and sha(native) == sha(frozen),
              "missing or mismatched native compiler")
        entry = modules / ".bin/tsgo"
        check(entry.parent.resolve() == entry.parent and entry.is_symlink(),
              "unexpected compiler entry point")
        entry.unlink()
        entry.symlink_to(Path("..") / NATIVE_TSGO)
        self.modules = module_stamp(modules)

    def control(self, arm):
        """Materialize the permitted part of an authenticated study delta."""
        study = self.study
        check(arm in ("reference", "partial"), "unknown control")
        check(self.original == inventory(self.workspace, exclude_modules=True), "dirty control")
        with TemporaryDirectory(dir=self.folder) as temp:
            target = Path(temp)
            study.extract(target)
            before = inventory(target)
            patch = study.input("reference.diff" if arm == "reference" else study.wrong)
            subprocess.run(["/usr/bin/git", "apply", "--binary", "--whitespace=nowarn", patch],
                           cwd=target, env=environment(target, study.cache), timeout=TIMEOUT,
                           check=True, capture_output=True)
            study.verify_tree(target, arm)
            changes = delta(before, inventory(target))
            submitted = {k: v for k, v in changes.items() if editable(k)}
            for name in list(submitted):
                for parent in Path(name).parents:
                    if str(parent) in changes:
                        submitted[str(parent)] = changes[str(parent)]
            transfer(submitted, before, target, self.workspace)

    def grade(self):
        study = self.study
        evidence = dict(base=study.case["base"], pin=study.meta["pin"], types=[])
        required = len(self.held_inventory[0])
        stage = "dependencies"
        try:
            check((tuple(study.names), tuple(study.tests)) == self.held_inventory,
                  "changed held test inventory")
            check(stat.S_ISDIR(self.workspace.lstat().st_mode), "workspace replaced")
            check(module_stamp(self.workspace / MODULES) == self.modules, "dependency edits")
            check(fingerprint(study.cache) == study.meta["deps"]["sha256"], "cache drift")
            with TemporaryDirectory(dir=self.folder) as temp:
                stage = "reset"
                tree, home = Path(temp) / "repo", Path(temp) / "home"
                tree.mkdir()
                home.mkdir()
                study.extract(tree)
                stage = "submission"
                evidence["changes"] = replay(self.original, self.workspace, tree)
                # Historical repo-root discovery looks for this marker. No history.
                (tree / ".git").mkdir()
                dependencies(tree, study.cache)
                stage = "isolation"
                fixture = home / "minsky"
                fixture.write_text("#!/bin/sh\nexit 3\n")
                fixture.chmod(0o700)
                probe = """import {readFileSync} from 'fs';
                try { readFileSync(process.argv[1]); process.exit(1) }
                catch (e) { if (!['EPERM','EACCES'].includes(e.code)) throw e }
                if (Bun.spawnSync([process.env.HOME + '/minsky']).exitCode !== 3)
                    throw Error('local shell fixture unavailable')
                console.log(Bun.version)"""
                code, output = self.run(tree, study.cache, home,
                                           ["BUN", "-e", probe, study.root / "manifest.json"])
                check(code == 0 and output.strip() == study.meta["bun"],
                      f"sandbox or runtime check failed ({code})")
                fixture.unlink()
                for project in study.projects:
                    stage = "typecheck"
                    code, log = self.run(tree, study.cache, home,
                                            ["TSGO", "--noEmit", "-p", project])
                    evidence["types"].append(dict(project=project, exit=code,
                                                   sha256=hashlib.sha256(log.encode()).hexdigest()))
                    if code or log.strip():
                        identifiers = re.findall(r"error TS(\d+):", log)
                        evidence["diagnostics"] = identifiers
                        if code in (1, 2) and identifiers:
                            return dict(outcome="unsolved", reason="TypeScript diagnostics",
                                        passed=0, required=required, evidence=evidence)
                        return invalid("typecheck did not complete cleanly", required, evidence)
                stage = "overlay"
                for name in study.tests:
                    path = tree / name
                    check(not path.exists(), "held test collision")
                    shutil.copyfile(study.input("grade/" + name), path)
                stage = "bun"
                args = ["BUN", "test", "--timeout=15000", *study.flags]
                command = args + ["./" + name for name in study.tests]
                changes = evidence["changes"]
                options = {"changes": changes} if self.run is run_checked else {}
                run = self.run(tree, study.cache, home, command, **options)
                setup = None
                # A submission may repair the very module that kept the
                # original suite from starting. Only diagnose a failed start.
                if self.run is run_checked and (run.marks == b"PC" or
                                                (run.marks == b"P" and None in changes.values())):
                    setup = check_preloads(study, Path(temp), command, changes)
                check((tuple(study.names), tuple(study.tests)) == self.held_inventory,
                      "changed held test inventory")
                result = attempted_verdict(run, study.names, len(study.tests), setup=setup)
                result["evidence"].update(evidence)
                return result
        except (ValueError, OSError, subprocess.SubprocessError, KeyError) as error:
            detail = str(error) if type(error) is ValueError else type(error).__name__
            return invalid(f"{stage}: {detail}", required, evidence)


@contextmanager
def open_case(*, manifest: Path, case_id: str, root: Path):
    """Caller owns root and confines the client to case.workspace until teardown."""
    check(not root.is_symlink() and root.is_dir() and not root.stat().st_mode & 0o077
          and not any(root.iterdir()), "expected empty private root")
    root = root.resolve()
    check(not root.is_relative_to(Path(__file__).resolve().parents[2])
          and not any((p / ".git").exists() for p in root.parents), "root inside repository")
    study = Study(manifest, case_id)
    check(not root.is_relative_to(study.root), "root inside study")
    check(fingerprint(study.cache) == study.meta["deps"]["sha256"], "cache mismatch")
    with TemporaryDirectory(dir=root) as folder:
        yield Case(study, Path(folder))
