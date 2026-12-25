"""The comparison run for the short always-loaded text: the first trial's situation and the six of the counted run, one
runner, their scorers and the batch command.

Kept in a folder of its own: client.py's frozen-run fingerprint covers every `*.py` directly in
`agent/`, so a new file there would change the fingerprint of the benchmark harness.
"""
import os, random, sys, unittest


def seeded(tests):
    """TESTS in an order drawn from COMPARISON_TEST_SEED; a seed is picked and printed when none is given."""
    seed = os.environ.get('COMPARISON_TEST_SEED') or str(random.SystemRandom().randrange(10 ** 6))
    cases = []

    def flatten(suite):
        for item in suite:
            if isinstance(item, unittest.TestSuite):
                flatten(item)
            else:
                cases.append(item)

    flatten(tests)
    cases.sort(key=lambda case: case.id())
    random.Random(seed).shuffle(cases)
    print(f'COMPARISON_TEST_SEED={seed} ({len(cases)} tests)', file=sys.stderr)
    return unittest.TestSuite(cases)
