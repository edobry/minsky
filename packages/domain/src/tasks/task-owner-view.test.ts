import { describe, expect, test } from "bun:test";
import { WORK_PACKAGE_KIND } from "../storage/schemas/work-package-schema";
import { TaskStatus } from "./taskConstants";
import { taskOwnerView } from "./task-owner-view";

type OwnerTask = Parameters<typeof taskOwnerView>[0];
type OwnerBinding = NonNullable<Parameters<typeof taskOwnerView>[1]>;

const PROJECT = "project-a";
const PACKAGE_CLAIMED_AT = new Date("2026-01-01T10:00:00Z");
const BOUND_AT = new Date("2026-01-02T10:00:00Z");
const INVALID_DATE = new Date(Number.NaN);

const CLAIMING = [TaskStatus.IN_PROGRESS, TaskStatus.BLOCKED, TaskStatus.IN_REVIEW];
const NOT_CLAIMING = [
  TaskStatus.TODO,
  TaskStatus.PLANNING,
  TaskStatus.READY,
  TaskStatus.DONE,
  TaskStatus.CLOSED,
];
const UNRECOGNIZED = [null, "", "COMPLETED", "in-progress", "toString"];

function taskWith(overrides: Partial<OwnerTask> = {}): OwnerTask {
  return {
    status: TaskStatus.IN_PROGRESS,
    kind: "implementation",
    projectId: PROJECT,
    claimedAt: null,
    ...overrides,
  };
}

function packageWith(overrides: Partial<OwnerTask> = {}): OwnerTask {
  return taskWith({ kind: WORK_PACKAGE_KIND, claimedAt: PACKAGE_CLAIMED_AT, ...overrides });
}

function bindingWith(overrides: Partial<OwnerBinding> = {}): OwnerBinding {
  // A plausible owner ID alone cannot identify a recipient. Give the positive
  // cases the reference for this exact address, including the provider.
  const address = {
    projectId: PROJECT,
    harness: "codex" as const,
    agentSessionId: "01920c42-f991-7abe-bbe2-a8f6f349cb27",
    claimedAt: BOUND_AT,
    ...overrides,
  };
  const tuple = [
    "minsky:conversation:v1",
    address.projectId,
    address.harness,
    address.agentSessionId,
  ];
  const conversationId = new Bun.CryptoHasher("sha256").update(JSON.stringify(tuple)).digest("hex");
  return { conversationId, ...address };
}

/** Stored rows can hold values the types rule out. */
function storedBinding(overrides: Record<string, unknown>): OwnerBinding {
  return { ...bindingWith(), ...overrides } as OwnerBinding;
}

// toStrictEqual throughout: toEqual would accept a key that is present but undefined.
describe("taskOwnerView", () => {
  describe("ownership data unavailable", () => {
    test.each([...CLAIMING, ...NOT_CLAIMING, ...UNRECOGNIZED])(
      "says nothing about the owner in status %p",
      (status) => {
        expect(taskOwnerView(taskWith({ status }))).toStrictEqual({});
      }
    );

    test("keeps the claim time of an active work package", () => {
      expect(taskOwnerView(packageWith())).toStrictEqual({ claimedAt: PACKAGE_CLAIMED_AT });
    });
  });

  describe("no binding recorded", () => {
    test.each(NOT_CLAIMING)("reports no owner in status %p", (status) => {
      expect(taskOwnerView(taskWith({ status }), null)).toStrictEqual({
        ownerConversationId: null,
      });
    });

    test.each([...CLAIMING, ...UNRECOGNIZED])(
      "does not report status %p as unclaimed",
      (status) => {
        expect(taskOwnerView(taskWith({ status }), null)).toStrictEqual({});
      }
    );

    test("keeps the claim time of an active work package without naming an owner", () => {
      expect(taskOwnerView(packageWith(), null)).toStrictEqual({ claimedAt: PACKAGE_CLAIMED_AT });
    });
  });

  describe("historical claim time", () => {
    test.each([...NOT_CLAIMING, TaskStatus.BLOCKED, TaskStatus.IN_REVIEW, ...UNRECOGNIZED])(
      "is hidden on a work package in status %p",
      (status) => {
        expect(taskOwnerView(packageWith({ status }))).not.toHaveProperty("claimedAt");
        expect(taskOwnerView(packageWith({ status }), null)).not.toHaveProperty("claimedAt");
      }
    );

    test.each(["implementation", "umbrella", "state-ops", null, undefined])(
      "is hidden on kind %p",
      (kind) => {
        expect(taskOwnerView(packageWith({ kind }), null)).toStrictEqual({});
      }
    );

    test.each([null, undefined, INVALID_DATE])("is hidden when it is %p", (claimedAt) => {
      expect(taskOwnerView(packageWith({ claimedAt }), null)).toStrictEqual({});
    });
  });

  describe("verified binding", () => {
    test.each(CLAIMING)("shows owner, address and claim time in status %p", (status) => {
      const binding = bindingWith();
      expect(taskOwnerView(taskWith({ status }), binding)).toStrictEqual({
        ownerConversationId: binding.conversationId,
        ownerAddress: {
          conversationId: binding.conversationId,
          harness: binding.harness,
          agentSessionId: binding.agentSessionId,
        },
        claimedAt: BOUND_AT,
      });
    });

    // The same native ID can exist on two providers. Each part can be valid
    // on its own and still point to somebody other than the task owner.
    test.each([
      ["provider", { harness: "claude_code" }],
      ["project", { projectId: "project-b" }],
      ["native address", { agentSessionId: "fixture-a" }],
      ["reference", { conversationId: "0".repeat(64) }],
    ] as const)("hides an address that disagrees with its %s", (_field, change) => {
      const binding = { ...bindingWith(), ...change };
      const task = taskWith({ projectId: binding.projectId });
      expect(taskOwnerView(task, binding)).toStrictEqual({});
    });

    test("rejects a different Codex conversation even when only the case changed", () => {
      const binding = bindingWith({ agentSessionId: "Fixture-a" });
      const wrong = { ...binding, agentSessionId: "fixture-a" };
      expect(taskOwnerView(taskWith(), wrong)).toStrictEqual({});
    });

    test("shows a Claude Code address", () => {
      const view = taskOwnerView(taskWith(), bindingWith({ harness: "claude_code" }));
      expect(view.ownerAddress?.harness).toBe("claude_code");
    });

    test("uses the binding's time instead of the work package's own", () => {
      expect(taskOwnerView(packageWith(), bindingWith()).claimedAt).toEqual(BOUND_AT);
    });

    test.each([INVALID_DATE, null, undefined, "2026-01-02"])(
      "omits an unusable binding time %p without substituting the package's",
      (claimedAt) => {
        const view = taskOwnerView(packageWith(), storedBinding({ claimedAt }));
        expect(view.ownerConversationId).toBe(bindingWith().conversationId);
        expect(view).not.toHaveProperty("claimedAt");
      }
    );

    test.each([...NOT_CLAIMING, ...UNRECOGNIZED])("hides a leftover claim in %p", (status) => {
      expect(taskOwnerView(packageWith({ status }), bindingWith())).toStrictEqual({});
    });

    test.each([
      ["another project", "project-b", PROJECT],
      ["no task project", null, PROJECT],
      ["an unread task project", undefined, PROJECT],
      ["blank projects", " ", " "],
      ["empty projects", "", ""],
    ])("hides the claim with %s", (_case, taskProject, bindingProject) => {
      const task = packageWith({ projectId: taskProject });
      const binding = bindingWith({ projectId: bindingProject });
      expect(taskOwnerView(task, binding)).toStrictEqual({});
    });

    test("reports the exact non-UUID Codex address and checks the provider", () => {
      const agentSessionId = "Fixture-a";
      const binding = bindingWith({ agentSessionId });
      expect(taskOwnerView(taskWith(), binding)).toMatchObject({
        ownerConversationId: binding.conversationId,
        ownerAddress: { harness: "codex", agentSessionId },
      });
      expect(
        taskOwnerView(taskWith(), bindingWith({ harness: "claude_code", agentSessionId }))
      ).toStrictEqual({});
    });

    test.each([
      ["conversationId", ""],
      ["conversationId", null],
      ["conversationId", "not-a-reference"],
      ["agentSessionId", ""],
      ["agentSessionId", undefined],
      // A hyphenated Codex ID is valid. Paths and worker addresses are not.
      ["agentSessionId", "not/an/id"],
      ["agentSessionId", "agent-a1234567890abcdef"],
      ["harness", ""],
      ["harness", null],
      ["harness", "claude_desktop"],
    ])("hides the claim when %s is %p", (field, value) => {
      expect(taskOwnerView(packageWith(), storedBinding({ [field]: value }))).toStrictEqual({});
    });
  });

  test("never reads the legacy holder or metadata", () => {
    const task = { ...taskWith(), claimedBy: "legacy", metadata: { owner: "legacy" } };
    expect(taskOwnerView(task, null)).toStrictEqual({});
  });

  test("repeated reads agree, leave the inputs alone and share no mutable date", () => {
    const task = Object.freeze(packageWith());
    const binding = Object.freeze(bindingWith({ claimedAt: new Date(BOUND_AT) }));

    const first = taskOwnerView(task, binding);
    expect(taskOwnerView(task, binding)).toStrictEqual(first);

    first.claimedAt?.setTime(0);
    expect(binding.claimedAt).toEqual(BOUND_AT);
    expect(taskOwnerView(task, binding).claimedAt).toEqual(BOUND_AT);
  });
});
