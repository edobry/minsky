"""Expressions of Python that one oracle call cannot spell.

The oracle calls one function with values and hands back a value. `list(reversed(x))` is two
calls, and a `Path` is no value the wire carries. Each function here is one such expression,
written as the benchmark writes it, with nothing added: the compatibility helpers under
`parity/py/` are checked against them.
"""

import io
import tempfile
from pathlib import Path


def reversed_list(value):
    """`reversed(value)`, as a list."""
    return list(reversed(value))


def joined_path(root, rel):
    """`Path(root) / rel`, as text."""
    return str(Path(root) / rel)


def relative_path(path, root):
    """`Path(path).relative_to(root)`, as text."""
    return str(Path(path).relative_to(root))


def sorted_paths(names):
    """The order `sorted` puts paths in."""
    return [str(path) for path in sorted(Path(name) for name in names)]


def text_of(data):
    """The text `Path.read_text(encoding='utf-8')` gives for a file that holds `data`, without
    the file: bytes decoded as Python's text mode decodes them."""
    return io.TextIOWrapper(io.BytesIO(data), encoding='utf-8').read()


def read_text(data):
    """`Path(file).read_text(encoding='utf-8')` of a file that holds `data`."""
    with tempfile.TemporaryDirectory() as folder:
        file = Path(folder) / 'file'
        file.write_bytes(data)
        return file.read_text(encoding='utf-8')
