import { describe, expect, test } from "bun:test";
import {
  checkoutCloveWorkspace,
  type CheckoutDependencies,
  type CheckoutRequest,
} from "./checkout";
import { checkTree } from "./seed";

const MAIN = "a".repeat(40);
const BRANCH = "b".repeat(40);
const OLD = "c".repeat(40);
const ID = "850e7ec7-2bc9-4d43-bb18-ce9ca0a04d5b";
const URL = "https://github.com/edobry/minsky.git";
const TASK = "task/mt-7";
const REQUEST: CheckoutRequest = {
  id: ID,
  repository: URL,
  branchName: TASK,
  recoverFromRemoteBranch: true,
};
const NEW = { ...REQUEST, recoverFromRemoteBranch: false };
const RESERVED = "reserved";
const ORDINARY = "ordinary";
const RETAINED = "retained";
const STOP = "stopped";
const MATCH = "matching-inputs";

function fixture() {
  const calls: string[] = [];
  const refs = { origin: URL, main: MAIN, branch: BRANCH as string | undefined };
  const deps: CheckoutDependencies = {
    async unreserved() {
      return !calls.includes(RESERVED);
    },
    async advertised() {
      return { ...refs };
    },
    async available() {
      return true;
    },
    host: {
      root: "/state/clove",
      profile: "1".repeat(32),
      lock() {
        return () => {};
      },
      async inspect() {
        return { main: MAIN, seeds: [{ sourceCommit: OLD, generation: ID }] };
      },
      async compare() {
        return MATCH;
      },
      save(record) {
        calls.push(record.state);
      },
      async build(seed) {
        calls.push(`build:${seed.sourceCommit}`);
      },
      async mount() {
        return {
          device: "/dev/disk4s1",
          volumeUUID: ID,
          backingId: "1:99",
          backingPath: "/images/worker",
        };
      },
      publish() {
        calls.push("publish");
      },
    },
    async restore(volume, target) {
      calls.push(`restore:${volume.sourceCommit}:${target.commit}`);
    },
    async verify() {
      calls.push("verify");
    },
    async prepare() {
      calls.push("prepare");
    },
  };
  return { calls, refs, deps };
}

describe("checkout of a private Clove workspace", () => {
  test("stays disabled unless the caller provides the local provider", async () => {
    expect(await checkoutCloveWorkspace(REQUEST)).toEqual({ status: ORDINARY, reason: "disabled" });
  });

  test("refuses a branch that moved since the recovery precondition before allocation", async () => {
    const { calls, deps } = fixture();
    const result = await checkoutCloveWorkspace({ ...REQUEST, expectedRemoteCommit: OLD }, deps);

    expect(result).toEqual({ status: STOP, reason: "target" });
    expect(calls).toEqual([]);
  });

  test("recovers the exact branch and waits for the caller before private preparation", async () => {
    const { deps, calls } = fixture();
    const result = await checkoutCloveWorkspace(REQUEST, deps);
    expect(calls).toEqual([RESERVED, "mounted", `restore:${OLD}:${BRANCH}`, "verify"]);
    if (result.status !== "checked-out") throw new Error("Expected a private checkout");
    expect(await result.prepare()).toEqual({ status: "prepared" });
    expect(calls.slice(-3)).toEqual(["verify", "prepare", "verify"]);
    expect(await result.prepare()).toMatchObject({ status: RETAINED });
    expect(calls.filter((call) => call === "prepare")).toHaveLength(1);
  });

  test("refuses handoff when the branch moves during explicit compilation", async () => {
    const { deps, refs } = fixture();
    const result = await checkoutCloveWorkspace(REQUEST, deps);
    if (result.status !== "checked-out") throw new Error("Expected a private checkout");
    await expect(result.confirm()).rejects.toThrow();
    expect(await result.prepare()).toEqual({ status: "prepared" });
    await result.confirm();

    refs.branch = OLD;
    await expect(result.confirm()).rejects.toThrow("moved");
  });

  test("reuses dependencies but starts a new branch at the new published main", async () => {
    const { deps, calls, refs } = fixture();
    refs.branch = undefined;
    const result = await checkoutCloveWorkspace(NEW, deps);
    expect(result.status).toBe("checked-out");
    expect(calls).toContain(`restore:${OLD}:${MAIN}`);
  });

  test("rejects a missing recovery branch, an unexpected branch or a substituted origin", async () => {
    const { deps, calls, refs } = fixture();
    expect((await checkoutCloveWorkspace(NEW, deps)).status).toBe(STOP);
    refs.branch = undefined;
    expect((await checkoutCloveWorkspace(REQUEST, deps)).status).toBe(STOP);
    refs.origin = "https://github.com/other/minsky";
    expect((await checkoutCloveWorkspace(NEW, deps)).status).toBe(STOP);
    expect(calls).toEqual([]);
  });

  test("only allows a file remote inside the isolated smoke root", async () => {
    const { refs, calls, deps } = fixture();
    const repository = "/private/tmp/minsky-clove-smoke-1234/published.git";
    refs.origin = repository;
    const request = { ...REQUEST, repository };
    expect((await checkoutCloveWorkspace(request, deps)).status).toBe(STOP);
    expect(calls).toEqual([]);
    const fixtureHost = { ...deps.host, root: "/private/tmp/minsky-clove-smoke-1234/clove" };
    expect((await checkoutCloveWorkspace(request, { ...deps, host: fixtureHost })).status).toBe(
      "checked-out"
    );
  });

  test("never builds from a local main that differs from the advertised one", async () => {
    const { refs, calls, deps } = fixture();
    refs.main = OLD;
    expect((await checkoutCloveWorkspace(REQUEST, deps)).status).toBe(ORDINARY);
    expect(calls).toEqual([]);
  });

  test("keeps changed branch inputs private and treats absent objects explicitly", async () => {
    const { deps, calls } = fixture();
    deps.host.compare = async () => "inputs-changed";
    expect((await checkoutCloveWorkspace(REQUEST, deps)).status).toBe(ORDINARY);
    deps.available = async () => false;
    expect(await checkoutCloveWorkspace(REQUEST, deps)).toMatchObject({
      status: ORDINARY,
      reason: "missing-reference-object",
    });
    expect(calls).toEqual([]);
  });

  test("a tree outside the seed policy falls back only with the original pin and no owner", async () => {
    const { refs, calls, deps } = fixture();
    deps.available = async () => {
      checkTree(`120000 blob ${BRANCH}\tlink\0`);
      return true;
    };
    expect(await checkoutCloveWorkspace(REQUEST, deps)).toMatchObject({
      status: ORDINARY,
      reason: "unsupported-tree",
      pin: { target: { main: MAIN, commit: BRANCH } },
    });
    expect(calls).toEqual([]);
    const unsupported = deps.available;
    deps.available = async (target) => {
      refs.branch = OLD;
      return unsupported(target);
    };
    expect(await checkoutCloveWorkspace(REQUEST, deps)).toMatchObject({
      status: STOP,
      reason: "target",
    });
    refs.branch = BRANCH;
    deps.available = async (target) => {
      calls.push(RESERVED);
      return unsupported(target);
    };
    expect(await checkoutCloveWorkspace(REQUEST, deps)).toMatchObject({ status: RETAINED });
  });

  test("an object inspection error is not a policy rejection or proof of a missing object", async () => {
    const { calls, deps } = fixture();
    deps.available = async () => {
      throw new Error("ls-tree failed");
    };
    expect(await checkoutCloveWorkspace(REQUEST, deps)).toMatchObject({
      status: STOP,
      reason: "reference-inspection",
    });
    expect(calls).toEqual([]);
  });

  test("stops if main moves during a missing reference check", async () => {
    const { refs, deps, calls } = fixture();
    refs.branch = undefined;
    deps.available = async () => {
      refs.main = OLD;
      return false;
    };
    expect(await checkoutCloveWorkspace(NEW, deps)).toMatchObject({
      status: STOP,
      reason: "target",
    });
    expect(calls).toEqual([]);
  });

  test.each(["main", "branch"] as const)(
    "stops if %s moves while an image inspection fails",
    async (ref) => {
      const { refs, deps, calls } = fixture();
      deps.host.inspect = async () => {
        refs[ref] = OLD;
        throw new Error("image unavailable");
      };
      expect(await checkoutCloveWorkspace(REQUEST, deps)).toMatchObject({
        status: STOP,
        reason: "target",
      });
      expect(calls).toEqual([]);
    }
  );

  test("carries the exact recovery pin across an ordinary handoff", async () => {
    const { refs, deps } = fixture();
    deps.available = async () => false;
    const checkout = await checkoutCloveWorkspace(REQUEST, deps);
    expect(checkout).toMatchObject({
      status: ORDINARY,
      pin: { target: { main: MAIN, commit: BRANCH } },
    });
    if (checkout.status !== ORDINARY || !checkout.pin) throw new Error("Missing fallback pin");
    refs.main = OLD;
    await expect(checkout.pin.confirm()).rejects.toThrow("moved");
  });

  test("only builds from published main when a previous install differs", async () => {
    const { calls, deps } = fixture();
    deps.host.compare = async (from) => (from === OLD ? "inputs-changed" : MATCH);
    expect((await checkoutCloveWorkspace(REQUEST, deps)).status).toBe("checked-out");
    expect(calls).toContain(`build:${MAIN}`);
  });

  test("returns promptly on contention and does not assume an earlier reservation is absent", async () => {
    const { deps, calls } = fixture();
    deps.host.lock = () => {
      throw new Error("busy");
    };
    expect((await checkoutCloveWorkspace(REQUEST, deps)).status).toBe(STOP);
    deps.unreserved = async () => false;
    expect((await checkoutCloveWorkspace(REQUEST, deps)).status).toBe(RETAINED);
    expect(calls).toEqual([]);
  });

  test("an overlapping profile operation stops before reporting an unallocated id as retained", async () => {
    const { deps, calls } = fixture();
    deps.profileBusy = async () => true;
    expect(await checkoutCloveWorkspace(REQUEST, deps)).toEqual({
      status: STOP,
      reason: "profile-lock",
    });
    expect(calls).toEqual([]);
  });

  test("keeps the profile lock from allocation through private restore", async () => {
    const { deps } = fixture();
    let held = 0;
    deps.host.lock = () => {
      if (held > 0) throw new Error("busy");
      held += 1;
      return () => {
        held -= 1;
      };
    };
    deps.restore = async () => {
      if (held === 0) throw new Error("released after allocation");
    };
    expect((await checkoutCloveWorkspace(REQUEST, deps)).status).toBe("checked-out");
  });

  test("only a successful registration releases a task claim, even after a mount", async () => {
    for (const fail of [true, false]) {
      const { deps, calls } = fixture();
      let pending: string | undefined;
      deps.reserveStart = (id) => {
        expect(calls).toEqual([]);
        pending = id;
        return () => {
          pending = undefined;
        };
      };
      if (fail) {
        deps.restore = async () => {
          throw new Error("checkout failed after mount");
        };
      }
      const result = await checkoutCloveWorkspace(REQUEST, deps);
      expect(pending).toBe(ID);
      if (fail) {
        expect(result.status).toBe(RETAINED);
        continue;
      }
      if (result.status !== "checked-out") throw new Error("Expected a mounted checkout");
      result.registered?.();
      expect(pending).toBeUndefined();
    }
  });

  test("retains work on a partial reservation or changed published target", async () => {
    const { refs, deps } = fixture();
    deps.restore = async () => {
      refs.branch = OLD;
    };
    expect((await checkoutCloveWorkspace(REQUEST, deps)).status).toBe(RETAINED);
    const fresh = fixture();
    fresh.deps.host.save = () => {
      throw new Error("sync failed");
    };
    expect((await checkoutCloveWorkspace(REQUEST, fresh.deps)).status).toBe(RETAINED);
  });

  test("records private preparation only after the final checkout proof", async () => {
    const { deps, calls } = fixture();
    deps.recordPrepared = async () => {
      calls.push("recorded");
    };
    const result = await checkoutCloveWorkspace(REQUEST, deps);
    if (result.status !== "checked-out") throw new Error("Missing checkout");
    await result.prepare();
    expect(calls.slice(-2)).toEqual(["verify", "recorded"]);

    const failed = fixture();
    failed.deps.verify = async (_volume, _target, phase) => {
      if (phase === "prepared") throw new Error("Worker changed");
    };
    failed.deps.recordPrepared = async () => {
      failed.calls.push("recorded");
    };
    const other = await checkoutCloveWorkspace(REQUEST, failed.deps);
    if (other.status !== "checked-out") throw new Error("Missing checkout");
    expect((await other.prepare()).status).toBe(RETAINED);
    expect(failed.calls).not.toContain("recorded");
  });

  test("refuses readiness when verification or the installer fails", async () => {
    const { deps } = fixture();
    const fail = async () => {
      throw new Error("private diagnostic");
    };
    deps.prepare = fail;
    const result = await checkoutCloveWorkspace(REQUEST, deps);
    if (result.status !== "checked-out") throw new Error("Expected a private checkout");
    expect(await result.prepare()).toEqual({ status: RETAINED, id: ID, reason: "prepare" });
    const fresh = fixture();
    fresh.deps.verify = fail;
    expect((await checkoutCloveWorkspace(REQUEST, fresh.deps)).status).toBe(RETAINED);
  });
});
