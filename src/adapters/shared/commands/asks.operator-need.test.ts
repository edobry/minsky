import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { FakeAskRepository } from "@minsky/domain/ask/repository";
import { sharedCommandRegistry } from "../command-registry";
import { registerAsksCommands } from "./asks";

const DECISION = {
  kind: "direction.decide",
  title: "Which label should the exporter show?",
  question:
    "The export dialog needs a public name for the saved report format. Which do you prefer?",
  options: [
    { label: "Workbook", value: "workbook" },
    { label: "Ledger", value: "ledger" },
  ],
  parentTaskId: "mt#24",
  whyNotCovered: 'The request was "let people export a saved report" and names no label.',
  classifierVersion: "v1",
  callerActorId: "com.openai.codex:conv:60f94df4-2d81-42f7-a64a-84aadfc544ca",
} as const;

const NEED = {
  whyOperator: "This sets a name customers will see in every export.",
  whyNow: "The export dialog is ready for release and its label is the last open decision.",
};

function unregister() {
  for (const { id } of sharedCommandRegistry.getAllCommands()) {
    if (id.startsWith("asks.")) sharedCommandRegistry.unregisterCommand(id);
  }
}

function command() {
  const create = sharedCommandRegistry.getCommand("asks.create");
  if (!create) throw new Error("Missing registered command");
  return {
    validate: async (params: object) => create.validate?.(params as never, {} as never),
    send: async (params: object) =>
      create.execute(params as never, {} as never) as Promise<{ id: string }>,
  };
}

describe("filing a decision for a person", () => {
  let repo: FakeAskRepository;
  beforeEach(() => {
    unregister();
    repo = new FakeAskRepository();
    registerAsksCommands(undefined, { repo });
  });
  afterEach(unregister);

  const routine = {
    ...DECISION,
    title: "Next step for the import note",
    question: "Should I file the import task or keep just the research note?",
    options: [
      { label: "File the import task only", value: "file" },
      { label: "Keep the research note only", value: "keep" },
    ],
    whyOperator: "Only you can decide whether to add this task to the backlog.",
    whyNow: "The research is done and filing is the last outstanding step.",
    acknowledgeFormWarnings: true,
  };
  const disposable = {
    ...routine,
    title: "Run a disposable check?",
    question: "Should I run a disposable import check now or wait?",
    options: [
      { label: "Run the disposable check", value: "run" },
      { label: "Wait", value: "wait" },
    ],
    whyOperator: "You choose how to schedule the test on this machine.",
    whyNow: "The test is ready and I am waiting to start.",
    downsideIfWrong: "Brief CPU contention could slow the other checks.",
  };
  const cleanup = {
    ...disposable,
    title: "Clean up the test fixture?",
    question: "Should I remove the disposable fixture I created for this check?",
    options: [
      { label: "Remove my disposable fixture", value: "clean" },
      { label: "Leave it", value: "wait" },
    ],
    whyOperator: "I need your decision about tidying up after the check.",
    whyNow: "The test finished and the fixture is still present.",
    downsideIfWrong: "I can recreate it.",
  };

  test.each([
    routine,
    { ...routine, options: [...routine.options].reverse() },
    {
      ...routine,
      options: [
        { label: "File and link the follow-up ticket", value: "ticket" },
        { label: "Keep only the notes", value: "notes" },
      ],
    },
    { ...routine, downsideIfWrong: "It can be undone." },
    disposable,
    { ...disposable, downsideIfWrong: "Temporary resource contention." },
    { ...disposable, downsideIfWrong: "It may cause temporary CPU contention." },
    {
      ...disposable,
      options: [
        { label: "Run a throwaway benchmark", value: "start" },
        { label: "Not now", value: "later" },
      ],
      downsideIfWrong: "Other checks could slow down briefly.",
    },
    {
      ...disposable,
      kind: "authorization.approve",
      options: [
        { label: "Run it", value: "approve" },
        { label: "Hold off", value: "deny" },
      ],
    },
    cleanup,
    {
      ...cleanup,
      options: [
        { label: "Clean up my temporary test fixture", value: "clean" },
        { label: "Wait", value: "wait" },
      ],
    },
  ])("returns an ordinary step to the work owner before opening a wait %#", async (params) => {
    const { validate, send } = command();
    const input = { ...params, blocking: true, waiterId: "8acc80e1-04eb-44e8-b3a1-e172e63c72bb" };
    await expect(validate(input)).rejects.toThrow("work owner");
    await expect(send(input)).rejects.toThrow("work owner");
    expect(await repo.listByParentTask(DECISION.parentTaskId)).toHaveLength(0);
  });

  test.each([
    { ...routine, downsideIfWrong: "Filing would announce the release date to a customer." },
    { ...routine, whyOperator: "This changes the scope of the planned release." },
    {
      ...disposable,
      question: "Should I run the disposable check? It will make the other job miss its deadline.",
      downsideIfWrong: undefined,
    },
    {
      ...disposable,
      question: "Should I run a disposable check even though it will interrupt the other run?",
      downsideIfWrong: undefined,
    },
    {
      ...routine,
      question: "Should I file this task? Doing so commits the team to a delivery date.",
    },
    {
      ...routine,
      options: routine.options.map((option) => ({
        ...option,
        description: "Our customer contract would start its acceptance period.",
      })),
    },
    { ...disposable, title: "Will another job miss its deadline?" },
    { ...disposable, whyOperator: "You decide which delivery can miss its deadline." },
    { ...disposable, whyNow: "The job will miss the promised delivery window." },
    {
      ...cleanup,
      question:
        "Should I remove the disposable fixture I created? It is the sole copy of the measurements.",
    },
    {
      ...routine,
      options: [
        { label: "File and implement the import task", value: "build" },
        routine.options[1],
      ],
    },
    {
      ...routine,
      options: [
        { ...routine.options[0], description: "This also publishes the plan." },
        routine.options[1],
      ],
    },
    { ...disposable, whyOperator: "This would exceed the one-run limit you set." },
    { ...disposable, whyOperator: "You put this on hold until you approve another run." },
    { ...disposable, whyOperator: "A guard denied this action." },
    {
      ...routine,
      options: [
        routine.options[0],
        { label: "Replace the current import feature", value: "replace" },
      ],
    },
    { ...disposable, whyOperator: "You set a direct limit of one run." },
    { ...disposable, whyOperator: "It needs a quota reset." },
    { ...disposable, whyOperator: "A new sign-in is required." },
    { ...disposable, whyOperator: "It requires changing the credentials." },
    { ...disposable, whyOperator: "It would bypass a protection." },
    { ...disposable, whyOperator: "This would spend $4." },
    { ...disposable, downsideIfWrong: "Contention could make the other job miss its deadline." },
    { ...disposable, severity: "incident" },
    { ...cleanup, whyNow: "The fixture now contains live customer data." },
    { ...cleanup, whyNow: "I cannot verify ownership of the target." },
    { ...cleanup, whyNow: "The fixture contains work from another owner." },
    { ...cleanup, whyNow: "I would also have to remove the shared backup." },
    { ...cleanup, downsideIfWrong: "The changes cannot be undone." },
    {
      ...cleanup,
      question: "Who owns this fixture? Should it be removed?",
      options: [
        { label: "Remove the fixture", value: "clean" },
        { label: "Wait", value: "wait" },
      ],
    },
  ])("keeps a real choice, protected step or unknown target open %#", async (params) => {
    const { validate, send } = command();
    await validate(params);
    const row = await repo.getById((await send(params)).id);
    expect(row?.state).toBe("suspended");
    expect(row?.response).toBeUndefined();
  });

  test("the command explains which decisions to keep with the work owner", () => {
    const params = sharedCommandRegistry.getCommand("asks.create")?.parameters;
    const description = params?.whyOperator?.description;
    expect(description).toContain("filing a task");
    expect(description).toContain("disposable");
    expect(description).toContain("limits");
  });

  test("a reason only the operator can decide and a current consequence are both required before writing", async () => {
    const { validate, send } = command();
    for (const missing of [
      {},
      { whyOperator: NEED.whyOperator },
      { ...NEED, whyOperator: "  " },
      { ...NEED, whyNow: NEED.whyOperator },
      { ...NEED, whyOperator: "TBD" },
      { ...NEED, whyNow: "See above." },
      { ...NEED, whyNow: " N/A " },
      { ...NEED, whyNow: DECISION.question },
      { ...NEED, whyNow: "  " },
      { metadata: { operatorNeed: NEED } },
    ]) {
      const input = { ...DECISION, acknowledgeFormWarnings: true, ...missing };
      await expect(validate(input)).rejects.toThrow("whyOperator");
      await expect(send(input)).rejects.toThrow("whyNow");
    }
    expect(await repo.listByParentTask(DECISION.parentTaskId)).toHaveLength(0);
  });

  test("current reasons are saved with the question, preserving unrelated metadata", async () => {
    const { validate, send } = command();
    const input = { ...DECISION, ...NEED, metadata: { owner: "export" } };
    await validate(input);
    const result = await send(input);
    const row = await repo.getById(result.id);
    expect(row?.metadata).toMatchObject({ owner: "export", operatorNeed: NEED });
    expect(row?.state).toBe("suspended");
    expect(row?.routingTarget).toBe("operator");
  });

  test("a repeated open decision is returned to its author, without reusing an answer or merging callers", async () => {
    const { send } = command();
    const input = { ...DECISION, ...NEED };
    const first = await send(input);
    await expect(send(input)).rejects.toThrow(first.id);
    expect(await repo.listByParentTask(DECISION.parentTaskId)).toHaveLength(1);

    const other = await send({ ...input, callerActorId: "com.openai.codex:conv:another" });
    expect(other.id).not.toBe(first.id);
    const revised = await send({ ...input, question: "Which label should the receipt show?" });
    expect(revised.id).not.toBe(first.id);
  });

  test.each([
    "com.openai.codex:proc:shared-runner",
    "unknown:hash:4321",
    "com.openai.codex:inst:desktop",
    "com.openai.codex:run:several",
    "com.openai.codex:conv:outer/task:inner",
    "unrecognized",
  ])("a shared or unverified caller cannot establish a duplicate (%s)", async (callerActorId) => {
    const { send } = command();
    const input = { ...DECISION, ...NEED, callerActorId };
    const first = await send(input);
    const second = await send(input);
    expect(second.id).not.toBe(first.id);
    expect(await repo.listByParentTask(DECISION.parentTaskId)).toHaveLength(2);
  });

  test("an old closure, another project and a new independent wait never supply an answer", async () => {
    const { send } = command();
    const input = { ...DECISION, ...NEED };
    const first = await send(input);
    const open = await repo.getById(first.id);
    if (!open) throw new Error("Missing fixture decision");
    repo.seed({ ...open, projectId: "elsewhere" });
    const current = await send(input);
    expect(current.id).not.toBe(first.id);
    const waiting = await send({ ...input, waiterId: "c7a85b19-3a65-4594-994d-32c6aa7d7bab" });
    expect(waiting.id).not.toBe(current.id);
    for (const { id } of [waiting, current]) {
      const row = await repo.getById(id);
      if (!row) throw new Error("Missing fixture row");
      repo.seed({ ...row, state: "closed" });
    }
    const fresh = await send(input);
    expect(fresh.id).not.toBe(current.id);
    expect((await repo.getById(fresh.id))?.response).toBeUndefined();
  });

  test("a permission still needs a current reason and is never combined with another grant", async () => {
    const { validate, send } = command();
    const permission = {
      ...DECISION,
      kind: "authorization.approve",
      title: "Publish the workbook?",
      question: "May I publish this workbook to the shared site?",
      options: [
        { label: "Publish", value: "approve" },
        { label: "Keep private", value: "deny" },
      ],
      downsideIfWrong: "Publishing it would expose a confidential workbook to readers.",
    };
    await expect(validate(permission)).rejects.toThrow("whyOperator");
    const input = { ...permission, ...NEED };
    await validate(input);
    const first = await send(input);
    expect((await send(input)).id).not.toBe(first.id);
  });

  test("operator-only incidents, machine reviews and notices do not need a decision justification", async () => {
    const { validate } = command();
    for (const extra of [
      { severity: "incident" },
      { kind: "quality.review" },
      { kind: "coordination.notify" },
    ])
      await validate({ ...DECISION, ...extra });
  });
});
