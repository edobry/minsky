# Interchat dispatch and receipt recovery

A receiver may start a turn even when the service gets no reply. Keep the
reservation and look up that exact attempt. Sending again risks a second turn.

Use [dispatch.ts](./dispatch.ts) inside the protected controller. This adapter
doesn't register a Desktop connection or an MCP command. The private conversation
callback in [README.md](./README.md) uses a different storage format and commits
its own reservation.

## Bind one operation

Authenticate the service ID or sending conversation independently of the request.
The protected writer needs the committed original, current grant and current
recipient appointment. With no eligible receiver, leave the logical request
waiting without a delivery ID or attempt. Never fill in a service's identity
with a conversation ID.

Under the exclusive controller lease, obtain a fresh
[DispatchPermit](./dispatch-model.ts) for this operation. The host must bind its
own receiver, clock, generation, transport permission and measured output limit.
Keep the grant revision and issuer generation separate from the transport
revision and the recipient's appointment revision and tenure. A chat that
regains the role has a new tenure.

```ts
// In the protected controller, after authorization and while holding the lease.
const archive = postgresDispatchArchive(committedSql, crypto, key);
const handle = createInterchatDispatch(host, writer, archive, operation);
const result = await handle.dispatch();
```

For the example, supply an operation with action `dispatch`. Binding consumes that
permit object before calling the host. The first call consumes the handle, even
if the caller chooses the wrong method. While the lease is valid,
`host.current()` must return the exact issued object with its values unchanged.
The adapter checks both object identity and a private snapshot. A copy cannot
open a second handle. Keep the issuer and key outside the sending and receiving
agents. Never construct a permit from request JSON or a status result.

This path currently retains the full authenticated envelope. If it exceeds the
verified limit, dispatch stops before storage. Do not truncate a hold or infer
permission to replace it with a reference.

## Commit the pair before writing

1. `writer.transaction` owns the top-level Postgres transaction. In `lock(tx)`,
   lock the logical request, verify the unsealed original and both parties
   against current authority, and rule out another unresolved attempt.
2. The adapter calls `archive.insert(tx, attempt)` with that same
   `TransactionSql`. The archive's `request_id` stores the protected delivery
   UUID. In `link(tx, attempt)`, insert and read back the project, logical request
   UUID, delivery UUID and attempt UUID. Within that project, the last two identify one attempt.
   A failure must roll back both inserts. Never call the receiver in this transaction.
3. Return the callback's exact object only after the top-level commit succeeds.
   For example, wrap it in the transaction result to preserve identity.

   ```ts
   async function transaction<T extends object>(work: (tx: postgres.TransactionSql) => Promise<T>) {
     const committed = await writerSql.begin(async (tx) => ({ vote: await work(tx) }));
     return committed.vote;
   }
   ```

4. Use fresh committed reads for `writer.linked` and the archive connection
   `committedSql`. Neither may reuse an open transaction or an earlier snapshot.
   Only the confirmed winner with the same link and sealed reservation can
   reach `turn/start`. The database lock ends at commit. The controller must
   continue to exclude transfers and competing writers through the first
   external write. The receiver must start that write synchronously, before
   its first await, on the enrolled target only.

## Recover a receipt without replay

`accepted` records a turn ID. It doesn't prove insertion. After a lost result,
cancellation or restart, keep any reservation unresolved. Neither `unavailable`
nor `unconfirmed` grants a retry. Check the durable link and obtain a new,
independent `reconcile` permit naming the original attempt, under current
authority. A new host may have a new generation and transport revision. Preserve
the original attempt unchanged.

```ts
const recovery = createInterchatDispatch(currentHost, writer, archive, readOperation);
const evidence = await recovery.reconcile();
```

Recovery checks the linked original and any saved exact receipt. For new
evidence it matches a unique output in `thread/read`, then verifies the same
turn, item and exact output in `thread/items/read`. It never starts a turn.
`inserted` proves insertion only. Track acknowledgment, reply, current ownership
and permission to act separately. An old receipt stays with its original tenure.

## Disable either side

Stop issuing permits, have `current()` return `undefined`, and synchronously
invalidate outstanding leases. Stop new reservations before detaching the writer.
Drain in-flight operations before disconnecting the receiver or replacing its
generation. Keep durable links and sealed originals. On restart, reconcile
uncertain attempts individually. Never replay a queue of unconfirmed sends.

## Verify with synthetic data

Preview from the workspace root, then run the second command only in a clear
Docker window with the cached image.

```sh
bun scripts/verify-interchat-dispatch.ts
bun scripts/verify-interchat-dispatch.ts --execute
```

The verifier uses a marked disposable Postgres database and a synthetic receiver.
It checks rollback, competing writers, a lost commit result, appointment change
and recovery after a lost send result. Confirm removal of the marked container
even on failure. The exercise covers the application contract. Keep installed delivery
disabled until separate checks establish the receiver’s identity, production
access controls and isolation from workers.
