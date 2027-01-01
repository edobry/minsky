/** Only for the disposable working-memory verifier's three single-connection clients. */
import assert from "node:assert/strict";
import type postgres from "postgres";
import { TEXT_LIMIT } from "@minsky/domain/compact-note/after-compaction";
import type {
  Brief,
  Host,
  Permission,
  Result,
} from "@minsky/domain/memory/working-memory/contract";
import { createWorkingMemory } from "@minsky/domain/memory/working-memory/service";

interface Race {
  reader: postgres.Sql;
  writer: postgres.Sql;
  observer: postgres.Sql;
  scope: Permission["scope"];
  successor: Permission["owner"];
  host: Host;
  timeoutMs: number;
}

async function pid(client: postgres.Sql): Promise<number> {
  const [row] = await client`SELECT pg_backend_pid() AS pid`;
  assert.ok(row && Number.isSafeInteger(row.pid));
  return row.pid;
}

// Time only limits the test. A successful observation requires the exact wait edge.
async function blocked(race: Race, waiter: number, blocker: number) {
  const deadline = performance.now() + race.timeoutMs;
  do {
    const [status] = await race.observer`
      SELECT ${blocker}::int = ANY(pg_blocking_pids(${waiter}::int)) AS waiting`;
    if (status?.waiting === true) return;
    await Bun.sleep(10);
  } while (performance.now() < deadline);
  throw new Error("Competing appointment change did not block");
}

function replaceOwner(tx: postgres.TransactionSql, race: Race) {
  const { projectId, assignmentId } = race.scope;
  return tx.unsafe(
    `UPDATE fixture_appointments SET holder = $1::text::jsonb
     WHERE project_id = $2::uuid AND assignment_id = $3::uuid`,
    [JSON.stringify(race.successor), projectId, assignmentId]
  );
}

/** Make the appointment change commit between unlock and the cached caller's return. */
export async function senderFirst(race: Race) {
  const { host, reader, writer } = race;
  const [reading, writing] = await Promise.all([pid(reader), pid(writer)]);
  const events: string[] = [];
  let change: Promise<number> | undefined;
  const run = createWorkingMemory({
    ...host,
    repository: {
      async run(permit, fresh, decide) {
        const receipt = await host.repository.run(permit, fresh, (head, resolve) =>
          decide(head, async () => {
            const view = await resolve();
            change = writer
              .begin(async (tx) => (await replaceOwner(tx, race)).count)
              .then(
                (count) => {
                  events.push("withdrawn");
                  return count;
                },
                () => -1
              );
            await blocked(race, writing, reading);
            events.push("waiting");
            return view;
          })
        );
        assert.equal(await change, 1);
        return receipt;
      },
    },
    deliver(brief) {
      if (!host.deliver(brief)) return false;
      events.push("received");
      return true;
    },
  });
  const receipt = await run({ action: "resume" });
  assert.equal(await change, 1);
  assert.deepEqual(events, ["waiting", "received", "withdrawn"]);
  return receipt;
}

/** A sender already bound to the previous holder must recheck after waiting. */
export async function withdrawalFirst(race: Race) {
  const { host, reader, writer } = race;
  const [reading, writing] = await Promise.all([pid(reader), pid(writer)]);
  const send = createWorkingMemory(host);
  let receipt: Promise<Result> | undefined;
  try {
    await writer.begin(async (tx) => {
      assert.equal((await replaceOwner(tx, race)).count, 1);
      receipt = send({ action: "resume" });
      await blocked(race, reading, writing);
    });
  } finally {
    // On a failed observation, let rollback release the reader before closing the clients.
    await receipt;
  }
  assert.deepEqual(await receipt, { state: "verify" });
}

/** Compare the private handoff separately from the operation receipt. */
export function checkBrief(
  received: Brief[] | undefined,
  revision: number | undefined,
  facts: unknown,
  position: unknown
) {
  const packet = received?.[0];
  assert.ok(received?.length === 1 && packet?.state === "resumed" && packet.revision === revision);
  assert.deepEqual(packet.facts, facts);
  assert.deepEqual(packet.position, position);
  assert.match(packet.warning, /[Rr]echeck permissions and running work/);
  assert.ok(Buffer.byteLength(JSON.stringify(packet), "utf8") <= TEXT_LIMIT);
}
