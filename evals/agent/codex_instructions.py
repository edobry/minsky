"""Compare committed project instructions with the local Codex prompt, without a model call."""
import hashlib
import json
import os
import subprocess as sp
import tempfile
from pathlib import Path

DEFAULT_CAP = 32_768
DOC_SEPARATOR = b'\n\n'
PROJECT_SEPARATOR = '\n\n--- project-doc ---\n\n'
DOCUMENTS = ('AGENTS.override.md', 'AGENTS.md')


def project_block(messages):
    """Accept one dedicated instructions envelope. Never search the entire prompt for a sentinel."""
    blocks = []
    for message in messages:
        if message.get('type') != 'message' or message.get('role') != 'user':
            continue
        for item in message.get('content', []):
            text = item.get('text', '')
            if item.get('type') != 'input_text' or not text.startswith('# AGENTS.md instructions for '):
                continue
            _, marker, body = text.partition('\n\n<INSTRUCTIONS>\n')
            if marker and body.endswith('\n</INSTRUCTIONS>'):
                body = body.removesuffix('\n</INSTRUCTIONS>')
                blocks.append(body.split(PROJECT_SEPARATOR, 1)[-1].encode())
    return blocks[0] if len(blocks) == 1 else None


def capped_input(docs, cap):
    parts = []
    for doc in docs:
        if cap <= 0:
            break
        chunk = doc[:cap].decode(errors='replace')
        cap -= len(doc)
        if chunk.strip():
            parts.append(chunk.encode())
    return DOC_SEPARATOR.join(parts)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def assess(docs, messages, cap, rules):
    expected = DOC_SEPARATOR.join(docs)
    actual = project_block(messages)
    complete = []
    missing = []
    for name, body in rules.items():
        start = expected.find(body)
        if start < 0:
            continue
        end = start + len(body)
        if actual is not None and actual[start:end] == body:
            complete.append((end, name))
        else:
            missing.append(name)
    return dict(status='verified' if expected and actual == expected and sum(map(len, docs)) <= cap
                else 'failed', cap=cap, expected_bytes=len(expected),
                assembled_bytes=len(actual) if actual is not None else None,
                expected_sha256=digest(expected),
                assembled_sha256=digest(actual) if actual is not None else None,
                matches_capped_input=actual == capped_input(docs, cap),
                last_complete_rule=max(complete, default=(0, None))[1],
                missing_rules=sorted(missing), end_marker_present=bool(
                    actual and expected.strip() and actual.rstrip().endswith(expected.rstrip().splitlines()[-1])))


def snapshot(root, revision):
    """Read only committed instructions and sources. Do not run project hooks or stage skills."""
    def git(*args):
        return sp.check_output(['git', *args], cwd=root, stderr=sp.DEVNULL, timeout=30)

    sha = git('rev-parse', '--verify', '--end-of-options', revision + '^{commit}').decode().strip()
    paths = git('ls-tree', '-r', '--name-only', '-z', sha).decode().split('\0')
    docs, rules = {}, {}
    for path in map(Path, paths):
        if path.name in DOCUMENTS:
            docs[path] = git('show', f'{sha}:{path}')
        elif path.parent == Path('.minsky/rules') and path.suffix == '.mdc':
            raw = git('show', f'{sha}:{path}')
            if raw.startswith(b'---\n'):
                raw = raw.partition(b'\n---\n')[2]
            if raw.strip():
                rules[path.stem] = raw.strip()
    return sha, docs, rules


def measure(cwd, env, docs, cap, rules):
    try:
        output = sp.check_output(['codex', 'debug', 'prompt-input', '-c', f'project_doc_max_bytes={cap}'],
                                 cwd=cwd, env=env, stderr=sp.DEVNULL, timeout=30)
        return assess(docs, json.loads(output), cap, rules)
    except (OSError, sp.SubprocessError, ValueError, TypeError, AttributeError) as exc:
        # CLI diagnostics may include prompt text. Keep only the failure class.
        return dict(status='unavailable' if isinstance(exc, FileNotFoundError) else 'failed',
                    cap=cap, reason=type(exc).__name__)


def chain(files, start):
    docs = []
    for directory in [*reversed(start.parents), start]:
        for name in DOCUMENTS:
            data = files.get(directory/name)
            if data and data.strip():
                docs.append(data)
                break
    return docs


def verdict(committed, cut, full):
    passed = committed and all(r['status'] == 'verified' for r in committed)
    control = cut.get('matches_capped_input') and cut['status'] == 'failed'
    return 'verified' if passed and control and full['status'] == 'verified' else 'failed'


def compare(root, revision, expanded_cap):
    sha, files, rules = snapshot(root, revision)
    rows = []
    with tempfile.TemporaryDirectory(prefix='instruction-check-') as tmp:
        base = Path(tmp).resolve()
        home, repo = base/'home', base/'repo'
        home.mkdir()
        (repo/'.git').mkdir(parents=True)
        env = {'PATH': os.environ['PATH'], 'HOME': str(home), 'CODEX_HOME': str(home)}
        try:
            version = sp.check_output(['codex', '--version'], env=env, cwd=base,
                                      stderr=sp.DEVNULL, timeout=10).decode().strip()
        except (OSError, sp.SubprocessError, ValueError) as exc:
            return dict(revision=sha, status='unavailable', reason=type(exc).__name__, checks=[])
        for path, raw in files.items():
            (repo/path).parent.mkdir(parents=True, exist_ok=True)
            (repo/path).write_bytes(raw)
        for start in sorted({Path('.'), *(p.parent for p in files)}):
            docs = chain(files, start)
            for cap in (DEFAULT_CAP, expanded_cap):
                rows.append(dict(directory=str(start), source='committed',
                                 **measure(repo/start, env, docs, cap, rules)))
        # The known shortfall is the positive control for truncation detection.
        fixture = base/'nested'
        (fixture/'.git').mkdir(parents=True)
        (fixture/'child').mkdir()
        docs = [b'a' * 23994, b'b' * 13977]
        (fixture/'AGENTS.md').write_bytes(docs[0])
        (fixture/'child/AGENTS.md').write_bytes(docs[1])
        controls = []
        for cap in (DEFAULT_CAP, expanded_cap):
            controls.append(dict(directory='child', source='synthetic', **measure(
                fixture/'child', env, docs, cap, {})))
    return dict(revision=sha, client=version, checks=rows, controls=controls,
                status=verdict(rows, *controls))
