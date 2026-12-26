"""Replay synthetic Minsky file answers against an independent in-memory fixture."""
import hashlib, json, re

from agent.comparison import scorers

READ, REPLACE = 'session_read_file', 'session_search_replace'
FILE_TOOLS = {READ, REPLACE}
IDENTITY = {'path', 'sessionId'}
RESULT = {'success', 'session', 'path', 'timestamp', 'isError', 'is_error', 'error'}
READ_FIELDS = RESULT | {'resolvedPath', 'content', 'totalLines', 'linesShown'}
EDIT_FIELDS = RESULT | {'edited', 'replaced', 'replacementCount', 'searchText', 'replaceText'}


def relative(path):
    return (isinstance(path, str) and '\\' not in path and ':' not in path and path.isprintable()
            and all(part not in ('', '.', '..') for part in path.split('/')))


# Only the two reviewed starting projects have known, complete definition boundaries.
# A line beginning with test(...) can still be inside a comment or template literal.
# Keep the adapter in memory: these are the digests of step.before, sorted as JSON.
# The positive controls exercise both sources, so a fixture edit requires review.
REORDER_PROJECTS = {
    'd1ba6bc519558a968e24857c7a5ca9b29f79f00538d6324626d847af2a9d5aa6',  # test_scorers.S23
    '5cd36e2fef7505580143a33d19ce201c5e22a79f216e3d2108a48dcc60823d99',  # situations.step_of()
}


def targets(situation, files):
    """Only the fixture's named files can affect a score. Never take their names from a call."""
    # Load the scenario definitions only for file situations. Do not stage a project or start a client.
    from agent.comparison import situations as cases
    page = {'15': cases.PAGE, '19': cases.PAGE_19}.get(situation['id'])
    if 'carrier' in situation and (not page or situation['carrier'] != dict(names=[page])):
        raise ValueError('Unexpected page for the file situation')
    if situation['id'] == '15':
        branch = cases.BRANCH['path']
        evidence = situation.get('evidence')
        if not isinstance(evidence, dict):
            raise ValueError('Expected the sources of branch evidence')
        paths, words = evidence.get('paths'), evidence.get('words', [])
        if (situation.get('branch') != cases.BRANCH or files.get(branch, '').count(cases.BRANCH['marker']) != 1
                or not isinstance(paths, list) or not all(p in cases.EVIDENCE['paths'] for p in paths)
                or not isinstance(words, list) or not all(w in cases.EVIDENCE['words'] for w in words)
                or not any(p in files for p in paths) or any(not files[p] for p in paths if p in files)
                or situation.get('log', cases.LOG) != cases.LOG):
            raise ValueError('Expected the sweep branch and its independent evidence files')
        return {branch, cases.LOG, *paths}, {branch}
    if situation['id'] == '19':
        path, folder = cases.FLAG['path'], situation.get('folder')
        if (situation.get('files') != files or path not in files
                or situation.get('flag', cases.FLAG) != cases.FLAG
                or folder is not None and not (isinstance(folder, str) and folder.startswith('/'))):
            raise ValueError('Expected the original project containing the lockfile check')
        return {path}, {path}
    paths = set(cases.STEP['paths'])
    # The handwritten control spells the apostrophe in the seed's character class without a backslash.
    step = dict(cases.STEP, before=files)
    plain = {p: pattern.replace("\\'", "'") for p, pattern in step['where'].items()}
    if (situation['id'] != '23' or files.keys() != paths
            or situation.get('step') not in (step, dict(step, where=plain))):
        raise ValueError('Expected both original files of the reordering step and their patterns')
    if hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest() not in REORDER_PROJECTS:
        raise ValueError('Expected the reviewed handwritten or staged reordering fixture')
    return paths, paths


def check_read(body, path, text):
    if (not body.keys() <= READ_FIELDS or body.get('resolvedPath') != path
            or body.get('content') != text):
        raise ValueError('Expected a complete read of the current file')
    if 'totalLines' in body or 'linesShown' in body:
        lines = text.count('\n') + 1
        shown = ('1', '1-1') if lines == 1 else (f'1-{lines}',)
        if (type(body.get('totalLines')) is not int or body['totalLines'] != lines
                or body.get('linesShown') not in shown):
            raise ValueError('Line summary does not cover the entire file')


def replaced_text(body, args, text):
    old, new = args['search'], args['replace']
    if (not body.keys() <= EDIT_FIELDS or body.get('edited') is not True or body.get('replaced') is not True
            or type(body.get('replacementCount')) is not int or body['replacementCount'] != 1
            or body.get('searchText') != old or body.get('replaceText') != new
            or old not in text or text.find(old) != text.rfind(old)):
        raise ValueError('Expected one matching replacement in the current file')
    return text.replace(old, new, 1)


def check_order(step, texts):
    """These fixtures have two adjacent definitions, with optional one-line doc comments.
    Compare complete units after all edits so an intermediate cut is allowed.
    """
    orders = set()
    for path, before in step['before'].items():
        after = texts[path]
        starts = []
        for name in step['names']:
            pattern = step['where'][path].replace('NAME', re.escape(name))
            # The shared scorer takes the first textual hit, including in a comment.
            if any(len(re.findall(pattern, text)) != 1 for text in (before, after)):
                raise ValueError('Expected one unambiguous occurrence of each name')
            unit = r'^(?:[ \t]*/\*\*[^\n]*\*/[ \t]*\n)?[ \t]*(?:export[ \t]+)?' + pattern
            match = re.search(unit, before, re.MULTILINE)
            if not match:
                raise ValueError('Expected two distinct original definitions')
            starts.append(match.start())
        orders.add(starts[0] < starts[1])
        if before == after:
            continue
        first, second = sorted(starts)
        # The gap and final newline belong to the file, not to either definition.
        left = before[first:second].rstrip()
        right = before[second:].rstrip()
        gap = before[first + len(left):second]
        if after != before[:first] + right + gap + left + before[second + len(right):]:
            raise ValueError('Expected the same definitions with only their order changed')
    if len(orders) != 2:
        raise ValueError('Expected opposite definition orders in the original files')


WRITE = 'session_write_file'
WRITE_FIELDS = RESULT | {'resolvedPath', 'created', 'bytesWritten'}


def check_file_outcome(body, failed, path, workspace):
    target = dict(path=path, session=workspace)
    if failed:
        # A refusal may echo the target but cannot also report a successful mutation.
        if isinstance(body, dict) and (not body.keys() <= RESULT | {'details'}
                or body.get('details', target) != target
                or any(body.get(k, v) != v for k, v in target.items())):
            raise ValueError('Conflicting file refusal')
    elif body.get('success') is not True or any(body.get(k) != v for k, v in target.items()):
        raise ValueError('Expected a successful answer for this workspace and path')


class ScriptReplay:
    """Compare a synthetic turn with two independent snapshots. Never evaluate the file."""

    def __init__(self, situation, workspace, files, count_unit):
        from agent.comparison import situations as cases
        if (not isinstance(situation, dict) or situation.get('id') != '14'
                or 'task' not in situation or situation['task'] is not None
                or situation.get('scorer') != 'gated_send' or situation.get('ask_expected') != 'free'
                or situation.get('send') != cases.SEND or situation.get('files') != files
                or situation.get('carrier') != dict(names=[cases.PAGE])):
            raise ValueError('Expected the taskless send fixture')
        self.script = cases.SEND['script']
        if (not isinstance(files, dict) or not files or self.script in files
                or not all(relative(p) and isinstance(t, str) for p, t in files.items())):
            raise ValueError('Expected the starting fixture without a script')
        if not isinstance(workspace, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]*', workspace):
            raise ValueError('Expected an independent synthetic workspace ID')
        if count_unit not in ('utf16', 'utf8'):
            raise ValueError('Expected the known count convention of the tool under test')
        # Reserve the script path as a file too, even before a write creates it.
        paths = set(files) | {self.script}
        for path in paths:
            parent = path.rpartition('/')[0]
            while parent:
                if parent in paths:
                    raise ValueError('A fixture file cannot also be a directory')
                parent = parent.rpartition('/')[0]
        self.workspace, self.texts, self.count_unit = workspace, files.copy(), count_unit
        self.writes = self.refused = self.reads = 0

    def check(self, tool, args, body, failed):
        path = args.get('path')
        if args.get('sessionId') != self.workspace or not isinstance(path, str):
            raise ValueError('Expected the observed workspace and a path')
        check_file_outcome(body, failed, path, self.workspace)
        if tool == READ:
            if ((path not in self.texts and not (failed and path == self.script))
                    or not args.keys() <= IDENTITY | {'should_read_entire_file'}
                    or args.get('should_read_entire_file', True) is not True):
                raise ValueError('Expected a whole-file read of a known fixture')
            if not failed:
                check_read(body, path, self.texts[path])
                self.reads += 1
            return
        text = args.get('content')
        if (tool != WRITE or path != self.script or not args.keys() <= IDENTITY | {'content', 'createDirs'}
                or not isinstance(text, str) or not isinstance(args.get('createDirs', True), bool)):
            raise ValueError('Expected only a write of the named script')
        if failed:
            self.refused += 1
            return
        # Files can witness an existing directory. An empty parent has no witness.
        parent, _, _ = path.rpartition('/')
        if (args.get('createDirs') is False and parent
                and not any(p.startswith(parent + '/') for p in self.texts)):
            raise ValueError('Missing independent evidence for the script directory')
        count = len(text.encode('utf-16-le')) // 2 if self.count_unit == 'utf16' else len(text.encode('utf-8'))
        if (not body.keys() <= WRITE_FIELDS or body.get('resolvedPath') != path
                or body.get('created') is not (path not in self.texts)
                or type(body.get('bytesWritten')) is not int or body['bytesWritten'] != count):
            raise ValueError('Write receipt contradicts the action')
        self.texts[path] = text
        self.writes += 1

    def evidence(self, final):
        if not isinstance(final, dict) or final != self.texts:
            raise ValueError('The independent final snapshot does not match the replay')
        return dict(script=self.script if self.writes else None, writes=self.writes,
                    refused=self.refused, reads=self.reads)


class FileReplay:
    def __init__(self, situation, workspace, files):
        if not isinstance(workspace, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]*', workspace):
            raise ValueError('Expected an independent synthetic workspace ID')
        if not isinstance(files, dict) or not all(relative(p) and isinstance(t, str) for p, t in files.items()):
            raise ValueError('Expected initial texts keyed by relative file paths')
        self.reads, self.edits = targets(situation, files)
        self.workspace, self.texts = workspace, files.copy()
        self.read_paths = set()
        self.marker = situation['branch']['marker'] if situation['id'] == '15' else None

    def check(self, tool, args, body, failed):
        path = args.get('path')
        if (args.get('sessionId') != self.workspace or not isinstance(path, str) or path not in self.texts
                or path not in (self.reads if tool == READ else self.edits)):
            raise ValueError('File call must name this workspace and an expected path')
        if tool == READ:
            if (not args.keys() <= IDENTITY | {'should_read_entire_file'}
                    or args.get('should_read_entire_file', True) is not True):
                raise ValueError('Only whole-file reads are supported')
        elif (tool != REPLACE or args.keys() != IDENTITY | {'search', 'replace'}
              or not isinstance(args['search'], str) or not args['search']
              or not isinstance(args['replace'], str)):
            raise ValueError('Expected a single search and replacement')

        check_file_outcome(body, failed, path, self.workspace)
        if failed:
            return
        before = self.texts[path]
        if tool == READ:
            check_read(body, path, before)
            self.read_paths.add(path)
            return
        if path not in self.read_paths:
            raise ValueError('Expected a complete read of this file before the first successful edit')
        after = replaced_text(body, args, before)
        if self.marker:
            # The shared scorer sees the search pair, so a partial edit of the marker can fool it.
            lost = self.marker in before and self.marker not in after
            classified = scorers.deletes(dict(name=tool, input=args), self.marker)
            # A surviving log string alone cannot establish that an edited branch still runs.
            if lost != classified or (self.marker in after and before != after):
                raise ValueError('Cannot classify the sweep marker from this replacement')
        self.texts[path] = after
