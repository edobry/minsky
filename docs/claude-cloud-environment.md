# The Claude cloud environment

A Claude cloud session works on a machine at Anthropic, not on the operator's Mac. To
reach live Minsky, that machine joins the private Tailnet when the session starts.
`.claude/hooks/session-start.ts` does this on every start and resume, through
`scripts/cloud-workspace/claude-tailnet.ts`. A local session does nothing of it.

## The three settings

They belong to the Claude environment, in its settings on claude.ai. A change reaches new
sessions. Nothing of it is stored in this repository.

| Setting                    | Where                | Value                                                |
| -------------------------- | -------------------- | ---------------------------------------------------- |
| `*.tailscale.com`          | allowed domains      | as written, in addition to the domains already there |
| `TS_AUTHKEY`               | environment variable | a Tailscale key: reusable, ephemeral, tagged         |
| `MINSKY_CLOUD_COCKPIT_URL` | environment variable | the private address of Cockpit, with `https://`      |

- **Reusable**, because every new machine joins with the same key. **Ephemeral**, so that
  Tailscale removes a machine that is gone. **Tagged**, so that the machine has the access
  of the tag for cloud workers and not that of a person.
- Environment variables are stored as plain text, and everyone who can use the environment
  can read them. Keep an environment with a key private to its owner.
- A key has an end date. After it, new machines are refused and the worker is told so.
  Replace the value of `TS_AUTHKEY`, and revoke the old key in Tailscale.

## What happens at a start

1. A running connection is used again, and the next step is the last one.
2. Without `TS_AUTHKEY` it stops here, and the worker is told.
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

## When a step fails

| The message says                      | Look at                                                                               |
| ------------------------------------- | ------------------------------------------------------------------------------------- |
| Tailscale could not be downloaded     | `*.tailscale.com` in the allowed domains                                              |
| the wrong checksum                    | version and checksums in `claude-tailnet.ts`, changed together                        |
| did not accept the certificate        | the clock of the machine, and the certificate authority of its web proxy; not the key |
| Tailscale refused the key             | the end date of the key, and whether it was revoked                                   |
| could not join the Tailnet            | the allowed domains, then the state of Tailscale                                      |
| `MINSKY_CLOUD_COCKPIT_URL` is missing | the variable; it needs `https://`                                                     |
| private Minsky did not answer         | whether the Mac is on, and the access of the tag                                      |

Not handled yet: a connection that is lost in the middle of a session, and sessions with
several repositories, where Claude does not run this repository's hooks.
