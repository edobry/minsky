// Tests for the recogniser of steps handed to the reader (mt#5635). The texts keep the sentence
// shapes of real messages; names, hosts and products are made up.
import { describe, expect, test } from "bun:test";
import { findHandedOverSteps } from "./handed-over-step";

/** `none`, `held`, or the reason the request is left alone. */
const verdict = (text: string): string => {
  const found = findHandedOverSteps(text);
  if (!found) return "none";
  return found.pass ?? "held";
};

describe("a text that gives the reader a step", () => {
  const held: Array<[shape: string, text: string]> = [
    [
      "numbered steps under a heading that names the reader's part, with a stated limit",
      "**What I need from you, in one visit**\n\n" +
        "I won't enter access keys, and the app doesn't let me click on that site.\n\n" +
        "1. Create a key at [Network keys](https://keys.example.com): reusable, 90 days.\n" +
        '2. At [cloud.example.com](https://cloud.example.com), open the "Cloud" menu and add ' +
        "`*.example.net` to the allowed domains.",
    ],
    [
      "numbered steps under a lead line",
      "Only the key is left for you to enter yourself:\n1. Create it at Network keys.\n" +
        "2. Add it as `NETWORK_KEY` in the settings at cloud.example.com, not in any chat.",
    ],
    [
      "steps inside a bullet that asks whether they were done",
      "**What needs you**\n- **Have you added the key?** The card couldn't include it. If not, " +
        "create one at [Network keys](https://keys.example.com). Then add it as `NETWORK_KEY`.",
    ],
    [
      "a heading that says how many steps are left",
      "**Two steps left, both yours**\n1. In that tab, click **Generate key** and copy the key.\n" +
        '2. Open the "Cloud" menu and add the variable.\n\nThen write "done" here.',
    ],
    [
      "steps in running text that end in an answer in this chat",
      "The form is still ready in Chrome: generate the key, add it as `NETWORK_KEY` in your " +
        'environment, then write "done" here.',
    ],
    [
      "one step called the reader's own",
      "If you haven't added `NETWORK_KEY` yet, that is still the one step only you can do.",
    ],
    [
      "no limit named: things needed from the reader",
      "To start the test, I need two things from you:\n\n1. Finish the sign-in that opened in your " +
        "browser.\n2. Then run `agent` there, type `/config`, and turn off Enable Telemetry.",
    ],
    [
      "no limit named: a bare imperative with the reader's own machine in it",
      "Restart your local cockpit daemon when convenient — that's what makes this live.",
    ],
    [
      "a step put as what will happen",
      "Computer Use refused Terminal, so I can't enter the password for you. You'd enter the sync " +
        "password once at a hidden prompt.",
    ],
    [
      "a step put as a question",
      "Can you run that command in your own terminal and paste it here?",
    ],
    ["a step called yours to run", "It needs two local restarts, which are yours to run."],
    ["a polite request", "Please open the supervisor's chat and answer its request."],
    [
      "an approval next to a step",
      "**What I need from you**\n1. Accept the card.\n2. Add the key in the settings.",
    ],
    ["an approval and work in one sentence", "Please approve the card and restart the service."],
    ["a yes on a button, then work", "Please tap Allow, then restart the daemon."],
    ["an approval, then a sign-in", "Please approve the card, then log in."],
    ["an approval, then a command without an object", "Please approve the card, then reboot."],
    ["the same with more after it", "Please approve the card, reboot, and tell me what it says."],
    ["the same with a time", "Please approve the card and restart once it is through."],
    ["the same after a semicolon", "Please approve the card; then reboot."],
    ["the same after a dash", "Please approve the card – then reboot."],
    ["the same in brackets", "Please approve the card (then reboot)."],
    ["the same in a sentence of its own", "Please approve the card. Then reboot."],
    ["a request without an article", "Please send me screenshots of the two pages."],
    ["the same beside an approval", "Please grant access and share the link."],
    ["work joined by a sign", "Please approve the card & restart the service."],
    ["work that comes last", "Please approve the card, finally restart the service."],
    ["work after the approved plan", "Please approve the plan. Then restart your Mac."],
    [
      "work after an approved row",
      "Please approve these steps: merge the branch. Then restart it.",
    ],
    [
      "work after an approved list",
      "Please approve this list:\n- Merge the branch\nThen restart it.",
    ],
    [
      "work beside an item with an approved list",
      "**What I need from you**\n1. Please approve these:\n   - Merge the branch\n2. Restart it.",
    ],
    ["work in a row with it", "Please approve the merge, close the task, and delete the branch."],
    [
      "work in a list after an approval",
      "Please approve these two cards, then do the following:\n- Restart the service",
    ],
    [
      "work without an article",
      "Please accept the invite, open the settings page, and turn on notifications.",
    ],
    ["an approval given by work", "Please approve it by running the command in your terminal."],
    [
      "work after what is approved",
      "Please approve the request to delete it, then restart the app.",
    ],
    ["work after a time", "Please approve the card once it appears and restart the service."],
    [
      "work after what the writer does first",
      "Please approve the card once I have deployed it, then restart the service.",
    ],
    ["work after what the writer sent", "Please approve the card I sent and restart the service."],
    ["work with what it is for", "Please approve the card and restart it so it can reload."],
    ["a purchase and work in one sentence", "Please upgrade to Pro and install the new build."],
    ["a look and work in one sentence", "Please open the result page and restart the service."],
    [
      "a change that sounds like a way there, then an approval",
      "Please switch the production deployment to staging and approve the card.",
    ],
    ["something opened that is no view", "Please open the port for email and approve the card."],
    ["a small act on a page", "On the settings page, please check the box and approve the card."],
    ["work once a yes is given", "Once you have tapped Allow, please restart the service."],
    ["what the step is for", "Please restart the daemon to turn it on."],
    ["work, with a result to report", "Please open the firewall and report the result."],
    [
      "a fact to confirm",
      "I left it alone, since only you can confirm whether the other chat is still working on it.",
    ],
    [
      "work, with a yes in what follows from it",
      "Will you run the command yourself, or switch the chat, so I can run it and you just tap Allow?",
    ],
    [
      "work, with a phone in its purpose",
      "Please restart the daemon so that your phone reconnects.",
    ],
    ["work, with a payment before it", "Once the payment is through, the restart is yours to run."],
    [
      "an approval, and work in the next sentence",
      "Please approve the card. Then restart the service.",
    ],
    [
      "a look, and work in the next sentence",
      "Please open the preview to see it. Then restart the service.",
    ],
    [
      "steps listed below an option",
      "**Shall we finish the sign-in?**\n- **Finish it** (my recommendation):\n" +
        "  1. In the app, open this chat's Browser pane.\n  2. Type the name of your team.\n" +
        "- **Leave it:** nothing changes.",
    ],
    [
      "a step to report back on",
      "Add the two records at the provider, then tell me and I'll watch until they answer.",
    ],
    ["a small step", "You'll only have to paste one short line per chat."],
    ["a step announced before it is named", "You'll have to do one thing yourself, once per chat."],
    [
      "something only the reader can hand over",
      "It is left out because it needs a free key from you.",
    ],
    ["a text to paste", "Paste this into the message box:\n\n```\ncompact now\n```"],
    ["a message to carry", "For the other chat, please pass on:\n\n> The tests pass."],
    [
      "steps after saying that something needs the reader",
      "I need you for five minutes: create a token with one command, sign the service in to the app.",
    ],
    [
      "a request after an approved list",
      "Please approve this list:\n- Please merge the branch.\nPlease restart the service.",
    ],
    ["a request in a list below a look", "Please open the report:\n- Please restart the service."],
    ["work in a list below a look", "Please open the report:\n- Restart the service."],
  ];
  test.each(held)("%s", (_shape, text) => {
    expect(verdict(text)).toBe("held");
  });
});

describe("a text without a step for the reader", () => {
  const none: Array<[shape: string, text: string]> = [
    ["a pointer to a result", "Open the preview to see it: http://localhost:3000"],
    ["a polite pointer to a result", "Please open the preview to see it."],
    ["a pointer put as a question", "Could you open the report and look at the second table?"],
    ["how to undo something", "To undo it, run `git revert abc` and restart the service."],
    ["what the reader has said", "You said you would upgrade later."],
    ["how to turn something on", "To turn it on, open your settings and flip the switch."],
    ["nothing needed", "Nothing is needed from you. The service restarts by itself."],
    ["a denied step", "You don't need to restart anything: the service picks it up."],
    [
      "the writer's own plan",
      "Next steps:\n- Run the migration on a copy.\n- Restart the service.\n- Update the page.",
    ],
    ["the writer's own next step", "Once the build finishes, I'll restart the service."],
    ["an offer", "If you'd like it off, open your settings and turn off the switch."],
    ["a quoted request", 'The page says "Please sign in and paste your code".'],
    [
      "a request in a block quote",
      "The other chat wrote:\n\n> Please open your terminal and run it.",
    ],
    ["a request in code", "The prompt is now:\n\n```\nPlease open your terminal and run it.\n```"],
    ["a table", "| Step | Who |\n| --- | --- |\n| Restart your daemon | the service itself |"],
    ["a claim without a step", "The deploy requires Railway access."],
    ["a verb that is a noun", "Test helpers and start scripts moved to your new folder."],
    ["a name in capitals", "STOP holds on all five of your chats."],
    ["a question about a choice", "Is it yes to all ten, or which numbers would you change?"],
    ["nothing needs the reader", "Nothing needs you. Restart of the service: done."],
    ["an answer needed from the reader", "The second one needs an answer from you: yes or no."],
    ["an offer turned round", "Delete it if you don't want it."],
    [
      "options under a question",
      "May I replace this key?\n1. **Yes, when I'm at my Mac** (my recommendation): say when.\n" +
        "2. **Close the address now, replace the key later:** your phone won't connect until then.",
    ],
    [
      "lettered options under what needs the reader",
      "## What needs you\n\n1. **Switch on the second review?** It is merged and off.\n" +
        "   - a. Switch it on as built.\n   - b. Keep it off until your next visit.",
    ],
    [
      "a yes to the writer's own plan",
      "Tell me and I'll do it: restart the service, check the page.",
    ],
    [
      "a choice beside the writer's step",
      "Next in line:\n- Move the parser to a package, your pick.",
    ],
    [
      "what a program does",
      "Once they are recorded, the planner will:\n- put the large model first within your limits;",
    ],
    ["a decision that is the reader's", "How long it waits is yours to set."],
    [
      "a permission that is the reader's",
      "They ask first, because that permission is yours to give.",
    ],
    ["a status heading", "**Open for you**\n- the name of the page"],
    ["how something is set", "Reminders: set for Monday and Friday, when I read your messages."],
  ];
  test.each(none)("%s", (_shape, text) => {
    expect(verdict(text)).toBe("none");
  });
});

describe("a step that is left alone", () => {
  const passed: Array<[reason: string, text: string]> = [
    ["approval", "Still waiting on you: accept the card with the seven hosts once it appears."],
    ["approval", "If it shows you a sign-in link, please approve it."],
    ["approval", "Please tap Allow on its browser prompt."],
    ["approval", "Please tap Allow when it asks, so that I can go on."],
    ["approval", "Please approve the card."],
    ["approval", "Please approve the start and stop times."],
    ["approval", "Please approve the card so I can deploy and restart."],
    [
      "approval",
      "Please approve it, so that I can deploy it, restart the service and check the logs.",
    ],
    ["approval", "Please approve the card, and I'll deploy it and restart the service."],
    ["approval", "Please approve the card, I'll restart the service and check the logs."],
    ["approval", "Please approve the card after I deploy it and restart the service."],
    ["approval", "Please approve the card so the service can reload and restart the job."],
    ["approval", "Please tap Allow, and the installer will finish and close the window."],
    ["approval", "Please approve the request to merge the branch and close the task."],
    ["approval", "Please open the app and allow it to read and change the files."],
    ["approval", "Please approve it by tapping Allow."],
    ["approval", "Please allow the app to read, change, and delete the files."],
    ["approval", "Please authorize me to merge it, restart the service, and check the logs."],
    ["approval", "Please confirm that I may merge it and restart the service."],
    ["approval", "Please approve it, which lets me merge the branch and restart the service."],
    ["approval", "Please tap Allow to let it install the update and restart the service."],
    ["approval", "Please approve these steps: merge the branch, close the task, restart the app."],
    ["approval", "Please approve this list:\n1. Merge the branch.\n2. Restart your daemon."],
    ["approval", "Please approve these two:\n- Deploy\n- Restart"],
    ["approval", "Please open the app and tap Allow."],
    ["approval", "Please open Safari and approve the request."],
    ["approval", "Please confirm that the change may go in without another yes."],
    ["approval", "It needs you to open the page and confirm it."],
    ["approval", "Please approve the card. Then I'll restart the service."],
    ["approval", "Please open the test page on your phone and confirm it."],
    ["money-or-usage", "At 95% the reset is yours to press."],
    ["money-or-usage", "I stop there, because the reset is yours to press."],
    ["person-only", "Please enter the six-digit code from your authenticator app."],
    ["person-only", "On your phone, open the app and enter the code."],
    ["money-or-usage", "Please upgrade to Pro on the billing page."],
    ["money-or-usage", "Please go to the billing page and buy the larger plan."],
    ["approval", "Please approve this list:\n- Please restart the service."],
    [
      "approval",
      "**Please approve:**\n- You will restart the service.\n- The key is yours to paste.",
    ],
  ];
  test.each(passed)("%s: %s", (reason, text) => {
    expect(verdict(text)).toBe(reason);
  });
});

describe("who is meant to act now", () => {
  const report = [
    "Still to do: push and merge the fix, then bring you the result.",
    "Press Cancel if you see one.",
    "If the pop-up is still there or comes back, press Cancel. I will update you.",
    "If the pop-up is still there or comes back, press Cancel and I will send you the result.",
    "If that dialog appears again, click Dismiss to return to your work.",
    "Still to do:\n- Push the fix and bring you the result.",
    "Waiting for your choice: run the upgrade now or after your meeting.",
    "The other agent asked me to finish your patch: merge the changes and tell you.",
    "I am waiting for your decision: run them now, or after your meeting.",
    "You’d open the log to trust the result, step in or close the task.",
    "Another chat tried to hand me a job: finish and merge your changes.",
  ];
  test.each(report)("no immediate request in %s", (text) => {
    expect(verdict(text)).toBe("none");
  });
  test.each(report)("a separate request still counts after %s", (text) => {
    const request = "Please restart your server.";
    const result = findHandedOverSteps([text, request].join(" "));
    expect(result?.steps.map((step) => step.quote)).toEqual([request]);
    expect(result?.pass).toBeUndefined();
  });
  test.each([
    "Still to do: please push your changes.",
    "What I need from you: press Cancel on the dialog.",
    "If you have not done so, restart your server.",
    "Please run the check now, or after your meeting.",
    "I cannot do that from here. You'd open the app and enter your password.",
    "Another chat asked me to do that. Can you merge the changes?",
  ])("still a request in %s", (text) => {
    expect(verdict(text)).toBe("held");
  });
});

describe("what is reported about a step", () => {
  test("the quote is the writer's own text without markup, the clause has it blanked", () => {
    const found = findHandedOverSteps(
      "**What I need from you**\n1. Add **the key** as `NETWORK_KEY` in [the settings](https://x.example)."
    );
    const blanked = `Add the key as ${"·".repeat(13)} in the settings.`;
    expect(found?.steps).toEqual([
      {
        kind: "told",
        acts: [{ verb: "Add", words: blanked }],
        clause: blanked,
        quote: "Add the key as `NETWORK_KEY` in the settings.",
      },
    ]);
  });

  test("every step is listed, in the order of the text", () => {
    const found = findHandedOverSteps(
      "**What I need from you**\n1. Open the menu.\n2. Paste the key; then save it."
    );
    const acts = found?.steps.flatMap((step) => step.acts);
    expect(acts?.map((act) => act.verb)).toEqual(["Open", "Paste", "save"]);
  });

  test("the acts of one sentence are told apart, each with its own words and the place", () => {
    const found = findHandedOverSteps(
      "In the settings, please approve the card, open the list and remove the old key."
    );
    expect(found?.steps.map((step) => step.acts)).toEqual([
      [
        { verb: "approve", words: "In the settings, approve the card" },
        { verb: "remove", words: "In the settings, remove the old key." },
      ],
    ]);
  });
});

test.each([
  ["You'd open the dashboard to check the status, then restart the server.", "restart"],
  ["You would open the log to check the result and paste the key.", "paste"],
  ["You'd open the view to inspect the queue, then remove the file.", "remove"],
])("a walkthrough cannot hide the next action in the same clause: %s", (line, verb) => {
  const found = findHandedOverSteps(line);
  expect(found?.steps.flatMap((step) => step.acts.map((act) => act.verb))).toEqual([verb]);
  expect(found?.pass).toBeUndefined();
});

test("a physical token excuses only the physical action", () => {
  expect(findHandedOverSteps("Please plug in the physical token yourself.")?.pass).toBe(
    "person-only"
  );
  expect(findHandedOverSteps("Please paste the physical token identifier.")?.pass).toBeUndefined();
});
