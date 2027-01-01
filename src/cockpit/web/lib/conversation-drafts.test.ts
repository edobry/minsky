import { describe, expect, test } from "bun:test";
import { createConversationDraftStore } from "./conversation-drafts";
import type { ConversationRecipient, DraftSubmission } from "./conversation-drafts";

const recipient: ConversationRecipient = {
  projectId: "project-a",
  harnessKind: "claude-code",
  harnessSessionId: "conversation-1",
};
const other: ConversationRecipient = { ...recipient, harnessSessionId: "conversation-2" };

function createStore() {
  let next = 0;
  return createConversationDraftStore({ createSubmissionId: () => `submission-${++next}` });
}

function submit(
  store: ReturnType<typeof createStore>,
  target: Parameters<ReturnType<typeof createStore>["beginSubmission"]>[0]
): DraftSubmission {
  const submission = store.beginSubmission(target);
  if (!submission) throw new Error("expected a submission");
  return submission;
}

describe("conversation draft keys", () => {
  test("reads an exact copy of a recipient as the same draft", () => {
    const store = createStore();

    store.setText(recipient, "hello");

    expect(store.getSnapshot({ ...recipient }).text).toBe("hello");
  });

  test("separates each part of the identity, including separator collisions and case", () => {
    const store = createStore();
    const recipients: ConversationRecipient[] = [
      { projectId: "a:b", harnessKind: "c", harnessSessionId: "d" },
      { projectId: "a", harnessKind: "b:c", harnessSessionId: "d" },
      { projectId: "a", harnessKind: "b", harnessSessionId: "c:d" },
      { projectId: "A", harnessKind: "b", harnessSessionId: "c:d" },
      { projectId: "a ", harnessKind: "b", harnessSessionId: "c:d" },
    ];

    recipients.forEach((target, index) => store.setText(target, `draft ${index}`));

    expect(recipients.map((target) => store.getSnapshot(target).text)).toEqual(
      recipients.map((_, index) => `draft ${index}`)
    );
  });

  test("ignores fields outside the identity", () => {
    const store = createStore();
    const viaRoute = { ...recipient, workspaceId: "w1", route: "/a", driveId: "d1" };

    store.setText(viaRoute, "hello");

    expect(store.getSnapshot(recipient).text).toBe("hello");
  });

  test("refuses an identity with an empty part", () => {
    const store = createStore();

    expect(() => store.setText({ ...recipient, harnessSessionId: "" }, "x")).toThrow(
      "harnessSessionId"
    );
  });
});

describe("snapshots and subscribers", () => {
  test("keeps a snapshot reference until that draft changes", () => {
    const store = createStore();
    const empty = store.getSnapshot(recipient);
    expect(store.getSnapshot(recipient)).toBe(empty);

    store.setText(recipient, "hello");
    const first = store.getSnapshot(recipient);
    store.setText(other, "elsewhere");

    expect(first).not.toBe(empty);
    expect(store.getSnapshot(recipient)).toBe(first);
    expect(empty.text).toBe("");
  });

  test("tells every reader of a change once, until it unsubscribes", () => {
    const store = createStore();
    const seen: string[] = [];
    const read = () => seen.push(store.getSnapshot(recipient).text);
    const stopFirst = store.subscribe(read);
    store.subscribe(read);

    store.setText(recipient, "one");
    store.setText(recipient, "one");
    stopFirst();
    store.setText(recipient, "two");

    expect(seen).toEqual(["one", "one", "two"]);
  });

  test("changes nothing when a reader subscribes again", () => {
    const store = createStore();
    store.setText(recipient, "hello");
    submit(store, recipient);
    const before = store.getSnapshot(recipient);
    let changes = 0;

    store.subscribe(() => changes++)();
    store.subscribe(() => changes++);

    expect(changes).toBe(0);
    expect(store.getSnapshot(recipient)).toBe(before);
  });
});

describe("submissions", () => {
  test("clears the unchanged draft on acknowledgement, only for its recipient", () => {
    const store = createStore();
    store.setText(recipient, "hello");
    store.setText(other, "hello");
    const sent = submit(store, recipient);

    expect(store.acknowledge(other, sent.id)).toBe("ignored");
    expect(store.acknowledge(recipient, sent.id)).toBe("cleared");

    expect(store.getSnapshot(recipient).text).toBe("");
    expect(store.getSnapshot(recipient).submissions).toEqual([]);
    expect(store.getSnapshot(other).text).toBe("hello");
  });

  test("sends nothing for a blank draft or while the same text is in flight", () => {
    const store = createStore();
    store.setText(recipient, "  \n");
    expect(store.beginSubmission(recipient)).toBeUndefined();

    store.setText(recipient, "hello");
    submit(store, recipient);

    expect(store.beginSubmission(recipient)).toBeUndefined();
  });

  test("keeps identical text that was retyped after sending", () => {
    const store = createStore();
    store.setText(recipient, "hello");
    const sent = submit(store, recipient);
    store.setText(recipient, "");
    store.setText(recipient, "hello");

    expect(store.acknowledge(recipient, sent.id)).toBe("kept");
    expect(store.getSnapshot(recipient).text).toBe("hello");
    expect(submit(store, recipient).id).not.toBe(sent.id);
  });

  test("gives identical text a new identity after an acknowledgement", () => {
    const store = createStore();
    store.setText(recipient, "hello");
    const first = submit(store, recipient);
    store.acknowledge(recipient, first.id);
    store.setText(recipient, "hello");
    const second = submit(store, recipient);

    expect(second.id).not.toBe(first.id);
    expect(second.revision).toBeGreaterThan(first.revision);
    expect(store.acknowledge(recipient, first.id)).toBe("ignored");
    expect(store.getSnapshot(recipient).text).toBe("hello");
  });

  test("handles acknowledgements that arrive out of order", () => {
    const store = createStore();
    store.setText(recipient, "first");
    const first = submit(store, recipient);
    store.setText(recipient, "second");
    const second = submit(store, recipient);
    store.setText(recipient, "third");

    expect(store.acknowledge(recipient, second.id)).toBe("kept");
    expect(store.acknowledge(recipient, first.id)).toBe("kept");
    expect(store.getSnapshot(recipient).text).toBe("third");
    expect(store.getSnapshot(recipient).submissions).toEqual([]);
  });

  test("keeps a failed earlier send visible after a later one", () => {
    const store = createStore();
    store.setText(recipient, "first");
    const first = submit(store, recipient);
    store.setText(recipient, "second");
    const second = submit(store, recipient);

    expect(store.markFailed(recipient, first.id)).toBe(true);
    store.acknowledge(recipient, second.id);

    expect(store.getSnapshot(recipient).submissions).toEqual([{ ...first, status: "failed" }]);
    expect(store.dismiss(recipient, first.id)).toBe(true);
    expect(store.getSnapshot(recipient).submissions).toEqual([]);
  });

  for (const [name, mark] of [
    ["failed", "markFailed"],
    ["uncertain", "markUncertain"],
  ] as const) {
    test(`keeps the text of a ${name} send and retries it under the same identity`, () => {
      const store = createStore();
      store.setText(recipient, "hello");
      const sent = submit(store, recipient);

      store[mark](recipient, sent.id);
      expect(store.getSnapshot(recipient).text).toBe("hello");
      expect(store.getSnapshot(recipient).submissions[0]?.status).toBe(name);

      expect(submit(store, recipient)).toEqual(sent);
      expect(store.acknowledge(recipient, sent.id)).toBe("cleared");
    });
  }

  test("ignores a late failure and does not dismiss a send in flight", () => {
    const store = createStore();
    store.setText(recipient, "hello");
    const sent = submit(store, recipient);

    expect(store.dismiss(recipient, sent.id)).toBe(false);
    store.acknowledge(recipient, sent.id);

    expect(store.markFailed(recipient, sent.id)).toBe(false);
    expect(store.markUncertain(recipient, sent.id)).toBe(false);
  });

  test("makes distinct identities in separate stores by default", () => {
    const ids = [createConversationDraftStore(), createConversationDraftStore()].map((store) => {
      store.setText(recipient, "hello");
      return store.beginSubmission(recipient)?.id;
    });

    expect(new Set(ids).size).toBe(2);
  });
});

describe("unresolved launches", () => {
  test("isolates each launch", () => {
    const store = createStore();
    const first = store.openLaunch();
    const second = store.openLaunch();

    store.setText(first, "one");
    store.setText(second, "two");

    expect(store.getSnapshot(first).text).toBe("one");
    expect(store.getSnapshot(second).text).toBe("two");
    expect(store.getSnapshot(recipient).text).toBe("");
  });

  test("moves the draft and its pending send on confirmation", () => {
    const store = createStore();
    const launch = store.openLaunch();
    store.setText(launch, "hello");
    const sent = submit(store, launch);

    expect(store.promoteLaunch(launch, recipient)).toBe("promoted");
    expect(store.promoteLaunch(launch, recipient)).toBe("promoted");
    expect(store.getSnapshot(recipient).text).toBe("hello");
    expect(store.getSnapshot(launch)).toBe(store.getSnapshot(recipient));
    expect(store.acknowledge(launch, sent.id)).toBe("cleared");
    expect(store.getSnapshot(recipient).text).toBe("");
  });

  test("never replaces existing text", () => {
    const store = createStore();
    const launch = store.openLaunch();
    store.setText(launch, "from launch");
    store.setText(recipient, "already there");

    expect(store.promoteLaunch(launch, recipient)).toBe("occupied");

    expect(store.getSnapshot(recipient).text).toBe("already there");
    expect(store.getSnapshot(launch).text).toBe("from launch");
  });

  test("does not overwrite a recipient's unresolved send", () => {
    const store = createStore();
    store.setText(recipient, "sent");
    const sent = submit(store, recipient);
    store.setText(recipient, "");
    const launch = store.openLaunch();
    store.setText(launch, "from launch");

    expect(store.promoteLaunch(launch, recipient)).toBe("occupied");
    expect(store.getSnapshot(recipient).submissions[0]?.id).toBe(sent.id);
  });

  test("attaches an empty launch to existing text without changing it", () => {
    const store = createStore();
    const launch = store.openLaunch();
    store.setText(recipient, "already there");

    expect(store.promoteLaunch(launch, recipient)).toBe("promoted");
    expect(store.getSnapshot(launch).text).toBe("already there");
  });

  test("refuses to move a confirmed launch to another recipient", () => {
    const store = createStore();
    const launch = store.openLaunch();
    store.setText(launch, "hello");
    store.promoteLaunch(launch, recipient);

    expect(store.promoteLaunch(launch, other)).toBe("conflict");
    expect(store.getSnapshot(other).text).toBe("");
  });

  test("refuses a launch that another store opened", () => {
    const store = createStore();
    const foreign = createStore().openLaunch();

    expect(() => store.promoteLaunch(foreign, recipient)).toThrow("launch");
  });
});
