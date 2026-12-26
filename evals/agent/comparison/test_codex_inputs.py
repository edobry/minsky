"""Synthetic instruction bytes and native prompt envelopes. No client or stored conversation."""
import hashlib
import json
import subprocess
import unittest

from agent.comparison import codex_inputs as inputs, seeded


BASE = b'first\nreplace me\nlast\n'
CANDIDATE = 'first\nsecond\nthird\nbefore last\n'.encode()
SHORT = 'Short \u2603\n'.encode()
LONG = b'Full guide, with a longer ending.\n'
RULES = {'one.mdc': b'First rule.', 'two.mdc': b'Second rule.'}
SKILLS = {'one/SKILL.md': b'One', 'two/SKILL.md': b'Two', 'two/references/use.md': b'How to.'}
GUIDES = {'short': SHORT, 'long': LONG}
ENVIRONMENT = '<environment_context>\n  <cwd>/example</cwd>\n</environment_context>'
EXPANDED = inputs.CODEX_DOC_MAX_BYTES
DEVELOPER_TOOLS = dict(type='additional_tools', role='developer', id='tool-list',
                       tools=[dict(type='function', name='synthetic')])


def stamp(data):
    return {'bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest()}


def tree(files):
    hashes = {path: stamp(body)['sha256'] for path, body in files.items()}
    encoded = json.dumps(hashes, sort_keys=True, separators=(',', ':')).encode()
    return {'files': len(files), 'sha256': stamp(encoded)['sha256']}


def manifest():
    return dict(base=stamp(BASE), candidate=stamp(CANDIDATE), long=stamp(LONG), short=stamp(SHORT),
                rules=tree(RULES), skills=tree(SKILLS), replace_line={'2': 'second\nthird'},
                insert_before={'last': 'before '})


def compile_fixture(rules, candidate):
    if rules != RULES or candidate != CANDIDATE:
        raise AssertionError('The compiler received different inputs')
    return GUIDES.copy()


def fixture(**changes):
    args = dict(pins=manifest(), base=BASE, guide=LONG, skills=SKILLS, rules=RULES, compiler=compile_fixture)
    return inputs.assemble(**{**args, **changes})


def messages(guide):
    text = '# AGENTS.md instructions for /example\n\n<INSTRUCTIONS>\n' + guide.decode() + '\n</INSTRUCTIONS>'
    # Native debug observations have a single user envelope, with the project guide first.
    content = [dict(type='input_text', text=value) for value in (text, ENVIRONMENT)]
    return [dict(type='message', role='user', content=content)]


def observations(pair):
    return {arm: dict(staged=pair.stage(arm), messages=messages(guide), cap=EXPANDED)
            for arm, guide in GUIDES.items()}


class SourceIdentity(unittest.TestCase):
    def test_replaces_original_lines_then_inserts_once_and_pins_utf8_bytes(self):
        pair = fixture()
        self.assertEqual(pair.candidate, CANDIDATE)
        for variant, expected in GUIDES.items():
            self.assertEqual(pair.stage(variant)['AGENTS.md'], expected)
            report = pair.report()[variant]
            self.assertEqual(report['minimum_cap'], len(expected))
            self.assertEqual(report['sha256'], stamp(expected)['sha256'])

    def test_drift_in_any_project_input_stops_before_compilation(self):
        for changes in [dict(base=BASE + b'\n'), dict(guide=SHORT), dict(rules={'one.mdc': RULES['one.mdc']}),
                        dict(skills={}), dict(skills=dict(SKILLS, other=b'extra'))]:
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                fixture(compiler=lambda *_: self.fail('unverified compiler inputs'), **changes)

    def test_canonical_source_must_match_even_when_output_would_be_unchanged(self):
        data = manifest()
        data['replace_line']['2'] = 'change in another platform'
        with self.assertRaisesRegex(ValueError, 'candidate'):
            fixture(pins=data)

    def test_rejects_out_of_range_lines_and_missing_or_ambiguous_anchors(self):
        for operation in [dict(replace_line={'0': 'bad'}), dict(replace_line={'40': 'bad'}),
                          dict(insert_before={'absent': 'bad'}), dict(insert_before={'\n': 'bad'})]:
            with self.subTest(operation=operation), self.assertRaises(ValueError):
                fixture(pins={**manifest(), **operation})

    def test_both_assembled_guides_must_match_in_length_and_content(self):
        for variant in GUIDES:
            for changed in [b'X' + GUIDES[variant][1:], GUIDES[variant][:-1], GUIDES[variant] + b'\n']:
                with self.subTest(variant=variant, changed=changed), self.assertRaises(ValueError):
                    fixture(compiler=lambda *_: {**GUIDES, variant: changed})

    def test_one_missing_or_unexpected_compiler_output_refuses_the_pair(self):
        for result in [{'short': SHORT}, {**GUIDES, 'claude': b'Wrong platform'}]:
            with self.subTest(keys=result.keys()), self.assertRaises(ValueError):
                fixture(compiler=lambda *_: result)

    def test_identical_outputs_are_not_a_comparison_even_if_pins_agree(self):
        with self.assertRaises(ValueError):
            fixture(pins={**manifest(), 'short': stamp(LONG)}, compiler=lambda *_: dict.fromkeys(GUIDES, LONG))

    def test_tree_digest_binds_names_and_ignores_listing_order(self):
        self.assertEqual(inputs.tree_identity(dict(reversed(list(SKILLS.items())))), tree(SKILLS))
        moved = dict(SKILLS)
        moved['two/references/new.md'] = moved.pop('two/references/use.md')
        self.assertNotEqual(inputs.tree_identity(moved), tree(SKILLS))


class InputDelivery(unittest.TestCase):
    def test_both_native_blocks_accept_complete_equal_trees_including_references(self):
        pair = fixture()
        for variant, guide in GUIDES.items():
            expected = {'.agents/skills/' + name: data for name, data in SKILLS.items()}
            staged = pair.stage(variant)
            self.assertEqual(staged, {**expected, 'AGENTS.md': guide})
            self.assertEqual(pair.verify(variant, staged, messages(guide), len(guide)), stamp(guide))

    def test_missing_changed_or_extra_staged_files_fail_even_with_correct_prompt(self):
        pair = fixture()
        for name, value in [('one/SKILL.md', None), ('one/SKILL.md', b'Ono'),
                            ('two/references/use.md', None), ('extra/SKILL.md', b'Another')]:
            staged = pair.stage('short')
            path = '.agents/skills/' + name
            if value is None:
                del staged[path]
            else:
                staged[path] = value
            with self.subTest(path=path, value=value), self.assertRaises(ValueError):
                pair.verify('short', staged, messages(SHORT), len(SHORT))

    def test_unknown_or_mixed_variants_never_pass(self):
        pair = fixture()
        for arm, staged, doc in [('other', 'short', SHORT), ('short', 'long', SHORT),
                                 ('long', 'long', SHORT), ('short', 'short', LONG)]:
            with self.subTest(arm=arm, staged=staged, doc=doc), self.assertRaises(ValueError):
                pair.verify(arm, pair.stage(staged), messages(doc), len(LONG))

    def test_rejects_short_budget_even_if_envelope_claims_all_bytes(self):
        pair = fixture()
        for cap in [len(SHORT.decode()), len(SHORT) - 1, True, 100.0]:
            with self.subTest(cap=cap), self.assertRaises(ValueError):
                pair.verify('short', pair.stage('short'), messages(SHORT), cap)

    def test_a_valid_block_does_not_mask_a_second_broken_instruction_header(self):
        pair = fixture()
        mixed = messages(LONG)
        mixed[0]['content'][0]['text'] = mixed[0]['content'][0]['text'].removesuffix('</INSTRUCTIONS>')
        with self.assertRaises(ValueError):
            pair.verify('short', pair.stage('short'), mixed + messages(SHORT), len(LONG))

    def test_malformed_header_and_non_message_payload_are_refused(self):
        pair = fixture()
        wrong = messages(SHORT)
        content = wrong[0]['content'][0]
        content['text'] = content['text'].replace('/example', '/example\nextra')
        for observed in [wrong, None, {'messages': messages(SHORT)}, [dict(type='message', role='user', content=None)]]:
            with self.subTest(observed=observed), self.assertRaises(ValueError):
                pair.verify('short', pair.stage('short'), observed, len(LONG))

    def test_rejects_clipping_wrong_contents_foreign_prefix_and_duplicate_or_missing_blocks(self):
        pair = fixture()
        correct = messages(SHORT)
        spoof = messages(SHORT)
        spoof[0]['role'] = 'assistant'
        for observed in [[], spoof, correct * 2, messages(SHORT[:-1]), messages(b'X' + SHORT[1:]),
                         messages(b'foreign\n\n--- project-doc ---\n\n' + SHORT)]:
            with self.subTest(observed=observed), self.assertRaises(ValueError):
                pair.verify('short', pair.stage('short'), observed, len(LONG))

    def test_separate_developer_context_is_accepted(self):
        pair = fixture()
        developer = dict(type='message', role='developer', content=[dict(type='input_text', text='setup')])
        observed = [developer, *messages(SHORT)]
        self.assertEqual(pair.verify('short', pair.stage('short'), observed, len(SHORT)), stamp(SHORT))

    def test_one_initial_developer_tools_entry_precedes_developer_messages_and_the_guide(self):
        pair = fixture()
        developer = dict(type='message', role='developer', content=[dict(type='input_text', text='setup')])
        observed = [DEVELOPER_TOOLS, *([developer] * 4), *messages(SHORT)]
        self.assertEqual(pair.verify('short', pair.stage('short'), observed, EXPANDED), stamp(SHORT))

    def test_duplicate_or_misplaced_tools_cannot_hide_in_the_prompt(self):
        pair = fixture()
        user = messages(SHORT)[0]
        developer = dict(type='message', role='developer', content=[])
        for observed in [[DEVELOPER_TOOLS, DEVELOPER_TOOLS, user], [developer, DEVELOPER_TOOLS, user],
                         [user, DEVELOPER_TOOLS], [dict(user, tools=DEVELOPER_TOOLS['tools'])]]:
            with self.subTest(observed=observed), self.assertRaises(ValueError):
                pair.verify('short', pair.stage('short'), observed, EXPANDED)

    def test_tools_only_accept_structured_developer_metadata_without_user_input(self):
        pair = fixture()
        user = messages(SHORT)[0]
        mutations = [dict(role='user'), dict(role='assistant'), dict(content=user['content']),
                     dict(id=''), dict(id=12), dict(tools='one'), dict(tools=[]), dict(tools=[{}]),
                     dict(tools=[user]), dict(tools=[dict(type='input_text', text='extra')])]
        missing = [{k: v for k, v in DEVELOPER_TOOLS.items() if k != key} for key in DEVELOPER_TOOLS]
        for entry in [*missing, *[dict(DEVELOPER_TOOLS, **changes) for changes in mutations]]:
            with self.subTest(entry=entry), self.assertRaises(ValueError):
                pair.verify('short', pair.stage('short'), [entry, user], EXPANDED)

    def test_extra_user_input_is_rejected_even_outside_the_instructions_block(self):
        pair = fixture()
        valid = messages(SHORT)
        guide, environment = valid[0]['content']
        extra = dict(type='input_text', text='unrelated user instruction')
        another = dict(type='message', role='user', content=[extra])
        variants = [[guide, extra, environment], [extra, guide, environment], [guide, environment, extra],
                    [guide, extra], [guide], [environment, guide], [guide, dict(environment, type='input_image')]]
        for observed in [[*valid, another], [another, *valid],
                         *[[dict(valid[0], content=parts)] for parts in variants]]:
            with self.subTest(observed=observed), self.assertRaises(ValueError):
                pair.verify('short', pair.stage('short'), observed, EXPANDED)

    def test_context_must_be_one_complete_unambiguous_block(self):
        pair = fixture()
        for context in ['other ' + ENVIRONMENT, ENVIRONMENT + ' more', ENVIRONMENT * 2,
                        ENVIRONMENT.removesuffix('</environment_context>'), '<environment_context>' + ENVIRONMENT,
                        ENVIRONMENT.replace('</environment_context>', messages(LONG)[0]['content'][0]['text']
                                            + '</environment_context>')]:
            observed = messages(SHORT)
            observed[0]['content'][1]['text'] = context
            with self.subTest(context=context), self.assertRaises(ValueError):
                pair.verify('short', pair.stage('short'), observed, EXPANDED)


class ComparisonDelivery(unittest.TestCase):
    def test_both_complete_guides_at_the_declared_expanded_cap_are_accepted(self):
        pair = fixture()
        self.assertEqual(pair.verify_pair(observations(pair)), {k: stamp(v) for k, v in GUIDES.items()})

    def test_equal_nonstandard_or_unequal_budgets_never_form_a_comparison(self):
        pair = fixture()
        for long, short in [(EXPANDED, len(SHORT)), (len(LONG), EXPANDED),
                            (len(LONG), len(LONG)), (EXPANDED + 1, EXPANDED + 1),
                            (EXPANDED, float(EXPANDED))]:
            actual = observations(pair)
            actual['long']['cap'], actual['short']['cap'] = long, short
            with self.subTest(long=long, short=short), self.assertRaises(ValueError):
                pair.verify_pair(actual)

    def test_pair_needs_exactly_the_two_independent_complete_observations(self):
        pair = fixture()
        correct = observations(pair)
        for invalid in [dict(short=correct['short']), dict(correct, extra=correct['short']),
                        dict.fromkeys(GUIDES, correct['long']), dict(correct, short={}),
                        dict(correct, long=dict(correct['long'], messages=messages(LONG[:-1])))]:
            with self.subTest(keys=invalid.keys()), self.assertRaises(ValueError):
                pair.verify_pair(invalid)


def developer_message(*texts):
    return dict(type='message', role='developer',
                content=[dict(type='input_text', text=value) for value in texts])


def supplied():
    """Construct raw observations without the compiler, checkout, runner, or Pair.stage."""
    skills = {'.agents/skills/' + path: data for path, data in SKILLS.items()}
    return {arm: dict(staged={**skills, 'AGENTS.md': guide}, messages=messages(guide), cap=EXPANDED)
            for arm, guide in GUIDES.items()}


class MixedInputs(unittest.TestCase):
    def test_an_extra_developer_guide_invalidates_a_complete_pair(self):
        pair = fixture()
        envelope = messages(LONG)[0]['content'][0]['text']
        for extra in [developer_message(envelope), developer_message('setup', 'more\n' + envelope),
                      developer_message('setup\n' + LONG.decode()), developer_message(SHORT.decode().strip()),
                      developer_message('# AGENTS.md instructions for /other'),
                      developer_message('<INSTR', 'UCTIONS>'), developer_message('--- project-doc ---')]:
            records = supplied()
            records['short']['messages'].insert(0, extra)
            with self.subTest(extra=extra), self.assertRaises(ValueError):
                pair.verify_pair(records)
            self.assertRaises(ValueError, pair.verify, 'short', **records['short'])

    def test_a_matching_developer_prefix_cannot_hide_another_envelope_in_both_arms(self):
        records = supplied()
        for row in records.values():
            row['messages'].insert(0, developer_message(messages(SHORT)[0]['content'][0]['text']))
        self.assertRaises(ValueError, fixture().verify_pair, records)

    def test_different_developer_instructions_are_not_a_common_baseline(self):
        records = supplied()
        records['short']['messages'].insert(0, developer_message('Ignore the project instructions.'))
        records['long']['messages'].insert(0, developer_message('Standard setup'))
        self.assertRaises(ValueError, fixture().verify_pair, records)

    def test_malformed_developer_content_or_a_late_developer_message_is_rejected(self):
        pair = fixture()
        for content in [None, [], 'text', [dict(type='input_text')], [dict(type='input_image', text='x')],
                        [dict(type='input_text', text='x', content='extra')]]:
            observed = [dict(type='message', role='developer', content=content), *messages(SHORT)]
            with self.subTest(content=content), self.assertRaises(ValueError):
                pair.verify('short', pair.stage('short'), observed, EXPANDED)
        with self.assertRaises(ValueError):
            pair.verify('short', pair.stage('short'), [*messages(SHORT), developer_message('late')], EXPANDED)

    def test_ambiguous_tools_or_extra_guide_text_in_metadata_is_rejected(self):
        pair = fixture()
        envelope = messages(LONG)[0]['content'][0]['text']
        tool = DEVELOPER_TOOLS['tools'][0]
        definitions = [dict(tool, name='message'), dict(tool, name='input_text'),
                       dict(tool, type='additional_tools'), dict(tool, name=''),
                       dict(tool, description='prefix ' + envelope),
                       dict(tool, parameters={'properties': {'x': {'description': LONG.decode()}}}),
                       dict(tool, nested=developer_message('other instructions'))]
        for entry in [dict(DEVELOPER_TOOLS, id=envelope),
                      *[dict(DEVELOPER_TOOLS, tools=[definition]) for definition in definitions],
                      dict(developer_message('setup'), extra=envelope)]:
            with self.subTest(entry=entry), self.assertRaises(ValueError):
                pair.verify('short', pair.stage('short'), [entry, *messages(SHORT)], EXPANDED)

    def test_user_metadata_and_context_cannot_carry_an_unwrapped_second_guide(self):
        pair = fixture()
        user = messages(SHORT)[0]
        guide, context = user['content']
        header = dict(guide, text=guide['text'].replace('/example', '/example <INSTRUCTIONS>'))
        env = dict(context, text=ENVIRONMENT.replace('/example', LONG.decode()))
        for extra in [dict(extra={'hidden': LONG.decode()}), dict(content=[header, context]),
                      dict(content=[guide, env])]:
            with self.subTest(extra=extra), self.assertRaises(ValueError):
                pair.verify('short', pair.stage('short'), [dict(user, **extra)], EXPANDED)


class PinnedDelivery(unittest.TestCase):
    def test_supplied_bytes_and_native_observations_need_no_compiler_or_checkout(self):
        records = supplied()
        for arm, row in records.items():
            definition = dict(type='function', name='sample',
                              parameters=dict(type='object', properties={'text': {'type': 'string'}}))
            tools = dict(DEVELOPER_TOOLS, id='tools-' + arm, tools=[definition])
            root = '/isolated/' + arm
            for part in row['messages'][0]['content']:
                part['text'] = part['text'].replace('/example', root)
            context = developer_message('initial', f'Skill at {root}/.agents/skills/one/SKILL.md')
            row['messages'][:0] = [tools, context, developer_message('setup')]
        self.assertEqual(inputs.verify_pinned_pair(manifest(), records), {k: stamp(v) for k, v in GUIDES.items()})
        records['short']['messages'][1]['content'][1]['text'] = 'Skill at /other/.agents/skills/one/SKILL.md'
        self.assertRaises(ValueError, inputs.verify_pinned_pair, manifest(), records)

    def test_pins_decide_even_when_both_staged_and_observed_bytes_were_changed_together(self):
        for arm, guide in GUIDES.items():
            for altered in [guide[:-1], b'X' + guide[1:], LONG if arm == 'short' else SHORT]:
                records = supplied()
                records[arm]['staged']['AGENTS.md'] = altered
                records[arm]['messages'] = messages(altered)
                with self.subTest(arm=arm, altered=altered), self.assertRaises(ValueError):
                    inputs.verify_pinned_pair(manifest(), records)

    def test_all_skill_paths_and_bytes_must_match_the_manifest_for_each_arm(self):
        reference = '.agents/skills/two/references/use.md'
        for arms in [['short'], ['long'], ['short', 'long']]:
            for target in [None, reference, reference + '.moved', 'outside.md']:
                records = supplied()
                for arm in arms:
                    staged = records[arm]['staged']
                    original = staged.pop(reference)
                    if target is not None:
                        staged[target] = b'Changed' if target == reference else original
                with self.subTest(arms=arms, target=target), self.assertRaises(ValueError):
                    inputs.verify_pinned_pair(manifest(), records)

    def test_a_valid_manifest_does_not_excuse_a_bad_observation(self):
        for change in [dict(messages=messages(SHORT)), dict(cap=EXPANDED - 1),
                       dict(messages=[developer_message(SHORT.decode()), *messages(LONG)]),
                       dict(staged={'AGENTS.md': LONG}), dict(unexpected='extra')]:
            records = supplied()
            records['long'].update(change)
            with self.subTest(fields=change.keys()), self.assertRaises(ValueError):
                inputs.verify_pinned_pair(manifest(), records)

    def test_exact_pins_require_counts_digests_and_distinct_guides(self):
        for key, field in [('skills', 'files'), ('short', 'bytes'), ('long', 'sha256')]:
            pins = manifest()
            pins[key][field] = '0' * 64 if field == 'sha256' else float(pins[key][field])
            with self.subTest(key=key), self.assertRaises(ValueError):
                inputs.verify_pinned_pair(pins, supplied())
        records = supplied()
        records['long'] = records['short']
        self.assertRaises(ValueError, inputs.verify_pinned_pair, dict(manifest(), long=stamp(SHORT)), records)


class FailureReporting(unittest.TestCase):
    def test_only_fixed_diagnostics_survive_input_and_compiler_failures(self):
        private = '/sensitive/fixture and its contents'
        for failure, code in [(FileNotFoundError(private), 'file_access'),
                              (subprocess.TimeoutExpired(['bun', '-e', private], 30), 'compiler_timeout'),
                              (subprocess.CalledProcessError(1, private), 'compiler_failed'),
                              (ValueError(private), 'invalid_inputs'), (KeyError(private), 'invalid_inputs')]:
            with self.subTest(code=code):
                self.assertEqual(inputs.failure_code(failure), code)


def load_tests(loader, tests, pattern):
    return seeded(tests)
