#!/usr/bin/env bun
/**
 * Shows why a test server on a kernel-chosen port must name 127.0.0.1.
 *
 * Holds a few listeners on 127.0.0.1 that answer `not found`, the way another
 * program on the same machine would. Then asks the kernel for a port again and
 * again, first with no host (the wildcard address) and then on 127.0.0.1, and
 * counts how often the kernel hands out a port number that is already held.
 *
 * Observed on macOS 27 with Bun 1.5.0: the wildcard listener gets a held port
 * number about once each time the kernel's port counter comes round, and a
 * request to `127.0.0.1:<port>` is then answered by the holder. The listener on
 * 127.0.0.1 never gets one. The kernel hands out ports in sequence, so a run
 * needs one full round of the range (about 16,000 listens) to say anything.
 *
 * Touches nothing but loopback sockets in this process. Takes about a minute.
 *
 *   bun scripts/verify-loopback-port-collision.ts
 *
 * Exit 0: the wildcard listener collided and the loopback listener did not.
 * Exit 1: the loopback listener collided, so naming 127.0.0.1 is not enough.
 * Exit 2: no collision either way; this kernel does not show the fault.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";

const LOOPBACK = "127.0.0.1";
const HOLDERS = 48;
/** More than one full round of the 49152-65535 range. */
const ATTEMPTS = 18_000;
const REQUEST_TIMEOUT_MS = 5_000;

interface Outcome {
  attempts: number;
  collisions: number;
  /** What a request to 127.0.0.1 got on the first collision. */
  firstAnswer?: string;
}

function listenOnce(
  host: string | undefined
): Promise<{ server: http.Server; bound: AddressInfo }> {
  const server = http.createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end('{"status":"mine"}');
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    const onListening = () => resolve({ server, bound: server.address() as AddressInfo });
    if (host === undefined) server.listen(0, onListening);
    else server.listen(0, host, onListening);
  });
}

async function probe(host: string | undefined, held: Set<number>): Promise<Outcome> {
  const outcome: Outcome = { attempts: 0, collisions: 0 };
  for (let i = 0; i < ATTEMPTS; i++) {
    const { server, bound } = await listenOnce(host);
    outcome.attempts++;
    if (held.has(bound.port)) {
      outcome.collisions++;
      if (outcome.firstAnswer === undefined) {
        const res = await fetch(`http://${LOOPBACK}:${bound.port}/api/anything`, {
          method: "POST",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        const text = await res.text();
        outcome.firstAnswer =
          `listener bound ${bound.address} port ${bound.port}; ` +
          `POST http://${LOOPBACK}:${bound.port} got ${res.status} ${JSON.stringify(text)}`;
      }
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  return outcome;
}

function report(label: string, outcome: Outcome): void {
  console.log(
    `${label}: ${outcome.collisions} held port(s) handed out in ${outcome.attempts} listens`
  );
  if (outcome.firstAnswer !== undefined) console.log(`  ${outcome.firstAnswer}`);
}

const holders = Array.from({ length: HOLDERS }, () =>
  Bun.serve({
    hostname: LOOPBACK,
    port: 0,
    fetch: () => new Response("not found", { status: 404 }),
  })
);
const held = new Set(holders.flatMap((holder) => (holder.port === undefined ? [] : [holder.port])));
console.log(`holding ${held.size} ports on ${LOOPBACK}, each answering "not found"`);

try {
  const wildcard = await probe(undefined, held);
  report("listen(0) with no host", wildcard);
  const loopback = await probe(LOOPBACK, held);
  report(`listen(0, "${LOOPBACK}")`, loopback);

  if (loopback.collisions > 0) {
    console.log("FAIL: a listener on 127.0.0.1 was handed a held port");
    process.exitCode = 1;
  } else if (wildcard.collisions === 0) {
    console.log("INCONCLUSIVE: no collision either way on this kernel");
    process.exitCode = 2;
  } else {
    console.log("PASS: only the wildcard listener is handed a held port");
  }
} finally {
  await Promise.all(holders.map((holder) => holder.stop(true)));
}
