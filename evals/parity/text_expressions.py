"""Expressions over text that one oracle call cannot spell, like those of `expressions.py`.

A compiled pattern, a path and a sort key are no values the wire carries. Each function here is
one expression written as the benchmark writes it, with nothing added: the compatibility helpers
under `parity/py/` are checked against them.
"""

import operator
import re
from pathlib import Path

FLAGS = {'': 0, 'M': re.M, 'I': re.I, 'MI': re.M | re.I}
REPLACEMENT = '<>'
KEYS = {'len': len, 'neg': operator.neg, 'str': str, 'first': operator.itemgetter(0)}
EVERY_CHARACTER = ''.join(map(chr, range(0x110000)))


def regex(op, pattern, flags, text):
    """What one operation of a compiled pattern gives: the whole match and its groups for
    `match`, `search` and `fullmatch`, the pieces or the text for the others."""
    compiled = re.compile(pattern, FLAGS[flags])
    if op == 'sub':
        return compiled.sub(REPLACEMENT, text)
    found = getattr(compiled, op)(text)
    if op in ('findall', 'split'):
        return found
    return None if found is None else [found.group(), *found.groups()]


def character_ranges(name):
    """Every character of one class as [first, last] pairs of code points. `name` is a class of
    `re` (`\\d`, `\\w`, `\\s`), the name of a test of `str`, or `re.I` and one letter."""
    if name == 'isprintable':
        members = bytes(map(str.isprintable, EVERY_CHARACTER))
    elif name == 'strip':
        members = bytes(map(operator.not_, map(str.strip, EVERY_CHARACTER)))
    else:
        pattern, flags = (name[-1], re.I) if name.startswith('re.I') else (name, 0)
        runs = re.finditer(f'(?:{pattern})+', EVERY_CHARACTER, flags)
        return [[run.start(), run.end() - 1] for run in runs]
    return [[run.start(), run.end() - 1] for run in re.finditer(b'\x01+', members)]


def sorted_by(items, key, reverse):
    """`sorted(items, key=..., reverse=...)` with the key function of that name."""
    return sorted(items, key=KEYS.get(key), reverse=reverse)


def path_name(text):
    """`Path(text).name`."""
    return Path(text).name
