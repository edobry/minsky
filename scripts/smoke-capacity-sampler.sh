#!/bin/bash
# macOS, Bun and Postgres tools on PATH. Never inherit client or DB settings.
set -euo pipefail
umask 077
root=$(mktemp -d /tmp/sample-capacity.XXXXXXXX)
trap 'pg_ctl -D "$root/db" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$root"' EXIT
bun build scripts/sample-capacity.ts --target bun --outfile "$root/sample.js"
bun build scripts/preview-capacity-history.ts --target bun --outfile "$root/import.js"
cp packages/domain/src/storage/migrations/pg/0122_capacity_history.sql "$root/schema.sql"
cd "$root"
port=$((49152 + RANDOM % 15000))
initdb -D db -A trust -U sampler >/dev/null
pg_ctl -D db -l log -o "-h 127.0.0.1 -p $port -k $root" start
query() { psql -X -v ON_ERROR_STOP=1 -At -h "$root" -p "$port" -U sampler postgres "$@"; }
query -f schema.sql >/dev/null
run() {
  env -i PATH="$PATH" HOME="$root" MINSKY_PERSISTENCE_BACKEND=postgres \
    MINSKY_POSTGRES_URL="postgres://sampler@127.0.0.1:$port/postgres" bun "$@"
}
touch binary
fingerprint=$(stat -Lf '%d-%i-%z-%m' binary)
sample() { run sample.js "$root/binary" "$fingerprint" 2.1.353; }
state=.local/state/minsky/conductor
dir=.codex/sessions/$(date +%Y/%m/%d)
mkdir -p "$state" "$dir"
head -c 32 /dev/zero > "$state/account-ref.key"
sample
id=019b3a1c-0000-7000-8000-00000000abcd
file="$dir/rollout-test-$id.jsonl"
cat >"$file" <<JSON
{"type":"session_meta","payload":{"id":"$id","account_scoped":true,"creator_account_id":"synthetic"}}
{"type":"event_msg","timestamp":"$(date -u +%FT%TZ)","payload":{"type":"token_count","rate_limits":{"limit_id":"codex","primary":{"used_percent":7,"window_minutes":300}}}}
JSON
run import.js --codex-active "$file" --import-local >/dev/null
table=capacity_quota_history
test "$(query -c "select count(*) from $table where received_at_ms is null")" = 1
cat > .claude.json <<JSON
{"oauthAccount":{"accountUuid":"fake"},"cachedUsageUtilization":{"accountUuid":"fake","fetchedAtMs":$(date +%s)000,"utilization":{"limits":[{"kind":"session","percent":6,"resets_at":"$(date -u -v+1H +%FT%TZ)","scope_key":null}]}}}
JSON
query -c "alter table $table rename to unavailable" >/dev/null
if sample >out 2>&1 || test -s out; then echo "expected silent failure"; exit 1; fi
query -c "alter table unavailable rename to $table" >/dev/null
sample
receipts() { query -c "select id,received_at_ms,xmin from $table order by id"; }
first=$(receipts)
test "$(query -c "select count(distinct provider) from $table where received_at_ms >= observed_at_ms and epoch is null")" = 2
sample
test "$(receipts)" = "$first"
test "$(query -c "select count(*) from $table")" = 2
# Binary replacement disables the cache until a fresh version check.
query -c "truncate $table" >/dev/null
echo changed >binary
for n in {1..12}; do
  next="019b3a1c-0000-7000-8000-$(printf "%012d" "$n")"
  sed "s/$id/$next/" "$file" >"$dir/rollout-test-$next.jsonl"
done
sample
test "$(query -c "select count(*) from $table")" = 8
test "$(query -c "select count(*) from $table where provider='anthropic'")" = 0
echo 'PASS session cap, version guard, idle, silent failure, retry, backfill overlap, two providers, unchanged receipts and rows'
