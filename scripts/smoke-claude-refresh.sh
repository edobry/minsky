#!/bin/bash
# macOS/Bun. No real Claude client, operator state, network or Postgres.
# Everything runs under a throwaway HOME. A failing run names the step and the check,
# then prints the helper's last output and the fixture ledger before the folder goes.
# SMOKE_KEEP_ROOT=1 keeps the folder.
# Run by .github/workflows/claude-refresh-smoke.yml on a macOS machine when the refresh,
# the Ops loops or the capacity code change. The polling loops below are bounded for that
# slower machine: each ends as soon as what it waits for is there.
set -euo pipefail
umask 077
repo=$PWD
root=$(mktemp -d "${TMPDIR:-/tmp}/claude-refresh.XXXXXXXX")
tool="$repo/scripts/refresh-claude-usage.ts"
bin="$root/fake"
state="$root/.local/state/minsky/conductor"
ledger="$state/claude-refresh.json"
step="setup"
report() {
  local code=$1
  trap - EXIT
  if [ "$code" -ne 0 ]; then
    {
      echo "FAIL smoke-claude-refresh: exit $code in step: $step"
      echo "  last helper command: $(cat "$root/last_call" 2>/dev/null || echo none)"
      echo "  last helper output:"
      if [ -s "$root/out" ]; then tail -n 20 "$root/out" | sed 's/^/    /' || true; else echo "    (none)"; fi
      echo "  fixture ledger:"
      if [ -s "$ledger" ]; then { jq -c . "$ledger" 2>/dev/null || cat "$ledger"; } | sed 's/^/    /' || true; else echo "    (none)"; fi
    } >&2
  fi
  if [ -n "${SMOKE_KEEP_ROOT:-}" ]; then echo "kept $root" >&2; else rm -rf "$root"; fi
  exit "$code"
}
trap 'report $?' EXIT
fail() { echo "FAIL $*" >&2; exit 1; }
mkdir -p "$state" "$root/.claude/projects/private"
/usr/bin/id -un > "$root/login"
test -s "$root/login" || fail "could not read the effective macOS login"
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
 for(let n=0;n<600;n++){
   if(await Bun.file(h+"/release").exists())process.exit(0);
   await Bun.sleep(50);
 }
 process.exit(2);
}
if(argv[0]==="--version"){
 assert.deepEqual(argv,["--version"]);
 const version=(await Bun.file(h+"/version").text()).trim();
 if(version==="fail")process.exit(3);
 console.log(version+" (Claude Code)");
 process.exit(0);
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
if(mode==="slow")await Bun.sleep(3000);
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
# The client as enrolled, to put back after the steps that change the file, and the version
# the fixture reports for --version ("fail" makes that read end abnormally).
cp "$bin" "$root/pristine"
echo 2.1.353 >"$root/version"
fingerprint() { stat -Lf '%d-%i-%z-%m' "$bin"; }
pin=$(fingerprint)
printf '{"enabled":true,"pin":["%s","%s","2.1.353"]}\n' "$bin" "$pin" > "$state/ops.json"
account=abcdabcd-0000-4000-8000-00000000ffff
seed() {
  cat >"$root/.claude.json" <<JSON
{"oauthAccount":{"accountUuid":"$account"},"cachedUsageUtilization":{"accountUuid":"$account","fetchedAtMs":$(( ($(date +%s) - $1) * 1000 )),"utilization":{"limits":[{"kind":"weekly_all","percent":24,"scope_key":null,"resets_at":"$(date -u -v+1d +%FT%TZ)"}]}}}
JSON
}
# The usage wait Ops passes to a scheduled tick. Empty leaves the helper's own default.
usage_wait=""
run() {
  local code=0 label
  if [ "$1" = -e ]; then label="inline bun script"; else label="refresh-claude-usage.ts ${*:2}"; fi
  env -i HOME="$root" BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 PATH="$PATH" CAPACITY_OPS=1 ANTHROPIC_API_KEY=fixture-private ${usage_wait:+CAPACITY_REFRESH_USAGE_MS="$usage_wait"} bun --no-env-file "$@" >>"$root/out" 2>&1 || code=$?
  # A file, not a variable: a request runs inside a command substitution, and what a
  # subshell assigns never reaches the exit report.
  echo "$label (exit $code)" >"$root/last_call"
  return "$code"
}
act() { run "$tool" "$@"; }
# Ops reads its setting once, at its start: every tick names the client as first enrolled.
tick() { act --tick "$bin" "$pin" 2.1.353; }
# The command must be refused. A refusal that was accepted names the command.
refused() { if "$@"; then fail "accepted, expected a refusal: $*"; fi; }
ledger_is() { jq -e "$@" "$ledger" >/dev/null || fail "ledger is not: $*"; }
setting_is() { jq -e "$@" "$state/ops.json" >/dev/null || fail "Ops setting is not: $*"; }
record_is() { jq -e "$@" "$state/claude-client.json" >/dev/null || fail "client record is not: $*"; }
last_output_is() { tail -n 1 "$root/out" | jq -e "$1" >/dev/null || fail "last helper output is not: $1"; }
answer_is() { echo "$1" | jq -e "$2" >/dev/null || fail "request answered $1, expected: $2"; }
launches() { wc -l < "$root/launches" | tr -d ' '; }
expect_launches() {
  local counted
  counted=$(launches)
  test "$counted" = "$1" || fail "client launches: expected $1, counted $counted"
}
expect_count() {
  local counted
  counted=$(wc -l < "$root/calls" | tr -d ' ')
  test "$counted" = "$1" || fail "usage calls: expected $1, counted $counted"
}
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
step="a tick before the checks are enabled launches nothing"
tick
expect_count 0
ln -s "$root/calls" "$root/.claude/projects/private/sensitive.jsonl"
step="enable, then a tick inside the wait interval launches nothing"
act --enable
tick
expect_count 0
ledger_is '.gate=="wait" and (.attempts|length)==1'
touch "$root/.claude/projects/private/fixture-private.jsonl"
step="the capacity-claude-refresh tick from conductorLoops refreshes on activity"
# Ask for the refresh loop by name. How many other loops Ops registers is not this script's concern.
if ! run -e '
import "reflect-metadata";
import {conductorLoops} from "./src/commands/ops/conductor";
import {OPS_LOCAL_DAEMON_PORT} from "./src/commands/ops/local-daemon";
const loops=conductorLoops({port:OPS_LOCAL_DAEMON_PORT,statePath:null});
const refresh=loops.filter(x=>x.name==="capacity-claude-refresh");
if(refresh.length!==1){
  console.error("expected one capacity-claude-refresh loop, registered: "+(loops.map(x=>x.name).join(", ")||"none"));
  process.exit(2);
}
await refresh[0].tick({});
process.exit(0);' ;then
  if test -f "$root/mismatch";then fail "client USER differs from effective macOS login";fi
  fail "the capacity-claude-refresh tick from conductorLoops did not complete"
fi
expect_count 1
echo "PASS auth and usage receive effective login without API keys under stripped Ops environment"
step="real local Ops tick, disable, enable and status preserve the budget"
ledger_is '.gate=="activity" and .outcome=="refreshed"'
act --disable
tick
act --enable
tick
act --status
expect_count 1
ledger_is '(.attempts | length) == 2'
echo "PASS real local Ops tick, activity, fresh cache, restart, disable, preserved budget"
# Only the imported entry point accepts a lookup dependency. No CLI or env overrides.
expect_launches 2
for fault in spawn timeout nonzero invalidUTF8 control empty missingLF multiline whitespace oversized;do
  step="login lookup fault halts before any client launch: $fault"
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
});' "$fault" "$bin" "$pin";then fail "accepted login $fault";fi
  test "$(cat "$root/lookup")" = "$fault" || fail "the injected login lookup did not run for $fault"
  # Enabled but halted: every Ops tick now fails visibly and launches nothing.
  refused tick
  refused act --enable
  ledger_is '.halted=="auth" and (.attempts|length)==0 and .clientPid==null'
  expect_launches 2
done
echo "PASS login spawn failure, timeout, nonzero exit and malformed or oversized bytes halt across restart without auth or usage"
step="hourly heartbeat with two competing ticks"
reset_fixture slow
rm "$root/.claude/projects/private/fixture-private.jsonl"
tick &
pid=$!
for i in {1..200};do
  if [ "$(wc -l < "$root/calls")" -eq 2 ];then break;fi
  sleep .05
done
refused tick
wait "$pid" || fail "the first of two competing ticks failed"
expect_count 2
ledger_is '.gate=="heartbeat" and .outcome=="refreshed"'
step="rolling cap of 150 attempts"
reset_fixture normal
jq --argjson now "$(date +%s)000" '.attempts=[range(150)|$now-86400000+300000*(.+1)]' "$ledger" >"$root/new"
mv "$root/new" "$ledger"
tick
expect_count 2
ledger_is '.gate=="cap"'
echo 'PASS hourly heartbeat, competing processes, rolling cap'
# A fresh process after an interrupted command sees the durable reservation.
step="interrupted command, then explicit rearm"
jq '.gate="activity"|.halted="incomplete"' "$ledger" >"$root/new"
mv "$root/new" "$ledger"
act --disable
refused act --enable
tick
act --rearm
tick
ledger_is '.gate=="cap" and (.attempts|length)==150'
expect_count 2
step="interrupted command, then the next tick by itself"
jq '.halted="incomplete"|.failures=0' "$ledger" >"$root/new"
mv "$root/new" "$ledger"
tick
ledger_is '.halted==null and .gate=="cap" and .failures==1 and (.attempts|length)==150'
expect_count 2
echo "PASS interruption, explicit rearm and recovery by itself preserve 150 reservations"

# Kill only the disposable helper. The launched process stays alive while
# all later ticks and operator actions attempt to acquire its durable lease.
for mode in hold-auth hold-usage;do
 step="helper killed while its client is held: $mode"
 reset_fixture "$mode"
 env -i HOME="$root" BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 PATH="$PATH" CAPACITY_OPS=1 bun --no-env-file "$tool" --tick "$bin" "$pin" 2.1.353 >>"$root/out" 2>&1 &
 helper=$!
 for i in {1..200};do if test -s "$root/child";then break;fi;sleep .05;done
 test -s "$root/child" || fail "the fixture client never started"
 child=$(cat "$root/child")
 kill -0 "$child" || fail "the fixture client is not running"
 kill -KILL "$helper"
 wait "$helper" 2>/dev/null || true
 refused act --disable
 refused act --rearm
 refused act --enable
 tick || true
 act --status
 kill -0 "$child" || fail "the fixture client did not outlive its helper"
 ledger_is --argjson pid "$child" '.halted=="incomplete" and .clientPid==$pid and (.attempts|length)==1'
 touch "$root/release"
 for i in {1..200};do if ! kill -0 "$child" 2>/dev/null;then break;fi;sleep .05;done
 rm "$root/child" "$root/release"
 # The client is gone: the next tick goes on by itself, one failed check later.
 tick
 ledger_is '.halted==null and .clientPid==null and .failures==1 and .gate=="wait" and (.attempts|length)==1'
 act --disable
 act --rearm
 ledger_is '.halted==null and .clientPid==null and (.attempts|length)==1'
done
expect_count 3
echo "PASS killed helper during auth and usage, locked out until client exit, then recovered by itself"
step="account switch during authentication"
reset_fixture signout
refused tick
ledger_is '.halted=="account-changed"'
step="cache refreshed by another client during authentication"
reset_fixture manual
tick
ledger_is '.gate=="wait" and .halted==null'
expect_count 3
echo "PASS account switch and intervening cache refresh during authentication skipped usage"

step="usage call that leaves the cache unadvanced"
reset_fixture unchanged
tick
ledger_is '.outcome=="unchanged" and .failures==1'
for mode in logout model bad switch oversized;do
  step="client fault halts the checks: $mode"
  reset_fixture "$mode"
  refused tick
  act --disable
  refused act --enable
  ledger_is '.halted!=null and (.attempts|length)==1'
  tick
done
expect_count 8
# A usage command killed at the deadline without a byte of output is a failed check with the
# normal backoff. Only the third in a row halts. Both ticks wait the shortest time Ops may pass.
usage_wait=15000
step="first silent timeout is a failed check, not a halt"
reset_fixture hang
tick
ledger_is '.halted==null and .outcome=="unchanged" and .failures==1 and .timeouts==1 and (.attempts|length)==1'
expect_count 9
step="third silent timeout in a row halts the checks"
reset_fixture hang
jq '.failures=2 | .timeouts=2' "$ledger" >"$root/new"
mv "$root/new" "$ledger"
refused tick
usage_wait=""
act --disable
refused act --enable
ledger_is '.halted=="unexpected-command" and (.attempts|length)==1'
tick
expect_count 10
step="rearm after an auth halt"
reset_fixture logout
refused tick
ledger_is '.halted=="auth"'
echo normal > "$root/mode"
act --rearm
tick
ledger_is '.halted==null and .gate=="wait" and (.attempts|length)==1'
expect_count 10
echo "PASS rearm after auth halt preserves previous reservation and cadence"
step="Ops setting that names another file halts the checks"
reset_fixture normal
jq '.pin[1]="1-2-3-4"' "$state/ops.json" > "$root/new"
cp "$state/ops.json" "$root/old"
mv "$root/new" "$state/ops.json"
refused tick
ledger_is '.halted=="client-changed"'
mv "$root/old" "$state/ops.json"
refused act --enable
act --rearm
expect_count 10
echo "PASS unadvanced cache, lost auth, inference, malformed and oversized output, account switch, first and third silent timeout, changed setting"

# The file behind the enrolled path changes, as it does when Claude Code updates itself. The pass
# that sees the change only reads the new file's version. It never runs a usage command with it.
step="updated client with an accepted version is recorded without a usage call"
echo 2.1.400 >"$root/version"
echo '// updated' >> "$bin"
updated=$(fingerprint)
before=$(launches)
tick
expect_launches "$((before + 1))"
expect_count 10
ledger_is --arg p "$updated" '.halted==null and .pin[1]==$p and .pin[2]=="2.1.400" and (has("unsettled")|not)'
setting_is --arg p "$updated" '.pin[1]==$p and .pin[2]=="2.1.400"'
record_is '.supported and .version=="2.1.400" and .previousVersion=="2.1.353"'
step="the pass after an accepted update refreshes with the updated client"
tick
expect_count 11
ledger_is '.halted==null and .outcome=="refreshed" and (.attempts|length)==1'
step="updated client outside the accepted versions halts the checks by name"
echo 3.0.0 >"$root/version"
echo '// updated again' >> "$bin"
before=$(launches)
refused tick
expect_launches "$((before + 1))"
ledger_is '.halted=="unsupported-version" and .pin[2]=="2.1.400"'
record_is '(.supported|not) and .version=="3.0.0"'
act --status
last_output_is '.unsupported.version=="3.0.0"'
refused act --enable
step="rebind to an accepted client keeps the halt until rearm"
echo 2.1.401 >"$root/version"
echo '// accepted again' >> "$bin"
rebound=$(fingerprint)
act --rebind "$bin"
last_output_is '.result=="preview" and .client.to=="2.1.401" and .path=="same"'
ledger_is '.halted=="unsupported-version" and .pin[2]=="2.1.400"'
act --rebind "$bin" --execute
last_output_is '.result=="rebound" and .halted=="unsupported-version"'
ledger_is --arg p "$rebound" '.halted=="unsupported-version" and .pin[1]==$p and .pin[2]=="2.1.401"'
setting_is --arg p "$rebound" '.pin[1]==$p and .pin[2]=="2.1.401"'
act --rearm
tick
ledger_is '.halted==null and .gate=="wait" and (.attempts|length)==1'
expect_count 11
step="changed client whose version read fails is tried again, and the third pass in a row halts"
echo fail >"$root/version"
echo '// changed once more' >> "$bin"
before=$(launches)
tick
ledger_is '.halted==null and .unsettled==1'
tick
ledger_is '.halted==null and .unsettled==2'
refused tick
ledger_is '.halted=="client-changed" and .pin[2]=="2.1.401"'
expect_launches "$((before + 3))"
act --status
expect_count 11
step="helper output is redacted"
if grep -Eq "fixture-private|$account|$root" "$root/out";then fail "helper output carries the fixture account, path or provider text";fi
echo "PASS client update: accepted version recorded then used, unsupported version halted until rebind and rearm, third unsettled read halts, redaction"

# The blocks above deliberately modified the fixture client. Restore it and enroll its new pin.
step="rearm refuses a changed client pin"
cp "$root/pristine" "$root/restored"
chmod 700 "$root/restored"
mv "$root/restored" "$bin"
echo 2.1.353 >"$root/version"
pin=$(fingerprint)
printf '{"enabled":true,"pin":["%s","%s","2.1.353"]}\n' "$bin" "$pin" > "$state/ops.json"
# Rearm keeps the ledger's pin and refuses a different one; first prove that, then
# re-pin the disposable ledger as fixture setup (not an operator recovery path).
seed 4000
jq '.halted=null' "$ledger" >"$root/new";mv "$root/new" "$ledger"
if act --rearm;then fail "rearm adopted a different client pin";fi
last_output_is '.result=="binding-mismatch"'
jq --arg p "$pin" '.pin[1]=$p | .pin[2]="2.1.353"' "$ledger" >"$root/new";mv "$root/new" "$ledger"
echo "PASS rearm refuses a changed client pin"
# Explicit local request: same protected path, no CAPACITY_OPS, no caller-supplied identity.
request_raw() { env -i HOME="$root" BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 PATH="$PATH" ANTHROPIC_API_KEY=fixture-private bun --no-env-file "$tool" --request "$@"; }
# A request whose answer a step captures. The answer and the request's stderr also go to the
# helper output, and the command is recorded like every other helper call, so a request that
# exits non-zero is the one the exit report shows. No step here expects that exit.
request() {
  local code=0
  request_raw "$@" >"$root/answer" 2>>"$root/out" || code=$?
  cat "$root/answer" >>"$root/out"
  echo "refresh-claude-usage.ts --request${*:+ $*} (exit $code)" >"$root/last_call"
  if [ "$code" -ne 0 ]; then echo "FAIL request exited $code, answered: $(cat "$root/answer")" >&2; fi
  cat "$root/answer"
  return "$code"
}
step="explicit request refreshes once"
reset_fixture normal
before=$(launches)
first=$(request)
answer_is "$first" '.result=="refreshed" and (.attempts24h==1)'
expect_launches "$((before + 2))"
ledger_is '.gate=="none" and .halted==null and (.attempts|length)==1'
# Fresh evidence is reused and the repeated request neither launches nor edits the ledger.
step="repeated request reuses fresh evidence"
cp "$ledger" "$root/ledger-before"
second=$(request)
answer_is "$second" '.result=="current" and (.earliestAt|type=="number")'
expect_launches "$((before + 2))"
cmp "$ledger" "$root/ledger-before" || fail "a repeated request edited the ledger"
# Arguments, caller identity and an extra pin are rejected before any launch.
step="request with a caller-supplied argument is rejected"
if request_raw "$bin" >/dev/null 2>&1; then fail "request accepted a caller-supplied client"; fi
expect_launches "$((before + 2))"
# A disabled ledger refuses truthfully and never launches.
step="request against a disabled ledger"
act --disable
disabled=$(request)
answer_is "$disabled" '.result=="disabled"'
expect_launches "$((before + 2))"
act --enable
# Outputs carry no account, path or provider text.
if printf '%s\n%s\n%s' "$first" "$second" "$disabled" | grep -Eq "fixture-private|$account|$root";then fail "request output carries the fixture account, path or provider text";fi
# Backoff and the daily cap are enforced for requests as for ticks.
step="request honours backoff"
reset_fixture unchanged
jq '.failures=1 | .attempts=[(now*1000|floor)-360000]' "$ledger" >"$root/new"
mv "$root/new" "$ledger"
waiting=$(request)
answer_is "$waiting" '.result=="waiting" and .reason=="backoff" and (.earliestAt|type=="number")'
step="request honours the daily cap"
reset_fixture normal
jq --argjson now "$(date +%s)000" '.attempts=[range(150)|$now-86400000+300000*(.+1)]' "$ledger" >"$root/new"
mv "$root/new" "$ledger"
capped=$(request)
answer_is "$capped" '.result=="waiting" and .reason=="cap"'
# Request waits while a client is in flight: it returns guidance and never spawns another.
step="request while a client is in flight"
reset_fixture hold-usage
rm -f "$root/child" "$root/release"
before=$(launches)
# Once released, the held client exits without an answer. What the held request prints
# about that goes with the helper output, so a passing run shows only PASS lines.
request_raw >"$root/held" 2>>"$root/out" &
holder=$!
for i in {1..200};do if test -s "$root/child";then break;fi;sleep .05;done
test -s "$root/child" || fail "the fixture client never started"
child=$(cat "$root/child")
kill -0 "$child" || fail "the fixture client is not running"
busy=$(request)
answer_is "$busy" '.result=="in-flight" and (.guidance|test("capacity assess"))'
expect_launches "$((before + 2))"
touch "$root/release"
wait "$holder" || true
rm -f "$root/child" "$root/release"
echo "PASS explicit request refreshes, reuses fresh evidence, honours disable, backoff, cap and in-flight lock"

# A request's answer describes THIS request. It never repeats the ledger's earlier gate or
# outcome, and "current" means evidence inside the 90 second horizon, not a recent attempt.
step="request answer describes this request"
rm -f "$root/child" "$root/release"
reset_fixture normal
refreshed=$(request)
answer_is "$refreshed" '.result=="refreshed" and .outcome=="refreshed" and (.earliestAt|type=="number")'
fresh=$(request)
answer_is "$fresh" '.result=="current" and .reason=="fresh-evidence" and (.earliestAt|type=="number") and (has("gate")|not) and (has("outcome")|not)'
# Cache 150 seconds old, no attempts: inside the five minute interval but past the horizon.
step="request with a cache past the 90 second horizon waits"
reset_fixture normal 150
launched=$(launches)
stale=$(request)
answer_is "$stale" '.result=="waiting" and .reason=="interval" and (.earliestAt|type=="number") and (has("gate")|not) and (has("outcome")|not)'
expect_launches "$launched"
# An unchanged attempt against an old cache: the follow-up waits, it does not call it current.
step="request after an unchanged attempt waits"
reset_fixture unchanged
unchanged=$(request)
answer_is "$unchanged" '.result=="unchanged" and (.earliestAt|type=="number")'
followup=$(request)
answer_is "$followup" '.result=="waiting" and .reason=="interval" and (.earliestAt|type=="number") and (has("outcome")|not)'
# Another client refreshed during sign-in preflight: current, with the next eligible time.
step="request when another client refreshed during sign-in"
reset_fixture manual
preflight=$(request)
answer_is "$preflight" '.result=="current" and .reason=="fresh-evidence" and (.earliestAt|type=="number")'
if printf '%s\n%s\n%s\n%s\n%s' "$refreshed" "$fresh" "$stale" "$unchanged" "$followup" | grep -Eq "fixture-private|$account|$root";then fail "request output carries the fixture account, path or provider text";fi
echo "PASS request reports fresh evidence, interval waits and retry times truthfully"
