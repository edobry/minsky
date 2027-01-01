#!/bin/sh
# Shared by both wrappers: the planner puts this file in front of worker.sh and grader.sh, so the
# two take their tree snapshots and write their records in one way.
#
# The paths default to the ones a pod has. Tests move them into a throwaway folder.
set -u

PROJECT=${TRIAL_PROJECT:?TRIAL_PROJECT is not set}
STAGE=${TRIAL_STAGE:-/trial}
LOGS=${TRIAL_LOGS_DIR:-/logs/verifier}
TESTS=${TRIAL_TESTS_DIR:-/tests}
SOLUTION=${TRIAL_SOLUTION_DIR:-/solution}
RECORD=${TRIAL_RECORD:-/dev/termination-log}
CGROUP=${TRIAL_CGROUP:-/sys/fs/cgroup}
STARTED=$(date +%s)
FIELDS=""
PAYLOAD=""
LISTENER=""
SCRATCH=$(mktemp -d) || exit 1
mkdir "$SCRATCH/objects" || exit 1
trap '[ -z "$LISTENER" ] || kill "$LISTENER" 2>/dev/null; rm -rf "$SCRATCH"' EXIT

have() { command -v "$1" >/dev/null 2>&1; }

# One line, no control characters, cut to $2 bytes, then escaped for a JSON string.
json_text() {
  printf '%s' "$1" | tr '\n\r\t' '   ' | tr -d '\000-\037' | head -c "${2:-600}" |
    sed 's/\\/\\\\/g; s/"/\\"/g'
}

field() { FIELDS="$FIELDS,\"$1\":$2"; }
text_field() { field "$1" "\"$(json_text "$2" "${3:-200}")\""; }
number_field() {
  case "$2" in
    '' | *[!0-9]*) ;;
    *) field "$1" "$2" ;;
  esac
}

# Writes the record, prints the payload last, and ends the wrapper. $1 outcome, $2 reason, $3 detail.
finish() {
  number_field peakMemoryBytes "$(cat "$CGROUP/memory.peak" 2>/dev/null)"
  number_field elapsedSec "$(($(date +%s) - STARTED))"
  if [ -n "$PAYLOAD" ]; then
    text_field payloadSha256 "$(sha256sum <"$PAYLOAD" | awk '{print $1}')"
    number_field payloadBytes "$(wc -c <"$PAYLOAD" | tr -d ' ')"
  fi
  printf '{"v":1,"role":"%s","outcome":"%s","reason":"%s","detail":"%s"%s}' \
    "$ROLE" "$1" "$(json_text "$2" 100)" "$(json_text "$3" 500)" "$FIELDS" >"$RECORD" || exit 1
  if [ -n "$PAYLOAD" ]; then
    echo "-----BEGIN TRIAL PAYLOAD-----"
    gzip -n -c <"$PAYLOAD" | base64
    echo "-----END TRIAL PAYLOAD-----"
  fi
  exit 0
}

# ---- git -------------------------------------------------------------------------------------------

# A private index and object store: the project's own index, HEAD, config and objects stay as they
# were. The project directory is trusted through the environment only, and only for these calls, so
# the task's own scripts see git as the image left it.
pgit() {
  env GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_OPTIONAL_LOCKS=0 \
    GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0="$PROJECT" \
    GIT_INDEX_FILE="$SCRATCH/index" GIT_OBJECT_DIRECTORY="$SCRATCH/objects" \
    GIT_ALTERNATE_OBJECT_DIRECTORIES="$PROJECT/.git/objects" \
    git -C "$PROJECT" "$@"
}

require_project() {
  pgit rev-parse --git-dir >/dev/null 2>"$SCRATCH/git.err" ||
    finish failed "git refused the project directory" "$(cat "$SCRATCH/git.err")"
}

# Prints the tree id of the working tree as it is now.
snapshot() {
  rm -f "$SCRATCH/index"
  pgit read-tree HEAD && pgit add -A && pgit write-tree
}

# ---- the network proof -----------------------------------------------------------------------------

USE_PYTHON=""
if have python3 && [ -z "${TRIAL_NO_PYTHON:-}" ]; then USE_PYTHON=1; fi

# Succeeds when a TCP connection to $1:$2 opens.
probe_connect() {
  if [ -n "$USE_PYTHON" ]; then
    timeout 10 python3 -I -c 'import socket, sys
s = socket.socket()
s.settimeout(3)
s.connect((sys.argv[1], int(sys.argv[2])))' "$1" "$2" >/dev/null 2>&1
  else
    timeout 5 bash -c 'exec 3<>"/dev/tcp/$1/$2"' probe "$1" "$2" >/dev/null 2>&1
  fi
}

probe_lookup() {
  if [ -n "$USE_PYTHON" ]; then
    timeout 15 python3 -I -c 'import socket, sys
socket.getaddrinfo(sys.argv[1], None)' "$1" >/dev/null 2>&1
  else
    timeout 15 getent hosts "$1" >/dev/null 2>&1
  fi
}

network_fail() { finish failed "network not in the required state" "$1"; }

# A probe that cannot succeed would report every network as closed, so it first has to reach a
# listener inside the pod.
prove_probe() {
  if [ -n "$USE_PYTHON" ]; then
    # Binds before forking, so the port is ready as soon as it is printed.
    started=$(python3 -I -c 'import os, socket, sys, time
s = socket.socket()
s.bind(("127.0.0.1", 0))
s.listen(8)
child = os.fork()
if child:
    print(s.getsockname()[1], child)
else:
    os.close(1)
    os.close(2)
    time.sleep(120)') || network_fail "python3 could not start the probe listener"
    port=${started% *}
    LISTENER=${started#* }
  elif have bash && have nc; then
    port=$((20000 + $$ % 20000))
    nc -l 127.0.0.1 "$port" </dev/null >/dev/null 2>&1 &
    LISTENER=$!
    sleep 1
  else
    network_fail "no probe tool: python3, or bash together with nc, is needed"
  fi
  probe_connect 127.0.0.1 "$port" || network_fail "the probe could not reach its own listener"
}

prove_network_closed() {
  [ "${TRIAL_NETWORK:-offline}" = public ] && return 0
  prove_probe
  api=${KUBERNETES_SERVICE_HOST:-}
  node=${TRIAL_NODE_IP:-}
  [ -n "$api" ] || network_fail "the cluster API address is unknown"
  [ -n "$node" ] || network_fail "the node address is unknown"
  ! probe_connect "$api" "${KUBERNETES_SERVICE_PORT:-443}" ||
    network_fail "the cluster API address is reachable"
  ! probe_connect "$node" "${TRIAL_NODE_PORT:-10250}" || network_fail "the node is reachable"
  ! probe_connect "${TRIAL_OUTSIDE_IP:-1.1.1.1}" "${TRIAL_OUTSIDE_PORT:-443}" ||
    network_fail "an outside address is reachable"
  ! probe_lookup "${TRIAL_LOOKUP_NAME:-example.com}" || network_fail "a name lookup succeeded"
}

# ---- running the task's own programs ---------------------------------------------------------------

# Copies a mounted ConfigMap into a writable folder. Kubernetes keeps the real files under names that
# start with "..", which are left out here.
copy_tree() {
  mkdir -p "$2" && (
    cd "$1" || exit 1
    find -L . -type f ! -path '*/..*' | while IFS= read -r file; do
      mkdir -p "$2/$(dirname "$file")" && cp -L "$file" "$2/$file" || exit 1
    done
  )
}

oom_kills() { awk '$1 == "oom_kill" { print $2 }' "$CGROUP/memory.events" 2>/dev/null; }

# Runs "$@" from the current directory for at most $1 seconds, with all output in $2. Sets
# CHILD_EXIT, and FAILURE when the limit or a memory kill ended it.
run_limited() {
  limit=$1
  output=$2
  shift 2
  FAILURE=""
  before=$(oom_kills)
  began=$(date +%s)
  timeout -k 10 "$limit" "$@" >"$output" 2>&1
  CHILD_EXIT=$?
  took=$(($(date +%s) - began))
  after=$(oom_kills)
  if [ "${after:-0}" -gt "${before:-0}" ]; then
    FAILURE="out of memory"
  elif [ "$CHILD_EXIT" -eq 124 ]; then
    FAILURE="time limit"
  elif { [ "$CHILD_EXIT" -eq 137 ] || [ "$CHILD_EXIT" -eq 143 ]; } && [ "$took" -ge "$limit" ]; then
    FAILURE="time limit"
  fi
}
