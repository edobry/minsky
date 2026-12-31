import { describe, expect, test } from "bun:test";
import { runContenders, silent } from "./memory-study-receipt";

function participant(log: string[], ready: boolean, clean = true) {
  return {
    ready: Promise.resolve(ready),
    done: Promise.resolve(clean).then((ok) => {
      log.push("exit");
      return ok;
    }),
    run() {
      log.push("start");
    },
    cancel() {
      log.push("cancel");
    },
  };
}

describe("Private memory comparison witnesses", () => {
  test("a private process must close both output pipes without writing any bytes", async () => {
    for (const mode of ["quiet", "diagnostic", "broken"] as const) {
      const pipe = new ReadableStream<Uint8Array>({
        start(controller) {
          if (mode === "broken") {
            controller.error(new Error("PRIVATE-ERROR"));
            return;
          }
          if (mode === "diagnostic")
            controller.enqueue(new TextEncoder().encode("PRIVATE-BODY PRIVATE-ROW PRIVATE-COUNT"));
          controller.close();
        },
      });
      expect(await silent(pipe)).toBe(mode === "quiet");
    }
  });

  test("a failed second launch cancels the first witness and waits for exit", async () => {
    const log: string[] = [];
    const exit = Promise.withResolvers<boolean>();
    let attempts = 0;
    const run = runContenders(2, () => {
      if (attempts++ > 0) throw new Error("launch failed");
      return {
        ...participant([], true),
        done: exit.promise.then((ok) => {
          log.push("exit");
          return ok;
        }),
        cancel() {
          log.push("cancel");
          exit.resolve(false);
        },
      };
    });
    await expect(run).rejects.toThrow("launch failed");
    expect(log).toEqual(["cancel", "exit"]);
  });

  test("a missing ready signal cancels the group and preserves the readiness failure", async () => {
    const log: string[] = [];
    let calls = 0;
    await expect(runContenders(2, () => participant(log, ++calls === 1, false))).rejects.toThrow(
      "Readiness missing"
    );
    expect(log.filter((event) => event === "cancel")).toHaveLength(2);
    expect(log).not.toContain("start");
  });

  test("a complete start still requires every output and exit to be clean", async () => {
    const log: string[] = [];
    await expect(runContenders(2, () => participant(log, true, false))).rejects.toThrow(
      "Unverified child"
    );
    expect(log.filter((event) => event === "start")).toHaveLength(2);
    expect(log).not.toContain("cancel");
  });

  test("success waits for the last child", async () => {
    const log: string[] = [];
    const last = Promise.withResolvers<boolean>();
    const started = Promise.withResolvers<void>();
    const run = runContenders(1, () => ({
      ...participant(log, true),
      run: () => started.resolve(),
      done: last.promise.then((ok) => {
        log.push("last");
        return ok;
      }),
    })).then(() => {
      log.push("settled");
    });
    await started.promise;
    last.resolve(true);
    await run;
    expect(log.slice(-2)).toEqual(["last", "settled"]);
  });
});
