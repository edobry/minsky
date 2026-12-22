/**
 * Guards the port range `smoke-service-images.sh` picks from (mt#5767).
 *
 * The probe connects to the port before the service listens on it. If the port
 * is one the kernel also hands to outgoing connections, an attempt can connect
 * to itself and read its own request back as a malformed response.
 */

import { describe, expect, it } from "bun:test";
import { join } from "node:path";

/** Lowest port Linux uses for outgoing connections by default. */
const LINUX_OUTGOING_LOW = 32768;

const script = await Bun.file(join(import.meta.dir, "smoke-service-images.sh")).text();

describe("smoke-service-images.sh", () => {
  it("picks a port below Linux's default outgoing range", () => {
    const match = /^export PORT=\$\(\((\d+) \+ RANDOM % (\d+)\)\)$/m.exec(script);
    expect(match).not.toBeNull();

    const lowest = Number(match?.[1]);
    const highest = lowest + Number(match?.[2]) - 1;

    expect(lowest).toBeGreaterThanOrEqual(1024);
    expect(highest).toBeLessThan(LINUX_OUTGOING_LOW);
  });
});
