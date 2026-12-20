#!/bin/bash
# macOS, Bun and Postgres tools on PATH. Disposable clients and database only.
set -euo pipefail
umask 077
repo=$PWD
root=$(mktemp -d /tmp/capacity-enroll.XXXXXXXX)
trap 'pg_ctl -D "$root/db" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$root"' EXIT
cd "$root"
port=$((49152 + RANDOM % 15000))
initdb -D db -A trust -U smoke >/dev/null
pg_ctl -D db -l log -o "-h 127.0.0.1 -p $port -k $root" start
query() { psql -X -v ON_ERROR_STOP=1 -At -h "$root" -p "$port" -U smoke postgres "$@"; }
migrations="$repo/packages/domain/src/storage/migrations/pg"
query -f "$migrations/0122_capacity_history.sql" >/dev/null

id=019b3a1c-0000-7000-8000-00000000abcd
account=abcddcba-0000-4000-8000-00000000ffff
state=.local/state/minsky/conductor
dir=.codex/sessions/$(date +%Y/%m/%d)
mkdir -p "$state" "$dir"
key="$state/account-ref.key"
head -c 32 /dev/zero > "$key"
file="$dir/rollout-test-$id.jsonl"
cat >"$file" <<JSON
{"type":"session_meta","payload":{"id":"$id","account_scoped":true,"creator_account_id":"$account"}}
{"type":"event_msg","timestamp":"$(date -u +%FT%TZ)","payload":{"type":"token_count","rate_limits":{"limit_id":"codex","primary":{"used_percent":7,"window_minutes":300,"resets_at":$(date -v+1H +%s)}}}}
JSON
cat >.claude.json <<JSON
{"credential":"never-print","oauthAccount":{"accountUuid":"$account"},"cachedUsageUtilization":{"accountUuid":"$account","fetchedAtMs":$(date +%s)000,"utilization":{"limits":[{"kind":"session","percent":6,"resets_at":"$(date -u -v+1H +%FT%TZ)","scope_key":null}]}}}
JSON
run() {
  env -i PATH="$PATH" HOME="$root" CODEX_THREAD_ID="$id" MINSKY_PERSISTENCE_BACKEND=postgres \
    MINSKY_POSTGRES_URL="postgres://smoke@127.0.0.1:$port/postgres" bun --no-env-file "$@"
}
touch binary
fingerprint=$(stat -Lf '%d-%i-%z-%m' binary)
sample() { run "$repo/scripts/sample-capacity.ts" "$root/binary" "$fingerprint" 2.1.353; }
enroll() { run "$repo/scripts/reconcile-capacity-subscriptions.ts" "$@"; }
replay() { run "$repo/scripts/preview-capacity-history.ts" --codex-active "$file" --import-local >/dev/null; }
facts() { query -c 'select *,xmin from capacity_quota_history order by id'; }
owners() { query -c 'select provider, subscription_id from capacity_resolved_quota_history order by provider'; }

replay
sample
before=$(facts)
test "$(query -c 'select count(*) from capacity_quota_history')" = 2
query -f "$migrations/0123_capacity_subscriptions.sql" >/dev/null
test "$(query -c 'select count(subscription_id) from capacity_resolved_quota_history')" = 0
enroll --dry-run >preview 2>&1
grep -q 'would-bind' preview
test "$(query -c 'select count(*) from capacity_accounts')" = 0

# A conflict on the second provider must undo inserts for the first one.
query >/dev/null <<'SQL'
insert into capacity_accounts(provider,native_id) values('anthropic',gen_random_uuid());
insert into capacity_subscriptions(provider,account_id) select provider,id from capacity_accounts;
insert into capacity_account_aliases
select s.provider,q.account_ref,s.id from capacity_subscriptions s join capacity_quota_history q using(provider);
SQL
if enroll --apply >error 2>&1; then exit 1; fi
grep -qx alias-conflict error
test "$(query -c 'select count(*) from capacity_accounts')" = 1
test "$(query -c 'select count(*) from capacity_account_aliases')" = 1
query -c 'truncate capacity_account_aliases,capacity_subscriptions,capacity_accounts' >/dev/null

enroll --apply >first 2>&1 &
pid=$!
enroll --apply >second 2>&1
wait "$pid"
cmp first second
test "$(query -c 'select count(distinct subscription_id) from capacity_resolved_quota_history')" = 2
if query -c "update capacity_account_aliases set subscription_id=(select id from capacity_subscriptions where provider='openai')" >/dev/null 2>&1; then exit 1; fi
stable=$(owners)
enroll --apply >again 2>&1
replay
sample
test "$(owners)" = "$stable"
test "$(facts)" = "$before"
echo 'PASS 0122 upgrade, dry-run, atomic conflict, concurrent enrollment, provider isolation and exact replay'

# A different key cannot claim old facts. Only newly sampled aliases may be enrolled.
head -c 32 /dev/urandom > "$key"
if enroll --apply >wrong 2>&1; then exit 1; fi
grep -qx no-matching-history wrong
sample
view=capacity_resolved_quota_history
test "$(query -c "select count(*) from $view where subscription_id is null")" = 2
windows() {
  run "$repo/scripts/calibrate-capacity.ts" >calibration 2>&1
  run -e 'const report=await Bun.file(".local/state/minsky/conductor/calibration.json").json();
    console.log(report.groups.find(g=>g.provider==="openai" && g.basis==="observed").distinctWindows)'
}
test "$(windows)" = 2
enroll --apply >rotated 2>&1
test "$(query -c "select count(subscription_id) from $view")" = 4
test "$(query -c "select count(distinct subscription_id) from $view")" = 2
test "$(query -c 'select count(*) from capacity_subscriptions')" = 2
test "$(windows)" = 1
sed -i '' 's/"used_percent":7/"used_percent":9/' "$file"
sample
test "$(query -c "select count(subscription_id) from $view")" = 5
if grep -Eq "$id|$account|never-print|oa_|an_|postgres:" preview first second again rotated calibration "$state/calibration.json"; then exit 1; fi
echo 'PASS unmatched key, fresh observations, stable default subscriptions and private calibration'
