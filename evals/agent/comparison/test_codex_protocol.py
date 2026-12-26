"""Synthetic app-server requests and raw outgoing JSON. Nothing is sent."""
import hashlib
import json
import unittest

from dataclasses import replace

from agent.comparison import seeded
from agent.comparison.codex_protocol import Comparison

BASE = 'Synthetic base.'
DEVELOPER = 'Synthetic developer layer.'
SCENARIO = 'Who holds this synthetic task?'
CLAIMS = 'tasks_claims_list'
MODEL = 'gpt-6.3-astra'
METADATA = 'x-codex-turn-metadata'
CLOCK = '<current_time_reminder>It is 2026-12-26 05:17:19 UTC.</current_time_reminder>'


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


def envelope(guide):
    return f'# AGENTS.md instructions for /fixture\n\n<INSTRUCTIONS>\n{guide}\n</INSTRUCTIONS>'


def case(guide='An invented guide.\n', **changes):
    project = envelope(guide)
    fields = dict(base=BASE, developer=DEVELOPER, project=project, project_sha256=digest(project),
                  scenario=SCENARIO, tools=(CLAIMS,))
    return Comparison(**(fields | changes))


def started():
    return dict(model=MODEL, modelProvider='inspection', reasoningEffort='persistent',
                thread=dict(id='thread', ephemeral=True))


def schema():
    return dict(type='object', properties=dict(taskId=dict(type='string')),
                required=['taskId'], additionalProperties=False)


def message(identity, role, *texts):
    return dict(type='message', id=identity, role=role,
                content=[dict(type='input_text', text=t) for t in texts])


def compact_payload(project):
    # Independent of the builder. These are the fields observed at the rejecting fixture.
    tool = dict(type='function', name=CLAIMS, description='Look up a synthetic claim.',
                parameters=schema(), strict=False)
    namespace = dict(type='namespace', name='functions', description='', tools=[tool])
    items = [dict(type='additional_tools', id='tools', role='developer', tools=[namespace]),
             message('base', 'developer', BASE), message('dev', 'developer', DEVELOPER),
             message('question', 'user', project, SCENARIO), message('clock', 'developer', CLOCK)]
    return dict(input=items, model=MODEL, parallel_tool_calls=False, store=False, stream=True,
                tool_choice='auto', reasoning=dict(context='all_turns', effort='disabled'),
                client_metadata={METADATA: '{"reasoning_effort":"persistent"}'})


def payload(project):
    identities = dict(thread_id='thread', root_turn_id='root', session_id='synthetic', turn_id='turn')
    inner = dict(identities, installation_id='fixture', agent_name='reader', window_id='window',
                 context_window_id='context', window_number=1, turn_started_at_unix_ms=1234567890000,
                 model=MODEL, history_initialization='new', request_kind='turn',
                 sandbox_mode='read-only', sandbox='seatbelt', node_repl_disabled=False,
                 auto_review_enabled=False, node_repl_auto_review_required=True,
                 analytics_enabled=False, reasoning_effort='persistent')
    outer = identities | {METADATA: json.dumps(inner), 'x-codex-installation-id': 'fixture',
                          'x-codex-window-id': 'window', 'originator': 'fixture'}
    return compact_payload(project) | dict(client_metadata=outer, prompt_cache_key='synthetic',
                                           text=dict(verbosity='low'),
                                           include=['reasoning.encrypted_content'])


def check(intent, body, *, thread=None, turn=None, **options):
    return intent.check(thread=intent.thread_start() if thread is None else thread,
                        started=started(), turn=intent.turn_start(started()) if turn is None else turn,
                        outgoing=json.dumps(body) if isinstance(body, dict) else body, **options)


class IsolatedClient(unittest.TestCase):
    def test_explicit_settings_and_inputs_match_the_isolated_app_requests(self):
        intent = case()
        tool = dict(type='function', name=CLAIMS, description='Look up a synthetic claim.',
                    inputSchema=schema())
        self.assertEqual(intent.thread_start(), dict(method='thread/start', params=dict(
            environments=[], selectedCapabilityRoots=[], ephemeral=True, isolatedDynamicTools=True,
            dynamicTools=[tool], allowProviderModelFallback=False, model=MODEL,
            modelProvider='inspection', baseInstructions=BASE, developerInstructions=DEVELOPER,
            serviceTier='default')))
        self.assertEqual(intent.turn_start(started()), dict(method='turn/start', params=dict(
            threadId='thread', environments=[], effort='persistent', serviceTierForTurn='default',
            input=[dict(type='text', text=intent.project), dict(type='text', text=SCENARIO)])))

    def test_only_the_guide_changes_between_arms(self):
        names = (CLAIMS, 'tasks_get', 'tasks_spec_get', 'events_list', 'session_list',
                 'session_start', 'tasks_dispatch', 'asks_create', 'session_read_file',
                 'session_search_replace', 'session_write_file')
        first, second = case(tools=names), case('Short guide.', tools=names)
        self.assertEqual(first.thread_start(), second.thread_start())
        tools = first.thread_start()['params']['dynamicTools']
        self.assertEqual(tuple(tool['name'] for tool in tools), names)
        for tool in tools:
            self.assertIs(tool['inputSchema']['additionalProperties'], False)
        one, two = first.turn_start(started()), second.turn_start(started())
        self.assertEqual(one['params']['input'].pop(0), dict(type='text', text=first.project))
        self.assertEqual(two['params']['input'].pop(0), dict(type='text', text=second.project))
        self.assertNotEqual(first.project, second.project)
        self.assertEqual(one, two)

    def test_rejects_unknown_ambiguous_or_mutable_tool_definitions(self):
        for tools in [(), [CLAIMS], CLAIMS, (CLAIMS, CLAIMS), ('shell',), ('spawn_agent',),
                      ('functions.' + CLAIMS,), ('session_exec',), ('read_file',),
                      (dict(name=CLAIMS, description='extra'),), ('tasks_claims_list ',)]:
            with self.subTest(tools=tools), self.assertRaises(ValueError):
                case(tools=tools)

    def test_mutation_of_returned_client_data_cannot_change_the_allowlist(self):
        intent = case()
        tool = intent.thread_start()['params']['dynamicTools'][0]
        tool['inputSchema']['properties']['taskId']['type'] = 'array'
        tool['name'] = 'shell'
        fresh = intent.thread_start()['params']['dynamicTools'][0]
        self.assertEqual((fresh['inputSchema'], fresh['name']), (schema(), CLAIMS))

    def test_requires_unmodified_complete_project_input_and_separate_text_layers(self):
        intent = case()
        for bad in ['', envelope('  '), 'guide', intent.project[:-1], intent.project * 2,
                    intent.project + '\n', envelope(envelope('nested')), envelope('x</INSTRUCTIONS>')]:
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                case(project=bad, project_sha256=digest(bad))
        for change in [dict(project=envelope('short')), dict(project_sha256=''),
                       dict(base=' '), dict(developer=None), dict(scenario=''),
                       dict(scenario=intent.project), dict(developer=intent.project)]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                replace(intent, **change)

    def test_wrong_thread_response_cannot_bind_a_turn(self):
        for patch in [dict(model='other'), dict(modelProvider='openai'), dict(reasoningEffort='high'),
                      dict(reasoningEffort=None), dict(thread={}), dict(thread=dict(ephemeral=True)),
                      dict(thread=dict(id='x', ephemeral=1)), dict(thread=dict(id='x', ephemeral=False))]:
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                case().turn_start(started() | patch)

    def test_even_a_matching_capture_cannot_excuse_a_changed_client_request(self):
        intent = case()
        for request, changes in [
            ('thread', dict(environments=['local'], selectedCapabilityRoots=['.'], model='other',
                            modelProvider='live', allowProviderModelFallback=True,
                            isolatedDynamicTools=1, ephemeral=False, serviceTier='priority',
                            config={}, dynamicTools=[], baseInstructions='other')),
            ('turn', dict(environments=['local'], threadId='another', effort='high',
                          serviceTierForTurn='priority', input=[], cwd='here')),
        ]:
            for field, value in changes.items():
                with self.subTest(request=request, field=field), self.assertRaises(ValueError):
                    rpc = intent.thread_start() if request == 'thread' else intent.turn_start(started())
                    rpc['params'][field] = value
                    check(intent, payload(intent.project), **{request: rpc})
        with self.assertRaises(ValueError):
            check(intent, payload(intent.project), turn=intent.turn_start(started()) | {'method': 'resume'})


class OutgoingEvidence(unittest.TestCase):
    def setUp(self):
        self.intent = case()
        self.body = payload(self.intent.project)

    def test_reports_requested_and_observed_effort_separately(self):
        result = check(self.intent, json.dumps(self.body).encode())
        self.assertEqual(result, dict(model=MODEL, service_tier='default', requested_effort='persistent',
                                      metadata_effort='persistent', wire_effort='disabled', tools=(CLAIMS,)))
        self.body['input'].pop()
        self.assertEqual(check(self.intent, self.body), result)

    def test_two_tools_must_keep_the_requested_order_and_complete_schemas(self):
        intent = case(tools=(CLAIMS, 'asks_create'))
        tools = self.body['input'][0]['tools'][0]['tools']
        with self.assertRaises(ValueError):
            check(intent, self.body)
        parameters = dict(type='object', required=['question'], additionalProperties=False,
                          properties={k: dict(type='string') for k in ('question', 'title', 'kind')})
        tools.append(dict(type='function', name='asks_create', strict=False, parameters=parameters,
                          description='Simulate filing a question.'))
        self.assertEqual(check(intent, self.body)['tools'], intent.tools)
        tools.reverse()
        with self.assertRaises(ValueError):
            check(intent, self.body)

    def test_transport_metadata_cannot_change_the_bound_thread_or_inject_settings(self):
        metadata = self.body['client_metadata']
        self.body['tools'] = []
        self.assertEqual(check(self.intent, self.body)['tools'], (CLAIMS,))
        for patch in [dict(thread_id='other'), dict(extra='other'), dict(originator=dict(hidden='x'))]:
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                check(self.intent, self.body | dict(client_metadata=metadata | patch))

    def test_compact_fixture_requires_explicit_synthetic_mode_and_cannot_mix_shapes(self):
        compact = compact_payload(self.intent.project)
        with self.assertRaises(ValueError):
            check(self.intent, compact)
        result = check(self.intent, compact, synthetic_compact=True)
        self.assertEqual(result['metadata_effort'], 'persistent')
        for changed in [self.body, compact | dict(client_metadata=self.body['client_metadata']),
                        compact | dict(text=dict(verbosity='low')), compact | dict(include=[])]:
            with self.subTest(keys=list(changed)), self.assertRaises(ValueError):
                check(self.intent, changed, synthetic_compact=True)

    def test_missing_or_extra_metadata_fields_are_rejected_at_both_levels(self):
        outer = self.body['client_metadata']
        inner = json.loads(outer[METADATA])
        for fields in [outer, inner]:
            for missing in fields:
                with self.subTest(missing=missing, inner=fields is inner), self.assertRaises(ValueError):
                    reduced = {key: v for key, v in fields.items() if key != missing}
                    metadata = outer | {METADATA: json.dumps(reduced)} if fields is inner else reduced
                    check(self.intent, self.body | dict(client_metadata=metadata))
        outer[METADATA] = json.dumps(inner | dict(extra='hidden'))
        with self.assertRaises(ValueError):
            check(self.intent, self.body)

    def test_inner_metadata_must_bind_all_four_identities_and_exact_control_types(self):
        outer = self.body['client_metadata']
        inner = json.loads(outer[METADATA])
        changes = dict(thread_id='other', root_turn_id='other', session_id='other', turn_id='other',
                       installation_id='', agent_name='  ', window_id=1, context_window_id=None,
                       window_number=True, turn_started_at_unix_ms=1.0, model='other',
                       history_initialization='resume', request_kind='other', sandbox_mode='write',
                       sandbox='other', node_repl_disabled=0, auto_review_enabled=True,
                       node_repl_auto_review_required=1, analytics_enabled=True, reasoning_effort='high')
        self.assertEqual(changes.keys(), inner.keys())
        for field, value in changes.items():
            with self.subTest(field=field), self.assertRaises(ValueError):
                outer[METADATA] = json.dumps(inner | {field: value})
                check(self.intent, self.body)
        outer['thread_id'] = 'other'
        outer[METADATA] = json.dumps(inner | dict(thread_id='other'))
        with self.assertRaises(ValueError):
            check(self.intent, self.body)

    def test_nonempty_installation_and_window_must_match_across_metadata_layers(self):
        outer = self.body['client_metadata']
        inner = json.loads(outer[METADATA])
        for key, header in [('installation_id', 'x-codex-installation-id'),
                            ('window_id', 'x-codex-window-id')]:
            for change in [{header: 'other'}, {METADATA: json.dumps(inner | {key: 'other'})}]:
                with self.subTest(field=key, layer=next(iter(change))), self.assertRaises(ValueError):
                    check(self.intent, self.body | dict(client_metadata=outer | change))

    def test_wrong_echoed_service_tier_is_an_error_even_if_outgoing_body_matches(self):
        with self.assertRaises(ValueError):
            self.intent.turn_start(started() | dict(serviceTier='priority'))

    def test_rejects_shell_network_file_or_delegation_nested_beside_allowed_tool(self):
        for name in ('shell', 'web_search', 'read_file', 'spawn_agent', 'session_exec', CLAIMS):
            with self.subTest(name=name), self.assertRaises(ValueError):
                body = payload(self.intent.project) | dict(tools=[])
                tools = body['input'][0]['tools'][0]['tools']
                tools.append(tools[0] | dict(name=name))
                check(self.intent, body)

    def test_rejects_changes_within_the_namespace_and_schema(self):
        for patch in [dict(name='other'), dict(description='hidden'), dict(tools=[]),
                      dict(type='function'), dict(extra='text')]:
            with self.subTest(namespace=patch), self.assertRaises(ValueError):
                body = payload(self.intent.project)
                body['input'][0]['tools'][0].update(patch)
                check(self.intent, body)
        for patch in [dict(strict=0), dict(name='asks_create'), dict(description='different'),
                      dict(parameters=schema() | dict(additionalProperties=True)), dict(namespace='extra')]:
            with self.subTest(tool=patch), self.assertRaises(ValueError):
                body = payload(self.intent.project)
                body['input'][0]['tools'][0]['tools'][0].update(patch)
                check(self.intent, body)

    def test_rejects_missing_repeated_reordered_and_inherited_input(self):
        items = self.body['input']
        for changed in [items[1:], items[:3], items * 2, [*items, items[-1] | dict(id='second')],
                        [*items, message('extra', 'developer', 'hidden')], items[::-1],
                        [items[0], items[1] | dict(id='tools'), *items[2:]],
                        [items[0], items[1] | dict(role='user'), *items[2:]]]:
            with self.subTest(ids=[x['id'] for x in changed]), self.assertRaises(ValueError):
                check(self.intent, self.body | dict(input=changed))

    def test_every_layer_must_match_exactly(self):
        for index, block in [(1, 0), (2, 0), (3, 0), (3, 1)]:
            with self.subTest(index=index, block=block), self.assertRaises(ValueError):
                body = payload(self.intent.project)
                body['input'][index]['content'][block]['text'] += '\n'
                check(self.intent, body)

    def test_only_one_exact_utc_clock_is_permitted(self):
        for clock in [CLOCK + '\n', CLOCK.replace('26 05:', '32 05:'), CLOCK.replace(' UTC', ' EST'),
                      CLOCK.replace('05:', '5:'), CLOCK + CLOCK, 'hidden ' + CLOCK, '']:
            with self.subTest(clock=clock), self.assertRaises(ValueError):
                self.body['input'][-1]['content'][0]['text'] = clock
                check(self.intent, self.body)

    def test_requires_exact_outgoing_controls_without_extra_capabilities(self):
        for key in self.body:
            with self.subTest(missing=key), self.assertRaises(ValueError):
                check(self.intent, {k: v for k, v in self.body.items() if k != key})
        changes = dict(model='other', store=0, parallel_tool_calls=True, stream=1,
                       reasoning=dict(context='all_turns', effort='persistent'),
                       tool_choice='required', tools=[dict(name='shell')], instructions='hidden',
                       service_tier='priority', additional_tools=[], text=dict(input='hidden'),
                       include=['other'], prompt_cache_key={}, unknown='new')
        for patch in [dict(text=dict(verbosity='medium')), dict(text={}), dict(include=[])]:
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                check(self.intent, self.body | patch)
        for key, value in changes.items():
            with self.subTest(wrong=key), self.assertRaises(ValueError):
                check(self.intent, self.body | {key: value})

    def test_client_metadata_must_record_only_an_unambiguous_persistent_request(self):
        for value in [None, {}, '', '{', '[]', '{}', '{"reasoning_effort":"high"}',
                      '{"reasoning_effort":"high","reasoning_effort":"persistent"}',
                      '{"reasoning_effort":"persistent","instructions":"extra"}']:
            with self.subTest(value=value), self.assertRaises(ValueError):
                compact = compact_payload(self.intent.project)
                compact['client_metadata'][METADATA] = value
                check(self.intent, compact, synthetic_compact=True)
        metadata = self.body['client_metadata']
        metadata[METADATA] = '{"reasoning_effort":"high",' + metadata[METADATA][1:]
        with self.assertRaises(ValueError):
            check(self.intent, self.body)

    def test_rejects_invalid_duplicate_or_multiple_raw_requests(self):
        raw = json.dumps(self.body)
        for bad in [self.body['input'], raw + raw, '{"model":"other",' + raw[1:],
                    raw.replace('"strict": false', '"strict": true, "strict": false'),
                    b'\xff', 'null', '[]', '']:
            with self.subTest(kind=type(bad)), self.assertRaises(ValueError):
                check(self.intent, bad)


def load_tests(loader, tests, pattern):
    return seeded(tests)
