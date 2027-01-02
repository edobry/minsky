/**
 * AskDetail entity-reference adoption tests (mt#3175).
 *
 * Covers:
 *   - Shape 3: `ask.parentTaskId` renders through the shared <EntityRef>
 *     (a real link, not dead monospace text).
 *   - Shape 2: option label/description route through the inline-only
 *     `<LinkifiedText>` path (linkify without <Prose>'s block Markdown),
 *     and the stale mt#2556 "Plain text" comment is gone.
 *
 * `global.fetch` is stubbed (no real network) — QueryClientProvider is
 * required because both useEntityIndex (AskDetail) and useResolvedEntityLabel
 * (EntityRef, used inside <EntityRef>/<Prose>) call TanStack Query hooks.
 *
 * Run via: bun run test:components
 */
import { jsonResponse } from "../test-utils/query-client";
import { describe, test, expect, afterEach, beforeEach, mock } from "bun:test";
import { render, cleanup, waitFor, screen, fireEvent } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ENTITY_REF_ATTR } from "../lib/peek-dismiss";
import {
  AskDetail,
  type AskItem,
  type AskActionInFlight,
  AskActionError,
  resolveAsk,
} from "./AskDetail";
import { inlineActionsFor } from "../lib/ask-groups";

const originalFetch = global.fetch;

afterEach(() => {
  cleanup();
  global.fetch = originalFetch;
});

function fallback(): Response {
  return jsonResponse({ state: "degraded", reason: "not mocked" });
}

function baseAsk(overrides: Partial<AskItem> = {}): AskItem {
  return {
    id: "ask-1",
    kind: "direction.decide",
    state: "detected",
    title: "Pick an approach",
    question: "Which way should we go?",
    requestor: "agent-1",
    createdAt: new Date().toISOString(),
    windowMissedCount: 0,
    metadata: {},
    ...overrides,
  };
}

function renderAsk(
  ask: AskItem,
  actionState: {
    acting?: AskActionInFlight | null;
    actionError?: unknown;
    onResolve?: (ask: AskItem, letter: string, note?: string) => void;
  } = {}
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <AskDetail
          ask={ask}
          onResolve={actionState.onResolve ?? (() => {})}
          onAnswerInWords={() => {}}
          acting={actionState.acting ?? null}
          actionError={actionState.actionError}
          onClose={() => {}}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

describe("AskDetail — the downside a permission question names (mt#6154)", () => {
  test("shows what depends on the recipient and what is waiting", () => {
    const whyOperator = "Only the owner can authorize a shared change.";
    const whyNow = "The report is ready to send once the name is final.";
    renderAsk(baseAsk({ metadata: { operatorNeed: { whyOperator, whyNow } } }));
    expect(screen.getByText("Why you")).toBeDefined();
    expect(screen.getByText(whyOperator)).toBeDefined();
    expect(screen.getByText("Why now")).toBeDefined();
    expect(screen.getByText(whyNow)).toBeDefined();
  });

  test("shows the stored downside beside the question", () => {
    renderAsk(
      baseAsk({
        kind: "authorization.approve",
        state: "routed",
        metadata: { downsideIfWrong: "The old key stops working and every client is locked out." },
      })
    );
    const block = screen.getByTestId("ask-downside");
    expect(block.textContent).toContain("If yes turns out to be a mistake");
    expect(block.textContent).toContain(
      "The old key stops working and every client is locked out."
    );
  });

  test("renders no downside block when the ask stores none", () => {
    renderAsk(baseAsk({ kind: "authorization.approve", state: "routed", metadata: {} }));
    expect(screen.queryByTestId("ask-downside")).toBeNull();
  });
});

describe("AskDetail — Shape 3: ask.parentTaskId (mt#3175)", () => {
  test("renders through <EntityRef> as a real link, not dead monospace text", async () => {
    global.fetch = mock(async (url: string) => {
      if (url.startsWith("/api/tasks/meta")) {
        return jsonResponse({ tasks: [{ id: "mt#100", title: "Parent task", status: "READY" }] });
      }
      return fallback();
    }) as unknown as typeof fetch;

    const { container } = renderAsk(baseAsk({ parentTaskId: "mt#100" }));
    const link = container.querySelector('a[href="/tasks/mt%23100"]');
    expect(link).not.toBeNull();
    // Default (no-children) EntityRef mode: bare id text at minimum.
    expect(link?.textContent).toContain("mt#100");
    await waitFor(() => expect(link?.textContent).toContain("Parent task"));
  });

  test("no parentTaskId renders no task link", () => {
    global.fetch = mock(async () => fallback()) as unknown as typeof fetch;
    const { container } = renderAsk(baseAsk());
    expect(container.querySelector('a[href^="/tasks/"]')).toBeNull();
  });
});

describe("AskDetail — an answer he typed in a chat", () => {
  const closed = (response: AskItem["response"]): AskItem =>
    baseAsk({
      state: "closed",
      title: "Which colour for the door",
      question: "Paint the door red or keep it green?",
      response,
    });
  const inChat = {
    chat: "0a1b2c3d-chat",
    at: "2026-01-05T10:10:00.000Z",
    lineId: "line-10",
    quote: "red",
    message: "Make it red, please.",
    recordedBy: "com.anthropic.claude-code:conv:recorder",
    title: "Which colour for the door",
    question: "Paint the door red or keep it green?",
    option: "red",
    questionShownBefore: true,
    saidBefore: "",
  };

  test("the ask page shows the question as it stood beside his words", () => {
    renderAsk(closed({ responder: "operator", payload: { option: "red", chosen: "red" }, inChat }));
    expect(screen.getByTestId("ask-in-chat-question").textContent).toContain(
      "Paint the door red or keep it green?"
    );
    expect(screen.getByTestId("ask-in-chat-words").textContent).toContain("Make it red, please.");
  });

  test("an answer given another way shows no such panel", () => {
    renderAsk(closed({ responder: "operator", payload: { option: "red", chosen: "red" } }));
    expect(screen.queryByTestId("ask-in-chat-answer")).toBeNull();
  });
});

describe("AskDetail — Shape 2: option label/description (mt#3175)", () => {
  test("an entity ref inside an option label linkifies via the inline-only path", async () => {
    global.fetch = mock(async (url: string) => {
      if (url.startsWith("/api/tasks/ids")) {
        return jsonResponse({ ids: ["mt#200"] });
      }
      return fallback();
    }) as unknown as typeof fetch;

    const ask = baseAsk({
      kind: "authorization.approve",
      options: [{ label: "Approve mt#200", value: "approve" }],
    });
    const { container } = renderAsk(ask);
    await waitFor(() => {
      expect(container.querySelector('a[href="/tasks/mt%23200"]')).not.toBeNull();
    });
    // Inline-only path: the resolved link's own immediate wrapper is the
    // option-label <span> (font-medium), never a react-markdown block <p> —
    // that's the whole point of not routing this site through <Prose>.
    const link = container.querySelector('a[href="/tasks/mt%23200"]');
    expect(link?.closest("span.font-medium")).not.toBeNull();
    expect(link?.closest("p")).toBeNull();
    // ...and it carries the same affordances the question above it does
    // (mt#4630). Until then this option ref was a bare anchor: no hover card,
    // no peek — while the identical ref inside `ask.question`, rendered by
    // <Prose> a few lines up this same component, had both.
    expect(link?.hasAttribute(ENTITY_REF_ATTR)).toBe(true);
    expect(link?.hasAttribute("data-state")).toBe(true);
  });

  test("an entity ref inside an option description linkifies via the inline-only path", async () => {
    global.fetch = mock(async (url: string) => {
      if (url.startsWith("/api/tasks/ids")) {
        return jsonResponse({ ids: ["mt#201"] });
      }
      return fallback();
    }) as unknown as typeof fetch;

    const ask = baseAsk({
      kind: "authorization.approve",
      options: [{ label: "Approve", value: "approve", description: "See mt#201 for context" }],
    });
    const { container } = renderAsk(ask);
    await waitFor(() => {
      expect(container.querySelector('a[href="/tasks/mt%23201"]')).not.toBeNull();
    });
    // Same affordance requirement as the option-label case above (mt#4630).
    const link = container.querySelector('a[href="/tasks/mt%23201"]');
    expect(link?.hasAttribute(ENTITY_REF_ATTR)).toBe(true);
    expect(link?.hasAttribute("data-state")).toBe(true);
  });

  test("plain option text with no entity refs renders unchanged", () => {
    global.fetch = mock(async () => fallback()) as unknown as typeof fetch;
    const ask = baseAsk({
      kind: "authorization.approve",
      options: [{ label: "Approve", value: "approve", description: "No refs here" }],
    });
    const { container } = renderAsk(ask);
    expect(container.textContent).toContain("Approve");
    expect(container.textContent).toContain("No refs here");
    expect(container.querySelector("a")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Option-letter prefix normalization at display (mt#3253)
//
// This surface renders the option letter itself ("A)" beside the label, and
// "A) <label>" on the resolve button), so a producer-supplied "B — " / "[b] "
// prefix doubles it. 35 of 200 labels in the live corpus carry one, and those
// rows are already persisted — normalization has to happen at render.
// ---------------------------------------------------------------------------

describe("AskDetail — option letter prefixes are not doubled (mt#3253)", () => {
  test("an em-dash-prefixed label renders one letter, not two", () => {
    global.fetch = mock(async () => fallback()) as unknown as typeof fetch;
    const ask = baseAsk({
      options: [{ label: "B — boundary fix only", value: "b" }],
    });
    const { container } = renderAsk(ask);
    expect(container.textContent).toContain("boundary fix only");
    expect(container.textContent).not.toContain("B — boundary fix only");
  });

  test("a bracketed label renders without its marker", () => {
    global.fetch = mock(async () => fallback()) as unknown as typeof fetch;
    const ask = baseAsk({
      options: [{ label: "[a] GitHub Actions migrate-on-merge", value: "a" }],
    });
    const { container } = renderAsk(ask);
    expect(container.textContent).toContain("GitHub Actions migrate-on-merge");
    expect(container.textContent).not.toContain("[a]");
  });

  test("the resolve OPTION also renders one letter, not two", () => {
    global.fetch = mock(async () => fallback()) as unknown as typeof fetch;
    const ask = baseAsk({
      options: [
        { label: "A: enroll now", value: "a" },
        { label: "B: defer", value: "b" },
      ],
    });
    renderAsk(ask);
    // The button composes its own "A)" prefix; the label must not add another.
    expect(screen.getByRole("radio", { name: "A) enroll now" })).toBeDefined();
    expect(screen.queryByRole("radio", { name: "A) A: enroll now" })).toBeNull();
  });

  test("a label with no marker is left exactly as authored, em dash included", () => {
    global.fetch = mock(async () => fallback()) as unknown as typeof fetch;
    const label = "Adopt fully — vocabulary + one-pager reframe";
    const ask = baseAsk({ options: [{ label, value: "adopt" }] });
    const { container } = renderAsk(ask);
    expect(container.textContent).toContain(label);
  });

  test("the option description is untouched by label normalization", () => {
    global.fetch = mock(async () => fallback()) as unknown as typeof fetch;
    const ask = baseAsk({
      options: [{ label: "[a] Adopt", value: "a", description: "B — this is the description" }],
    });
    const { container } = renderAsk(ask);
    // Only the LABEL carries a rendered letter beside it; a description is
    // prose and must not be rewritten.
    expect(container.textContent).toContain("B — this is the description");
  });
});

describe("decline notes on refreshed requests", () => {
  const grant = (repo: string) => ({
    appGrantRequest: { repo, slug: "fixture-app", role: "implementer" },
  });
  const credential = (provider: string) => ({ credentialRequest: { provider } });

  test.each([
    ["app-grant", grant("fixture/old"), grant("fixture/new")],
    ["credential", credential("first-provider"), credential("second-provider")],
  ] as const)(
    "%s decline does not send a note about the previous subject",
    async (kind, initial, changed) => {
      global.fetch = mock(async (url: string) =>
        url.startsWith("/api/credentials/providers")
          ? jsonResponse({
              providers: ["first-provider", "second-provider"].map((id) => ({
                id,
                displayName: id,
              })),
            })
          : fallback()
      ) as unknown as typeof fetch;
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const received: unknown[] = [];
      const ask = baseAsk({
        id: "refresh-" + kind,
        kind: "authorization.approve",
        state: "routed",
      });
      const panel = (metadata: AskItem["metadata"]) => (
        <QueryClientProvider client={client}>
          <MemoryRouter>
            <AskDetail
              ask={{ ...ask, metadata }}
              onResolve={(_, letter, note) => received.push([letter, note])}
              onAnswerInWords={() => {}}
              acting={null}
            />
          </MemoryRouter>
        </QueryClientProvider>
      );
      const { rerender } = render(panel(initial));
      const declineId = kind + "-request-decline";
      await screen.findByTestId(declineId);
      const entry = () => screen.getByTestId("credential-request-token-input") as HTMLInputElement;
      if (kind === "credential") {
        fireEvent.change(entry(), { target: { value: "fixture-only" } });
      }
      fireEvent.click(screen.getByRole("button", { name: "Add a note to your decline" }));
      const field = () =>
        screen.getByRole("textbox", { name: "Note for the requester" }) as HTMLTextAreaElement;
      fireEvent.change(field(), { target: { value: "Only the old request is obsolete." } });
      rerender(panel({ ...initial, unrelated: "new status" }));
      expect(field().value).toBe("Only the old request is obsolete.");

      if (kind === "credential") expect(entry().value.length).toBeGreaterThan(0);
      rerender(panel(changed));
      await screen.findByTestId(declineId);
      if (kind === "credential") expect(entry().value.length).toBe(0);
      fireEvent.click(screen.getByTestId(declineId));
      expect(received).toEqual([["B", ""]]);
      expect(screen.queryByRole("textbox", { name: "Note for the requester" })).toBeNull();
    }
  );
});

describe("AskDetail — credential-request render mode (mt#4030)", () => {
  /**
   * The mt#4030 ↔ mt#4447 seam decision in test form: a `metadata` key selects
   * which control replaces the option buttons. These two tests pin the dispatch
   * — one that it fires on the payload, one that it does NOT fire without it.
   */
  const CREDENTIAL_REQUEST_ASK: Partial<AskItem> = {
    kind: "authorization.approve",
    state: "routed",
    title: "Add the Supabase service_role credential",
    question: "A queued step needs it.",
    metadata: { credentialRequest: { provider: "supabase-service-role" } },
  };

  function mockProviders() {
    global.fetch = mock(async (url: string) => {
      if (url.startsWith("/api/credentials/providers")) {
        return jsonResponse({
          providers: [
            {
              id: "supabase-service-role",
              displayName: "Supabase service_role",
              acquireUrl: "https://supabase.com/dashboard/project/_/settings/api",
              scopeGuidance: "service_role, not the anon key",
            },
          ],
        });
      }
      return fallback();
    }) as unknown as typeof fetch;
  }

  test("a decline can carry context without reading or sending a credential", async () => {
    mockProviders();
    const received: unknown[] = [];
    const ask = baseAsk({ ...CREDENTIAL_REQUEST_ASK, id: "note-decline" });
    renderAsk(ask, { onResolve: (...args) => received.push(args) });
    const decline = await screen.findByTestId("credential-request-decline");
    fireEvent.click(screen.getByRole("button", { name: "Add a note to your decline" }));
    const field = screen.getByRole("textbox", { name: "Note for the requester" });
    const note = "We no longer use that service.";
    fireEvent.change(field, { target: { value: note } });
    expect(received).toEqual([]);
    expect((screen.getByTestId("credential-request-token-input") as HTMLInputElement).value).toBe(
      ""
    );
    fireEvent.click(decline);
    expect(received).toEqual([[ask, "B", note]]);
  });

  test("a credential-request ask renders the masked form instead of approve/deny", async () => {
    mockProviders();
    renderAsk(baseAsk(CREDENTIAL_REQUEST_ASK));

    await waitFor(() => expect(screen.getByTestId("credential-request-form")).toBeTruthy());
    const input = screen.getByTestId("credential-request-token-input");
    expect(input.getAttribute("type")).toBe("password");

    // The lettered pair must be gone: an "A) Approve" here would settle the ask
    // without a credential ever being entered, which the presence-based resolver
    // would then never reconcile.
    expect(screen.queryByRole("radio", { name: /^A\) Approve/ })).toBeNull();
    expect(screen.queryByRole("radio", { name: /^B\) Deny/ })).toBeNull();
  });

  test("negative control: a plain authorization.approve ask still renders approve/deny and no form", async () => {
    mockProviders();
    renderAsk(baseAsk({ kind: "authorization.approve", state: "routed", metadata: {} }));

    expect(screen.queryByTestId("credential-request-form")).toBeNull();
    expect(screen.getByRole("radio", { name: /^A\) Approve/ })).toBeTruthy();
    expect(screen.getByRole("radio", { name: /^B\) Deny/ })).toBeTruthy();
  });

  // Updating test expectation (mt#6158): Defer and Escalate changed nothing on
  // the server and are gone, so the form is the only control and no empty row
  // of buttons is left under it. Before: both buttons were expected here.
  test("the form stands alone: no Defer, no Escalate, no empty row of answers", async () => {
    mockProviders();
    renderAsk(baseAsk(CREDENTIAL_REQUEST_ASK));

    await waitFor(() => expect(screen.getByTestId("credential-request-form")).toBeTruthy());
    expect(screen.queryByRole("button", { name: /Defer/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Escalate/ })).toBeNull();
    expect(screen.queryByTestId("ask-answer-row")).toBeNull();
  });
});

describe("AskDetail — app-grant-request render mode (mt#4693)", () => {
  /**
   * The THIRD payload consumer on the same seam, and the one that shows the
   * dispatch is genuinely per-payload rather than credential-shaped: this one
   * renders a link, not a form, because an App grant carries no value.
   */
  const APP_GRANT_ASK: Partial<AskItem> = {
    kind: "authorization.approve",
    state: "routed",
    title: "Grant minsky-ai access to edobry/peezombie.me",
    question: "The installation does not cover this repository.",
    metadata: {
      appGrantRequest: {
        repo: "edobry/peezombie.me",
        role: "implementer",
        slug: "minsky-ai",
        settingsUrl: "https://github.com/settings/installations/125403046",
      },
    },
  };

  test("renders the grant link instead of approve/deny", () => {
    renderAsk(baseAsk(APP_GRANT_ASK));

    const link = screen.getByTestId("app-grant-request-link");
    expect(link.getAttribute("href")).toBe("https://github.com/settings/installations/125403046");

    // An "A) Approve" here would settle the ask without the grant ever being
    // made, and the presence-based resolver would never reconcile it.
    expect(screen.queryByRole("radio", { name: /^A\) Approve/ })).toBeNull();
    expect(screen.queryByRole("radio", { name: /^B\) Deny/ })).toBeNull();
  });

  test("keeps Decline, so a refusal stays distinguishable from silence", () => {
    renderAsk(baseAsk(APP_GRANT_ASK));
    expect(screen.getByTestId("app-grant-request-decline")).toBeTruthy();
  });

  test("omits the link rather than guessing when no installation id is configured", () => {
    renderAsk(
      baseAsk({
        ...APP_GRANT_ASK,
        metadata: {
          appGrantRequest: { repo: "edobry/peezombie.me", role: "implementer", slug: "minsky-ai" },
        },
      })
    );

    expect(screen.getByTestId("app-grant-request")).toBeTruthy();
    expect(screen.queryByTestId("app-grant-request-link")).toBeNull();
  });

  test("negative control: a plain authorization.approve ask renders no grant panel", () => {
    renderAsk(baseAsk({ kind: "authorization.approve", state: "routed", metadata: {} }));

    expect(screen.queryByTestId("app-grant-request")).toBeNull();
    expect(screen.getByRole("radio", { name: /^A\) Approve/ })).toBeTruthy();
  });

  test("negative control: a credential request does NOT render the grant panel", () => {
    // The two payload kinds share a dispatch point and nothing else; a branch
    // that fired on both would be the framework the seam decision declined.
    renderAsk(
      baseAsk({
        kind: "authorization.approve",
        state: "routed",
        metadata: { credentialRequest: { provider: "supabase-service-role" } },
      })
    );
    expect(screen.queryByTestId("app-grant-request")).toBeNull();
  });
});

describe("AskDetail — the in-flight action is visible and named (mt#4503)", () => {
  const TWO_OPTIONS = {
    state: "routed" as const,
    options: [
      { label: "Run it", value: "run" },
      { label: "Hold off", value: "hold" },
    ],
  };

  function optionButton(label: RegExp): HTMLButtonElement {
    return screen.getByRole("button", { name: label }) as HTMLButtonElement;
  }

  function option(label: RegExp): HTMLInputElement {
    return screen.getByRole("radio", { name: label }) as HTMLInputElement;
  }

  test("at rest, no control claims to be working", () => {
    global.fetch = mock(async () => fallback()) as unknown as typeof fetch;
    renderAsk(baseAsk(TWO_OPTIONS));

    expect(screen.queryByTestId("ask-action-status")).toBeNull();
    expect(screen.queryByTestId("pending-spinner")).toBeNull();
    expect(option(/Run it/).disabled).toBe(false);
  });

  test("the spinner lands on the send control for the chosen option, and only there", () => {
    global.fetch = mock(async () => fallback()) as unknown as typeof fetch;
    // The whole point of replacing the old `resolving: boolean`. A boolean could
    // say the panel was busy; it could not say WHICH of these two answers is the
    // one being saved, and that is the question an operator mid-click has.
    const ask = baseAsk(TWO_OPTIONS);
    const sent: string[] = [];
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const panel = (acting: AskActionInFlight | null) => (
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <AskDetail
            ask={ask}
            onResolve={(_, letter) => sent.push(letter)}
            onAnswerInWords={() => {}}
            acting={acting}
          />
        </MemoryRouter>
      </QueryClientProvider>
    );
    const { rerender } = render(panel(null));
    fireEvent.click(option(/Hold off/));
    expect(sent).toEqual([]);
    fireEvent.click(optionButton(/^Send: B\) Hold off$/));
    expect(sent).toEqual(["B"]);
    rerender(panel({ optionLetter: "B" }));

    const send = optionButton(/^Send: B\) Hold off$/);
    expect(send.querySelector('[data-testid="pending-spinner"]')).not.toBeNull();
    expect(send.getAttribute("aria-busy")).toBe("true");
    expect(screen.getAllByTestId("pending-spinner").length).toBe(1);

    // Neither option can be changed, and the send control cannot be used twice.
    expect(option(/Run it/).disabled).toBe(true);
    expect(option(/Hold off/).disabled).toBe(true);
    expect(option(/Hold off/).checked).toBe(true);
    expect(send.disabled).toBe(true);
    expect(optionButton(/Cancel/).disabled).toBe(true);
  });

  test("the status line says what is happening, and is announced", () => {
    global.fetch = mock(async () => fallback()) as unknown as typeof fetch;
    renderAsk(baseAsk(TWO_OPTIONS), { acting: { optionLetter: "A" } });

    const status = screen.getByTestId("ask-action-status");
    expect(status.textContent).toBe("Saving your response…");
    // Not merely visual: a screen reader has to be told too, which is why the
    // button's own spinner is aria-hidden and this carries the announcement.
    expect(status.getAttribute("role")).toBe("status");
  });

  test("a failure is rendered where the operator clicked, with the server's own message", () => {
    global.fetch = mock(async () => fallback()) as unknown as typeof fetch;
    renderAsk(baseAsk(TWO_OPTIONS), {
      acting: null,
      actionError: new Error('resolve failed (409): Ask is in "closed" state'),
    });

    const error = screen.getByTestId("ask-action-error");
    expect(error.textContent).toContain("Your response was not saved");
    // The status code is what tells a 409 (someone else already answered) from a
    // 503 (persistence is down) — two failures with very different remedies.
    expect(error.textContent).toContain("409");
    // ErrorState's role="alert": a failure the operator did not ask about must
    // interrupt, where an in-progress status merely reports.
    expect(error.querySelector('[role="alert"]')).not.toBeNull();
  });

  test("an in-flight action supersedes a stale failure rather than stacking with it", () => {
    global.fetch = mock(async () => fallback()) as unknown as typeof fetch;
    // A retry after a failed attempt: the mutation has not cleared its previous
    // error yet, and showing "not saved" beneath a live spinner would read as a
    // second failure that has not happened.
    renderAsk(baseAsk(TWO_OPTIONS), {
      acting: { optionLetter: "A" },
      actionError: new Error("resolve failed (500): boom"),
    });

    expect(screen.getByTestId("ask-action-status").textContent).toBe("Saving your response…");
    expect(screen.queryByTestId("ask-action-error")).toBeNull();
  });
});

describe("AskDetail — default option labels match the Asks list (mt#5925)", () => {
  /** The list's words for an ask's answers. */
  function listLabels(ask: AskItem): string[] {
    return inlineActionsFor(ask).map((a) => a.label);
  }

  function radioNames(container: HTMLElement): string[] {
    return Array.from(container.querySelectorAll("label")).map((l) => l.textContent ?? "");
  }

  test("a review ask without options reads Request changes in the text, choice and send", () => {
    global.fetch = mock(async () => fallback()) as unknown as typeof fetch;
    const ask = baseAsk({ kind: "quality.review" });
    const { container } = renderAsk(ask);

    expect(radioNames(container)).toEqual(["A) Approve", "B) Request changes"]);
    expect(radioNames(container)).toEqual(
      listLabels(ask).map((label, i) => `${"AB"[i]}) ${label}`)
    );
    expect(container.textContent).not.toContain("Deny");

    fireEvent.click(screen.getByRole("radio", { name: "B) Request changes" }));
    expect(screen.getByRole("button", { name: "Send: B) Request changes" })).toBeTruthy();
  });

  test("an authorization ask without options still reads Approve and Deny", () => {
    global.fetch = mock(async () => fallback()) as unknown as typeof fetch;
    const ask = baseAsk({ kind: "authorization.approve" });
    const { container } = renderAsk(ask);

    expect(radioNames(container)).toEqual(["A) Approve", "B) Deny"]);
    expect(container.textContent).not.toContain("Request changes");
    fireEvent.click(screen.getByRole("radio", { name: "B) Deny" }));
    expect(screen.getByRole("button", { name: "Send: B) Deny" })).toBeTruthy();
  });

  test("a review ask with its own options keeps them", () => {
    global.fetch = mock(async () => fallback()) as unknown as typeof fetch;
    const { container } = renderAsk(
      baseAsk({
        kind: "quality.review",
        options: [
          { label: "Ship it", value: "ship" },
          { label: "Hold it", value: "hold" },
        ],
      })
    );

    expect(radioNames(container)).toEqual(["A) Ship it", "B) Hold it"]);
    expect(container.textContent).not.toContain("Request changes");
  });
});

describe("AskDetail — a failed send keeps the choice (mt#5925)", () => {
  test("the chosen answer and its send control survive the failure, and can be sent again", () => {
    global.fetch = mock(async () => fallback()) as unknown as typeof fetch;
    const ask = baseAsk({ kind: "quality.review" });
    const sent: string[] = [];
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const panel = (acting: AskActionInFlight | null, actionError?: unknown) => (
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <AskDetail
            ask={ask}
            onResolve={(_, letter) => sent.push(letter)}
            onAnswerInWords={() => {}}
            acting={acting}
            actionError={actionError}
          />
        </MemoryRouter>
      </QueryClientProvider>
    );
    const { rerender } = render(panel(null));
    fireEvent.click(screen.getByRole("radio", { name: "B) Request changes" }));
    fireEvent.click(screen.getByRole("button", { name: "Send: B) Request changes" }));
    rerender(panel({ optionLetter: "B" }));
    rerender(panel(null, new Error("resolve failed (503): unavailable")));

    const option = screen.getByRole("radio", {
      name: "B) Request changes",
    }) as HTMLInputElement;
    expect(option.checked).toBe(true);
    expect(screen.getByTestId("ask-action-error").textContent).toContain("503");
    fireEvent.click(screen.getByRole("button", { name: "Send: B) Request changes" }));
    expect(sent).toEqual(["B", "B"]);
  });
});

// Updating test expectations (mt#6158): an answer is the only thing left to
// fail, so the rows for Defer ("The question was not deferred") and Escalate
// ("The question was not escalated") went with their buttons, and
// `AskActionError` no longer takes the action's name.
describe("AskDetail says whether a failed answer was refused or lost (mt#6051)", () => {
  const TWO_OPTIONS = {
    options: [
      { label: "Run it", value: "run" },
      { label: "Hold off", value: "hold" },
    ],
  };

  test("an answer the server refused reads as not saved", () => {
    global.fetch = mock(async () => fallback()) as unknown as typeof fetch;
    renderAsk(baseAsk(TWO_OPTIONS), {
      actionError: new AskActionError("resolve failed (503): boom", 503),
    });
    expect(screen.getByTestId("ask-action-error").textContent).toBe(
      "Your response was not saved: resolve failed (503): boom"
    );
  });

  test("an answer that got no reply says it is not known", () => {
    global.fetch = mock(async () => fallback()) as unknown as typeof fetch;
    renderAsk(baseAsk(TWO_OPTIONS), {
      actionError: new AskActionError("no reply from the server"),
    });
    expect(screen.getByTestId("ask-action-error").textContent).toBe(
      "It is not known whether your response was saved: no reply from the server"
    );
  });

  test("a long word in the error is allowed to wrap", () => {
    global.fetch = mock(async () => fallback()) as unknown as typeof fetch;
    renderAsk(baseAsk(TWO_OPTIONS), { actionError: new Error("x".repeat(60)) });
    expect(screen.getByRole("alert").className).toContain("[overflow-wrap:anywhere]");
  });
});

describe("an error whose text never arrives (mt#6051)", () => {
  test("still carries the status", async () => {
    global.fetch = mock(async () => {
      const body = new ReadableStream({
        start(controller) {
          controller.error(new TypeError("network error"));
        },
      });
      return new Response(body, { status: 409 });
    }) as unknown as typeof fetch;

    const error = await resolveAsk("ask-1", {}).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(AskActionError);
    expect(error).toMatchObject({ status: 409 });
  });
});

describe("AskDetail offers no Defer and no Escalate (mt#6158)", () => {
  const TWO_OPTIONS = [
    { label: "Paint it green", value: "green" },
    { label: "Leave it grey", value: "grey" },
  ];
  const QUESTIONS: [string, Partial<AskItem>][] = [
    ["with options", { options: TWO_OPTIONS }],
    ["without options", {}],
    ["of kind quality.review", { kind: "quality.review" }],
  ];

  test.each(QUESTIONS)("a question %s has neither button", (_, overrides) => {
    global.fetch = mock(async () => fallback()) as unknown as typeof fetch;
    renderAsk(baseAsk({ state: "routed", ...overrides }));

    expect(screen.queryByRole("button", { name: /defer/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /escalate/i })).toBeNull();
  });

  test("a question with options keeps its row of answers", () => {
    global.fetch = mock(async () => fallback()) as unknown as typeof fetch;
    renderAsk(baseAsk({ state: "routed", options: TWO_OPTIONS }));

    const row = screen.getByTestId("ask-answer-row");
    expect(row.querySelectorAll('input[type="radio"]').length).toBe(2);
    expect(row.querySelectorAll("button").length).toBe(0);
  });

  test("a question without options says how to answer it, and names no button", () => {
    global.fetch = mock(async () => fallback()) as unknown as typeof fetch;
    renderAsk(baseAsk({ state: "routed", shortId: "ask#9102" }));

    const note = screen.getByTestId("ask-no-options");
    // The command as the CLI mounts it (under `tools`), with this ask's id.
    expect(note.textContent).toContain(
      "minsky tools asks respond 'ask#9102' --message \"your answer\""
    );
    expect(note.textContent).not.toMatch(/defer|escalat/i);
    // The words stand alone: no row of answers, and no button inside them.
    expect(screen.queryByTestId("ask-answer-row")).toBeNull();
    expect(note.querySelectorAll("button").length).toBe(0);
  });

  test("a question with no short id is named by its full id in the command", () => {
    global.fetch = mock(async () => fallback()) as unknown as typeof fetch;
    renderAsk(baseAsk({ state: "routed" }));

    expect(screen.getByTestId("ask-no-options").textContent).toContain(
      "minsky tools asks respond 'ask-1'"
    );
  });

  // With the two buttons gone, a review whose stored list of options is empty
  // would show no control and no words at all. It gets the two default
  // answers, as it does in the Asks list.
  test.each<AskItem["kind"]>(["quality.review", "authorization.approve"])(
    "a %s question with an empty list of options still offers its two answers",
    (kind) => {
      global.fetch = mock(async () => fallback()) as unknown as typeof fetch;
      renderAsk(baseAsk({ state: "routed", kind, options: [] }));

      const row = screen.getByTestId("ask-answer-row");
      expect(row.querySelectorAll('input[type="radio"]').length).toBe(2);
      expect(screen.queryByTestId("ask-no-options")).toBeNull();
    }
  );
});

describe("AskDetail takes an answer in words (mt#6344)", () => {
  const field = () =>
    screen.queryByRole("textbox", { name: "Your answer" }) as HTMLTextAreaElement | null;
  const send = () => screen.queryByRole("button", { name: "Send: your answer" });
  const write = (value: string) =>
    fireEvent.change(field() as HTMLTextAreaElement, { target: { value } });

  beforeEach(() => {
    global.fetch = mock(async () => fallback()) as unknown as typeof fetch;
  });

  afterEach(() => {
    window.sessionStorage.clear();
  });

  test("an empty or blank answer has no send control", () => {
    renderAsk(baseAsk({ state: "routed" }));
    expect(send()).toBeNull();
    write("   \n  ");
    expect(send()).toBeNull();
    write("Green.");
    expect(send()).not.toBeNull();
  });

  test("Cancel puts the send control away and keeps the words", () => {
    renderAsk(baseAsk({ state: "routed" }));
    write("Green.");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(send()).toBeNull();
    expect(field()?.value).toBe("Green.");
    write("Green, please.");
    expect(send()).not.toBeNull();
  });

  test("after Cancel, Tab from the field brings the send control back without an edit", () => {
    renderAsk(baseAsk({ state: "routed" }));
    write("Green.");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.keyDown(field() as HTMLTextAreaElement, { key: "Tab", shiftKey: true });
    expect(send()).toBeNull();
    fireEvent.keyDown(field() as HTMLTextAreaElement, { key: "Tab" });
    expect(send()).not.toBeNull();
    expect(field()?.value).toBe("Green.");
  });

  test.each<AskItem["kind"]>(["authorization.approve", "quality.review"])(
    "a %s question without options keeps its two answers and has no text field",
    (kind) => {
      renderAsk(baseAsk({ state: "routed", kind }));
      expect(screen.getAllByRole("radio").length).toBe(2);
      expect(field()).toBeNull();
    }
  );

  test("a read-only question has no text field", () => {
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <AskDetail ask={baseAsk({ state: "closed" })} readOnly />
        </MemoryRouter>
      </QueryClientProvider>
    );
    expect(field()).toBeNull();
  });
});

describe("AskDetail — operator presentation links (mt#7272)", () => {
  const presentation = {
    operatorPresentation: {
      readLinks: [{ label: "Designs", href: "https://example.com/visual.html" }],
    },
  };

  test("renders the presentation link href and label", () => {
    renderAsk(baseAsk({ metadata: presentation }));
    const link = screen.getByRole("link", { name: "Designs" });
    expect(link.getAttribute("href")).toBe("https://example.com/visual.html");
  });

  test("shows an updated presentation URL without a question edit", () => {
    const { rerender } = renderAsk(baseAsk({ metadata: presentation }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    rerender(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <AskDetail
            ask={baseAsk({
              metadata: {
                operatorPresentation: {
                  readLinks: [{ label: "Designs", href: "https://example.com/updated.html" }],
                },
              },
            })}
            onResolve={() => {}}
            onAnswerInWords={() => {}}
            acting={null}
            onClose={() => {}}
          />
        </MemoryRouter>
      </QueryClientProvider>
    );
    expect(screen.getByRole("link", { name: "Designs" }).getAttribute("href")).toBe(
      "https://example.com/updated.html"
    );
  });

  test("renders no presentation link when metadata is absent or malformed", () => {
    renderAsk(baseAsk({ metadata: {} }));
    expect(screen.queryByRole("link", { name: "Designs" })).toBeNull();
    cleanup();
    renderAsk(
      baseAsk({
        metadata: { operatorPresentation: { readLinks: [{ label: "X", href: "javascript:x" }] } },
      })
    );
    expect(screen.queryByRole("link", { name: "X" })).toBeNull();
  });
});
