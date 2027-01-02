import { describe, expect, test } from "bun:test";
import {
  checkIdle,
  checkPublication,
  checkRemoval,
  operate,
  type GitEvidence,
  type LifecycleHost,
  type OwnerState,
} from "./lifecycle";

const HEAD = "a".repeat(40);
const NEWER = "b".repeat(40);
const BRANCH = "refs/heads/worker";
const PR = 73;
const ADVERTISED = `${HEAD}\t${BRANCH}\n`;
const REPO = "/mnt/repo";
const LOCAL: GitEvidence = {
  head: HEAD,
  refs: ADVERTISED,
  status: "",
  worktrees: `worktree ${REPO}\0HEAD ${HEAD}\0branch ${BRANCH}\0\0`,
  entries: `H 100644 ${HEAD} 0\tfile\0`,
  operations: [],
};
const DEVICE = "/dev/disk21s1";
const ID = "a2273489-2a12-4c12-b559-172fbc32772a";
const REMOVED = { removed: [ID], when_free: {}, trashed: [], removed_worktrees: [] };

function fixture() {
  let state: OwnerState = "mounted";
  let attached = true;
  let purged = false;
  let linked = true;
  const actions: string[] = [];
  const host: LifecycleHost = {
    state: () => state,
    check: async () => (attached ? DEVICE : undefined),
    transition(next) {
      actions.push(next);
      state = next;
    },
    async mount() {
      actions.push("mount");
      attached = true;
    },
    async provePublication() {
      checkPublication(LOCAL, REPO, ADVERTISED, PR);
    },
    async recheckLocal() {
      checkPublication(LOCAL, REPO, ADVERTISED, PR);
    },
    async proveIdle() {
      checkIdle("p19\nf5\n", 19, 5);
    },
    async checkPresence() {},
    async eject() {
      actions.push("eject");
      attached = false;
    },
    async verifyPurgeTool() {},
    async purge() {
      actions.push("purge");
      purged = true;
    },
    async checkGone() {
      if (!purged || attached) throw new Error("remaining allocation");
    },
    unlink() {
      linked = false;
    },
  };
  return {
    host,
    actions,
    linked: () => linked,
    detach: () => {
      attached = false;
    },
  };
}

describe("Clove workspace ownership", () => {
  test("reattaches just the owned volume without requiring a clean checkout", async () => {
    const { host, detach, actions } = fixture();
    detach();
    host.provePublication = async () => {
      throw new Error("dirty");
    };

    await operate("resume", host);
    await operate("resume", host);

    expect(actions).toEqual(["attaching", "mount", "mounted"]);
  });

  test("an unconfirmed remount remains unavailable for retry or removal", async () => {
    const { host, actions, detach } = fixture();
    detach();
    host.mount = async () => {};

    await expect(operate("resume", host)).rejects.toThrow("mount");
    await expect(operate("release", host)).rejects.toThrow("attaching");
    expect(actions).toEqual(["attaching"]);
  });

  test("keeps the release receipt across a failed database write", async () => {
    const { host, actions, linked } = fixture();

    await operate("release", host);
    await operate("release", host);

    expect(actions).toEqual(["releasing", "eject", "purge", "released"]);
    expect(linked()).toBe(false);
    await expect(operate("resume", host)).rejects.toThrow("released");
  });

  test("never requests purge on an already detached or missing mount", async () => {
    const { host, actions, detach } = fixture();
    detach();

    await expect(operate("release", host)).rejects.toThrow("mount");
    expect(actions).toEqual([]);
  });

  for (const stage of [
    "check",
    "proveIdle",
    "provePublication",
    "checkPresence",
    "eject",
    "verifyPurgeTool",
    "purge",
    "checkGone",
  ] as const) {
    test(`retains the owner and link on an inconclusive ${stage}`, async () => {
      const { host, actions, linked } = fixture();
      host[stage] = async () => {
        throw new Error("interrupted");
      };

      await expect(operate("release", host)).rejects.toThrow("interrupted");
      expect(linked()).toBe(true);
      expect(actions).not.toContain("released");
      if (stage !== "checkGone") expect(actions).not.toContain("purge");
      if (actions.includes("releasing")) {
        await expect(operate("release", host)).rejects.toThrow("releasing");
      }
    });
  }

  test("a new user during publication check prevents eject", async () => {
    const { host, actions } = fixture();
    host.provePublication = async () => {
      host.proveIdle = async () => {
        throw new Error("busy");
      };
    };

    await expect(operate("release", host)).rejects.toThrow("busy");
    expect(actions).toEqual([]);
  });

  test("a claim refreshed during publication keeps the mounted checkout available for retry", async () => {
    const { host, actions, linked } = fixture();
    let live = false;
    const publish = host.provePublication;
    host.provePublication = async () => {
      await publish();
      live = true;
    };
    host.checkPresence = async () => {
      if (live) throw new Error("active worker");
    };

    await expect(operate("release", host)).rejects.toThrow("active worker");
    expect(actions).toEqual([]);
    expect(host.state()).toBe("mounted");
    expect(linked()).toBe(true);

    live = false;
    host.provePublication = publish;
    await operate("release", host);
    expect(actions).toEqual(["releasing", "eject", "purge", "released"]);
  });

  test("checks presence after the last open-file probe and before recording intent", async () => {
    const { host, actions } = fixture();
    host.recheckLocal = async () => {
      host.proveIdle = async () => {
        host.checkPresence = async () => {
          throw new Error("unknown presence");
        };
      };
    };

    await expect(operate("release", host)).rejects.toThrow("unknown presence");
    expect(actions).toEqual([]);
  });

  test("an edit during the final disk verification prevents eject", async () => {
    const { host, actions } = fixture();
    host.recheckLocal = async () => {
      throw new Error("changed after publication");
    };

    await expect(operate("release", host)).rejects.toThrow("changed after publication");
    expect(actions).toEqual([]);
  });

  test("a remount after eject cannot lead to deferred deletion", async () => {
    const { host, actions } = fixture();
    host.eject = async () => {
      actions.push("eject");
    };

    await expect(operate("release", host)).rejects.toThrow("detach");
    expect(actions).toEqual(["releasing", "eject"]);
  });

  test("refuses purge if the image reattaches during the last tool verification", async () => {
    const { host, actions, linked } = fixture();
    host.verifyPurgeTool = async () => {
      host.check = async () => DEVICE;
    };

    await expect(operate("release", host)).rejects.toThrow("remounted");
    expect(actions).toEqual(["releasing", "eject"]);
    expect(linked()).toBe(true);
  });

  test("a replaced backing discovered after eject prevents purge", async () => {
    const { host, actions } = fixture();
    host.eject = async () => {
      host.check = async () => {
        throw new Error("backing");
      };
    };

    await expect(operate("release", host)).rejects.toThrow("backing");
    expect(actions).not.toContain("purge");
  });
});

describe("proof before disposal", () => {
  test("requires a positive open-file observation of only the probe descriptor", () => {
    checkIdle("p19\nf5\n", 19, 5);
    for (const response of ["", "p19\n", "p20\nf5\n", "p19\nf5\np20\nf1\n", "p19\nf5\nf6\n"]) {
      expect(() => checkIdle(response, 19, 5)).toThrow("idle");
    }
  });

  test("accepts the live branch or the exact PR head after branch deletion", () => {
    checkPublication(LOCAL, REPO, ADVERTISED, PR);
    const merged = `${HEAD}\trefs/pull/${PR}/head\n${NEWER}\trefs/heads/main\n`;
    checkPublication(LOCAL, REPO, merged, PR);
    expect(() => checkPublication(LOCAL, REPO, merged, PR + 1)).toThrow("published");
  });

  test("accepts a local main proved reachable from the published PR tip", () => {
    const main = `${"c".repeat(40)}\trefs/heads/main\n`;
    const refs = `${ADVERTISED}${main}`;
    const current = `${HEAD}\trefs/pull/${PR}/head\n${NEWER}\trefs/heads/main\n`;

    expect(() => checkPublication({ ...LOCAL, refs }, REPO, current, PR)).toThrow("published");
    checkPublication({ ...LOCAL, refs, mergedBranches: main }, REPO, current, PR);
  });

  test("does not trust stale tracking branches or a changed or malformed remote", () => {
    const refs = `${ADVERTISED}${HEAD}\trefs/remotes/origin/worker\n`;
    for (const remote of [
      "",
      "malformed",
      `${NEWER}\t${BRANCH}\n`,
      `${HEAD}\trefs/remotes/origin/worker\n`,
    ]) {
      expect(() => checkPublication({ ...LOCAL, refs }, REPO, remote, PR)).toThrow();
    }
  });

  test("blocks unpublished work, hidden changes, Git operations and alternate worktrees", () => {
    for (const change of [
      { head: NEWER },
      { status: "?? untracked" },
      { refs: `${ADVERTISED}${NEWER}\trefs/heads/second\n` },
      { refs: `${ADVERTISED}${NEWER}\trefs/tags/private\n` },
      { refs: `${ADVERTISED}${HEAD}\trefs/stash\n` },
      { worktrees: `${LOCAL.worktrees}worktree /second\0detached\0\0` },
      { entries: LOCAL.entries.replace("H ", "h ") },
      { entries: LOCAL.entries.replace("H ", "S ") },
      { entries: LOCAL.entries.replace("100644", "160000") },
      { operations: ["MERGE_HEAD"] },
      { operations: ["refs/heads/worker.lock"] },
    ]) {
      expect(() => checkPublication({ ...LOCAL, ...change }, REPO, ADVERTISED, PR)).toThrow();
    }
  });

  test("accepts only a purge receipt for this volume with nothing deferred", () => {
    checkRemoval(REMOVED, ID);
    for (const change of [
      { removed: ["other"] },
      { when_free: { [ID]: ["busy"] } },
      { trashed: [ID] },
      { removed_worktrees: [REPO] },
    ]) {
      expect(() => checkRemoval({ ...REMOVED, ...change }, ID)).toThrow("removal");
    }
  });
});
