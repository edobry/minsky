import { describe, expect, test } from "bun:test";
import { checkWorkerCheckout } from "./worker-checkout";

const controller = {
  taskId: "mt#41",
  repository: "demo/project",
  sessionId: "control-41",
  root: "/work/control",
  scope: ["src/index.ts"],
};
const root = "/workspace/project";
const host = "build-worker";
const location = { host, root };
const revision = "a".repeat(40);
const live = {
  taskId: controller.taskId,
  sessionId: controller.sessionId,
  owner: "lead",
  version: "revision-read-independently",
};
const checkout = {
  ...location,
  repository: controller.repository,
  revision,
  runId: "assignment-1",
};
const binding = "minsky-worker";
const replaceMarker = "after replacement";
const writeMarker = "named writer";
const expected = {
  writeMarker,
  binding,
  replaceMarker,
  checkout,
  live,
  shellMarker: "shell-1",
  fileMarker: "tool-1",
  required: ["bun", "hooks"],
};
const bound = { ...location, binding };
const routes = {
  session_read_file: { ...bound, read: expected.shellMarker },
  session_write_file: { ...bound, before: expected.fileMarker, read: writeMarker },
  session_search_replace: { ...bound, before: writeMarker, read: replaceMarker },
  session_exec: { ...bound, read: expected.fileMarker },
};
const baseline = { index: "1".repeat(64), worktree: "2".repeat(64), probesAbsent: true };
const observed = {
  cleanup: { ...location, before: baseline, after: baseline },
  routes,
  checkout,
  live,
  shell: { ...location, read: expected.fileMarker },
  files: { ...location, read: expected.shellMarker },
  tools: { bun: "exercised", hooks: "exercised", memory_get: "unverified" },
};

function check(changes: Partial<typeof observed> = {}) {
  return checkWorkerCheckout(controller, { expected, observed: { ...observed, ...changes } });
}

describe("preparing a worker checkout", () => {
  test("uses the root exercised in both directions, including for the final scope", () => {
    expect(check()).toMatchObject({
      root,
      revision,
      scope: [`${root}/src/index.ts`],
      tools: { memory_get: "unverified" },
    });
  });

  test("independent endpoint challenges cannot be interchanged", () => {
    const swapped = { ...routes, session_search_replace: routes.session_write_file };
    expect(() => check({ routes: swapped })).toThrow(/session_search_replace/);
    expect(() =>
      checkWorkerCheckout(controller, {
        expected: { ...expected, replaceMarker: expected.fileMarker },
        observed,
      })
    ).toThrow(/distinct/i);
    expect(check()).toMatchObject({ binding });
  });

  test("each edit must show a fresh change from the previous marker", () => {
    for (const marker of [expected.shellMarker, expected.fileMarker, replaceMarker]) {
      expect(() =>
        checkWorkerCheckout(controller, {
          expected: { ...expected, writeMarker: marker },
          observed: {
            ...observed,
            routes: {
              ...routes,
              session_write_file: { ...routes.session_write_file, read: marker },
            },
          },
        })
      ).toThrow(/distinct/i);
    }
    for (const name of ["session_write_file", "session_search_replace"] as const) {
      for (const before of ["already present", routes[name].read, undefined]) {
        const stale = { ...routes, [name]: { ...routes[name], before } };
        expect(() => check({ routes: stale })).toThrow(new RegExp(name));
      }
    }
    expect(check().routes).toContain("session_write_file");
  });

  test("an earlier commit on the same branch cannot satisfy the request", () => {
    expect(() => check({ checkout: { ...checkout, revision: "b".repeat(40) } })).toThrow(
      /revision/i
    );
  });

  test("checks repository, owner, workspace, task and assignment separately", () => {
    expect(() => check({ checkout: { ...checkout, repository: "demo/other" } })).toThrow(
      /repository/i
    );
    expect(() => check({ checkout: { ...checkout, runId: "different" } })).toThrow(/run/i);
    expect(() => check({ live: { ...live, owner: "other" } })).toThrow(/owner/i);
    for (const key of ["sessionId", "taskId"]) {
      const wrong = { ...live, [key]: "unrelated" };
      expect(() =>
        checkWorkerCheckout(controller, {
          expected: { ...expected, live: wrong },
          observed: { ...observed, live: wrong },
        })
      ).toThrow(/workspace|task/i);
    }
  });

  test("a shared path string alone cannot identify the machine", () => {
    expect(() => check({ files: { ...observed.files, host: "control" } })).toThrow(/files/i);
    expect(() => check({ shell: { ...observed.shell, root: controller.root } })).toThrow(/shell/i);
    expect(() => check({ checkout: { ...checkout, root: "/other" } })).toThrow(/root/i);
  });

  test("requires a fresh exchange on resume, including the write back", () => {
    expect(() => check({ files: { ...observed.files, read: "old-shell" } })).toThrow(/marker/i);
    expect(() => check({ shell: { ...observed.shell, read: "old-file" } })).toThrow(/marker/i);
    expect(() =>
      checkWorkerCheckout(controller, {
        expected: { ...expected, fileMarker: expected.shellMarker },
        observed: { ...observed, shell: { ...location, read: expected.shellMarker } },
      })
    ).toThrow(/marker/i);
    expect(() => check({ live: { ...live, version: "earlier" } })).toThrow(/version/i);
    expect(() =>
      checkWorkerCheckout(controller, {
        expected,
        observed: { ...observed, live: null },
      })
    ).toThrow(/live/i);
    expect(check().root).toBe(root);
  });

  test("identifies exactly which required feature was missing or untested", () => {
    expect(() => check({ tools: { ...observed.tools, bun: "unavailable" } })).toThrow(
      /bun.*unavailable/i
    );
    expect(() => check({ tools: { ...observed.tools, hooks: "unverified" } })).toThrow(
      /hooks.*unverified/i
    );
    expect(() =>
      checkWorkerCheckout(controller, {
        expected: { ...expected, required: ["memory_get"] },
        observed,
      })
    ).toThrow(/memory_get.*unverified/i);
    expect(check({ tools: { ...observed.tools, memory_get: "unavailable" } }).root).toBe(root);
  });

  test("never maps a controller path or a parent reference into the worker", () => {
    for (const path of [
      "../outside.ts",
      "/work/control/edit.ts",
      "a/../../bad.ts",
      "a\\b.ts",
      "a//b.ts",
      "./a.ts",
      "x/../index.ts",
    ]) {
      expect(() =>
        checkWorkerCheckout({ ...controller, scope: [path] }, { expected, observed })
      ).toThrow(/scope/i);
    }
  });

  test("does not mistake missing or malformed evidence for a local request", () => {
    for (const incomplete of [undefined, {}, { expected }, { observed }]) {
      expect(() => checkWorkerCheckout(controller, incomplete)).toThrow(/evidence/i);
    }
    expect(() =>
      checkWorkerCheckout(controller, {
        expected: { ...expected, checkout: { ...checkout, revision: "abc" } },
        observed: { ...observed, checkout: { ...checkout, revision: "abc" } },
      })
    ).toThrow(/revision/i);
  });

  test("fails when the controller and checkout overlap, even if the observations agree", () => {
    for (const path of [controller.root, `${controller.root}/nested`, "/work"]) {
      expect(() =>
        checkWorkerCheckout(controller, {
          expected: { ...expected, checkout: { ...checkout, root: path } },
          observed: {
            ...observed,
            checkout: { ...checkout, root: path },
            shell: { ...observed.shell, root: path },
            files: { ...observed.files, root: path },
          },
        })
      ).toThrow(/controller/i);
    }
  });

  test("does not treat a similarly named sibling directory as the controller", () => {
    expect(
      checkWorkerCheckout(
        { ...controller, root: `${root}-control` },
        {
          expected,
          observed,
        }
      ).root
    ).toBe(root);
  });

  test("rejects blank identity, ambiguous markers and incomplete receipt fields", () => {
    for (const owner of ["", " ", "lead\nother"]) {
      const blank = { ...live, owner };
      expect(() =>
        checkWorkerCheckout(controller, {
          expected: { ...expected, live: blank },
          observed: { ...observed, live: blank },
        })
      ).toThrow(/owner/i);
    }
    expect(() =>
      checkWorkerCheckout(controller, {
        expected: { ...expected, shellMarker: "" },
        observed,
      })
    ).toThrow(/marker/i);
    expect(() =>
      checkWorkerCheckout(controller, {
        expected,
        observed: { ...observed, files: undefined },
      })
    ).toThrow(/files/i);
    expect(() =>
      checkWorkerCheckout(controller, {
        expected,
        observed: { ...observed, tools: {} },
      })
    ).toThrow(/bun.*unverified/i);
  });
  test("an agreed wrong repository cannot override the controller", () => {
    const other = { ...checkout, repository: "other/project" };
    expect(() =>
      checkWorkerCheckout(controller, {
        expected: { ...expected, checkout: other },
        observed: { ...observed, checkout: other },
      })
    ).toThrow(/repository/i);
  });

  test("missing optional tools do not become mandatory on an unrelated job", () => {
    for (const feature of ["memory_get", "memory_search", "workspace"]) {
      const tools = { ...observed.tools, [feature]: "unavailable" };
      const result = checkWorkerCheckout(controller, {
        expected,
        observed: { ...observed, tools },
      });
      expect(result.root).toBe(root);
      expect(() =>
        checkWorkerCheckout(controller, {
          expected: { ...expected, required: [feature] },
          observed: { ...observed, tools },
        })
      ).toThrow(new RegExp(`${feature}.*unavailable`));
    }
  });

  test("attributes work to the machine executing it, including the parent's repeat run", () => {
    const steps = [
      { name: "build", host: "mac" },
      { name: "test", host, durationMs: 19000 },
      { name: "test", host: "mac", durationMs: 120 },
      { name: "inspect", host: "third" },
    ] as const;
    const result = checkWorkerCheckout(controller, {
      expected: { ...expected, controllerHost: "mac" },
      observed: { ...observed, steps },
    });
    expect(result.steps).toEqual([
      { ...steps[0], location: "local" },
      { ...steps[1], location: "remote" },
      { ...steps[2], location: "local" },
      { ...steps[3], location: "unknown" },
    ]);
    expect(check().steps).toEqual([]);
  });

  test("unavailable timings do not prevent a verified checkout", () => {
    const result = checkWorkerCheckout(controller, {
      expected: { ...expected, controllerHost: host },
      observed: { ...observed, steps: [{ name: "test", host }] },
    });
    expect(result.steps).toEqual([{ name: "test", host, location: "local" }]);
  });

  test("rejects duplicate paths rather than silently changing the exact file list", () => {
    expect(() =>
      checkWorkerCheckout(
        { ...controller, scope: [...controller.scope, ...controller.scope] },
        { expected, observed }
      )
    ).toThrow(/scope/i);
  });
});
