# Deliver a message between two protected Codex conversations

Only an isolated host that owns **both** App Server connections can use this adapter. Importing
the module registers nothing. It gives existing Desktop, MCP, CLI and supervisor processes no
additional access. A new owner needs a new decision about an old message.

## Host requirements

1. Launch two fresh parent conversations. Supply `deliveryTools("sender")` and
   `deliveryTools("recipient")` in their respective `thread/start.dynamicTools` options.
   The App Server [protocol](https://developers.openai.com/codex/app-server/) requires the
   experimental capability. Bind a separate private port to each confirmed parent. Track
   the actual active turn from its lifecycle events. Reject unrelated traffic, correlate
   JSON-RPC ids on that port, and send the response to the same request. Never forward
   client-authored JSON, user text, MCP metadata or worker events as server requests.
2. The trusted controller holds the only writer connection. Give `postgresArchive` an
   autocommit postgres.js client, Web Crypto and a dedicated non-exportable AES-256-GCM key.
   The host must recover the same key after restart. Keep the connection and key outside
   every worker process and its readable files, environment, tools and inherited handles.
   A missing table or key must prevent delivery. Never create either on demand.
3. Own grant issuance and ownership transitions in that same protected controller.
   `Authority.current(requestId)` must synchronously supply the authoritative policy,
   including the complete register, independent positive tenure counters keyed by area,
   and at most one grant per operation for this request. Persist counters across restarts
   and advance them atomically on every transfer. Reacquisition can repeat both holder
   and timestamp. Never derive the current counters from the message or a worker.
   Stop admitting work immediately on losing exclusivity. Fence an old controller before
   starting a new one. Change generation on restart and invalidate every outstanding
   grant. Reissue a read or reconciliation grant only after independently checking
   the sealed request's original scope, policy revision, expiry and both tenures.
   Withdrawing an individual grant immediately denies that operation. A fresh grant
   can restore access to the same original only while its binding remains valid.
   A policy change advances the revision and invalidates the old binding. A cached
   register in a worker-writable directory cannot meet this contract. Never derive
   a grant from the message or its receipt.
4. Set `maxOriginalBytes` from the recipient's permitted UTF-8 body budget, accounting for
   the extra JSON envelope on the wire. Pass the current clock and both ports to
   `installDelivery`. Its return value closes admission and unregisters both handlers.
   Flush private requests and replies synchronously at admission. Bound transport
   operations at the host and stop the route on a disconnect.

## What the recipient can rely on

The sender tool accepts just a request id. The controller has already chosen a unique
request and attempt, project, sender and recipient tenures, scope, expiry, revision and
exact content. The send and reconciliation grants also name the caller's active turn.
Only the recipient can use the independent read grant. Permissions to manage work,
release a hold, claim an answer or approve a change remain separate.

Reservation commits before transmission. A competing insert cannot send. An accepted
turn may already have been active and can contain several messages. A pending result,
timeout or interrupted send calls for `minsky_check_insertion` with its own grant.
The check requires one completed matching item in full history and independently reads
the same turn and item back. If history is incomplete, leave the request unresolved.
A crash between reservation and transmission may leave a request unsent. Never retry it
on absence alone. A new delivery requires an independent authorization and fresh ids.

Keep free-form messages, decisions and holds in full. The only alternate presentation
requires the host to authorize the exact canonical body of an unchanged display counter
and the recipient's matching read. It pins a compact record including the request id.
The recipient calls `minsky_read_original` for the complete original. A read checks the
current policy and returns the sealed record's exact text even if display history is gone.
A read can be independently allowed while insertion is still pending. It proves no receipt.

## What retention controls

The protected client sets `turn/start.toolOutput.retain` before submitting a message.
It requests retention of the entire message or the exact reference above. Only choose
the counter presentation when the complete serialized reference costs fewer tokens than
the full envelope. Use the same tokenizer and count the binding and tool information.
If the saving or purpose is uncertain, authorize the full message.

The [Codex turn processor](https://github.com/openai/codex/blob/main/codex-rs/app-server/src/request_processors/turn_processor.rs#L794)
passes that flag to [input admission](https://github.com/openai/codex/blob/main/codex-rs/core/src/session/turn_input.rs#L1360).
In App Server 0.180.0-alpha.5.1, disabling `features.retain_client_tool_outputs` on a
fresh thread or cold resume suppressed **all** new retention requests, including holds.
Existing retained items survived a cold resume with the feature disabled. The tested
Desktop sender exposes no per-message control. Keep the feature on and never attach
a second writer to an existing conversation. Retention does not establish receipt,
durability or permission. A sensitive decision must still be checked at its source.

## Verify the storage adapter

Run `bun scripts/verify-authenticated-delivery.ts` for the preview. With Docker running and
the local `postgres:17` image available, run `bun scripts/verify-authenticated-delivery.ts --execute`.
The probe creates one disposable database, verifies its server marker, and opens two independent
connections. It races reservations and evidence updates, checks project isolation, closes both
connections, and reads the original with a fresh connection and the same in-memory key. It then
changes only the recipient's tenure and checks that the same read grant fails. The result is JSON.
The probe uses synthetic rows and a replayed callback. It tests neither the deployed schema nor
the isolation of a running Desktop client.

## Limits and rollback

The original and insertion evidence are separately authenticated and encrypted. Routing
keys, row presence and lengths remain visible to the database. Deletion, rollback of the
whole database, loss of the key or a compromised controller are outside this boundary.
Encryption cannot secure a process that shares its key or writer credentials with peers.
The recipient can copy content it has legitimately received.

Stop accepting calls, revoke grants, close both listeners and retire the generation before
replacing the host. Preserve the key and rows for reconciliation. Do not replay outstanding
reservations, edit conversation history, change Desktop settings or grant new database rights.
