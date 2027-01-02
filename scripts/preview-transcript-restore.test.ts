import { describe, expect, test } from "bun:test";
import { runPreview } from "./preview-transcript-restore";

const selection = "--use-configured-database";
const sentinel = "sensitive-fixture";
const url = `postgres://${sentinel}@localhost/example`;
const counts = {
  affectedChats: 1,
  missingLines: 2,
  addedTurns: 3,
  renumberedTurns: 4,
  textChanges: 5,
  ambiguousTurns: 0,
  embeddings: 6,
  tokens: 7,
};
const report = {
  model: "text-embedding-3-small",
  conversations: 10,
  candidates: counts,
  workers: { ...counts, tokens: 42 },
  excluded: { unsupportedHarness: 1, pending: 2, missingData: 3, unsafe: 0 },
};
const configured = { backend: "postgres", source: "user", connectionString: url };
function fixture(failure?: string) {
  const events: string[] = [];
  function record(step: string) {
    events.push(step);
    if (failure === step) throw new Error(sentinel);
  }
  const client = { end: async () => record("close") };
  const deps = {
    load: async () => {
      record("load");
      return configured;
    },
    connect: (connection: string) => {
      record(connection === url ? "open" : "wrong database");
      return client;
    },
    preview: async (source: { $client: typeof client }) => {
      record(source.$client === client ? "preview" : "wrong client");
      return { ...report, payload: sentinel, workers: { ...report.workers, identifier: sentinel } };
    },
  };
  return { deps, events };
}

describe("transcript restore dry run", () => {
  test("help never loads configuration", async () => {
    const { deps, events } = fixture();
    const result = await runPreview(["--help"], async () => {
      events.push("runtime");
      return deps;
    });
    expect(result.code).toBe(0);
    expect(result.message).toContain(selection);
    expect(events).toEqual([]);
  });

  test("rejects missing, repeated, mixed and write arguments without loading or echoing them", async () => {
    const { deps, events } = fixture();
    for (const args of [
      [],
      [url],
      [selection, selection],
      [selection, "--help"],
      ["--write"],
      [selection, "--execute"],
      ["--execute", "--help"],
      [selection, `--url=${url}`],
      [selection, sentinel],
    ]) {
      const result = await runPreview(args, async () => {
        events.push("runtime");
        return deps;
      });
      expect(result.code).toBe(2);
      expect(result.message).toContain("--execute");
      expect(result.message).not.toContain(sentinel);
    }
    expect(events).toEqual([]);
  });

  test("sanitizes bootstrap failures before configuration is available", async () => {
    const result = await runPreview([selection], async () => {
      throw new Error(sentinel);
    });
    expect(result).toEqual({ code: 1, message: "Transcript preview failed." });
  });

  test("rejects defaults or unusable targets before connection", async () => {
    for (const override of [
      { source: "defaults" },
      { source: "" },
      { backend: "sqlite" },
      { connectionString: " " },
      { connectionString: sentinel },
      { connectionString: "postgres:///missing-host" },
      { connectionString: `${url}?database=other` },
      { connectionString: `${url}?%64atabase=other` },
      { connectionString: `${url}?host=other` },
      { connectionString: "postgres://host1,host2/scratch" },
      { connectionString: "postgres://login:unescaped@intermediate@host/scratch" },
      { connectionString: "postgres://host:0/scratch" },
      { connectionString: "postgres://host/scratch", pgPort: "6500" },
      { connectionString: `${url}?default_transaction_read_only=off` },
      { connectionString: `${url}?options=ignored` },
    ]) {
      const { deps, events } = fixture();
      const result = await runPreview([selection], {
        ...deps,
        load: async () => ({ ...configured, ...override }),
      });
      expect(result.code).toBe(1);
      expect(result.message).not.toContain(sentinel);
      expect(events).toEqual([]);
    }
  });

  test("returns only approved totals from the dedicated client after closing it", async () => {
    const { deps, events } = fixture();
    const result = await runPreview([selection], deps);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.message)).toEqual(report);
    expect(events).toEqual(["load", "open", "preview", "close"]);
  });

  test("does not relay malformed estimates or arbitrary model labels", async () => {
    for (const patch of [
      { model: sentinel },
      { conversations: NaN },
      { workers: { ...counts, tokens: sentinel } },
      { excluded: { ...report.excluded, unsafe: -1 } },
    ]) {
      const { deps, events } = fixture();
      const result = await runPreview([selection], {
        ...deps,
        preview: async () => ({ ...report, ...patch }) as typeof report,
      });
      expect(result.code).toBe(1);
      expect(result.message).not.toContain(sentinel);
      expect(events).toEqual(["load", "open", "close"]);
    }
  });

  test("closes every acquired client and exposes no partial output or exception details", async () => {
    for (const step of ["load", "open", "preview", "close"]) {
      const { deps, events } = fixture(step);
      const result = await runPreview([selection], deps);
      expect(result).toEqual({ code: 1, message: "Transcript preview failed." });
      expect(events).toEqual(
        step === "load"
          ? ["load"]
          : step === "open"
            ? ["load", "open"]
            : ["load", "open", "preview", "close"]
      );
    }
  });
});
