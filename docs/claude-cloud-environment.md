# The Claude cloud environment

A Claude cloud session works on a machine at Anthropic, not on the operator's Mac. To
reach live Minsky, that machine joins the private Tailnet with a one-time key from Minsky on
the Mac. Nobody types a key, and Claude's settings hold none.

There are two ways to the key. When Minsky starts or wakes a session, it sends the key to
the session in a message (see "A session that Minsky starts or wakes"). A machine that starts
without Minsky asks by itself and the Mac's Cockpit answers (see "A machine that asks by
itself").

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

`start` names the session "Minsky cloud workspace" and prints its link.

A machine pauses within minutes after a turn and loses its place on the Tailnet, so a later
turn needs `resume` again. A resumed session keeps its environment and its own checkout, on
whatever branch; the checkout must contain the hook
`.minsky/hooks/cloud-join-message.ts`. `--directory` names the trusted checkout if the
command runs from another folder.

Send the assignment after the command has said that the machine is connected. A message that
reaches a turn that is still running may pass the hooks by.

## A session that Minsky starts or wakes

A session that Minsky starts gets a first message that holds no secret. It only says that
it is for a hook of this repository, and the hook keeps it from the model, so a start costs
no turn of the model. After that, and for a session that is woken:

1. The Mac looks for the machine in its own Tailscale client. If the device is online and
   answers a ping, nothing more is needed: no key and no message.
2. Otherwise it creates one Tailnet key: single use, ephemeral, pre-approved, with the tag of
   Claude machines, valid for 15 minutes.
3. It sends the session one message with the key and the machine's device name. The message
   goes to `claude` on standard input, never as an argument.
4. On the machine, the repository's `UserPromptSubmit` hook takes the message before the
   model sees it, joins as `claude-cloud-<device>` and blocks the message. While it does, no
   other hook of that event gets the text. If the machine is already connected, it only
   takes the name from the message.
5. The connection counts when the device answers a ping from the Mac. The Mac waits at most
   10 minutes: a new machine first runs its start hook and then joins.
6. The Mac then deletes the key, whether or not it was used: another join may have brought
   the machine online. After a failure the step is named, and a device that answers by then
   counts as connected. The Mac sends no message twice and makes no second key.

No step uses GitHub.

### What the message holds, and who can read it

A marker line, one line of JSON with a version, the key and the device's suffix (8 hex
characters), and a sentence for a model that sees the message. The key stands there as it is.
The machine leaves out a field that it does not know.

The session's owner on claude.ai can read it, and it can stay in the machine's local
transcript. The key works for one join only, is used seconds after it was sent and ends
after 15 minutes.

### A checkout without the hook

Then the model gets the message, with a sentence that asks it to do nothing and end its
turn. The device does not appear. After 10 minutes the Mac deletes the key and says so. The
same happens when the environment does not allow Tailscale's hosts, or the machine did not
start.

If the command itself is stopped in the middle, a key can stay valid for up to 15 minutes.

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

Every join on a machine takes one lock: that of the start hook, of this way and of the key
in a message, so no two of them join at once. The last two wait for the lock, the one for a
message at most 110 seconds, because the message comes only once. After a wait of more than
10 seconds it downloads nothing: on a machine without Tailscale it then fails at that step.
The start hook does not wait: it says that a join is under way, asks for nothing and changes
no file.

A session that Minsky starts or wakes asks this way too. Both ways give the machine the
same name.

### What the exchange trusts

A key goes only to a request on a branch that, by GitHub's record, an allowed account
created; by default that is the owner of `origin`. The record also names the commit the
branch was created at, and a branch that has moved since gets no key, so nobody else with
write access can put their own request into it. That account's Claude cloud sessions push
as it, and so does anything else that holds its GitHub sign-in. So every such session that
works on this repository can get a key, whether or not Minsky started it, also one that was
misled by something it read. The key gives the access that a key in a message gives: the
same tag and the same kind of key.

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
- GitHub out of reach: this way does not work.
- An answer from somebody else with write access to the repository could reach the machine
  first and put it on another network.
- A credential that was revoked in Tailscale: every pass reports the refusal until a new one
  is stored.

## What happens at a start

`.claude/hooks/session-start.ts` runs these steps on every start and resume, through
`scripts/cloud-workspace/claude-tailnet.ts`. Without a key it stops at step 2, which is normal:
the machine then asks for one in the background, or a message with a key follows, and either
runs the same steps with its key. A local session does nothing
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

## `TS_AUTHKEY`, without a key from Minsky

A key in the environment variable `TS_AUTHKEY` lets the start hook join by itself. It must be
reusable, ephemeral and tagged. Environment variables are stored as plain text and everyone
who can use the environment can read them, so a one-time key from Minsky is preferred. A machine
that joined with `TS_AUTHKEY` has another name until a message from Minsky gives it the
session's.

## When a step fails

`connect-claude.ts` names the step:

| Step      | Look at                                                                           |
| --------- | --------------------------------------------------------------------------------- |
| `session` | the session id                                                                    |
| `device`  | whether Tailscale runs on the Mac                                                 |
| `key`     | the stored credential, its scope and tag; `key-check` tries it alone              |
| `send`    | whether `claude` is signed in, and whether the session exists and is not archived |
| `join`    | the session: the hook's answer to the message, with a step from the table below   |

No answer of the hook in the session means that its checkout is older than the hook, or that
the machine did not start.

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
