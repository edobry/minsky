import json
import unittest
from pathlib import Path

from instructions import codex as ci


class ProjectInstructions(unittest.TestCase):
    def test_only_the_expanded_arm_overrides_the_client_default(self):
        self.assertEqual(ci.cap_args(32768), [])
        self.assertEqual(ci.cap_args(262144), ['-c', 'project_doc_max_bytes=262144'])

    def test_probe_files_are_outside_the_benchmark_freshness_inputs(self):
        from agent import harness_preflight
        probe = Path(ci.__file__).resolve()
        self.assertFalse(probe.is_relative_to(harness_preflight.HERE))
        for entry in harness_preflight.INPUTS:
            self.assertFalse(probe.is_relative_to(harness_preflight.ROOT / entry))

    def test_separator_inside_the_project_is_content(self):
        text = 'first' + ci.PROJECT_SEPARATOR + 'second'
        self.assertEqual(ci.assess([text.encode()], self.prompt(text), 100, {})['status'], 'verified')

    def test_clean_control_requires_environment_and_no_project_or_global_document(self):
        env = [dict(type='message', role='user', content=[dict(type='input_text',
               text='<environment_context>\n</environment_context>')])]
        self.assertTrue(ci.clean_control(env))
        self.assertFalse(ci.clean_control([]))
        self.assertFalse(ci.clean_control(self.prompt('unexpected') + env))
        self.assertFalse(ci.clean_control(self.prompt('') + env))

    def test_global_control_must_survive_and_cannot_replace_project_bytes(self):
        for text in ['doc', 'mismatch' + ci.PROJECT_SEPARATOR + 'doc']:
            row = ci.assess([b'doc'], self.prompt(text), 3, {}, global_text='global')
            self.assertFalse(row['global_verified'])
            self.assertEqual(row['status'], 'failed')

    def test_client_version_mismatch_skips_measurement(self):
        self.assertEqual(ci.client_gate('codex-cli 0.179.0'), None)
        self.assertEqual(ci.client_gate('codex-cli 0.180.0')['status'], 'skipped')
        self.assertEqual(ci.client_gate(None)['status'], 'unavailable')

    def test_candidate_requires_both_real_arms_and_a_working_truncation_control(self):
        ok = dict(status='verified', matches_capped_input=True)
        cut = dict(status='failed', matches_capped_input=True)
        self.assertEqual(ci.verdict([ok, ok], cut, ok), 'verified')
        self.assertEqual(ci.verdict([cut, ok], cut, ok), 'failed')
        self.assertEqual(ci.verdict([ok, ok], dict(status='failed'), ok), 'failed')
        for status in ('unavailable', 'skipped', 'simulated'):
            self.assertEqual(ci.verdict([ok, dict(status=status)], cut, ok), 'failed')

    def test_explicit_override_wins_and_empty_files_do_not_hide_parent(self):
        docs = {Path('AGENTS.override.md'): b'  ', Path('AGENTS.md'): b'root',
                Path('sub/AGENTS.md'): b'other', Path('sub/AGENTS.override.md'): b'override'}
        self.assertEqual(ci.chain(docs, Path('sub')), [b'root', b'override'])

    def prompt(self, body):
        return [{'type': 'message', 'role': 'user', 'content': [
            {'type': 'input_text', 'text': '# AGENTS.md instructions for /repo\n\n'
             '<INSTRUCTIONS>\n' + body + '\n</INSTRUCTIONS>'}]}]

    def test_only_the_project_block_counts_and_evidence_excludes_personal_text(self):
        doc = b'Bun\n# Safety\nTAIL\n'
        prompt = self.prompt('PRIVATE\n\n--- project-doc ---\n\nBun\n# Sa')
        prompt.append({'type': 'message', 'role': 'user', 'content': [
            {'type': 'input_text', 'text': doc.decode()}]})
        row = ci.assess([doc], prompt, 8, {'bun': b'Bun', 'safety': b'# Safety\nTAIL'}, global_text='PRIVATE')
        self.assertEqual(row['status'], 'failed')
        self.assertEqual(row['last_complete_rule'], 'bun')
        self.assertEqual(row['missing_rules'], ['safety'])
        self.assertEqual(row['assembled_bytes'], 8)
        self.assertNotIn('PRIVATE', json.dumps(row))
        self.assertNotIn('TAIL', json.dumps(row))

    def test_nested_budget_counts_file_bytes_and_compares_the_joined_result(self):
        docs = [b'a' * 23994, b'b' * 13977]
        prefix = docs[0].decode() + '\n\n' + 'b' * 8774
        row = ci.assess(docs, self.prompt(prefix), 32768, {})
        self.assertEqual(row['status'], 'failed')
        self.assertEqual(row['assembled_bytes'], 32770)
        self.assertTrue(row['matches_capped_input'])
        full = ci.assess(docs, self.prompt(b'\n\n'.join(docs).decode()), 262144, {})
        self.assertEqual(full['status'], 'verified')
        self.assertEqual(full['expected_sha256'], full['assembled_sha256'])

    def test_byte_cut_and_spoofed_or_duplicate_blocks_never_pass(self):
        doc = 'aü'.encode()
        row = ci.assess([doc], self.prompt('a�'), 2, {})
        self.assertTrue(row['matches_capped_input'])
        self.assertEqual(row['status'], 'failed')
        for prompt in [[], self.prompt('xxxx'), self.prompt('aü') * 2]:
            self.assertEqual(ci.assess([doc], prompt, 3, {})['status'], 'failed')
