#!/bin/bash
# macOS, Bun, Docker and the psql client on PATH.
# Exercise the installed bundle without registering a job or using real history.
set -euo pipefail
umask 077
root=$(mktemp -d "${TMPDIR:-/tmp}/calibrate-capacity.XXXXXXXX")
. scripts/lib/throwaway-postgres.sh
env -i HOME="$root" BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 PATH=/usr/bin:/bin BUN_BIN="$(command -v bun)" bash scripts/prepare-capacity-calibration.sh
cat packages/domain/src/storage/migrations/pg/012{2,3,4,5}_capacity*.sql >"$root/schema.sql"
cd "$root"
dir=.local/lib/minsky/conductor/calibration
plist="$dir/local.minsky.capacity-calibration.plist"
test "$(plutil -extract StartInterval raw "$plist")" = 3600
test "$(plutil -extract RunAtLoad raw "$plist")" = true
start_throwaway_postgres smoke-capacity-calibration calibration
query() { psql -X -v ON_ERROR_STOP=1 -At -h 127.0.0.1 -p "$port" -U calibration postgres "$@"; }
query -f schema.sql >/dev/null
query <<'SQL'
drop table capacity_claude_consumption;
insert into capacity_accounts(provider,native_id) values('openai',gen_random_uuid());
insert into capacity_subscriptions(provider,account_id) select provider,id from capacity_accounts;
insert into capacity_quota_history
select i::text,'openai',null,null,'codex-session-log','codex','none',
300,40+i*10,i*600000,case when i<2 then i*600000 end,6000000,null,null,(select id from capacity_subscriptions),null,i::text
from generate_series(0,2) i;
SQL
run() {
  env -i PATH="$PATH" HOME="$root" BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 MINSKY_PERSISTENCE_BACKEND=postgres \
    MINSKY_POSTGRES_URL="postgres://calibration@${1:-127.0.0.1}:$port/postgres" \
    bun --no-env-file "$dir/calibrate.js" 1200000 >output 2>&1
}
report=.local/state/minsky/conductor/calibration.json
run
test ! -s output
test "$(stat -f %Lp "$report")" = 600
cp "$report" first
bun -e '
const r=await Bun.file("first").json();
if (r.rows!==3 || r.groups.length!==2 || r.groups.some(g=>g.pending!==(g.basis==="receipt"?1:2)||g.sufficientEvidence||g.mae!==null)
 || new Set(r.groups.map(g=>g.basis)).size!==2 || /private|oa_|bbbbbb/.test(JSON.stringify(r)))process.exit(1)'
run
cmp first "$report"
if run example.org; then exit 1; fi
grep -qx invalid-local-target output
cmp first "$report"
query -c "update capacity_quota_history set scope='private'"
if run; then exit 1; fi
grep -qx invalid-observation output
cmp first "$report"
echo 'PASS private reproducible calibration, sparse receipts, nonlocal and malformed failures'
