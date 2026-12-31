# Connecting a cloud checkout to Minsky

Run Minsky in the worker checkout on Codex Cloud or Claude Cloud. The database stays on the private network. The worker sends Postgres traffic over Tailscale while Git, tests and hooks use the worker filesystem. An HTTPS response from Cockpit verifies only Cockpit access.

## Before connecting

Confirm that the worker's VPN reaches the intended tailnet and that the database owner has provided the protected private **raw TCP** listener on port `15432` forwarding to the Mac Postgres loopback endpoint. Confirm the [Mac route](../deploy/minikube/MIGRATION.md#separate-mac-route) and assigned tailnet hostname with the database owner, and record the private service name and port in the worker setup. Use [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve) with TCP pass-through so the database performs the TLS handshake. Leave existing HTTPS destinations and Mac client configuration in place. A forwarder running in the worker alone cannot supply the server endpoint.

## Run the forwarder in the worker

Run one of the following commands under the worker's supervisor in the checkout. Replace `db-host.example-tailnet.ts.net` with the assigned full private Tailscale DNS name and keep the assigned target port (`15432`). Choose a free local port other than `6543` and use it in the worker's CLI selection.

### Codex Cloud with managed VPN

[Codex private TCP](https://learn.chatgpt.com/docs/environments/cloud-environments#connect-to-tcp-services) uses the provider's HTTP CONNECT proxy. The [standard image](https://github.com/openai/codex-universal/blob/main/Dockerfile) includes [OpenBSD netcat](https://manpages.ubuntu.com/manpages/noble/en/man1/nc_openbsd.1.html). Confirm that `nc.openbsd` is on the worker's `PATH`. The helper sends the destination hostname to `proxy:8088` so the proxy resolves it on the VPN.

```sh
bun scripts/cloud-workspace/postgres-forward.ts --transport codex-proxy --target-host db-host.example-tailnet.ts.net --target-port 15432 --local-port 15432
```

### Worker with its own Tailscale client

On a Claude Cloud machine, confirm that the workspace connector sees a current online device before each assignment. The [Claude setup](../scripts/cloud-workspace/claude-tailnet.ts) installs the [`tailscale nc`](https://tailscale.com/docs/reference/tailscale-cli#nc) client under the worker's home directory and starts a userspace daemon. Its `127.0.0.1:1055` SOCKS5/HTTP proxy is for HTTP traffic such as Cockpit, not Postgres. Pass the absolute executable and socket paths separately to the forwarder.

```sh
bun scripts/cloud-workspace/postgres-forward.ts --transport tailscale \
  --tailscale-client "$HOME/.cache/minsky-cloud-tailnet/bin/tailscale" \
  --tailscale-socket "$HOME/.cache/minsky-cloud-tailnet/tailscaled.sock" \
  --target-host db-host.example-tailnet.ts.net --target-port 15432 --local-port 15432
```

On a worker with a system installation, omit the two path options to use `tailscale` on `PATH` and the daemon's standard socket. These options apply only to the direct Tailscale mode.

### Check and stop the helper

The helper prints `listening on 127.0.0.1:<port>` on standard error once bound, and rejects invalid arguments or reserved local port `6543` without echoing rejected values. Each connection to `127.0.0.1:15432` opens its own process on the selected route. A listening port only confirms local startup. The first database query exercises both the route and the login. Keep the process running for the lifetime of the checkout. If the provider replaces the machine, restore its private selection and start the forwarder again before using Minsky.

Stop this helper through its supervisor by sending `SIGTERM` to its own process, or press Ctrl+C when it runs in the foreground. It closes the listener and the connections it started, then exits cleanly. Leave the Tailscale daemon and database running.

## Select the database inside the worker

Use the same private [CLI selection](../packages/domain/src/configuration/local-cli-selection.ts) that an ordinary Minsky command reads under the worker user's home directory. Set it up before starting the CLI or its hooks.

- The selection file lives at `~/.local/state/minsky/local-cli.json`. Set `version` to `1`, `mode` to `cli`, `database` to the assigned database name and `port` to the worker's loopback port. Port `6543` is reserved for the transaction pooler and is refused by both the forwarder and the CLI selection.
- Supply normalized absolute paths for `tlsDir` and `passwordFile` through private setup. The directory must contain the matching `ca.crt`, `tls.crt` and `tls.key` for the `minsky_cli` login. Use the worker's own private files, in private directories with owner-only permissions. Use regular files and real directories throughout the path, with no symbolic links. Omit the `migrate` login. Keep the credentials outside the checkout, launch arguments, prompts and logs.
- Check for inherited database settings. An explicit test database in the environment can take precedence. Preserve that isolation and verify the target before relying on the live workspace.
- The [Postgres client](../packages/domain/src/persistence/postgres-tls.ts) connects to IPv4 loopback (`127.0.0.1`) with `sslmode=verify-full` and verifies the server certificate for `localhost`. Keep full certificate verification. If the deployed certificate lacks that name, have the database owner reconcile the name before activation.

The CLI selection applies to normal commands and hooks. Native service invocations (`mcp start`, `ops start`, `cockpit start`) bypass it and keep their own routing. A running MCP server on the controller cannot verify the worker's filesystem.

## Verify the workspace

Run the checks in the worker checkout with the assigned full workspace ID. The CLI and a new MCP process can select different database settings, so check both. In these examples, `workspace_id` holds the ID supplied in the handoff and `task_id` holds the assigned task ID.

```sh
bun src/cli.ts session get "$workspace_id"
```

Read a current task record to verify live state absent from the assignment:

```sh
bun src/cli.ts tasks get "$task_id"
```

Before running the MCP lookup, verify that the worker revision supports the one-shot database handoff. The [direct client](../src/commands/mcp/direct-client.ts) must request the [worker's CLI selection](../packages/domain/src/configuration/local-cli-selection.ts) for its child, and the child must apply it before opening a database connection. Copying the environment alone does not carry the selection. A successful CLI lookup cannot establish where the child connects.

Require evidence for the installed revision using separate worker and service targets. Start the real one-shot client in an isolated test and check which target receives the child connection. The worker target must receive it and the service target must receive none. If the handoff is missing or unverified, stop here. Do not run the lookup or assign edits. Install a compatible revision first. Keep native services on their existing route.

Once the handoff is verified, run the [MCP lookup](../src/commands/mcp/call-command.ts) in the same worker environment:

```sh
bun src/cli.ts mcp call session_get --arg "sessionId=$workspace_id"
```

Match the full workspace ID and project in both reads before editing. Verify the selected database and TLS identity separately. A workspace response alone cannot tell you which database answered. Keep credentials out of the output. Keep certificate verification enabled. Never install a service login to compensate for a routing error. If the agent uses an existing MCP server, repeat the read through that connection too.

Check the project, repository, branch and revision against the saved placement, then verify the worker's checkout with the normal workspace tools. After resuming, repeat the lookup and check that prior unpushed work is present before writing. A provider can resume a conversation on a replacement disk.

If the private route or database login fails, stop the operation and report which check failed without rendering client configuration. Keep the workspace and unpushed changes intact. Reconnect to the saved provider conversation after fixing the connection. Do not implicitly clone on the controller or resend the assignment.
