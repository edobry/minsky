"""Answer "what does the Python code return for this input?" over JSON lines.

Run from `evals/` as `python -m parity.oracle`. Each line on stdin is one request and gets exactly
one line on stdout, in order. Values cross in the format of `parity/wire.py`.

Requests:

    {"op": "hello"}
        -> {"ok": true, "python": "3.13.x", "hashSeed": "..."}

    {"op": "call", "module": "accounting", "sysPath": ["agent"], "fn": "codex_usage",
     "args": [...], "kwargs": {...}}
        -> {"ok": true, "value": <wire>, "argsAfter": [...], "kwargsAfter": {...}, "file": "..."}
        -> {"ok": false, "error": {"type": "KeyError", "message": "...", "mro": [...]},
            "argsAfter": [...], "kwargsAfter": {...}, "file": "..."}
        `sysPath` entries are relative to `evals/` and are searched before `evals/` itself, so a
        module is imported the way the benchmark imports it. `fn` may be a dotted attribute path.
        `argsAfter` and `kwargsAfter` are the arguments as they are after the call, so a function
        that changes its input is compared on that too. `file` is the file the module was loaded
        from, relative to `evals/`, and null for a module of Python itself.

    {"op": "cover", "path": "agent/accounting.py"}
        Start recording which lines of that file run inside the functions later calls enter.
        Reading the arguments and writing the result are not recorded.
    {"op": "covered"}
        -> {"ok": true, "functions": {"codex_usage": {"lines": [...], "hit": [...]}, ...}}
        Stop recording and report, for every function of the file, the lines it has and the
        lines that ran. A function no call entered has an empty `hit`. Entering a function counts
        as reaching its first line, so a body written on one line is reported like any other.

A request the oracle itself cannot serve (unknown op, a result it cannot encode, a module that
does not import, a call it refuses) is answered with {"ok": false, "oracle": "<reason>"}. That is
a fault of the harness and never a result to compare.

What is called, and what is refused before anything is imported or run:

  - The module is a file of the benchmark (it resolves to a path under `evals/`) or one of the
    standard-library modules in STDLIB_REFERENCES, whose functions are the reference for the
    compatibility helpers. Any other module is refused.
  - A benchmark module comes from the file this request's own search order gives: its `sysPath`
    entries in order, then `evals/`. Several folders hold a module of the same bare name
    (`score.py`, `run.py`), and Python keeps the first one a process imported. A request for the
    other one is refused; start another oracle for it.
  - No step of a dotted `fn` may be a module (`accounting` with `json.loads` is refused: name
    `json`). In a benchmark module the first step must also be defined in the module named, not
    imported into it. A standard-library module is not held to that: `operator.add` comes from
    `_operator`, and a dotted `fn` there names a method of a built-in type (`dict.get`,
    `str.splitlines`).
  - The built-ins in REFUSED_BUILTINS are refused under any spelling that reaches them.

This guards against a mistyped target, not against hostile input: a benchmark function is called
as it is, with whatever it does.

The called code sees an empty stdin, and anything it prints goes to stderr: the pipes that carry
the protocol are out of its reach, and out of the reach of a process it starts.
"""

import builtins
import hashlib
import importlib
import importlib.machinery
import importlib.util
import json
import os
import platform
import sys
import types

from parity import wire

EVALS = os.path.realpath(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

# Standard-library modules whose functions are references in their own right.
STDLIB_REFERENCES = frozenset({"builtins", "copy", "json", "operator", "tomllib"})
# Built-ins that run or load what they are handed. No comparison needs them.
REFUSED_BUILTINS = frozenset(
    {"__import__", "breakpoint", "compile", "eval", "exec", "input", "open"}
)
REFUSED_OBJECTS = tuple(getattr(builtins, name) for name in sorted(REFUSED_BUILTINS))
# Set on the code of a function and not on the body of a class (`inspect.CO_OPTIMIZED`).
CO_OPTIMIZED = 0x1


class Refused(Exception):
    """The request names a module or function the oracle does not call."""


class Coverage:
    """Line coverage of one source file, per function."""

    def __init__(self, path):
        self.path = os.path.realpath(os.path.join(EVALS, path))
        self.hit = {}
        self.same_file = {}
        with open(self.path, encoding="utf-8") as handle:
            self.functions = self.function_lines(compile(handle.read(), self.path, "exec"))

    @staticmethod
    def function_lines(module_code):
        """The lines of every function, lambda and generator expression, by qualified name."""
        found = {}
        pending = [module_code]
        while pending:
            code = pending.pop()
            # The module's own code and the body of a class run on import, not in a call.
            if code is not module_code and code.co_flags & CO_OPTIMIZED:
                lines = {line for _, _, line in code.co_lines() if line is not None}
                found.setdefault(code.co_qualname, set()).update(lines)
            for const in code.co_consts:
                if hasattr(const, "co_lines"):
                    pending.append(const)
        return found

    def in_file(self, filename):
        known = self.same_file.get(filename)
        if known is None:
            known = self.same_file[filename] = os.path.realpath(filename) == self.path
        return known

    def trace(self, frame, event, arg):
        if not self.in_file(frame.f_code.co_filename):
            return None
        # Python reports no line event for the line a function starts on. Entering it counts as
        # reaching that line, which is the only line of a body written on one line.
        self.hit.setdefault(frame.f_code.co_qualname, set()).add(frame.f_lineno)
        return self.line

    def line(self, frame, event, arg):
        if event == "line":
            self.hit.setdefault(frame.f_code.co_qualname, set()).add(frame.f_lineno)
        return self.line

    def report(self):
        return {
            name: {"lines": sorted(lines), "hit": sorted(lines & self.hit.get(name, set()))}
            for name, lines in sorted(self.functions.items())
        }


class Oracle:
    def __init__(self):
        self.coverage = None

    @staticmethod
    def check(name, fn):
        """Raise Refused for what a request's own words rule out, before any import."""
        if name.split(".")[0] == "builtins" and fn.split(".")[0] in REFUSED_BUILTINS:
            raise Refused(f"builtins.{fn} runs or loads what it is handed")

    @staticmethod
    def places(spec):
        """Where a module spec points: its file, or the folders of a package without one."""
        if spec is None:
            return []
        if spec.has_location and spec.origin:
            return [os.path.realpath(spec.origin)]
        return sorted(os.path.realpath(place) for place in spec.submodule_search_locations or [])

    @staticmethod
    def is_benchmark_file(place):
        """Under `evals/`, and not in the environment uv keeps there (`evals/.venv`)."""
        real = os.path.realpath(place)
        installed = os.path.realpath(sys.prefix) + os.sep
        return real.startswith(EVALS + os.sep) and not real.startswith(installed)

    def load(self, name, sys_path):
        """Import the module, and return it with its file relative to `evals/` (None: stdlib)."""
        top = name.split(".")[0]
        if top in STDLIB_REFERENCES:
            return importlib.import_module(name), None
        entries = [os.path.join(EVALS, entry) for entry in sys_path]
        # Looking up a top-level name imports nothing.
        wanted = self.places(importlib.machinery.PathFinder.find_spec(top, [*entries, EVALS]))
        if not wanted or not all(self.is_benchmark_file(place) for place in wanted):
            raise Refused(f"{name} is neither a file under evals/ nor a named reference module")
        # This request's folders are searched first. What Python would now import, or has
        # imported under this name already, must be what this request asks for.
        sys.path[:] = [*entries, *(entry for entry in sys.path if entry not in entries)]
        try:
            found = self.places(importlib.util.find_spec(top))
        except ValueError:
            found = []
        if found != wanted:
            raise Refused(
                f"{top} resolves to {found or 'nothing'} in this process and this request asks "
                f"for {wanted}: one oracle serves one file per module name, start another for it"
            )
        module = importlib.import_module(name)
        origin = getattr(module, "__file__", None)
        if origin is None or not self.is_benchmark_file(origin):
            raise Refused(f"{name} has no file under evals/")
        return module, os.path.relpath(os.path.realpath(origin), EVALS)

    @staticmethod
    def target(module, fn, benchmark):
        """The callable a dotted `fn` names inside `module`."""
        found = module
        for index, name in enumerate(fn.split(".")):
            found = getattr(found, name)
            if isinstance(found, types.ModuleType):
                raise Refused(f"{fn} reaches the module {found.__name__}: name that module")
            defined_in = getattr(found, "__module__", None)
            if index == 0 and benchmark and defined_in != module.__name__:
                raise Refused(
                    f"{name} is not defined in {module.__name__} (it comes from {defined_in}): "
                    "name the module that defines it"
                )
        if any(found is refused for refused in REFUSED_OBJECTS):
            raise Refused(f"{fn} is a built-in that runs or loads what it is handed")
        return found

    def hello(self, request):
        return {
            "ok": True,
            "python": platform.python_version(),
            "hashSeed": os.environ.get("PYTHONHASHSEED", "random"),
        }

    def sha256(self, request):
        with open(os.path.join(EVALS, request["path"]), "rb") as handle:
            return {"ok": True, "sha256": hashlib.sha256(handle.read()).hexdigest()}

    def cover(self, request):
        self.coverage = Coverage(request["path"])
        return {"ok": True}

    def covered(self, request):
        coverage, self.coverage = self.coverage, None
        if coverage is None:
            return {"ok": False, "oracle": "covered without cover"}
        return {"ok": True, "functions": coverage.report()}

    def call(self, request):
        self.check(request["module"], request["fn"])
        module, file = self.load(request["module"], request.get("sysPath", []))
        target = self.target(module, request["fn"], file is not None)
        args = [wire.decode(arg) for arg in request.get("args", [])]
        kwargs = {key: wire.decode(arg) for key, arg in request.get("kwargs", {}).items()}
        try:
            sys.settrace(self.coverage.trace if self.coverage else None)
            try:
                value = target(*args, **kwargs)
            finally:
                sys.settrace(None)
        except KeyboardInterrupt:
            raise
        except BaseException as err:  # a port must reproduce SystemExit and custom base errors too
            kind = type(err)
            error = {
                "type": kind.__name__,
                "message": str(err),
                "mro": [base.__name__ for base in kind.__mro__ if base is not object],
            }
            return {"ok": False, "error": error, **self.after(args, kwargs, file)}
        return {"ok": True, "value": wire.encode(value), **self.after(args, kwargs, file)}

    @classmethod
    def after(cls, args, kwargs, file):
        return {
            "argsAfter": [cls.encoded(arg) for arg in args],
            "kwargsAfter": {key: cls.encoded(arg) for key, arg in kwargs.items()},
            "file": file,
        }

    @staticmethod
    def encoded(arg):
        try:
            return wire.encode(arg)
        except wire.Unencodable as err:
            return {"unencodable": str(err)}

    def answer(self, line):
        try:
            request = json.loads(line)
            handler = {
                "hello": self.hello,
                "sha256": self.sha256,
                "cover": self.cover,
                "covered": self.covered,
                "call": self.call,
            }.get(request.get("op"))
            if handler is None:
                return {"ok": False, "oracle": f"unknown op {request.get('op')!r}"}
            return handler(request)
        except KeyboardInterrupt:
            raise
        except Refused as err:
            return {"ok": False, "oracle": f"refused: {err}"}
        except BaseException as err:
            return {"ok": False, "oracle": f"{type(err).__name__}: {err}"}


def main():
    # Keep private handles on the real stdin and stdout for the protocol, then point file
    # descriptor 0 at an empty input and 1 at stderr. The called code, or a process it starts,
    # can then neither take a waiting request off the pipe nor write into a reply.
    requests = os.fdopen(os.dup(0), "r", encoding="utf-8")
    protocol = os.fdopen(os.dup(1), "w", encoding="ascii")
    empty = os.open(os.devnull, os.O_RDONLY)
    os.dup2(empty, 0)
    os.close(empty)
    os.dup2(2, 1)
    sys.stdout = sys.stderr
    oracle = Oracle()
    for line in requests:
        if not line.strip():
            continue
        protocol.write(json.dumps(oracle.answer(line), ensure_ascii=True) + "\n")
        protocol.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main())
