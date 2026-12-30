# The Claude cloud environment

A Claude cloud session works on a machine at Anthropic, not on the operator's Mac. To
reach live Minsky, that machine joins the private Tailnet. Minsky on the Mac hands it a
one-time key for that, encrypted to that machine. Nobody types a key, and Claude's settings
hold none.

## The settings

They belong to the Claude environment, in its settings on claude.ai. A change reaches new
sessions. Nothing of it is stored in this repository.

| Setting                    | Where                | Value                                           |
| -------------------------- | -------------------- | ----------------------------------------------- |
| the hosts below            | allowed domains      | in addition to the domains already there        |
| `MINSKY_CLOUD_COCKPIT_URL` | environment variable | the private address of Cockpit, with `https://` |

The hosts:

- `controlplane.tailscale.com`
- `pkgs.tailscale.com`
- the relays that the Mac uses, for New York `derp1f.tailscale.com`, `derp1g.tailscale.com`,
  `derp1h.tailscale.com`, `derp1i.tailscale.com`, `derp1j.tailscale.com` and
  `derp1k.tailscale.com`

Other relays are refused then, and the join still works. The names stop fitting when
Tailscale renames them or the Mac uses another region; `*.tailscale.com` covers all of them.

The Mac needs one stored credential: the client secret of a Tailscale OAuth client with the
scope `auth_keys` and only the tag of Claude machines, `tag:minsky-claude-cloud`. It is kept
under `tailscale.oauthClientSecret`.
`scripts/cloud-workspace/import-sealed-credential.ts` stores it without showing it.

## Connecting a session

Run it on the Mac, in a checkout that Claude Code already trusts. A new session takes its
repository and branch from there, so the branch must be pushed. Without `--execute` each
command only prints what it would do.

```bash
# Check the credential: creates one key, checks it and deletes it.
bun scripts/cloud-workspace/connect-claude.ts key-check --tag tag:minsky-claude-cloud --execute

# Start a session in an environment and connect it.
bun scripts/cloud-workspace/connect-claude.ts start --tag tag:minsky-claude-cloud \
  --environment env_<id> --execute

# Connect a session that was paused.
bun scripts/cloud-workspace/connect-claude.ts resume --tag tag:minsky-claude-cloud \
  --session session_<id> --execute
```

A machine pauses within minutes after a turn and loses its place on the Tailnet, so a later
turn needs `resume` again. A resumed session keeps its environment and its own checkout, on
whatever branch; the checkout must contain `claude-tailnet-exchange.ts`. `--directory` names
the trusted checkout if the command runs from another folder.

Send the assignment after the command has said that the machine is connected. A message can
reach a turn that is still running, so two messages are not worked on one after the other.

## The key handover

1. The Mac looks for the machine in its own Tailscale client. If the device is online and
   answers a ping, nothing more is needed.
2. The Mac sends the session a message with an exchange id and a one-time code.
3. The machine makes a key pair. The private part stays in a file that only its owner can
   read. The public part goes to GitHub as the message of an empty commit, on the branch
   `claude/tailnet-<device>-request-<exchange id>`. The checkout and its branch are not
   touched.
4. The Mac reads the message and deletes the branch. The repository is public, so it accepts
   only a request that was authenticated with the one-time code.
5. Only now the Mac creates a Tailnet key: single use, ephemeral, pre-approved, with the
   tag of Claude machines, valid for 15 minutes.
6. The Mac encrypts the key to the machine and sends it in a second message.
7. The machine opens it in memory, deletes the private key and joins as
   `claude-cloud-<device>`. If it does not join, it reports the step on a branch
   `claude/tailnet-<device>-result-<exchange id>`.
8. The connection counts when the device answers a ping from the Mac. After a failure the
   key is deleted. The Mac sends no message twice and makes no second key.

Every call begins and ends by deleting the branches of its own session. It deletes with the
token of Minsky's GitHub App, and with the user's token if GitHub refuses that one. It prints
which one it used.

If the command itself is stopped in the middle, a key can stay valid for up to 15 minutes and
a branch can be left. The next call deletes the branch.

## What happens at a start

`.claude/hooks/session-start.ts` runs these steps on every start and resume, through
`scripts/cloud-workspace/claude-tailnet.ts`. Without a key it stops at step 2, which is normal:
the key handover follows and runs the same steps with its key. A local session does nothing
of it. When one paused machine came back, no message of the hook was seen, so do not count on it
after a pause; `resume` does not need it.

1. A running connection is used again, and the next step is the last one.
2. Without a key it stops here, and the worker is told.
3. Tailscale is downloaded in a fixed version and compared with a checksum in the code.
   On a machine that already has it, this is skipped.
4. The Tailscale daemon starts without a network device and keeps its state in memory only.
5. The machine joins under a name that starts with `claude-cloud-`. The key is in a file
   that only its owner can read, and the file is removed after the join.
6. `<MINSKY_CLOUD_COCKPIT_URL>/api/health` must answer as Minsky.

The worker gets one short message: Minsky answered, or the first step that failed. It also
hears of a failed `bun install` or Gitleaks install. The start itself never fails.

## Using the connection

There is no network device, so programs do not reach the Tailnet by themselves. They need
the proxy at `127.0.0.1:1055`, which speaks SOCKS5 and HTTP:

```bash
curl --proxy http://127.0.0.1:1055 "$MINSKY_CLOUD_COCKPIT_URL/api/health"
```

## `TS_AUTHKEY`, without the handover

A key in the environment variable `TS_AUTHKEY` lets the start hook join by itself. It must be
reusable, ephemeral and tagged. Environment variables are stored as plain text and everyone
who can use the environment can read them, so the handover is preferred. Do not use both: a
machine that joined with `TS_AUTHKEY` has a name that the Mac does not look for.

## When a step fails

`connect-claude.ts` names the step:

| Step      | Look at                                                                                 |
| --------- | --------------------------------------------------------------------------------------- |
| `session` | the session id                                                                          |
| `device`  | whether Tailscale runs on the Mac                                                       |
| `ask`     | whether `claude` is signed in, and whether the session exists and is not archived       |
| `request` | the session: busy, gone, or on a checkout without the command; or a request not genuine |
| `key`     | the stored credential, its scope and tag; `key-check` tries it alone                    |
| `send`    | the session, as for `ask`                                                               |
| `join`    | the step that the machine reported, in the table below, or its own message in the chat  |

On the machine:

| The message says                      | Look at                                                                               |
| ------------------------------------- | ------------------------------------------------------------------------------------- |
| Tailscale could not be downloaded     | `pkgs.tailscale.com` in the allowed domains                                           |
| the wrong checksum                    | version and checksums in `claude-tailnet.ts`, changed together                        |
| did not accept the certificate        | the clock of the machine, and the certificate authority of its web proxy; not the key |
| Tailscale refused the key             | whether it is expired, revoked or already used; a new call makes a new key            |
| could not join the Tailnet            | the allowed domains, then the state of Tailscale                                      |
| `MINSKY_CLOUD_COCKPIT_URL` is missing | the variable; it needs `https://`                                                     |
| private Minsky did not answer         | whether the Mac is on, and the access of the tag                                      |

A key that was not used and could not be deleted is named with its id and end date. Revoke it
on the Keys page of Tailscale's console.

Not handled yet: a connection that is lost in the middle of a session, a session that was
opened by hand on claude.ai, and sessions with several repositories, where Claude does not run
this repository's hooks.
