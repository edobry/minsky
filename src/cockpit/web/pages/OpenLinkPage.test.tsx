/**
 * `/open?uri=` — the minsky:// resolver the Android TWA launches (mt#5429).
 *
 * Mounts the REAL <App/> (same harness as NotFoundPage.test.tsx) so the route
 * registration itself is under test, and reads the router's location after
 * the redirect rather than inspecting the <Navigate> element.
 *
 * Run via: bun run test:components
 */
import { describe, test, expect, afterEach, beforeEach, mock } from "bun:test";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ProjectProvider } from "../lib/project-context";
import { stubProjectsRoute } from "../lib/test-support/projects";
import { minskyUriToPath } from "../lib/entity-codec";
import { App } from "../App";
import { resolveOpenTarget } from "./OpenLinkPage";

class InertEventSource {
  addEventListener(): void {}
  removeEventListener(): void {}
  close(): void {}
}

let originalFetch: typeof globalThis.fetch;
let originalEventSource: typeof globalThis.EventSource | undefined;

beforeEach(() => {
  originalEventSource = globalThis.EventSource;
  globalThis.EventSource = InertEventSource as unknown as typeof globalThis.EventSource;
  originalFetch = globalThis.fetch;
  globalThis.fetch = mock(() =>
    Promise.resolve(
      new Response(JSON.stringify({ projects: [], tasks: [], asks: [], widgets: [], count: 0 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    )
  ) as unknown as typeof globalThis.fetch;
  stubProjectsRoute();
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  globalThis.EventSource = originalEventSource as typeof globalThis.EventSource;
});

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>;
}

function renderOpen(uri: string | null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const entry = uri === null ? "/open" : `/open?uri=${encodeURIComponent(uri)}`;
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        <ProjectProvider>
          <App />
          <LocationProbe />
        </ProjectProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

/**
 * The link set the Android app is verified against — one per accepted type,
 * with encoded ids. The expectation is computed from the web codec itself so
 * this table cannot drift from `minskyUriToPath`; the literal paths pin what
 * that codec currently produces.
 */
const SUPPORTED: Array<[uri: string, path: string]> = [
  ["minsky://task/mt%232865", "/tasks/mt%232865"],
  [
    "minsky://ask/38b1c0de-0000-4000-8000-000000000001",
    "/ask/38b1c0de-0000-4000-8000-000000000001",
  ],
  [
    "minsky://session/2154425b-0000-4000-8000-000000000002",
    "/agents/2154425b-0000-4000-8000-000000000002",
  ],
  [
    "minsky://memory/bd38be2c-0000-4000-8000-000000000003",
    "/memory/bd38be2c-0000-4000-8000-000000000003",
  ],
  ["minsky://changeset/1234", "/changeset/1234"],
  ["minsky://changeset/edobry%2Fminsky%231234", "/changeset/edobry%2Fminsky%231234"],
  [
    "minsky://conversation/afc3cea1-62ad-498d-9372-62f86c82cfac",
    "/conversation/afc3cea1-62ad-498d-9372-62f86c82cfac",
  ],
  ["minsky://interceptor/block-git-gh-cli", "/interceptors/block-git-gh-cli"],
];

describe("resolveOpenTarget matches the web codec", () => {
  for (const [uri, path] of SUPPORTED) {
    test(uri, () => {
      expect(resolveOpenTarget(uri)).toBe(minskyUriToPath(uri));
      expect(resolveOpenTarget(uri)).toBe(path);
    });
  }
});

describe("/open navigates to the entity", () => {
  test("a task link with an encoded # lands on the task page, replacing /open", async () => {
    renderOpen("minsky://task/mt%232865");
    await waitFor(() =>
      expect(screen.getByTestId("location").textContent).toBe("/tasks/mt%232865")
    );
  });

  test("a conversation link lands on the conversation page", async () => {
    renderOpen("minsky://conversation/afc3cea1-62ad-498d-9372-62f86c82cfac");
    await waitFor(() =>
      expect(screen.getByTestId("location").textContent).toBe(
        "/conversation/afc3cea1-62ad-498d-9372-62f86c82cfac"
      )
    );
  });
});

/** Inputs that must not navigate anywhere. */
const REJECTED: Array<[label: string, uri: string | null]> = [
  ["unknown type", "minsky://agent/abc"],
  ["missing id", "minsky://task/"],
  ["type without slash", "minsky://task"],
  ["non-numeric changeset", "minsky://changeset/abc"],
  ["https origin override", "https://evil.example/tasks/mt%232865"],
  ["protocol-relative override", "//evil.example/tasks/mt%232865"],
  ["javascript: scheme", "javascript:alert(1)"],
  ["no uri parameter", null],
];

describe("/open rejects unsupported and malformed links without navigating", () => {
  for (const [label, uri] of REJECTED) {
    test(label, async () => {
      renderOpen(uri);
      await waitFor(() => expect(screen.queryByTestId("open-link-unsupported")).not.toBeNull());
      expect(screen.getByTestId("location").textContent?.startsWith("/open")).toBe(true);
    });
  }
});

describe("a link chooses the path, never the origin", () => {
  // Ids that try to smuggle a host or climb the path stay percent-encoded
  // inside one segment of a same-origin path.
  const SMUGGLED: Array<[uri: string, path: string]> = [
    ["minsky://task/%2F%2Fevil.example", "/tasks/%2F%2Fevil.example"],
    ["minsky://task/..%2F..%2Fapi", "/tasks/..%2F..%2Fapi"],
    ["minsky://task/x@evil.example", "/tasks/x%40evil.example"],
  ];
  for (const [uri, path] of SMUGGLED) {
    test(uri, () => {
      expect(resolveOpenTarget(uri)).toBe(path);
    });
  }
});
