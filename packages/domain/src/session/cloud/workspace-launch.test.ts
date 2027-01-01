import { expect, test } from "bun:test";
import {
  sendCloudWorkspaceAssignment,
  startCloudWorkspace,
  type ConfirmedCloudWorkspace,
  type CloudWorkspaceLaunchDeps,
} from "./workspace-launch";
import type {
  CloudWorkspaceSessionCallback,
  CodexWorkspaceProvider,
  CodexWorkspaceTurnResult,
} from "./workspace-provider";
import { verifiedAssignmentFromCheckoutContinuity } from "./workspace-launch-verify";
import {
  COMMIT_2,
  firstAssignmentContinuityFixture,
  makeLaunchVerifyFirstExpectation,
  makeLaunchVerifyObservation,
} from "./workspace-launch-verify.fixtures";

const conversationId = "11111111-2222-4333-8444-555555555555";
const otherId = "11111111-2222-4333-8444-555555555556";
const directory = "/trusted/project";
const target = {
  provider: "codex-cloud" as const,
  workspaceId: "workspace-one",
  environmentId: "env-one",
  initialLaunchId: "setup-one",
};
const pendingIdentity = { ...target, conversationId, setup: "pending" as const };
const confirmed = { ...target, conversationId, setup: "ready" as const };
const start = { target, directory, setupBrief: "setup only" };
const send = { workspaceId: target.workspaceId, directory, launchId: "assignment-one" };
const marker = "private fixture text";

function receipt(launchId: string): CodexWorkspaceTurnResult {
  return {
    launchId,
    conversationId,
    outcome: "completed",
    notificationFailed: false,
    requestedAtMs: 1,
    startedAtMs: 2,
    endedAtMs: 3,
    exitCode: 0,
    issues: [],
    turnStarted: true,
  };
}

type Stored = ConfirmedCloudWorkspace & { setup: "pending" | "ready" };

function fixture(saved: Stored | null = null) {
  const calls: string[] = [];
  const provider: CodexWorkspaceProvider = {
    provider: "codex-cloud",
    async start(request, announce) {
      calls.push("start");
      expect(request).toEqual({
        launchId: target.initialLaunchId,
        environmentId: target.environmentId,
        brief: "setup only",
        directory,
      });
      await announce({ launchId: request.launchId, conversationId });
      return receipt(request.launchId);
    },
    async connect(request) {
      calls.push("connect");
      expect(request).toEqual({ directory, conversationId });
      return { status: "connected", address: marker, alreadyConnected: true };
    },
    async send(request) {
      calls.push("send");
      expect(request).toEqual({
        directory,
        conversationId,
        launchId: send.launchId,
        brief: marker,
      });
      return receipt(request.launchId);
    },
  };
  const deps: CloudWorkspaceLaunchDeps = {
    provider,
    async reserve(request) {
      calls.push("reserve");
      return { kind: "reserved", workspaceId: request.workspaceId };
    },
    async confirm(workspace) {
      calls.push("confirm");
      saved = { ...workspace, setup: "pending" };
      return true;
    },
    async markReady(workspace) {
      calls.push("ready");
      if (saved?.setup !== "pending") return false;
      expect(saved).toEqual({ ...workspace, setup: "pending" });
      saved = { ...workspace, setup: "ready" };
      return true;
    },
    async load(id) {
      calls.push("load");
      return id === target.workspaceId ? saved : null;
    },
    async admit() {
      calls.push("admit");
      return true;
    },
    async verify(workspace, launchId, connection) {
      calls.push("verify");
      expect(connection.address).toBe(marker);
      return { workspace, launchId, brief: marker };
    },
  };
  return { deps, provider, calls, saved: () => saved };
}

test("only one controller may start the setup when proposed IDs differ", async () => {
  const { calls, deps } = fixture();
  let winner: string | undefined;
  deps.reserve = async ({ workspaceId }) => {
    if (winner) return { kind: "existing", workspaceId: winner };
    winner = workspaceId;
    return { kind: "reserved", workspaceId };
  };
  const rival = { ...target, workspaceId: "workspace-two", initialLaunchId: "setup-two" };
  const [one, two] = await Promise.all([
    startCloudWorkspace(start, deps),
    startCloudWorkspace({ ...start, target: rival }, deps),
  ]);
  expect(one.status).toBe("confirmed");
  expect(two).toEqual({ status: "existing", workspaceId: target.workspaceId });
  expect(calls).toEqual(["start", "confirm", "load", "ready"]);
});

test("persist the conversation before setup returns, once, ignoring late callbacks", async () => {
  const { calls, deps, provider, saved } = fixture();
  const late: CloudWorkspaceSessionCallback[] = [];
  provider.start = async ({ launchId }, callback) => {
    late.push(callback);
    const event = { launchId, conversationId };
    await Promise.all([callback(event), callback(event)]);
    expect(saved()).toEqual(pendingIdentity);
    return receipt(launchId);
  };
  const result = await startCloudWorkspace(start, deps);
  expect(result.status).toBe("confirmed");
  expect(late).toHaveLength(1);
  await late[0]?.({ launchId: target.initialLaunchId, conversationId: otherId });
  expect(saved()).toEqual(confirmed);
  expect(calls).toEqual(["reserve", "confirm", "load", "ready"]);
});

test("a second controller cannot dispatch during setup", async () => {
  const first = fixture();
  const identitySaved = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  first.provider.start = async ({ launchId }, announce) => {
    await announce({ launchId, conversationId });
    identitySaved.resolve();
    await finish.promise;
    return receipt(launchId);
  };
  const setup = startCloudWorkspace(start, first.deps);
  await identitySaved.promise;
  const second = fixture(first.saved());
  const answer = await sendCloudWorkspaceAssignment(send, second.deps);
  finish.resolve();
  expect((await setup).status).toBe("confirmed");
  expect(answer).toEqual({ status: "withheld" });
  expect(second.calls).toEqual(["load"]);
  expect(first.saved()).toEqual(confirmed);
});

test("withdrawn readiness prevents sending after verification", async () => {
  const { deps, calls } = fixture(confirmed);
  let reads = 0;
  deps.load = async () => (++reads === 1 ? confirmed : pendingIdentity);
  expect(await sendCloudWorkspaceAssignment(send, deps)).toEqual({ status: "withheld" });
  expect(calls).toEqual(["admit", "connect", "verify"]);
});

test("a lost readiness reply requires exact authoritative confirmation", async () => {
  for (const drift of [false, true]) {
    const { deps, calls } = fixture();
    const markReady = deps.markReady;
    const load = deps.load;
    deps.markReady = async (workspace) => {
      await markReady(workspace);
      throw new Error(marker);
    };
    deps.load = async (id) => {
      const row = await load(id);
      return drift && row?.setup === "ready" ? { ...row, conversationId: otherId } : row;
    };
    const result = await startCloudWorkspace(start, deps);
    expect(result.status).toBe(drift ? "uncertain" : "confirmed");
    expect(calls).toEqual(["reserve", "start", "confirm", "load", "ready", "load"]);
    expect(JSON.stringify(result)).not.toContain(marker);
  }
});

test.each(["denied", "interrupted"])("withhold work after a setup error (%s)", async (fault) => {
  const { deps, saved } = fixture();
  deps.markReady = async () => {
    if (fault === "interrupted") throw new Error(marker);
    return false;
  };
  const result = await startCloudWorkspace(start, deps);
  expect(result.status).toBe("uncertain");
  expect(JSON.stringify(result)).not.toContain(marker);
  expect(saved()).toEqual(pendingIdentity);
  const second = fixture(saved());
  expect(await sendCloudWorkspaceAssignment(send, second.deps)).toEqual({ status: "withheld" });
  expect(second.calls).toEqual(["load"]);
});

test("resume through fresh collaborators and recheck the target after live verification", async () => {
  const controller = fixture();
  await startCloudWorkspace(start, controller.deps);
  const { calls, deps } = fixture(controller.saved());
  const result = await sendCloudWorkspaceAssignment(send, deps);
  expect(calls).toEqual(["load", "admit", "connect", "verify", "load", "send"]);
  expect(result).toMatchObject({
    status: "turn_completed",
    evidence: { launchId: send.launchId, turnCompleted: true, establishes: { pushed: false } },
  });
  expect(JSON.stringify(result)).not.toContain(marker);
  expect(JSON.stringify(result)).not.toContain(directory);
});

test.each(["busy", "different", "lost", "provider", "directory", "environment"] as const)(
  "a refused or unresolved setup (%s) never calls a provider",
  async (failure) => {
    const { deps, calls } = fixture();
    deps.reserve = async () => {
      if (failure === "lost") throw new Error(marker);
      if (failure === "different") return { kind: "reserved", workspaceId: "other" };
      if (failure === "busy") return { kind: "busy" };
      calls.push("invalid reservation");
      return { kind: "reserved", workspaceId: target.workspaceId };
    };
    const input = { ...start, target: { ...target } };
    if (failure === "directory") input.directory = "not absolute";
    if (failure === "environment") input.target.environmentId = "";
    const result = await startCloudWorkspace(
      failure === "provider"
        ? { ...input, target: { ...target, provider: "claude-cloud" } }
        : input,
      deps
    );
    expect(result.status).not.toBe("confirmed");
    expect(JSON.stringify(result)).not.toContain(marker);
    expect(calls).toEqual([]);
  }
);

test.each(["lost", "different", "denied", "absent"] as const)(
  "confirm a lost reply only for an exact binding (%s)",
  async (caseName) => {
    const { deps, calls } = fixture(caseName === "lost" ? pendingIdentity : null);
    deps.confirm = async () => {
      if (caseName === "denied") return false;
      throw new Error(marker);
    };
    deps.load = async () => {
      if (caseName === "absent") return null;
      return caseName === "different"
        ? { ...pendingIdentity, initialLaunchId: "other" }
        : pendingIdentity;
    };
    const result = await startCloudWorkspace(start, deps);
    expect(result.status).toBe(caseName === "lost" ? "confirmed" : "uncertain");
    expect(calls).toEqual(
      caseName === "lost" ? ["reserve", "start", "ready"] : ["reserve", "start"]
    );
    expect(JSON.stringify(result)).not.toContain(marker);
  }
);

test.each(["wrong launch", "malformed", "conflict", "missing", "failed", "interrupted"] as const)(
  "incomplete setup (%s) never establishes an assignment",
  async (fault) => {
    const { deps, calls, provider, saved } = fixture();
    provider.start = async ({ launchId }, callback) => {
      if (fault !== "missing") {
        await callback({
          launchId: fault === "wrong launch" ? "other" : launchId,
          conversationId: fault === "malformed" ? marker : conversationId,
        });
      }
      if (fault === "conflict") await callback({ launchId, conversationId: otherId });
      if (fault === "interrupted") throw new Error(marker);
      return { ...receipt(launchId), notificationFailed: fault === "failed" };
    };
    const result = await startCloudWorkspace(start, deps);
    expect(result.status).toBe("uncertain");
    expect(calls.filter((step) => step === "confirm")).toHaveLength(
      ["missing", "wrong launch", "malformed"].includes(fault) ? 0 : 1
    );
    expect(calls).not.toContain("send");
    expect(calls).not.toContain("ready");
    const second = fixture(saved());
    expect(await sendCloudWorkspaceAssignment(send, second.deps)).toEqual({ status: "withheld" });
    expect(second.calls).toEqual(["load"]);
    expect(JSON.stringify(result)).not.toContain(marker);
  }
);

test("distinguish a clean provider refusal from a submitted turn", async () => {
  const { deps, provider, calls } = fixture();
  provider.start = async ({ launchId }) => ({
    launchId,
    requestedAtMs: 1,
    endedAtMs: 2,
    notificationFailed: false,
    turnStarted: false,
    exitCode: 1,
    issues: [],
    outcome: "provider_rejected",
  });
  expect((await startCloudWorkspace(start, deps)).status).toBe("rejected");
  expect(calls).toEqual(["reserve"]);
});

test.each([
  "missing",
  "changed",
  "denied",
  "previous",
  "offline",
  "wrong target",
  "lost access",
  "stale turn",
] as const)("withhold work after failed verification (%s)", async (fault) => {
  const { deps, calls, provider } = fixture(fault === "missing" ? null : confirmed);
  if (fault === "denied") deps.admit = async () => false;
  if (fault === "offline") {
    provider.connect = async () => ({ status: "failed", failedStep: "join", message: marker });
  }
  if (fault === "changed") {
    let reads = 0;
    deps.load = async () => (++reads === 1 ? confirmed : { ...confirmed, environmentId: "other" });
  }
  if (fault === "lost access") deps.verify = async () => null;
  if (fault === "wrong target" || fault === "stale turn") {
    deps.verify = async () => ({
      workspace: fault === "wrong target" ? { ...confirmed, conversationId: otherId } : confirmed,
      launchId: fault === "stale turn" ? "old" : send.launchId,
      brief: marker,
    });
  }
  const launchId = fault === "previous" ? target.initialLaunchId : send.launchId;
  const result = await sendCloudWorkspaceAssignment({ ...send, launchId }, deps);
  expect(calls).not.toContain("send");
  expect(calls).not.toContain("start");
  expect(result.status).not.toBe("turn_completed");
  expect(JSON.stringify(result)).not.toContain(marker);
});

test.each([
  {
    label: "verified observation",
    observation: () => firstAssignmentContinuityFixture().observation,
    expectSend: true,
  },
  {
    label: "conflicting revision",
    observation: () => makeLaunchVerifyObservation({ revision: COMMIT_2 }),
    expectSend: false,
  },
] as const)("checkout continuity gates dispatch (%s)", async ({ observation, expectSend }) => {
  const { deps, calls } = fixture(confirmed);
  const expectation = makeLaunchVerifyFirstExpectation();
  deps.verify = async (workspace, launchId, connection) => {
    calls.push("verify");
    expect(connection.address).toBe(marker);
    return verifiedAssignmentFromCheckoutContinuity(
      workspace,
      launchId,
      expectation,
      observation(),
      marker
    );
  };
  const result = await sendCloudWorkspaceAssignment(send, deps);
  if (expectSend) {
    expect(result.status).toBe("turn_completed");
    expect(calls).toEqual(["load", "admit", "connect", "verify", "load", "send"]);
  } else {
    expect(result).toEqual({ status: "withheld" });
    expect(calls).toEqual(["load", "admit", "connect", "verify"]);
  }
});

test("Claude connects on each assignment and acceptance never establishes completion", async () => {
  const { deps } = fixture();
  const sessionId = "session_abcdefghijklmnop";
  const claude = { ...target, provider: "claude-cloud" as const, environmentId: null };
  const calls: string[] = [];
  const result = {
    sessionId,
    exitCode: 0,
    notificationFailed: false,
    requestedAtMs: 1,
    endedAtMs: 2,
    issues: [],
  };
  deps.provider = {
    provider: "claude-cloud",
    async start({ launchId, environmentId }, callback) {
      expect(environmentId).toBeNull();
      await callback({ launchId, conversationId: sessionId });
      return { ...result, launchId, outcome: "created" };
    },
    async connect(request) {
      calls.push("connect");
      expect(request.conversationId).toBe(sessionId);
      return { status: "connected", address: marker, alreadyConnected: false };
    },
    async send({ launchId, conversationId: id }) {
      calls.push(launchId);
      expect(id).toBe(sessionId);
      return { ...result, launchId, outcome: "accepted" };
    },
  };
  expect((await startCloudWorkspace({ ...start, target: claude }, deps)).status).toBe("confirmed");
  for (const launchId of ["first", "second"]) {
    const answer = await sendCloudWorkspaceAssignment({ ...send, launchId }, deps);
    expect(answer).toMatchObject({
      status: "accepted",
      evidence: { launchId, turnCompleted: false },
    });
    expect(answer).not.toHaveProperty("evidence.providerTurnId");
  }
  expect(calls).toEqual(["connect", "first", "connect", "second"]);
});

test("a delayed Codex receipt cannot settle a new launch or a different conversation", async () => {
  const { deps, provider } = fixture(confirmed);
  const pending = Promise.withResolvers<CodexWorkspaceTurnResult>();
  const sent = Promise.withResolvers<void>();
  provider.send = async ({ launchId }) => {
    if (launchId === "first") {
      sent.resolve();
      return pending.promise;
    }
    if (launchId === "second") return receipt("first");
    return { ...receipt(launchId), conversationId: otherId };
  };
  const first = sendCloudWorkspaceAssignment({ ...send, launchId: "first" }, deps);
  await sent.promise;
  const second = await sendCloudWorkspaceAssignment({ ...send, launchId: "second" }, deps);
  pending.resolve(receipt("first"));
  expect(second).toMatchObject({ status: "uncertain", evidence: { launchId: "second" } });
  expect(await first).toMatchObject({ status: "turn_completed", evidence: { launchId: "first" } });
  expect((await sendCloudWorkspaceAssignment(send, deps)).status).toBe("uncertain");
});

test("a callback that the provider did not await is drained before returning", async () => {
  const { deps, provider, saved } = fixture();
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const save = deps.confirm;
  deps.confirm = async (workspace) => {
    entered.resolve();
    await resume.promise;
    return save(workspace);
  };
  provider.start = async ({ launchId }, announce) => {
    void announce({ launchId, conversationId });
    return receipt(launchId);
  };
  const result = startCloudWorkspace(start, deps);
  await entered.promise;
  expect(saved()).toBeNull();
  resume.resolve();
  expect((await result).status).toBe("confirmed");
  expect(saved()).toEqual(confirmed);
});

test("reject an invalid controller directory before reserving or admitting work", async () => {
  const { deps, calls } = fixture(confirmed);
  const invalid = "/trusted/project\n";
  const setup = await startCloudWorkspace({ ...start, directory: invalid }, deps);
  const sent = await sendCloudWorkspaceAssignment({ ...send, directory: invalid }, deps);
  expect(calls).toEqual([]);
  expect(setup.status).toBe("invalid");
  expect(sent.status).toBe("withheld");
});

test("a provider receipt cannot replace an early identity", async () => {
  const { deps, provider, saved } = fixture();
  provider.start = async ({ launchId }, announce) => {
    await announce({ launchId, conversationId });
    return { ...receipt(launchId), conversationId: otherId };
  };
  const result = await startCloudWorkspace(start, deps);
  expect(result.status).toBe("uncertain");
  expect(saved()).toEqual(pendingIdentity);
  const second = fixture(saved());
  expect(await sendCloudWorkspaceAssignment(send, second.deps)).toEqual({ status: "withheld" });
  expect(second.calls).toEqual(["load"]);
});

test.each(["\n", "\r", "\r\n", "\u2028", "\u2029"])(
  "reject a trailing line break %j",
  async (end) => {
    const { deps, calls } = fixture(confirmed);
    for (const key of ["workspaceId", "initialLaunchId", "environmentId"] as const) {
      const input = { ...start, target: { ...target, [key]: target[key] + end } };
      expect(await startCloudWorkspace(input, deps)).toEqual({ status: "invalid" });
    }
    for (const key of ["workspaceId", "launchId"] as const) {
      const input = { ...send, [key]: send[key] + end };
      expect(await sendCloudWorkspaceAssignment(input, deps)).toEqual({ status: "withheld" });
    }
    expect(calls).toEqual([]);
  }
);

test.each(["load", "admit", "connect", "verify", "send"] as const)(
  "a thrown %s never exposes private text or repeats submission",
  async (step) => {
    const { deps, provider, calls } = fixture(confirmed);
    const fail = async () => {
      calls.push("failed");
      throw new Error(marker);
    };
    if (step === "connect" || step === "send") provider[step] = fail;
    else deps[step] = fail;
    const result = await sendCloudWorkspaceAssignment(send, deps);
    expect(result.status).toBe(step === "send" ? "uncertain" : "withheld");
    expect(calls.filter((call) => call === "failed")).toHaveLength(1);
    expect(calls.at(-1)).toBe("failed");
    expect(JSON.stringify(result)).not.toContain(marker);
  }
);
