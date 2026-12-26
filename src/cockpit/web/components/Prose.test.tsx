/**
 * Tests for the shared <Prose> Markdown renderer (mt#2550).
 *
 * Verifies: Markdown structure renders (headings/lists/emphasis/code), entity
 * references linkify (composing the mt#2518 tokenizer via the rehype plugin),
 * code spans are NOT linkified, raw HTML is inert (XSS-safe), and plain prose
 * round-trips. Rendered with @testing-library/react under happy-dom (run via
 * `bun run test:components`).
 */
import { createTestQueryClient } from "../test-utils/query-client";
import { describe, test, expect, afterEach } from "bun:test";
import { render, cleanup, fireEvent } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { QueryClientProvider } from "@tanstack/react-query";
import { buildEntityLink } from "../../../adapters/shared/entity-link-build";
import { entityToMinskyUri } from "../lib/entity-codec";
import { decodePeekPanes } from "../lib/peek-codec";
import { Prose } from "./Prose";
import { buildEntityIndex } from "../lib/entity-linkifier";
import { rememberPeekOpener } from "../lib/peek";

afterEach(cleanup);

const TASK_ID = "mt#2370";
const TASK_PATH = "/tasks/mt%232370";

function makeIndex() {
  return buildEntityIndex({ taskIds: [TASK_ID], sessionIds: [], askIds: [], memoryIds: [] });
}

// Entity-attributed anchors render through <EntityRef>, which resolves a
// label via TanStack Query (mt#3174) — so every render needs a QueryClient
// in scope, mirroring ConversationView.windowing.test.tsx's provider
// wrapper. `retry: false` keeps a failing/absent fetch from retrying and
// dragging out the test.
function renderProse(ui: React.ReactElement) {
  const client = createTestQueryClient();
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>
  );
}

describe("Prose — Markdown structure", () => {
  test("renders headings, lists, and emphasis (not raw syntax)", () => {
    const { container } = renderProse(<Prose>{"# Title\n\n- one\n- two\n\n**bold**"}</Prose>);
    expect(container.querySelector("h1")?.textContent).toBe("Title");
    expect(container.querySelectorAll("li")).toHaveLength(2);
    expect(container.querySelector("strong")?.textContent).toBe("bold");
    // The literal markdown markers must not survive as text.
    expect(container.textContent).not.toContain("**bold**");
  });

  test("renders a fenced code block as <pre>", () => {
    const { container } = renderProse(<Prose>{"```\nconst x = 1;\n```"}</Prose>);
    const pre = container.querySelector("pre");
    expect(pre).not.toBeNull();
    expect(pre?.textContent).toContain("const x = 1;");
  });

  test("renders a GFM table (remark-gfm enabled)", () => {
    const md = "| a | b |\n| - | - |\n| 1 | 2 |";
    const { container } = renderProse(<Prose>{md}</Prose>);
    expect(container.querySelector("table")).not.toBeNull();
    expect(container.querySelectorAll("td")).toHaveLength(2);
  });
});

describe("Prose — entity linkification", () => {
  test("a known task ref becomes an in-SPA link", () => {
    const { container } = renderProse(
      <Prose entityIndex={makeIndex()}>{`see ${TASK_ID} for details`}</Prose>
    );
    const anchor = container.querySelector(`a[href="${TASK_PATH}"]`);
    expect(anchor).not.toBeNull();
    expect(anchor?.textContent).toBe(TASK_ID);
  });

  test("a task ref inside inline code is NOT linkified", () => {
    const { container } = renderProse(
      <Prose entityIndex={makeIndex()}>{`use \`${TASK_ID}\` literally`}</Prose>
    );
    expect(container.querySelector(`a[href="${TASK_PATH}"]`)).toBeNull();
    expect(container.querySelector("code")?.textContent).toBe(TASK_ID);
  });

  test("without an entityIndex, refs render as plain text (no link)", () => {
    const { container } = renderProse(<Prose>{`see ${TASK_ID}`}</Prose>);
    expect(container.querySelector(`a[href="${TASK_PATH}"]`)).toBeNull();
    expect(container.textContent).toContain(TASK_ID);
  });
});

describe("Prose — minsky:// markdown deeplinks (mt#2797)", () => {
  test("a minsky:// task deeplink renders as an in-SPA link", () => {
    const { container } = renderProse(
      <Prose>{"Implemented [mt#2779](minsky://task/mt%232779) today."}</Prose>
    );
    const a = container.querySelector('a[href="/tasks/mt%232779"]');
    expect(a).not.toBeNull();
    expect(a?.textContent).toBe("mt#2779");
  });

  test("a minsky:// changeset deeplink renders as an in-SPA link", () => {
    const { container } = renderProse(
      <Prose>{"Merged [PR #1234](minsky://changeset/1234)."}</Prose>
    );
    expect(container.querySelector('a[href="/changeset/1234"]')).not.toBeNull();
  });

  test("an unparseable minsky:// URI degrades to a non-link styled span", () => {
    const { container } = renderProse(<Prose>{"See [thing](minsky://bogus/xyz)."}</Prose>);
    expect(container.querySelector("a")).toBeNull();
    const span = [...container.querySelectorAll("span")].find((s) => s.textContent === "thing");
    expect(span).not.toBeNull();
  });

  test("javascript: links are still stripped (sanitizer intact)", () => {
    const { container } = renderProse(<Prose>{"[x](javascript:alert(1))"}</Prose>);
    const a = container.querySelector("a");
    expect(a).toBeNull();
  });

  test("external https links still open in a new tab", () => {
    const { container } = renderProse(<Prose>{"[ext](https://example.com/x)"}</Prose>);
    const a = container.querySelector('a[href="https://example.com/x"]');
    expect(a).not.toBeNull();
    expect(a?.getAttribute("target")).toBe("_blank");
  });

  // mt#2918: the ask-body transform appends a BARE URL rather than a markdown
  // link — there is no title to use as a label, and a raw-UUID label is the
  // very defect ADR-029 names. That only reaches the reader as something
  // clickable if GFM autolink literals are active here. Asserted rather than
  // assumed: the transform's whole point is a link the principal can open.
  test("a bare external URL in prose is autolinked (GFM autolink literals)", () => {
    const { container } = renderProse(
      <Prose>{"Accept the RFC (https://app.notion.com/p/3a0937f03cb481a68699e419a5ce4da0)"}</Prose>
    );
    const a = container.querySelector(
      'a[href="https://app.notion.com/p/3a0937f03cb481a68699e419a5ce4da0"]'
    );
    expect(a).not.toBeNull();
    expect(a?.getAttribute("target")).toBe("_blank");
  });

  test("relative links still render as in-SPA links (unchanged)", () => {
    const { container } = renderProse(<Prose>{"[tasks](/tasks/mt%232370)"}</Prose>);
    const a = container.querySelector('a[href="/tasks/mt%232370"]');
    expect(a).not.toBeNull();
    expect(a?.getAttribute("target")).toBeNull();
  });
});

describe("Prose — HTTPS entity bridge", () => {
  const origin = "https://minsky-mcp-production.up.railway.app";
  const bridge = `${origin}/r/task/mt%232865`;

  function LocationProbe() {
    const { pathname, search } = useLocation();
    return <output>{pathname + search}</output>;
  }

  afterEach(() => rememberPeekOpener(null));

  // mt#4607: an authored bridge used to open a separate tab even inside Cockpit.
  test("a task bridge opens the peek on the current page and retains a full-page href", () => {
    const { container, getByRole } = renderProse(
      <>
        <Prose>{`[mt#2865](${bridge})`}</Prose>
        <LocationProbe />
      </>
    );

    const link = getByRole("link");
    expect(link.getAttribute("href")).toBe("/tasks/mt%232865");
    expect(link.getAttribute("target")).toBeNull();
    expect(link.textContent).toBe("mt#2865");
    fireEvent.click(link, { button: 0 });
    expect(container.querySelector("output")?.textContent).toBe("/?peek=task%3Amt%25232865");
  });

  // An escaped delimiter belongs to the opaque key. Only a raw URL delimiter
  // can introduce a query, a fragment, or another path component.
  test.each([
    "drive#review",
    "drive?review",
    "drive%review",
    "drive review",
    "drive/review",
    "drive\\review",
  ])("peeks the same conversation as a native link for %s", (id) => {
    const href = buildEntityLink("conversation", id, { bridgeUrl: origin });
    if (!href) throw new Error("Expected a conversation bridge link");
    const native = entityToMinskyUri("conversation", id);
    const { container, getByRole } = renderProse(
      <>
        <Prose>{`[bridge](${href}) [native](${native})`}</Prose>
        <LocationProbe />
      </>
    );

    const link = getByRole("link", { name: "bridge" });
    const nativeLink = getByRole("link", { name: "native" });
    expect(link.getAttribute("href")).toBe(nativeLink.getAttribute("href"));
    fireEvent.click(link, { button: 0 });

    const location = container.querySelector("output")?.textContent ?? "";
    const [path, query] = location.split("?");
    expect(path).toBe("/");
    const peek = new URLSearchParams(query).get("peek");
    expect(decodePeekPanes(peek)).toEqual([{ type: "conversation", id, held: false }]);
  });

  test("keeps the authored label and the repository of a qualified changeset", () => {
    const path = "/changeset/atlas%2Fmaps%2342";
    const { getByRole } = renderProse(<Prose>{`[the map revision](${origin}/r${path})`}</Prose>);

    const link = getByRole("link");
    expect(link.textContent).toBe("the map revision");
    expect(link.getAttribute("href")).toBe(path);
    expect(link.getAttribute("target")).toBeNull();
  });

  test.each([
    "https://example.com/r/task/nope-wrong-host",
    "https://example.com/r/task/mt%232865",
    `${origin}/docs`,
    `${bridge}?tab=details`,
    `${bridge}#summary`,
    `${bridge}%2E`,
    `${origin}/r/changeset/invalid`,
  ])("preserves %s as an external destination", (href) => {
    const { getByRole } = renderProse(<Prose>{`[docs](${href})`}</Prose>);

    const link = getByRole("link");
    expect(link.getAttribute("href")).toBe(href);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noreferrer noopener");
  });
});

describe("Prose — safety and edge cases", () => {
  test("raw HTML is inert (no script/img elements created)", () => {
    const { container } = renderProse(
      <Prose>{'before <script>alert(1)</script> <img src="x" onerror="alert(1)"> after'}</Prose>
    );
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    // Surrounding prose still renders.
    expect(container.textContent).toContain("before");
    expect(container.textContent).toContain("after");
  });

  test("plain prose round-trips as a paragraph", () => {
    const { container } = renderProse(<Prose>{"just some plain text"}</Prose>);
    expect(container.querySelector("p")?.textContent).toBe("just some plain text");
  });

  test("empty / whitespace-only content renders nothing", () => {
    const { container } = renderProse(<Prose>{"   "}</Prose>);
    expect(container.textContent).toBe("");
  });
});

describe("Prose — entity-reference label channel (mt#3174)", () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });

  test(
    "acceptance test: label channel stubbed to fail — renders, links, shows the bare id; " +
      "no badge shell, no spinner, no layout shift",
    async () => {
      global.fetch = (async () => {
        throw new Error("label channel down");
      }) as unknown as typeof fetch;

      const { container } = renderProse(
        <Prose entityIndex={makeIndex()}>{`see ${TASK_ID} for details`}</Prose>
      );

      const anchor = container.querySelector(`a[href="${TASK_PATH}"]`);
      expect(anchor).not.toBeNull();
      // Bare id, unchanged — no title/status appended, no loading indicator.
      expect(anchor?.textContent).toBe(TASK_ID);

      // Give the (failing) label fetch a tick to settle and confirm the
      // rendered anchor is unchanged afterward too (no shell -> content swap).
      await new Promise((r) => setTimeout(r, 0));
      const anchorAfter = container.querySelector(`a[href="${TASK_PATH}"]`);
      expect(anchorAfter?.textContent).toBe(TASK_ID);
      expect(container.querySelector('[role="status"]')).toBeNull();
      expect(container.querySelectorAll("svg")).toHaveLength(0); // no spinner icon
    }
  );

  test("the entity-linked anchor is routed through EntityRef's hover-card trigger (Radix data-state marker present)", () => {
    global.fetch = (async () => {
      throw new Error("label channel down");
    }) as unknown as typeof fetch;

    const { container } = renderProse(
      <Prose entityIndex={makeIndex()}>{`see ${TASK_ID} for details`}</Prose>
    );
    const anchor = container.querySelector(`a[href="${TASK_PATH}"]`);
    // Radix's HoverCardTrigger stamps `data-state` on its (asChild) trigger
    // element — present only when Prose's `a` override actually routed this
    // anchor through <EntityRef> (the makeAnchor data-entity-* read path),
    // not the plain <Link> branch used for ordinary internal links.
    expect(anchor?.hasAttribute("data-state")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// GFM task-list checkboxes (mt#3348)
//
// remark-gfm renders `- [ ] item` as `<input type="checkbox" disabled>`, which
// keeps `appearance: auto` and paints native OS chrome. These are generated at
// render time, so no source grep finds them — this is the check that does.
// ---------------------------------------------------------------------------

describe("Prose — GFM task-list checkboxes (mt#3348)", () => {
  const TASK_LIST = ["- [ ] unchecked item", "- [x] checked item"].join("\n");

  test("renders NO native checkbox input for task-list items", () => {
    const { container } = renderProse(<Prose>{TASK_LIST}</Prose>);
    expect(container.querySelectorAll('input[type="checkbox"]').length).toBe(0);
    expect(container.querySelectorAll("input").length).toBe(0);
  });

  test("checked and unchecked stay distinguishable, and each carries a name", () => {
    const { container } = renderProse(<Prose>{TASK_LIST}</Prose>);
    const boxes = [...container.querySelectorAll('[role="img"]')];
    expect(boxes.length).toBe(2);
    // The name states the state outright, in document order.
    expect(boxes.map((b) => b.getAttribute("aria-label"))).toEqual(["Not completed", "Completed"]);
    // Regression guard for PR #2417 R1: a widget role with no accessible name
    // announces "checkbox, checked" with no indication of what. There must be
    // no nameless checkbox role left.
    expect(container.querySelectorAll('[role="checkbox"]').length).toBe(0);
  });

  test("an ordinary bullet list renders no checkbox indicator (negative control)", () => {
    const { container } = renderProse(<Prose>{"- plain item\n- another item"}</Prose>);
    expect(container.querySelectorAll('[role="img"]').length).toBe(0);
    expect(container.querySelectorAll("input").length).toBe(0);
  });
});
