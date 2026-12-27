"""Command-line controls for the synthetic launcher. No live mode or provider arguments."""

import argparse
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import time

from agent import paired_comparison as comparison
from agent.paired_controller import ACTIVE_KEYS, ARMS
from agent.paired_launch_batch import exercise_round
from agent.paired_launcher import fixture, run_control
from agent.paired_local_receiver import ReceiverError


def _arguments(argv):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    sub = parser.add_subparsers(dest='mode', required=True)
    one = sub.add_parser('one', allow_abbrev=False, help='Exercise one selected local control')
    batch = sub.add_parser('round', allow_abbrev=False, help='Complete all local controls and check the blind join')
    for action in (one, batch):
        action.add_argument('--directory', type=Path, required=True, help='An empty private control directory')
        action.add_argument('--approve-synthetic', action='store_true', required=True,
                            help='Allow this local exercise only. No sign-in or real service.')
    one.add_argument('--case', choices=ACTIVE_KEYS, required=True)
    one.add_argument('--client', choices=tuple(comparison.RUNTIME), required=True)
    one.add_argument('--arm', choices=ARMS, required=True)
    one.add_argument('--tier', choices=(1, 2), type=int, required=True)
    batch.add_argument('--gemini-profiles', type=int, choices=(1, 2), required=True)
    return parser.parse_args(argv)


def _one(args, plan, pins):
    models = [p['modelCandidate'] for p in plan['participants'] if p['provider'] == args.client]
    model = models[args.tier - 1]
    key, = (row['blindId'] for row in plan['schedule']
            if row['modelCandidate'] == model and row['arm'] == args.arm and row['task'] == args.case)
    controls = fixture(plan, key, now_ns=time.monotonic_ns(), approve_synthetic=args.approve_synthetic)
    result = run_control(args.directory, plan, key, **pins, **controls)
    return _report(args, result)


def _report(args, result):
    record = result['observation']
    if record['status'] != 'completed' or not result['cutoff']['retired']:
        raise ValueError('incomplete control')
    report = dict(synthetic=True, launch=False, scored=False, case=args.case, arm=args.arm,
                  client=args.client, tier=args.tier, status=record['status'],
                  admitted=record['admitted'], received=record['observed'],
                  timingUsable=result['timing']['timing_usable'], retired=result['cutoff']['retired'])
    if record['accountingComplete'] is False:
        report['usage'] = 'unknown'
    return report


def main(argv=None):
    args = _arguments(argv)
    try:
        if args.directory.is_symlink() or any(args.directory.iterdir()):
            raise ValueError('directory must be empty')
        both = args.mode == 'one' or args.gemini_profiles == 2
        plan = comparison.build_plan(**comparison.example_inputs(two_gemini=both))
        pins = dict(commitment=comparison.commitment(plan), original_profiles=comparison.example_originals())
        if args.mode == 'one':
            report = _one(args, plan, pins)
        else:
            now = time.monotonic_ns()
            controls = {row['blindId']: fixture(plan, row['blindId'], now_ns=now,
                                                approve_synthetic=args.approve_synthetic)
                        for row in plan['schedule']}
            report = exercise_round(args.directory, plan, controls, **pins)
    except (OSError, ValueError, ReceiverError, subprocess.SubprocessError, sqlite3.Error):
        print('Local exercise withheld. Check the selection, private directory and retirement state.',
              file=sys.stderr)
        return 1
    print(json.dumps(report, sort_keys=True))
    return 1 if report.get('withheld', 0) else 0


if __name__ == '__main__':
    raise SystemExit(main())
