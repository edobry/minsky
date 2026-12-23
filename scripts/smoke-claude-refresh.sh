#!/bin/bash
# macOS/Bun. No real Claude client, operator state, network or Postgres.
set -euo pipefail
umask 077
repo=$PWD
root=$(mktemp -d /tmp/claude-refresh.XXXXXXXX)
trap 'rm -rf "$root"' EXIT
tool="$repo/scripts/refresh-claude-usage.ts"
bin="$root/fake"
state="$root/.local/state/minsky/conductor"
ledger="$state/claude-refresh.json"
mkdir -p "$state" "$root/.claude/projects/private"
/usr/bin/id -un > "$root/login"
test -s "$root/login"
printf '#!%s\n' "$(command -v bun)" > "$bin"
cat >>"$bin" <<'FAKE'
import assert from "node:assert/strict";
import {appendFileSync} from "node:fs";
const h=process.env.HOME;
appendFileSync(h+"/launches","1\n");
assert(!process.env.ANTHROPIC_API_KEY && process.env.USER);
if(process.env.USER!==(await Bun.file(h+"/login").text()).trimEnd()){
 await Bun.write(h+"/mismatch","USER mismatch");
 process.exit(1);
}
assert(process.cwd().endsWith("/conductor/usage-client"));
const argv=process.argv.slice(2);
const mode=(await Bun.file(h+"/mode").text()).trim();
async function hold(){
 await Bun.write(h+"/child",String(process.pid));
 for(let n=0;n<200;n++){
   if(await Bun.file(h+"/release").exists())process.exit(0);
   await Bun.sleep(50);
 }
 process.exit(2);
}
if(argv[0]==="auth"){
 if(mode==="hold-auth")await hold();
 if(mode==="signout"||mode==="manual"){
   const config=h+"/.claude.json";
   const data=await Bun.file(config).json();
   if(mode==="signout")data.oauthAccount.accountUuid=data.cachedUsageUtilization.accountUuid="00000000-bbbb-4444-8000-000000000002";
   else data.cachedUsageUtilization.fetchedAtMs=Date.now();
   await Bun.write(config,JSON.stringify(data));
 }
 assert.deepEqual(argv,["auth","status","--json"]);
 console.log(JSON.stringify({loggedIn:mode!=="logout",authMethod:"claude.ai",apiProvider:"firstParty",email:"fixture-private"}));
 process.exit(0);
}
assert.deepEqual(argv,["-p","--output-format","json","--no-session-persistence","--setting-sources","","--strict-mcp-config","--tools","","--max-turns","0","--model","ai-usage-no-model","--settings",'{"disableAllHooks":true}',"/usage"]);
appendFileSync(h+"/calls","1\n");
if(mode==="hold-usage")await hold();
if(mode==="slow")await Bun.sleep(1400);
if(mode==="hang")await Bun.sleep(30000);
if(mode==="oversized"){ console.log("x".repeat(160*1024)); process.exit(0); }
if(mode==="bad"){console.log("fixture-private");process.exit(0);}
const config=h+"/.claude.json";
const body=await Bun.file(config).json();
if(mode==="switch")body.cachedUsageUtilization.accountUuid=body.oauthAccount.accountUuid="00000000-bbbb-4444-8000-000000000002";
if(mode!=="unchanged")body.cachedUsageUtilization.fetchedAtMs=Date.now();
await Bun.write(config,JSON.stringify(body));
console.error("fixture-private");
console.log(JSON.stringify({type:"result",subtype:"success",is_error:false,num_turns:mode==="model"?1:0,total_cost_usd:0,modelUsage:{},usage:{input_tokens:0,output_tokens:0},duration_api_ms:0,local_command:"usage",result:"fixture-private"}));
FAKE
chmod 700 "$bin"
pin=$(stat -Lf '%d-%i-%z-%m' "$bin")
printf '{"enabled":true,"pin":["%s","%s","2.1.353"]}\n' "$bin" "$pin" > "$state/ops.json"
account=abcdabcd-0000-4000-8000-00000000ffff
seed() {
  cat >"$root/.claude.json" <<JSON
{"oauthAccount":{"accountUuid":"$account"},"cachedUsageUtilization":{"accountUuid":"$account","fetchedAtMs":$(( ($(date +%s) - $1) * 1000 )),"utilization":{"limits":[{"kind":"weekly_all","percent":24,"scope_key":null,"resets_at":"$(date -u -v+1d +%FT%TZ)"}]}}}
JSON
}
run() { env -i HOME="$root" PATH="$PATH" CAPACITY_OPS=1 ANTHROPIC_API_KEY=fixture-private bun --no-env-file "$@" >>"$root/out" 2>&1; }
act() { run "$tool" "$@"; }
tick() { act --tick "$bin" "$pin" 2.1.353; }
expect_count() { test "$(wc -l < "$root/calls" | tr -d ' ')" = "$1"; }
# Age the disposable fixture instead of sleeping an hour or overriding the production clock.
reset_fixture() {
  seed "${2:-4000}"
  # A fixture reset, not a recovery: an unexpected-command halt otherwise needs a
  # verified --diagnose before --rearm (covered in scripts/refresh-claude-usage.test.ts).
  if test -f "$ledger";then jq '.halted=null' "$ledger" >"$root/new";mv "$root/new" "$ledger";fi
  act --rearm
  jq '.attempts=[] | .observedAt=0 | .failures=0' "$ledger" >"$root/new"
  mv "$root/new" "$ledger"
  echo "$1" >"$root/mode"
}
touch "$root/calls"
echo normal >"$root/mode"
seed 600
tick
expect_count 0
ln -s "$root/calls" "$root/.claude/projects/private/sensitive.jsonl"
act --enable
tick
expect_count 0
jq -e '.gate=="wait" and (.attempts|length)==1' "$ledger" >/dev/null
touch "$root/.claude/projects/private/fixture-private.jsonl"
if ! run -e '
import "reflect-metadata";
import {conductorLoops} from "./src/commands/ops/conductor";
import {OPS_LOCAL_DAEMON_PORT} from "./src/commands/ops/local-daemon";
const loops=conductorLoops({port:OPS_LOCAL_DAEMON_PORT,statePath:null});
if(loops.length!==3)process.exit(2);
await loops.find(x=>x.name==="capacity-claude-refresh").tick({});
process.exit(0);' ;then
 if test -f "$root/mismatch";then echo "FAIL client USER differs from effective macOS login" >&2;fi
 exit 1
fi
expect_count 1
echo "PASS auth and usage receive effective login without API keys under stripped Ops environment"
jq -e '.gate=="activity" and .outcome=="refreshed"' "$ledger" >/dev/null
act --disable
tick
act --enable
tick
act --status
expect_count 1
jq -e '(.attempts | length) == 2' "$ledger" >/dev/null
echo "PASS real local Ops tick, activity, fresh cache, restart, disable, preserved budget"
# Only the imported entry point accepts a lookup dependency. No CLI or env overrides.
test "$(wc -l < "$root/launches" | tr -d ' ')" = 2
for fault in spawn timeout nonzero invalidUTF8 control empty missingLF multiline whitespace oversized;do
  reset_fixture normal
  if run -e '
import {writeFileSync} from "node:fs";
import {runRefresh} from "./scripts/refresh-claude-usage";
const [fault,bin,pin]=process.argv.slice(1);
await runRefresh(["--tick",bin,pin,"2.1.353"],()=>{
  writeFileSync(process.env.HOME+"/lookup",fault);
  if(fault==="spawn")throw new Error("fixture-private");
  if(fault==="timeout"){
    const result=Bun.spawnSync(["/bin/sleep","5"],{timeout:20,killSignal:"SIGKILL",stdout:"pipe",stdin:"ignore",stderr:"ignore"});
    if(!result.exitedDueToTimeout)process.exit(2);
    return result;
  }
  if(fault==="nonzero")return {success:false,stdout:Buffer.from("login\n")};
  const invalid={
    invalidUTF8:Uint8Array.of(255,10),control:"lo\0gin\n",empty:"\n",
    missingLF:"login",multiline:"log\nin\n",whitespace:" login\n",
    oversized:"x".repeat(1024)+"\n",
  };
  return {success:true,stdout:Buffer.from(invalid[fault])};
});' "$fault" "$bin" "$pin";then echo "FAIL accepted login $fault";exit 1;fi
  test "$(cat "$root/lookup")" = "$fault"
  # Enabled but halted: every Ops tick now fails visibly and launches nothing.
  if tick;then exit 1;fi
  if act --enable;then exit 1;fi
  jq -e '.halted=="auth" and (.attempts|length)==0 and .clientPid==null' "$ledger" >/dev/null &&
    test "$(wc -l < "$root/launches" | tr -d ' ')" = 2 ||
    { echo "FAIL login $fault did not halt before launching a client";exit 1; }
done
echo "PASS login spawn failure, timeout, nonzero exit and malformed or oversized bytes halt across restart without auth or usage"
reset_fixture slow
rm "$root/.claude/projects/private/fixture-private.jsonl"
tick &
pid=$!
for i in {1..50};do
  if [ "$(wc -l < "$root/calls")" -eq 2 ];then break;fi
  sleep .05
done
if tick;then exit 1;fi
wait "$pid"
expect_count 2
jq -e '.gate=="heartbeat" and .outcome=="refreshed"' "$ledger" >/dev/null
reset_fixture normal
jq --argjson now "$(date +%s)000" '.attempts=[range(150)|$now-86400000+300000*(.+1)]' "$ledger" >"$root/new"
mv "$root/new" "$ledger"
tick
expect_count 2
jq -e '.gate=="cap"' "$ledger" >/dev/null
echo 'PASS hourly heartbeat, competing processes, rolling cap'
# A fresh process after an interrupted command sees the durable reservation.
jq '.gate="activity"|.halted="incomplete"' "$ledger" >"$root/new"
mv "$root/new" "$ledger"
act --disable
if act --enable; then exit 1; fi
tick
act --rearm
tick
jq -e '.gate=="cap" and (.attempts|length)==150' "$ledger" >/dev/null
expect_count 2
echo "PASS interruption and explicit rearm preserve 150 reservations"

# Kill only the disposable helper. The launched process stays alive while
# all later ticks and operator actions attempt to acquire its durable lease.
for mode in hold-auth hold-usage;do
 reset_fixture "$mode"
 env -i HOME="$root" PATH="$PATH" CAPACITY_OPS=1 bun --no-env-file "$tool" --tick "$bin" "$pin" 2.1.353 >>"$root/out" 2>&1 &
 helper=$!
 for i in {1..80};do if test -s "$root/child";then break;fi;sleep .05;done
 child=$(cat "$root/child")
 kill -0 "$child"
 kill -KILL "$helper"
 wait "$helper" 2>/dev/null || true
 if act --disable;then echo 'overlap: disable accepted';exit 1;fi
 if act --rearm;then exit 1;fi
 if act --enable;then exit 1;fi
 tick || true
 act --status
 kill -0 "$child"
 jq -e --argjson pid "$child" '.halted=="incomplete" and .clientPid==$pid and (.attempts|length)==1' "$ledger" >/dev/null
 touch "$root/release"
 for i in {1..60};do if ! kill -0 "$child" 2>/dev/null;then break;fi;sleep .05;done
 rm "$root/child" "$root/release"
 act --disable
 act --rearm
 jq -e '.halted==null and .clientPid==null and (.attempts|length)==1' "$ledger" >/dev/null
done
expect_count 3
echo "PASS killed helper during auth and usage, locked out until client exit, preserved reservation"
reset_fixture signout
if tick;then exit 1;fi
jq -e '.halted=="account-changed"' "$ledger" >/dev/null
reset_fixture manual
tick
jq -e '.gate=="wait" and .halted==null' "$ledger" >/dev/null
expect_count 3
echo "PASS account switch and intervening cache refresh during authentication skipped usage"

reset_fixture unchanged
tick
jq -e '.outcome=="unchanged" and .failures==1' "$ledger" >/dev/null
for mode in logout model bad switch oversized hang;do
  reset_fixture "$mode"
  if tick;then exit 1;fi
  act --disable
  if act --enable; then exit 1; fi
  jq -e '.halted!=null and (.attempts|length)==1' "$ledger" >/dev/null
  tick
done
expect_count 9
reset_fixture logout
if tick;then exit 1;fi
jq -e '.halted=="auth"' "$ledger" >/dev/null
echo normal > "$root/mode"
act --rearm
tick
jq -e '.halted==null and .gate=="wait" and (.attempts|length)==1' "$ledger" >/dev/null
expect_count 9
echo "PASS rearm after auth halt preserves previous reservation and cadence"
reset_fixture normal
jq '.pin[1]="1-2-3-4"' "$state/ops.json" > "$root/new"
cp "$state/ops.json" "$root/old"
mv "$root/new" "$state/ops.json"
if tick;then exit 1;fi
jq -e '.halted=="client-changed"' "$ledger" >/dev/null
mv "$root/old" "$state/ops.json"
if act --enable;then exit 1;fi
act --rearm
echo '# changed' >> "$bin"
if tick;then exit 1;fi
jq -e '.halted=="client-changed"' "$ledger" >/dev/null
act --status
expect_count 9
if grep -Eq "fixture-private|$account|$root" "$root/out";then exit 1;fi
echo "PASS unadvanced cache, lost auth, inference, malformed and oversized output, account switch, timeout, changed binary, redaction"

# The block above deliberately modified the fixture client. Restore it and enroll its new pin.
sed '$d' "$bin" >"$root/restored"
chmod 700 "$root/restored"
mv "$root/restored" "$bin"
pin=$(stat -Lf '%d-%i-%z-%m' "$bin")
printf '{"enabled":true,"pin":["%s","%s","2.1.353"]}\n' "$bin" "$pin" > "$state/ops.json"
# Rearm keeps the ledger's pin and refuses a different one; first prove that, then
# re-pin the disposable ledger as fixture setup (not an operator recovery path).
seed 4000
jq '.halted=null' "$ledger" >"$root/new";mv "$root/new" "$ledger"
if act --rearm;then echo "FAIL rearm adopted a different client pin";exit 1;fi
jq --arg p "$pin" '.pin[1]=$p' "$ledger" >"$root/new";mv "$root/new" "$ledger"
echo "PASS rearm refuses a changed client pin"
# Explicit local request: same protected path, no CAPACITY_OPS, no caller-supplied identity.
request() { env -i HOME="$root" PATH="$PATH" ANTHROPIC_API_KEY=fixture-private bun --no-env-file "$tool" --request "$@"; }
launches() { wc -l < "$root/launches" | tr -d ' '; }
reset_fixture normal
before=$(launches)
first=$(request)
echo "$first" | jq -e '.result=="refreshed" and (.attempts24h==1)' >/dev/null
test "$(launches)" = "$((before + 2))"
jq -e '.gate=="none" and .halted==null and (.attempts|length)==1' "$ledger" >/dev/null
# Fresh evidence is reused and the repeated request neither launches nor edits the ledger.
cp "$ledger" "$root/ledger-before"
second=$(request)
echo "$second" | jq -e '.result=="current" and (.earliestAt|type=="number")' >/dev/null
test "$(launches)" = "$((before + 2))"
cmp "$ledger" "$root/ledger-before"
# Arguments, caller identity and an extra pin are rejected before any launch.
if request "$bin" >/dev/null 2>&1; then exit 1; fi
test "$(launches)" = "$((before + 2))"
# A disabled ledger refuses truthfully and never launches.
act --disable
disabled=$(request)
echo "$disabled" | jq -e '.result=="disabled"' >/dev/null
test "$(launches)" = "$((before + 2))"
act --enable
# Outputs carry no account, path or provider text.
if printf '%s\n%s\n%s' "$first" "$second" "$disabled" | grep -Eq "fixture-private|$account|$root";then exit 1;fi
# Backoff and the daily cap are enforced for requests as for ticks.
reset_fixture unchanged
jq '.failures=1 | .attempts=[(now*1000|floor)-360000]' "$ledger" >"$root/new"
mv "$root/new" "$ledger"
waiting=$(request)
echo "$waiting" | jq -e '.result=="waiting" and .reason=="backoff" and (.earliestAt|type=="number")' >/dev/null
reset_fixture normal
jq --argjson now "$(date +%s)000" '.attempts=[range(150)|$now-86400000+300000*(.+1)]' "$ledger" >"$root/new"
mv "$root/new" "$ledger"
capped=$(request)
echo "$capped" | jq -e '.result=="waiting" and .reason=="cap"' >/dev/null
# Request waits while a client is in flight: it returns guidance and never spawns another.
reset_fixture hold-usage
rm -f "$root/child" "$root/release"
before=$(launches)
request >"$root/held" &
holder=$!
for i in {1..80};do if test -s "$root/child";then break;fi;sleep .05;done
child=$(cat "$root/child")
kill -0 "$child"
busy=$(request)
echo "$busy" | jq -e '.result=="in-flight" and (.guidance|test("capacity assess"))' >/dev/null
test "$(launches)" = "$((before + 2))"
touch "$root/release"
wait "$holder" || true
rm -f "$root/child" "$root/release"
echo "PASS explicit request refreshes, reuses fresh evidence, honours disable, backoff, cap and in-flight lock"

# A request's answer describes THIS request. It never repeats the ledger's earlier gate or
# outcome, and "current" means evidence inside the 90 second horizon, not a recent attempt.
rm -f "$root/child" "$root/release"
reset_fixture normal
refreshed=$(request)
echo "$refreshed" | jq -e '.result=="refreshed" and .outcome=="refreshed" and (.earliestAt|type=="number")' >/dev/null
fresh=$(request)
echo "$fresh" | jq -e '.result=="current" and .reason=="fresh-evidence" and (.earliestAt|type=="number") and (has("gate")|not) and (has("outcome")|not)' >/dev/null
# Cache 150 seconds old, no attempts: inside the five minute interval but past the horizon.
reset_fixture normal 150
launched=$(launches)
stale=$(request)
echo "$stale" | jq -e '.result=="waiting" and .reason=="interval" and (.earliestAt|type=="number") and (has("gate")|not) and (has("outcome")|not)' >/dev/null
test "$(launches)" = "$launched"
# An unchanged attempt against an old cache: the follow-up waits, it does not call it current.
reset_fixture unchanged
unchanged=$(request)
echo "$unchanged" | jq -e '.result=="unchanged" and (.earliestAt|type=="number")' >/dev/null
followup=$(request)
echo "$followup" | jq -e '.result=="waiting" and .reason=="interval" and (.earliestAt|type=="number") and (has("outcome")|not)' >/dev/null
# Another client refreshed during sign-in preflight: current, with the next eligible time.
reset_fixture manual
preflight=$(request)
echo "$preflight" | jq -e '.result=="current" and .reason=="fresh-evidence" and (.earliestAt|type=="number")' >/dev/null
if printf '%s\n%s\n%s\n%s\n%s' "$refreshed" "$fresh" "$stale" "$unchanged" "$followup" | grep -Eq "fixture-private|$account|$root";then exit 1;fi
echo "PASS request reports fresh evidence, interval waits and retry times truthfully"
