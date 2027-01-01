#!/bin/bash
# macOS, Bun, Docker and the psql client on PATH. Disposable clients and database only.
set -euo pipefail
umask 077
repo=$PWD
root=$(mktemp -d "${TMPDIR:-/tmp}/capacity-enroll.XXXXXXXX")
. scripts/lib/throwaway-postgres.sh
cd "$root"
start_throwaway_postgres smoke-capacity-subscriptions smoke
query() { psql -X -v ON_ERROR_STOP=1 -At -h 127.0.0.1 -p "$port" -U smoke postgres "$@"; }
migrations="$repo/packages/domain/src/storage/migrations/pg"
query -f "$migrations/0122_capacity_history.sql" >/dev/null

id=019b3a1c-0000-7000-8000-00000000abcd
account=aBcDDcba-0000-4000-8000-00000000FfFF
state=.local/state/minsky/conductor
dir=.codex/sessions/$(date +%Y/%m/%d)
# The session reader only recognizes timestamped rollout names (mt#5629).
stamp=$(date +%Y-%m-%dT%H-%M-%S)
mkdir -p "$state" "$dir"
key="$state/account-ref.key"
head -c 32 /dev/zero > "$key"
file="$dir/rollout-$stamp-$id.jsonl"
now=$(date +%s)
reset=$((now+3600))
cat >"$file" <<JSON
{"type":"session_meta","payload":{"id":"$id","account_scoped":true,"creator_account_id":"$account"}}
{"type":"event_msg","timestamp":"$(date -u -r "$now" +%FT%TZ)","payload":{"type":"token_count","rate_limits":{"limit_id":"codex","primary":{"used_percent":7,"window_minutes":300,"resets_at":$reset}}}}
JSON
cat >.claude.json <<JSON
{"credential":"never-print","oauthAccount":{"accountUuid":"$account"},"cachedUsageUtilization":{"accountUuid":"$account","fetchedAtMs":${now}000,"utilization":{"limits":[{"kind":"session","percent":6,"resets_at":"$(date -u -r "$reset" +%FT%TZ)","scope_key":null}]}}}
JSON
run() {
  env -i PATH="$PATH" HOME="$root" BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 CODEX_THREAD_ID="$id" MINSKY_PERSISTENCE_BACKEND=postgres \
    MINSKY_POSTGRES_URL="postgres://smoke@127.0.0.1:$port/postgres" bun --no-env-file "$@"
}
touch binary
fingerprint=$(stat -Lf '%d-%i-%z-%m' binary)
sample() { run "$repo/scripts/sample-capacity.ts" "$root/binary" "$fingerprint" 2.1.353; }
enroll() { run "$repo/scripts/reconcile-capacity-subscriptions.ts" "$@"; }
replay() { run "$repo/scripts/preview-capacity-history.ts" --codex-active "$file" --import-local; }
facts() { query -c 'select id,provider,account_ref,session_ref,source,limit_id,scope,duration_minutes,used_percent,observed_at_ms,received_at_ms,reset_at_ms,epoch,share from capacity_quota_history where account_ref is not null order by id'; }
owners() { query -c 'select provider, subscription_id from capacity_resolved_quota_history order by provider'; }

# Fixed pre-0124 aliases for the above UUIDs under the synthetic 32-byte zero key.
query >/dev/null <<SQL
insert into capacity_quota_history values
('old-a','openai','oa_cb0383999532a9df0c185a141cff1a0b',
 'ad52d875f908ce6d74132e27905debe732c0be985dbcd409f7a664c34af3c123',
 'codex-session-log','codex','none',300,7,${now}000,${now}000,${reset}000,null,null),
('old-b','anthropic','an_f8f4348e0aceb4473ae4bc36e54a1e80',null,
 'claude-usage','claude','all',300,6,${now}000,${now}000,${reset}000,null,null);
SQL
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
test "$(owners)" = "$stable"
test "$(facts)" = "$before"
echo 'PASS 0122 upgrade, dry-run, atomic conflict, concurrent enrollment and provider isolation'
query -f "$migrations/0124_capacity_native_identity.sql" >/dev/null
query -f "$migrations/0125_capacity_plan_evidence.sql" >/dev/null
reject_stale_writer() {
  if query -c "insert into capacity_quota_history(id,provider,account_ref,source,limit_id,scope,duration_minutes,observed_at_ms)
    values('stale','openai','old','codex-session-log','codex','none',300,100)" >/dev/null 2>error; then exit 1; fi
  grep -q capacity_history_identity error
}
reject_stale_writer
migrate() { run "$repo/scripts/migrate-capacity-identity.ts" "$@" --codex-active "$dir"; }
if replay >out 2>&1; then exit 1; fi
sed "s/$account/22222222-1111-4111-8111-111111111111/" "$file" >"$dir/ambiguous.jsonl"
if migrate --apply >error 2>&1; then exit 1; fi
grep -qx ambiguous-session error
test "$(facts)" = "$before"
test "$(query -c 'select count(subscription_id) from capacity_quota_history')" = 0
test "$(query -c 'select count(*) from capacity_sessions')" = 0
test "$(query -c "select convalidated from pg_constraint where conname='capacity_history_identity'")" = f
rm "$dir/ambiguous.jsonl"
echo 'PASS ambiguous session refused before any fact, binding or constraint change'
mv "$file" away
if migrate --apply >error 2>&1; then exit 1; fi
grep -qx unverified-account error
sed "s/$id/aaaaaaaa-0000-4444-8333-000000000002/" away >"$dir/wrong-session.jsonl"
if migrate --apply >error 2>&1; then exit 1; fi
grep -qx unverified-session error
rm "$dir/wrong-session.jsonl"
mv away "$file"
head -c 32 /dev/urandom > "$key"
if enroll --apply >wrong 2>&1; then exit 1; fi
grep -qx no-matching-history wrong
if migrate --apply >error 2>&1; then exit 1; fi
grep -qx unverified-account error
head -c 32 /dev/zero > "$key"
mv .claude.json saved-claude
if migrate --apply >error 2>&1; then exit 1; fi
grep -qx unverified-account error
mv saved-claude .claude.json
mv "$file" original
{ printf '\357\273\277'; cat original; } >"$file"
# A pre-bound native owner must fail both modes, even when the input itself is consistent.
wrong=22222222-1111-4111-8111-111111111111
query >/dev/null <<SQL
insert into capacity_accounts(provider,native_id) values('openai','$wrong');
insert into capacity_subscriptions(provider,account_id) select provider,id from capacity_accounts where native_id='$wrong';
insert into capacity_sessions(provider,native_session_id,subscription_id)
  select s.provider,'$id',s.id from capacity_subscriptions s join capacity_accounts a on s.account_id=a.id
  where a.native_id='$wrong';
SQL
refuse_both_modes() {
  for mode in --dry-run --apply; do
    if migrate "$mode" >error 2>&1; then echo "unexpected success for $mode with $1"; exit 1; fi
    grep -qx "$1" error
    test "$(facts)" = "$before"
    test "$(query -c 'select count(subscription_id) from capacity_quota_history where account_ref is not null')" = 0
    test "$(query -c "select convalidated from pg_constraint where conname='capacity_history_identity'")" = f
  done
}
refuse_both_modes ambiguous-session
test "$(query -c "select count(*) from capacity_sessions b join capacity_subscriptions s on b.subscription_id=s.id join capacity_accounts a on a.id=s.account_id where a.native_id='$wrong' and b.native_session_id='$id'")" = 1
query >/dev/null <<SQL
delete from capacity_sessions where native_session_id='$id';
delete from capacity_subscriptions where account_id in (select id from capacity_accounts where native_id='$wrong');
delete from capacity_accounts where native_id='$wrong';
SQL
# A native row with an already claimed canonical event key also blocks the cutover.
event=$(run -e '
  const {prepareQuota}=await import(process.argv[1]);
  const [row]=prepareQuota([{provider:"anthropic",accountRef:process.argv[2],sessionRef:null,
    source:"claude-usage",limitId:"claude",scope:"all",durationMinutes:300,usedPercent:6,
    observedAt:Number(process.argv[3])*1000,resetAt:Number(process.argv[4])*1000,
    receivedAt:null,epoch:null,share:null}]);
  console.log(row.id);' "$repo/packages/domain/src/capacity/history-store.ts" "$account" "$now" "$reset")
query >/dev/null <<SQL
insert into capacity_quota_history(id,provider,source,limit_id,scope,duration_minutes,used_percent,
 observed_at_ms,reset_at_ms,subscription_id,event_key)
select '$event',q.provider,q.source,q.limit_id,q.scope,q.duration_minutes,q.used_percent,
 q.observed_at_ms,q.reset_at_ms,s.id,'$event' from capacity_quota_history q
 join capacity_subscriptions s using(provider) where q.id='old-b';
SQL
refuse_both_modes identity-collision
test "$(query -c "select count(*) from capacity_quota_history where id='$event'")" = 1
query -c "delete from capacity_quota_history where id='$event'" >/dev/null
echo 'PASS dry-run and apply reject persisted session and event conflicts without writes'
migrate --dry-run >plan
grep -q '"changes":2' plan
test "$(query -c 'select count(subscription_id) from capacity_quota_history')" = 0
migrate --apply >result
grep -q '"changes":2' result
migrate --apply >again
grep -q '"changes":0' again
test "$(owners)" = "$stable"
test "$(facts)" = "$before"
reject_stale_writer
test "$(query -c "select convalidated from pg_constraint where conname='capacity_history_identity'")" = t
echo 'PASS BOM header and mixed-case legacy accounts verified against canonical UUID owners'
rm "$key"
replay >replayed
run -e '
  const {writes}=await Bun.file("replayed").json();
  if (writes.quota.accepted!==1 || writes.quota.inserted!==0 || writes.quota.duplicates!==1) process.exit(1);'
mv original "$file"
sample
health="$state/sampler-health.sqlite"
for provider in codex claude; do
  test "$(sqlite3 -readonly "$health" "select latest from coverage where provider='$provider'")" = unchanged
done
echo 'PASS keyless replay accepted 1, inserted 0, duplicates 1 and both providers reported unchanged'
test "$(owners)" = "$stable"
test "$(facts)" = "$before"
test "$(query -c 'select count(*) from capacity_sessions')" = 1
sed -i '' 's/"used_percent":7/"used_percent":9/' "$file"
sample
test "$(query -c 'select count(*) from capacity_quota_history where event_key is not null and subscription_id is not null')" = 3
test "$(query -c 'select count(*) from capacity_subscriptions')" = 2
test "$(query -c 'select count(*) from capacity_account_aliases')" = 2
run "$repo/scripts/calibrate-capacity.ts" >calibration 2>&1
run "$repo/scripts/capacity-cache-smoke.ts" --store-dir "$root/cache" --codex-session "$id" >cached
grep -q '"sameAccountAcrossRuns": true' cached
test ! -e "$root/cache/account-ref.key"
test ! -e "$key"
if grep -Eiq "$id|$account|never-print|oa_|an_|postgres:" replayed preview first second again plan result cached calibration "$state/calibration.json"; then exit 1; fi
echo 'PASS missing proof, wrong key, atomic backfill, stable owners, keyless replay, new samples and private cache and calibration output'
