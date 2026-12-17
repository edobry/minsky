# ADR-035: A failed initializer must not be memoized as a value

## Status

**ACCEPTED** — 2026-08-03

Records the finding of an audit of three subsystems. **Extends [ADR-002](adr-002-persistence-provider-architecture.md)**
by fixing the layer its graceful-degradation constraint belongs to, and generalizing that constraint
past persistence. Continues the direction of [ADR-018](adr-018-domain-persistence-pattern.md) and
[ADR-027](adr-027-postgres-only-persistence-confirmed.md) (no silent fallback).

## Context

Three unrelated Minsky subsystems failed within one working day, all triggered by the same transient
`getaddrinfo ENOTFOUND` resolver blip, all with the same outcome: a process that came up, stayed up,
served a degraded surface for its entire lifetime, and recovered only on restart.

An audit of them reached an explicit **one-class** verdict. The class is _not_ the one the
originating report named ("nothing retries"). Retry is downstream. The defining property is:

> A composition root converts an initialization **failure** into a substitute **value**, and its own
> memoizer then cannot distinguish that value from a success.

|                                                                                                     | Instance 1 — Telegram principal channel                                      | Instance 2 — cockpit daemon DB pool                     | Instance 3 — MCP persistence provider                                                                                                               |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Network-dependent resolve at startup                                                                | `spawnSync("pulumi", ["config","get",…])`                                    | pool init / first query                                 | `PersistenceService.initialize()`                                                                                                                   |
| Failure converted to a value                                                                        | `return null` — `src/cockpit/principal-channel-launch.ts:474-480`            | wedged pool retained as live                            | `return new UnconfiguredPersistenceProvider(reason, true)` — `packages/domain/src/composition/domain.ts:138`                                        |
| Value memoized for process lifetime                                                                 | never re-called                                                              | pool singleton                                          | `tsyringe.register(key, {useValue})` — `packages/domain/src/composition/container.ts:276`                                                           |
| **A recovery mechanism already existed, and the conversion put the failure where it cannot see it** | the resolver caches only success and is safe to re-call — and is called once | the socket inactivity bound was running and never fired | the container's `deferredKeys` / `retryDeferred` is populated **only on a throw** (`container.ts:286-291`), so the local catch makes it unreachable |
| Recovery                                                                                            | restart                                                                      | restart                                                 | restart                                                                                                                                             |

Warrant, per `claim-confidence.mdc`: instances 1 and 3 are **verified-1a** (read against `main` at
`ededc3cd3`). Instance 2 is **strong-evidence** — its probe evidence comes from the recorded
investigation of that incident rather than direct observation here, and that record labels its own
socket-level micro-mechanism `inferred`.

**The last row is why this is one class rather than three bugs.** In each case the subsystem already
had, or had just been given, machinery for exactly this failure. A local `catch` that returned a
substitute value placed the failure somewhere that machinery structurally cannot reach. Two earlier
fixes in this same family — the container self-heal and the loud configured-but-unavailable
discriminator — both exist and neither contained the failure, because each closed a different half
of the problem than the one the local catch opens.

### Why ADR-002 governs, and what it actually said

ADR-002 is the accepted record covering this decision for persistence, and it does not license the
behavior above. It assigns degradation to the **command** layer, three separate times:

> §Technical Constraints: "**Graceful degradation**: Commands should fallback when possible rather
> than fail completely"

> §Operational Benefits: "**Graceful degradation**: Commands implement fallback strategies
> appropriate to their domain"

> §Architecture Invariants, item 5: "**Commands own fallback strategies**: No central requirement
> coordination needed"

All three instances degrade at the **infrastructure** layer instead: one placeholder is substituted
for every consumer at once, and no consumer gets to decide. That is a layer transposition of ADR-002's
constraint, not an application of it. It also contradicts ADR-002 §Architecture Invariants item 3 —
"**Context provides guaranteed dependencies**: Database commands always receive initialized provider"
— since a command receives the placeholder while the type asserts an initialized provider.

ADR-027 points the same way, recording `unconfigured-provider.ts` as _"the boot-tolerant replacement
that surfaces a clear 'PostgreSQL configuration required' error instead"_ of a silent fallback. The
placeholder was introduced to make failure **loud**. A read path that answers `{tasks: [], total: 0}`
through it is a regression against its own charter.

**Why a new record rather than an amendment.** ADR-002's subject is persistence. Two of the three
instances are not persistence — a Telegram credential read and a daemon connection pool — so the
constraint has to live somewhere that governs all of them.

## Decision

**1. A composition root must not register a substitute value for a failed initialization without
also registering the retry.** Either propagate the failure, so the container's existing
`bootDeferrable` path memoizes it _as a failure_ and `get()` re-attempts; or register the placeholder
**and** arm its retry in the same act. Never the placeholder alone.

The practical consequence is that **retry belongs to the container**, which already implements it,
rather than being re-derived per subsystem. Three hand-rolled retry loops in this family is the
symptom this rule retires.

**2. Degradation is a decision for the consumer, not a substitution made on its behalf.** This
restates ADR-002 §Architecture Invariants item 5 at the layer where it was being lost. A shared
infrastructure placeholder handed to every consumer at once is not "commands own fallback
strategies"; it is the central coordination that invariant says is unnecessary.

**3. "Configured but failing" MUST be distinguishable from "not configured."** These are different
states with different correct responses: the second is a quiet, expected local/dev boot path; the
first is a fault. This is already implemented twice, derived independently:

- `UnconfiguredPersistenceProvider.configuredButUnavailable`
- `CredentialRead` / `PrincipalChannelResolution.transient`

Two independent derivations of the same discriminator, in different subsystems, is the evidence that
it belongs in a standing rule rather than in each subsystem's head.

**4. A subsystem with a network-dependent initializer must expose a uniform status shape on its
liveness surface**, carrying at minimum:

| Field           | Meaning                                                                                                                                        |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `mode`          | `connected` \| `unconfigured` \| `unavailable` — the three states rule 3 requires be distinct. `unconfigured` is healthy; `unavailable` is not |
| `reason`        | The underlying error, when `mode` is `unavailable`                                                                                             |
| `lastAttemptAt` | When re-initialization was last attempted — absent means never retried since boot                                                              |

`assessPersistenceHealth`'s `PersistenceHealthMode` (`packages/domain/src/persistence/health.ts`) is
the existing shape for the first two fields; the same `/api/health` payload also carries a sibling
`principalChannel` field. `lastAttemptAt` is the addition — without it, "stuck since boot" and "still
retrying against a real outage" are indistinguishable to an operator.

**5. An honest health surface does not discharge rules 1-4.** The audit establishes this with
evidence rather than assertion: surface honesty was already in place in two of the three instances
and neither stopped being expensive.

- Instance 2's surface was honest — `db: "degraded"` across 501 consecutive polls — and the daemon
  still ran 40+ minutes with every DB route hung.
- Instance 3's `/health` was honest — `{healthy: false, mode: "unavailable"}` — while the MCP data
  plane answered `tasks_list` with `{tasks: [], total: 0}`.

So three distinct obligations, and satisfying one is not evidence for the others: **surface honesty**
(is the probe truthful?), **recovery** (does anything act on it?), and **data-plane honesty** (does
the tool a caller actually invokes tell the truth?). The third is the sharpest: a truthful `/health`
is not read by an agent calling `tasks_list`, and a read that answers "not found" for a row that
exists invites the caller to act on it.

## Consequences

**Easier**

- A transient boot-time blip stops being a lifetime outage without each subsystem writing its own
  retry.
- An operator can tell a stuck initializer from a live outage, from the liveness surface alone.
- A reviewer has a citable rule for the `catch → return placeholder` shape, which currently reads as
  ordinary defensive code.

**Harder / accepted costs**

- Propagating a failure instead of substituting a placeholder means a boot path that previously
  "worked" now surfaces an error. That is the intent, but it will look like a regression the first
  time it fires, and the `unconfigured` vs `unavailable` distinction (rule 3) is what keeps a laptop
  without a DB, and the bundle-boot-smoke CI gate, from being bricked by it.
- Rule 4 asks subsystems to converge on a status shape they currently define ad hoc.

**Rejected alternative: a static lint rule.** A rule of the form "a `catch` under `**/composition/**`
that returns a value must also register the key for retry" was considered and rejected. It would
have caught instance 3 and neither of the others — instance 1's `return null` is not in a
composition root, and instance 2 has no catch at all. Note also that the nearest existing rule,
`custom/no-silent-catch`, does **not** cover this class: it is satisfied by a catch that logs, and
all three instances log. Not worth its false-positive budget as a standalone mechanism.

**Preferred mechanization: a runtime detector**, gated on rule 4's uniform shape — "any subsystem
reporting `unavailable` for longer than N with no `lastAttemptAt` since boot." Rule 4 is therefore
both the operator-facing requirement and the precondition for mechanizing this ADR. Not authorized
here; file it when the shape has landed in more than one subsystem.

**Known deviation, named rather than fixed.** ADR-002 §"Alternative 3: Global Eager Initialization"
was **rejected**. `TsyringeContainer.initialize()`
(`packages/domain/src/composition/container.ts:266-296`) resolves every registration at boot, which
is that shape. ADR-002's stated grounds for rejecting it were performance ("Wastes database
connections for non-database commands"), not resilience, and [ADR-026](adr-026-dependency-injection-convention.md)
postdates it without re-deciding. This ADR records the inconsistency; acting on it is separate work
and is not authorized here.

**Consistency check against `decision-defaults.mdc §Reliability`.** That frame prefers
"sweeper+ack-immediate+drain, not a durable queue" — reconcile against an external source of truth
rather than replicating state locally. Rule 1 is the same idea applied to initialization: do not
durably hold a failed init as though it were state; re-derive from the external source of truth (the
database, Pulumi) on next use. No conflict, and no fresh design was needed.

**This ADR blocks nothing.** It is a decision record. The recovery work for each instance ships
independently of it, and the Telegram channel's already-implemented bespoke retry is correct as
written — rule 1 is about what the _next_ one should do, not a reason to hold that fix.

## Cross-references

- **Extends:** [ADR-002](adr-002-persistence-provider-architecture.md) §Technical Constraints,
  §Operational Benefits, and §Architecture Invariants items 3 and 5.
- **Continues:** [ADR-018](adr-018-domain-persistence-pattern.md),
  [ADR-027](adr-027-postgres-only-persistence-confirmed.md) — no silent fallback.
- **Considered, non-governing:** [ADR-014](adr-014-cockpit-daemon-lifecycle-ownership.md) owns daemon
  _process_ supervision, not in-process initializer state.
- **Originating audit:** its findings carry the evidence this record rests on, including the
  line-level mechanism for instance 3 and the detector analysis.
- **Instances:** the Telegram channel resolver, the daemon pool recovery, persistence recovery, and
  persistence data-plane honesty.
- **Earlier fixes in this family that did not contain it:** the container self-heal (built the
  retry the local catch makes unreachable) and the `configuredButUnavailable` discriminator with the
  honest `/health`.
- **Adjacent, deliberately excluded:** the MCP server caching `config.yaml` at boot. Its read
  _succeeds_; the defect is staleness-after-success, not failure-frozen-as-a-value. Staleness wants
  invalidation; this class wants failure propagation.
  **Class owner:** that excluded class is one narrow instance in a different subsystem rather than a
  stand-in for it. In the cockpit daemon the class is owned by the sweep-liveness registry:
  `createIntervalSweeper` / `registerSelfSchedulingSweep` make every long-lived loop's
  `lastAttemptAt` datable, and `startSweepMetaWatchdog` acts on it. That is what rule 4's
  `lastAttemptAt` is for — the field without which "stuck since boot" and "still retrying" are the
  same reading — applied to a loop rather than to an initializer. The failure mode it guards
  against: `principalChannel` reporting `running` for ~44 hours after its poller stopped, with no
  field a reader could date.
