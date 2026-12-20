# Local Reviewer forwarding

Run this foreground command only for a private Minikube profile with one Reviewer.
The application still owns webhook authentication, admission and graceful shutdown.
The bridge provides a stable loopback address across pod replacements. It does
not install a supervisor or configure public ingress.

```bash
KUBECONFIG=/absolute/private/config bun scripts/reviewer-forward.ts minsky-lab minsky-lab 59672
```

Use a dedicated, trusted configuration in a private directory. Specify a context
and namespace beginning with `minsky-`, plus a free port above 1023. The command
uses Bun and kubectl on PATH, creates a private cache beside the configuration
and passes an explicit context and namespace to each child. Grant only pod
get/list and pod port-forward access within this dedicated namespace. Anyone
allowed to replace a pod there can impersonate a service. Protect that access.
Keep proxy variables and unrelated credentials out of the launch environment.

A bind conflict is fatal. Do not kill or adopt the incumbent. GET /health is
bridge liveness only. GET /ready returns 200 after one ready, non-terminating
`app=reviewer` pod passes both identity probes and a second UID check. Route
checks repeat after a two-second pause. Detection of lost readiness can lag by a
poll and probe timeouts. A stopped child immediately invalidates its route once
the exit is observed. Port forwarding also creates a private ephemeral loopback
socket to the whole pod port. Use only on a trusted single-user host.

POST /webhook forwards the signed bytes and signature, event, delivery and content
type headers. The limit is eight concurrent requests of at most 25 MiB each.
The upstream request deadline is 30 seconds. No redirects or delivery retries.
A 503 means no usable route or overload. A 502 can follow an accepted delivery.
Check delivery records before any manual redelivery. The bridge does not expose
the application's management endpoints or replace a public tunnel.

## Switching and rollback

1. Rehearse on an unused port with disposable credentials. Verify a rejected
   signature and an accepted signed ping. Replace the pod and repeat both.
2. Before a real switch, pause deliveries, drain the incumbent and verify the
   installed tray honors durable external ownership. Confirm the native socket
   is free. Start the command on the intended port and verify readiness and
   signed pings before resuming deliveries. Keep only one Reviewer active.
3. To revert, pause traffic, drain and stop the external Reviewer and confirm
   no pending work. Terminate the bridge with SIGTERM or SIGINT and verify
   both sockets and the owned kubectl child have exited. Restore native
   ownership offline, start the native service, verify identity and repeat
   signed pings before resuming. Never start an older tray over a live pod.

Stopping the bridge can interrupt open requests. A bridge process crash needs
an operator restart. The command never modifies the tray, cluster configuration,
subscription storage or traffic source.
