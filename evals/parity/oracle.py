"""Answer "what does the Python code return for this input?" over JSON lines.

Run from `evals/` as `python -m parity.oracle`. Each line on stdin is one request and gets exactly
one line on stdout, in order. Values cross in the format of `parity/wire.py`.

Requests:

    {"op": "hello"}
        -> {"ok": true, "python": "3.13.x", "hashSeed": "..."}

    {"op": "call", "module": "accounting", "sysPath": ["agent"], "fn": "codex_usage",
     "args": [...], "kwargs": {...}}
        -> {"ok": true, "value": <wire>, "argsAfter": [<wire>, ...]}
        -> {"ok": false, "error": {"type": "KeyError", "message": "...", "mro": [...]},
            "argsAfter": [...]}
        `sysPath` entries are relative to `evals/` and are put in front of the import path, so a
        module is imported the way the benchmark imports it. `fn` may be a dotted attribute path.
        `argsAfter` is the arguments as they are after the call, so a function that changes its
        input is compared on that too.

    {"op": "cover", "path": "agent/accounting.py"}
        Start recording which lines of that file run inside the functions later calls name.
        Reading the arguments and writing the result are not recorded.
    {"op": "covered"}
        -> {"ok": true, "functions": {"codex_usage": {"lines": [...], "hit": [...]}, ...}}
        Stop recording and report, per function, the lines it has and the lines that ran.

A request the oracle itself cannot serve (unknown op, a result it cannot encode, a module that
does not import, a module it refuses) is answered with {"ok": false, "oracle": "<reason>"}. That
is a fault of the harness and never a result to compare.

Only two kinds of module are called: a file of the benchmark (anything that resolves to a path
under `evals/`), and the standard-library modules in STDLIB_REFERENCES, whose functions are the
reference for the compatibility helpers. Any other module is refused before it is imported. This
guards against a mistyped target, not against hostile input: a benchmark function is called as
it is, with whatever it does.

Anything the called code prints goes to stderr: stdout carries only the protocol.
"""

import hashlib
import importlib
import importlib.util
import json
import os
import platform
import sys

from parity import wire

EVALS = os.path.realpath(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

# Standard-library modules whose functions are references in their own right.
STDLIB_REFERENCES = frozenset({"builtins", "copy", "json", "operator"})
# Built-ins that run or load what they are handed. No comparison needs them.
REFUSED_BUILTINS = frozenset(
    {"__import__", "breakpoint", "compile", "eval", "exec", "input", "open"}
)


class Refused(Exception):
    """The request names a module or function the oracle does not call."""


class Coverage:
    """Line coverage of one source file, limited to the bodies of its functions."""

    def __init__(self, path):
        self.path = os.path.realpath(os.path.join(EVALS, path))
        self.hit = set()
        with open(self.path, encoding="utf-8") as handle:
            self.functions = self.function_lines(compile(handle.read(), self.path, "exec"))

    @staticmethod
    def function_lines(module_code):
        found = {}
        pending = [(None, module_code)]
        while pending:
            owner, code = pending.pop()
            name = code.co_qualname if owner is not None else None
            if name is not None:
                lines = {line for _, _, line in code.co_lines() if line is not None}
                lines.discard(code.co_firstlineno)
                found.setdefault(name, set()).update(lines)
            for const in code.co_consts:
                if hasattr(const, "co_lines"):
                    pending.append((code, const))
        return found

    def trace(self, frame, event, arg):
        if os.path.realpath(frame.f_code.co_filename) != self.path:
            return None
        return self.line

    def line(self, frame, event, arg):
        if event == "line":
            self.hit.add(frame.f_lineno)
        return self.line

    def report(self):
        return {
            name: {"lines": sorted(lines), "hit": sorted(lines & self.hit)}
            for name, lines in sorted(self.functions.items())
        }


class Oracle:
    def __init__(self):
        self.coverage = None

    def load(self, name, sys_path, fn):
        for entry in reversed(sys_path):
            absolute = os.path.join(EVALS, entry)
            if absolute not in sys.path:
                sys.path.insert(0, absolute)
        self.check(name, fn)
        return importlib.import_module(name)

    @staticmethod
    def check(name, fn):
        """Raise Refused unless the module is a named reference or a file of the benchmark."""
        top = name.split(".")[0]
        if top in STDLIB_REFERENCES:
            if top == "builtins" and fn.split(".")[0] in REFUSED_BUILTINS:
                raise Refused(f"builtins.{fn} runs or loads what it is handed")
            return
        # Looking up a top-level name imports nothing.
        spec = importlib.util.find_spec(top)
        if spec is None:
            raise Refused(f"no module named {top!r}")
        places = [spec.origin] if spec.has_location else list(spec.submodule_search_locations or [])
        if not places or not all(Oracle.is_benchmark_file(place) for place in places):
            raise Refused(f"{name} is neither a file under evals/ nor a named reference module")

    @staticmethod
    def is_benchmark_file(place):
        """Under `evals/`, and not in the environment uv keeps there (`evals/.venv`)."""
        real = os.path.realpath(place)
        installed = os.path.realpath(sys.prefix) + os.sep
        return real.startswith(EVALS + os.sep) and not real.startswith(installed)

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
        target = self.load(request["module"], request.get("sysPath", []), request["fn"])
        for name in request["fn"].split("."):
            target = getattr(target, name)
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
            return {"ok": False, "error": error, "argsAfter": self.encoded(args)}
        return {"ok": True, "value": wire.encode(value), "argsAfter": self.encoded(args)}

    @staticmethod
    def encoded(args):
        out = []
        for arg in args:
            try:
                out.append(wire.encode(arg))
            except wire.Unencodable as err:
                out.append({"unencodable": str(err)})
        return out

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
    # Keep a private handle on the real stdout for the protocol, then point file descriptor 1 at
    # stderr so that a print in the called code, or in a process it starts, cannot corrupt a reply.
    protocol = os.fdopen(os.dup(1), "w", encoding="ascii")
    os.dup2(2, 1)
    sys.stdout = sys.stderr
    oracle = Oracle()
    for line in sys.stdin:
        if not line.strip():
            continue
        protocol.write(json.dumps(oracle.answer(line), ensure_ascii=True) + "\n")
        protocol.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main())
