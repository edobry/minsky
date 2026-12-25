#!/bin/bash
# macOS, Bun, Docker and the psql client on PATH. Never inherit client or DB settings.
set -euo pipefail
export LC_ALL=C
umask 077
# smoke-capacity-ops.ts checks this exact parent and prefix before touching fixture state.
root=$(mktemp -d /tmp/sample-capacity.XXXXXXXX)
. scripts/lib/throwaway-postgres.sh
bun build scripts/sample-capacity.ts --target bun --outfile "$root/sample.js"
bun build scripts/preview-capacity-history.ts --target bun --outfile "$root/import.js"
cat packages/domain/src/storage/migrations/pg/012{2,3,4,5}_capacity*.sql >"$root/schema.sql"
# Exercise the actual installer, without registering any job.
plist="$root/.local/lib/minsky/conductor/local.minsky.capacity.plist"
prepare() {
  env -i HOME="$root" BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 PATH=/usr/bin:/bin BUN_BIN="$(command -v bun)" CLAUDE_BIN="$root/claude" \
    bash scripts/prepare-capacity-sampler.sh >/dev/null
  plutil -lint "$plist" >/dev/null
  test "$(plutil -extract ProgramArguments raw "$plist")" = "${1:-3}"
}
prepare
test "$(plutil -extract EnvironmentVariables.CAPACITY_CLAUDE_DISABLED raw "$plist")" = client-missing
for probe in "exit 1" "exec sleep 30" "echo 0.0.0"; do
  printf '#!/bin/sh\n%s\n' "$probe" >"$root/claude"
  chmod 700 "$root/claude"
  prepare
  case "$probe" in
    "exit 1") expected=probe-failed ;;
    "exec sleep 30") expected=probe-timeout ;;
    *) expected=unsupported-version ;;
  esac
  test "$(plutil -extract EnvironmentVariables.CAPACITY_CLAUDE_DISABLED raw "$plist")" = "$expected"
done
printf '#!/bin/sh\necho 2.1.353\n' >"$root/claude"
prepare 6
echo 'PASS supported, missing, failed, timed out and unsupported Claude probes'
repo=$PWD
cd "$root"
start_throwaway_postgres smoke-capacity-sampler sampler
query() { psql -X -v ON_ERROR_STOP=1 -At -h 127.0.0.1 -p "$port" -U sampler postgres "$@"; }
query -f schema.sql >/dev/null
run() {
  env -i PATH="$PATH" HOME="$root" BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 CAPACITY_INTERVAL_SECONDS="${CAPACITY_INTERVAL_SECONDS:-}" MINSKY_PERSISTENCE_BACKEND=postgres \
    MINSKY_POSTGRES_URL="postgres://sampler@127.0.0.1:$port/postgres" bun "$@"
}
touch binary
fingerprint=$(stat -Lf '%d-%i-%z-%m' binary)
sample() { run sample.js "$root/binary" "$fingerprint" 2.1.353; }
state=.local/state/minsky/conductor
dir=.codex/sessions/$(date +%Y/%m/%d)
# The session reader only recognizes timestamped rollout names (mt#5629).
stamp=$(date +%Y-%m-%dT%H-%M-%S)
mkdir -p "$state" "$dir"
test ! -f "$state/account-ref.key"
health="$state/sampler-health.sqlite"
latest() { sqlite3 -readonly "$health" "select latest from coverage where provider='$1'"; }
sample
test "$(stat -f %Lp "$health")" = 600
test "$(latest claude)" = config-missing
id=019b3a1c-0000-7000-8000-00000000abcd
file="$dir/rollout-$stamp-$id.jsonl"
cat >"$file" <<JSON
{"type":"session_meta","payload":{"id":"$id","account_scoped":true,"creator_account_id":"aaaa0011-1111-4111-8111-111111111111"}}
{"type":"event_msg","timestamp":"$(date -u +%FT%TZ)","payload":{"type":"token_count","rate_limits":{"limit_id":"codex","primary":{"used_percent":7,"window_minutes":300}}}}
JSON
run import.js --codex-active "$file" --import-local >/dev/null
table=capacity_quota_history
test "$(query -c "select count(*) from $table where received_at_ms is null")" = 1
cat > .claude.json <<JSON
{"oauthAccount":{"accountUuid":"bbbb0022-2222-4222-8222-222222222222"},"cachedUsageUtilization":{"accountUuid":"bbbb0022-2222-4222-8222-222222222222","fetchedAtMs":$(date +%s)000,"utilization":{"limits":[{"kind":"session","percent":6,"resets_at":"$(date -u -v+1H +%FT%TZ)","scope_key":null}]}}}
JSON
query -c "alter table $table rename to unavailable" >/dev/null
if sample >out 2>&1 || test -s out; then echo "expected silent failure"; exit 1; fi
test "$(latest claude)" = persistence-failed
test "$(latest codex)" = persistence-failed
query -c "alter table unavailable rename to $table" >/dev/null
sample
test "$(latest claude)" = accepted
test "$(latest codex)" = unchanged
receipts() { query -c "select id,received_at_ms,xmin from $table order by id"; }
first=$(receipts)
test "$(query -c "select count(distinct provider) from $table where received_at_ms >= observed_at_ms and epoch is null")" = 2
sample
test "$(latest claude)" = unchanged
test "$(receipts)" = "$first"
test "$(query -c "select count(*) from $table")" = 2
# A stale cache, a missing timestamp and an account switch cannot advance history.
cp .claude.json original
sed 's/"fetchedAtMs":[0-9]*/"fetchedAtMs":1700000000000/' original >.claude.json
sample
test "$(latest claude)" = stale
sed 's/"fetchedAtMs":[0-9]*/"fetchedAtMs":null/' original >.claude.json
sample
test "$(latest claude)" = undated
sed 's/bbbb0022-2222-4222-8222-222222222222/cccc0033-3333-4333-8333-333333333333/' original >.claude.json
sample
test "$(latest claude)" = identity-conflict
sed 's/"bbbb0022-2222-4222-8222-222222222222"/7/' original >.claude.json
sample
test "$(latest claude)" = identity-invalid
sed 's/"session"/"monthly"/' original >.claude.json
sample
test "$(latest claude)" = unknown-schema
test "$(receipts)" = "$first"
mv original .claude.json
if grep -aE 'bbbb0022-2222-4222-8222-222222222222|cccc0033-3333-4333-8333-333333333333|aaaa0011-1111-4111-8111-111111111111|019b3a1c|cachedUsage|oauthAccount|/tmp/|postgres:|capacity_quota_history' "$health"; then exit 1; fi
sqlite3 "$health" "insert into ticks values (1,'stale','accepted')"
sample
test "$(sqlite3 "$health" 'select count(*) from ticks where at_ms=1')" = 0
# An unsafe health target must neither redirect diagnostics nor block quota writes.
query -c "truncate $table" >/dev/null
mv "$health" backup
touch sentinel
chmod 644 sentinel
ln -s "$root/sentinel" "$health"
sample
test ! -s sentinel
test "$(stat -f %Lp sentinel)" = 644
test "$(query -c "select count(distinct provider) from $table")" = 2
rm "$health"
mv backup "$health"
echo 'PASS private diagnostics, refusal codes, retention, failure isolation and recovery'

# Lock only the duplicate Claude observation. Both providers have fresh evidence,
# and Codex must commit new rows before the watchdog stops the Claude transaction.
query -c "delete from $table where provider='openai'" >/dev/null
query -c "begin; select id from $table where provider='anthropic' for update; select pg_sleep(25); rollback;" >/dev/null &
holder=$!
for _ in {1..25}; do
  if test "$(query -c "select count(*) from pg_locks where relation='$table'::regclass and mode='RowShareLock' and granted")" = 1; then break; fi
  sleep 0.1
done
if sample; then echo 'expected blocked Claude write'; exit 1; fi
test "$(latest claude)" = timeout
test "$(latest codex)" = accepted
test "$(query -c "select count(*) from $table where provider='openai' and received_at_ms is not null")" = 1
wait "$holder"
echo 'PASS Codex commits while a locked Claude row stalls its transaction'

# A symlink cycle is a stat error, not evidence that the client is absent.
run sample.js "$root/missing" "$fingerprint" 2.1.353
test "$(latest claude)" = client-missing
ln -s "$root/loop" loop
run sample.js "$root/loop" "$fingerprint" 2.1.353
test "$(latest claude)" = unavailable
echo 'PASS distinct missing and unreadable executable outcomes'

# Binary replacement disables the cache until a fresh version check.
query -c "truncate $table" >/dev/null
echo changed >binary
for n in {1..12}; do
  next="019b3a1c-0000-7000-8000-$(printf "%012d" "$n")"
  sed "s/$id/$next/" "$file" >"$dir/rollout-$stamp-$next.jsonl"
done
sample
test "$(latest claude)" = client-changed
test "$(query -c "select count(*) from $table")" = 8
test "$(query -c "select count(*) from $table where provider='anthropic'")" = 0
echo 'PASS session cap, version guard, idle, silent failure, retry, backfill overlap, two providers, unchanged receipts and rows'

# Put the only active session on the previous date, behind a full directory.
query -c "truncate $table" >/dev/null
previous=".codex/sessions/$(date -v-1d +%Y/%m/%d)"
mkdir -p "$previous"
mv "$file" "$previous/"
rm "$dir"/rollout-*.jsonl
for n in {1..2050}; do : >"$dir/$n"; done
# With no continuation the first bounded page must not reach the older day.
CAPACITY_INTERVAL_SECONDS= run sample.js
test "$(query -c "select count(*) from $table")" = 0
CAPACITY_INTERVAL_SECONDS=1 run sample.js
test "$(query -c "select count(*) from $table where provider='openai'")" = 1
echo 'PASS discovery across 2048 entries and midnight'

# Real Ops loop host and source children. Never bind a port or touch real settings.
query -c "truncate $table" >/dev/null
mkdir -p .config/minsky
cat >.config/minsky/config.yaml <<YAML
persistence:
  backend: postgres
  postgres:
    connectionString: postgres://sampler@127.0.0.1:$port/postgres
YAML
(
  cd "$repo"
  env -i HOME="$root" BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 PATH=/usr/bin:/bin BUN_BIN="$(command -v bun)" CLAUDE_BIN="$root/claude" \
    bash scripts/prepare-capacity-sampler.sh --ops
)
test "$(stat -f %Lp "$state/ops.json")" = 600
run_ops() { env -i PATH="$PATH" HOME="$root" BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 bun --no-env-file "$repo/scripts/smoke-capacity-ops.ts" "$@"; }
run_ops
# Simulate a daemon exit with a parked cursor. The orphan must release
# its writer lock promptly, before the idle watchdog.
sqlite3 -cmd '.timeout 5000' "$state/sampler-lock.sqlite" 'begin exclusive; rollback;'
echo 'PASS parent disconnect released the parked worker lock'
test "$(query -c "select count(*) from $table where provider='openai'")" = 1
test "$(latest claude)" = unchanged
test "$(stat -f %Lp "$state/calibration.json")" = 600
echo 'PASS Ops host continued beyond 2048 entries after a late tick'

# Hide today's 2050 padding files, leaving just the active session on the
# previous date. A fresh host must collect it and retire its child in one tick.
query -c "truncate $table" >/dev/null
mv "$dir" overflow-padding
run_ops --one-shot
test "$(query -c "select count(*) from $table where provider='openai'")" = 1
echo 'PASS ordinary one-shot wrote the only available session'
mv overflow-padding "$dir"

# Hold the Codex write past the watchdog. Claude's completed refusal must survive.
query -c "begin; lock table $table in access exclusive mode; select pg_sleep(35); rollback;" >/dev/null 2>&1 &
for _ in {1..25}; do
  if test "$(query -c "select count(*) from pg_locks where relation='$table'::regclass and mode='AccessExclusiveLock' and granted")" = 1; then break; fi
  sleep 0.1
done
if CAPACITY_INTERVAL_SECONDS=1 sample; then echo 'expected watchdog failure'; exit 1; fi
test "$(latest claude)" = client-changed
test "$(latest codex)" = timeout
echo 'PASS watchdog preserves the other provider outcome'
