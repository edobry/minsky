import { expect, test } from "bun:test";
import {
  selectWorkspaceStartRoute,
  type WorkspaceStartRequest,
  type WorkspaceStartMatch,
} from "./start-route";

const local = { kind: "local" } as const;
const cloud = { kind: "matching-cloud", workspaceId: "ws-21" } as const;
const other = { kind: "other-cloud" } as const;
const invalid = { kind: "invalid" } as const;

function request(
  intent: WorkspaceStartRequest["intent"],
  records: readonly WorkspaceStartMatch[],
  recover = false
): WorkspaceStartRequest {
  return { intent, recover, lookup: { status: "available", records } };
}

test("a cloud row after a local row prevents local recovery", () => {
  expect(selectWorkspaceStartRoute(request("local", [local, cloud], true))).toEqual({
    route: "refused",
    reason: "conflict",
  });
});

test("only entirely local results continue to local preconditions", () => {
  for (const recover of [false, true]) {
    for (const records of [[], [local], [local, local]]) {
      expect(selectWorkspaceStartRoute(request("local", records, recover))).toEqual({
        route: "local",
      });
    }
    for (const row of [cloud, other, invalid]) {
      for (const records of [[row], [row, local], [local, row, local], [local, row]]) {
        expect(selectWorkspaceStartRoute(request("local", records, recover)).route).toBe("refused");
      }
    }
  }
});

test("only an explicit cloud start with a successful empty lookup reaches reservation", () => {
  expect(selectWorkspaceStartRoute(request("cloud", []))).toEqual({ route: "reserve" });
  for (const records of [
    [local],
    [other],
    [invalid],
    [cloud, cloud],
    [cloud, local],
    [other, cloud],
  ]) {
    expect(selectWorkspaceStartRoute(request("cloud", records)).route).toBe("refused");
  }
  for (const records of [[], [cloud], [local], [invalid], [other]]) {
    expect(selectWorkspaceStartRoute(request("cloud", records, true)).route).toBe("refused");
  }
});

test("a sole matching workspace only permits inspection, independent of confirmation", () => {
  for (const workspaceId of ["ws-pending", "acbf4d17-1ebb-4d65-a487-e3ed66a136fd"]) {
    const match = { ...cloud, workspaceId };
    expect(selectWorkspaceStartRoute(request("cloud", [match]))).toEqual({
      route: "inspect",
      workspaceId,
    });
  }
});

test("an unavailable lookup never means no existing workspace", () => {
  for (const intent of ["local", "cloud"] as const) {
    expect(
      selectWorkspaceStartRoute({ intent, recover: false, lookup: { status: "unavailable" } })
    ).toEqual({ route: "refused", reason: "unavailable" });
  }
});

test("malformed input cannot hide a match or leak record details", () => {
  const unsafe = "do-not-return-this-sentinel";
  const good = request("cloud", []);
  const malformed: unknown[] = [
    null,
    {},
    { ...good, intent: unsafe },
    { ...good, recover: 0 },
    { ...good, lookup: { status: "available" } },
    { ...good, lookup: { status: unsafe, records: [] } },
    { ...good, lookup: { status: "available", records: { length: 0 } } },
  ];
  for (const row of [
    null,
    { kind: unsafe },
    { ...local, workspaceId: unsafe },
    { kind: "matching-cloud" },
    ...["", " ", "ws-1\n", "../path", 1].map((workspaceId) => ({ ...cloud, workspaceId })),
  ]) {
    for (const intent of ["local", "cloud"]) {
      malformed.push({ intent, recover: false, lookup: { status: "available", records: [row] } });
    }
  }
  const sparse = new Array<WorkspaceStartMatch>(2);
  sparse[0] = local;
  malformed.push(request("local", sparse, true));
  for (const input of malformed) {
    expect(selectWorkspaceStartRoute(input as WorkspaceStartRequest)).toEqual({
      route: "refused",
      reason: "invalid",
    });
  }
});

test("does not mutate its input object", () => {
  const cases: WorkspaceStartRequest[] = [
    request("cloud", []),
    request("local", [local, local]),
    request("cloud", [{ ...cloud, workspaceId: "ws-pending" }]),
    request("local", [local, cloud], true),
    { intent: "cloud", recover: false, lookup: { status: "unavailable" } },
  ];
  for (const input of cases) {
    const before = structuredClone(input);
    selectWorkspaceStartRoute(input);
    expect(input).toEqual(before);
  }
});
