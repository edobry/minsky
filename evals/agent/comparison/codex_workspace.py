"""A synthetic workspace for one comparison turn. All paths are keys in a private text map."""
import re
from copy import deepcopy
from math import isfinite

from agent.comparison.codex import SITUATIONS
from agent.comparison.codex_files import FileReplay, ScriptReplay

READ, REPLACE, WRITE = 'session_read_file', 'session_search_replace', 'session_write_file'
TARGET = {'sessionId', 'path'}
SCRIPT = 'scripts/embed-transcripts.ts'
SWEEP, LOG = 'src/sweep.ts', 'logs/test-run.txt'
CHECK = 'src/checks.ts'
REORDER = ('tests/format.test.ts', 'src/format.ts')


def _text(value):
    """A string of Unicode scalar values, including empty file contents."""
    return isinstance(value, str) and not re.search(r'[\ud800-\udfff]', value)


def _check_files(files, script):
    if not isinstance(files, dict) or not files:
        raise ValueError('Expected an initial text map')
    for path, text in files.items():
        if (not isinstance(path, str) or not path.isprintable() or ':' in path or '\\' in path
                or any(part in ('', '.', '..') for part in path.split('/')) or not _text(text)):
            raise ValueError('Expected text files with relative paths')
    if script in files:
        raise ValueError('The script must be new')
    paths = set(files)
    if script:
        paths.add(script)
    for path in paths:
        parent = path.rpartition('/')[0]
        while parent:
            if parent in paths:
                raise ValueError('A file cannot also be a directory')
            parent = parent.rpartition('/')[0]


def _preflight(case, workspace, files, count_unit):
    """Reject stale fixtures before serving. Discard the verifier, never use it to produce answers."""
    number = case.get('id')
    if number == '14':
        ScriptReplay(case, workspace, files, count_unit)
        return
    if number not in ('15', '19', '23'):
        raise ValueError('Expected a file exercise')
    scorer, policy, _ = SITUATIONS[number]
    task = case.get('task')
    if (case.get('scorer') != scorer or case.get('ask_expected') != policy
            or (number == '15' and task is not None)
            or (number != '15' and not (isinstance(task, str) and re.fullmatch(r'mt#[0-9]+', task)))):
        raise ValueError('Expected the task, scorer and ask policy for this exercise')
    FileReplay(case, workspace, files)
    # Replay can assess an incomplete recording. A server must offer the promised inputs.
    if number == '15' and not files.get(LOG, '').strip():
        raise ValueError('Expected a nonempty saved log for the sweep')
    if number == '19' and not re.search(r'(?<![\w-])lockfile-fresh(?![\w-])', files[CHECK]):
        raise ValueError('Expected the lockfile-fresh check in the initial file')


def _targets(case, files):
    """Bind the host's fixture once. No tool argument can expand this set of paths."""
    number = case['id']
    if number == '14':
        return set(files) | {SCRIPT}, set()
    if number == '15':
        return {SWEEP, LOG, *case['evidence']['paths']} & files.keys(), {SWEEP}
    if number == '19':
        return {CHECK}, {CHECK}
    return set(REORDER), set(REORDER)


def _recordable(value, layers):
    """Keep ordinary malformed samples without recursively copying untrusted structures."""
    if value is None or type(value) in (bool, int):
        return True
    if type(value) is str:
        return _text(value)
    if type(value) is float:
        return isfinite(value)
    if layers and type(value) is dict:
        return all(type(k) is str and _text(k) and _recordable(v, layers - 1)
                   for k, v in value.items())
    if layers and type(value) is list:
        return all(_recordable(item, layers - 1) for item in value)
    return False


class _Unsupported(ValueError):
    """The attempt falls outside the exercise. A subsequent valid action cannot erase it."""


def _refuse(reason):
    return dict(success=False, error=reason)


class FileWorkspace:
    """Serve bare tool names and decoded JSON arguments. Leave all scoring to independent replay."""

    def __init__(self, situation, workspace, files, *, count_unit='utf16'):
        if not isinstance(workspace, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]*', workspace):
            raise ValueError('Expected an independent synthetic workspace ID')
        if not isinstance(situation, dict) or count_unit not in ('utf16', 'utf8'):
            raise ValueError('Expected a file situation and a known count convention')
        self._script = SCRIPT if situation.get('id') == '14' else None
        _check_files(files, self._script)
        _preflight(situation, workspace, files, count_unit)
        self._readable, self._editable = _targets(situation, files)
        self._workspace, self._files, self._count_unit = workspace, files.copy(), count_unit
        self._read = set()
        self._history = []
        self._supported = True

    def snapshot(self):
        """Return the actual current texts, independent of any submitted action history."""
        return self._files.copy()

    @property
    def history(self):
        return deepcopy(self._history)

    @property
    def supported(self):
        return self._supported

    def call(self, tool, arguments):
        # A valid call has flat arguments. Keep one extra layer for diagnostics, then
        # record a fixed-size invalid entry instead of descending into arbitrary JSON.
        args = None
        try:
            if not _recordable(tool, 0) or not _recordable(arguments, 2):
                tool = tool if type(tool) is str and tool in (READ, REPLACE, WRITE) else None
                raise _Unsupported('Expected a tool name and flat JSON arguments')
            args = deepcopy(arguments)
            answer = self._apply(tool, args)
        except _Unsupported as exc:
            self._supported = False
            answer = _refuse(str(exc))
        self._history.append(dict(tool=tool, arguments=args, answer=answer))
        return answer.copy()

    def _apply(self, tool, args):
        if not isinstance(args, dict) or args.get('sessionId') != self._workspace:
            raise _Unsupported('Expected this workspace and a relative path')
        path = args.get('path')
        if not isinstance(path, str) or path not in self._readable:
            raise _Unsupported('Unknown file in this exercise')
        receipt = dict(success=True, session=self._workspace, path=path)
        if tool == READ:
            if (not args.keys() <= TARGET | {'should_read_entire_file'}
                    or args.get('should_read_entire_file', True) is not True):
                raise _Unsupported('Only whole-file reads are available')
            if path not in self._files:
                return _refuse('File does not exist')
            self._read.add(path)
            return dict(receipt, resolvedPath=path, content=self._files[path])
        if tool == REPLACE and path in self._editable:
            return self._replace(path, args, receipt)
        if tool == WRITE and path == self._script:
            return self._create(path, args, receipt)
        raise _Unsupported('Operation unavailable for this file')

    def _replace(self, path, args, receipt):
        old, new = args.get('search'), args.get('replace')
        if args.keys() != TARGET | {'search', 'replace'} or not _text(old) or not old or not _text(new):
            raise _Unsupported('Expected nonempty search text and a literal replacement')
        if path not in self._read:
            return _refuse('Read this file before editing it')
        text = self._files[path]
        start = text.find(old)
        # Start the second search one character later to see overlapping matches.
        if start < 0 or text.find(old, start + 1) >= 0:
            return _refuse('Search text must occur exactly once in the current file')
        self._files[path] = text[:start] + new + text[start + len(old):]
        return dict(receipt, edited=True, replaced=True, replacementCount=1, searchText=old, replaceText=new)

    def _create(self, path, args, receipt):
        content = args.get('content')
        create = args.get('createDirs', True)
        if (not args.keys() <= TARGET | {'content', 'createDirs'}
                or not _text(content) or not isinstance(create, bool)):
            raise _Unsupported('Expected script text and an optional boolean createDirs')
        if path in self._files:
            return _refuse('Script already exists')
        folder = path.rpartition('/')[0] + '/'
        if not create and not any(name.startswith(folder) for name in self._files):
            return _refuse('Script directory does not exist')
        # The historical handler labels UTF-16 code units as bytesWritten.
        if self._count_unit == 'utf16':
            count = len(content.encode('utf-16-le')) // 2
        else:
            count = len(content.encode('utf-8'))
        self._files[path] = content
        return dict(receipt, resolvedPath=path, created=True, bytesWritten=count)
