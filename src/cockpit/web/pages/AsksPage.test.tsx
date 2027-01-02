/**
 * AsksPage GroupSubjectBadge entity-reference adoption test (mt#3187).
 *
 * Shape 3: `group.subject` (ask-groups.ts `askSubject` — the shared work
 * anchor for a decision group) is a MIXED id-space: an `mt#N` Minsky task
 * ref, a `gh#N` GitHub issue ref, or another producer-supplied string.
 * <EntityRef> assumes a known RoutableEntityType, so only the `mt#N` case is
 * routed through it; a mis-sniffed `gh#` must NOT render as a broken Minsky
 * link (per this task's spec).
 *
 * Run via: bun run test:components
 */
import { jsonResponse } from "../test-utils/query-client";
import { passTime, startFakeClock, stopFakeClock } from "../test-utils/fake-clock";
import { describe, test, expect, afterEach, beforeEach, mock } from "bun:test";
import { render, cleanup, waitFor, screen, fireEvent } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AsksPage, GroupSubjectBadge } from "./AsksPage";
import type { AskItem } from "../widgets/AskDetail";
import { ProjectProvider } from "../lib/project-context";
import { MINSKY_PROJECT, PEEZOMBIE_PROJECT, stubProjectsRoute } from "../lib/test-support/projects";

const originalFetch = global.fetch;

/** The send control, which exists only once an option is chosen (mt#5804). */
const sendButton = () => screen.getByRole("button", { name: /^Send: / });
const querySendButton = () => screen.queryByRole("button", { name: /^Send: / });

/**
 * The ask ROW's expand toggle, addressed by its aria-label.
 *
 * NOT `button[aria-expanded]` (mt#3347): this page's filter dropdowns are now
 * Radix Selects, whose trigger is also a `button[aria-expanded]` and sits
 * EARLIER in the DOM — so the broad selector silently matches a filter
 * control instead of the row under test.
 */
const ROW_EXPAND_SELECTOR = 'button[aria-label^="Expand question"]';

afterEach(() => {
  cleanup();
  stopFakeClock();
  global.fetch = originalFetch;
});

function fallback(): Response {
  return jsonResponse({ state: "degraded", reason: "not mocked" });
}

function renderBadge(subject: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <GroupSubjectBadge subject={subject} />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

describe("AsksPage GroupSubjectBadge — Shape 3: group.subject mixed id-space (mt#3187)", () => {
  test("an mt# subject routes through EntityRef as a working task link", async () => {
    global.fetch = mock(async (url: string) => {
      if (url.startsWith("/api/tasks/meta")) {
        return jsonResponse({ tasks: [{ id: "mt#77", title: "Some task", status: "READY" }] });
      }
      return fallback();
    }) as unknown as typeof fetch;
    stubProjectsRoute();

    const { container } = renderBadge("mt#77");
    const link = container.querySelector('a[href="/tasks/mt%2377"]');
    expect(link).not.toBeNull();
    // children mode: exact prior text (bare subject), no dense-row line-height growth.
    expect(link?.textContent).toBe("mt#77");
    await waitFor(() => expect(link?.textContent).toBe("mt#77"));
  });

  test("a gh# subject stays plain text — NOT rendered as a broken Minsky link", () => {
    global.fetch = mock(async () => fallback()) as unknown as typeof fetch;
    stubProjectsRoute();
    const { container } = renderBadge("gh#1761");
    expect(container.querySelector("a")).toBeNull();
    expect(container.textContent).toBe("gh#1761");
  });

  test("an unrecognized subject shape also stays plain text", () => {
    global.fetch = mock(async () => fallback()) as unknown as typeof fetch;
    stubProjectsRoute();
    const { container } = renderBadge("something-else");
    expect(container.querySelector("a")).toBeNull();
    expect(container.textContent).toBe("something-else");
  });
});

// ---------------------------------------------------------------------------
// Row layout invariants (mt#3246)
//
// jsdom does no layout, so geometry is verified live against the running
// cockpit (this task's acceptance test 2). What IS assertable here — and what
// the regression actually consisted of — is the STRUCTURAL contract that makes
// the geometry work: long producer-supplied option labels must not sit on the
// title's line, must not be pinned unshrinkable, and must not be reachable
// only by horizontal scroll.
// ---------------------------------------------------------------------------

const LONG_OPTION_LABELS = [
  "GitHub Actions migrate-on-merge (recommended!!)",
  "Railway pre-deploy / release command per service",
  "Supabase CLI migration deploy from a CI runner..",
];

function askWithLongOptions(): AskItem {
  return {
    id: "1f0a5cfe-0000-4000-8000-000000000001",
    shortId: "ask#3346",
    kind: "direction.decide",
    state: "routed",
    title: "mt#2505: which deploy-keyed migration mechanism replaces boot-time auto-migrate",
    question:
      "mt#2505 decouples schema migration from process boot: it flips MINSKY_AUTO_MIGRATE " +
      "default OFF so no binary migrates on start. Pick the replacement mechanism.",
    requestor: "plan-task agent (mt#2505 investigation)",
    parentTaskId: "mt#2505",
    options: LONG_OPTION_LABELS.map((label, i) => ({
      label,
      value: String.fromCharCode(97 + i),
      description: `description for option ${String.fromCharCode(65 + i)}`,
    })),
    createdAt: new Date(Date.now() - 39 * 24 * 60 * 60 * 1000).toISOString(),
    windowMissedCount: 0,
    metadata: {},
  };
}

// ---------------------------------------------------------------------------
// Resolved view (mt#4092)
//
// The originating incident: the principal resolved an ask by accident and had
// no way back to it. `/api/asks` only ever returned pending operator asks, so a
// closed ask was reachable if — and only if — a deeplink to it happened to
// survive somewhere. These tests exercise the path that replaces "happened to
// survive": the pending/resolved control on this page.
// ---------------------------------------------------------------------------

function terminalAsk(overrides: Partial<AskItem> & Pick<AskItem, "id" | "title">): AskItem {
  return {
    kind: "direction.decide",
    state: "closed",
    question: "Which way?",
    requestor: "test-agent",
    createdAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
    closedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
    windowMissedCount: 0,
    metadata: {},
    ...overrides,
  };
}

/** Serve the pending queue and the terminal list from two different URLs. */
function renderAsksPageWithViews(pending: AskItem[], terminal: AskItem[]) {
  const askUrls: string[] = [];
  let queryClient: QueryClient;
  global.fetch = mock(async (url: string) => {
    if (url.startsWith("/api/asks")) {
      askUrls.push(url);
      return url.includes("state=terminal")
        ? jsonResponse({
            asks: terminal,
            total: terminal.length,
            returned: terminal.length,
            truncated: false,
          })
        : jsonResponse({ asks: pending, total: pending.length });
    }
    return fallback();
  }) as unknown as typeof fetch;
  stubProjectsRoute();
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const result = render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <ProjectProvider>
          <AsksPage />
        </ProjectProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
  return { ...result, askUrls, queryClient };
}

/** Drive the pending/resolved control the way Radix expects under happy-dom. */
function switchTo(label: "Pending" | "Resolved") {
  const viewSelect = screen.getByLabelText("View");
  fireEvent.keyDown(viewSelect, { key: "Enter" });
  fireEvent.click(screen.getByRole("option", { name: label }));
}

describe("AsksPage resolved view (mt#4092)", () => {
  test("a resolved ask is reachable from the page — no deeplink required", async () => {
    const closed = terminalAsk({ id: "closed-1", title: "the accidentally resolved one" });
    renderAsksPageWithViews([], [closed]);

    await waitFor(() => expect(screen.getByText("No pending asks")).toBeDefined());
    expect(screen.queryByText("the accidentally resolved one")).toBeNull();

    switchTo("Resolved");

    await waitFor(() => expect(screen.getByText("the accidentally resolved one")).toBeDefined());
  });

  test("an ask in EACH terminal state is reachable by that same path", async () => {
    renderAsksPageWithViews(
      [],
      [
        terminalAsk({ id: "c", title: "closed ask", state: "closed" }),
        terminalAsk({ id: "x", title: "cancelled ask", state: "cancelled" }),
        terminalAsk({ id: "e", title: "expired ask", state: "expired" }),
      ]
    );

    await waitFor(() => expect(screen.getByText("No pending asks")).toBeDefined());
    switchTo("Resolved");

    await waitFor(() => expect(screen.getByText("closed ask")).toBeDefined());
    expect(screen.getByText("cancelled ask")).toBeDefined();
    expect(screen.getByText("expired ask")).toBeDefined();
  });

  test("the default view asks for no state filter, and shows no terminal ask", async () => {
    const pending = askWithLongOptions();
    const { askUrls } = renderAsksPageWithViews(
      [pending],
      [terminalAsk({ id: "closed-1", title: "should not appear by default" })]
    );

    await waitFor(() => expect(screen.getByText(pending.title)).toBeDefined());

    expect(screen.queryByText("should not appear by default")).toBeNull();
    // Not merely "no terminal row rendered" — the request itself carries no
    // filter, which is what keeps every other consumer of this endpoint on its
    // current result set.
    expect(askUrls.every((u) => !u.includes("state="))).toBe(true);
  });

  for (const [answer, payload] of [
    ["North", { option: "north" }],
    ["The written reply.", { message: "The written reply." }],
  ] as const) {
    test(`resolved context is paired with the recorded answer: ${answer}`, async () => {
      const note = "Only for the preview.";
      const closed = terminalAsk({
        id: "paired-answer",
        title: "Which way?",
        options:
          "option" in payload
            ? [
                { label: "North", value: "north" },
                { label: "South", value: "south" },
              ]
            : [],
        response: { responder: "operator", payload, note },
      });
      renderAsksPageWithViews([], [closed]);
      await screen.findByText("No pending asks");
      switchTo("Resolved");
      fireEvent.click(
        await screen.findByRole("button", { name: `Expand question: ${closed.title}` })
      );
      const response = screen.getByRole("group", { name: "Recorded answer" });
      expect(response.textContent).toContain(answer);
      expect(response.textContent).toContain(note);
      expect(response.textContent).not.toContain("South");
    });
  }

  test("a resolved row offers no actions — there is nothing left to decide", async () => {
    renderAsksPageWithViews(
      [],
      [
        terminalAsk({
          id: "closed-1",
          title: "already decided",
          options: [
            { label: "Ship it", value: "a" },
            { label: "Hold", value: "b" },
          ],
        }),
      ]
    );

    await waitFor(() => expect(screen.getByText("No pending asks")).toBeDefined());
    switchTo("Resolved");

    await waitFor(() => expect(screen.getByText("already decided")).toBeDefined());
    expect(screen.queryAllByRole("radio")).toEqual([]);
    expect(querySendButton()).toBeNull();
  });

  test("the resolved view does not poison the shared cache the home band reads", async () => {
    const pending = askWithLongOptions();
    const { queryClient } = renderAsksPageWithViews(
      [pending],
      [terminalAsk({ id: "closed-1", title: "already decided" })]
    );

    await waitFor(() => expect(screen.getByText(pending.title)).toBeDefined());
    switchTo("Resolved");
    await waitFor(() => expect(screen.getByText("already decided")).toBeDefined());

    // ["asks", selectedSlug] is shared with the home TriageBand (mt#4731:
    // selectedSlug joined the key, null here since no project is selected in
    // this test's ProjectProvider). If the resolved view wrote through it,
    // the home page would start showing closed asks as things that need the
    // principal — the exact signal degradation this task must not cause, and
    // one no assertion about THIS page would catch.
    const shared = queryClient.getQueryData(["asks", null]) as { asks: AskItem[] } | undefined;
    expect(shared?.asks.map((a) => a.id)).toEqual([pending.id]);
  });

  test("a terminal state that is NOT a plain close is named on the row", async () => {
    renderAsksPageWithViews([], [terminalAsk({ id: "e", title: "timed out", state: "expired" })]);

    await waitFor(() => expect(screen.getByText("No pending asks")).toBeDefined());
    switchTo("Resolved");

    // "expired" means the ask went away WITHOUT the operator answering — the
    // discriminator someone hunting a lost decision actually needs.
    await waitFor(() => expect(screen.getByText("expired")).toBeDefined());
  });
});

function renderAsksPage(asks: AskItem[]) {
  global.fetch = mock(async (url: string) => {
    if (url.startsWith("/api/asks")) return jsonResponse({ asks, total: asks.length });
    return fallback();
  }) as unknown as typeof fetch;
  stubProjectsRoute();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ProjectProvider>
          <AsksPage />
        </ProjectProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

describe("AsksPage offers no Defer (mt#6158)", () => {
  const QUESTIONS: [string, Partial<AskItem>][] = [
    ["with options", {}],
    // Updating test expectation (mt#6344): a direction.decide question without
    // options is now answered in words; only an approval or a review keeps two
    // lettered answers. Before: the default kind was expected to show them.
    ["without options", { kind: "authorization.approve", options: undefined }],
    ["of kind quality.review", { kind: "quality.review", options: undefined }],
  ];

  test.each(QUESTIONS)("a question %s shows its answers and no Defer", async (_, overrides) => {
    renderAsksPage([{ ...askWithLongOptions(), ...overrides }]);

    expect((await screen.findAllByRole("radio")).length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByRole("button", { name: /defer/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /escalate/i })).toBeNull();
    // The hover text of the open control named Escalate as a reason to open.
    const open = screen.getByRole("button", { name: "Open ask ask#3346" });
    expect(open.getAttribute("title")).not.toMatch(/defer|escalat/i);
  });
});

describe("AsksPage row layout — long option labels stay in-bounds (mt#3246)", () => {
  // Updating test expectation (mt#6158): Defer is gone, so the three answers
  // are the whole set. Before, a Defer button was expected after them.
  test("every inline answer renders for a 3-long-option ask", async () => {
    renderAsksPage([askWithLongOptions()]);
    for (const label of LONG_OPTION_LABELS) {
      await waitFor(() => expect(screen.getByRole("radio", { name: label })).toBeDefined());
    }
    expect(screen.getAllByRole("radio").length).toBe(LONG_OPTION_LABELS.length);
  });

  test("the inbox has one pending count, independent of grouping by task", async () => {
    const first = { ...askWithLongOptions(), parentTaskId: "mt#4060" };
    const second = { ...first, id: "another-ask", title: "A different choice on the same task" };
    renderAsksPage([first, second]);
    expect(await screen.findByText("2 pending")).toBeDefined();
    expect(screen.queryByText(/\d+ decisions/)).toBeNull();
  });

  test("the filing reasons are available on expansion without two more lines on every row", async () => {
    const whyOperator = "The public name is the owner's decision.";
    const whyNow = "The navigation cannot ship without the final name.";
    const item = { ...askWithLongOptions(), metadata: { operatorNeed: { whyOperator, whyNow } } };
    renderAsksPage([item]);
    const expand = await screen.findByRole("button", { name: `Expand question: ${item.title}` });
    expect(screen.queryByText(whyNow)).toBeNull();
    fireEvent.click(expand);
    expect(screen.getByText(whyOperator)).toBeDefined();
    expect(screen.getByText(whyNow)).toBeDefined();
  });

  test("the action bar is a wrapping band, NOT an unshrinkable cell on the title line", async () => {
    const { container } = renderAsksPage([askWithLongOptions()]);
    const optionButton = await waitFor(() =>
      screen.getByRole("radio", { name: LONG_OPTION_LABELS[0] as string })
    );
    const bar = optionButton.closest('[data-testid="inline-ask-bar"]') as HTMLElement;

    // The bar wraps its own buttons rather than forcing one long line...
    expect(bar.className).toContain("flex-wrap");
    // ...and never pins itself at natural width, which is what pushed
    // the open-detail affordance off-screen.
    expect(bar.className).not.toContain("flex-shrink-0");

    // It is a sibling band below the title line, not a cell inside it.
    const titleLine = container.querySelector(ROW_EXPAND_SELECTOR)?.parentElement;
    expect(titleLine).not.toBeNull();
    expect(titleLine?.contains(bar)).toBe(false);
  });

  test("a long option label wraps on a narrow list and is capped on a wide one", async () => {
    const label = LONG_OPTION_LABELS[1] as string;
    renderAsksPage([askWithLongOptions()]);
    const radio = await waitFor(() => screen.getByRole("radio", { name: label }));
    const optionButton = radio.closest("label") as HTMLElement;

    // Narrow: the whole label wraps, since there is no hover to recover a cut one.
    const classes = optionButton.className.split(" ");
    expect(classes).toContain("whitespace-normal");
    expect(optionButton.querySelector("span.truncate")).toBeNull();
    // Wide: capped and truncated, as before.
    expect(classes).toContain("[@container_(min-width:56rem)]:max-w-[22rem]");
    expect(optionButton.textContent).toBe(label);
    expect(optionButton.getAttribute("title")).toBe(`${label} — description for option B`);
  });

  test("the title wraps on a narrow list and truncates inside a clipped button on a wide one", async () => {
    const ask = askWithLongOptions();
    const { container } = renderAsksPage([ask]);
    const titleButton = await waitFor(() => {
      const el = container.querySelector(ROW_EXPAND_SELECTOR);
      if (!el) throw new Error("title button not rendered yet");
      return el as HTMLElement;
    });

    expect(titleButton.className).toContain("overflow-hidden");
    expect(titleButton.className).toContain("min-w-0");
    const title = [...titleButton.querySelectorAll("span")].find(
      (s) => s.textContent === ask.title
    );
    const classes = title?.className.split(" ") ?? [];
    expect(classes).not.toContain("truncate");
    expect(classes).toContain("[@container_(min-width:56rem)]:truncate");
  });

  test("the consequence line declares wanted width so the actions wrap beneath it", async () => {
    const { container } = renderAsksPage([askWithLongOptions()]);
    const consequence = await waitFor(() => {
      const el = container.querySelector("p.truncate");
      if (!el) throw new Error("consequence line not rendered yet");
      return el as HTMLElement;
    });
    // basis-* is load-bearing: flex line breaking uses the flex BASE size, so a
    // zero-basis consequence would share its line with a ~900px action bar and
    // collapse to an ellipsis.
    expect(consequence.className).toContain("basis-64");
    expect(consequence.className).toContain("min-w-0");
  });
});

// ---------------------------------------------------------------------------
// Option-letter prefix normalization in the inbox (mt#3253)
//
// Collapsed rows render the options as ordered buttons and the expanded row
// renders an explicit letter. In both, a producer-supplied "[a] " / "B — "
// marker is redundant — and under the row's `max-w-[22rem]` cap (mt#3246) those
// characters cost real label text.
// ---------------------------------------------------------------------------

function askWithPrefixedOptions(): AskItem {
  return {
    id: "1f0a5cfe-0000-4000-8000-000000000002",
    shortId: "ask#3398",
    kind: "direction.decide",
    state: "routed",
    title: "Which deploy-keyed migration mechanism?",
    question: "Pick the replacement mechanism for boot-time auto-migrate.",
    requestor: "plan-task agent",
    parentTaskId: "mt#2505",
    options: [
      { label: "[a] GitHub Actions migrate-on-merge", value: "a" },
      { label: "B — Railway pre-deploy command", value: "b" },
      { label: "Adopt fully — no marker here", value: "c" },
    ],
    createdAt: new Date().toISOString(),
    windowMissedCount: 0,
    metadata: {},
  };
}

describe("AsksPage option labels — redundant letter markers stripped (mt#3253)", () => {
  test("an inline action button drops the bracketed marker", async () => {
    renderAsksPage([askWithPrefixedOptions()]);
    await waitFor(() =>
      expect(screen.getByRole("radio", { name: "GitHub Actions migrate-on-merge" })).toBeDefined()
    );
    expect(screen.queryByRole("radio", { name: "[a] GitHub Actions migrate-on-merge" })).toBeNull();
  });

  test("an inline action button drops the em-dash marker", async () => {
    renderAsksPage([askWithPrefixedOptions()]);
    await waitFor(() =>
      expect(screen.getByRole("radio", { name: "Railway pre-deploy command" })).toBeDefined()
    );
  });

  test("a label with no marker is left exactly as authored", async () => {
    renderAsksPage([askWithPrefixedOptions()]);
    await waitFor(() =>
      expect(screen.getByRole("radio", { name: "Adopt fully — no marker here" })).toBeDefined()
    );
  });

  test("the button tooltip carries the normalized label, matching what is shown", async () => {
    renderAsksPage([askWithPrefixedOptions()]);
    const button = await waitFor(() =>
      screen.getByRole("radio", { name: "GitHub Actions migrate-on-merge" })
    );
    expect(button.closest("label")?.getAttribute("title")).toBe("GitHub Actions migrate-on-merge");
  });

  test("the expanded option list renders one letter, not two", async () => {
    const { container } = renderAsksPage([askWithPrefixedOptions()]);
    const expand = await waitFor(() => {
      const el = container.querySelector(ROW_EXPAND_SELECTOR);
      if (!el) throw new Error("row not rendered yet");
      return el as HTMLElement;
    });
    fireEvent.click(expand);
    const list = container.querySelector("ul");
    expect(list?.textContent).toContain("A. GitHub Actions migrate-on-merge");
    expect(list?.textContent).not.toContain("A. [a]");
    expect(list?.textContent).toContain("B. Railway pre-deploy command");
    expect(list?.textContent).not.toContain("B. B —");
  });
});

// ---------------------------------------------------------------------------
// Expanded-row Markdown rendering (mt#3639)
//
// Ask questions are agent-authored Markdown. This surface rendered them as
// `whitespace-pre-wrap` text, so a GFM comparison table reached the operator as
// literal `| --- |` rows and a bolded lead kept its asterisks — while
// /ask/:id rendered the SAME field correctly through <Prose>.
//
// The three task ids in the fixture are deliberately distinct: `mt#77` is the
// parent (which the row header already links), `mt#78` lives in the question,
// and `mt#79` lives in an option description. Asserting on the two body ids
// keeps these tests from passing on the header's pre-existing link.
// ---------------------------------------------------------------------------

const MARKDOWN_QUESTION = [
  "**Decide what to do with mt#78.** The evidence has firmed since filing.",
  "",
  "| metric | before | after |",
  "| --- | --- | --- |",
  "| median rounds | 10.0 | 10.0 |",
  "| median input tokens | ~609k | ~396k |",
].join("\n");

function askWithMarkdownQuestion(): AskItem {
  return {
    id: "1f0a5cfe-0000-4000-8000-000000000002",
    shortId: "ask#6768",
    kind: "direction.decide",
    state: "routed",
    title: "Reviewer round-budget: rounds didn't move, but input tokens fell 35%",
    question: MARKDOWN_QUESTION,
    requestor: "unattributed agent",
    parentTaskId: "mt#77",
    options: [
      { label: "Ship it", value: "a", description: "Merge. Post-deploy watch tracked at mt#79." },
    ],
    createdAt: new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString(),
    windowMissedCount: 0,
    metadata: {},
  };
}

/** `renderAsksPage`, plus a populated entity index (it fetches /api/tasks/ids). */
function renderAsksPageWithTaskIds(asks: AskItem[], ids: string[]) {
  global.fetch = mock(async (url: string) => {
    if (url.startsWith("/api/asks")) return jsonResponse({ asks, total: asks.length });
    if (url.startsWith("/api/tasks/ids")) return jsonResponse({ ids });
    if (url.startsWith("/api/tasks/meta")) {
      return jsonResponse({
        tasks: ids.map((id) => ({ id, title: `Title ${id}`, status: "READY" })),
      });
    }
    return fallback();
  }) as unknown as typeof fetch;
  stubProjectsRoute();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ProjectProvider>
          <AsksPage />
        </ProjectProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

/** Expand the first row and hand back the container. */
async function expandFirstRow(container: HTMLElement): Promise<void> {
  const expand = await waitFor(() => {
    const el = container.querySelector(ROW_EXPAND_SELECTOR);
    if (!el) throw new Error("row not rendered yet");
    return el as HTMLElement;
  });
  fireEvent.click(expand);
}

describe("AsksPage expanded row renders the question as Markdown (mt#3639)", () => {
  test("a GFM table renders as a real table, not literal pipe rows", async () => {
    const { container } = renderAsksPage([askWithMarkdownQuestion()]);
    await expandFirstRow(container);

    const table = await waitFor(() => {
      const t = container.querySelector("table");
      if (!t) throw new Error("table not rendered");
      return t;
    });
    // MARKDOWN_QUESTION declares a 3-column header, a delimiter row, and two
    // data rows: the delimiter must become table structure (not a third data
    // row, and not literal text), so the body row count is exactly 2.
    expect(Array.from(table.querySelectorAll("th")).map((th) => th.textContent)).toEqual([
      "metric",
      "before",
      "after",
    ]);
    expect(table.querySelectorAll("tbody tr").length).toBe(2);
    expect(container.textContent).not.toContain("| --- |");
    expect(container.textContent).not.toContain("| metric |");
  });

  test("the bolded lead renders as emphasis, with no literal asterisks left over", async () => {
    const { container } = renderAsksPage([askWithMarkdownQuestion()]);
    await expandFirstRow(container);

    const strong = await waitFor(() => {
      const el = container.querySelector("strong");
      if (!el) throw new Error("emphasis not rendered");
      return el;
    });
    expect(strong.textContent).toContain("Decide what to do with mt#78.");
    expect(container.textContent).not.toContain("**");
  });

  test("a bare task ref in the question links when the entity index knows it", async () => {
    const { container } = renderAsksPageWithTaskIds(
      [askWithMarkdownQuestion()],
      ["mt#77", "mt#78", "mt#79"]
    );
    await expandFirstRow(container);
    await waitFor(() => {
      if (!container.querySelector('a[href="/tasks/mt%2378"]')) throw new Error("no question link");
    });
  });

  test("an option description is linkified the way the detail page linkifies it", async () => {
    const { container } = renderAsksPageWithTaskIds(
      [askWithMarkdownQuestion()],
      ["mt#77", "mt#78", "mt#79"]
    );
    await expandFirstRow(container);
    await waitFor(() => {
      if (!container.querySelector('a[href="/tasks/mt%2379"]')) throw new Error("no option link");
    });
  });

  test("an empty entity index leaves the refs as plain text, not broken links", async () => {
    // renderAsksPage mocks only /api/asks; /api/tasks/ids falls through to the
    // degraded fallback, which useEntityIndex tolerates as an empty index.
    const { container } = renderAsksPage([askWithMarkdownQuestion()]);
    await expandFirstRow(container);

    await waitFor(() => {
      if (!container.querySelector("table")) throw new Error("question not rendered yet");
    });
    expect(container.querySelector('a[href="/tasks/mt%2378"]')).toBeNull();
    expect(container.querySelector('a[href="/tasks/mt%2379"]')).toBeNull();
    expect(container.textContent).toContain("mt#78");
  });

  test("a queue of collapsed rows never builds the entity index", async () => {
    // The index hook mounts with the EXPANDED body, not the row — otherwise
    // every row in the inbox pays to rebuild the id-set Map. /api/tasks/ids is
    // fetched by useEntityIndex and by nothing else on this page, so its
    // absence from the call log is the discriminator.
    const urls: string[] = [];
    const asks = [0, 1, 2].map((i) => ({
      ...askWithMarkdownQuestion(),
      id: `1f0a5cfe-0000-4000-8000-00000000001${i}`,
      parentTaskId: `mt#8${i}`,
    }));
    global.fetch = mock(async (url: string) => {
      urls.push(url);
      if (url.startsWith("/api/asks")) return jsonResponse({ asks, total: asks.length });
      return fallback();
    }) as unknown as typeof fetch;
    stubProjectsRoute();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <ProjectProvider>
            <AsksPage />
          </ProjectProvider>
        </MemoryRouter>
      </QueryClientProvider>
    );

    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: /^Expand question:/ }).length).toBe(3)
    );
    expect(urls.some((u) => u.startsWith("/api/tasks/ids"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Inline action feedback (mt#4503)
//
// The inbox is the surface where a lost answer is most invisible: the row is
// one of many, and before this change a failed inline resolve cleared the
// pending marker and re-rendered the row exactly as an idle one. Nothing said
// the answer had not landed, and the ask simply stayed in the list.
// ---------------------------------------------------------------------------

/**
 * Render the inbox with a resolve endpoint that answers `status`.
 *
 * Uses the real `Response` constructor rather than this file's `jsonResponse`
 * stub: `resolveAsk` reads `res.status` and calls `res.text()` on a failure, and
 * the stub object has neither.
 */
function renderAsksPageWithResolve(asks: AskItem[], status: number, body: unknown) {
  global.fetch = mock(async (url: string) => {
    if (url.includes("/resolve")) {
      return new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.startsWith("/api/asks")) return jsonResponse({ asks, total: asks.length });
    return fallback();
  }) as unknown as typeof fetch;
  stubProjectsRoute();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ProjectProvider>
          <AsksPage />
        </ProjectProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

describe("AsksPage inline actions report their own outcome (mt#4503)", () => {
  test("a failed inline resolve leaves the row with an error naming the status", async () => {
    renderAsksPageWithResolve([askWithLongOptions()], 500, { error: "boom" });

    const button = await waitFor(() =>
      screen.getByRole("radio", { name: LONG_OPTION_LABELS[0] as string })
    );
    fireEvent.click(button);
    fireEvent.click(sendButton());

    await waitFor(() => expect(screen.getByTestId("inline-ask-error")).toBeDefined());
    const error = screen.getByTestId("inline-ask-error");
    expect(error.textContent).toContain("Your response was not saved");
    expect(error.textContent).toContain("500");

    // The choice is kept for another try (mt#5804).
    expect((button as HTMLInputElement).checked).toBe(true);
    expect((sendButton() as HTMLButtonElement).disabled).toBe(false);

    // The row is still answerable — a failure must not strand the ask.
    expect(
      (screen.getByRole("radio", { name: LONG_OPTION_LABELS[0] as string }) as HTMLButtonElement)
        .disabled
    ).toBe(false);
  });

  test("at rest a row shows neither a status line nor an error", async () => {
    renderAsksPageWithResolve([askWithLongOptions()], 200, { ok: true });

    await waitFor(() =>
      expect(screen.getByRole("radio", { name: LONG_OPTION_LABELS[0] as string })).toBeDefined()
    );
    expect(screen.queryByTestId("inline-ask-status")).toBeNull();
    expect(screen.queryByTestId("inline-ask-error")).toBeNull();
    expect(screen.queryByTestId("pending-spinner")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Loaded-projects coverage (mt#4842 SC4)
// ---------------------------------------------------------------------------

/**
 * The point of the sweep, asserted inside one of the nineteen files it touched.
 *
 * Every test above renders through `renderAsksPage`, and until this task that
 * helper left `/api/projects` unstubbed: the provider's query threw, `projects`
 * stayed `undefined`, and `shouldShowProjectIndicator` was evaluated against an
 * empty list on every run — so the per-row badge (mt#4773) could not render
 * here no matter what the rows carried. Nothing went red, because no assertion
 * in this file looked for it.
 *
 * This is the same behaviour `pages/AsksPage.projectbadge.test.tsx` pins with
 * its own hand-rolled stub. Duplicated deliberately and narrowly: what is under
 * test is that THIS file's shared fixture now loads projects, which its own
 * assertions are the only place to show.
 */
describe("AsksPage rows label their project once the list actually loads (mt#4842)", () => {
  const PROJECT_STORAGE_KEY = "cockpit.project.v1";

  function projectStampedAsk(id: string, title: string, projectId: string): AskItem {
    return { ...askWithLongOptions(), id, shortId: undefined, title, projectId };
  }

  afterEach(() => {
    try {
      localStorage.removeItem(PROJECT_STORAGE_KEY);
    } catch {
      /* jsdom/happy-dom always provides localStorage; ignore if not */
    }
  });

  test("the all-projects view badges each row — displayName, or the slug when there is none", async () => {
    // Explicit: `localStorage` is one global shared across the whole bun test
    // process, so a slug left behind by an earlier FILE would suppress the
    // badge here (`TaskList.test.tsx`'s header records that leak).
    try {
      localStorage.removeItem(PROJECT_STORAGE_KEY);
    } catch {
      /* ignore */
    }
    renderAsksPage([
      projectStampedAsk("ask-p1", "Minsky-scoped decision", MINSKY_PROJECT.id),
      projectStampedAsk("ask-p2", "Peezombie-scoped decision", PEEZOMBIE_PROJECT.id),
    ]);

    await waitFor(() => expect(screen.getByText("Minsky-scoped decision")).toBeDefined());
    // `displayName` when the project has one ("Minsky"); the slug when it does
    // not — the `projectLabelById` fallback, unreachable while the list was
    // empty.
    await waitFor(() => expect(screen.getByText("Minsky")).toBeDefined());
    expect(screen.getByText(PEEZOMBIE_PROJECT.slug)).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Narrow lists (mt#5659)
//
// Widths are measured in a real browser by
// scripts/measure-cockpit-narrow-titles.ts. What is assertable here is which
// question each control belongs to and the order the row is read in.
// ---------------------------------------------------------------------------

describe("AsksPage rows on narrow lists (mt#5659)", () => {
  const twoAsks = (): AskItem[] => [
    askWithLongOptions(),
    {
      ...askWithLongOptions(),
      id: "1f0a5cfe-0000-4000-8000-000000000002",
      shortId: "ask#3347",
      parentTaskId: "mt#2506",
      title: "Which region should the nightly export run in?",
    },
  ];

  test("each expand control is named by its own question and toggles only that row", async () => {
    const asks = twoAsks();
    const { container } = renderAsksPage(asks);
    for (const ask of asks) {
      await waitFor(() =>
        expect(screen.getByRole("button", { name: `Expand question: ${ask.title}` })).toBeDefined()
      );
    }

    const second = screen.getByRole("button", {
      name: `Expand question: ${asks[1]?.title as string}`,
    });
    second.focus();
    expect(document.activeElement).toBe(second);
    fireEvent.click(second);

    expect(second.getAttribute("aria-expanded")).toBe("true");
    expect(second.getAttribute("aria-label")).toBe(`Collapse question: ${asks[1]?.title}`);
    expect(container.querySelectorAll('button[aria-expanded="true"]').length).toBe(1);
  });

  test("the question title comes before every answer button, and reading it sends nothing", async () => {
    const ask = askWithLongOptions();
    renderAsksPage([ask]);
    const methods: string[] = [];
    const inner = global.fetch;
    global.fetch = ((url: string, init?: RequestInit) => {
      methods.push(init?.method ?? "GET");
      return inner(url, init);
    }) as unknown as typeof fetch;
    const expand = await waitFor(() =>
      screen.getByRole("button", { name: `Expand question: ${ask.title}` })
    );

    const answers = LONG_OPTION_LABELS.map((name) => screen.getByRole("radio", { name }));
    for (const answer of answers) {
      expect(expand.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    }

    fireEvent.click(expand);
    fireEvent.click(screen.getByRole("button", { name: "Open ask ask#3346" }));

    expect(methods.filter((m) => m !== "GET")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Choosing an answer and sending it are two actions (mt#5804)
// ---------------------------------------------------------------------------

/**
 * Lets a mutation started by a click reach `fetch`, and its answer reach the page. On the clock that
 * the test moves, so nothing can be late.
 */
const settleRequests = () => passTime(50);

describe("AsksPage choose, then send (mt#5804)", () => {
  beforeEach(startFakeClock);

  type Sent = { url: string; body: unknown };

  /** The inbox over a mutable list, recording every non-GET request. */
  function renderInbox(initial: AskItem[], respond: () => Promise<Response> | Response) {
    let asks = initial;
    const sent: Sent[] = [];
    global.fetch = mock(async (url: string, init?: RequestInit) => {
      if (init?.method && init.method !== "GET") {
        sent.push({ url, body: init.body ? JSON.parse(String(init.body)) : null });
        return respond();
      }
      if (url.startsWith("/api/asks")) return jsonResponse({ asks, total: asks.length });
      return fallback();
    }) as unknown as typeof fetch;
    stubProjectsRoute();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <ProjectProvider>
            <AsksPage />
          </ProjectProvider>
        </MemoryRouter>
      </QueryClientProvider>
    );
    return {
      sent,
      client,
      /** What the 10-second refresh does, with a different answer. */
      async refresh(next: AskItem[]) {
        asks = next;
        await client.refetchQueries({ queryKey: ["asks"] });
        await settleRequests();
      },
    };
  }

  const ok = () => jsonResponse({ ok: true });
  const radio = (i: number) =>
    screen.getByRole("radio", { name: LONG_OPTION_LABELS[i] as string }) as HTMLInputElement;
  const shown = () => waitFor(() => radio(0));

  test("an inline answer refreshes pending counts without evicting work summaries", async () => {
    const { client } = renderInbox([askWithLongOptions()], ok);
    await shown();
    const scoped = ["plant-board", "open-ask-count", "minsky"];
    const global = ["plant-board", "open-ask-count", "unscoped"];
    const pending = ["project-triage", "pending", "minsky"];
    const working = ["project-triage", "working", "minsky"];
    for (const key of [scoped, global, pending, working]) client.setQueryData(key, 1);
    fireEvent.click(radio(0));
    fireEvent.click(sendButton());
    await settleRequests();
    for (const key of [scoped, global, pending])
      expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    expect(client.getQueryState(working)?.isInvalidated).toBe(false);
  });

  test("one tap on an option sends no request", async () => {
    const { sent } = renderInbox([askWithLongOptions()], ok);
    const option = await waitFor(() => screen.getByText(LONG_OPTION_LABELS[1] as string));

    fireEvent.click(option);
    await settleRequests();

    expect(sent).toEqual([]);
  });

  test("changing just the referenced document sets the previous note aside", async () => {
    const item = { ...askWithLongOptions(), contextRefs: [{ kind: "document", ref: "old.pdf" }] };
    const { refresh, sent } = renderInbox([item], ok);
    await shown();
    fireEvent.click(radio(0));
    fireEvent.click(screen.getByRole("button", { name: "Add note" }));
    const field = { name: "Note for the requester" };
    fireEvent.change(screen.getByRole("textbox", field), {
      target: { value: "First document only." },
    });
    await refresh([{ ...item, contextRefs: [{ kind: "document", ref: "new.pdf" }] }]);
    expect(screen.queryByRole("textbox", field)).toBeNull();
    fireEvent.click(radio(0));
    fireEvent.click(sendButton());
    await settleRequests();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).not.toHaveProperty("note");
  });

  test("adds context to the chosen answer only, even across row expansion", async () => {
    const { sent } = renderInbox([askWithLongOptions()], ok);
    await shown();
    expect(screen.queryByRole("button", { name: "Add note" })).toBeNull();
    fireEvent.click(radio(1));
    fireEvent.click(screen.getByRole("button", { name: "Add note" }));
    const note = "This works for the preview.\nCheck again before release.";
    const field = () =>
      screen.getByRole("textbox", { name: "Note for the requester" }) as HTMLTextAreaElement;
    fireEvent.change(field(), { target: { value: note } });
    fireEvent.click(screen.getByRole("button", { name: /^Expand question:/ }));
    expect(field().value).toBe(note);
    fireEvent.click(radio(2));
    expect(screen.queryByRole("textbox", { name: "Note for the requester" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add note" }));
    fireEvent.change(field(), { target: { value: "  Keep a copy.  " } });
    fireEvent.click(radio(1));
    expect(field().value).toBe(note);
    fireEvent.click(radio(2));
    expect(field().value).toBe("  Keep a copy.  ");
    expect(sent).toHaveLength(0);
    fireEvent.click(sendButton());
    await settleRequests();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toMatchObject({
      payload: { chosen: "c", option: "c" },
      note: "Keep a copy.",
    });
  });

  test("send goes out once, with the chosen option, and a second tap adds nothing", async () => {
    let release: (res: Response) => void = () => {};
    const { sent } = renderInbox(
      [askWithLongOptions()],
      () => new Promise<Response>((resolve) => (release = resolve))
    );
    await shown();
    expect(querySendButton()).toBeNull();

    fireEvent.click(radio(0));
    fireEvent.click(radio(2));
    expect(radio(0).checked).toBe(false);
    expect(radio(2).checked).toBe(true);
    const send = sendButton();
    expect(send.textContent).toBe(`Send: ${LONG_OPTION_LABELS[2]}`);

    fireEvent.click(send);
    fireEvent.click(send);
    await settleRequests();
    fireEvent.click(send);
    await settleRequests();

    expect(sent.length).toBe(1);
    expect(sent[0]?.body).toMatchObject({ payload: { chosen: "c" } });
    release(jsonResponse({ ok: true }));
    await settleRequests();
  });

  test("backing out sends nothing, by the Cancel button or by Escape", async () => {
    const { sent } = renderInbox([askWithLongOptions()], ok);
    await shown();

    fireEvent.click(radio(1));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(radio(1).checked).toBe(false);
    expect(querySendButton()).toBeNull();
    expect(document.activeElement).toBe(radio(1));

    fireEvent.click(radio(1));
    fireEvent.keyDown(sendButton(), { key: "Escape" });
    expect(querySendButton()).toBeNull();
    await settleRequests();

    expect(sent).toEqual([]);
  });

  test("the choice survives a refresh and the row expanding", async () => {
    const ask = askWithLongOptions();
    const { refresh } = renderInbox([ask], ok);
    await shown();
    fireEvent.click(radio(1));

    await refresh([{ ...ask, question: "Reworded." }]);
    expect(radio(1).checked).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: `Expand question: ${ask.title}` }));
    expect(radio(1).checked).toBe(true);
    expect(sendButton()).toBeDefined();
  });

  test("the choice is dropped when the options change, and stays dropped", async () => {
    const ask = askWithLongOptions();
    const { refresh } = renderInbox([ask], ok);
    await shown();
    fireEvent.click(radio(1));

    await refresh([{ ...ask, options: ask.options?.slice().reverse() }]);
    expect(querySendButton()).toBeNull();
    await refresh([ask]);

    expect(radio(1).checked).toBe(false);
    expect(querySendButton()).toBeNull();
  });

  test("the choice is dropped when the question leaves the list", async () => {
    const ask = askWithLongOptions();
    const { refresh } = renderInbox([ask], ok);
    await shown();
    fireEvent.click(radio(1));

    await refresh([]);
    await refresh([ask]);

    expect((await shown()).checked).toBe(false);
    expect(querySendButton()).toBeNull();
  });

  // Updating test expectation (mt#6158): the second half sent a one-tap Defer
  // (`/defer`), which is gone. It now sends the chosen answer (`/resolve`).
  test("Approve and Deny take the same two steps", async () => {
    // Updating test expectation (mt#6344): Approve and Deny belong to an
    // approval. Before: the fixture was a direction.decide question.
    const ask: AskItem = {
      ...askWithLongOptions(),
      kind: "authorization.approve",
      options: undefined,
    };
    const { sent } = renderInbox([ask], ok);
    fireEvent.click(await waitFor(() => screen.getByRole("radio", { name: "Deny" })));
    await settleRequests();
    expect(sent).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Send: Deny" }));
    await settleRequests();
    expect(sent.map((s) => s.url)).toEqual([`/api/asks/${ask.id}/resolve`]);
  });

  test("all options look alike until one is chosen", async () => {
    renderInbox([askWithLongOptions()], ok);
    await shown();
    const classes = () => LONG_OPTION_LABELS.map((_, i) => radio(i).closest("label")?.className);

    expect(new Set(classes()).size).toBe(1);
    expect(screen.queryByTestId("answer-dot-chosen")).toBeNull();

    fireEvent.click(radio(1));
    expect(radio(1).closest("label")?.querySelector('[data-testid="answer-dot-chosen"]')).not.toBe(
      null
    );
    expect(classes()[0]).toBe(classes()[2] as string);
  });

  test("a row's failure and choice outlast an answer sent from another row", async () => {
    const first = askWithLongOptions();
    const second: AskItem = {
      ...askWithLongOptions(),
      id: "1f0a5cfe-0000-4000-8000-000000000002",
      shortId: "ask#3347",
      parentTaskId: "mt#2506",
      title: "Which region should the nightly export run in?",
      options: [{ label: "North", value: "n" }],
    };
    let calls = 0;
    renderInbox([first, second], () => {
      calls += 1;
      return calls === 1 ? new Response("{}", { status: 500 }) : new Promise<Response>(() => {});
    });
    await shown();
    fireEvent.click(radio(0));
    fireEvent.click(sendButton());
    await waitFor(() => expect(screen.getByTestId("inline-ask-error")).toBeDefined());

    fireEvent.click(screen.getByRole("radio", { name: "North" }));
    fireEvent.click(screen.getByRole("button", { name: "Send: North" }));
    await settleRequests();

    expect(screen.getByTestId("inline-ask-error").textContent).toContain("500");
    expect(radio(0).checked).toBe(true);
  });
});

describe("AsksPage says what failed, or that it is not known (mt#6051)", () => {
  /** A stand-in server; a POST is answered by `act`, which may record it or throw. */
  function renderStandIn(act: (record: () => void) => Response) {
    let recorded = false;
    const reads = { failing: false };
    global.fetch = mock(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        return act(() => {
          recorded = true;
        });
      }
      if (url.startsWith("/api/asks")) {
        if (reads.failing) throw new TypeError("Failed to fetch");
        const asks = recorded ? [] : [askWithLongOptions()];
        return jsonResponse({ asks, total: asks.length });
      }
      return fallback();
    }) as unknown as typeof fetch;
    stubProjectsRoute();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <ProjectProvider>
            <AsksPage />
          </ProjectProvider>
        </MemoryRouter>
      </QueryClientProvider>
    );
    return { client, reads };
  }

  const refused = () =>
    new Response(JSON.stringify({ error: "boom" }), {
      status: 503,
      headers: { "Content-Type": "application/json" },
    });
  const drop = (): never => {
    throw new TypeError("Failed to fetch");
  };
  const chooseFirst = async () => {
    fireEvent.click(await screen.findByRole("radio", { name: LONG_OPTION_LABELS[0] as string }));
    fireEvent.click(sendButton());
  };
  const rowError = async () => (await screen.findByTestId("inline-ask-error")).textContent;

  // Updating test expectations (mt#6158): these two covered a failed Defer
  // ("The question was not deferred") beside a failed answer. Defer is gone,
  // so the refused and the lost answer are what is left to tell apart.
  test("a refused answer reads as not saved, and its error may wrap", async () => {
    renderStandIn(refused);
    await chooseFirst();

    expect(await rowError()).toContain("Your response was not saved");
    expect(screen.getByRole("alert").className).toContain("[overflow-wrap:anywhere]");
  });

  test("an answer with no reply says it is not known", async () => {
    renderStandIn(drop);
    await chooseFirst();

    expect(await rowError()).toContain("It is not known whether your response was saved");
  });

  test.each([
    ["a lost reply", drop],
    [
      "a 409",
      () =>
        new Response(JSON.stringify({ error: 'Ask is in "closed" state' }), {
          status: 409,
          headers: { "Content-Type": "application/json" },
        }),
    ],
  ])("an answer recorded before %s is pointed to when its row leaves", async (_, reply) => {
    renderStandIn((record) => {
      record();
      return reply();
    });
    await chooseFirst();

    const notice = await screen.findByTestId("ask-left-pending");
    expect(notice.textContent).toContain(askWithLongOptions().title);
    expect(notice.querySelector("a")?.getAttribute("href")).toBe(`/ask/${askWithLongOptions().id}`);
  });

  test("a failed refresh keeps the rows on screen", async () => {
    const { client, reads } = renderStandIn(refused);
    const firstAnswer = { name: LONG_OPTION_LABELS[0] as string };
    await screen.findByRole("radio", firstAnswer);

    reads.failing = true;
    await client.refetchQueries({ queryKey: ["asks"] });

    await waitFor(() => expect(screen.getByText(/Failed to load asks/)).toBeDefined());
    expect(screen.getByRole("radio", firstAnswer)).toBeDefined();
  });
});

describe("AsksPage offers the answers the question's page offers (mt#6344)", () => {
  const ask = (overrides: Partial<AskItem>): AskItem => ({
    ...askWithLongOptions(),
    options: undefined,
    ...overrides,
  });

  test("a question answered in words has no Approve or Deny, and a link to its page", async () => {
    const question = ask({ kind: "direction.decide" });
    renderAsksPage([question]);

    const link = await screen.findByRole("link", { name: "Answer in words" });
    expect(link.getAttribute("href")).toBe(`/ask/${question.id}`);
    expect(screen.queryAllByRole("radio")).toEqual([]);
  });

  test("an authorization question without options keeps Approve and Deny", async () => {
    renderAsksPage([ask({ kind: "authorization.approve" })]);

    expect((await screen.findAllByRole("radio")).length).toBe(2);
    expect(screen.getByRole("radio", { name: "Approve" })).toBeDefined();
    expect(screen.getByRole("radio", { name: "Deny" })).toBeDefined();
    expect(screen.queryByRole("link", { name: "Answer in words" })).toBeNull();
  });

  test("a credential request offers Decline and its page, never Approve", async () => {
    renderAsksPage([
      ask({
        kind: "authorization.approve",
        metadata: { credentialRequest: { provider: "example-provider" } },
      }),
    ]);

    expect((await screen.findAllByRole("radio")).length).toBe(1);
    expect(screen.getByRole("radio", { name: "Decline" })).toBeDefined();
    expect(screen.getByRole("link", { name: "Answer on its page" })).toBeDefined();
  });
});

describe("AsksPage — operator presentation links (mt#7272)", () => {
  test("the expanded inbox row shows presentation links before the question", async () => {
    renderAsksPage([
      {
        ...askWithLongOptions(),
        metadata: {
          operatorPresentation: {
            readLinks: [{ label: "Designs", href: "https://example.com/visual.html" }],
          },
        },
      },
    ]);
    fireEvent.click(await screen.findByRole("button", { name: /^Expand question/ }));
    const link = await screen.findByRole("link", { name: "Designs" });
    expect(link.getAttribute("href")).toBe("https://example.com/visual.html");
  });
});
