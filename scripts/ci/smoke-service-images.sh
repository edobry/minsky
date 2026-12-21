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
    # Emit only known event names and source coordinates. Raw logs can include the DB URL.
    docker logs "$app" 2>&1 | \
      grep -Eo 'domain_container_boot(ed|_failed)|at_merge_handler\.[a-z_]+|[a-z-]+\.ts:[0-9]+:[0-9]+' | \
      sort -u || true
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
else
  # No credentials in this negative control. Require a source location from the AOT stack.
  if trace=$(docker run --rm --network none "$native" 2>&1); then exit 1; fi
  [[ "$trace" =~ config\.ts:[0-9]+ ]] || { echo "Missing Reviewer source location"; exit 1; }
  # Bootstrap the shared schema before Reviewer adds its own tables. A healthy
  # listener alone doesn't tell us whether the domain container initialized.
  app=$(docker run -d --network "$network" "${db_env[@]}" "$js" bun -e '
    import "reflect-metadata";
    import {
      PostgresPersistenceProvider, resolveMigrationsFolder
    } from "./packages/domain/src/persistence/providers/postgres-provider";
    const provider = new PostgresPersistenceProvider({
      backend: "postgres", postgres: { connectionString: process.env.MINSKY_PERSISTENCE_POSTGRES_URL }
    });
    await provider.initialize();
    await provider.runMigrations(resolveMigrationsFolder());
    await provider.close();
  ')
  MINSKY_REVIEWER_WEBHOOK_SECRET=$(openssl rand -hex 32)
  export MINSKY_REVIEWER_WEBHOOK_SECRET
  service_env=(--env MINSKY_REVIEWER_WEBHOOK_SECRET --env MINSKY_REVIEWER_APP_ID=1
    --env MINSKY_REVIEWER_INSTALLATION_ID=1 --env MINSKY_REVIEWER_PRIVATE_KEY=fixture
    --env REVIEWER_PROVIDER=openai --env OPENAI_API_KEY=fixture)
fi

# This is always the job's new database container. Never accept a host database URL.
fixture_sql() {
  docker exec -i "$database" psql -XAt -v ON_ERROR_STOP=1 -U postgres \
    -v fixture=00000000-0000-4000-8000-000000000001
}

[[ $(timeout 600 docker wait "$app") == 0 ]]
docker rm -v "$app"
app=
fixture_sql <<< 'SELECT count(*) FROM tasks'

seed_merge() {
  fixture_sql <<'SQL'
INSERT INTO tasks (id, title, backend, status) VALUES ('mt#1', 'Image smoke', 'minsky', 'IN-REVIEW')
  ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status;
INSERT INTO sessions (session, repo_name, repo_url, created_at, task_id, status) VALUES
  (:'fixture', 'fixture/repo', 'https://example.invalid/fixture/repo',
   now(), 'mt#1', 'PR_OPEN');
SQL
}

stop_service() {
  local outcome=container code
  if [[ "$1" == "$js" && "$service" == mcp ]]; then
    # Probe PID 1 first. If the legacy shell doesn't forward TERM within
    # Docker's usual 10s grace period, report it and check the child separately.
    docker kill --signal TERM "$app"
    timeout 10 docker wait "$app" || {
      code=$?
      [[ "$code" == 124 ]] || return "$code"
      outcome=child-only
      docker exec "$app" sh -ec '
        test "$(cat /proc/1/comm)" = sh
        set -- $(cat /proc/1/task/1/children)
        test "$#" = 1
        kill -TERM "$1"'
    }
  else
    # Allow Reviewer's 280s drain budget. A Docker SIGKILL produces 137, never 0.
    docker stop --signal TERM --timeout 300 "$app"
  fi
  [[ $(timeout 10 docker wait "$app") == 0 ]]
  echo "$service $2 SIGTERM target=$outcome exit=0"
}

# Use the same monotonic Linux host clock at both ends. Runner and container
# wall-clock samples produced a negative interval on a previous run.
host_uptime_ms() {
  awk '{printf "%.0f\n", $1 * 1000}' /proc/uptime
}

probe() {
  local image=$1 variant=$2 mode=${3:-verify} started merged marker elapsed
  local migration=()
  # Only "verify" or an unset variable is valid. Absence selects apply mode.
  if [[ "$service" == reviewer && "$mode" == verify ]]; then
    migration=(--env MINSKY_REVIEWER_MIGRATIONS=verify)
  fi
  if [[ "$service" == reviewer ]]; then seed_merge; fi
  app=$(docker create --network "$network" --env PORT "${db_env[@]}" "${service_env[@]}" \
    "${migration[@]}" "$image")
  docker cp scripts/ci/probe-service-image.ts "$app:/tmp/probe.ts"
  started=$(host_uptime_ms)
  docker start "$app"
  docker exec "$app" bun /tmp/probe.ts "$service" | {
    read -r marker
    [[ "$marker" == ready ]]
    elapsed=$(( $(host_uptime_ms) - started ))
    (( elapsed > 0 ))
    echo "$service $variant ready_ms=$elapsed"
    cat
  }

  stop_service "$image" "$variant"
  if [[ "$service" == reviewer ]]; then
    merged=$(fixture_sql <<'SQL'
SELECT status, (SELECT count(*) FROM sessions WHERE session = :'fixture')
FROM tasks WHERE id = 'mt#1';
SQL
    )
    echo "Reviewer merge state (task | remaining workspaces) $merged"
    [[ "$merged" == 'DONE|0' ]]
  fi
  docker rm -v "$app"
  app=
}

if [[ "$service" == reviewer ]]; then
  # Successful sync writes MERGED before cleanup deletes the workspace.
  # Fail the deletion on a wrong state so the post-drain row count catches it.
  fixture_sql <<'SQL'
CREATE FUNCTION check_merge() RETURNS trigger LANGUAGE plpgsql AS $guard$
BEGIN
  IF OLD.status IS DISTINCT FROM 'MERGED' THEN RAISE EXCEPTION 'premature cleanup'; END IF;
  RETURN OLD;
END;
$guard$;
CREATE TRIGGER check_merge BEFORE DELETE ON sessions FOR EACH ROW
  WHEN (OLD.session = :'fixture') EXECUTE FUNCTION check_merge();
SQL
  probe "$native" native-apply apply
  docker exec "$database" psql -U postgres -c 'SELECT count(*) FROM drizzle.__drizzle_migrations_reviewer'
fi
probe "$js" js
probe "$native" native
probe "$js" js-rollback
