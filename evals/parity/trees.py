"""Trees of files that a check hands to both sides, and the limits both sides hold them to.

A check of a function that reads files describes a tree as a value. Python builds it here and
the other side builds it in `harness/tree.ts`, each in a temporary folder of its own. Both
refuse the same descriptions with the same word, before anything is written or read:
`ask_refusal` here and `askRefusal` there are compared like a port with its original.

A description may hold:
  - names: paths inside the folder, parts joined by single slashes, no part empty, `.` or `..`;
  - values: a str or bytes (a file with that content), None (a folder), or a list of one str
    (a link to the path named);
  - link targets: relative, with every `..` part first and plain parts after them, never
    climbing above the folder. A target therefore climbs only through the real folders its
    link lies in, and never through another link;
  - nothing below a file or a link, so nothing is written through a link.

What is asked of a tree stays in the same folder. The root is text added to the folder's path:
'' or a path that starts with a slash. A name asked for is relative. Neither climbs above the
folder, and neither has a `..` after a part that is a link, where it would lead out of the tree.
"""

import os

FOLDER, FILE, LINK = 'folder', 'file', 'link'


class TreeRefused(Exception):
    """A description the checks may not use. It is no answer of the benchmark."""


def _utf8(text):
    try:
        text.encode()
    except UnicodeEncodeError:
        return False
    return True


def _plain(parts):
    return not any(part in ('', '.', '..') for part in parts)


def _name_parts(name):
    """The parts of a name in a tree, or None when it is no plain relative path."""
    if not isinstance(name, str) or '\0' in name or not _utf8(name):
        return None
    parts = name.split('/')
    return parts if _plain(parts) else None


def _target_stays(target, depth):
    """Whether a link that lies `depth` folders deep may point at `target`."""
    if not isinstance(target, str) or target == '' or '\0' in target or not _utf8(target):
        return False
    parts = target.split('/')
    climbs = 0
    while climbs < len(parts) and parts[climbs] == '..':
        climbs += 1
    return climbs <= depth and _plain(parts[climbs:])


def _kind(held, depth):
    """What a name holds, or the word for what is wrong with it."""
    if held is None:
        return FOLDER
    if isinstance(held, bytes):
        return FILE
    if isinstance(held, str):
        return FILE if _utf8(held) else 'content'
    if isinstance(held, list) and len(held) == 1:
        return LINK if _target_stays(held[0], depth) else 'target'
    return 'kind'


def _kinds(tree):
    """What every name of a tree holds, and None; or None and the word for what is wrong."""
    if not isinstance(tree, dict):
        return None, 'tree'
    kinds = {}
    for name, held in tree.items():
        parts = _name_parts(name)
        if parts is None:
            return None, 'name'
        kind = _kind(held, len(parts) - 1)
        if kind not in (FOLDER, FILE, LINK):
            return None, kind
        kinds[name] = kind
    for name in kinds:
        parts = name.split('/')
        if any(kinds.get('/'.join(parts[:end])) in (FILE, LINK) for end in range(1, len(parts))):
            return None, 'below'
    return kinds, None


def _walk(kinds, text, place):
    """Where the parts of `text` lead from a place in the tree, or None when they lead out."""
    stack, through_link = list(place[0]), place[1]
    for part in text.split('/'):
        if part in ('', '.'):
            continue
        if part == '..':
            if through_link or not stack:
                return None
            stack.pop()
            continue
        stack.append(part)
        through_link = through_link or kinds.get('/'.join(stack)) == LINK
    return stack, through_link


def _asked(relpaths):
    """The names a loop over `relpaths` goes through; none for a value no such loop reads."""
    if isinstance(relpaths, (str, list, tuple, set, frozenset, dict)):
        return list(relpaths)
    return []


def refusal(tree):
    """The word for what is wrong with a described tree, or None when it may be built."""
    return _kinds(tree)[1]


def ask_refusal(tree, root, relpaths):
    """The word for what is wrong with a tree, a root or the names asked under it, or None.

    Only what could lead out of the folder is refused. A name that is no str is left to the
    function under test, which raises for it before it reads anything.
    """
    kinds, word = _kinds(tree)
    if word is not None:
        return word
    if not isinstance(root, str) or (root != '' and not root.startswith('/')):
        return 'root'
    place = _walk(kinds, root, ([], False))
    if place is None:
        return 'root'
    for name in _asked(relpaths):
        if isinstance(name, str) and (name.startswith('/') or _walk(kinds, name, place) is None):
            return 'asked'
    return None


def build_tree(folder, tree):
    """Writes a described tree into `folder`, a fresh folder, or raises TreeRefused."""
    word = refusal(tree)
    if word is not None:
        raise TreeRefused(word)
    for name, held in tree.items():
        path = os.path.join(folder, name)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        if held is None:
            os.makedirs(path, exist_ok=True)
        elif isinstance(held, list):
            os.symlink(held[0], path)
        else:
            with open(path, 'wb') as out:
                out.write(held.encode() if isinstance(held, str) else held)
