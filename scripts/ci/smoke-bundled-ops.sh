#!/usr/bin/env bash
# Exercise the hosted action. --local-daemon has a different lifetime and health server.
set -euo pipefail
: "${MINSKY_POSTGRES_URL:?Set the disposable smoke database URL}"
home=$(mktemp -d)
export HOME="$home" MINSKY_STATE_DIR="$home/state" XDG_CONFIG_HOME="$home/config"
export MINSKY_PERSISTENCE_BACKEND=postgres
for job in ADOPTION_SWEEPER PACKAGE_LIFECYCLE REMAINDER_EXPIRY TABLE_WRITES TOIL_MINER TRANSCRIPT_CHECK; do
  export "${job}_ENABLED=false"
done

port=$((20000 + RANDOM % 12000))
url="http://127.0.0.1:$port/health"
cleanup() {
  local status=$? phase=boot
  if (( status != 0 )); then
    # Logs may include a database URL. Report only fixed milestones and exit codes.
    for event in ops_service.initializing ops_service.initialized ops_server.listening ops_service.started; do
      if grep -Fq "$event" "$home/boot.log"; then phase=$event; fi
    done
    echo "Hosted Ops smoke failed: status=$status last_phase=$phase" >&2
  fi
  if [[ -n ${pid:-} ]]; then
    kill -KILL "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  fi
  rm -rf "$home"
}
trap cleanup EXIT
bun dist/minsky.js ops start --host 127.0.0.1 --port "$port" >"$home/boot.log" 2>&1 &
pid=$!

probe() {
  local code
  kill -0 "$pid" 2>/dev/null || { echo "Hosted Ops exited before the probe" >&2; exit 1; }
  code=$(curl --silent --max-time 2 --noproxy '*' -o "$home/health" -w '%{http_code}' "$url") || return 1
  if [[ $code != 200 ]] || ! jq -se '
    length == 1 and (.[0] |
      .service == "minsky-ops" and .status == "ok" and
      (.loops | type == "array" and length > 0 and all(.[];
        .enabled == false and .mode == "off" and .scheduled == false and
        .isRunning == false and .errorCount == 0 and
        has("lastRunAt") and .lastRunAt == null and
        has("lastErrorAt") and .lastErrorAt == null)))
  ' "$home/health" >/dev/null; then
    echo "Expected healthy hosted Ops with all jobs off and untouched (HTTP $code)" >&2
    exit 1
  fi
}

deadline=$((SECONDS + 30))
until probe; do
  (( SECONDS < deadline )) || { echo "Hosted Ops never answered" >&2; exit 1; }
  sleep 0.2
done
# The original silent exit happened about 1.5 seconds after startup.
sleep 2
probe
kill -TERM "$pid"
wait "$pid"
pid=
echo "Hosted Ops answered twice with jobs off and exited cleanly on SIGTERM"
