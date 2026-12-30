"""What the checks of agent/golang.py, agent/js_profiles.py and agent/profile.py need around them.

The oracle carries values: no files, no compiled patterns, no dataclass and no module constants.
Each function here turns values into what the benchmark takes, or reads what the benchmark reads,
and hands the result back as a value. None of them decides a result.

A check of a function that reads files describes a tree (parity/trees.py). It is built in a
temporary folder that the function is pointed at, and a tree or a task name that could lead out
of that folder is refused before anything is built.
"""

import contextlib
import hashlib
import importlib.util
import json
import os
import re
import tempfile
import types
from dataclasses import asdict
from pathlib import Path
from unittest import mock

from agent import golang, js_profiles, profile

from parity import trees

MODULES = {'golang': golang, 'js_profiles': js_profiles, 'profile': profile}
SUITE, RECORDS = 'suite', 'records'
# What stands for the temporary folder in a value that names it.
FOLDER = '<folder>'


def constants(module):
    """Every public name of a module that is a value: no function, class or module."""
    return {name: _plain(value) for name, value in vars(MODULES[module]).items()
            if not name.startswith('_') and not callable(value) and not isinstance(value, types.ModuleType)}


def _plain(value):
    """A pattern as its text and flags, a path from the folder that holds `evals/`, and every
    other value as it is."""
    if isinstance(value, re.Pattern):
        return [value.pattern, bool(value.flags & re.M), bool(value.flags & re.I)]
    if isinstance(value, Path):
        return str(value.relative_to(profile.ROOT.parent))
    if isinstance(value, dict):
        return {key: _plain(held) for key, held in value.items()}
    return value


@contextlib.contextmanager
def _built(tree, task):
    """A folder that holds the tree. The benchmark's own folders point into it meanwhile."""
    word = trees.refusal(tree)
    if word is not None:
        raise trees.TreeRefused(word)
    if '..' in task.split('/'):
        raise trees.TreeRefused('asked')
    with tempfile.TemporaryDirectory() as folder:
        trees.build_tree(folder, tree)
        with (mock.patch.object(profile, 'SUITE', Path(folder)/SUITE),
              mock.patch.object(profile, 'RECORDS', Path(folder)/RECORDS)):
            yield Path(folder)


def resolve(tree, task):
    """The fields of `profile.resolve(task, suite)`, and the text of its record."""
    with _built(tree, task) as folder:
        resolved = profile.resolve(task, suite=folder/SUITE)
        return [asdict(resolved), resolved.to_json(), str(resolved.path.relative_to(folder))]


def resolve_pinned(suite, task):
    """The fields of `profile.resolve` for a task of the pinned suite, which lies in `suite`."""
    return asdict(profile.resolve(task, suite=suite))


def stale_now(text):
    """The stale field of a preflight record compared with itself and the toolchain its repository
    has now, or a word when there is no such toolchain."""
    data = json.loads(text)
    tool = profile.TOOLCHAINS.get(data.get('repository'))
    if tool is None:
        return 'no toolchain'
    fields = {key: value for key, value in data.items() if key in profile.Profile.__dataclass_fields__}
    return profile.stale_field(data, profile.Profile(**{**fields, **tool}))


def stale_record(name, sha256):
    """`stale_now` of the preflight record of that name in the benchmark's own folder. The caller
    names the text it means by its hash, so that an answer is never about another text."""
    if name != Path(name).name:
        raise ValueError(name)
    text = (profile.RECORDS/f'{name}.json').read_bytes()
    if hashlib.sha256(text).hexdigest() != sha256:
        raise ValueError(f'another text: {name}')
    return stale_now(text.decode())


def load(tree, task):
    """The fields of `profile.load(task)`."""
    with _built(tree, task):
        return asdict(profile.load(task))


def task_memory_mb(tree, task):
    """`profile.task_memory_mb(task)`."""
    with _built(tree, task):
        return profile.task_memory_mb(task)


def stale_field(data, fresh):
    """`profile.stale_field` with the fresh profile given by its fields."""
    return profile.stale_field(data, types.SimpleNamespace(**fresh))


def dev_memory_mb(repository):
    """`profile.dev_memory_mb` for a profile of that repository."""
    return profile.dev_memory_mb(types.SimpleNamespace(repository=repository))


def colocated_test(repository, roots, path):
    """`profile.colocated_test` for a profile of that repository, or for one that names none."""
    named = {} if repository is None else {'repository': repository}
    return profile.colocated_test(types.SimpleNamespace(roots=roots, **named), path)


def synced(roots, assets):
    """`profile.synced` for a profile with those roots."""
    return profile.synced(types.SimpleNamespace(roots=roots, assets=assets))


def host(path):
    """`profile.host(path)`, from the folder that holds `evals/`, or as it is when outside it."""
    return os.path.relpath(profile.host(path), profile.ROOT.parent)


def suite_folder(tree, named, home, cwd):
    """`SUITE` of `profile` loaded with `MINSKY_EVALS_SUITE` set to `named`, in the folder `cwd` and
    with `home` as the home folder. `<folder>` stands for the folder of the tree in all of them."""
    word = trees.refusal(tree)
    if word is not None:
        raise trees.TreeRefused(word)
    with tempfile.TemporaryDirectory() as made:
        folder = os.path.realpath(made)
        trees.build_tree(folder, tree)
        settings = {'MINSKY_EVALS_SUITE': named.replace(FOLDER, folder), 'HOME': home.replace(FOLDER, folder)}
        with mock.patch.dict(os.environ, settings), contextlib.chdir(cwd.replace(FOLDER, folder)):
            spec = importlib.util.spec_from_file_location('profile_loaded_again', profile.__file__)
            again = importlib.util.module_from_spec(spec)
            with mock.patch.dict('sys.modules', profile_loaded_again=again):
                spec.loader.exec_module(again)
            return str(again.SUITE).replace(folder, FOLDER).replace(str(profile.ROOT), '<evals>')
