# Native tray database handoff

Use this procedure only with a tray that supports both local service ownership
and per-service database launches, plus a service checkout with the
[verified PostgreSQL client](../docs/persistence-configuration.md) and
[Reviewer verification](../services/reviewer/DEPLOY.md#operator-managed-databases).
The tray reads the selection once per start. An absent selection retains
legacy startup. Never remove it while a restricted deployment is active.

## Prepare an isolated rehearsal

Use a private, absolute, user-owned state directory. The login app reads
`MINSKY_STATE_DIR` or defaults to `~/.local/state/minsky`. Keep the database
selection separate from `local-service-ownership.json`. An external Reviewer
needs no entry. Ops still needs its own entry when only package lifecycle
moves. Map every native service to its fixed login.

| Service  | Login                  |
| -------- | ---------------------- |
| cockpit  | minsky_cockpit         |
| mcp      | minsky_mcp             |
| ops      | minsky_native_ops      |
| reviewer | minsky_native_reviewer |

[logins.sql](../deploy/minikube/logins.sql) creates these logins and lists their rights.
The tray itself never connects to the database. The command line, hooks and workspace
scripts share `minsky_cli`, and schema migrations use `minsky_migrate`
([command line selection](../docs/persistence-configuration.md#private-local-cli-database-selection)).
No service can change a table with its own login, so apply merged migrations with
`minsky persistence migrate --execute` and `bun services/reviewer/scripts/migrate.ts`.

`bun scripts/select-local-database.ts use --clients <folder>` writes this file and
the DSN files from the folder of logins that the install command makes. By hand,
write `local-service-database.json` as a private 0600 regular file. The
following example assumes an external Reviewer. Replace the example root
with real absolute paths. Add the reviewer entry before native handback.

```json
{
  "version": 1,
  "services": {
    "cockpit": {
      "role": "minsky_cockpit",
      "dsnFile": "/private/example/cockpit/dsn",
      "tlsDir": "/private/example/cockpit/tls"
    },
    "mcp": {
      "role": "minsky_mcp",
      "dsnFile": "/private/example/mcp/dsn",
      "tlsDir": "/private/example/mcp/tls"
    },
    "ops": {
      "role": "minsky_native_ops",
      "dsnFile": "/private/example/ops/dsn",
      "tlsDir": "/private/example/ops/tls"
    }
  }
}
```

Provision each role under a separate user-owned 0700 directory. Use canonical
paths without symlinks. Put its nonempty 0600 files `ca.crt`, `tls.crt` and
`tls.key` inside its 0700 TLS directory. Use one 0600 DSN file with a single
line using the `postgres` scheme, role and password, loopback host
`127.0.0.1`, port and the suffix `/minsky?sslmode=verify-full`.
Encode reserved password characters. Use the same high port (10000–65535)
for every role and a server certificate covering localhost. Require client
certificate identity matching and SCRAM on the server. Verify the actual
TLS and login separately. The tray checks paths and launch settings only.

Keep values out of shell history, arguments, logs, bundles and checkouts.
The supervisor injects the selected DSN into the child environment for both
the pool and LISTEN. It disables core auto-migration and selects verification
for native Reviewer. Remove conflicting dotenv files and user overrides.
Children and their descendants can inherit environment variables. Separate
files do not isolate processes running as the same Mac user. Audit downstream
launchers before allowing untrusted workloads. Provision the CLI independently
with minsky_cli using a private process environment. Never export the tray
roles into a shared shell. Check direct administrative clients separately.

## Upgrade and reverse the change

1. On a disposable database, run migrations as the operator and test positive
   and negative permissions for each login. Verify readiness, notifications,
   restart, cancellation and a fresh connection after database replacement.
   Confirm independent recovery from a base backup and continuous WAL.
2. Before moving live writers, verify the approved source revisions, bundle
   signature and executable digest. Save the previous app, state selections
   and service revision privately. Have an independent rollback operator
   outside MCP. Pause source updates, login relaunch and competing supervisors.
   Older binaries can ignore these files. There is no automatic downgrade lock.
3. Freeze ingress and writers, record the confirmed off-node WAL position,
   drain the current owners and quit the tray. Verify there are no legacy
   listeners or launchd jobs. Resolve any stale process independently. An
   adopted process cannot prove its database identity. A configured tray
   treats an unknown listener as a conflict.
4. With all owners stopped, install the verified candidate and atomically
   rename each complete private selection into place. Follow the
   [ownership procedure](README.md#transfer-reviewer-or-package-lifecycle-offline).
   Check fresh process IDs, database login and TLS for each session, health
   and exclusive loop ownership before enabling service traffic. Repeat
   after restart. Rotate credentials only with a coordinated restart.
5. On failure, keep ingress closed. Stop new writers and prevent relaunch.
   If the target accepted writes, transfer the latest consistent state back,
   including both public and drizzle schemas, and verify sequences and
   application checks before reopening the prior database. A stale source
   cannot serve as rollback. Restore the previous bundle, service revision
   and matching private selections together. Never start an older tray while
   an external owner can resume. Verify one writer per job, listeners and
   authenticated connections before resuming updates and traffic.
