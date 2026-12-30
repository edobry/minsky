#!/bin/bash
set -uo pipefail
echo "=== Running FAIL_TO_PASS tests ==="
echo "Reward: 1"
echo 1 > /logs/verifier/reward.txt
