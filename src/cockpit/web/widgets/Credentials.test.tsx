/**
 * Credentials widget component tests (mt#2152)
 *
 * Tests the Credentials React component's rendering and user interactions
 * with mocked fetch responses. Exercises the UI layer that Tier 1 (mt#2146,
 * server integration tests) does not cover.
 *
 * Run via: bun run test:components
 */
import { passTime, startFakeClock, stopFakeClock } from "../test-utils/fake-clock";
import { createTestQueryClient } from "../test-utils/query-client";
import { describe, test, expect, beforeEach, afterEach, mock } from "bun:test";
import { render, screen, waitFor, within, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { CredentialsManager } from "./Credentials";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function renderWithQuery(ui: React.ReactElement) {
  const queryClient = createTestQueryClient({ gcTime: 0, disableMutationRetry: true });
  return render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);
}

/**
 * Mirrors the widget's `CredentialListing`. Declared explicitly so `source` is a
 * known property: without it TypeScript infers the array's element type from these
 * literals alone, and a fixture adding `source` fails to typecheck (mt#3569).
 */
type MockCredentialListing = {
  provider: string;
  displayName: string;
  configPath: string;
  configured: boolean;
  source?: "provider" | "schema";
  lastValidatedAt?: string;
  lastValidationDetail?: string;
  lastValidationStatus?: string;
};

const MOCK_CREDENTIALS: MockCredentialListing[] = [
  {
    provider: "github",
    displayName: "GitHub",
    configPath: "github.token",
    configured: true,
    lastValidatedAt: new Date().toISOString(),
    lastValidationDetail: "github:octocat",
  },
  {
    provider: "supabase",
    displayName: "Supabase",
    configPath: "supabase.accessToken",
    configured: false,
  },
  {
    provider: "anthropic",
    displayName: "Anthropic",
    configPath: "ai.providers.anthropic.apiKey",
    configured: true,
    lastValidatedAt: new Date().toISOString(),
    lastValidationDetail: "anthropic:key-valid",
  },
  {
    provider: "railway",
    displayName: "Railway",
    configPath: "railway.apiToken",
    configured: false,
  },
];

const MOCK_PROVIDERS = [
  {
    id: "github",
    displayName: "GitHub",
    acquireUrl: "https://github.com/settings/tokens",
    scopeGuidance: "repo, read:org",
  },
  {
    id: "supabase",
    displayName: "Supabase",
    acquireUrl: "https://supabase.com/dashboard/account/tokens",
    scopeGuidance: "access token",
  },
  {
    id: "anthropic",
    displayName: "Anthropic",
    acquireUrl: "https://console.anthropic.com/settings/keys",
    scopeGuidance: "API key",
  },
  {
    id: "railway",
    displayName: "Railway",
    acquireUrl: "https://railway.app/account/tokens",
    scopeGuidance: "API token",
  },
];

let originalFetch: typeof globalThis.fetch;

beforeEach(() => {
  originalFetch = globalThis.fetch;
});

afterEach(() => {
  cleanup();
  stopFakeClock();
  globalThis.fetch = originalFetch;
});

function mockFetchCredentials(credentials = MOCK_CREDENTIALS, providers = MOCK_PROVIDERS) {
  globalThis.fetch = mock((url: string, init?: RequestInit) => {
    // Exact pathname matching (not endsWith) so the branch order is irrelevant —
    // "/api/credentials/providers" also ends with "/api/credentials", which would
    // misroute under a substring check if the blocks were ever reordered.
    const pathname = typeof url === "string" ? new URL(url, "http://localhost").pathname : "";
    if (pathname === "/api/credentials/providers") {
      return Promise.resolve(
        new Response(JSON.stringify({ providers }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );
    }
    if (pathname === "/api/credentials" && (!init || init.method !== "POST")) {
      return Promise.resolve(
        new Response(JSON.stringify({ credentials }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );
    }
    if (pathname === "/api/credentials/add" && init?.method === "POST") {
      const body = JSON.parse(init.body as string) as { provider: string };
      return Promise.resolve(
        new Response(
          JSON.stringify({
            provider: body.provider,
            validate: { ok: true, detail: "stub-ok" },
            stored: { configFilePath: "/mock/config.yaml" },
            test: { ok: true, detail: "smoke-ok" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );
    }
    return Promise.resolve(new Response("Not found", { status: 404 }));
  }) as unknown as typeof globalThis.fetch;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Credentials widget", () => {
  test("renders loading state initially", () => {
    mockFetchCredentials();
    renderWithQuery(<CredentialsManager />);
    expect(screen.getByText("Loading...")).toBeDefined();
  });

  test("renders all provider names after data loads", async () => {
    mockFetchCredentials();
    renderWithQuery(<CredentialsManager />);

    await waitFor(() => {
      expect(screen.queryByText("Loading...")).toBeNull();
    });

    expect(screen.getAllByText("GitHub").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Supabase").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Anthropic").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Railway").length).toBeGreaterThan(0);
  });

  test("shows configured/not-configured status for each provider", async () => {
    mockFetchCredentials();
    renderWithQuery(<CredentialsManager />);

    await waitFor(() => {
      expect(screen.queryByText("Loading...")).toBeNull();
    });

    const configuredBadges = screen.getAllByText("Configured");
    const notConfiguredBadges = screen.getAllByText("Not configured");

    expect(configuredBadges.length).toBe(2);
    expect(notConfiguredBadges.length).toBe(2);
  });

  test("renders the add form with provider selector and token input", async () => {
    mockFetchCredentials();
    renderWithQuery(<CredentialsManager />);

    await waitFor(() => {
      expect(screen.queryByText("Loading...")).toBeNull();
    });

    // findByLabelText awaits the providers query (a separate fetch from the
    // parent credentials load) so the add-form controls are deterministically
    // present before we assert on them.
    const providerSelect = await screen.findByLabelText("Select credential provider");
    expect(providerSelect).toBeDefined();

    const tokenInput = screen.getByLabelText("Paste credential token");
    expect(tokenInput).toBeDefined();

    const validateBtn = screen.getByLabelText("Validate token without saving");
    expect(validateBtn).toBeDefined();

    const addBtn = screen.getByLabelText("Validate and save token");
    expect(addBtn).toBeDefined();
  });

  test("add button is disabled when token input is empty", async () => {
    mockFetchCredentials();
    renderWithQuery(<CredentialsManager />);

    await waitFor(() => {
      expect(screen.queryByText("Loading...")).toBeNull();
    });

    const addBtn = (await screen.findByLabelText("Validate and save token")) as HTMLButtonElement;
    expect(addBtn.disabled).toBe(true);
  });

  test("add button enables after typing a token", async () => {
    mockFetchCredentials();
    renderWithQuery(<CredentialsManager />);

    await waitFor(() => {
      expect(screen.queryByText("Loading...")).toBeNull();
    });

    const tokenInput = await screen.findByLabelText("Paste credential token");
    const addBtn = screen.getByLabelText("Validate and save token") as HTMLButtonElement;

    await userEvent.type(tokenInput, "test-token-value");
    expect(addBtn.disabled).toBe(false);
  });

  test("renders error state when fetch fails", async () => {
    globalThis.fetch = mock(() =>
      Promise.resolve(
        new Response(JSON.stringify({ error: { code: "internal", message: "Server error" } }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        })
      )
    ) as unknown as typeof globalThis.fetch;

    renderWithQuery(<CredentialsManager />);

    await waitFor(() => {
      expect(screen.getByText(/Failed to load credentials/)).toBeDefined();
    });
  });

  test("renders empty provider list message when no providers exist", async () => {
    mockFetchCredentials([]);
    renderWithQuery(<CredentialsManager />);

    await waitFor(() => {
      expect(screen.getByText("No credential providers registered.")).toBeDefined();
    });
  });

  test("shows success feedback after adding a credential", async () => {
    mockFetchCredentials();
    renderWithQuery(<CredentialsManager />);

    await waitFor(() => {
      expect(screen.queryByText("Loading...")).toBeNull();
    });

    const tokenInput = await screen.findByLabelText("Paste credential token");
    const addBtn = screen.getByLabelText("Validate and save token");

    await userEvent.type(tokenInput, "test-token-value");
    await userEvent.click(addBtn);

    // The SMOKE-TEST verdict is what the region shows on success, not the
    // pre-store validate line (mt#5032). One node now serves every feedback
    // state so it can persist across the transition instead of being torn down
    // and rebuilt; the smoke test wins the precedence because it is the later
    // and stricter of the two checks. The mock returns "stub-ok" for validate
    // and "smoke-ok" for test.
    await waitFor(() => {
      expect(screen.getByText(/smoke-ok/)).toBeDefined();
    });

    const storedText = screen.getByText(/Stored at/);
    expect(storedText).toBeDefined();
  });

  test("shows what the add and the removal answers say about the backup", async () => {
    const replaced = "The previous key is still in /made-up/config.yaml.backup.";
    const removed = "Earlier versions of the configuration are still in /made-up/backup.";
    const json = (body: unknown) =>
      Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );
    globalThis.fetch = mock((url: string, init?: RequestInit) => {
      const pathname = new URL(url, "http://localhost").pathname;
      if (pathname === "/api/credentials/providers") return json({ providers: MOCK_PROVIDERS });
      if (pathname === "/api/credentials/add") {
        return json({ provider: "github", validate: { ok: true, detail: "ok" }, note: replaced });
      }
      if (init?.method === "DELETE") return json({ removed: true, note: removed });
      return json({ credentials: MOCK_CREDENTIALS });
    }) as unknown as typeof globalThis.fetch;

    renderWithQuery(<CredentialsManager />);
    await waitFor(() => expect(screen.queryByText("Loading...")).toBeNull());

    await userEvent.type(await screen.findByLabelText("Paste credential token"), "made-up-value");
    await userEvent.click(screen.getByLabelText("Validate and save token"));
    await waitFor(() => expect(screen.getByText(replaced)).toBeDefined());

    await userEvent.click(screen.getByLabelText("Remove GitHub credential"));
    await waitFor(() => expect(screen.getByText(removed)).toBeDefined());
  });

  test("remove button is disabled for unconfigured providers", async () => {
    mockFetchCredentials();
    renderWithQuery(<CredentialsManager />);

    await waitFor(() => {
      expect(screen.queryByText("Loading...")).toBeNull();
    });

    const supabaseLabel = screen
      .getAllByText("Supabase")
      .find((el) => el.classList.contains("font-medium"));
    expect(supabaseLabel).toBeDefined();
    const supabaseRow = supabaseLabel!.closest("div[class*='flex items-center']");
    if (supabaseRow) {
      const removeBtn = within(supabaseRow as HTMLElement).getByText("Remove") as HTMLButtonElement;
      expect(removeBtn.disabled).toBe(true);
    }
  });

  // mt#3569: schema-derived rows are presence-only. `removeCredential` throws
  // "Unknown credential provider" for them, so the row must not offer the action.
  test("a schema-derived row offers no Remove action", async () => {
    mockFetchCredentials([
      ...MOCK_CREDENTIALS,
      {
        provider: "openai",
        displayName: "OpenAI",
        configPath: "ai.providers.openai.apiKey",
        configured: true,
        source: "schema",
      },
    ]);
    renderWithQuery(<CredentialsManager />);

    await waitFor(() => {
      expect(screen.queryByText("Loading...")).toBeNull();
    });

    const openaiLabel = screen
      .getAllByText("OpenAI")
      .find((el) => el.classList.contains("font-medium"));
    expect(openaiLabel).toBeDefined();

    const openaiRow = openaiLabel!.closest("div[class*='flex items-center']") as HTMLElement;
    expect(openaiRow).toBeDefined();
    // No Remove button at all — not merely disabled. A disabled button would still
    // suggest the action exists for this row.
    expect(within(openaiRow).queryByText("Remove")).toBeNull();
    expect(within(openaiRow).getByText("config-only")).toBeDefined();
  });

  test("a row without an explicit source keeps its Remove action", async () => {
    // Wire-compat: a server predating `source` has no schema-derived rows, so every
    // row it sends is manageable. The first draft treated absence as unmanaged and
    // stripped Remove from every row — MOCK_CREDENTIALS omits `source`, which is
    // what caught it.
    mockFetchCredentials();
    renderWithQuery(<CredentialsManager />);

    await waitFor(() => {
      expect(screen.queryByText("Loading...")).toBeNull();
    });

    const githubLabel = screen
      .getAllByText("GitHub")
      .find((el) => el.classList.contains("font-medium"));
    const githubRow = githubLabel!.closest("div[class*='flex items-center']") as HTMLElement;
    expect(within(githubRow).getByText("Remove")).toBeDefined();
  });
});

/**
 * The Detail column's four states, at the COMPONENT level (mt#5031).
 *
 * `credentials-api.test.ts` covers the RULE that decides the text. This covers
 * the WIRING — that `CredentialRow` asks that rule rather than reaching for
 * `lastValidationDetail`, which is the specific defect that shipped. A green
 * rule test is compatible with a row that never calls it.
 */
describe("Credentials widget — Detail column states (mt#5031)", () => {
  /** The string the principal reported as cut off and weird. 84 chars. */
  const LONG_DETAIL =
    "saved — format matches; a subscription token can't be tested until something uses it";

  const STATE_FIXTURES: MockCredentialListing[] = [
    {
      // 1. Provider supplied a status — shown verbatim, and the long detail it
      //    sits beside is NOT shown.
      provider: "claude-code-token",
      displayName: "Claude Code",
      configPath: "ai.providers.anthropic.authToken",
      configured: true,
      lastValidatedAt: new Date().toISOString(),
      lastValidationDetail: LONG_DETAIL,
      lastValidationStatus: "stored, unverified",
    },
    {
      // 2. Pre-split row: a long stored detail and no status. Must NOT render
      //    the prose — this is the regression, asserted through the component.
      provider: "telegram",
      displayName: "Telegram",
      configPath: "telegram.botToken",
      configured: true,
      lastValidatedAt: new Date().toISOString(),
      lastValidationDetail: LONG_DETAIL,
    },
    {
      // 3. Configured, never checked — used to render an empty cell.
      provider: "anthropic",
      displayName: "Anthropic",
      configPath: "ai.providers.anthropic.apiKey",
      configured: true,
    },
    {
      // 4. Presence-only row — nothing to say, and that is correct.
      provider: "openai",
      displayName: "OpenAI",
      configPath: "ai.providers.openai.apiKey",
      configured: true,
      source: "schema",
    },
  ];

  function rowFor(displayName: string): HTMLElement {
    const label = screen
      .getAllByText(displayName)
      .find((el) => el.classList.contains("font-medium"));
    const row = label?.closest("div[class*='flex items-center']");
    if (!row) throw new Error(`no row rendered for ${displayName}`);
    return row as HTMLElement;
  }

  test("renders a state per row and never the transient detail prose", async () => {
    mockFetchCredentials(STATE_FIXTURES, MOCK_PROVIDERS);
    renderWithQuery(<CredentialsManager />);

    await waitFor(() => {
      expect(screen.queryByText("Loading...")).toBeNull();
    });

    // 1. The provider's own status wins.
    expect(within(rowFor("Claude Code")).getByText("stored, unverified")).toBeDefined();

    // 2. A pre-split long detail falls through to a derived state.
    expect(within(rowFor("Telegram")).getByText("validated")).toBeDefined();

    // 3. Configured but never checked is distinguishable from an empty cell.
    expect(within(rowFor("Anthropic")).getByText("configured, never checked")).toBeDefined();

    // 4. A schema row says nothing, and still carries its config-only marker.
    expect(within(rowFor("OpenAI")).getByText("config-only")).toBeDefined();

    // The load-bearing negative: the 84-char prose appears NOWHERE in the table.
    // Asserted document-wide rather than per-row so it also catches the string
    // leaking into some other cell.
    expect(screen.queryByText(LONG_DETAIL)).toBeNull();
  });

  test("the transient surface still shows the sentence in full (SC3)", async () => {
    // The other half of the split, and the one a fix could easily break by
    // "shortening the copy": the string the column refuses to show must still
    // be shown COMPLETE, untruncated, right after the action. mt#5027's
    // accepted wording is protected by this task, not replaced by it.
    globalThis.fetch = mock((url: string, init?: RequestInit) => {
      const pathname = typeof url === "string" ? new URL(url, "http://localhost").pathname : "";
      if (pathname === "/api/credentials/providers") {
        return Promise.resolve(
          new Response(JSON.stringify({ providers: MOCK_PROVIDERS }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        );
      }
      if (pathname === "/api/credentials/add" && init?.method === "POST") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              provider: "github",
              validate: { ok: true, detail: LONG_DETAIL, status: "stored, unverified" },
              stored: { configFilePath: "/mock/config.yaml" },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ credentials: STATE_FIXTURES }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );
    }) as unknown as typeof globalThis.fetch;

    renderWithQuery(<CredentialsManager />);
    await waitFor(() => {
      expect(screen.queryByText("Loading...")).toBeNull();
    });

    const tokenInput = await screen.findByLabelText("Paste credential token");
    await userEvent.type(tokenInput, "sk-ant-oat01-example");
    await userEvent.click(screen.getByLabelText("Validate and save token"));

    // The WHOLE sentence, not a prefix of it — `getByText` matches on the full
    // normalized text content, so a truncated render would not satisfy this.
    await waitFor(() => {
      expect(screen.getByText(LONG_DETAIL, { exact: false })).toBeDefined();
    });
    const shown = screen.getByText(LONG_DETAIL, { exact: false });
    expect(shown.textContent).toContain(LONG_DETAIL);
  });

  test("the full detail stays reachable as a tooltip", async () => {
    // Truncation must never be the only way to see the sentence (SC6). The
    // column shows the state; `title` carries what was shortened away.
    mockFetchCredentials(STATE_FIXTURES, MOCK_PROVIDERS);
    renderWithQuery(<CredentialsManager />);

    await waitFor(() => {
      expect(screen.queryByText("Loading...")).toBeNull();
    });

    const status = within(rowFor("Claude Code")).getByText("stored, unverified");
    expect(status.getAttribute("title")).toBe(LONG_DETAIL);
  });
});

/**
 * The Add interaction's render sequencing (mt#5032).
 *
 * Separate from the Detail-column block above: that one is about the providers
 * TABLE, these are about the Add FORM. Both were reported in the same message
 * and they are different surfaces.
 *
 * Each assertion here corresponds to something measured against the live
 * cockpit before the fix — see mt#5032's `## Reproduction`.
 */
/**
 * A response the test releases by hand, so the pending window is observable
 * rather than raced. Declared this way (not `let x: F | null`) because TS
 * cannot see the executor run and narrows the nullable form to `null` at every
 * call site.
 */
function deferredResponse(): { promise: Promise<Response>; release: (v: Response) => void } {
  let release!: (v: Response) => void;
  const promise = new Promise<Response>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describe("Credentials widget — Add interaction rendering (mt#5032)", () => {
  test("the feedback node PERSISTS across Add instead of being rebuilt", async () => {
    // The H2 regression, asserted on DOM-node IDENTITY rather than on text —
    // text alone cannot tell "the same block updated" from "one block replaced
    // by an equivalent one", and the second is what the flicker was (mt#5032:
    // measured gone for ~17 ms, then back as a different element).
    const addGate = deferredResponse();
    globalThis.fetch = mock((url: string, init?: RequestInit) => {
      const pathname = typeof url === "string" ? new URL(url, "http://localhost").pathname : "";
      if (pathname === "/api/credentials/providers") {
        return Promise.resolve(
          new Response(JSON.stringify({ providers: MOCK_PROVIDERS }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        );
      }
      if (pathname === "/api/credentials/validate" && init?.method === "POST") {
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true, detail: "first-verdict" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        );
      }
      if (pathname === "/api/credentials/add" && init?.method === "POST") {
        // Held open so the pending window is observable rather than raced.
        return addGate.promise;
      }
      return Promise.resolve(
        new Response(JSON.stringify({ credentials: MOCK_CREDENTIALS }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );
    }) as unknown as typeof globalThis.fetch;

    renderWithQuery(<CredentialsManager />);
    await waitFor(() => expect(screen.queryByText("Loading...")).toBeNull());

    const tokenInput = await screen.findByLabelText("Paste credential token");
    await userEvent.type(tokenInput, "some-token");
    await userEvent.click(screen.getByLabelText("Validate token without saving"));

    await waitFor(() => expect(screen.getByText(/first-verdict/)).toBeDefined());
    const nodeBefore = screen.getByRole("status");

    await userEvent.click(screen.getByLabelText("Validate and save token"));

    // DURING the pending window the block must still be mounted — this is the
    // exact ~17 ms hole the old code opened by clearing the result at click.
    expect(nodeBefore.isConnected).toBe(true);
    expect(screen.getByRole("status")).toBe(nodeBefore);

    addGate.release(
      new Response(
        JSON.stringify({
          provider: "github",
          validate: { ok: true, detail: "second-verdict" },
          test: { ok: true, detail: "second-verdict" },
          stored: { configFilePath: "/mock/config.yaml" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    // And AFTER it settles the very same element carries the new text.
    await waitFor(() => expect(screen.getByText(/second-verdict/)).toBeDefined());
    expect(nodeBefore.isConnected).toBe(true);
    expect(screen.getByRole("status")).toBe(nodeBefore);
  });

  test("work that finishes fast never announces itself as busy", async () => {
    // The H1 regression. `disabled` still engages immediately (it prevents a
    // double submit); only the LOOK of being busy is delayed, so an operation
    // that outruns the eye shows nothing at all.
    const addGate = deferredResponse();
    globalThis.fetch = mock((url: string, init?: RequestInit) => {
      const pathname = typeof url === "string" ? new URL(url, "http://localhost").pathname : "";
      if (pathname === "/api/credentials/providers") {
        return Promise.resolve(
          new Response(JSON.stringify({ providers: MOCK_PROVIDERS }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        );
      }
      if (pathname === "/api/credentials/add" && init?.method === "POST") {
        return addGate.promise;
      }
      return Promise.resolve(
        new Response(JSON.stringify({ credentials: MOCK_CREDENTIALS }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );
    }) as unknown as typeof globalThis.fetch;

    renderWithQuery(<CredentialsManager />);
    await waitFor(() => expect(screen.queryByText("Loading...")).toBeNull());

    const tokenInput = await screen.findByLabelText("Paste credential token");
    await userEvent.type(tokenInput, "some-token");
    const addBtn = screen.getByLabelText("Validate and save token") as HTMLButtonElement;
    await userEvent.click(addBtn);

    // Mid-flight, well inside the delay: disabled for correctness, but the form
    // does not LOOK busy. Before mt#5032 this read "Adding..." here.
    expect(addBtn.disabled).toBe(true);
    expect(addBtn.textContent?.trim()).toBe("Add");
    expect((tokenInput as HTMLInputElement).className).not.toContain("opacity-50");

    addGate.release(
      new Response(
        JSON.stringify({
          provider: "github",
          validate: { ok: true, detail: "quick-ok" },
          test: { ok: true, detail: "quick-ok" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    await waitFor(() => expect(screen.getByText(/quick-ok/)).toBeDefined());
  });

  test("the confirmation does not erase itself on a timer", async () => {
    // SC5: a flicker fix must not make the confirmation vanish faster. The old
    // code reset the mutation 3 s after success, wiping the only record of what
    // happened while the reader was still looking at it.
    startFakeClock();
    const user = userEvent.setup({ advanceTimers: passTime });
    globalThis.fetch = mock((url: string, init?: RequestInit) => {
      const pathname = typeof url === "string" ? new URL(url, "http://localhost").pathname : "";
      if (pathname === "/api/credentials/providers") {
        return Promise.resolve(
          new Response(JSON.stringify({ providers: MOCK_PROVIDERS }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        );
      }
      if (pathname === "/api/credentials/add" && init?.method === "POST") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              provider: "github",
              validate: { ok: true, detail: "persisted-verdict" },
              test: { ok: true, detail: "persisted-verdict" },
              stored: { configFilePath: "/mock/config.yaml" },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ credentials: MOCK_CREDENTIALS }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );
    }) as unknown as typeof globalThis.fetch;

    renderWithQuery(<CredentialsManager />);
    await waitFor(() => expect(screen.queryByText("Loading...")).toBeNull());

    const tokenInput = await screen.findByLabelText("Paste credential token");
    await user.type(tokenInput, "some-token");
    await user.click(screen.getByLabelText("Validate and save token"));
    await waitFor(() => expect(screen.getByText(/persisted-verdict/)).toBeDefined());

    // Past the 3 s the old timer used. The clock is fake since before the click, so it also drives
    // a timer that the click starts.
    await passTime(3300);
    expect(screen.getByText(/persisted-verdict/)).toBeDefined();
    expect(screen.getByText(/Stored at/)).toBeDefined();
  });
});
