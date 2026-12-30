
# ---- grader ----------------------------------------------------------------------------------------
ROLE=grader

require_project
prove_network_closed

base=$(snapshot 2>"$SCRATCH/git.err") ||
  finish failed "wrapper step failed" "starting snapshot: $(cat "$SCRATCH/git.err")"
text_field baseTree "$base"
[ "$base" = "$TRIAL_BASE_TREE" ] ||
  finish failed "starting tree differs" "the worker started from $TRIAL_BASE_TREE"

# An empty submission is valid, and git apply refuses an empty file.
submission="$STAGE/submission/submission.diff"
[ -f "$submission" ] || finish failed "wrapper step failed" "the submission is not mounted"
if [ -s "$submission" ]; then
  pgit apply --whitespace=nowarn "$submission" 2>"$SCRATCH/git.err" ||
    finish failed "diff did not apply" "$(cat "$SCRATCH/git.err")"
fi

final=$(snapshot 2>"$SCRATCH/git.err") ||
  finish failed "wrapper step failed" "final snapshot: $(cat "$SCRATCH/git.err")"
text_field finalTree "$final"
[ "$final" = "$TRIAL_FINAL_TREE" ] ||
  finish failed "final tree differs" "the worker ended at $TRIAL_FINAL_TREE"

copy_tree "$STAGE/tests" "$TESTS" && chmod +x "$TESTS/test.sh" && mkdir -p "$LOGS" ||
  finish failed "wrapper step failed" "could not stage the tests"
# Harbor removes old rewards before it verifies. The evidence files go too, so none can be stale.
rm -f "$LOGS/reward.txt" "$LOGS/reward.json" "$LOGS/reason.txt" "$LOGS/output.json"

run_limited "$TRIAL_TIME_LIMIT" "$LOGS/test-stdout.txt" "$TESTS/test.sh"
number_field testExit "$CHILD_EXIT"
tail -n 5 "$LOGS/test-stdout.txt" | tail -c 2000
[ -z "$FAILURE" ] || finish failed "$FAILURE" "while running tests/test.sh"

# reward.json wins, as in Harbor. The launcher parses the text.
if [ -f "$LOGS/reward.json" ]; then
  reward_file=reward.json
elif [ -f "$LOGS/reward.txt" ]; then
  reward_file=reward.txt
else
  finish failed "no reward" "tests/test.sh exited $CHILD_EXIT"
fi
text_field rewardFile "$reward_file"
text_field rewardText "$(cat "$LOGS/$reward_file")" 300
if [ -f "$LOGS/reason.txt" ]; then
  text_field verifierReason "$(cat "$LOGS/reason.txt")" 100
fi

evidence="$SCRATCH/evidence"
: >"$evidence"
case ${TRIAL_EVIDENCE:-} in
  pytest-summary)
    awk '
      /short test summary info/ { summary = 1 }
      /^=+ .*(passed|failed|error|skipped|no tests ran|xfailed|xpassed|deselected).* in [0-9.]+s.*=+$/ {
        print
        summary = 0
        next
      }
      summary || /^=== Running .* tests ===$/ || /^PASS_TO_PASS regression detected$/ { print }
    ' "$LOGS/test-stdout.txt" >"$evidence"
    ;;
  swe-bench-pro-output-json)
    [ ! -f "$LOGS/output.json" ] || cat "$LOGS/output.json" >"$evidence"
    ;;
  *) finish failed "wrapper step failed" "unknown evidence kind ${TRIAL_EVIDENCE:-unset}" ;;
esac
PAYLOAD="$evidence"
finish ok "" ""
