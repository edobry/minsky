import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { FakeAskRepository } from "@minsky/domain/ask/repository";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import { sharedCommandRegistry } from "../command-registry";
import { registerAsksCommands } from "./asks";
import { ownRequestFor, validateWhyNotCovered, type OwnRequestDeps } from "./asks-own-request";

const TASK = "mt#24";
const HOME = "mt#20";
const TITLE = "Import the chats";
const WORDS = "retains the ability to answer any question from our own database";
const CHAT = "com.anthropic.claude-code:conv:60f94df4-2d81-42f7-a64a-84aadfc544ca";

/** A task under a parent whose text holds the operator's words. */
const services =
  (specs: Record<string, string>): (() => OwnRequestDeps) =>
  () => ({
    taskService: {
      getTask: async (id) => ({ id, title: TITLE, status: "TODO" }),
      getTasks: async (ids) => ids.map((id) => ({ id, title: TITLE, status: "TODO" })),
      getTaskSpecContent: async (id) => ({
        task: { id, title: TITLE, status: "TODO" },
        specPath: "",
        content: specs[id] ?? "",
      }),
      getTaskSpecTexts: async (ids) => Object.fromEntries(ids.map((id) => [id, specs[id] ?? ""])),
    },
    graph: { getAncestors: async () => [HOME], listChildren: async () => [] },
  });

const withWords = services({
  [HOME]: `## Direction\n\nEugene, 2026-07-01, chat a32a9f76: "${WORDS}."\n\n## Summary\n\nStore chats.\n`,
});

const permission = {
  kind: "direction.decide",
  title: "May I store the chats in the live database?",
  parentTaskId: TASK,
  callerActorId: CHAT,
};

const refusal = async (params: object, deps = withWords): Promise<string> => {
  const error = await ownRequestFor(params, deps).catch((thrown: unknown) => thrown);
  if (!(error instanceof Error)) throw new Error("the question was not refused");
  return error.message;
};

describe("what the operator already asked for", () => {
  test("a question without it is refused, with the operator's own words beside it", async () => {
    const said = await refusal(permission);
    expect(said).toContain("whyNotCovered");
    expect(said).toContain(WORDS);
    expect(said).toContain(HOME);
    expect(said).toContain("do it and report it");
    expect(said).toContain("No ask was created");
  });

  test.each([
    [
      "an agent's line as the reason",
      "The task says that this happens only after the operator's yes.",
    ],
    ["a quotation and nothing else", `"${WORDS}"`],
    ["a quotation of a word or two", 'The request says "go on" and does not name the database.'],
    ["a blank", "   "],
    ["a search that names no place", "I searched but found nothing."],
    ["a place without a search", "This chat holds no such words at all."],
    [
      "an agent's line in quotation marks",
      'The task says "only after the operator\'s yes", so I ask first.',
    ],
  ])("%s is not enough", async (_, whyNotCovered) => {
    expect(await refusal({ ...permission, whyNotCovered })).toContain("whyNotCovered");
  });

  test.each([
    `31 December: "start another subagent to do the reader as well". It does not mention the key that has to be replaced.`,
    "“go ahead and build the reader as well”, 31 December. Deleting the old copies is not part of that.",
    "No words of the operator started this. Searched the task, its parent and this chat.",
    "I checked mt#24, its parent and this chat; the operator said nothing about it.",
    'The task says the operator asked for "a reader that the checks can share". That names no database.',
  ])(
    "a quotation with the reason, or the place searched, passes and comes back %#",
    async (text) => {
      for (const kind of ["direction.decide", "authorization.approve"])
        expect(
          await ownRequestFor({ ...permission, kind, whyNotCovered: ` ${text} ` }, withWords)
        ).toBe(text);
    }
  );

  test("the refusal names the form that passes", async () => {
    const said = await refusal({ ...permission, whyNotCovered: "They said 'go ahead with it'." });
    expect(said).toContain("double quotation marks");
    expect(said).toContain("three words");
  });

  test("the same check runs without the task services, for a look before filing", () => {
    expect(() => validateWhyNotCovered(permission)).toThrow("double quotation marks");
    expect(() => validateWhyNotCovered({ ...permission, severity: "incident" })).not.toThrow();
    const whyNotCovered = 'The request was "publish the new site" and names no logo.';
    expect(validateWhyNotCovered({ ...permission, whyNotCovered })).toBe(whyNotCovered);
  });

  test("an incident and the kinds that decide nothing need no such text", async () => {
    expect(await ownRequestFor({ ...permission, severity: "incident" }, withWords)).toBeUndefined();
    for (const kind of ["coordination.notify", "information.retrieve", "quality.review"])
      expect(await ownRequestFor({ ...permission, kind }, withWords)).toBeUndefined();
  });

  test("lines that cannot be read or are not there leave the check as it is, and it says so", async () => {
    const unreadable = await refusal(permission, () => {
      throw new Error("no connection");
    });
    expect(unreadable).toContain("no connection");
    expect(await refusal(permission, services({}))).toContain(
      `${TASK} serves no recorded direction`
    );
    const { parentTaskId: _, ...withoutTask } = permission;
    expect(await refusal(withoutTask)).toContain("no parentTaskId");
    for (const said of [unreadable, await refusal(withoutTask)])
      expect(said).toContain("whyNotCovered");
  });
});

describe("filing through the command", () => {
  const unregister = () => {
    for (const { id } of sharedCommandRegistry.getAllCommands())
      if (id.startsWith("asks.")) sharedCommandRegistry.unregisterCommand(id);
  };
  let repo: FakeAskRepository;
  beforeEach(() => {
    unregister();
    repo = new FakeAskRepository();
    registerAsksCommands(undefined, { repo });
  });
  afterEach(unregister);

  /** The fields of ask#16516, which passed every check there was. */
  const NEEDLESS = {
    ...permission,
    question:
      "May I import the 305 existing chats into the live database and switch on saving for new ones? Sent text can't be called back.",
    whyOperator:
      "It is the first write of these private chats into the live database, and their text goes to two outside providers.",
    whyNow:
      "The saving code is merged and switched off. The import task waits only for this answer.",
    downsideIfWrong: "Text already sent to the two providers can't be called back.",
    options: [
      { label: "Store all 305 and new ones (recommended)", value: "all" },
      { label: "Leave out test runs", value: "without-tests" },
      { label: "Not now", value: "no" },
    ],
    acknowledgeFormWarnings: true,
  };
  const send = async (params: object) =>
    sharedCommandRegistry
      .getCommand("asks.create")
      ?.execute(params as never, {} as never) as Promise<{
      id: string;
    }>;

  test("the question that started this is refused, and nothing is stored", async () => {
    await expect(send(NEEDLESS)).rejects.toThrow("whyNotCovered");
    expect(await repo.listByParentTask(TASK)).toEqual([]);
  });

  test("the server's own task services give the words for the refusal", async () => {
    unregister();
    const { taskService, graph } = withWords();
    const held: Record<string, unknown> = { taskService, taskGraphService: graph };
    registerAsksCommands(
      {
        has: (key: string) => key in held,
        get: (key: string) => held[key],
      } as unknown as AppContainerInterface,
      { repo }
    );
    await expect(send(NEEDLESS)).rejects.toThrow(WORDS);
  });

  test("with the text it is filed, and the text is kept with it", async () => {
    const whyNotCovered = `The request was "get the reader and the storage working". It names no outside provider.`;
    const { id } = await send({ ...NEEDLESS, whyNotCovered });
    expect((await repo.getById(id))?.metadata).toMatchObject({ whyNotCovered });
  });

  test("the command tells the agent about it before the first try", () => {
    const text =
      sharedCommandRegistry.getCommand("asks.create")?.parameters.whyNotCovered?.description;
    expect(text).toContain("quote");
    expect(text).toContain("do it and report it");
  });
});
