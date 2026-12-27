import { describe, expect, test } from "bun:test";
import { THROWAWAY_CLUSTER_NAME, whyDatabaseIsLive } from "./live-database";

const answering = (rows: unknown) => ({ unsafe: async () => rows });

describe("whyDatabaseIsLive", () => {
  test("only a server marked as a throwaway is not live", async () => {
    expect(await whyDatabaseIsLive(answering([{ name: THROWAWAY_CLUSTER_NAME }]))).toBeNull();
  });

  test.each([
    ["no name (the default)", [{ name: "" }]],
    ["another name (Debian's default)", [{ name: "17/main" }]],
    ["the mark with something added", [{ name: `${THROWAWAY_CLUSTER_NAME}-2` }]],
    ["a null name", [{ name: null }]],
    ["no rows", []],
    ["an answer that is not rows", undefined],
  ])("a server that answers with %s is live", async (_what, rows) => {
    expect(await whyDatabaseIsLive(answering(rows))).toContain("not marked as a throwaway");
  });

  test("a server that cannot answer is live", async () => {
    const failing = {
      unsafe: async () => {
        throw new Error("connection closed");
      },
    };
    expect(await whyDatabaseIsLive(failing)).toContain("did not say");
  });
});
