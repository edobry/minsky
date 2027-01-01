/** Filing or editing an ask answers with the packaging reminder (mt#5923). */
import { afterAll, describe, expect, test } from "bun:test";
import { FakeAskRepository, respondAndCloseAsk } from "@minsky/domain/ask/repository";
import { ServerRestart } from "@minsky/domain/utils/server-restart";
import { sharedCommandRegistry } from "../command-registry";
import { PACKAGING_REMINDER, registerAsksCommands } from "./asks";
import { packagingReminderFor } from "./asks-packaging-reminder";

const context = { interface: "mcp", workspacePath: "/__nonexistent_dir_for_reminder__" };
const DIRECTION_KIND = "direction.decide";
const WAIT_COMMAND = "asks.wait-for-response";
const CHAT_PROMPT_PREFIX = "While the principal is replying";
const SECOND_FORM = "second input form";

// An edit can preserve the ID and open state. The original question and
// receipt must be checked before the chat instructions, including on renewal.
const EXPECTED_PRESENTATION =
  "Check by ID. Show only the same question still open on the original receipt " +
  "with unchanged owner, route and scope. On change or doubt, do not prompt. " +
  "Use ordinary prose and its live link within repeat limits. " +
  "No second input form. Keep and renew the original wait.";
const EXPECTED_PENDING = `${EXPECTED_PRESENTATION}\n${PACKAGING_REMINDER}`;

function expectPresentation(text: string) {
  expect(text).toContain(EXPECTED_PRESENTATION);
  expect(text).toContain("by ID");
  expect(text).toContain("still open");
  expect(text).toContain("ordinary prose");
  expect(text).toContain("live link");
  expect(text).toContain(SECOND_FORM);
  expect(text).toContain("renew the original wait");
}

async function run<T = { id?: string; packagingReminder?: string }>(
  id: string,
  params: Record<string, unknown>
) {
  const command = sharedCommandRegistry.getCommand(id);
  if (!command) throw new Error(`${id} is not registered`);
  return (await command.execute(params, context)) as T;
}

/** The registry is shared by every test file in the process, so leave no asks commands behind. */
function unregisterAsks() {
  for (const { id } of sharedCommandRegistry.getAllCommands()) {
    if (id.startsWith("asks.")) sharedCommandRegistry.unregisterCommand(id);
  }
}

describe("asks packaging reminder", () => {
  afterAll(unregisterAsks);

  test("stays short and names the skill", () => {
    expect(PACKAGING_REMINDER.length).toBeLessThanOrEqual(1100);
    expect(PACKAGING_REMINDER).toContain("/escalation-packaging");
  });

  test("says when a question is written out in the chat, and when it is repeated", () => {
    expect(PACKAGING_REMINDER).toContain(
      "While the principal is replying, also write the whole question in the chat: what is " +
        "wanted, why now, options with a recommendation, what waits on it. A name or link is " +
        "not enough. Once written out there, it counts as asked: repeat it only when they ask, " +
        "its facts change, or they return after three or more reports, once each time. After " +
        "a partial answer, name the rest in one line. Four lines each, outside the report " +
        "budget. Several questions in one message go into ONE numbered list: each number is " +
        "one question with its own ask, named by its link. No second numbered list (options, " +
        "steps) in that message; options are lettered or plain lines under their question."
    );
  });

  test("an ask with no question for the chat gets only the two lines on its form", async () => {
    const repo = new FakeAskRepository();
    unregisterAsks();
    registerAsksCommands(undefined, { repo });
    const notice = await run("asks.create", {
      kind: "coordination.notify",
      title: "Build finished",
      question: "The build finished.",
    });
    expect(notice.packagingReminder).toContain("/escalation-packaging");
    expect(notice.packagingReminder).not.toContain(CHAT_PROMPT_PREFIX);
  });

  test("asks.create and asks.edit return it", async () => {
    const repo = new FakeAskRepository();
    unregisterAsks();
    registerAsksCommands(undefined, { repo });

    const created = await run("asks.create", {
      kind: DIRECTION_KIND,
      title: "Which name?",
      question: "Pick the name for the new page.",
      whyOperator: "The product owner chooses the customer-facing name.",
      whyNow: "The navigation label is the last detail needed for release.",
      whyNotCovered: 'The request was "add a page for saved reports" and gives no name.',
    });
    expect(created.packagingReminder).toBe(PACKAGING_REMINDER);

    const edited = await run("asks.edit", { id: created.id, title: "Which page name?" });
    expect(edited.packagingReminder).toBe(PACKAGING_REMINDER);
  });

  // Standalone replies and edits keep their original reminder. Only a verified
  // pending blocking wait can instruct the caller about presenting it again.
  test("the extra presentation steps belong only to a pending blocking wait", () => {
    const ask = { kind: DIRECTION_KIND, state: "suspended" as const, routingTarget: "operator" };
    const pending = packagingReminderFor(ask, { status: "pending" });
    expect(pending).toContain(PACKAGING_REMINDER);
    expect(pending.length).toBeLessThanOrEqual(1100);
    expectPresentation(pending);
    expect(packagingReminderFor(ask)).toBe(PACKAGING_REMINDER);
    expect(PACKAGING_REMINDER).toEndWith("plain lines under their question.");
    expect(
      packagingReminderFor({ ...ask, routingTarget: "reviewer" }, { status: "pending" })
    ).not.toContain("still open");
  });

  test("a blocking wait that is no longer pending never returns a stale presentation reminder", () => {
    const snapshot = {
      kind: DIRECTION_KIND,
      state: "suspended" as const,
      routingTarget: "operator",
    };

    for (const status of ["ready", "answered", "cancelled", "expired", "unarmed"] as const) {
      const reminder = packagingReminderFor(snapshot, { status });
      expect(reminder).not.toContain(CHAT_PROMPT_PREFIX);
      expect(reminder).not.toContain("write the whole question");
    }

    expect(packagingReminderFor(snapshot, { status: "pending" })).toBe(EXPECTED_PENDING);
  });

  test("a restart leaves the wait pending without inviting a new answer", () => {
    const ask = {
      id: crypto.randomUUID(),
      kind: DIRECTION_KIND,
      state: "suspended" as const,
      routingTarget: "operator",
    };
    const restart = { id: ask.id, status: "pending", notFinished: "server restarts" };
    const message = packagingReminderFor(ask, restart);
    expect(message).not.toContain(CHAT_PROMPT_PREFIX);
    expect(message).not.toContain(SECOND_FORM);
    expect(packagingReminderFor(ask, { status: "pending" })).toBe(EXPECTED_PENDING);
  });

  test("two-Ask blocking create control: resolved Ask suppresses stale presentation while open Ask keeps it", async () => {
    const repo = new FakeAskRepository();
    const owner = "com.openai.codex:conv:22221111-3333-4444-8555-666666666601";
    const receiptA = "aaaa2222-3333-4444-8555-666666666601";
    const receiptB = "bbbb2222-3333-4444-8555-666666666602";

    let sleepsA = 0;
    let timeA = 0;
    unregisterAsks();
    registerAsksCommands(undefined, {
      repo,
      now: () => timeA,
      sleep: async (ms: number) => {
        sleepsA += 1;
        timeA += ms;
        if (sleepsA === 3) {
          const all = await repo.listByState("suspended");
          const target = all.find((item) => item.title === "Synthetic first choice?");
          if (target) {
            await respondAndCloseAsk(repo, {
              id: target.id,
              responder: "operator",
              answeredVia: "cockpit-local",
              payload: { chosen: "alpha" },
              attentionCost: { transport: "inbox", resolvedIn: "inbox" },
            });
          }
        }
      },
    });

    const resolvedCreate = (await run("asks.create", {
      kind: DIRECTION_KIND,
      title: "Synthetic first choice?",
      question: "Pick alpha or beta for synthetic fixture A.",
      whyOperator: "The product owner chooses the new customer-facing page name.",
      whyNow: "The navigation label is the last open detail of the release.",
      whyNotCovered: 'The request "add a page for invoices" leaves the name open.',
      options: [
        { label: "Alpha", value: "alpha" },
        { label: "Beta", value: "beta" },
      ],
      blocking: true,
      waiterId: receiptA,
      callerActorId: owner,
    })) as {
      id: string;
      packagingReminder?: string;
      wait?: { status: string; waiterId?: string };
    };

    expect(resolvedCreate.wait).toMatchObject({ status: "ready", waiterId: receiptA });
    expect(resolvedCreate.packagingReminder).not.toContain(CHAT_PROMPT_PREFIX);
    expect(resolvedCreate.packagingReminder).not.toContain("write the whole question");

    let timeB = 0;
    unregisterAsks();
    registerAsksCommands(undefined, {
      repo,
      now: () => timeB,
      sleep: async (ms: number) => {
        timeB += ms;
      },
    });

    const openCreate = (await run("asks.create", {
      kind: DIRECTION_KIND,
      title: "Synthetic second choice?",
      question: "Pick gamma or delta for synthetic fixture B.",
      whyOperator: "The product owner chooses the customer-facing name for the report.",
      whyNow: "The export preview needs that title before sign-off.",
      whyNotCovered: 'The request "build an export report" leaves the title open.',
      options: [
        { label: "Gamma", value: "gamma" },
        { label: "Delta", value: "delta" },
      ],
      blocking: true,
      waiterId: receiptB,
      callerActorId: owner,
    })) as {
      id: string;
      packagingReminder?: string;
      wait?: { status: string; waiterId?: string };
    };

    expect(openCreate.wait).toMatchObject({ status: "pending", waiterId: receiptB });

    // Recovery locates the filing but cannot tell us whether to present it.
    const found = await run<{ recovery: string; asks: { id: string }[] }>("asks.list", {
      waiterId: receiptB,
      callerActorId: owner,
    });
    expect(found).toEqual({ recovery: "matched", asks: [{ id: openCreate.id }] });
    const waitParams = {
      id: found.asks[0]?.id,
      waiterId: receiptB,
      callerActorId: owner,
    };
    const restart = new ServerRestart();
    restart.announce();
    const interrupted = await restart.run(() =>
      run<{ next: string; notFinished?: string }>(WAIT_COMMAND, waitParams)
    );
    expect(interrupted.notFinished).toContain("restarts");
    expect(interrupted.next).not.toContain("still open");
    expect(interrupted.next).not.toContain(SECOND_FORM);

    const renewed = await run<{ next: string }>(WAIT_COMMAND, waitParams);
    expect(renewed).toMatchObject({
      id: openCreate.id,
      waiterId: receiptB,
      status: "pending",
      approved: false,
    });
    expect(renewed.next).toContain("asks_wait_for_response");
    expectPresentation(renewed.next);
    expect(openCreate.packagingReminder).toBe(EXPECTED_PENDING);
    expectPresentation(openCreate.packagingReminder ?? "");
    expect(renewed).not.toHaveProperty("response");
  });

  test("an in-place edit after pending keeps the ID open but invalidates the original prompt", async () => {
    const repo = new FakeAskRepository();
    let time = 0;
    unregisterAsks();
    registerAsksCommands(undefined, {
      repo,
      now: () => time,
      sleep: async (ms: number) => {
        time += ms;
      },
    });
    const callerActorId = "com.openai.codex:conv:22221111-3333-4444-8555-666666666603";
    const waiterId = "cccc2222-3333-4444-8555-666666666603";
    const question = "Which name should the invoice page use?";
    const filed = await run<{ id: string; wait: { status: string }; packagingReminder: string }>(
      "asks.create",
      {
        kind: DIRECTION_KIND,
        title: "Choose the invoice page name",
        question,
        options: [
          { label: "Invoices", value: "invoices" },
          { label: "Billing", value: "billing" },
        ],
        whyOperator: "The product owner chooses the new page name.",
        whyNow: "The page needs its final label for navigation.",
        whyNotCovered: 'The request "add an invoice page" leaves its name open.',
        blocking: true,
        waiterId,
        callerActorId,
      }
    );
    const original = { id: filed.id, callerActorId, waiterId };
    const renewed = await run<{ status: string; next: string }>(WAIT_COMMAND, original);
    expect(filed.wait.status).toBe("pending");
    expect(renewed.status).toBe("pending");
    expect(await repo.getById(filed.id)).toMatchObject({ state: "suspended", question });

    const replacement = "Which name should the invoice history page use?";
    const edited = await run<{ waiterId: string }>("asks.edit", {
      ...original,
      question: replacement,
    });
    expect(edited.waiterId).toBeString();
    expect(edited.waiterId).not.toBe(waiterId);
    expect(await repo.getById(filed.id)).toMatchObject({
      id: filed.id,
      state: "suspended",
      question: replacement,
    });
    const stale = await run(WAIT_COMMAND, original);
    expect(stale).toMatchObject({ id: filed.id, status: "unarmed", approved: false });
    expect(stale).not.toHaveProperty("next");
    expect(stale).not.toHaveProperty("response");

    // Both instructions were issued before the edit. An ID-only read would pass.
    expect(filed.packagingReminder).toStartWith(EXPECTED_PRESENTATION);
    expect(renewed.next).toContain(EXPECTED_PRESENTATION);
  });
});
