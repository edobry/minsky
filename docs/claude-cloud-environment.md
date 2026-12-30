# The Claude cloud environment

A Claude cloud session works on a machine at Anthropic, not on the operator's Mac. To
reach live Minsky, that machine joins the private Tailnet. Minsky on the Mac hands it a
one-time key for that, encrypted to that machine. Nobody types a key, and Claude's settings
hold none.

There are two ways to the key. The machine asks by itself and the Mac's Cockpit answers
(see "A machine that asks by itself"). Or Minsky starts or resumes a session and hands the
key over by message (see "The key handover"), which also works when nothing answers.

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
5. The Mac looks for the machine once more, because it may have joined by itself meanwhile.
   Then no key is needed.
6. Only now the Mac creates a Tailnet key: single use, ephemeral, pre-approved, with the
   tag of Claude machines, valid for 15 minutes.
7. The Mac encrypts the key to the machine and sends it in a second message.
8. The machine opens it in memory, deletes the private key and joins as
   `claude-cloud-<device>`. If it does not join, it reports the step on a branch
   `claude/tailnet-<device>-result-<exchange id>`.
9. The connection counts when the device answers a ping from the Mac. After a failure the
   key is deleted, and the Mac looks a last time: a device that answers then counts as
   already connected. The Mac sends no message twice and makes no second key.

Every call begins and ends by deleting the branches of its own session. It deletes with the
token of Minsky's GitHub App, and with the user's token if GitHub refuses that one. It prints
which one it used.

If the command itself is stopped in the middle, a key can stay valid for up to 15 minutes and
a branch can be left. The next call deletes the branch.

## A machine that asks by itself

The start hook runs at every start and wake of a chat. On a machine without a key, where
`MINSKY_CLOUD_COCKPIT_URL` is set, it starts
`bun scripts/cloud-workspace/claude-tailnet-exchange.ts enroll` in the background and goes
on. Without that variable nothing is asked. No command and no message is needed.

1. The machine makes a key pair and an exchange id and pushes a request to the branch
   `claude/enroll-<device>-<exchange id>-request`: a commit without parent or files whose
   message holds the public key, the device's suffix, the session id if there is one and the
   time. It tries the push again for up to 2 minutes.
2. The Cockpit on the Mac looks at these branches every 10 seconds. It checks the request and
   who created its branch, creates a one-time key and encrypts it to the machine.
3. It publishes the answer on `claude/enroll-<device>-<exchange id>-answer` and deletes the
   request branch.
4. The machine looks for the answer every 5 seconds for up to 3 minutes, opens the key in
   memory and joins as `claude-cloud-<device>`.

The private key of this way is never written to a file. The machine deletes no branch,
because the account its sessions push as may not. The Mac does all the cleaning up: it
deletes a request when it has answered it or when it is too old, and an answer 4 minutes
after it published it, when the machine has stopped looking.

The machine writes what happened to `enroll-status.json` and `enroll.log` in its state
folder.

Every join on a machine takes one lock: that of the start hook, of this way and of the
handover by message, so no two of them join at once. The last two wait for the lock. The
start hook does not: it says that a join is under way, asks for nothing and changes no file.

### What the exchange trusts

A key goes only to a request on a branch that, by GitHub's record, an allowed account
created; by default that is the owner of `origin`. The record also names the commit the
branch was created at, and a branch that has moved since gets no key, so nobody else with
write access can put their own request into it. That account's Claude cloud sessions push
as it, and so does anything else that holds its GitHub sign-in. So every such session that
works on this repository can get a key, whether or not Minsky started it, also one that was
misled by something it read. The key gives the access that the handover gives: the same tag
and the same kind of key.

The repository is public, so anyone can read the answer. Only the machine that holds the
private key can open it, and the key inside is single use, ephemeral and gone after
15 minutes. Nothing proves to the machine that an answer came from the Mac beyond its place
in the repository.

### The settings on the Mac

`claudeCloud.workerTag` is the tag of the keys; the repository's `.minsky/config.yaml`
sets it. The others go into the Mac's own Minsky configuration, under
`claudeCloud.enrollment`:

| Setting            | Default             | Meaning                                   |
| ------------------ | ------------------- | ----------------------------------------- |
| `enabled`          | `false`             | whether the Cockpit answers               |
| `actorCheck`       | `enforce`           | or `log` (report, refuse nobody) or `off` |
| `allowedActors`    | the owner of origin | the GitHub logins that may ask            |
| `perDevicePerHour` | 6                   | keys for one machine within an hour       |
| `totalPerHour`     | 30                  | keys in all within an hour                |

To switch it off, set `claudeCloud.enrollment.enabled` to `false`. The Cockpit reads the
settings on every pass, so a change takes effect at the next one, without a restart, and so
does a credential or tag stored later. `/api/sweeps` lists the sweep as `claude enrollment`,
also while it is off.

By hand, without `enabled`, from the repository's root:

```bash
# List the waiting requests and what a pass would do; creates nothing.
bun scripts/cloud-workspace/claude-enrollment.ts

# One pass, or a pass every 10 seconds for some time, also for one device only.
bun scripts/cloud-workspace/claude-enrollment.ts --execute
bun scripts/cloud-workspace/claude-enrollment.ts --execute --watch 300 --only <device>
```

### Limits

- A request gets a key for 7 minutes after it was written (the 6 minutes a machine can
  wait, and a minute for a wrong clock), and not if it is dated more than a minute ahead.
  Older ones are deleted, as is an answer 4 minutes after it was published.
- A pass handles requests first, at most 30 of them and all at once, and cleans up
  afterwards. The latest arrivals go first, so no request waits behind a slow or an older
  one, and those that keep waiting take turns. Every GitHub and Tailscale call of a pass
  gets 5 seconds.
- While GitHub does not yet list who created a branch, the request waits for the next pass.
  That takes some seconds after a push.
- The ceilings count keys within one process. A restart of the Cockpit, or a pass run by
  hand, counts from zero.
- A request that is refused (not readable, not from an allowed account) is deleted and named
  in the Cockpit's log.

### What it does not cover

- The Mac asleep or off, the Cockpit not running, or the setting off: nobody answers, and
  only the machine's status file says so.
- A connection lost in the middle of a session after Tailscale removed the device.
- GitHub out of reach: neither way to the key works.
- An answer from somebody else with write access to the repository could reach the machine
  first and put it on another network.
- A credential that was revoked in Tailscale: every pass reports the refusal until a new one
  is stored.

## What happens at a start

`.claude/hooks/session-start.ts` runs these steps on every start and resume, through
`scripts/cloud-workspace/claude-tailnet.ts`. Without a key it stops at step 2, which is normal:
the machine then asks for one in the background, or the key handover follows, and either runs
the same steps with its key. A local session does nothing
of it. When one paused machine came back, no message of the hook was seen, so do not count on it
after a pause; `resume` does not need it.

1. A running connection is used again, and the next step is the last one. While another
   join is under way, the start stops here and the worker is told.
2. Without a key it stops here, and the worker is told. With `MINSKY_CLOUD_COCKPIT_URL` set
   it also starts asking the Mac for a key and says so.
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

Not handled yet: a connection that is lost in the middle of a session, and sessions with
several repositories, where Claude does not run this repository's hooks. A session opened by
hand on claude.ai is connected only while the Cockpit answers.
