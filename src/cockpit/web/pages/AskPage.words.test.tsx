import { describe, test, expect, beforeEach, afterEach, mock } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import type { AskItem } from "../widgets/AskDetail";
import { jsonResponse, makeAsk, setupAskPageTests } from "./ask-page-test-support";

const { queries, renderAskPage } = setupAskPageTests();

describe("AskPage takes an answer in words (mt#6344)", () => {
  const ID = "0147caa5-e208-4fac-9b1c-0479787a9a63";
  const WORDS = "Keep the old colour until spring.";

  const OTHER_ID = "0147caa5-e208-4fac-9b1c-0479787a9a64";
  const ANSWER_LABEL = "Your answer";
  const SEND_LABEL = "Send: your answer";

  beforeEach(() => {
    window.sessionStorage.clear();
  });

  afterEach(() => {
    window.sessionStorage.clear();
  });

  function standIn(
    act: () => Response | Promise<Response>,
    readAsk = (id: string) => makeAsk({ id })
  ): { bodies: unknown[] } {
    const bodies: unknown[] = [];
    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/resolve") && init?.method === "POST") {
        bodies.push(JSON.parse(String(init.body)));
        return act();
      }
      if (url.includes("/api/entity-thread/")) return jsonResponse({ state: "degraded" }, 500);
      const id = url.split("/api/asks/")[1];
      if (id === ID || id === OTHER_ID) return jsonResponse({ ask: readAsk(id) });
      return jsonResponse({ state: "degraded" });
    }) as unknown as typeof globalThis.fetch;
    return { bodies };
  }

  async function answerField(): Promise<HTMLTextAreaElement> {
    return (await screen.findByRole("textbox", { name: ANSWER_LABEL })) as HTMLTextAreaElement;
  }

  async function writeAnswer(words: string): Promise<void> {
    fireEvent.change(await answerField(), { target: { value: words } });
  }

  test("restores a draft after remount only for the same question and waits for Send", async () => {
    const { bodies } = standIn(() => jsonResponse({ ok: true }));
    const original = renderAskPage(ID);
    await writeAnswer(WORDS);
    original.unmount();

    const other = renderAskPage(OTHER_ID);
    expect((await answerField()).value).toBe("");
    other.unmount();
    renderAskPage(ID);

    expect((await answerField()).value).toBe(WORDS);
    expect(screen.getByRole("button", { name: SEND_LABEL })).toBeDefined();
    expect(bodies).toEqual([]);
  });

  test("clears the submitted draft after a successful response even if the page has unmounted", async () => {
    const reply = Promise.withResolvers<Response>();
    const { bodies } = standIn(() => reply.promise);
    const client = queries.create({ disableMutationRetry: true });
    const original = renderAskPage(ID, client);
    await writeAnswer(WORDS);
    fireEvent.click(screen.getByRole("button", { name: SEND_LABEL }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    original.unmount();

    const other = renderAskPage(OTHER_ID);
    await writeAnswer("A draft for the other question.");
    reply.resolve(jsonResponse({ ok: true }));
    await waitFor(() => expect(client.isMutating()).toBe(0));
    other.unmount();

    const submitted = renderAskPage(ID);
    expect((await answerField()).value).toBe("");
    submitted.unmount();
    renderAskPage(OTHER_ID);
    expect((await answerField()).value).toBe("A draft for the other question.");
  });

  test("keeps a refused draft when leaving and opening the question again", async () => {
    standIn(() => jsonResponse({ error: "boom" }, 500));
    const original = renderAskPage(ID);
    await writeAnswer(WORDS);
    fireEvent.click(screen.getByRole("button", { name: SEND_LABEL }));
    await screen.findByTestId("ask-action-error");
    original.unmount();

    renderAskPage(ID);

    expect((await answerField()).value).toBe(WORDS);
  });

  test.each<AskItem["state"]>(["responded", "closed", "cancelled", "expired"])(
    "clears a draft when a later read shows the question as %s",
    async (state) => {
      const openAsk = makeAsk({ id: ID });
      let current = openAsk;
      standIn(
        () => jsonResponse({ ok: true }),
        () => current
      );
      const original = renderAskPage(ID);
      await writeAnswer(WORDS);
      original.unmount();

      current = { ...openAsk, state };
      const reread = renderAskPage(ID);
      await screen.findByText(openAsk.question);
      reread.unmount();

      // Even a later read of a stale open record cannot restore the cleared draft.
      current = openAsk;
      renderAskPage(ID);

      expect((await answerField()).value).toBe("");
    }
  );

  test("clears a draft when its text is erased", async () => {
    const { bodies } = standIn(() => jsonResponse({ ok: true }));
    const original = renderAskPage(ID);
    await writeAnswer(WORDS);
    await writeAnswer("");
    original.unmount();

    renderAskPage(ID);

    expect((await answerField()).value).toBe("");
    expect(bodies).toEqual([]);
  });

  test("emptying a written answer discards its note before another reply", async () => {
    const { bodies } = standIn(() => jsonResponse({ ok: true }));
    renderAskPage(ID);
    await writeAnswer(WORDS);
    fireEvent.click(screen.getByRole("button", { name: "Add note" }));
    const label = "Note for the requester";
    fireEvent.change(screen.getByRole("textbox", { name: label }), {
      target: { value: "First reply only" },
    });
    await writeAnswer(`${WORDS} One edit.`);
    expect((screen.getByRole("textbox", { name: label }) as HTMLTextAreaElement).value).toBe(
      "First reply only"
    );
    await writeAnswer("   ");
    await writeAnswer("A different answer.");
    expect(screen.queryByRole("textbox", { name: label })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: SEND_LABEL }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).not.toHaveProperty("note");
  });

  test("a written answer and its context survive a failed send and stay separate on retry", async () => {
    const { bodies } = standIn(() => jsonResponse({ error: "try again" }, 500));
    const page = renderAskPage(ID);
    await writeAnswer(WORDS);
    fireEvent.click(screen.getByRole("button", { name: "Add note" }));
    const note = "Only for the demo.\nLeave the original alone.";
    const label = "Note for the requester";
    const field = screen.getByRole("textbox", { name: label });
    fireEvent.change(field, { target: { value: note } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(bodies).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: SEND_LABEL }));
    await screen.findByTestId("ask-action-error");
    expect(bodies[0]).toMatchObject({ payload: { message: WORDS }, note });
    page.unmount();

    renderAskPage(ID);
    const restored = await screen.findByRole("textbox", { name: label });
    expect((restored as HTMLTextAreaElement).value).toBe(note);
    fireEvent.click(screen.getByRole("button", { name: "Remove note" }));
    fireEvent.click(screen.getByRole("button", { name: SEND_LABEL }));
    await waitFor(() => expect(bodies).toHaveLength(2));
    expect(bodies[1]).not.toHaveProperty("note");
  });

  test("writing sends nothing, and a double tap on Send posts the words once", async () => {
    const { bodies } = standIn(() => jsonResponse({ ok: true }));
    renderAskPage(ID);

    await writeAnswer(`  ${WORDS}\n`);
    expect(bodies).toEqual([]);
    const send = screen.getByRole("button", { name: "Send: your answer" });
    fireEvent.click(send);
    fireEvent.click(send);

    await waitFor(() => expect(bodies.length).toBe(1));
    expect(bodies[0]).toMatchObject({ payload: { message: WORDS } });
  });

  test("a lost reply says it is not known, and keeps the words", async () => {
    standIn(() => {
      throw new TypeError("Failed to fetch");
    });
    renderAskPage(ID);

    await writeAnswer(WORDS);
    fireEvent.click(screen.getByRole("button", { name: "Send: your answer" }));

    expect((await screen.findByTestId("ask-action-error")).textContent).toContain(
      "It is not known whether your response was saved"
    );
    const field = screen.getByRole("textbox", { name: "Your answer" }) as HTMLTextAreaElement;
    expect(field.value).toBe(WORDS);
  });

  test("a refused answer reads as not saved", async () => {
    standIn(() => jsonResponse({ error: "boom" }, 500));
    renderAskPage(ID);

    await writeAnswer(WORDS);
    fireEvent.click(screen.getByRole("button", { name: "Send: your answer" }));

    expect((await screen.findByTestId("ask-action-error")).textContent).toContain(
      "Your response was not saved"
    );
  });
});
