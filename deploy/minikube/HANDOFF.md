# Inactive local handoff

This target is for the runtime supervisor. It creates no running application, credentials,
database, login Job, forward or public listener. Keep native ownership. Never render the
[synthetic lab](README.md) into this profile, apply either List over active resources,
or infer permission to activate from a successful render.

## Offline rehearsal

From this directory use Bun 1.5.0, jq and a private output directory. This example has
no reachable DB or deployable images. The profile and namespace are both reserved.
The CLI accepts no replica, secret, URL, fallback or owner arguments.

```bash
set -euo pipefail
umask 077
out=$(mktemp -d)
bun install --frozen-lockfile --ignore-scripts
bun run typecheck
bun run test
render_inactive() {
  bun handoff.ts --mode inactive --profile minsky-handoff --namespace minsky-handoff \
    --egress "$1" --db-host db.example.test --db-port 6543 --db-tls verify-full \
    --ops-image ops:fixture --reviewer-image reviewer:fixture
}
render_inactive cilium >"$out/list.json"
render_inactive cilium | cmp - "$out/list.json"
shasum -a 256 "$out/list.json"
jq -e '
  (.items|length)==10 and
  ([.items[] | select(.kind=="Deployment")] |
    length==2 and all(.[]; .spec.replicas==0 and .spec.strategy.type=="Recreate")) and
  ([.items[] | select(.kind=="CiliumNetworkPolicy")] | length==2)
' "$out/list.json"
if render_inactive calico >"$out/rejected.json" 2>/dev/null; then exit 1; fi
test ! -s "$out/rejected.json"
```

The real operator supplies two distinct, locally loaded, immutable-by-procedure tags
and a reviewed external DB hostname, TCP port 1024–65535 and explicit TLS policy.
Only lowercase DNS names and verify-full are supported. No IP literals, host aliases,
cluster-local DB, pool configuration options or plaintext fallback. Record image IDs,
source revisions and the new digest. Confirm the images contain the drain, readiness,
exclusive Ops and exclusive Reviewer contracts (mt#5562, mt#5563, mt#5574, mt#5577 and mt#5581).
An older binary may ignore a switch. Build from a clean tracked export with umask 022
inside a private directory as in the lab. Require readable source as UID 10001.

## Before any application can start

The runtime supervisor alone owns provisioning and cutover. With an isolated kubeconfig
and Minikube home, verify the new profile, node, API server, namespace UID and image IDs.
Never use a default context. Abort on a preexisting namespace or an uncertain writer.
Create the namespace first, install the default deny and both Cilium rules next,
and check enforcement before creating the tokenless account, claims and zero-replica
Deployments. Use create-only operations. Verify both live templates against the reviewed
List including every command, key, mount and selector. A rejected policy or partial
installation leaves both applications off. Never bypass the preflight to fix startup.

### Egress is a separate runtime gate

[Standard Kubernetes policy](https://kubernetes.io/docs/concepts/services-networking/network-policies/)
cannot enforce a hostname allowlist. The staging Calico result does not cover this target.
Require an enforcing Cilium installation with its [DNS proxy](https://docs.cilium.io/en/stable/security/policy/layer7/)
and [TLS SNI policy](https://docs.cilium.io/en/stable/security/policy/layer4/).
Check the installed CRDs, DNS endpoint labels, proxy readiness, realized policies and
absence of other additive allows. Selecting `--egress cilium` declares a prerequisite.
The offline renderer cannot attest to enforcement.

- Each app may query kube-system kube-dns on port 53 for its exact names and use
  the chosen DB name and TCP port. Reviewer alone has HTTPS to auth.openai.com,
  api.openai.com, api.github.com, api.anthropic.com, downloads.claude.ai,
  daily-cloudcode-pa.googleapis.com, play.googleapis.com, www.googleapis.com,
  accounts.google.com, oauth2.googleapis.com, storage.googleapis.com,
  auth.x.ai, accounts.x.ai, api.x.ai, cli-chat-proxy.grok.com and api.telegram.org
  with matching server names. No wildcard, generic
  private range or internet-wide allow. Confirm these are sufficient for the integrated
  versions. Unlisted redirects and destinations must fail. Keep `ndots: 1` for both apps
  and enrollment. In the isolated rehearsal Bun tried search suffixes first at the
  default value of 5, yielding DNS_EREFUSED for an allowed name. The exact queries
  succeeded with 1. Do not expand the DNS allowlist to cover search suffixes.
- DNS-based policy uses resolved IPs. Shared addresses, rebinding, node-local routes
  and an unsupported proxy can defeat the intended boundary. SNI does not identify a
  URL path or prove server identity. Refuse unexpected addresses, unreviewed routes,
  ambiguous hostname coverage or unverified certificate validation.
- Before introducing secrets, use isolated synthetic probes with the same labels and
  no volume access. Verify both allowed DB paths, denied other ports, denied arbitrary
  DNS, absence of Ops HTTPS, Reviewer allowed HTTPS and rejected missing or wrong
  SNI on the same IP. Observe policy verdicts. Check valid TLS, refused plaintext,
  invalid CA and hostname rejection with both real clients on a synthetic DB.
  A parsed URL or open socket is insufficient. If these controls cannot be demonstrated,
  retain zero replicas. No real grant, database transaction or external review is a probe.

### Private state and external configuration

Only the operator creates the following namespace-local Secrets. Do not put values
in a manifest, argument, log, trace or PR. Use the exact host and port supplied to
the renderer, a database path, encoded user and password and only `?sslmode=verify-full`.
An omitted port means 5432. The startup check validates the URL shape before launching.

| Secret       | Required keys                                                                                                                                                                                                         |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ops-env      | MINSKY_PERSISTENCE_POSTGRES_URL                                                                                                                                                                                       |
| reviewer-env | MINSKY_PERSISTENCE_POSTGRES_URL, MINSKY_REVIEWER_APP_ID, MINSKY_REVIEWER_INSTALLATION_ID, MINSKY_REVIEWER_PRIVATE_KEY, MINSKY_REVIEWER_WEBHOOK_SECRET, REVIEWER_RETRIGGER_TOKEN, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID |

REVIEWER_RETRIGGER_TOKEN is `mcp.auth.token` of the Minsky configuration, the value
`reviewer.retrigger` sends. The two Telegram values are the ones the native Reviewer
reads from the Pulumi stack. A pod with a missing key does not start.

One key is optional: CLAUDE_CODE_OAUTH_TOKEN, the sign-in for reviews on a Claude plan.
[CLAUDE-SIGN-IN.md](CLAUDE-SIGN-IN.md) says how it is made, and how the `claude` program gets
into the pod. Gemini and Grok use the signed-in `agy` and `grok` programs; their sign-in
lives on the Reviewer's `/state` claim. [CLI-PLAN-SIGN-IN.md](CLI-PLAN-SIGN-IN.md) says how
those programs get into the pod and how the sign-in is made.

### Settings the Reviewer has on the Mac

`reviewer-settings.ts` names every setting and background job of the Reviewer and what
the pod does about each: a value, a key of the Secret, or the reason it is not set. Its
test fails when the Reviewer gets a setting or a job that the file does not name.

The native Reviewer reads `services/reviewer/.env.local`, which is not in the
repository. Compare it before each move. This prints names and never values. It stops at
a line that it cannot read and gives only the number of the line. It ends with an error
while a difference has no reason:

```bash
bun deploy/minikube/reviewer-settings.ts services/reviewer/.env.local
```

What differs from the native Reviewer on purpose:

- The pod records a merge but leaves the session workspace and its record alone, because
  the folder is on the Mac. `session_pr_merge` on the Mac removes both. After a merge
  made another way they stay until someone deletes the session.
- The pod does not restart itself onto new code. It needs a new image.

`reviewer-rehearsal.ts` runs this Reviewer in a disposable cluster against stand-ins for
GitHub, ChatGPT, Claude and Telegram.

The jobs read and write more than the Reviewer's own tables: sessions, tasks, asks,
memories, PR watches and system events. The Reviewer's database login needs these rights.

Both claims require local SQLite locking, a writable /state mount, UID/GID 10001 and
no other writer. Verify claim UIDs and perform a separate contention check. Recreate,
RWO and replica count alone do not fence writers. The handoff pods omit fsGroup to
preserve private modes. Require non-root provisioning that supports this. Never chmod
a shared root or use a privileged helper.

- Reviewer uses reviewer-state and XDG_CONFIG_HOME=/state. The mt#5577 owner alone
  may run `bun run services/reviewer/src/subscription-enrollment.ts enroll` (or
  `link`, `reconnect`, `verify`, `revoke`) from the verified image as a single quiesced writer. Supply
  REVIEWER_EXCLUSIVE_SUBSCRIPTION=true, REVIEWER_PROVIDER=openai,
  REVIEWER_OPENAI_AUTH=subscription and REVIEWER_ROUTE_BY_AUTHOR=false for that
  process too. Give it only reviewed auth connectivity, no application Secret, model
  key or DB access. Callback 127.0.0.1:1455, /login via a scoped temporary forward.
  Close the forward and exit enrollment before application startup. Require directory
  /state/minsky mode 0700, reviewer-siwc.json mode 0600 and the adjacent ownership
  database on the same claim. Never copy a native grant or remove a live lock.
- Ops uses ops-state. Quiesce the prior package-lifecycle owner and prove it cannot
  wake or restart. Record an offline backup and transfer only its settled record into
  /state/ops/loops.json under a 0700 directory. Preserve the original timestamps.
  Require a successful finish at or after the last start with no later failure. Abort
  on empty, missing, interrupted, stale or mixed records. Check the 900000 ms deadline
  against the source. The guard cannot prove freshness by inspecting one file.
  OPS_EXCLUSIVE_STATE=true uses the adjacent loops.json.owner.sqlite. No blank start,
  PID-only ownership, host-bound job or execution mode is supported in the transfer.

### Cold transfer and subsequent recovery

For initial transfer, require a fresh private directory containing only loops.json.
Never bring a receipt, temporary file or SQLite owner across. Verify the source
record is settled before transfer. Exercise the cold and interrupted records with
the package's synthetic fixtures. These checks read no active state or runtime URL.

```bash
bun test ./preflight.test.ts
```

The first transfer is done (2026-12-22), and Ops in the cluster runs more than one job.
So the start of the pod only checks the database address and waits for it. It no longer
hashes the schedule or exports OPS_REQUIRED_STATE_SHA256, which admits `package-lifecycle` alone. A
`loops.json.handoff` receipt that is still on the volume is not read.

## Enrollment contract for the runtime supervisor

This independent command prints a Cilium policy and a Kubernetes **PodTemplate**.
Neither creates a Pod. Use the same verified Reviewer tag as the deployment. The
argument order is fixed. Use the chosen operation in place of `enroll`. For
`link` and `reconnect`, follow the [private confirmation procedure](../../services/reviewer/README.md#one-private-local-minikube-enrollment).
On the operator's Mac, `reviewer-link.ts` (preview by default, `--execute` to act) opens a
private Terminal helper bound to one explicit absolute private kubeconfig, context, namespace and
pod UID. With nothing already on 127.0.0.1:1455, that helper owns a foreground
`kubectl port-forward` to the exact pod, rechecks the pod UID, confirms `/login` redirects, then
opens the browser and reports a status-only result to the launcher. It verifies the
`subscription` container runs exactly the `link` command, and reads the code only from that
container. It keeps the forward until the pod ends or the window closes and stops it on abort or
signal. It adds no remote endpoint. Only an approved first link may establish a new registration without a known
subject. It requires a private terminal and the operator's explicit account and
workspace confirmation. Reconnect requires the original registration pin after
revocation. Neither operation accepts the subject ConfigMap. Keep the pin and
the latest grant on the original claim. Never restore an older snapshot.

```bash
bun enrollment.ts --profile minsky-handoff --namespace minsky-handoff \
  --egress cilium --reviewer-image reviewer:fixture --operation enroll \
  >"$out/enrollment.json"
jq -e '[.items[].kind]==["CiliumNetworkPolicy","PodTemplate"]' "$out/enrollment.json"
```

Require the existing default deny and verify enforcement first. Each operation uses a
distinct app label. Enrollment, linking, reconnection and revocation permit only auth.openai.com. Verification
also permits api.openai.com for the model check. Each rule permits exact DNS lookups
and TCP 443 with the corresponding TLS server name. Check DB, GitHub and all other
destinations are denied on the chosen label, including when the application policies
exist. Do not add Reviewer or Ops labels, inherit application environment, or substitute
a service account. No credential is required in the template. Only enroll requires an operator-provided, namespace-scoped
`reviewer-enrollment` ConfigMap with the non-secret account subject identifier in
`REVIEWER_EXPECTED_SUBJECT`. Verify this identifier independently before login,
restrict read/write access, never infer it from the incoming callback and remove
the ConfigMap after enrollment. If this identifier cannot be safely supplied, stop.

The runtime owner verifies that all prior writers have stopped and checks the claim
identity, app revision and exclusivity flag. Only then may that owner instantiate
the matching template once with restartPolicy Never. Bind forwarding to loopback
only for the duration of enrollment. After exit, close the forward, confirm no
writer remains, retain the private claim and retire the temporary Pod, template
and operation-specific policy. An ambiguous result requires reconciliation before
trying another operation. Never print or export the grant.

## Operator checks and recovery

Keep both at zero until all gates pass. Hand off one service at a time with the native
opt-out verified across restart. Require at most one eligible writer. Reviewer is
reached through a [port on the Mac's loopback address](../../docs/reviewer-address.md). Verify /health identity,
/ready admission and invalid/valid synthetic ping 401/200 before accepting traffic.
Ops uses loopback 48767 inside its pod. Require minsky-ops, minsky-ops-daemon,
package-lifecycle in dry-run with an unchanged due time before eligibility, table-writes live
and no other job. Only table-writes writes tasks: it files one for what it finds.
Check replacements and contention independently. Stop limits are 2080 s within
2100 s for Reviewer and 90000 ms within 120 s for Ops.

On any failure, close delivery and forwards, stop the affected Deployment, wait for
zero replicas, pod deletion and released ownership. Keep the other service unchanged.
Preserve the claims. Reconcile the latest settled package record into a fresh native
snapshot without overwriting other loops or rewinding time. An uncertain in-flight
effect requires operator reconciliation. Do not start either owner until resolved.
Quiesce Reviewer before delegated revocation or re-enrollment. Verify native identity
and controls before releasing its opt-out. Never restore a stale image over changed
settings or delete state as a recovery step. Remove the isolated namespace and profile
only after confirmed retirement, evidence retention and explicit disposal authorization.
