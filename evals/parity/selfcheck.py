"""Functions the tests of the oracle call to check the oracle itself.

None of them is a reference for a port: each exists to make one property of the oracle visible
from the TypeScript side.
"""

import builtins
import json
import os
import subprocess
import tomllib


def stdin_is_empty():
    """Whether file descriptor 0 holds nothing, as the called code sees it. A waiting request
    would be readable here if the oracle left its own input in reach."""
    return os.read(0, 1) == b""


def one_line(value): return value


def bases(name):
    """An exception class of Python or its standard library and the classes it derives from,
    nearest first, by name. The table in `py/values.ts` is compared with this."""
    homes = (builtins, json, subprocess, tomllib)
    kind = next(getattr(home, name) for home in homes if hasattr(home, name))
    return [base.__name__ for base in kind.__mro__ if base is not object]


def never_called():
    return None


def keep(value, into):
    """Changes an argument that tests pass by keyword."""
    into.append(value)
    return len(into)
