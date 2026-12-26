"""Check the shared-wait Codex comparison inputs offline. See codex-inputs.md."""
import argparse
import hashlib
import json
import re
import shutil
import subprocess
import tempfile
from dataclasses import dataclass
from pathlib import Path
from types import MappingProxyType
from typing import Mapping

from instructions import codex

# The offline verifier must not import the runner, which reads environment settings.
# Reproduction checks this declared comparison budget against the runner.
CODEX_DOC_MAX_BYTES = 262_144
ROOT = Path(__file__).parents[3]
MANIFEST = Path(__file__).with_suffix('.json')
GUIDE = 'AGENTS.md'
SKILL_PATH = '.agents/skills/'
ARMS = ('long', 'short')

# Fixed adapter to the project's two pure assemblers. Only JSON data crosses stdin.
# No project settings, dynamic rule imports, output targets or generated scripts.
COMPILER = """
import "reflect-metadata";
import { assembleShortText, SHORT_TEXT_MAX_BYTES } from "./packages/domain/src/compile/short-text";
import { extractRuleDefinitionFromMdc } from "./packages/domain/src/compile/rule-sources";
import { toLegacyRule } from "./packages/domain/src/compile/targets/rule-loader";
import { buildContent, DEFAULT_AGENTS_MD_SECTIONS } from "./packages/domain/src/compile/targets/agents-md";

const { rules, candidate, cap } = await Bun.stdin.json();
if (SHORT_TEXT_MAX_BYTES !== cap) throw new Error("Codex cap changed");
const ids = Object.keys(rules).map(name => name.slice(0, -4)).sort();
const loaded = ids.map(id => {
  const file = id + ".mdc";
  const parsed = extractRuleDefinitionFromMdc(rules[file], file);
  if ("error" in parsed) throw new Error("Unreadable rule");
  return toLegacyRule(id, file, parsed.rule);
});
const long = buildContent(loaded, DEFAULT_AGENTS_MD_SECTIONS).content;
const short = assembleShortText(candidate, "codex");
process.stdout.write(JSON.stringify({ long, short }));
"""


def identity(data):
    return dict(bytes=len(data), sha256=hashlib.sha256(data).hexdigest())


def tree_identity(files):
    """Bind every relative path and file, including skill references and vendoring notes."""
    hashes = {name: identity(body)['sha256'] for name, body in files.items()}
    data = json.dumps(hashes, sort_keys=True, separators=(',', ':')).encode()
    return dict(files=len(files), sha256=identity(data)['sha256'])


def require_pin(pins, key, actual):
    expected = pins.get(key)
    if (not isinstance(expected, dict) or expected != actual
            or any(type(expected[k]) is not type(v) for k, v in actual.items())):
        raise ValueError(f'{key} differs from codex_inputs.json. Check the source revision. Observed {actual}')


def apply_edits(base, pins):
    require_pin(pins, 'base', identity(base))
    lines = base.decode().split('\n')
    for number, replacement in pins['replace_line'].items():
        index = int(number)
        if not 1 <= index <= len(lines) or str(index) != number:
            raise ValueError('Expected an original line number in the pinned source')
        lines[index - 1] = replacement
    source = '\n'.join(lines)
    for anchor, insertion in pins['insert_before'].items():
        if not anchor or source.count(anchor) != 1:
            raise ValueError('Expected exactly one occurrence of each insertion anchor')
        source = source.replace(anchor, insertion + anchor)
    candidate = source.encode()
    require_pin(pins, 'candidate', identity(candidate))
    return candidate


def compile_guides(rules, candidate):
    executable = shutil.which('bun')
    if not executable:
        raise ValueError('Bun is required for the offline compiler check')
    payload = dict(rules={name: data.decode() for name, data in rules.items()},
                   candidate=candidate.decode(), cap=codex.DEFAULT_CAP)
    with tempfile.TemporaryDirectory() as home:
        result = subprocess.run([executable, '--no-env-file', '--no-install', '-e', COMPILER],
                                cwd=ROOT, env={'HOME': home, 'CODEX_HOME': home},
                                input=json.dumps(payload).encode(), capture_output=True, timeout=30)
    if result.returncode:
        # Compiler diagnostics could contain source text. Keep them out of the report.
        raise subprocess.CalledProcessError(result.returncode, 'bun')
    return {arm: text.encode() for arm, text in json.loads(result.stdout).items()}


RESERVED_TYPES = ('message', 'input_text', 'additional_tools')
GUIDE_HEADER = re.compile(r'# AGENTS\.md instructions for ([^\r\n]+)\n\n<INSTRUCTIONS>\n')
INSTRUCTION_MARKER = re.compile(r'# AGENTS\.md instructions|</?INSTRUCTIONS>|--- project-doc ---')


def developer_tools(entry):
    """Recognize the optional metadata prefix. Tool identity is verified separately."""
    if not isinstance(entry, dict) or entry.keys() != {'type', 'role', 'id', 'tools'}:
        return False
    if entry['type'] != 'additional_tools' or entry['role'] != 'developer':
        return False
    key, tools = entry['id'], entry['tools']
    if not isinstance(key, str) or not key.strip() or not isinstance(tools, list) or not tools:
        return False
    for tool in tools:
        if not isinstance(tool, dict) or {'role', 'content', 'text'} & tool.keys():
            return False
        identifiers = [tool[field] for field in ('type', 'name') if field in tool]
        if not identifiers or any(not isinstance(v, str) or not v.strip() or v.strip() in RESERVED_TYPES
                                  for v in identifiers):
            return False
    return True


def check_extras(values, guides):
    """Check every other text channel, including strings nested in tool definitions."""
    variants = [guide.decode().strip() for guide in guides]
    pending = list(values)
    while pending:
        value = pending.pop()
        if isinstance(value, dict):
            if value.get('type') in RESERVED_TYPES:
                raise ValueError('Unexpected nested prompt item')
            pending.extend(value.keys())
            pending.extend(value.values())
        elif isinstance(value, list):
            pending.extend(value)
        elif isinstance(value, str):
            if INSTRUCTION_MARKER.search(value) or any(doc and doc in value for doc in variants):
                raise ValueError('Unexpected project instructions outside the user guide')


def native_guide(messages, guides=()):
    """Only the final user message may carry a project instruction envelope."""
    if not isinstance(messages, list) or not messages:
        raise ValueError('Expected native prompt messages')
    extras, developer = [], []
    if developer_tools(messages[0]):
        extras.extend([messages[0]['id'], messages[0]['tools']])
        messages = messages[1:]
    if not messages:
        raise ValueError('Expected a user message')
    for i, item in enumerate(messages):
        role = 'user' if i == len(messages) - 1 else 'developer'
        if (not isinstance(item, dict) or item.get('type') != 'message' or 'tools' in item
                or item.get('role') != role):
            raise ValueError('Expected developer messages followed by exactly one user message')
        parts = item.get('content')
        if not isinstance(parts, list) or not parts or any(
            not isinstance(part, dict) or part.keys() != {'type', 'text'}
            or part['type'] != 'input_text' or not isinstance(part['text'], str) for part in parts
        ):
            raise ValueError('Expected native text content')
        extras.append({k: v for k, v in item.items() if k not in ('type', 'role', 'content')})
        if role == 'developer':
            developer.extend(part['text'] for part in parts)
    if len(parts) != 2:
        raise ValueError('Expected only a project guide and environment context')
    header = GUIDE_HEADER.match(parts[0]['text'])
    if not header:
        raise ValueError('Expected the complete project instruction header first')
    context = parts[1]['text']
    start, end = '<environment_context>', '</environment_context>'
    if (not context.startswith(start) or not context.endswith(end)
            or context.count(start) != 1 or context.count(end) != 1):
        raise ValueError('Expected a single environment context second')
    check_extras([*extras, ''.join(developer), header[1], context], guides)
    return codex.project_block(messages)


def verify_native(arm, guides, messages, cap):
    guide = guides[arm]
    if type(cap) is not int or cap < len(guide):
        raise ValueError(f'Full {arm} guide requires at least {len(guide)} bytes')
    actual = native_guide(messages, guides.values())
    if actual != guide:
        raise ValueError(f'Expected one complete {arm} guide in the native prompt')
    return identity(actual)


def developer_prefix(messages):
    """Compare validated developer inputs across isolated roots. Exclude per-observation IDs."""
    guide, environment = messages[-1]['content']
    root = GUIDE_HEADER.match(guide['text'])[1]
    context = environment['text']
    # Split out only the absolute root confirmed in both user parts. A literal
    # placeholder in arbitrary instructions must not compare equal to a real path.
    split = None
    if (root.startswith('/') and root != '/' and context.count('<cwd>') == 1
            and f'<cwd>{root}</cwd>' in context):
        split = re.compile(r'(?<![\w./-])' + re.escape(root) + r'(?![\w.-])').split
    prefix = []
    for item in messages[:-1]:
        if item['type'] == 'additional_tools':
            prefix.append(('tools', item['tools']))
        else:
            texts = [part['text'] for part in item['content']]
            prefix.append(('message', [split(t) if split else [t] for t in texts]))
    return prefix


def verify_pinned_pair(pins, observations):
    """Verify supplied staged bytes and native inputs against independent, trusted manifest pins."""
    if not isinstance(pins, dict) or not isinstance(observations, dict) or observations.keys() != set(ARMS):
        raise ValueError('Expected the manifest and both long and short observations')
    guides = {}
    for arm, row in observations.items():
        if not isinstance(row, dict) or row.keys() != {'staged', 'messages', 'cap'}:
            raise ValueError('Expected staged files, prompt input and cap for each arm')
        if type(row['cap']) is not int or row['cap'] != CODEX_DOC_MAX_BYTES:
            raise ValueError('Both observations require the declared expanded comparison cap')
        files = row['staged']
        if (not isinstance(files, dict) or GUIDE not in files or not files[GUIDE]
                or any(not isinstance(body, bytes) or not isinstance(name, str)
                       or (name != GUIDE and not name.startswith(SKILL_PATH)) for name, body in files.items())):
            raise ValueError('Expected staged guide and skill bytes')
        guides[arm] = files[GUIDE]
        skills = {p[len(SKILL_PATH):]: body for p, body in files.items() if p != GUIDE}
        require_pin(pins, arm, identity(guides[arm]))
        require_pin(pins, 'skills', tree_identity(skills))
    if guides['long'] == guides['short'] or len(guides['short']) > codex.DEFAULT_CAP:
        raise ValueError('Expected distinct guides and a short guide within the default budget')
    verified, prefixes = {}, []
    for arm in ARMS:
        messages = observations[arm]['messages']
        verified[arm] = verify_native(arm, guides, messages, CODEX_DOC_MAX_BYTES)
        prefixes.append(developer_prefix(messages))
    if prefixes[0] != prefixes[1]:
        raise ValueError('Expected the same developer instructions and tools in both observations')
    return verified


@dataclass(frozen=True)
class Pair:
    base: bytes
    candidate: bytes
    guides: Mapping[str, bytes]
    skills: Mapping[str, bytes]

    def stage(self, arm):
        """Return an independent in-memory map of the comparison's instruction files."""
        if arm not in ARMS:
            raise ValueError('Expected long or short')
        return {GUIDE: self.guides[arm], **{SKILL_PATH + path: body for path, body in self.skills.items()}}

    def verify(self, arm, staged, messages, cap):
        """Check independently supplied staged files and native prompt input, without running a client."""
        if staged != self.stage(arm):
            raise ValueError('Expected the complete staged guide and skill tree for this arm')
        return verify_native(arm, self.guides, messages, cap)

    def verify_pair(self, observations):
        """Apply the same checks to a reproduced reference pair."""
        pins = {arm: identity(guide) for arm, guide in self.guides.items()}
        return verify_pinned_pair({**pins, 'skills': tree_identity(self.skills)}, observations)

    def report(self):
        report = dict(base=identity(self.base), candidate=identity(self.candidate),
                      skills={**tree_identity(self.skills),
                              'definitions': sum(Path(p).name == 'SKILL.md' for p in self.skills)},
                      default_cap=codex.DEFAULT_CAP, comparison_cap=CODEX_DOC_MAX_BYTES)
        for arm, guide in self.guides.items():
            report[arm] = dict(**identity(guide), minimum_cap=len(guide),
                               fits_default=len(guide) <= codex.DEFAULT_CAP)
        return report


def assemble(pins, base, guide, rules, skills, compiler):
    """Bind both arms to the same source files before asking the compiler for either."""
    candidate = apply_edits(base, pins)
    require_pin(pins, 'long', identity(guide))
    require_pin(pins, 'rules', tree_identity(rules))
    require_pin(pins, 'skills', tree_identity(skills))
    guides = compiler(rules, candidate)
    if set(guides) != set(ARMS):
        raise ValueError('Expected both compiled Codex guides')
    for arm in ARMS:
        require_pin(pins, arm, identity(guides[arm]))
    if guides['long'] != guide or guides['short'] == guide:
        raise ValueError('Expected the checkout guide and a distinct Codex candidate')
    if len(guides['short']) > codex.DEFAULT_CAP or max(map(len, guides.values())) > CODEX_DOC_MAX_BYTES:
        raise ValueError('Guide exceeds the comparison or short text budget')
    return Pair(base, candidate, MappingProxyType(guides.copy()), MappingProxyType(skills.copy()))


def read_file(path):
    if path.is_symlink() or not path.is_file():
        raise ValueError('Expected a regular project input file')
    return path.read_bytes()


def read_skills(folder):
    files = {}

    def visit(directory):
        if directory.is_symlink() or not directory.is_dir():
            raise ValueError('Expected an unlinked skills directory')
        for path in directory.iterdir():
            if path.is_symlink():
                raise ValueError('Expected no symlinks in the staged skill tree')
            if path.is_dir():
                visit(path)
            elif path.suffix == '.md':
                files[path.relative_to(folder).as_posix()] = read_file(path)
            else:
                raise ValueError('Unexpected file in the pinned skill tree')

    visit(folder)
    return files


def load_pair(project=ROOT):
    """Read the reference checkout, without looking up settings or staging anything on disk."""
    from agent.client import CODEX_DOC_MAX_BYTES as runner_cap, CODEX_SKILLS
    if runner_cap != CODEX_DOC_MAX_BYTES:
        raise ValueError('The runner comparison cap has changed')
    project = Path(project).resolve(strict=True)
    rules_dir = project / '.minsky/rules'
    short_dir = rules_dir / 'always-loaded'
    skills_dir = project / CODEX_SKILLS
    for directory in (rules_dir, short_dir, skills_dir):
        if directory.resolve(strict=True) != directory:
            raise ValueError('Expected project input directories without symlinks')
    rules = {}
    for path in rules_dir.iterdir():
        if path.suffix == '.mdc':
            rules[path.name] = read_file(path)
        elif path != short_dir:
            raise ValueError('Unexpected source in the pinned Markdown rule set')
    return assemble(json.loads(read_file(MANIFEST)), read_file(short_dir / 'short.md'),
                    read_file(project / GUIDE), rules, read_skills(skills_dir), compile_guides)


def failure_code(error):
    """Paths, the Bun invocation and the untrusted input may all occur in exception text."""
    if isinstance(error, subprocess.TimeoutExpired):
        return 'compiler_timeout'
    if isinstance(error, subprocess.SubprocessError):
        return 'compiler_failed'
    if isinstance(error, OSError):
        return 'file_access'
    if isinstance(error, (ValueError, TypeError, KeyError, AttributeError)):
        return 'invalid_inputs'
    return 'internal_error'


class InputParser(argparse.ArgumentParser):
    def error(self, message):
        # The default parser repeats arbitrary invalid arguments, including paths.
        self.exit(2, 'Invalid input arguments. See --help for the project option.\n')


def main():
    parser = InputParser(prog='codex_inputs', description=__doc__)
    parser.add_argument('--project', type=Path, default=ROOT, help='checkout holding the reference inputs')
    args = parser.parse_args()
    try:
        print(json.dumps(load_pair(args.project).report(), indent=2, sort_keys=True))
    except Exception as exc:
        parser.exit(1, f'Offline input check failed ({failure_code(exc)}). '
                       'Check the reference checkout and local Bun dependencies.\n')


if __name__ == '__main__':
    main()
