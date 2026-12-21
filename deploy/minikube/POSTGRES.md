# Disposable PostgreSQL 17 and pgvector rehearsal

Only the runtime owner runs this exercise. Use a new, isolated Minikube profile
and synthetic rows, passwords and CA. Leave staging, handoff, host configuration
and installed services untouched. The renderer has no cluster access. Its profile
argument cannot authenticate a context.

## Render offline

From deploy/minikube with Bun and jq, in a fresh Bash shell:

```bash
set -euo pipefail
umask 077
lab=minsky-pg-lab
dir=$(mktemp -d)
bun install --frozen-lockfile
for claim in primary restore rollback; do
  bun postgres.ts --profile "$lab" --namespace "$lab" --mode rehearsal \
    --db-image docker.io/library/lab-pg:mt5596 --claim "$claim" >"$dir/$claim.json"
done
(cd "$dir" && shasum -a 256 *.json)
```

## Private fixture

Use a dedicated kubeconfig for this run. Verify the context, API address and
CA against the newly created profile independently before issuing any writes.
Stop on a mismatch, existing namespace, shared access, or uncertain ownership.
Require cluster.local, enforcing Cilium with DNS proxy and kube-dns, standard
RWO storage, and a trusted local pgvector/pgvector PG17 image tagged as above.
Record its immutable ID and check postgres UID/GID 999 and the standard entrypoint.
No image pulls occur in the pod.

In the private directory create two independent random single-line password files
admin and client (no trailing newline), a fresh server key tls.key and certificate
tls.crt with DNS SANs postgres.minsky-pg-lab.svc.cluster.local and localhost,
and the issuing ca.crt. Keep private material out of logs and source control.
Use the same fixture Secrets for all three claims.

```bash
labctl() { kubectl --context "$lab" --namespace "$lab" "$@"; }
create_kind() {
  jq -e --arg kind "$2" '.items |= map(select(.kind == $kind)) | select(.items | length > 0)' "$dir/$1.json" |
    labctl create -f -
}
create_kind primary Namespace
for kind in NetworkPolicy CiliumNetworkPolicy ServiceAccount ConfigMap Service; do
  create_kind primary "$kind"
done
test -s "$dir/admin" && test -s "$dir/client" || exit 1
labctl create secret tls db-tls --cert="$dir/tls.crt" --key="$dir/tls.key"
labctl create secret generic db-env --from-file=POSTGRES_PASSWORD="$dir/admin" \
  --from-file=CLIENT_PASSWORD="$dir/client"
start_disk() {
  create_kind "$1" PersistentVolumeClaim
  create_kind "$1" StatefulSet
  labctl --request-timeout=50s wait --for=create pod/postgres-0 --timeout=40s
  labctl --request-timeout=130s wait --for=condition=Ready pod/postgres-0 --timeout=120s
  labctl get pvc "pg-$1" -o custom-columns=UID:.metadata.uid,PV:.spec.volumeName
}
start_disk primary
```

With OnDelete, wait for the pod itself. After replacement, verify the old UID
is gone before waiting for readiness.

Check policy enforcement before introducing probes. Inspect the actual key mode
(root:999 0640), writable data child owned by 999, mounted claim and server version.
If initialization fails, stop and investigate. Init SQL runs only on a fresh disk.
Readiness checks bootstrap over the peer-authenticated admin socket. Independently
verify the network path below.

## Client proof

Run disposable probes with app=reviewer and app=ops separately in this namespace,
ndots=1, no API token, only the client password and trusted CA. Use both application
drivers against postgres.minsky-pg-lab.svc.cluster.local port 5432, trialdb, trial,
verify-full. Confirm current_user, current_database(), pg_stat_ssl for the current
backend and a vector query. Require failures with wrong CA, wrong SAN, plaintext,
wrong database and wrong password. Check denial from a different app and namespace
against the Service IP, and denial of unrelated DNS and ports. Record Cilium
verdicts to distinguish a policy drop from a server refusal. Only trusted operators
may create or relabel pods. Endpoint rules also permit direct database pod IP
traffic on 5432. TLS name verification remains necessary.

For a temporary Mac check, choose an unused high port and run
`labctl port-forward --address 127.0.0.1 service/postgres "$port:5432"`.
In a separate clean shell use libpq with PGHOST=localhost, PGHOSTADDR=127.0.0.1,
PGPORT set to that port, PGDATABASE=trialdb, PGUSER=trial, PGSSLMODE=verify-full,
PGSSLROOTCERT pointing to ca.crt and a private 0600 PGPASSFILE for localhost.
Use one fresh forward per check. Verify identity and SSL with a query. A stale
listener survived pod replacement in rehearsal, and one client disconnect
terminated another session sharing a forward. Close each forward and verify
the listener is gone.
API forwarding depends on RBAC, can bypass pod policy and breaks on replacement.
Host clients need their own tested route, trust and reconnection behavior.

## Persistence and recovery

As trial create a public table with an identity sequence and vector column.
Insert distinct synthetic rows and record ordered contents, sequence and nearest
neighbor. Stop clients and forwards, confirm no client sessions remain. Replace
postgres-0 gracefully, wait for a new ready pod UID and verify the same PVC UID,
PV and query results. Keep all writers stopped during each dump and transition.
Require a fresh target with matching roles, schema grants and vector version.
Before restoring, confirm the fixture table is absent and check the dump hash.

```bash
save_fixture() {
  labctl exec postgres-0 -- pg_dump -U postgres -d trialdb -Fc -n public >"$dir/$1.dump"
  labctl exec -i postgres-0 -- pg_restore --list <"$dir/$1.dump" >"$dir/$1.list"
  shasum -a 256 "$dir/$1.dump"
}
switch_disk() {
  labctl scale statefulset/postgres --current-replicas=1 --replicas=0
  labctl wait --for=delete pod/postgres-0 --timeout=180s
  labctl delete statefulset postgres --wait=true
  start_disk "$1"
  labctl exec -i postgres-0 -- pg_restore -n public -U postgres -d trialdb \
    --single-transaction --exit-on-error <"$dir/$2.dump"
}
save_fixture before
switch_disk restore before
```

Keep the public filter on both dump and restore. The archive includes
`CREATE SCHEMA public`, which fails on an initialized target without the restore
filter. Restoring objects within public relies on bootstrap for the schema,
its permissions and pgvector. Schema comments and grants are outside the filter.

Verify a distinct PVC and PV, original rows, vector result, sequence, HNSW index
if created, trial table ownership and CREATE and USAGE on public.
As trial insert a new row using the next identity. Record the new
baseline, quiesce again and repeat the session check before continuing.

```bash
save_fixture after
switch_disk rollback after
```

Require a third distinct claim and PV, both generations of rows and a successful
next insert. Returning to the original disk alone loses later writes. Keep old
claims detached. Never force-delete an uncertain writer. RWO alone cannot fence
two processes on one node. This public-schema exercise assumes matching roles
and extension on every disk and excludes global objects and other schemas.

Record redacted results and hashes outside the profile. After confirming ownership
again, close probes and forwards, stop the writer gracefully and remove only this
disposable namespace and profile. Verify PVC/PV and listener cleanup and securely
discard temporary files. Profile loss can destroy every local volume. Production
migration, durable backups, host routing and activation remain separate decisions.
