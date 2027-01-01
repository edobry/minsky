/** Filing or editing an ask answers with the packaging reminder (mt#5923). */
import { afterAll, describe, expect, test } from "bun:test";
import { FakeAskRepository, respondAndCloseAsk } from "@minsky/domain/ask/repository";
import { sharedCommandRegistry } from "../command-registry";
import { PACKAGING_REMINDER, registerAsksCommands } from "./asks";
import { packagingReminderFor } from "./asks-packaging-reminder";

const context = { interface: "mcp", workspacePath: "/__nonexistent_dir_for_reminder__" };
const DIRECTION_KIND = "direction.decide";
const CHAT_PROMPT_PREFIX = "While the principal is replying";

async function run(id: string, params: Record<string, unknown>) {
  const command = sharedCommandRegistry.getCommand(id);
  if (!command) throw new Error(`${id} is not registered`);
  return (await command.execute(params, context)) as { id?: string; packagingReminder?: string };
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

  test("for an open Ask, reminds to verify state, keep one live link in prose, and not open a second form", () => {
    expect(PACKAGING_REMINDER).toContain("still open");
    expect(PACKAGING_REMINDER).toContain("live link");
    expect(PACKAGING_REMINDER).toContain("second input form");
    expect(PACKAGING_REMINDER).toContain("renew the original wait");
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

    expect(packagingReminderFor(snapshot, { status: "pending" })).toBe(PACKAGING_REMINDER);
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
    expect(message).not.toContain("second input form");
    expect(packagingReminderFor(ask, { status: "pending" })).toBe(PACKAGING_REMINDER);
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
    expect(openCreate.packagingReminder).toBe(PACKAGING_REMINDER);
  });
});
