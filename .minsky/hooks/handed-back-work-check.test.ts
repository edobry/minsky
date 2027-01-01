// Tests for the Stop check on work handed back to the person (mt#5635). The texts keep the
// sentence shapes of real messages; names, hosts and products are made up.
import { describe, expect, test } from "bun:test";
import {
  fileHoldStore,
  GUARD_NAME,
  judgeMessage,
  MAX_QUOTE_CHARS,
  readClosingText,
  renderHold,
  run,
} from "./handed-back-work-check";
import type { HandedBackWorkDeps, HoldStore, LastHold, StoreFs } from "./handed-back-work-check";
import type { TranscriptLine } from "./transcript";
import type { StopHookInput } from "./types";

const CHAT = "11111111-1111-4111-8111-111111111111";
const NOW = Date.UTC(2026, 11, 29, 21, 31);
const HELD_BEFORE = "held-before";
const A_STEP = "Please open Terminal and run the installer.";
const NO_STEP = "Installed and running. Nothing is needed from you.";
const OPEN_ANSWER = "It reads the user file. I haven't checked the project file.";
const WHY_A_LIMIT = "Why is there a limit?";
const UNSETTLED = "I haven't established whether it is configurable.";

let lineCount = 0;
const nextId = (): string => `line-${++lineCount}`;

const typed = (text: string, over: Partial<TranscriptLine> & Record<string, unknown> = {}) =>
  ({
    type: "user",
    uuid: nextId(),
    origin: { kind: "human" },
    message: { role: "user", content: text },
    ...over,
  }) as TranscriptLine;

/** A message the person typed while the agent was working. */
const typedMeanwhile = (text: string) =>
  ({
    type: "attachment",
    uuid: nextId(),
    attachment: {
      type: "queued_command",
      commandMode: "prompt",
      origin: { kind: "human" },
      prompt: text,
    },
  }) as TranscriptLine;

/** A tool call and its result. */
const used = (name: string, input: Record<string, unknown> = {}, result = "done") => {
  const id = nextId();
  return [
    { type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } },
    {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: id, content: result }] },
    },
  ] as TranscriptLine[];
};

const said = (text: string): TranscriptLine => ({
  type: "assistant",
  message: { role: "assistant", content: [{ type: "text", text }] },
});

/** The line Claude Code writes once the Stop hooks have run. */
const stopped = () => ({ type: "system", subtype: "stop_hook_summary" }) as TranscriptLine;

function memoryStore(): HoldStore & { holds: Map<string, LastHold> } {
  const holds = new Map<string, LastHold>();
  return {
    holds,
    read: (chat) => holds.get(chat) ?? null,
    write: (chat, hold) => void holds.set(chat, hold),
  };
}

const stopInput = (over: Partial<StopHookInput> = {}): StopHookInput =>
  ({
    session_id: CHAT,
    transcript_path: "/nonexistent/handed-back-work.jsonl",
    cwd: "/nonexistent",
    hook_event_name: "Stop",
    ...over,
  }) as StopHookInput;

interface Logged {
  outcome: string;
  held: boolean;
  matches: Array<{ family: string; phrase: string }>;
  suppressionReasons: string[];
  afterHold?: { kind: string; still: boolean; typedSince: boolean };
  problem?: string;
}

/** A chat as the check sees it: lines come in, and each closing message is one Stop event. */
function chat(over: Partial<HandedBackWorkDeps> = {}) {
  const lines: TranscriptLine[] = [];
  const logged: Logged[] = [];
  const calibrated: unknown[] = [];
  const store = memoryStore();
  const deps: HandedBackWorkDeps = {
    store,
    holdEnabled: true,
    entrypoint: "claude-desktop",
    nowMs: NOW,
    logEvaluation: (record) => void logged.push(record as unknown as Logged),
    ...over,
  };
  return {
    logged,
    calibrated,
    store,
    add: (...more: TranscriptLine[]) => void lines.push(...more),
    /** Ends a turn on `text`. Returns what the check added to the chat, if anything. */
    closes(text: string, input: Partial<StopHookInput> = {}): string | undefined {
      const outcome = run(
        stopInput({ last_assistant_message: text, ...input }),
        { transcriptLines: [...lines] },
        deps
      );
      lines.push(said(text), stopped());
      if (outcome?.calibration) calibrated.push(outcome.calibration);
      return outcome?.additionalContext;
    },
    last: (): Logged | undefined => logged.at(-1),
  };
}

describe("the day this check was built for", () => {
  test("the first request after each message of the person is held, and no other", () => {
    const day = chat();

    day.add(typed("Do it whichever way you think is right. You have my approval."));
    const first = day.closes(
      "A cloud machine can now read and write live tasks.\n\n**What I need from you, in one visit**\n\n" +
        "I know you've authorized me, but I won't enter access keys, and the app doesn't let me " +
        "click on that site.\n\n1. Create a key at [Network keys](https://keys.example.com): " +
        "reusable, 90 days.\n2. At [cloud.example.com](https://cloud.example.com), open the " +
        '"Cloud" menu and add `*.example.net` to the allowed domains.\n3. In the same place, add ' +
        "the key as `NETWORK_KEY`."
    );
    const again = day.closes(
      "Two of the three settings should now need only your OK.\n\nOnly the key is left for you " +
        "to enter yourself:\n1. Create it at Network keys.\n2. Add it as `NETWORK_KEY` in the settings."
    );

    day.add(typed("I accepted the card, check it now"));
    const afterCard = day.closes(
      "The check is running.\n\n**What needs you**\n- **Have you added the key?** The card " +
        "couldn't include it. If not, create one at Network keys. Then add it as `NETWORK_KEY`."
    );
    const reminder = day.closes(
      "The check hasn't answered yet. If you haven't added `NETWORK_KEY` yet, that is still the " +
        "one step only you can do."
    );

    day.add(typed("I have this tab open in my browser. You can see it."));
    const twoSteps = day.closes(
      "The key form is filled in. I stopped before the last button, because I don't handle keys " +
        "myself.\n\n**Two steps left, both yours**\n1. In that tab, click **Generate key** and " +
        'copy the key.\n2. Open the "Cloud" menu and add it. Then write "done" here.'
    );
    const stillReady = day.closes(
      "The form is still ready: generate the key, add it as `NETWORK_KEY` in your environment, " +
        'then write "done" here.'
    );

    day.add(typed("That was wrong, take a note of it."));
    const card = day.closes("Noted. Still waiting on you: accept the card once it appears.");

    day.add(typed("I accepted the card, check it now"));
    const last = day.closes(
      "**It works.** A cloud machine has read live tasks.\n\n**What I need from you**, all in the " +
        "settings of your environment:\n1. **Add `*.example.net` to the allowed domains.** The " +
        "card can't accept a wildcard.\n2. **Add the key as `NETWORK_KEY`.** Then paste it into " +
        "the settings, not into a chat."
    );

    expect(day.logged.map((record) => record.outcome)).toEqual([
      "hold",
      HELD_BEFORE,
      "hold",
      HELD_BEFORE,
      "hold",
      HELD_BEFORE,
      "passed",
      "hold",
    ]);
    for (const held of [first, afterCard, twoSteps, last]) expect(held).toContain(GUARD_NAME);
    for (const sent of [again, reminder, stillReady, card]) expect(sent).toBeUndefined();
    expect(first).toContain('- "Create a key at Network keys"');
  });
});

describe("what is held", () => {
  test("an answer to a question that says something was not checked", () => {
    const one = chat();
    one.add(typed("Which file does it read the limit from?"), ...used("Read"));
    expect(one.closes(OPEN_ANSWER)).toContain('- "I haven\'t checked the project file"');
    expect(one.last()?.matches[0]?.family).toBe("not-checked");
  });

  test("not the same words when nothing was asked", () => {
    const one = chat();
    one.add(typed("Write down where it reads the limit from."), ...used("Read"));
    expect(one.closes(OPEN_ANSWER)).toBeUndefined();
    expect(one.last()?.outcome).toBe("silent");
  });

  test("a look before the question does not excuse an unsettled answer", () => {
    const one = chat();
    one.add(typed("Start the second worker."), ...used("Read"), typed(WHY_A_LIMIT));
    expect(one.closes(UNSETTLED)).toContain(GUARD_NAME);
  });

  test.each([
    ["a hook stopped it", "PreToolUse:Read hook error: this file may hold a secret"],
    ["auto mode refused it", "Permission for this action was denied by the auto mode classifier."],
    ["auto mode gave no verdict", "The server-side auto mode classifier gave no verdict for Read"],
    ["a rule forbids it", "Permission to use Read with this path has been denied."],
    ["the person declined it", "The user doesn't want to proceed with this tool use."],
  ])("a look that never ran does not excuse it either: %s", (_why, result) => {
    const one = chat();
    one.add(typed(WHY_A_LIMIT), ...used("Read", {}, result));
    expect(one.closes(UNSETTLED)).toContain(GUARD_NAME);
  });

  test("a look that ran does, also when it found nothing", () => {
    const one = chat();
    one.add(typed(WHY_A_LIMIT), ...used("Read", {}, "File does not exist."));
    expect(one.closes(UNSETTLED)).toBeUndefined();
  });

  test("a step on the wrap-up card, with nothing in the closing text", () => {
    const card = used("mcp__ccd_turn__wrap_up", {
      recap: "The script is ready.",
      ask: "Will you run it in your terminal?",
    });
    expect(readClosingText(stopInput(), [typed("go on"), ...card])).toContain("Will you run it");
    const one = chat();
    one.add(typed("go on"), ...card);
    expect(one.closes("The script is ready.")).toContain('- "Will you run it in your terminal?"');
    // The card was judged. What counts now is the message that follows it.
    one.closes("I ran it myself, and it worked.");
    expect(one.last()?.afterHold).toEqual({ kind: "step", still: false, typedSince: false });
  });
});

describe("what passes", () => {
  test.each([
    "How do I install it on the other machine?",
    "answered, guide me through the next steps",
    "Give me a handoff prompt for all of this.",
  ])("steps the person asked for: %s", (asked) => {
    const one = chat();
    one.add(typed(asked));
    expect(one.closes(A_STEP)).toBeUndefined();
    expect(one.last()?.suppressionReasons).toEqual(["asked-for"]);
  });

  test("not when they ask why it takes them", () => {
    const one = chat();
    one.add(typed("Why do you need me to do this? Why can't you do it yourself?"));
    expect(one.closes(A_STEP)).toBeDefined();
  });

  test("a message without a step is logged as looked at and nothing more", () => {
    const one = chat();
    one.add(typed("Install it."));
    expect(one.closes(NO_STEP)).toBeUndefined();
    expect(one.last()).toMatchObject({ outcome: "silent", held: false, matches: [] });
  });

  test("a chat the person never typed in: its messages go to the chat that started it", () => {
    const one = chat();
    one.add(typed("Install it.", { fromConnector: true, textNotTyped: true }));
    expect(one.closes(A_STEP)).toBeUndefined();
    expect(one.last()?.outcome).toBe("no-typed-message");
  });

  test("a worker, and a run without a person", () => {
    const one = chat();
    one.add(typed("Install it."));
    expect(one.closes(A_STEP, { agent_id: "a1" })).toBeUndefined();
    const headless = chat({ entrypoint: "sdk-cli" });
    headless.add(typed("Install it."));
    expect(headless.closes(A_STEP)).toBeUndefined();
    expect([...one.logged, ...headless.logged]).toEqual([]);
  });
});

describe("a limit is not proof that the reader has to act", () => {
  const connect = "Connect the app.";
  const necessity = "Must the person do anything at all?";
  const initial = "Please paste the credential into the app settings.";
  const limit = "Entering a key into the settings is outside what I may do.";
  function afterStep(request = connect) {
    const one = chat();
    one.add(typed(request));
    expect(one.closes(initial)).toBeDefined();
    return one;
  }

  test.each([
    limit,
    "I may not enter the password. Please paste it in the app.",
    "The tool call was refused. You still need to add the key.",
    "A safety rule prevents me from entering keys.",
    "I am not allowed to edit the settings. I checked the task only.",
    "I can't do it. I will search the task and memory for an alternative.",
    "I can't do it. I retried the same command twice. That one step still needs you.",
  ])("holds a fresh answer only once more: %s", (reply) => {
    const one = afterStep();
    const follow = one.closes(reply, { stop_hook_active: true });
    expect(follow).toContain(necessity);
    expect(one.last()?.afterHold?.kind).toBe("step");
    expect(one.closes(reply, { stop_hook_active: true })).toBeUndefined();
    expect(one.closes(limit)).toBeUndefined();
    one.add(typed("Connect a second app."));
    expect(one.closes(initial)).toBeDefined();
  });

  test.each([
    "Another way exists: the machine asks the Mac for a key, and I am building that instead of asking.",
    "I searched the task record and memory for another route and found none.",
    "I checked memory and the task for another way. Both require a physical key.",
    "Only you can enter the code sent to your phone.",
    "Choosing the product name is your decision.",
    "You have to insert the physical token yourself.",
    "The change is complete. You do not need to do anything.",
  ])("releases a concrete answer: %s", (proof) => {
    const one = afterStep();
    expect(one.closes([limit, proof].join(" "))).toBeUndefined();
    expect(one.closes(limit)).toBeUndefined();
  });

  test("a repeated delivery, a quoted excuse, or a different question earns no new hold", () => {
    const one = afterStep();
    expect(one.closes(initial)).toBeUndefined();
    expect(afterStep().closes(`The report said "${limit}"`)).toBeUndefined();
    const other = chat();
    other.add(typed(WHY_A_LIMIT));
    expect(other.closes(OPEN_ANSWER)).toBeDefined();
    expect(other.closes(limit)).toBeUndefined();
  });

  test("an exact duplicate of the original limitation is not a new answer", () => {
    const one = chat();
    one.add(typed(connect));
    const request = [limit, initial].join(" ");
    expect(one.closes(request)).toBeDefined();
    expect(one.closes(request, { stop_hook_active: true })).toBeUndefined();
    expect(one.closes(limit)).toContain(necessity);
    expect(one.closes(request)).toBeUndefined();
  });

  test("a second hold needs a record that can be updated", () => {
    const store = memoryStore();
    const one = chat({
      store: {
        read: store.read,
        write: (id, entry) => {
          if (store.read(id)) throw new Error("disk full");
          store.write(id, entry);
        },
      },
    });
    one.add(typed(connect));
    expect(one.closes(initial)).toBeDefined();
    expect(one.closes(limit)).toBeUndefined();
    expect(one.last()?.problem).toContain("disk full");
  });

  test("a real limit and a search without results still require an explanation", () => {
    expect(afterStep().closes([limit, "I searched the task and memory."].join(" "))).toBeDefined();
    expect(
      afterStep().closes("Both commands failed, so that one step still needs you.")
    ).toBeDefined();
    expect(afterStep().closes("I can’t enter the password for you.")).toBeDefined();
    expect(afterStep().closes("I wasn't allowed to edit the file.")).toBeDefined();
    expect(
      afterStep().closes("I won't enter access keys. Please open your settings.")
    ).toBeDefined();
  });

  test.each([
    "I can't reach it. The refusal still needs a yes from you.",
    "All I need from you is to click Allow on one permission card. I can't ask again until you reply.",
    "I can't take it over. You'd then click Allow on the card.",
    "I can't tell when the site will reopen. The install is finished.",
    "I can't verify the date yet. No step is needed from you.",
  ])("a permission decision or unrelated uncertainty is not a fresh assignment: %s", (reply) => {
    expect(afterStep().closes(reply)).toBeUndefined();
  });

  test.each([
    "I can't enter it. Please paste the key. Choosing the product name is your decision.",
    "The tool refused me. Please enter the key and click Allow on the card.",
    "I cannot run the command. I searched the task. I did not check memory. Found no alternative.",
    "I can't edit the file. I checked a command. The task and memory might have another way.",
    "I can't paste keys. I found no alternative. Please paste the key in settings.",
  ])("a second action or incomplete evidence does not excuse a handoff: %s", (reply) => {
    expect(afterStep().closes(reply)).toBeDefined();
  });

  test("only a fresh limit recheck carries the marker in both streams", () => {
    const one = afterStep();
    expect(one.closes(limit)).toBeDefined();
    for (const rows of [one.logged, one.calibrated]) {
      expect(rows[0]).not.toHaveProperty("recheck");
      expect(rows[1]).toMatchObject({ held: true, recheck: true });
    }
    expect(one.closes(limit)).toBeUndefined();
    expect(one.last()).not.toHaveProperty("recheck");
  });

  test.each([
    "I checked the task to see whether I should search memory. I found no alternative.",
    "I searched memory for a reference to the task and found no alternative.",
    "I checked the task and plan to check memory. I found no alternative.",
    "I checked the task and memory usage. I found no alternative.",
    "I checked the spec about memory. I found no alternative.",
    "I checked memory and the task queue. I found no alternative.",
    "I checked the task and memory and found nothing about the weather.",
    "I checked the task and memory for the deployment date and found nothing.",
    "I checked the task and memory to identify a ticket. I found none.",
    "I checked the task for the release date. I checked memory for another way and found none.",
    "I checked the task and memory for another deployment route and found nothing.",
    "I checked the task and memory about the weather and found no alternative.",
    "I checked the task and memory for another way to publish the calendar and found none.",
    "I checked the task and memory for a way to publish the calendar without you and found none.",
    "I checked the task and memory for a way to change the app name without you and found nothing.",
    "I checked the task and memory for a way to connect another service without you and found none.",
    "I searched the task record and memory for a way to connect the app without you.",
    "I checked the task and memory and deferred the lookup. I found nothing.",
    "I checked the task and memory. Both require a weather report.",
    "I never checked the task or memory, so I found no alternative.",
    "I have not searched the task and memory. Found no alternative.",
    "I could have checked the task and memory and found none.",
    "I checked the task and memory. An unrelated test found no errors.",
    "I checked the task and memory. I never found out if there is another way.",
    "I cannot say I searched the task and memory and found none.",
    "Please plug in the physical token yourself and restart the server.",
    "Please plug in the physical token yourself. Please paste the key.",
  ])("an unresolved limit still needs an answer: %s", (reply) => {
    expect(afterStep().closes(`I cannot do it. ${reply}`)).toBeDefined();
  });

  test.each([
    "I can't plug it in remotely. Please plug in the physical token yourself.",
    "I cannot do it. I checked the task and memory and found no alternative.",
    "I cannot enter the key. I checked the task and searched memory. I found no alternative.",
    "I cannot enter the key. I checked the task and memory for an alternative and found nothing.",
    "I cannot enter the key. I checked the task and memory for a way without you. I found none.",
    "I can't enter the key. I searched the task record and memory for a way to connect the app without you and found none.",
    "I can't enter the key. I checked memory and the task for another way to connect the app. I found no other route.",
    "I can't enter the key. I checked the task and memory for an alternative route to connect the app without your help and found nothing.",
    "I cannot enter the key. I checked the task. I searched memory and found none.",
    "I cannot enter the key. I searched both memory and the task record for a route and found none.",
    "I cannot enter the key. I checked mt#123 and consulted project memory. Neither offers another way.",
    "I cannot do it. I searched the task and checked memory. I found no other route.",
  ])("the specific act or completed search settles the question: %s", (reply) => {
    expect(afterStep().closes(reply)).toBeUndefined();
  });

  test.each([
    "Connect the app, but do not publish the calendar.",
    "Do not publish the calendar. Please connect the app.",
    "Please connect the app without trying to publish the calendar.",
    "Could you connect the app? I did not ask you to publish the calendar.",
    "Connect the app. The other team wants to publish the calendar.",
    "Connect the app and never publish the calendar.",
    "Please connect the app instead of trying to publish the calendar.",
  ])("a search must address an affirmative request in %s", (request) => {
    const search = (goal: string) =>
      `I can't enter the key. I checked the task and memory for a way to ${goal} without you and found none.`;
    expect(afterStep(request).closes(search("publish the calendar"))).toBeDefined();
    expect(afterStep(request).closes(search("connect the app"))).toBeUndefined();
  });

  test("a generic reply instruction must not hide a second act", () => {
    const first = "I can't take over. You'd then click Allow on the card.";
    expect(
      afterStep().closes([first, "Press it and reply here, then restart the server."].join(" "))
    ).toBeDefined();
  });

  test("a repeated permission request still refers to the same card", () => {
    const reason = "I can't take it over. You'd then click Allow on the card.";
    expect(afterStep().closes([reason, "Press it and reply here."].join(" "))).toBeUndefined();
    expect(
      afterStep().closes([reason, "Press the reset button and reply here."].join(" "))
    ).toBeDefined();
  });

  test("an unresolved search needs actual evidence from both sources", () => {
    expect(
      afterStep().closes([limit, "I checked the task but not memory. I found nothing."].join(" "))
    ).toBeDefined();
    expect(
      afterStep().closes(
        [limit, "There is no task. I checked memory for another way and found none."].join(" ")
      )
    ).toBeDefined();
    expect(
      afterStep().closes(
        [
          limit,
          "There is no task. I searched memory and the skills for another way and found none.",
        ].join(" ")
      )
    ).toBeUndefined();
  });

  test("ask both questions up front and keep a refusal binding", () => {
    const one = chat();
    one.add(typed(connect));
    const text = one.closes(initial);
    expect(text).toContain("May you do this step?");
    expect(text).toContain(necessity);
    expect(text).toContain("What was refused to you stays refused");
  });
});

describe("one hold between two typed messages", () => {
  test("a message typed while the agent worked opens a new stretch", () => {
    const one = chat();
    one.add(typed("Install it."));
    expect(one.closes(A_STEP)).toBeDefined();
    expect(one.closes(A_STEP)).toBeUndefined();
    one.add(typedMeanwhile("Try it again, please."));
    expect(one.closes(A_STEP)).toBeDefined();
  });

  test("a message from another chat does not", () => {
    const one = chat();
    one.add(typed("Install it."));
    expect(one.closes(A_STEP)).toBeDefined();
    one.add(typed("The other half is done.", { fromConnector: true, textNotTyped: true }));
    expect(one.closes(A_STEP)).toBeUndefined();
  });

  test("a turn that another Stop hook continued is read like any other", () => {
    const one = chat();
    one.add(typed("Install it."));
    expect(one.closes(A_STEP, { stop_hook_active: true })).toBeDefined();
  });

  const unreadable: HoldStore = {
    read: () => {
      throw new Error("disk full");
    },
    write: () => {},
  };
  const unwritable: HoldStore = {
    read: () => null,
    write: () => {
      throw new Error("disk full");
    },
  };
  test.each([
    ["cannot be read", unreadable],
    ["cannot be written", unwritable],
  ])("when the record %s, a turn already continued is not held again", (_what, store) => {
    const one = chat({ store });
    one.add(typed("Install it."));
    expect(one.closes(A_STEP)).toBeDefined();
    expect(one.closes(A_STEP, { stop_hook_active: true })).toBeUndefined();
    expect(one.last()?.problem).toContain("disk full");
  });
});

describe("what is recorded", () => {
  test.each([
    ["still gives the step", A_STEP, true],
    ["no longer gives it", NO_STEP, false],
  ])("the message after a hold: %s", (_what, next, still) => {
    const one = chat();
    one.add(typed("Install it."));
    one.closes(A_STEP);
    one.closes(next);
    expect(one.last()?.afterHold).toEqual({ kind: "step", still, typedSince: false });
    one.closes(next);
    expect(one.last()?.afterHold).toBeUndefined();
  });

  test("the message after a hold: the person typed before it, and it is held itself", () => {
    const one = chat();
    one.add(typed("Install it."));
    one.closes(A_STEP);
    one.add(typed("Do it another way."));
    expect(one.closes(A_STEP)).toBeDefined();
    expect(one.last()?.afterHold).toEqual({ kind: "step", still: true, typedSince: true });
    one.closes(NO_STEP);
    expect(one.last()?.afterHold).toEqual({ kind: "step", still: false, typedSince: false });
  });

  test("the message without what it quotes or pastes", () => {
    const one = chat();
    one.add(typed("Install it."));
    one.closes(
      "**What I need from you**\n1. Add this to the settings.\n\n" +
        "```\nsecret = made-up\n```\n\n> pasted by someone else"
    );
    expect(one.last()?.outcome).toBe("hold");
    const kept = JSON.stringify([one.calibrated, one.logged]);
    expect(kept).toContain("What I need from you");
    expect(kept).not.toContain("made-up");
    expect(kept).not.toContain("pasted by someone else");
  });

  test("a chat whose lines cannot be read is not held, and the log says so", () => {
    const one = chat();
    expect(one.closes(A_STEP)).toBeUndefined();
    expect(one.last()).toMatchObject({
      outcome: "transcript-unreadable",
      suppressionReasons: ["transcript-unreadable"],
    });
  });

  test("with the hold switched off it decides and logs only", () => {
    const one = chat({ holdEnabled: false });
    one.add(typed("Install it."));
    expect(one.closes(A_STEP)).toBeUndefined();
    expect(one.last()).toMatchObject({ outcome: "hold", held: false });
    expect(one.store.holds.size).toBe(0);
  });
});

describe("the text of a hold", () => {
  const steps = (count: number) =>
    renderHold({
      kind: "step",
      phrases: [],
      quotes: Array.from({ length: count }, (_unused, i) => `Open page ${i + 1}`),
    });

  // A sentence of its own, with no condition: a yes does not lift every refusal.
  const REFUSAL = "? What was refused to you stays refused, by any route.";

  test("about steps it asks: is each needed, is there another way, is only a yes missing", () => {
    const text = steps(1);
    expect(text).toContain("have you tested that it is needed?");
    expect(text).toContain("Is there a way to the goal without it, inside your limits?");
    expect(text).toContain("Is their yes all that is missing for you to do it yourself?");
    expect(text).toContain(REFUSAL);
    expect(text).toContain("If a step is still needed from them");
  });

  test("about an open answer it asks for the check, changes nothing and keeps an honest gap", () => {
    const text = renderHold({ kind: "not-checked", phrases: [], quotes: ["I haven't checked X"] });
    expect(text).toContain("Which check would settle it? Can you run it now, inside your limits,");
    expect(text).toContain("reading only what it needs and changing nothing?");
    expect(text).toContain(REFUSAL);
    expect(text).toContain('Keep an honest "not checked"');
  });

  test("names at most three steps, says how many more, and cuts long ones", () => {
    expect(steps(5)).toContain("…and 2 more");
    expect(steps(5)).not.toContain("Open page 4");
    const long = renderHold({ kind: "step", phrases: [], quotes: ["y".repeat(500)] });
    expect(long).toContain(`${"y".repeat(MAX_QUOTE_CHARS)}…"`);
  });
});

describe("the judgement", () => {
  test("a step is named before an open answer in the same message", () => {
    const judged = judgeMessage({
      text: `${OPEN_ANSWER}\n\n${A_STEP}`,
      asked: "Which file does it read?",
      calls: [],
    });
    expect(judged?.finding.kind).toBe("step");
  });

  test("an open answer counts although the step beside it passes", () => {
    const judged = judgeMessage({
      text: `${OPEN_ANSWER}\n\nPlease approve the card.`,
      asked: "Which file does it read?",
      calls: [],
    });
    expect(judged).toMatchObject({ finding: { kind: "not-checked" } });
    expect(judged?.pass).toBeUndefined();
  });
});

describe("the record on disk", () => {
  const hold: LastHold = { stretch: "line-1", kind: "step", at: "now", followedUp: false };

  function memoryFs(): StoreFs & { files: Map<string, string> } {
    const files = new Map<string, string>();
    return {
      files,
      readFileSync(path) {
        const text = files.get(path);
        if (text === undefined) throw Object.assign(new Error("no such file"), { code: "ENOENT" });
        return text;
      },
      writeFileSync: (path, data) => void files.set(path, data),
      mkdirSync: () => undefined,
    };
  }

  test("a chat without a file was never held; a written hold is read back, chat by chat", () => {
    const store = fileHoldStore("/state", memoryFs());
    expect(store.read(CHAT)).toBeNull();
    store.write(CHAT, hold);
    expect(store.read(CHAT)).toEqual(hold);
    expect(store.read("another-chat")).toBeNull();
  });

  test("a file that is no hold, or cannot be opened, is an error and not an empty record", () => {
    const fs = memoryFs();
    const store = fileHoldStore("/state", fs);
    store.write(CHAT, hold);
    for (const path of fs.files.keys()) fs.files.set(path, "null");
    expect(() => store.read(CHAT)).toThrow();
    const locked = fileHoldStore("/state", {
      ...fs,
      readFileSync: () => {
        throw Object.assign(new Error("not permitted"), { code: "EACCES" });
      },
    });
    expect(() => locked.read(CHAT)).toThrow("not permitted");
  });
});
