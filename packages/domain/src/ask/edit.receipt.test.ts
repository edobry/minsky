/**
 * An edit and the receipt that takes the operator's answer.
 *
 * The receipt is bound to the wording, so a wording edit ends it. The chat that filed the
 * Ask is given a new one with its own edit. Nobody else is.
 */
import { describe, expect, test } from "bun:test";
import { waitForBlockingAsk, waitUntilAnswered } from "./blocking-wait";
import { BLOCKING_WAIT_KEY, REPLACED_RECEIPTS_METADATA_KEY, editAskContent } from "./edit";
import { blockingWaitDigest } from "./receipt-digest";
import { FakeAskRepository, type CreateAskInput } from "./repository";
import type { EditAskFields, NewReceipt } from "./repository";

const FILER = "com.anthropic.claude-code:conv:1b2c3d4e-0000-4000-8000-0000000000a1";
const OTHER_CHAT = "com.anthropic.claude-code:conv:1b2c3d4e-0000-4000-8000-0000000000b2";
const PROCESS_CLIENT = "com.openai.codex:proc:fixture";
const FIRST_RECEIPT = "8563653b-eaf7-4355-9df9-7a30d8001c22";
const NEW_RECEIPT = "0f6f0a52-6a0c-4f0e-9d53-2f4f6f1f3c11";
const NEVER_ISSUED = "5d1c6e7a-1111-4222-8333-444455556666";
const CORRECTED = "Choose the fix to build first. The alert costs a day more.";
const NOTHING_CHANGED = "Nothing was changed";
const SOMEONE_ELSES = "A title from somebody else";
const QUESTION = {
  kind: "direction.decide" as const,
  title: "Which fix first",
  question: "Choose the fix to build first.",
  options: [
    { label: "Stop check", value: "stop-check" },
    { label: "Alert", value: "alert" },
  ],
};
const PAYLOAD = { chosen: "alert" };
const newWaiterId = () => NEW_RECEIPT;

async function fileAsk(repo: FakeAskRepository, filedBy: string | undefined = FILER) {
  const input: CreateAskInput = {
    ...QUESTION,
    classifierVersion: "v1",
    requestor: "minsky.agent:test",
    filedByAgentId: filedBy,
    routingTarget: "operator",
    blockingWaitDigest: blockingWaitDigest(FIRST_RECEIPT, QUESTION),
  };
  const ask = await repo.create(input);
  for (const state of ["classified", "routed", "suspended"] as const) {
    await repo.transition(ask.id, state);
  }
  return ask;
}

async function answer(repo: FakeAskRepository, id: string) {
  const input = { response: { responder: "operator", payload: PAYLOAD } };
  await repo.respondAndClose(id, input, input);
}

function claim(
  repo: FakeAskRepository,
  id: string,
  waiterId: string,
  as: string | undefined = FILER
) {
  return waitForBlockingAsk(id, waiterId, { repo, callerActorId: as, claim: true });
}

function backgroundWait(repo: FakeAskRepository, id: string, waiterId: string) {
  return waitUntilAnswered(id, waiterId, { repo, sleep: async () => {} });
}

describe("an edit by the chat that filed the Ask", () => {
  test("is given a new receipt that takes the answer, and the old one takes nothing", async () => {
    const repo = new FakeAskRepository();
    const { id } = await fileAsk(repo);

    const edited = await editAskContent(repo, {
      id,
      question: CORRECTED,
      callerActorId: FILER,
      newWaiterId,
    });
    expect(edited.receipt).toEqual({ renewed: true, waiterId: NEW_RECEIPT });
    expect(edited.ask.question).toBe(CORRECTED);
    expect(edited.ask.state).toBe("suspended");

    await answer(repo, id);
    expect(await claim(repo, id, FIRST_RECEIPT)).toMatchObject({ status: "unarmed" });
    expect(await claim(repo, id, NEW_RECEIPT)).toMatchObject({
      status: "answered",
      response: { payload: PAYLOAD },
    });
  });

  test.each(["title", "options", "contextRefs"] as const)("covers an edit of %s", async (field) => {
    const repo = new FakeAskRepository();
    const { id } = await fileAsk(repo);
    const values = {
      title: "Which fix do we build first",
      options: [{ label: "Alert", value: "alert" }],
      contextRefs: [{ kind: "task" as const, ref: "mt#0001" }],
    };

    const edited = await editAskContent(repo, {
      id,
      [field]: values[field],
      callerActorId: FILER,
      newWaiterId,
    });
    expect(edited.receipt).toEqual({ renewed: true, waiterId: NEW_RECEIPT });
    await answer(repo, id);
    expect(await claim(repo, id, NEW_RECEIPT)).toMatchObject({ status: "answered" });
  });

  test("ends the wait that still runs with the old receipt as edited, not as an error", async () => {
    const repo = new FakeAskRepository();
    const { id } = await fileAsk(repo);
    await editAskContent(repo, { id, question: CORRECTED, callerActorId: FILER, newWaiterId });

    expect(await backgroundWait(repo, id, FIRST_RECEIPT)).toMatchObject({
      status: "edited",
      approved: false,
    });
    await expect(backgroundWait(repo, id, NEVER_ISSUED)).rejects.toThrow("is not the receipt of");
  });

  test("leaves the receipt alone when only metadata is edited", async () => {
    const repo = new FakeAskRepository();
    const { id } = await fileAsk(repo);

    const edited = await editAskContent(repo, {
      id,
      metadata: { note: "checked" },
      callerActorId: FILER,
      newWaiterId,
    });
    expect(edited.receipt).toBeUndefined();
    await answer(repo, id);
    expect(await claim(repo, id, FIRST_RECEIPT)).toMatchObject({ status: "answered" });
  });

  test("is refused once the Ask has an answer, so that the old receipt still takes it", async () => {
    const repo = new FakeAskRepository();
    const { id } = await fileAsk(repo);
    await repo.respond(id, { response: { responder: "operator", payload: PAYLOAD } });

    await expect(
      editAskContent(repo, { id, question: CORRECTED, callerActorId: FILER, newWaiterId })
    ).rejects.toThrow(NOTHING_CHANGED);
    expect((await repo.getById(id))?.question).toBe(QUESTION.question);
    expect(await claim(repo, id, NEW_RECEIPT)).toMatchObject({ status: "unarmed" });
    expect(await claim(repo, id, FIRST_RECEIPT)).toMatchObject({ status: "answered" });
  });

  test("writes nothing when the answer lands while the edit is being saved", async () => {
    class AnsweredDuringEdit extends FakeAskRepository {
      override async updateContentAndReceipt(
        id: string,
        fields: EditAskFields,
        receipt: NewReceipt
      ) {
        await answer(this, id);
        return super.updateContentAndReceipt(id, fields, receipt);
      }
    }
    const repo = new AnsweredDuringEdit();
    const { id } = await fileAsk(repo);

    await expect(
      editAskContent(repo, { id, question: CORRECTED, callerActorId: FILER, newWaiterId })
    ).rejects.toThrow(NOTHING_CHANGED);
    expect((await repo.getById(id))?.question).toBe(QUESTION.question);
    expect(await claim(repo, id, NEW_RECEIPT)).toMatchObject({ status: "unarmed" });
    expect(await claim(repo, id, FIRST_RECEIPT)).toMatchObject({ status: "answered" });
  });

  test("gives only one of two edits that were read together a receipt", async () => {
    const repo = new FakeAskRepository();
    const { id } = await fileAsk(repo);
    const asRead = await repo.getById(id);
    if (!asRead) throw new Error("The Ask was not stored");
    const stored = asRead.metadata[BLOCKING_WAIT_KEY] as string;
    const next = blockingWaitDigest(NEW_RECEIPT, { ...QUESTION, question: CORRECTED });

    const first = await repo.updateContentAndReceipt(
      id,
      { question: CORRECTED },
      { expected: stored, scope: asRead, next }
    );
    const second = await repo.updateContentAndReceipt(
      id,
      { question: "Another wording" },
      { expected: stored, scope: asRead, next: "unused" }
    );
    expect(first?.question).toBe(CORRECTED);
    expect(second).toBeNull();
    expect((await repo.getById(id))?.question).toBe(CORRECTED);
  });

  test.each([
    [
      "edit of another field",
      (repo: FakeAskRepository, id: string) => repo.updateContent(id, { title: SOMEONE_ELSES }),
    ],
    [
      "repair of its parent task",
      (repo: FakeAskRepository, id: string) =>
        repo.repairGraphFields(id, { parentTaskId: "mt#0002" }),
    ],
  ])(
    "writes nothing when somebody else's %s lands while the edit is being saved",
    async (_, change) => {
      // The new receipt is computed from the Ask as it was read. Written over a wording that
      // has changed since, it would be handed out as new and fit nothing.
      class ChangedDuringEdit extends FakeAskRepository {
        override async updateContentAndReceipt(
          id: string,
          fields: EditAskFields,
          receipt: NewReceipt
        ) {
          await change(this, id);
          return super.updateContentAndReceipt(id, fields, receipt);
        }
      }
      const repo = new ChangedDuringEdit();
      const { id } = await fileAsk(repo);
      const before = (await repo.getById(id))?.metadata[BLOCKING_WAIT_KEY];

      await expect(
        editAskContent(repo, { id, question: CORRECTED, callerActorId: FILER, newWaiterId })
      ).rejects.toThrow(NOTHING_CHANGED);
      const after = await repo.getById(id);
      expect(after?.question).toBe(QUESTION.question);
      expect(after?.metadata[BLOCKING_WAIT_KEY]).toBe(before);
      expect(after?.metadata[REPLACED_RECEIPTS_METADATA_KEY]).toBeUndefined();
    }
  );

  test("keeps its list of replaced receipts when an edit that was read earlier is saved after it", async () => {
    const repo = new FakeAskRepository();
    const { id } = await fileAsk(repo);
    const readEarlier = (await repo.getById(id))?.metadata ?? {};
    await editAskContent(repo, { id, question: CORRECTED, callerActorId: FILER, newWaiterId });

    await repo.updateContent(id, { metadata: { ...readEarlier, note: "saved late" } });

    expect(await backgroundWait(repo, id, FIRST_RECEIPT)).toMatchObject({ status: "edited" });
    await answer(repo, id);
    expect(await claim(repo, id, NEW_RECEIPT)).toMatchObject({ status: "answered" });
  });

  test("is refused with a receipt that an earlier edit replaced, though the server knows the chat", async () => {
    const repo = new FakeAskRepository();
    const { id } = await fileAsk(repo);
    await editAskContent(repo, { id, question: CORRECTED, callerActorId: FILER, newWaiterId });

    await expect(
      editAskContent(repo, {
        id,
        title: SOMEONE_ELSES,
        callerActorId: FILER,
        waiterId: FIRST_RECEIPT,
      })
    ).rejects.toThrow(NOTHING_CHANGED);
    expect((await repo.getById(id))?.title).toBe(QUESTION.title);
  });

  test("replaces a receipt that somebody else's edit ended, by naming a field again", async () => {
    const repo = new FakeAskRepository();
    const { id } = await fileAsk(repo);
    await editAskContent(repo, { id, question: CORRECTED, callerActorId: OTHER_CHAT });

    const again = await editAskContent(repo, {
      id,
      question: CORRECTED,
      callerActorId: FILER,
      newWaiterId,
    });
    expect(again.receipt).toEqual({ renewed: true, waiterId: NEW_RECEIPT });
    await answer(repo, id);
    expect(await claim(repo, id, NEW_RECEIPT)).toMatchObject({ status: "answered" });
  });
});

describe("a caller the server knows only as a process, or not at all", () => {
  test.each([
    ["a process identity", PROCESS_CLIENT],
    ["no identity", undefined],
  ])("is given a new receipt for %s when it presents the one it holds", async (_, filedBy) => {
    const repo = new FakeAskRepository();
    const { id } = await fileAsk(repo, filedBy);

    const edited = await editAskContent(repo, {
      id,
      question: CORRECTED,
      callerActorId: filedBy,
      waiterId: FIRST_RECEIPT,
      newWaiterId,
    });
    expect(edited.receipt).toEqual({ renewed: true, waiterId: NEW_RECEIPT });
    await answer(repo, id);
    expect(await claim(repo, id, NEW_RECEIPT, filedBy)).toMatchObject({ status: "answered" });
  });

  test.each([
    ["a process identity", PROCESS_CLIENT],
    ["no identity", undefined],
  ])("is given none for %s alone", async (_, filedBy) => {
    const repo = new FakeAskRepository();
    const { id } = await fileAsk(repo, filedBy);

    const edited = await editAskContent(repo, {
      id,
      question: CORRECTED,
      callerActorId: filedBy,
      newWaiterId,
    });
    expect(edited.receipt).toMatchObject({ renewed: false });
  });

  test("is refused with a receipt that is not this Ask's, and nothing is changed", async () => {
    const repo = new FakeAskRepository();
    const { id } = await fileAsk(repo, undefined);

    await expect(
      editAskContent(repo, { id, question: CORRECTED, waiterId: NEVER_ISSUED, newWaiterId })
    ).rejects.toThrow(NOTHING_CHANGED);
    expect((await repo.getById(id))?.question).toBe(QUESTION.question);
  });

  test("cannot use a receipt that an earlier edit replaced", async () => {
    const repo = new FakeAskRepository();
    const { id } = await fileAsk(repo, undefined);
    await editAskContent(repo, { id, question: CORRECTED, waiterId: FIRST_RECEIPT, newWaiterId });

    await expect(
      editAskContent(repo, { id, title: "Taken over", waiterId: FIRST_RECEIPT })
    ).rejects.toThrow(NOTHING_CHANGED);
  });
});

describe("an edit by anyone else", () => {
  test("is given no receipt, says that the filer's one is dead, and ends the filer's wait as edited", async () => {
    const repo = new FakeAskRepository();
    const { id } = await fileAsk(repo);
    const before = (await repo.getById(id))?.metadata[BLOCKING_WAIT_KEY];

    const edited = await editAskContent(repo, {
      id,
      question: CORRECTED,
      callerActorId: OTHER_CHAT,
      newWaiterId,
    });
    expect(edited.receipt).toMatchObject({ renewed: false });
    expect(edited.receipt).toMatchObject({
      reason: expect.stringContaining("no longer works"),
    });
    expect(edited.ask.metadata[BLOCKING_WAIT_KEY]).toBe(before);
    expect(await backgroundWait(repo, id, FIRST_RECEIPT)).toMatchObject({ status: "edited" });
    await answer(repo, id);
    expect(await claim(repo, id, FIRST_RECEIPT)).toMatchObject({ status: "unarmed" });
    expect(await claim(repo, id, NEW_RECEIPT, OTHER_CHAT)).toMatchObject({ status: "unarmed" });
  });

  test("says nothing about the receipt when the wording stays the same", async () => {
    const repo = new FakeAskRepository();
    const { id } = await fileAsk(repo);

    const edited = await editAskContent(repo, {
      id,
      question: QUESTION.question,
      callerActorId: OTHER_CHAT,
    });
    expect(edited.receipt).toBeUndefined();
    await answer(repo, id);
    expect(await claim(repo, id, FIRST_RECEIPT)).toMatchObject({ status: "answered" });
  });
});

describe("the list of replaced receipts", () => {
  test("cannot be written by a caller, at create or with an edit", async () => {
    const repo = new FakeAskRepository();
    const planted = { [REPLACED_RECEIPTS_METADATA_KEY]: ["planted"] };
    const created = await repo.create({
      ...QUESTION,
      classifierVersion: "v1",
      requestor: "minsky.agent:test",
      metadata: planted,
    });
    expect(created.metadata[REPLACED_RECEIPTS_METADATA_KEY]).toBeUndefined();

    const edited = await editAskContent(repo, { id: created.id, metadata: planted });
    expect(edited.ask.metadata[REPLACED_RECEIPTS_METADATA_KEY]).toBeUndefined();
  });
});
