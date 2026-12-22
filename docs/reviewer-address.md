# The Reviewer's public address

GitHub sends webhooks to a public Tailscale address on the operator's Mac. Tailscale
passes them to a port on `127.0.0.1`. Each place where the Reviewer can run has its own
port, so a move changes the target of one Tailscale entry:

| The Reviewer runs    | Port  | Behind it                                     |
| -------------------- | ----- | --------------------------------------------- |
| on the Mac           | 3000  | the process that the tray app supervises      |
| in the local cluster | 51284 | the Service `reviewer-route`, node port 31498 |

`deploy/minikube/migration.ts --mode route` describes the Service and its network rule.
The cluster must be created with `127.0.0.1:51284` published to node port 31498. Docker
then listens on that address only, so neither the local network nor the tailnet reaches
the port directly. Inside the cluster the rule admits nobody but the Mac. The Service
follows the Reviewer when its pod is replaced, and nothing runs on the Mac for it. Other
containers on the Mac can reach the port too, as they can reach port 3000. The Reviewer
checks the signature of every webhook.

`local-service-ownership.json` says who runs the Reviewer. The tray app reads it when it
starts, Cockpit at every check.

## Switch, and switch back

```bash
bun deploy/minikube/address.ts switch --since 2027-01-03T14:05:00Z
bun deploy/minikube/address.ts switch-back --since 2027-01-04T09:30:00Z
```

Without `--execute` they show what is in the way and which webhooks are missing, and
change nothing. `--since` is the time when the previous Reviewer stopped. Take it before
you stop it, so that no minute of the move is left out.

1. **To switch:** let running reviews finish, quit the tray app, and start the Reviewer in
   the cluster. Run `switch`, then start the tray app again.
2. **To switch back:** stop the Reviewer in the cluster, wait until its pod is gone, and
   run `switch-back`. When it asks, quit the tray app if it runs, and start it. The
   command waits up to 10 minutes for the Mac's Reviewer. If the cluster itself is stopped
   and does not answer, add `--cluster-off`.

Both refuse while the previous Reviewer still runs, also while it only finishes its
reviews, because two Reviewers would renew the same sign-in. They change the record, wait
until the new Reviewer takes webhooks, change the entry, and check that every other
Tailscale entry is as before. If something fails on the way, the command says so and
stops. Repeat it after the repair, or go the other way with the same `--since`.

Never use `tailscale serve` for the public entry by hand. It switches Funnel off for that
port, and GitHub no longer reaches it. The commands use `tailscale funnel`.

## Missed webhooks

Between the stop of the previous Reviewer and the changed entry GitHub gets errors. It
records every failed delivery and never repeats one by itself. The last step of both
commands lists what failed since `--since`, has it sent again, and waits until it arrives.

Some failed webhooks may have reached a Reviewer all the same: those without an answer
within 10 seconds, and those it answered with an error of its own. They are listed and not
repeated, because that could review a pull request twice. The command then ends with exit
code 1. Look at those pull requests. One case is not recognized: if the Reviewer dies while
it answers, GitHub records the same 502 as for an address with nobody behind it, and the
webhook is sent again.

The search uses the Reviewer's GitHub App, with the same id and key files as the Mac's
Reviewer.
