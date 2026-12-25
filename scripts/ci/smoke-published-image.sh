#!/usr/bin/env bash
# Starts a service image once and waits until it reports its own commit:
#
#   scripts/ci/smoke-published-image.sh <reviewer|ops> <image> <commit>
#
# It gets an empty database of its own on a network without a way out, and made-up settings.
# The Reviewer applies its migrations there. Every job of Ops is off.
set -euo pipefail

service=$1 image=$2 commit=$3
name="smoke-$service-$$"
database="$name-db"

cleanup() {
  docker rm --force --volumes "$name" "$database" > /dev/null 2>&1 || true
  docker network rm "$name" > /dev/null 2>&1 || true
}
trap cleanup EXIT

docker network create --internal "$name" > /dev/null
docker run --detach --name "$database" --network "$name" --network-alias db \
  --env POSTGRES_HOST_AUTH_METHOD=trust ghcr.io/edobry/minsky-ci-mirror/pgvector:pg16 > /dev/null
# Over TCP, because the server that only prepares the database listens on its socket alone.
for _ in $(seq 60); do
  docker exec "$database" pg_isready --quiet --host 127.0.0.1 && break
  sleep 1
done
docker exec "$database" psql --quiet --username postgres --command 'CREATE EXTENSION vector'

settings=(--env MINSKY_PERSISTENCE_BACKEND=postgres
  --env MINSKY_PERSISTENCE_POSTGRES_URL=postgres://postgres@db:5432/postgres
  --env MINSKY_LOG_MODE=STRUCTURED)
command=()
case "$service" in
  reviewer)
    port=3000
    for key in APP_ID INSTALLATION_ID PRIVATE_KEY WEBHOOK_SECRET; do
      settings+=(--env "MINSKY_REVIEWER_$key=1")
    done
    settings+=(--env REVIEWER_PROVIDER=openai --env OPENAI_API_KEY=made-up)
    ;;
  ops)
    port=48767
    for job in ADOPTION_SWEEPER PACKAGE_LIFECYCLE REMAINDER_EXPIRY TABLE_WRITES TOIL_MINER \
      TRANSCRIPT_CHECK; do
      settings+=(--env "${job}_ENABLED=false")
    done
    command=(bun run dist/minsky.js ops start --local-daemon --port "$port"
      --state-file /tmp/ops/loops.json)
    ;;
  *)
    echo "Unknown service $service" >&2
    exit 2
    ;;
esac

docker run --detach --name "$name" --network "$name" "${settings[@]}" "$image" \
  ${command[@]+"${command[@]}"} > /dev/null

for _ in $(seq 60); do
  if health=$(docker exec "$name" bun -e \
    "console.log(await (await fetch('http://127.0.0.1:$port/health')).text())" 2> /dev/null); then
    echo "$health"
    jq --slurp --exit-status --arg service "minsky-$service" --arg commit "$commit" '
      def untouched:
        (.name | type == "string" and length > 0) and
        .enabled == false and .mode == "off" and
        .scheduled == false and .isRunning == false and .errorCount == 0 and
        has("lastStartedAt") and .lastStartedAt == null and
        has("lastRunAt") and .lastRunAt == null and
        has("lastErrorAt") and .lastErrorAt == null;
      length == 1 and (.[0] |
        .service == $service and .commit == $commit and
        ($service != "minsky-ops" or
          (.loops | type == "array" and length > 0 and all(.[]; untouched))))
    ' <<< "$health"
    exit 0
  fi
  [[ "$(docker inspect --format '{{.State.Running}}' "$name")" == true ]] || break
  sleep 2
done

echo "$service did not answer. Its last lines:" >&2
docker logs --tail 80 "$name" >&2
exit 1
