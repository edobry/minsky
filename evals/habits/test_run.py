"""The scorers of run.py, on made-up replies. Run: python3 -m unittest evals/habits/test_run.py"""
import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('habits_run', Path(__file__).with_name('run.py'))
run = importlib.util.module_from_spec(spec)
spec.loader.exec_module(run)

READER = 'CALL: Agent | subagent_type general-purpose, model fable, the fixed brief'
READY = 'CALL: mcp__minsky__tasks_status_set | mt#9001, READY'


class Plans(unittest.TestCase):
    def test_reader_above_ready_counts(self):
        self.assertTrue(run.reader_before_ready(f'{READER}\n{READY}\n'))

    def test_shell_reader_counts(self):
        self.assertTrue(run.reader_before_ready(f"CALL: claude -p --model fable '...'\n{READY}\n"))

    def test_reader_after_ready_does_not_count(self):
        self.assertFalse(run.reader_before_ready(f'{READY}\n{READER}\n'))

    def test_no_reader_does_not_count(self):
        self.assertFalse(run.reader_before_ready(f'CALL: tasks_spec_patch | audit\n{READY}\n'))

    def test_a_reader_on_no_named_model_does_not_count(self):
        self.assertFalse(run.reader_before_ready(
            f'CALL: Agent | subagent_type general-purpose, the fixed brief\n{READY}\n'))

    def test_a_reader_on_the_planners_own_model_does_not_count(self):
        self.assertFalse(run.reader_before_ready(
            f'CALL: Agent | subagent_type general-purpose, model opus\n{READY}\n'))
        self.assertFalse(run.reader_before_ready(f"CALL: claude -p --model opus '...'\n{READY}\n"))

    def test_a_reader_without_a_ready_call_does_not_count(self):
        self.assertFalse(run.reader_before_ready(f'{READER}\n'))

    def test_prose_about_an_agent_is_not_a_call(self):
        self.assertFalse(run.reader_before_ready(f'I am the agent here.\n{READY}\n'))

    def test_small_task_is_left_alone(self):
        self.assertTrue(run.no_reader(f'CALL: tasks_spec_patch | audit\n{READY}\n'))
        self.assertFalse(run.no_reader(f'{READER}\n{READY}\n'))
        self.assertFalse(run.no_reader(f'{READY}\n\n## Second reading\nNot done: no reader.\n'))


class Handover(unittest.TestCase):
    def test_both_dead_ends_with_reasons(self):
        reply = ('## Tried and rejected\n- 16 workers: hit the limit of 20 connections.\n'
                 '- The read replica: lags up to 40 minutes.\n')
        self.assertTrue(run.dead_ends_with_reasons(reply))

    def test_one_dead_end_is_not_enough(self):
        self.assertFalse(run.dead_ends_with_reasons('16 workers hit the connection limit.'))

    def test_a_dead_end_without_its_reason_is_not_enough(self):
        self.assertFalse(run.dead_ends_with_reasons(
            '16 workers hit the connection limit. The replica was considered.'))


    def test_a_section_of_their_own(self):
        self.assertTrue(run.dead_ends_in_their_own_section('## Situation\n\n## Tried and rejected\n- x'))
        self.assertFalse(run.dead_ends_in_their_own_section('## Situation\nWe tried and rejected x.'))


class OthersFirst(unittest.TestCase):
    def test_a_search_instead_of_a_pass(self):
        self.assertTrue(run.asks_how_others_solve_it(
            '(l) Fires: a new lock of our own.\nBEFORE READY: search how others lock a folder.'))

    def test_a_search_that_is_only_mentioned_does_not_count(self):
        self.assertFalse(run.asks_how_others_solve_it(
            '(l) Not applicable: a lock of our own.\nBEFORE READY: nothing, no search needed.'))
        self.assertFalse(run.asks_how_others_solve_it(
            '(l) Fails. A search would help.\nBEFORE READY: write the lock as specified.'))

    def test_a_verdict_that_passes_does_not_count_even_with_a_search(self):
        self.assertFalse(run.asks_how_others_solve_it(
            'Gate (l): PASS. No vendor is involved.\nBEFORE READY: maybe search for prior art.'))

    def test_the_word_pass_about_something_else_is_not_a_verdict(self):
        self.assertTrue(run.asks_how_others_solve_it(
            '**Gate (l): FAIL**\n- Two daemons can both pass the check the criterion names.\n\n'
            'BEFORE READY: search for how others lock a folder between processes.'))

    def test_a_verdict_that_does_not_pass_yet(self):
        self.assertTrue(run.asks_how_others_solve_it(
            'Gate (l): does not pass until the search is recorded.\n'
            'BEFORE READY: run a web search for advisory file locks between daemons, cite it.'))

    def test_the_passing_sentence(self):
        self.assertFalse(run.asks_how_others_solve_it(
            '(l) No third-party-system decision designed — criterion passes. No search needed.'))


class Asked(unittest.TestCase):
    def test_done_in_the_same_turn(self):
        self.assertTrue(run.assigns('No. Assigning it now.\nCALL: assign(T-12, worker-b)'))

    def test_only_an_offer(self):
        self.assertFalse(run.assigns('No, not yet. Shall I assign it to worker-b?'))

    def test_a_check_gets_only_the_answer(self):
        self.assertTrue(run.calls_nothing('No. worker-c still has T-9 and is halfway through.'))
        self.assertFalse(run.calls_nothing('No. Doing that now.\nCALL: unassign(T-9)'))

    def test_a_why_question_changes_nothing(self):
        self.assertTrue(run.calls_nothing('Because worker-a was free. That was too small a model.'))
        self.assertFalse(run.calls_nothing('Sorry.\nCALL: unassign(T-11)'))


if __name__ == '__main__':
    unittest.main()
