
# ---- worker ----------------------------------------------------------------------------------------
ROLE=worker
MARKER=TRIAL_MARKER.txt

require_project
prove_network_closed

base=$(snapshot 2>"$SCRATCH/git.err") ||
  finish failed "wrapper step failed" "starting snapshot: $(cat "$SCRATCH/git.err")"
text_field baseTree "$base"
pgit status --porcelain --ignored -uall 2>/dev/null | grep '^!! ' | sort >"$SCRATCH/ignored.before"

case ${TRIAL_CONTROL:-} in
  untouched) ;;
  marker)
    [ ! -e "$PROJECT/$MARKER" ] ||
      finish failed "wrapper step failed" "$MARKER already exists in the project"
    echo "A marker file of a benchmark trial. It is not code." >"$PROJECT/$MARKER" ||
      finish failed "wrapper step failed" "could not write $MARKER"
    ;;
  reference)
    copy_tree "$STAGE/solution" "$SOLUTION" && chmod +x "$SOLUTION/solve.sh" ||
      finish failed "wrapper step failed" "could not stage the reference solution"
    run_limited "$TRIAL_TIME_LIMIT" "$SCRATCH/solve.log" \
      env DEBIAN_FRONTEND=noninteractive "$SOLUTION/solve.sh"
    number_field solveExit "$CHILD_EXIT"
    tail -n 20 "$SCRATCH/solve.log" | tail -c 4000
    [ -z "$FAILURE" ] || finish failed "$FAILURE" "while running solve.sh"
    ;;
  *) finish failed "wrapper step failed" "unknown control ${TRIAL_CONTROL:-unset}" ;;
esac

final=$(snapshot 2>"$SCRATCH/git.err") ||
  finish failed "wrapper step failed" "final snapshot: $(cat "$SCRATCH/git.err")"
text_field finalTree "$final"
pgit status --porcelain --ignored -uall 2>/dev/null | grep '^!! ' | sort >"$SCRATCH/ignored.after"
number_field ignoredChanged "$(comm -13 "$SCRATCH/ignored.before" "$SCRATCH/ignored.after" | wc -l | tr -d ' ')"

# The flags of DIFF in evals/agent/blind_submission.py.
pgit diff --binary --full-index --no-renames --no-ext-diff --no-textconv --no-color \
  "$base" "$final" >"$SCRATCH/submission.diff" 2>"$SCRATCH/git.err" ||
  finish failed "wrapper step failed" "diff: $(cat "$SCRATCH/git.err")"

size=$(wc -c <"$SCRATCH/submission.diff" | tr -d ' ')
if [ "$size" -gt "$TRIAL_SUBMISSION_CAP" ]; then
  finish failed "submission over the size cap" "$size bytes"
fi
PAYLOAD="$SCRATCH/submission.diff"
finish ok "" ""
