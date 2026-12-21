#!/usr/bin/env bash
# CI only. No published ports, registry writes, host mounts or connections to a live database.
set -euo pipefail

service=${1:?expected mcp or reviewer}
js=${2:?expected JS image}
native=${3:?expected native image}
case "$service" in mcp|reviewer) ;; *) exit 2 ;; esac

for image in "$js" "$native"; do
  docker image inspect --format "$image {{.Os}}/{{.Architecture}} bytes={{.Size}}" "$image"
done

network=
database=
app=
cleanup() {
  if [[ -n "$app" ]]; then
    docker inspect --format 'service status={{.State.Status}} exit={{.State.ExitCode}}' "$app"
    docker rm -fv "$app"
  fi
  if [[ -n "$database" ]]; then docker rm -fv "$database"; fi
  if [[ -n "$network" ]]; then docker network rm "$network"; fi
}
trap cleanup EXIT

network=$(docker network create --internal "smoke-$service-$(openssl rand -hex 8)")
POSTGRES_PASSWORD=$(openssl rand -hex 24)
export POSTGRES_PASSWORD
database=$(docker run -d --network "$network" --network-alias db --env POSTGRES_PASSWORD \
  ghcr.io/edobry/minsky-ci-mirror/pgvector:pg16)
deadline=$((SECONDS + 60))
until docker exec "$database" pg_isready -U postgres -h 127.0.0.1; do
  if (( SECONDS >= deadline )); then exit 1; fi
  sleep 1
done

# Pass secrets by name. Only the database receives the bootstrap password directly.
scheme=postgres
export MINSKY_PERSISTENCE_BACKEND=postgres
export MINSKY_PERSISTENCE_POSTGRES_URL="$scheme://postgres:$POSTGRES_PASSWORD@db:5432/postgres"
export PORT=$((30000 + RANDOM % 20000))
db_env=(--env MINSKY_PERSISTENCE_BACKEND --env MINSKY_PERSISTENCE_POSTGRES_URL)
if [[ "$service" == mcp ]]; then
  MINSKY_MCP_AUTH_TOKEN=$(openssl rand -hex 32)
  export MINSKY_MCP_AUTH_TOKEN
  service_env=(--env MINSKY_MCP_AUTH_TOKEN)
  # Prove the actual companion can bootstrap a fresh database before either server runs.
  app=$(docker run -d --network "$network" "${db_env[@]}" "$native" \
    /app/minsky-aot persistence migrate --execute)
  [[ $(timeout 600 docker wait "$app") == 0 ]]
  docker exec "$database" psql -U postgres -c 'SELECT count(*) FROM tasks'
  docker rm -v "$app"
  app=
else
  # No credentials in this negative control. Require a source location from the AOT stack.
  if trace=$(docker run --rm --network none "$native" 2>&1); then exit 1; fi
  [[ "$trace" =~ config\.ts:[0-9]+ ]] || { echo "Missing Reviewer source location"; exit 1; }
  # Exercise the separate stdio helper without a Claude login or any relay traffic.
  docker run --rm -i --network none --entrypoint sh "$native" -ec '
    echo "{}" > /tmp/relay.json
    /app/reviewer-bun /virtual/claude-file-tools-mcp.ts /tmp/relay.json
  ' <<< '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | \
    jq -es 'length == 1 and .[0].id == 1 and
      ([.[0].result.tools[].name] | sort == ["list_directory", "read_file"])'
  MINSKY_REVIEWER_WEBHOOK_SECRET=$(openssl rand -hex 32)
  export MINSKY_REVIEWER_WEBHOOK_SECRET
  service_env=(--env MINSKY_REVIEWER_WEBHOOK_SECRET --env MINSKY_REVIEWER_APP_ID=1
    --env MINSKY_REVIEWER_INSTALLATION_ID=1 --env MINSKY_REVIEWER_PRIVATE_KEY=fixture
    --env REVIEWER_PROVIDER=openai --env OPENAI_API_KEY=fixture)
fi

probe() {
  local image=$1 variant=$2 mode=${3:-verify} started
  local migration=()
  # Only "verify" or an unset variable is valid. Absence selects apply mode.
  if [[ "$service" == reviewer && "$mode" == verify ]]; then
    migration=(--env MINSKY_REVIEWER_MIGRATIONS=verify)
  fi
  app=$(docker create --network "$network" --env PORT "${db_env[@]}" "${service_env[@]}" \
    "${migration[@]}" "$image")
  docker cp scripts/ci/probe-service-image.ts "$app:/tmp/probe.ts"
  started=$(date +%s%3N)
  docker start "$app"
  docker exec "$app" bun /tmp/probe.ts "$service" "$variant" "$started"

  if [[ "$image" == "$js" && "$service" == mcp ]]; then
    # The default JS CMD uses a shell. Signal its Bun child if the shell didn't exec it.
    docker exec "$app" sh -ec '
      if [ "$(cat /proc/1/comm)" = sh ]; then
        set -- $(cat /proc/1/task/1/children)
        test "$#" = 1
        kill -TERM "$1"
      else
        kill -TERM 1
      fi'
  else
    docker kill --signal TERM "$app"
  fi
  [[ $(timeout 300 docker wait "$app") == 0 ]]
  echo "$service $variant SIGTERM exit=0"
  docker rm -v "$app"
  app=
}

if [[ "$service" == reviewer ]]; then
  probe "$native" native-apply apply
  docker exec "$database" psql -U postgres -c 'SELECT count(*) FROM drizzle.__drizzle_migrations_reviewer'
fi
probe "$js" js
probe "$native" native
probe "$js" js-rollback
