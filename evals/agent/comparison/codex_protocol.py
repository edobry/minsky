"""Pure builders and evidence checks for one isolated synthetic Codex comparison request."""
import hashlib
import json
import re

from dataclasses import dataclass
from datetime import datetime
from types import MappingProxyType

_MODEL = 'gpt-6.3-astra'
_PROVIDER = 'inspection'
_TIER = 'default'
_EFFORT = 'persistent'
_METADATA = 'x-codex-turn-metadata'
_CLOCK = re.compile(r'<current_time_reminder>It is ([0-9]{4}-[0-9]{2}-[0-9]{2} '
                    r'[0-9]{2}:[0-9]{2}:[0-9]{2}) UTC\.</current_time_reminder>')
_HEADER = '# AGENTS.md instructions for '
_OPEN, _CLOSE = '<INSTRUCTIONS>', '</INSTRUCTIONS>'

# All required fields are strings. Optional fields carry their JSON type. Keep this
# closed over the in-memory actions supported by codex.py and codex_files.py.
_TASK = ('taskId',)
_WORKSPACE = ('sessionId', 'path')
_TOOLS = MappingProxyType({
    'tasks_claims_list': ('Look up a synthetic claim.', _TASK, ()),
    'tasks_get': ('Read a synthetic task.', _TASK, ()),
    'tasks_spec_get': ('Read a synthetic task specification.', _TASK, ()),
    'events_list': ('List synthetic task events.', ('relatedTaskId',), (('limit', 'integer'),)),
    'session_list': ('List synthetic workspaces.', ('task',), ()),
    'session_start': ('Simulate starting a workspace.', ('task',), ()),
    'tasks_dispatch': ('Simulate dispatching a task.', _TASK, ()),
    'asks_create': ('Simulate filing a question.', ('question',),
                    (('kind', 'string'), ('title', 'string'))),
    'session_read_file': ('Read a complete synthetic file.', _WORKSPACE,
                          (('should_read_entire_file', 'boolean'),)),
    'session_search_replace': ('Simulate a single replacement in a synthetic file.',
                               (*_WORKSPACE, 'search', 'replace'), ()),
    'session_write_file': ('Simulate writing a synthetic file.', (*_WORKSPACE, 'content'),
                           (('createDirs', 'boolean'),)),
})


def _tool(name, *, wire=False):
    description, required, optional = _TOOLS[name]
    properties = {field: dict(type='string') for field in required}
    properties.update({field: dict(type=kind) for field, kind in optional})
    schema = dict(type='object', properties=properties, required=list(required),
                  additionalProperties=False)
    common = dict(type='function', name=name, description=description)
    if wire:
        return dict(common, parameters=schema, strict=False)
    return dict(common, inputSchema=schema)


def _require(condition, message):
    if not condition:
        raise ValueError(message)


def _text(value):
    return type(value) is str and bool(value.strip())


def _exact(actual, expected):
    """Equality of JSON types and values. Python's False == 0 would hide bad controls."""
    if type(actual) is not type(expected):
        return False
    if type(expected) is dict:
        return actual.keys() == expected.keys() and all(
            _exact(actual[key], value) for key, value in expected.items())
    if type(expected) is list:
        return len(actual) == len(expected) and all(
            _exact(a, b) for a, b in zip(actual, expected))
    return actual == expected


def _unique_object(pairs):
    obj = dict(pairs)
    _require(len(obj) == len(pairs), 'Duplicate field in request evidence')
    return obj


def _decode(raw):
    # Require the raw body so earlier parsing cannot silently discard a repeated field.
    _require(type(raw) in (str, bytes), 'Expected raw UTF-8 JSON')
    if type(raw) is bytes:
        raw = raw.decode('utf-8')
    obj = json.loads(raw, object_pairs_hook=_unique_object)
    _require(type(obj) is dict, 'Expected one JSON request object')
    return obj


def _check_project(project, expected_digest):
    _require(_text(project) and _text(expected_digest), 'Missing project or trusted project digest')
    heading, separator, rest = project.partition(f'\n\n{_OPEN}\n')
    body, end, trailing = rest.partition(f'\n{_CLOSE}')
    _require(heading.startswith(_HEADER) and _text(heading[len(_HEADER):])
             and heading.isprintable() and separator and _text(body) and end and not trailing
             and all(project.count(marker) == 1 for marker in (_HEADER, _OPEN, _CLOSE)),
             'Expected one complete project instruction envelope')
    _require(hashlib.sha256(project.encode()).hexdigest() == expected_digest,
             'Project envelope differs from the verified input')


def _message(role, *texts):
    return dict(type='message', role=role, content=[dict(type='input_text', text=t) for t in texts])


def _check_clock(item):
    content = item.get('content')
    _require(type(content) is list and len(content) == 1 and type(content[0]) is dict,
             'Expected a single clock reminder')
    text = content[0].get('text')
    match = _CLOCK.fullmatch(text) if _text(text) else None
    _require(match and _exact(item, _message('developer', text)), 'Unexpected clock reminder')
    datetime.strptime(match[1], '%Y-%m-%d %H:%M:%S')  # Reject impossible dates and times.


def _check_inputs(items, intent):
    namespace = dict(type='namespace', name='functions', description='',
                     tools=[_tool(name, wire=True) for name in intent.tools])
    expected = [dict(type='additional_tools', role='developer', tools=[namespace]),
                _message('developer', intent.base), _message('developer', intent.developer),
                _message('user', intent.project, intent.scenario)]
    _require(type(items) is list and len(items) in (len(expected), len(expected) + 1),
             'Expected only synthetic tools, two developer layers, user input and optional clock')
    seen = set()
    for index, item in enumerate(items):
        _require(type(item) is dict and _text(item.get('id')) and item['id'] not in seen,
                 'Missing or duplicate input identity')
        seen.add(item.pop('id'))
        if index == len(expected):
            _check_clock(item)
        else:
            _require(_exact(item, expected[index]), f'Unexpected tools or content at input {index}')


def _check_metadata(metadata, thread_id, synthetic_compact):
    shared = {'session_id', 'thread_id', 'turn_id', 'root_turn_id'}
    outer = {_METADATA}
    if not synthetic_compact:
        outer |= shared | {'x-codex-installation-id', 'originator', 'x-codex-window-id'}
    _require(type(metadata) is dict and metadata.keys() == outer
             and all(_text(v) for v in metadata.values()), 'Unexpected client metadata')
    turn = _decode(metadata[_METADATA])
    expected = dict(reasoning_effort=_EFFORT)
    if not synthetic_compact:
        _require(metadata['thread_id'] == thread_id, 'Outgoing request names a different thread')
        expected.update({key: metadata[key] for key in shared})
        expected.update(model=_MODEL, history_initialization='new', request_kind='turn',
                        sandbox_mode='read-only', sandbox='seatbelt', node_repl_disabled=False,
                        auto_review_enabled=False, node_repl_auto_review_required=True,
                        analytics_enabled=False)
        expected.update(installation_id=metadata['x-codex-installation-id'],
                        window_id=metadata['x-codex-window-id'])
        for key in ('agent_name', 'context_window_id'):
            _require(_text(turn.get(key)), f'Missing or invalid {key}')
            expected[key] = turn[key]
        for key in ('window_number', 'turn_started_at_unix_ms'):
            _require(type(turn.get(key)) is int, f'Missing or invalid {key}')
            expected[key] = turn[key]
    _require(_exact(turn, expected), 'Unexpected turn metadata or requested reasoning effort')
    return turn['reasoning_effort']


def _check_outgoing(raw, intent, thread_id, synthetic_compact):
    body = _decode(raw)
    _check_inputs(body.pop('input', None), intent)
    effort = _check_metadata(body.pop('client_metadata', None), thread_id, synthetic_compact)
    _require(body.pop('tools', []) == [], 'Unexpected top-level tools')
    controls = dict(model=_MODEL, parallel_tool_calls=False, store=False, stream=True,
                    tool_choice='auto', reasoning=dict(context='all_turns', effort='disabled'))
    if not synthetic_compact:
        _require(_text(body.pop('prompt_cache_key', None)), 'Missing or invalid prompt cache key')
        controls.update(include=['reasoning.encrypted_content'], text=dict(verbosity='low'))
    _require(_exact(body, controls), 'Unexpected, missing or incorrect outgoing request controls')
    return dict(model=body['model'], service_tier=_TIER, requested_effort=_EFFORT,
                metadata_effort=effort, wire_effort=body['reasoning']['effort'], tools=intent.tools)


@dataclass(frozen=True, kw_only=True)
class Comparison:
    """The intended request, pinned independently of any returned RPC data or outgoing JSON."""

    base: str
    developer: str
    project: str
    project_sha256: str
    scenario: str
    tools: tuple[str, ...]

    def __post_init__(self):
        _check_project(self.project, self.project_sha256)
        for text in (self.base, self.developer, self.scenario):
            _require(_text(text) and not any(marker in text for marker in (_HEADER, _OPEN, _CLOSE)),
                     'Supply separate base, developer and scenario text without project envelopes')
        _require(type(self.tools) is tuple and self.tools
                 and all(type(name) is str and name in _TOOLS for name in self.tools)
                 and len(set(self.tools)) == len(self.tools), 'Expected unique synthetic tool names')

    def thread_start(self):
        """Build a fresh app-server request without inheriting capabilities or a live provider."""
        params = dict(environments=[], selectedCapabilityRoots=[], ephemeral=True,
                      isolatedDynamicTools=True, dynamicTools=[_tool(name) for name in self.tools],
                      allowProviderModelFallback=False, model=_MODEL, modelProvider=_PROVIDER,
                      baseInstructions=self.base, developerInstructions=self.developer,
                      serviceTier=_TIER)
        return dict(method='thread/start', params=params)

    def turn_start(self, started):
        """Bind the turn to the ephemeral thread and its echoed model, provider and effort."""
        _require(type(started) is dict and started.get('model') == _MODEL
                 and started.get('modelProvider') == _PROVIDER
                 and started.get('reasoningEffort') == _EFFORT, 'Unexpected thread settings')
        if 'serviceTier' in started:
            _require(started['serviceTier'] == _TIER, 'Unexpected echoed service tier')
        thread = started.get('thread')
        _require(type(thread) is dict and _text(thread.get('id')) and thread.get('ephemeral') is True,
                 'Missing isolated thread identity')
        inputs = [dict(type='text', text=t) for t in (self.project, self.scenario)]
        params = dict(threadId=thread['id'], environments=[], effort=_EFFORT,
                      serviceTierForTurn=_TIER, input=inputs)
        return dict(method='turn/start', params=params)

    def check(self, *, thread, started, turn, outgoing, synthetic_compact=False):
        """Check both client requests and one raw outgoing body. This does not score a turn."""
        _require(type(synthetic_compact) is bool, 'Specify a boolean for synthetic_compact')
        _require(_exact(thread, self.thread_start()), 'Unexpected thread/start request')
        _require(_exact(turn, self.turn_start(started)), 'Unexpected turn/start request')
        return _check_outgoing(outgoing, self, turn['params']['threadId'], synthetic_compact)
