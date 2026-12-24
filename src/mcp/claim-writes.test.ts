import { expect, test } from "bun:test";
import { ClaimWrites } from "./claim-writes";

test("settled() waits for every open write, and a write that fails rejects nobody", async () => {
  const writes = new ClaimWrites();
  const slow = Promise.withResolvers<void>();
  writes.follow(slow.promise, "tasks.status.set");
  writes.follow(Promise.reject(new Error("made-up write error")), "tasks.edit");

  let settled = false;
  const waiting = writes.settled().then(() => {
    settled = true;
  });
  // A turn of the event loop: everything that does not wait for the slow write is done by then.
  await new Promise((resolve) => setImmediate(resolve));
  expect(settled).toBe(false);

  slow.resolve();
  await waiting;
  expect(settled).toBe(true);
});
