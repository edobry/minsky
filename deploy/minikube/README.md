# Local Minikube rehearsal

Use only synthetic data on a new private profile. Leave the tray and native services in place.
The renderer accepts only `--mode staging --loop package-lifecycle`. It prints a Kubernetes
List without reading a cluster, fetching images or switching owners. **No production cutover.**
Do not supply real credentials, subscription grants, a public tunnel or host mounts.

## Preflight and render

Use a fresh Bash shell in `deploy/minikube` with Bun, Git, jq, Docker, Minikube and kubectl.
Both profile and namespace must be explicit DNS labels starting with `minsky-`. The name
`minsky-handoff` is reserved in both positions for the [inactive handoff](HANDOFF.md).
Images
must have distinct local aliases and explicit lowercase tags other than latest. The profile
label records intent. Only the operator can ensure kubectl targets the right cluster.

Build Ops and Reviewer from the same revision as the chart. Older images lack the HTTP
probe routes and will fail the new checks. For rollback, restore each saved pod template
with its matching image. Check the implementations and tests before building. These
source checks detect missing switches but cannot prove behavior.

```bash
set -euo pipefail
umask 077
labdir=$(mktemp -d)
echo "Private run directory $labdir"
rev=$(git rev-parse HEAD)
echo "$rev"
git -C ../.. grep -q '"/ready"' "$rev" -- services/reviewer/src/server.ts
git -C ../.. grep -q '"/minsky-reviewer/live"' "$rev" -- services/reviewer/src/server.ts
git -C ../.. grep -q '"/minsky-ops/ready"' "$rev" -- src/commands/ops/pod-probes.ts
git -C ../.. grep -q '"/minsky-ops/live"' "$rev" -- src/commands/ops/pod-probes.ts
git -C ../.. grep -qw REVIEWER_STOP_LIMIT_SECONDS "$rev" -- services/reviewer/src ':!*.test.ts'
git -C ../.. grep -qw OPS_DRAIN_TIMEOUT_MS "$rev" -- src/commands/ops ':!*.test.ts'
git -C ../.. grep -qw OPS_EXCLUSIVE_STATE "$rev" -- src/commands/ops ':!*.test.ts'
bun install --frozen-lockfile --ignore-scripts
bun run test
bun run typecheck
render() {
  bun render.ts --profile minsky-lab --namespace minsky-lab --mode staging \
    --loop package-lifecycle --reviewer-image docker.io/library/lab-reviewer:mt5558 \
    --ops-image docker.io/library/lab-ops:mt5558 \
    --db-image docker.io/library/lab-pg:mt5558
}
render > "$labdir/list.json"
render | cmp - "$labdir/list.json"
jq -e '.kind=="List" and (.items | length)==13 and all(.items[]; if .kind=="Namespace" then
  .metadata.name=="minsky-lab" and .metadata.labels["minsky.dev/profile"]=="minsky-lab"
  else .metadata.namespace=="minsky-lab" end)' "$labdir/list.json"
```

Inspect the List. Require tokenless workloads, private storage, pull policy Never and no
host access. Only Reviewer and DB have ClusterIP Services. The policies deny ingress and
egress except for application connections to the DB on TCP 5432. DNS is intentionally blocked.

## Isolate the lab and load local images

For this full staging run, use a dedicated local Docker engine. Coordinate exclusive access through teardown. On the
shared evaluation host acquire `architecture-probes.lock` then `hard51-tools.lock` under
`~/.local/share/minsky-eval-runs` before builds or downloads. Release the tools lock after
loading, the profile lock after cleanup. Never break another operator's lock. Inspect existing
profiles, contexts, ports, nodes and image aliases before changing homes. Abort on any conflict
or uncertain ownership. A separate kubeconfig does not isolate shared driver resources.

```bash
export MINIKUBE_HOME="$labdir/home" KUBECONFIG="$labdir/config"
mkdir "$MINIKUBE_HOME"
touch "$KUBECONFIG"
minikube start --profile minsky-lab --driver=docker --cni=calico --disable-driver-mounts \
  --cpus=2 --memory=4096mb --kubernetes-version=v1.35.0 --keep-context
k() { kubectl --kubeconfig="$labdir/config" --context=minsky-lab "$@"; }
lab() { k --namespace=minsky-lab "$@"; }
k get nodes -o wide
k get storageclass standard
k -n kube-system rollout status daemonset/calico-node --timeout=180s
k -n kube-system rollout status deployment/calico-kube-controllers --timeout=180s
```

Match the node and API endpoint to this new profile. Require Ready, enforcing Calico and
local, SQLite-lock-capable dynamic storage. Export tracked files only. A cached build once
retained mode 0700 on source directories. Use umask 022 inside the private export and a
fresh build so UID 10001 can read code without privilege escalation.

```bash
mkdir "$labdir/src"
(umask 022
 git -C ../.. archive "$rev" | tar -x -C "$labdir/src"
 cd "$labdir/src"
 docker build --no-cache -f services/reviewer/Dockerfile -t docker.io/library/lab-reviewer:mt5558 .
 docker build --no-cache -f Dockerfile -t docker.io/library/lab-ops:mt5558 .)
docker pull pgvector/pgvector:pg17
docker tag pgvector/pgvector:pg17 docker.io/library/lab-pg:mt5558
for role in pg reviewer ops; do
  image="docker.io/library/lab-$role:mt5558"
  minikube image load --profile minsky-lab "$image"
  expected=$(docker image inspect "$image" --format '{{.Id}}')
  actual=$(minikube ssh --profile minsky-lab -- "sudo crictl inspecti $image" | jq -er '.status.id')
  test "$expected" = "$actual"
  printf '%s\n' "$expected" > "$labdir/$role.id"
  if [ "$role" != pg ]; then
    alias="docker.io/library/lab-$role:baseline"
    docker tag "$expected" "$alias"
    minikube image load --profile minsky-lab "$alias"
    retained=$(minikube ssh --profile minsky-lab -- "sudo crictl inspecti $alias" | jq -er '.status.id')
    test "$retained" = "$expected"
  fi
done
```

## Create once, in order

Never apply the whole List over a running fixture. Doing so can start a stopped owner.
Use create so an existing namespace fails closed. Record its UID.

```bash
stage() {
  jq -e --arg kind "$1" --arg name "${2:-}" '.items |= map(select(.kind==$kind and
    ($name=="" or .metadata.name==$name))) | select(.items|length>0)' "$labdir/list.json" |
    lab create -f -
}
stage Namespace minsky-lab
labuid=$(k get namespace minsky-lab -o jsonpath='{.metadata.uid}')
echo "$labuid" | tee "$labdir/namespace.uid"
stage NetworkPolicy
stage ServiceAccount lab
stage Service reviewer
stage Service db
stage PersistentVolumeClaim
```

Provide three external Secrets. Generate disposable values in memory and pipe them directly
to the private API with tracing off. The two apps use the numerical DB Service address.
Only named keys are consumed. Keep the subscription directory empty of real grants.

```bash
set +x
addr=$(lab get service db -o jsonpath='{.spec.clusterIP}')
DB_IP="$addr" bun -e '
const ip=process.env.DB_IP;
if(!ip || !/^([0-9]{1,3}\.){3}[0-9]{1,3}$/.test(ip)) throw Error("Expected IPv4 DB service");
const password=crypto.randomUUID();
const url="postgres://trial:"+password+"@"+ip+"/postgres?sslmode=disable";
const secret=(name,stringData)=>({apiVersion:"v1",kind:"Secret",metadata:{name},stringData});
const shared={MINSKY_PERSISTENCE_POSTGRES_URL:url};
const items=[
  secret("db-env",{POSTGRES_USER:"trial",POSTGRES_DB:"postgres",POSTGRES_PASSWORD:password}),
  secret("ops-env",shared),
  secret("reviewer-env",{...shared,MINSKY_REVIEWER_APP_ID:"1",MINSKY_REVIEWER_INSTALLATION_ID:"1",
    MINSKY_REVIEWER_PRIVATE_KEY:"synthetic-unusable",MINSKY_REVIEWER_WEBHOOK_SECRET:crypto.randomUUID(),
    REVIEWER_RETRIGGER_TOKEN:crypto.randomUUID(),TELEGRAM_BOT_TOKEN:"synthetic-unusable",TELEGRAM_CHAT_ID:"1"})
];
await Bun.write(Bun.stdout,JSON.stringify({apiVersion:"v1",kind:"List",items}));
' | lab create -f -
stage Deployment db
lab rollout status deployment/db --timeout=180s
lab exec -i deployment/db -- psql -X -v ON_ERROR_STOP=1 <<'SQL'
BEGIN;
CREATE EXTENSION IF NOT EXISTS vector;
CREATE TABLE tasks (id text PRIMARY KEY, kind text, status text, claimed_by text, claimed_at timestamptz);
CREATE TABLE work_package_members (package_task_id text, member_task_id text);
INSERT INTO tasks (id,kind,status) VALUES ('lab-pkg','work-package','READY'),('lab-member','task','DONE');
INSERT INTO work_package_members VALUES ('lab-pkg','lab-member');
COMMIT;
SQL
```

Before starting apps, check both sides of the DB policy using short-lived pods with
the Reviewer security settings and no secrets or PVCs. Abort if the excluded label
connects, the allowed label fails, or the probe itself fails. Never probe real endpoints.

```bash
for label in blocked reviewer; do
  jq --arg app "$label" '
    .items[] | select(.kind=="Deployment" and .metadata.name=="reviewer")
    | {apiVersion:"v1",kind:"Pod",metadata:{name:"check",labels:{app:$app}},spec:.spec.template.spec}
    | .spec.restartPolicy="Never" | .spec.terminationGracePeriodSeconds=2
    | del(.spec.volumes)
    | .spec.containers[0] |= (
        del(.env,.volumeMounts,.startupProbe,.readinessProbe,.livenessProbe,.ports)
        | .command=["bun","-e","await Bun.sleep(90000)"])
  ' "$labdir/list.json" | lab create -f -
  lab wait --for=condition=Ready pod/check --timeout=60s
  result=$(lab exec check -- bun -e '
    const outcome=await Promise.race([
      Bun.connect({hostname:Bun.argv.at(-1),port:5432,socket:{data(){}}}).then(()=>"connected",()=>"failed"),
      Bun.sleep(3000).then(()=>"timeout")
    ]);
    console.log(outcome);
    process.exit(0);
  ' "$addr")
  lab delete pod check --wait=true
  if [ "$label" = reviewer ]; then test "$result" = connected; else test "$result" = timeout; fi
done

stage Deployment reviewer
stage Deployment ops
lab rollout status deployment/reviewer --timeout=360s
lab rollout status deployment/ops --timeout=240s
lab get pods,pvc
lab exec deployment/ops -- bun -e 'console.log(await (await fetch("http://127.0.0.1:48767/health")).json())'
```

## What the probes check

At startup, each app runs a loopback check until the JSON identifies the expected service.
After that the kubelet [sends HTTP requests](https://kubernetes.io/docs/concepts/workloads/pods/probes/)
to the pod IP. Readiness runs every five seconds and liveness every twenty. An HTTP probe
uses the status code, so the application must make the decision before it replies.

- Ops binds only two status routes to the pod IP. `/minsky-ops/ready` checks that the two
  expected jobs are scheduled in their intended modes and package lifecycle runs every
  15 minutes. A mismatch returns 503. `/minsky-ops/live` stays up during a schedule mismatch.
  Both fail if required state becomes unreadable. The detailed `/health` response stays on
  loopback. There is no Ops Service or additional network permission.
- Reviewer returns 503 from `/ready` when it closes admission during shutdown. Its
  `/minsky-reviewer/live` route stays up while it drains work.
- Postgres has no native HTTP route. The lab keeps `pg_isready`. The migration chart
  uses SQL to verify a primary, TLS, Postgres 17, the vector extension and valid
  access rules. A TCP connection alone cannot check these conditions.

## Verify identity, restart and rollback

Send a deliberately invalid ping then a signed ping from inside the Reviewer container.
No key leaves the pod. Require 401 then 200. A ping exercises webhook verification only.

```bash
check_reviewer() {
  lab exec deployment/reviewer -- bun -e '
const base="http://127.0.0.1:3000";
for(const path of ["/health","/ready"]){
  const r=await fetch(base+path);
  if(r.status!==200 || (await r.json()).service!=="minsky-reviewer") throw Error(path);
}
const body=JSON.stringify({zen:"synthetic"});
const sig=new Bun.CryptoHasher("sha256",process.env.MINSKY_REVIEWER_WEBHOOK_SECRET).update(body).digest("hex");
for(const [key,status] of [["0".repeat(64),401],[sig,200]]){
  const r=await fetch(base+"/webhook",{method:"POST",body,headers:{
    "X-Hub-Signature-256":"sha256="+key,"X-GitHub-Event":"ping",
    "X-GitHub-Delivery":crypto.randomUUID(),"Content-Type":"application/json"}});
  if(r.status!==status) throw Error("Unexpected ping response "+r.status);
  console.log("ping",r.status);
}'
}
check_reviewer
```

- Reviewer uses OpenAI subscription auth only, author routing off and XDG_CONFIG_HOME=/state.
  Confirm /ready returns 503 while draining and /health still identifies the service.
  For optional local inspection use `lab port-forward --address 127.0.0.1 service/reviewer 13000:3000`
  on a free port. Stop the tunnel and reopen after replacement.
- Ops must report minsky-ops and host minsky-ops-daemon. Two jobs are enabled and scheduled:
  package-lifecycle, dry-run at 900000 ms, and table-writes, live, once a day. The latter only
  keeps a reading on its first run, and later files a task for what it finds. Confirm a planned closure in logs and
  unchanged READY/DONE rows with `lab exec deployment/db -- psql -X -c 'SELECT id,status FROM tasks'`.
  HTTP success alone can hide tick failures. No hosted timer or Conductor enrollment.
- Ops uses `--local-daemon --state-file /state/ops/loops.json`, distinct from the default
  ops-loops.json. Every contender needs `OPS_EXCLUSIVE_STATE=true`, UID 10001 and
  the same writable ops-state PVC mounted at /state. The volume root can be world-writable.
  Require the app to create /state/ops as UID 10001 without world write access. Check
  /state/ops/loops.json.owner.sqlite beside the state file. Never delete or replace that
  lock file. No privileged init. Moving an old schedule requires a verified offline state
  transfer with all writers stopped before switching paths. Never reset a live schedule.
  Never mount a file via subPath. A second writer must fail startup. One replica,
  Recreate and RWO alone cannot fence stale writers. Quiesce all legacy writers before
  enabling this protocol or reverting. PID reuse previously stranded interrupted work.
- Restart one idle Deployment at a time with `lab rollout restart deployment/ops` and
  `lab rollout status deployment/ops --timeout=240s`. Repeat for Reviewer with 360s.
  Only an idle one is that fast. One that still finishes reviews may take 2100 s.
  Check unchanged claim UIDs, the Reviewer state directory and Ops lastStartedAt/dueAt
  after replacement soon after a successful tick. Do not shorten the 15-minute interval.
  The scheduler permits up to one minute of lead. A 20-second trial ran again at boot.
- Application deadlines are 90000 ms for Ops and 2080 s for Reviewer, inside 120 s and
  2100 s pod grace. Keep cleanup margin when tuning. Check clean and interrupted outcomes
  separately. Grace cannot establish safe retries or exactly-once effects.

After both apps pass these checks, record their admitted Deployment specs once, before
trying a change. Confirm the running image IDs still match the recorded IDs and keep
the private directory intact. Do not overwrite this baseline during later trials.

```bash
save_baseline() {
  local app=$1
  (set -o noclobber
   lab get "deployment/$app" -o json |
     jq -e --arg app "$app" '
       select(.metadata.uid and .spec.replicas==1 and .status.readyReplicas==1 and
         (.spec.template.spec.containers | length)==1 and
         .spec.template.spec.containers[0].name==$app and
         .spec.template.spec.containers[0].image==("docker.io/library/lab-"+$app+":mt5558"))
       | {uid:.metadata.uid,spec:.spec}
     ' > "$labdir/$app.baseline.json")
}
save_baseline reviewer
save_baseline ops
```

## Stop, restore and dispose

Stop any forwards. Keep the private shell, profile, image records and namespace UID.
After an error, Bash may have exited. Re-establish the original **private** environment
and functions using the recorded directory and `labuid=$(cat "$labdir/namespace.uid")`
before cleanup. Keep `set -euo pipefail` enabled. Do not rerun setup
or infer ownership from the name alone. Never fall back to the default context.

```bash
verify_lab() {
  test -n "$labuid" && test "$KUBECONFIG" = "$labdir/config" &&
    test "$MINIKUBE_HOME" = "$labdir/home" &&
    test "$(k get namespace minsky-lab -o jsonpath='{.metadata.uid}')" = "$labuid"
}
stop_apps() {
  verify_lab || return 1
  local app found remaining failed=0
  for app in ops reviewer; do
    if found=$(lab get "deployment/$app" --ignore-not-found -o name); then
      if [ -n "$found" ]; then
        lab scale "$found" --replicas=0 || failed=1
      fi
    else
      failed=1
    fi
  done
  remaining=$(lab get pods -l 'app in (ops,reviewer)' -o name) || return 1
  if [ -n "$remaining" ]; then
    lab wait --for=delete pod -l 'app in (ops,reviewer)' --timeout=2200s || failed=1
  fi
  remaining=$(lab get pods -l 'app in (ops,reviewer)' -o name) || return 1
  test -z "$remaining" && test "$failed" = 0 || return 1
  lab get deployments -l 'app in (ops,reviewer)' -o json |
    jq -e 'all(.items[]; .spec.replicas==0)'
}
stop_apps || exit 1
```

This also handles a missing Deployment during partial setup. Stop on uncertainty.
Preserve claims and sanitized evidence. Restore only after this baseline passed the
checks above and a **later** change failed. With no verified compatible baseline, leave
both apps stopped. Never revert to a nonparticipating writer. A missing Deployment needs
a fresh rehearsal. Do not recreate it over uncertain state. Confirm the claims, policies,
synthetic Secrets and DB are still the verified ones. If any changed, stop and start a
fresh rehearsal. Restore the complete saved spec with the retained image and replicas
at zero. Verify the admitted result and guard scale-up against concurrent changes.
Keep `check_reviewer` defined from the identity step. A failed identity, readiness or
signature check stops both apps before Ops can restart.

```bash
restore_app() {
  local app=$1 alias expected actual version patch
  case "$app" in reviewer|ops) ;; *) return 1 ;; esac
  verify_lab || return 1
  alias="docker.io/library/lab-$app:baseline"
  expected=$(cat "$labdir/$app.id") || return 1
  actual=$(minikube ssh --profile minsky-lab -- "sudo crictl inspecti $alias" |
    jq -er '.status.id') || return 1
  test -n "$expected" && test "$actual" = "$expected" || return 1
  patch="$labdir/$app.restore.json"
  jq -e --arg image "$alias" '
    select(.uid and .spec.replicas==1) |
    [{op:"test",path:"/metadata/uid",value:.uid},
     {op:"test",path:"/spec/replicas",value:0},
     {op:"replace",path:"/spec",value:(.spec | .replicas=0 |
       .template.spec.containers[0].image=$image)}]
  ' "$labdir/$app.baseline.json" > "$patch" || return 1
  lab patch "deployment/$app" --type=json --patch-file "$patch" || return 1
  version=$(lab get "deployment/$app" -o json |
    jq -er --slurpfile saved "$patch" '
      select(.metadata.uid==$saved[0][0].value and .spec==$saved[0][2].value)
      | .metadata.resourceVersion') || return 1
  test -n "$version" || return 1
  lab scale "deployment/$app" --resource-version="$version" --current-replicas=0 --replicas=1 || return 1
  lab rollout status "deployment/$app" --timeout=360s
}
restore_app reviewer || { stop_apps; exit 1; }
check_reviewer || { stop_apps; exit 1; }
restore_app ops || { stop_apps; exit 1; }
```

Repeat the health, state and shadow checks. For disposal only, run `stop_apps` again
and confirm cluster ownership. `k delete namespace minsky-lab --wait=true` destroys all
three claims. Then use `minikube delete --profile minsky-lab` in the original private
environment. Confirm removal, remove only the recorded run directory and owned tags
(including baseline aliases) after verifying IDs, exit the shell and release the lock.
Durable tray opt-out, wake recovery and real delivery remain unverified.

## Parallel private probes

For a small synthetic check on the shared Mac, use the opt-in runner from `evals/`.
It creates a fresh profile, private home, kubeconfig and namespace, waits for a ready
node and removes only its own profile. Existing full rehearsals above, image builds,
alias changes, fixed ports, destructive recovery and engine maintenance remain exclusive.

```bash
uv run --locked python -m agent.minikube_lab
uv run --locked python -m agent.minikube_lab --execute
```

For a longer check, use this Python context from the same environment. Keep every
operation within the block. Use the returned client, generated namespace and only
synthetic data. No host mounts, cluster-wide changes, background processes or external
forwards. The context is a cooperative reservation, not a sandbox.

```python
from agent.minikube_lab import isolated

with isolated() as (name, kubectl):
    print(kubectl("get", "pods", "--namespace", name, "-o", "name"))
```

Each participant holds the existing architecture lock shared until cleanup and takes
the tools lock exclusively while creating its profile. Launch the second after the
first prints `ready`. A busy lock refuses immediately. Exclusive legacy jobs still
exclude both labs. Use the same Mac account, default capacity ledger, local
`desktop-linux` context and cached Minikube v0.0.51 base image. The runner checks
all published ports for IPv4 loopback and matches the API port to its private config.

At most two nodes run with two CPUs and 4096 MiB each. The Docker capacity ledger
also counts existing workloads. Admission conservatively reserves memory even when
an earlier node is already in the Docker sample. For two small profiles allow 4 GiB
of disk each above 20 GiB free in the VM and 42 GiB on the host. These are preflight
estimates based on the local PG rehearsal, not disk quotas. Keep larger or unbounded
work exclusive. A partial start or identity mismatch leaves evidence under
`~/.local/share/minsky-eval-runs/minsky-pair-*` and blocks further shared admission.
After obtaining exclusive access, reconcile the recorded profile, Docker container,
network, volume and private config before targeted cleanup. Never break a peer's lock.
