import { describe, expect, test } from "bun:test";
import { createMcpTransportRecord } from "./transport-locality";

describe("createMcpTransportRecord", () => {
  test("starts empty and accumulates every transport recorded", () => {
    const record = createMcpTransportRecord();
    expect([...record.transports()]).toEqual([]);
    record.record("stdio");
    record.record("http");
    record.record("stdio");
    expect([...record.transports()].sort()).toEqual(["http", "stdio"]);
  });

  test("a returned set cannot alter the record", () => {
    const record = createMcpTransportRecord();
    record.record("stdio");
    (record.transports() as Set<string>).add("http");
    expect([...record.transports()]).toEqual(["stdio"]);
  });
});
