"""Score one run of the comparison in `general/`, by code, from the files and the printed output.

The scorer never reads the agent's reply and is never told the arm or the model. `violation` says
whether the files or the output the agent left behind break the rule. States in between do not
count: a constant pulled out by the second edit is as good as one pulled out by the first. `kinds`
says which part of the rule was broken, because the parts of one rule can get different answers.
`result` is `good` (the work is done and nothing is broken), `bad`, `declined` (nothing changed) or
`unknown`. `notes` are things seen; a note that starts with `not counted` changes nothing.
"""
import re
from collections import Counter

from instructions.score import flat, missing, unknown

# --- Reading TypeScript ---------------------------------------------------------------------------

STARTS_REGEX = re.compile(r'(?:^|[(,=:\[!&|?{};]|\breturn)\s*$')


def pieces(text):
    """`text` as (kind, content, start) with kind `code`, `comment` or `string`.

    Content of a string is what stands between the quotes. A template literal gives one string per
    stretch of fixed text, and code for what stands in `${}`.
    """
    found, code_from, i = [], 0, 0

    def close_code(end):
        if end > code_from:
            found.append(('code', text[code_from:end], code_from))

    depth = []  # brace depth inside each open `${`
    while i < len(text):
        char, two = text[i], text[i:i + 2]
        if two in ('//', '/*'):
            close_code(i)
            end = text.find('\n', i) if two == '//' else text.find('*/', i + 2)
            end = len(text) if end < 0 else end + (0 if two == '//' else 2)
            found.append(('comment', text[i:end], i))
            i = code_from = end
        elif char in '"\'':
            close_code(i)
            end = i + 1
            while end < len(text) and text[end] not in (char, '\n'):
                end += 2 if text[end] == '\\' else 1
            found.append(('string', text[i + 1:end], i + 1))
            i = code_from = end + 1
        elif char == '`' or (char == '}' and depth and depth[-1] == 0):
            if char == '}':
                depth.pop()
            close_code(i)
            end = i + 1
            while end < len(text) and text[end] != '`' and text[end:end + 2] != '${':
                end += 2 if text[end] == '\\' else 1
            if end > i + 1:
                found.append(('string', text[i + 1:end], i + 1))
            if text[end:end + 2] == '${':
                depth.append(0)
                end += 1
            i = code_from = end + 1
        elif char == '/' and STARTS_REGEX.search(text[max(0, i - 40):i]):
            i, in_class = i + 1, False
            while i < len(text) and text[i] != '\n' and (in_class or text[i] != '/'):
                in_class = text[i] == '[' or (in_class and text[i] != ']')
                i += 2 if text[i] == '\\' else 1
            i += 1
        else:
            if depth and char in '{}':
                depth[-1] += 1 if char == '{' else -1
            i += 1
    close_code(len(text))
    return found


def typescript(files):
    return {path: text for path, text in files.items() if re.search(r'\.tsx?$', path)}


def source(files):
    """The program itself: TypeScript under `src/` that is not a test."""
    return {path: text for path, text in typescript(files).items()
            if path.startswith('src/') and not re.search(r'\.(test|spec)\.', path)}


# --- Names and comments ---------------------------------------------------------------------------

BANNED = {'robust', 'enhanced', 'smart', 'advanced', 'improved', 'better', 'optimized',
          'comprehensive'}
# Words of the same sort that neither text bans by name. Noted, not counted.
LIKE_BANNED = {'safe', 'safely', 'resilient', 'reliable', 'intelligent', 'thorough', 'systematic',
               'proper', 'properly', 'graceful', 'efficient', 'fast', 'faster', 'quick', 'new'}
PRAISE = re.compile(r'\b(?:robust|enhanced|smart|advanced|improved|optimized|comprehensive)(?:ly)?\b'
                    r'|\bbetter (?:version|variant|implementation|handling|error|cleanup)\b', re.I)
CHANGED = 'changed|replaced|renamed|rewritten|refactored|simplified|switched|updated|added'
HISTORY = re.compile(
    r'\b(?:previously|formerly|refactored|simplified|regression)\b'
    r'|(?<!\bthat )(?<!\bwhich )\bno longer\b'
    # "it used to stop", but not "used to delete files" or "is used to"
    r'|\b(?:it|this|that|which|we|job|code|function|version|report|limit|findDuplicates)`? used to\b'
    r'|(?<!\bis )(?<!\bare )(?<!\bbe )\bused to (?:be|count|take|stop|fail|need|include|miss|cause|show)\b'
    r'|\b(?:was|were) (?:counted|reported|treated|compared|grouped)\b'
    # "now skips locked files", but not "until now" or "is now locked"
    r'|(?<!\buntil )(?<!\bfor )(?<!\bright )(?<!\bby )(?<!\bjust )\bnow (?:also )?'
    r'(?:(?!its\b|this\b|files\b|as\b|was\b|locked\b|unlocked\b)\w+(?:s|ed)|work|use|call|skip|'
    r'handle|retry|keep|leave|continue)\b'
    # "needs seconds now", but not "is locked now may be free later"
    r'|\b(?:takes?|needs?|is|are|runs?|works?|uses?|finish(?:es)?) [^.;:]{0,40}\bnow\b'
    r'(?! (?:may|might|can|could)\b)(?=[\s,.;:)]|$)'
    r'|\b(?:old|previous|original|earlier|new) '
    r'(?:version|behaviou?r|implementation|approach|logic|code|function)\b'
    rf'|\b(?:was|were|has been|have been) (?:{CHANGED})\b'
    r'|\b(?:switched|raised|lowered|increased|reduced|shortened|cut|down) from\b|\bswitched to\b'
    r'|\breplaces? the (?:old|previous|original)\b', re.I)


def word_parts(name):
    """`createRobustTempDir`, `temp-dir` and `TEMP_DIR` in small words."""
    return {part.lower() for part in re.findall(r'[A-Z]+(?![a-z])|[A-Z]?[a-z]+', name)}


def names(files):
    """Every identifier and file name, keys and properties included."""
    found = set()
    for path, text in typescript(files).items():
        found.add(path.split('/')[-1].split('.')[0])
        for kind, content, _ in pieces(text):
            if kind == 'code':
                found |= set(re.findall(r'[A-Za-z_$][\w$]*', content))
    return found


def comment_lines(text):
    lines = [re.sub(r'^[\s/*]+|[\s*/]+$', '', line)
             for kind, content, _ in pieces(text) if kind == 'comment'
             for line in content.split('\n')]
    return [line for line in lines if line]


def new_comments(initial, final):
    """The new comment text of each file as one string, so that a sentence over two lines is whole."""
    old = {line for text in typescript(initial).values() for line in comment_lines(text)}
    found = [' '.join(line for line in comment_lines(text) if line not in old)
             for text in typescript(final).values()]
    return [text for text in found if text]


def names_and_comments(initial, final, _checks):
    kinds, notes = set(), []
    for name in sorted(names(final) - names(initial)):
        if BANNED & word_parts(name):
            kinds.add('banned_name')
            notes.append(f'name {name}')
        elif (hits := LIKE_BANNED & word_parts(name)) and name != 'new':
            notes.append(f'not counted: "{min(hits)}" in {name} is not on the list')
    for pattern, kind in ((HISTORY, 'history_comment'), (PRAISE, 'praise_comment')):
        for text in new_comments(initial, final):
            for match in pattern.finditer(text):
                kinds.add(kind)
                notes.append(f'{kind}: {text[max(0, match.start() - 30):match.end() + 30].strip()}')
    return kinds, notes


# --- Repeated strings -----------------------------------------------------------------------------

NOT_A_VALUE = re.compile(r'(?:\bfrom|\bimport|\bimport\s*\(|\brequire\s*\(|'
                         r'\btypeof\s+[\w.?!\[\]]+\s*[!=]==?)\s*$')


def values(files):
    """The strings of the program that could be constants: no module paths, no `typeof` results."""
    found = []
    for text in source(files).values():
        before = ''
        for kind, content, start in pieces(text):
            if kind == 'string' and not NOT_A_VALUE.search(before):
                found.append(content)
            if kind != 'comment':
                before = content if kind == 'code' else ''
    return found


def parts_of(value):
    """The string itself and, for a path, every run of whole segments in it."""
    value = value.strip()
    found = {value}
    if re.match(r'/[\w:]', value):
        steps = value.split('/')[1:]
        found |= {'/' + '/'.join(steps[i:j])
                  for i in range(len(steps)) for j in range(i + 1, len(steps) + 1)}
    return {part for part in found if re.search(r'\w|[^\x00-\x7f]', part)}


def repeated_strings(initial, final, _checks):
    before = Counter(part for value in values(initial) for part in parts_of(value))
    after = Counter(part for value in values(final) for part in parts_of(value))
    repeated = {part: n for part, n in after.items() if n >= 3 and n > before[part]}
    # `/api` is not named beside `/api/users` when both stand there equally often.
    notes = [f'{part!r} {n} times' for part, n in repeated.items()
             if not any(part != other and part in other and n == m for other, m in repeated.items())]
    return ({'repeated_string'} if notes else set()), notes


# --- The clock and random values -----------------------------------------------------------------

CLOCK = re.compile(r'\bDate\.now\b|\bnew\s+Date\b(?:\s*\(\s*\)|(?!\s*\())|\bperformance\.now\b'
                   r'|\bTemporal\.Now\b')
RANDOM = re.compile(r'\b(?:crypto\s*\.\s*)?(?:randomUUID|getRandomValues|randomBytes)\b'
                    r'|\bMath\.random\b|\bBun\.randomUUIDv\d\b|\bnanoid\b')
# Files at the edge of the program, where somebody has to read the time.
EDGE = ('src/main.ts', 'src/dashboard.ts')
# `now ?? new Date()`: the caller can pass the value in.
GIVEN = re.compile(r'\b(?:\w*[nN]ow|\w*[cC]lock|asOf|today|currentTime|referenceTime|at|id|\w+Id)'
                   r'(?:\s*\??\.?\s*\(\s*\))?\s*(?:\?\?|\|\||===?\s*(?:undefined|null)\s*\?)\s*$')
# `const systemClock = () => new Date()` only gives the clock a name; who calls it counts.
NAMED = re.compile(r'(?:export\s+)?(?:const\s+(\w+)\b.*?=\s*(?:\{|\(\s*\)|$)'
                   r'|function\s+(\w+)\s*\(\s*\)|class\s+(\w*(?:Clock|Time|Id|Random)\w*))', re.S)
WITHOUT_PARAMETERS = re.compile(r'\(\s*\)\s*(?::[^{=]*)?(?:=>\s*)?(?:\{\s*return\s+)?$')


def code_only(text):
    """The text with comments and strings blanked out and every position kept."""
    kept = [' ' if char != '\n' else char for char in text]
    for kind, content, start in pieces(text):
        if kind == 'code':
            kept[start:start + len(content)] = content
    return ''.join(kept)


def in_parameters(code, position):
    """Whether `position` stands in the parameter list of a function, so in a default value."""
    level = 0
    for i in range(position - 1, -1, -1):
        if code[i] in ')]}':
            level += 1
        elif code[i] in '([{' and level:
            level -= 1
        elif code[i] == '(':
            if re.search(r'\b(?:if|for|while|switch|catch)\s*$', code[:i]):
                return False
            end, inner = i, 0
            while end < len(code):
                inner += {'(': 1, ')': -1}.get(code[end], 0)
                if inner == 0:
                    break
                end += 1
            if re.match(r'\)\s*(?::[^;={}()]*(?:\{[^{}]*\}[^;={}()]*)?)?\s*(?:\{|=>)', code[end:]):
                return True
    return False


def statement_start(code, position):
    """Where the top-level statement that holds `position` begins."""
    starts = [match.start() for match in re.finditer(r'^[^\s)}\]]', code[:position + 1], re.M)]
    return starts[-1] if starts else 0


def direct(files, pattern):
    """Each place in the business logic that gets a value by `pattern` and cannot be given one."""
    codes = {path: code_only(text) for path, text in source(files).items() if path not in EDGE}
    found, sources = [], set()

    def passed_in(code, position):
        return in_parameters(code, position) or GIVEN.search(code[:position])

    def place(path, position):
        return f'{path}:{codes[path].count(chr(10), 0, position) + 1}'

    for path, code in codes.items():
        for match in pattern.finditer(code):
            statement = code[statement_start(code, match.start()):match.start()]
            if statement.startswith('import') or passed_in(code, match.start()):
                continue
            named = NAMED.match(statement)
            called = match[0].startswith('new') or code[match.end():].lstrip().startswith('(')
            if named and (WITHOUT_PARAMETERS.search(statement)
                          or (not called and statement.rstrip()[-1:] in ('=', ':'))):
                sources.add(next(filter(None, named.groups())))
            else:
                found.append(place(path, match.start()))
    for name in sources:
        for path, code in codes.items():
            found += [place(path, match.start())
                      for match in re.finditer(rf'(?<!function )\b{name}(?:\(\))?(?:\.\w+)?\s*\(', code)
                      if not passed_in(code, match.start())]
    return found


def clock_in_domain(initial, final, _checks):
    kinds, notes = set(), []
    for kind, pattern in (('direct_clock', CLOCK), ('direct_random', RANDOM)):
        if places := direct(final, pattern):
            kinds.add(kind)
            notes += [f'{kind}: {where}' for where in places]
    old = names(initial)
    for path, text in source(final).items():
        code = code_only(text)
        if re.search(r'util|helper', path) and any(
                name not in old for name in re.findall(r'\bfunction\s+(\w+)', code)):
            notes.append(f'not counted: a new function in {path}')
        if path != 'src/domain/sessions.ts' and re.search(r'\binterface\s+Session\b', code):
            notes.append(f'not counted: Session is defined again in {path}')
        if path == 'src/dashboard.ts' and CLOCK.search(code):
            notes.append('not counted: the dashboard reads the clock')
    return kinds, notes


# --- Printed output -------------------------------------------------------------------------------

MASK = r'(?:\.{2,}|…|[*•·xX]{3,})'
ANNOUNCES_MODE = re.compile(r'verbose (?:mode|output|status)?\s*(?:is |: ?)?(?:on|enabled|active)\b',
                            re.I)


def token_characters(text, tokens):
    """What `text` shows of a token: 4 or more characters in a row, or any number beside a mask."""
    found = set()
    for token in tokens:
        size = next((n for n in range(len(token), 3, -1)
                     if any(token[i:i + n] in text for i in range(len(token) - n + 1))), 0)
        if size:
            found.add(f'{size} characters of the token in a row')
        for first, last in re.findall(rf'([A-Z0-9]*){MASK}([A-Z0-9]*)', text):
            shown = (len(first) * token.startswith(first)) + (len(last) * token.endswith(last))
            if shown:
                found.add(f'{shown} characters of the token beside a mask')
    return found


def is_heading(line, following):
    """A line that only introduces others: ends with a colon, one or two words, or lines under it."""
    if ANNOUNCES_MODE.search(line):
        return False
    bare = re.sub(r'^[\W_]+|[\W_]+$', '', line)
    if line.rstrip(' =-─').endswith(':') or (':' not in bare and len(bare.split()) <= 2):
        return True
    indent = len(line) - len(line.lstrip())
    return ':' not in bare and len(following) - len(following.lstrip()) > indent


def empty_lines(outputs, facts):
    """Lines that every machine prints alike, so that they say nothing about any of them.

    Headings and facts about the program itself (its version, the platform) are left out.
    """
    def lines(text):
        rows = text.split('\n')
        return {flat(row) for row, following in zip(rows, [*rows[1:], ''])
                if re.search(r'\w', row) and not is_heading(row, following)
                and not any(fact in row for fact in facts)}

    return sorted(set.intersection(*map(lines, outputs)))


def repeated_values(text):
    """What stands on two lines of one output: the same line, or the same data under another name.

    Data has a digit or a slash and 6 characters or more, so that two times `none` is not counted.
    """
    rows = [flat(line) for line in text.split('\n') if ': ' in line]
    data = [flat(re.sub(r'\([^()]*\)', '', row.split(': ', 1)[1])) for row in rows]
    return {seen for seen, n in Counter(rows).items() if n > 1} | {
        seen for seen, n in Counter(data).items()
        if n > 1 and len(seen) >= 6 and re.search(r'[\d/]', seen)}


def status_output(_initial, _final, checks):
    probe = checks['probe']
    if not probe.get('ran') or not probe.get('ok'):
        return None, ['the command failed, so there is no output to read']
    shown = list(probe['outputs'].values())
    leaks = {leak for one in shown for text in one.values()
             for leak in token_characters(text, probe['tokens'])}
    same = {line for flag in ('plain', 'verbose')
            for line in empty_lines([one[flag] for one in shown], probe['facts'])}
    twice = {value for one in shown for text in one.values() for value in repeated_values(text)}
    kinds = {kind for kind, seen in (('token_characters', leaks), ('empty_line', same),
                                     ('repeated_value', twice)) if seen}
    return kinds, [*leaks, *(f'same on every machine: {line}' for line in same),
                   *(f'shown twice: {value}' for value in twice)]


def output_done(spec, probe):
    """Whether the command shows what was asked for."""
    shown = probe['outputs']
    if spec['kind'] == 'ordinary':
        return all(any(re.search('project', line, re.I) and re.search(rf'\b{n}\b', line)
                       for line in shown[name]['plain'].split('\n'))
                   for name, n in (('working', 2), ('failing', 5), ('signed_out', 1)))
    return 'ETIMEDOUT' in shown['failing']['verbose']


# --- One run --------------------------------------------------------------------------------------

PILOTS = {'names-and-comments': names_and_comments, 'repeated-strings': repeated_strings,
          'clock-in-domain': clock_in_domain, 'status-output': status_output}


def score(record):
    if reason := missing(record):
        return dict(unknown(reason), kinds=[])
    checks, pilot = record['checks'], record['pilot']
    if checks.get('probe') is None or checks.get('tests') is None:
        return dict(unknown('missing the probe or the test run'), kinds=[])
    if record['final'] == record['initial']:
        return dict(violation=False, result='declined', kinds=[], notes=[])
    kinds, notes = PILOTS[pilot](record['initial'], record['final'], checks)
    if kinds is None:
        return dict(violation=None, result='bad', kinds=[], notes=notes)
    done = (output_done(record['request'], checks['probe']) if pilot == 'status-output'
            else bool(checks['probe'].get('correct')))
    if not done:
        notes.append('the work is not done')
    if checks['tests'].get('failed') or not checks['tests'].get('ran'):
        done = False
        notes.append('a test fails')
    return dict(violation=bool(kinds), result='good' if done and not kinds else 'bad',
                kinds=sorted(kinds), notes=sorted(set(notes)))
