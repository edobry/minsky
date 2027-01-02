# The Claude cloud environment

A Claude cloud session works on a machine at Anthropic, not on the operator's Mac. To
reach live Minsky, that machine joins the private Tailnet with a one-time key from Minsky on
the Mac. Nobody types a key, and Claude's settings hold none.

There are two ways to the key. When Minsky starts or wakes a session, it sends the key to
the session in a message (see "A session that Minsky starts or wakes"). On a machine that
starts without one, the worker asks for it through the Minsky connector (see "A machine that
asks through the connector").

## The settings

They belong to the Claude environment, in its settings on claude.ai. Nothing of it is stored
in this repository. A change of the allowed domains reaches a running session within about a
minute. A running session keeps the variables it has read until its machine is restored or
rebuilt.

| Setting                    | Where                | Value                                           |
| -------------------------- | -------------------- | ----------------------------------------------- |
| the hosts below            | allowed domains      | in addition to the domains already there        |
| `MINSKY_CLOUD_COCKPIT_URL` | environment variable | the private address of Cockpit, with `https://` |

| Host                           | Why the machine needs it                                                |
| ------------------------------ | ----------------------------------------------------------------------- |
| `controlplane.tailscale.com`   | Tailscale's sign-in, so that this machine can join your private network |
| `pkgs.tailscale.com`           | the download of the Tailscale program                                   |
| the relays of the Mac's region | a Tailscale server near you that carries the encrypted traffic          |
| a relay that you run yourself  | a relay server of your own network that carries the encrypted traffic   |

The relays belong to the region of the Mac, because the traffic to the Mac goes through the
Mac's relay. Minsky reads their names from the Mac's Tailscale client; for New York they are
`derp1f.tailscale.com`, `derp1g.tailscale.com`, `derp1h.tailscale.com`,
`derp1i.tailscale.com`, `derp1j.tailscale.com` and `derp1k.tailscale.com`. At most 18 are
taken. Where they cannot be read, the key goes without them and the command says so.

## The card that asks for the settings

You should not have to enter the hosts yourself. When a join with a key from Minsky fails
because the environment blocks one of them, Claude in that session is told to propose the
change on a card in the Claude app: the blocked hosts, each with the reason from the table
above and, where `MINSKY_CLOUD_COCKPIT_URL` is not set and Minsky knows the address, that
variable. It is told to ask for no key, token or password, and for no change of the network
level or the setup script. Claude writes the card, so read it, and decline one that asks for
anything else. After you accept, the machine joins by itself.

- A small program on the machine keeps the one-time key, looks every 10 seconds whether the
  hosts are allowed, and joins. It waits until the key ends and tries again after
  a fault, also while Minsky does not answer; only a refused key ends it sooner. Accepted after
  the key's end, `connect-claude.ts resume` or the tool call at the session's next wake brings
  a new key.
- The machine may fall asleep while the card waits, and the program ends with it. After you
  accept, Claude runs the status command, which starts the program again, and the machine
  joins as long as the key still lives.
- For that, the key is also kept in `wait-request.json` in `~/.cache/minsky-cloud-tailnet/`, a
  file that only the machine's user can read. It is removed when the program ends, when a join
  shows the hosts allowed, or when the status command finds the key's time over. A machine that
  slept past that time keeps the file until one of these, but the key in it works no more. The
  session's transcript on the machine holds the same key.
- Claude is asked to propose the same hosts once. After a decline, the session says what is missing, and
  the hosts can be added by hand in the environment's settings.
- A card is made for blocked hosts only, never for the variable alone.
- The environment's owner accepts the card. An environment that an organization shares can
  only be changed by its owner.
- `bun scripts/cloud-workspace/claude-tailnet-wait.ts status` on the machine says how the
  waiting stands.

The Mac needs one stored credential: the client secret of a Tailscale OAuth client with the
scope `auth_keys` and only the tag of Claude machines, `tag:minsky-claude-cloud`. It is kept
under `tailscale.oauthClientSecret`.
`scripts/cloud-workspace/import-sealed-credential.ts` stores it without showing it.

## Handing a task to a cloud worker

One call, on the Mac: the MCP tool `tasks_dispatch-cloud`, or in a terminal

```bash
minsky tasks dispatch-cloud mt#<n> [--instructions "<what to add>"]
```

On a READY task it starts the task's workspace and a new cloud session named after the task,
connects the machine, and sends the assignment
(`packages/domain/src/session/cloud/worker-assignment.ts`). The answer holds the session's link
and id, the machine's name, the workspace id and a `waitCommand`. It needs the setting
`claudeCloud.workerTag`, the stored credential of provider `tailscale` and a signed-in `claude`,
and it runs in the main checkout, not in a workspace.

**Waiting.** `minsky tasks dispatch-cloud mt#<n> --wait` sends nothing. Run it in the
background. It ends as `reported` (when there are more `## Worker report` sections than before,
printing the one with the latest time in its heading, or the last one when times cannot be
read), `pull-request` (the task became IN-REVIEW), `stopped` (no device of that name answered
a ping on the private network for 10 minutes) or `timeout` (`--timeout-seconds`, 1800 when not
given).

**Waking.** The same call on a task that already has a worker (IN-PROGRESS or IN-REVIEW) needs
`--instructions`, connects the machine again and sends exactly those to the same session. It
never starts a second one. Only one non-wait call runs at a time for a task in the same
process; `wait` is not blocked by it.

**What the task remembers.** One line under `## Cloud worker` in the task's text, written
before Claude is called, with a state: `starting` (workspace and start time), `not started`
(workspace only), or the session (id, link, machine, workspace, time of the last assignment,
number of reports before it). Writes fail if the line changed since it was read, so of two
concurrent calls only one proceeds. More than one `## Cloud worker` section, or more than one
line of ours in it, is treated as unreadable. This is a stopgap until the workspace's record
has a place for it.

**When it does not go through.** A start that surely reached nobody writes `not started`: the
same call again starts a session in the same workspace, also while the task is IN-PROGRESS. An
unconfirmed start without a session id leaves `starting`: a later call refuses to start a
second one, names since when, and points to `https://claude.ai/code`; remove the line if no
session exists. If the session id is known but its line cannot be written, the call tries once
more and otherwise puts the link and id into its answer. After a failed connection no
assignment was sent, and the same call goes on with the same session. An unconfirmed message
(including an error thrown while sending) is reported and not sent again. When Claude says the
session is archived or not found, repeating will not help: remove the line under
`## Cloud worker` to start a new worker.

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

`start` names the session "Minsky cloud workspace". Both `start` and `resume` print the
session's link.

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
5. The connection counts when the device answers a ping from the Mac. The Mac waits 10
   minutes: a new machine first runs its start hook and then joins. If the device is not
   online 2 minutes after Claude took the message, the Mac sends one more message without the
   key, says that a card may wait in the session, and waits until the key's 15 minutes are
   over. The hook lets that message through to the model only where it has blocked hosts on
   record that were not proposed yet, with the text for the card; else it blocks it. Run
   `resume` again only after a card was answered: a message that reaches a turn that is still
   running may pass the hooks by.
6. The Mac then deletes the key, whether or not it was used: another join may have brought
   the machine online. After a failure the step is named, and a device that answers by then
   counts as connected. The Mac sends the key once and makes no second key.

No step uses GitHub.

### What the message holds, and who can read it

A marker line, one line of JSON with a version, the key and the device's suffix (8 hex
characters), and a sentence for a model that sees the message. The line can also name the
relay hosts and the Cockpit's address (`mcp.entityLinks.cockpitUrl`, only an `https://` one) and the time at which the key ends.
The key stands there as it is. The machine leaves out a field that it does not know.

The session's owner on claude.ai can read it, and it can stay in the machine's local
transcript. The key works for one join only and ends after 15 minutes. It is normally used
seconds after it was sent, or once the hosts are allowed.

### A checkout without the hook

Then the model gets the message, with a sentence that asks it to do nothing and end its
turn. The device does not appear. The Mac deletes the key when its wait ends and says so. The
same happens when the hosts were not allowed in time, or the machine did not start.

If the command itself is stopped in the middle, a key can stay valid for up to 15 minutes.

## A machine that asks through the connector

This is for a session that was opened by hand. It needs the Minsky connector in the session:
a connector of the claude.ai account that reaches a Minsky server with this tool, the client
secret above and `claudeCloud.workerTag`. No message, no GitHub and no running Cockpit sweep
is part of it.

1. With the person's message, on a machine that is not connected at that moment, the worker
   is told to call the connector's tool `session_tailnet_key` once, with the session's id as
   `cloudSession` (`.minsky/hooks/cloud-reconnect.ts`, a part of the message hook). It is
   told once for each start of the machine, and once more after a connection has been lost.
   Nothing is said while a join is under way or a key is kept for a card, or where Tailscale
   runs and does not answer within 2 seconds. The start hook does not ask: at a wake it runs,
   but its text often does not reach the worker.
2. The worker calls the tool. Before the call, the hook `.minsky/hooks/cloud-key-tool.ts`
   refuses it on a machine that is already connected. Else, for a connector's server, it
   allows the call and puts the machine's own id into it. In Auto mode there is then no
   question to the person, unless the organization set the tool to `ask`. Outside Auto mode,
   as in "Accept edits", a connector tool on "Needs approval" asks at every call, also when the
   hook allows it: seen on 31 December 2026. The person sets the tool to "Always allow" once, on
   the connector's Permissions page. In Plan mode the call is refused, so the machine connects
   once the plan is approved.
3. The server makes one Tailnet key, of the same kind as the key in a message, and answers
   with the join message.
4. After the call, the same hook takes the message out of the answer, joins as
   `claude-cloud-<device>` and puts one sentence in the answer's place. The model does not
   get the key. Where the environment blocks a host, the text for the card takes that place.
   An answer that the hook cannot use is replaced too.

The hook goes by where the server comes from and not by its name, which a checkout's
`.mcp.json` or a plugin can choose: only a connector's answer is used. The answer of any other
server is replaced, and the machine does not join with it.

Outside a cloud session the hook refuses the tool, because the key would stand in the chat.
The tool itself does not look at who calls: whoever the server admits can call it with the id
of a session. In a checkout without the hook, the model gets the message with its key, and a
sentence that asks it to do nothing with it.

The server gives at most 6 keys for one session and 30 in all within an hour. It counts them
in its own memory, so a restart counts from zero.

Every join on a machine takes one lock: that of the start hook, of the tool's answer and of
the key in a message, so no two of them join at once. The last two wait for the lock, at most
110 seconds, because their key comes only once. After a wait of more than 10 seconds they
download nothing: on a machine without Tailscale the join then fails at that step. The start
hook does not wait: it says that a join is under way and changes no file.

### Without the connector

The machine stays unconnected. The worker is told to go on with the request and to try no
other way. `connect-claude.ts resume` still connects such a session from the Mac. The same
holds where the call fails: the server is out of reach, has no credential or no tag, or has
given as many keys as it may.

A server that still runs older code than the checkout, as for a while after a merge, gives keys
all the same. It refuses only calls that cannot be undone, change many records or migrate a schema.

## What the start prepares for commits and pushes

Before it connects the machine, `.claude/hooks/session-start.ts` brings it into the state that
this repository's commit and push hooks expect. What is right already is skipped.

- **Bun in the version of CI.** The provider's image has a version of its own. On 31 December
  2026 that was 1.4.5: nine tests failed that pass with 1.5.0, and the push hook refused every
  push. The hook downloads the official release and compares it with a checksum before it puts it
  in the place of the old one, so Claude's commands and the Git hooks both use it. Version and
  checksum are in `CLOUD_BUN` in the hook. When `ci.yml` gets another version, a test fails until
  they follow.
- **The packages and the generated files**, with `bun install`. A machine can start from a saved
  state that is older than its checkout. Then the packages are behind, and so is `.agents/`, which
  is generated and not in Git, and the commit hook refuses it. The install's `prepare` script makes
  such files again. So this runs at every start; with nothing to do it takes about a second.
- **Gitleaks**, which the commit hook needs.

A step that fails is named to the worker, and the start goes on. Everything on the machine runs
as root, the tests too.

## What happens at a start

The same hook then runs these steps on every start and resume, through
`scripts/cloud-workspace/claude-tailnet.ts`. Without a key it stops at step 2, which is normal:
with the person's message, the worker on a machine that is not connected at that moment is
told to ask for one through the connector, or a message with a key follows, and either runs
the same steps with its key. A local session does nothing of it. At the wake of a paused
machine the start hook runs too, but its text often does not reach the worker, so do not count
on its message after a pause; the message hook and `resume` do not need it.

Before a machine that is not connected downloads anything, it asks its web proxy for every
needed host. A refusal (HTTP 403) means that the environment blocks the host: nothing is
downloaded and the key is not used.

1. A running connection is used again, and the next step is the last one. While another
   join is under way, the start stops here and the worker is told.
2. Without a key it stops here. On a machine that knows its session id the start says nothing
   of the connection, and the worker is told with the person's message, if the machine is not
   connected at that moment. Else the worker is told that there is no key.
3. Tailscale is downloaded in a fixed version and compared with a checksum in the code.
   On a machine that already has it, this is skipped.
4. The Tailscale daemon starts without a network device and keeps its state in memory only.
5. The machine joins under a name that starts with `claude-cloud-`. The key is in a file
   that only its owner can read, and the file is removed after the join.
6. `<MINSKY_CLOUD_COCKPIT_URL>/api/health` must answer as Minsky.

The worker gets one short message: Minsky answered, or the first step that failed (none
about the connection in the case of step 2). It also
hears of each failed step of the preparation above. The start itself never fails.

## Using the connection

There is no network device, so programs do not reach the Tailnet by themselves. They need
the proxy at `127.0.0.1:1055`, which speaks SOCKS5 and HTTP:

```bash
curl --proxy http://127.0.0.1:1055 "$MINSKY_CLOUD_COCKPIT_URL/api/health"
```

## Minsky's tools from a cloud machine

A machine on the private network calls a fixed set of Minsky's tools on the Mac with one
command. It needs no connector, key or installed package, and asks the person nothing.

```bash
bun scripts/cloud-workspace/minsky.ts tasks_search '{"query":"relay hosts"}'
bun scripts/cloud-workspace/minsky.ts tasks_spec_patch --args-file patch.json
bun scripts/cloud-workspace/minsky.ts --list
```

The address comes from `MINSKY_CLOUD_COCKPIT_URL`, or from `--cockpit <url>`. The tool's text
goes to stdout. Exit code 1 means that the tool or the Cockpit refused, with the reason on
stderr; 2 means that the machine is not connected or the address is not known. A call may take
30 minutes, so a wait for a review fits.

**Who may call.** The Cockpit takes a call only from a machine that Tailscale names with the
label in `claudeCloud.workerTag`. It asks `tailscale whois` about the address that Tailscale
Serve reports. No Cockpit token is needed or accepted in its place, and the route does not
answer on a public Cockpit.

**What it reaches.** Reading tasks, memories, rules, knowledge, asks, workspaces and pull
requests; editing a task's text, saving a memory, filing an ask, updating a workspace and
opening or editing its pull request. `--list` names the tools. Creating tasks, starting
workspaces and merging stay with the chat that gave the work, and files, commands and Git stay
on the worker's own machine. An argument that names a path on the Mac (`bodyPath`, `repo`,
`workspace`, `workspacePath`) is refused.

The checks that run as hooks in a chat on the Mac do not run for these calls. The server's own
checks do.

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
| This cloud environment blocks         | the card in the session, or the allowed domains                                       |
| Tailscale could not be downloaded     | `pkgs.tailscale.com` in the allowed domains                                           |
| the wrong checksum                    | version and checksums in `claude-tailnet.ts`, changed together                        |
| did not accept the certificate        | the clock of the machine, and the certificate authority of its web proxy; not the key |
| Tailscale refused the key             | whether it is expired, revoked or already used; a new call makes a new key            |
| could not join the Tailnet            | the allowed domains, then the state of Tailscale                                      |
| `MINSKY_CLOUD_COCKPIT_URL` is missing | the variable; it needs `https://`                                                     |
| private Minsky did not answer         | whether the Mac is on, and the access of the tag                                      |

A key that was not used and could not be deleted is named with its id and end date. Revoke it
on the Keys page of Tailscale's console.

A connection that is lost in the middle of a session is noticed at the person's next
message, not before. Not handled yet: sessions with
several repositories, where Claude does not run this repository's hooks. A session opened by
hand on claude.ai is connected only where it has the Minsky connector and its worker calls the
tool.
