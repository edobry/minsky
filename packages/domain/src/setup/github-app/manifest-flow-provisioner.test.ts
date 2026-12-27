/**
 * Tests for ManifestFlowProvisioner.
 *
 * Hermetic: mocks GitHub API fetch (for /app-manifests/<code>/conversions),
 * Bun.spawn (browser-open), and injects an InstallationLookup that skips the
 * WebCrypto JWT path (which requires a real PEM). The local callback server
 * runs for real, on an OS-assigned port probed fresh per test (see
 * `getFreePort` in manifest-flow-provisioner.test-helpers.ts) — never a hardcoded literal.
 *
 * That probe NARROWS the collision window; it does not close it (mt#3605).
 * `getFreePort` releases the port before the provisioner re-binds it, so a
 * concurrent process can still take it in between — this comment previously
 * claimed concurrent runs "cannot collide", and then two tests here failed
 * with EADDRINUSE on port 52595 in a single gated run (2026-08-03). Tests that
 * need a working server therefore go through `startProvisionerOnFreePort`,
 * which retries the probe-and-bind on a fresh port when it loses that race.
 *
 * @see mt#1087
 * @see mt#3124 — hardcoded 1989x literals replaced with a free-port probe,
 *   mirroring `src/cockpit/port-recovery.test.ts`'s bindListener/closeListener
 *   pattern. `ManifestFlowProvisioner`'s constructor rejects `port: 0`
 *   directly (the manifest's redirect_url must be known before the server
 *   binds), so the probe-then-reuse shape is required here, not a bare
 *   `port: 0`.
 */

import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { ManifestFlowProvisioner, type InstallationLookup } from "./manifest-flow-provisioner";
import {
  SAMPLE_SPEC,
  getFreePort,
  startProvisionerOnFreePort,
} from "./manifest-flow-provisioner.test-helpers";
import { BrowserCancelledError } from "./provisioner";

const FAKE_APP_RESPONSE = {
  id: 12345,
  slug: "test-app",
  pem: "-----BEGIN RSA PRIVATE KEY-----\nfake\n-----END RSA PRIVATE KEY-----\n",
  client_id: "Iv1.abc",
  client_secret: "shh",
  html_url: "https://github.com/apps/test-app",
};

let originalFetch: typeof fetch;
let originalSpawn: typeof Bun.spawn;
let manifestConversionResponse: { ok: boolean; status?: number; body: unknown } = {
  ok: true,
  body: FAKE_APP_RESPONSE,
};

/**
 * Per-test queue of installation-lookup return values. Each call shifts the
 * next value off the queue; if the queue is empty, returns undefined.
 */
let lookupQueue: (number | undefined)[] = [];

function makeLookup(): InstallationLookup {
  return async () => {
    const next = lookupQueue.shift();
    return next;
  };
}

function installGithubFetchMock(): void {
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | Request | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("https://api.github.com/")) {
      if (url.includes("/app-manifests/") && url.endsWith("/conversions")) {
        return new Response(JSON.stringify(manifestConversionResponse.body), {
          status: manifestConversionResponse.ok ? 200 : (manifestConversionResponse.status ?? 500),
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("Not mocked", { status: 404 });
    }
    return originalFetch(input as Parameters<typeof fetch>[0], init);
  }) as typeof fetch;
}

function installSpawnMock(): void {
  originalSpawn = Bun.spawn;
  Bun.spawn = ((..._args: unknown[]) => {
    return {
      pid: -1,
      kill: () => {},
      exited: Promise.resolve(0),
    } as unknown as ReturnType<typeof Bun.spawn>;
  }) as typeof Bun.spawn;
}

beforeEach(() => {
  manifestConversionResponse = { ok: true, body: FAKE_APP_RESPONSE };
  lookupQueue = [];
  installGithubFetchMock();
  installSpawnMock();
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  Bun.spawn = originalSpawn;
  // Give the OS a moment to release any test-bound port before the next test.
  await new Promise((r) => setTimeout(r, 50));
});

describe("ManifestFlowProvisioner", () => {
  test("accepts the highest TCP port and rejects the one above it", () => {
    expect(() => new ManifestFlowProvisioner({ port: 65535 })).not.toThrow();
    expect(() => new ManifestFlowProvisioner({ port: 65536 })).toThrow(/port must be a TCP port/);
  });

  test("happy path (App pre-installed): callback resolves immediately with installationId", async () => {
    // First lookup hits with an installation.
    lookupQueue = [99999];

    const { port, result: promise } = await startProvisionerOnFreePort({
      timeoutMs: 30_000,
      installationLookup: makeLookup(),
    });

    await new Promise((r) => setTimeout(r, 50));
    await fetch(`http://localhost:${port}/callback?code=abc123`);

    const creds = await promise;
    expect(creds.appId).toBe(FAKE_APP_RESPONSE.id);
    expect(creds.installationId).toBe(99999);
  });

  test("two-phase: /callback returns install link, /check-install completes installationId capture", async () => {
    // First lookup (during /callback) returns undefined; second (during /check-install) hits.
    lookupQueue = [undefined, 88888];

    const { port, result: promise } = await startProvisionerOnFreePort({
      timeoutMs: 30_000,
      installationLookup: makeLookup(),
    });

    await new Promise((r) => setTimeout(r, 50));

    const cbResp = await fetch(`http://localhost:${port}/callback?code=abc123`);
    expect(cbResp.status).toBe(200);
    const cbBody = await cbResp.text();
    expect(cbBody).toContain("App Created!");
    expect(cbBody).toContain("/check-install");

    await new Promise((r) => setTimeout(r, 20));
    const checkResp = await fetch(`http://localhost:${port}/check-install`);
    expect(checkResp.status).toBe(200);

    const creds = await promise;
    expect(creds.appId).toBe(FAKE_APP_RESPONSE.id);
    expect(creds.installationId).toBe(88888);
  });

  describe("mt#4815: values from the API are origin-checked AND escaped before being served", () => {
    /**
     * Drive /callback to the install-link page — the page carrying the href
     * this task is about — with `html_url` replaced, then finish the flow so
     * the provisioner resolves and shuts its server down rather than idling
     * until the timeout.
     */
    async function callbackPageWithHtmlUrl(htmlUrl: unknown): Promise<string> {
      lookupQueue = [undefined, 88888];
      manifestConversionResponse = {
        ok: true,
        body: { ...FAKE_APP_RESPONSE, html_url: htmlUrl },
      };

      const { port, result } = await startProvisionerOnFreePort({
        timeoutMs: 30_000,
        installationLookup: makeLookup(),
      });

      await new Promise((r) => setTimeout(r, 50));
      const resp = await fetch(`http://localhost:${port}/callback?code=abc123`);
      expect(resp.status).toBe(200);
      const body = await resp.text();

      await new Promise((r) => setTimeout(r, 20));
      await fetch(`http://localhost:${port}/check-install`);
      await result;

      return body;
    }

    // AT2 — the origin check's job.
    test("an off-origin html_url never reaches the Install App href", async () => {
      const body = await callbackPageWithHtmlUrl("https://github.com.evil.com/apps/test-app");

      expect(body).not.toContain("evil.com");
      expect(body).toContain('href="https://github.com/apps/test-app/installations/new"');
    });

    // AT3 — the escaping's job, and the case that proves the two defences are
    // not interchangeable. The host here IS github.com, so `trustedGitHubUrl`
    // passes the value through unchanged; only escaping stops the quote from
    // closing the attribute and injecting a handler after it.
    test("a quote in an ON-ORIGIN html_url cannot break out of the href attribute", async () => {
      const body = await callbackPageWithHtmlUrl(
        'https://github.com/apps/x" onmouseover="alert(1)'
      );

      expect(body).toContain("&quot;");
      // Nothing follows a closed href quote except the style attribute the
      // template itself writes.
      expect(body).not.toMatch(/href="[^"]*"\s+onmouseover/);
      expect(body).not.toContain('onmouseover="alert(1)"');
    });

    // mt#4832 — the ONE authorized behaviour change of the escaper
    // consolidation, asserted at the migrated site rather than only at the
    // shared module. mt#4815's local helper deliberately left `'` alone, which
    // was safe only while every template here used double-quoted attributes;
    // the shared attribute escaper closes that case.
    test("an apostrophe in an ON-ORIGIN html_url is escaped too", async () => {
      const body = await callbackPageWithHtmlUrl(
        "https://github.com/apps/x' onmouseover='alert(1)"
      );

      expect(body).toContain("&#39;");
      // The single-quoted handler never survives as live markup.
      expect(body).not.toContain("onmouseover='");
    });

    test("a legitimate html_url is rendered unchanged", async () => {
      const body = await callbackPageWithHtmlUrl("https://github.com/apps/test-app");
      expect(body).toContain('href="https://github.com/apps/test-app/installations/new"');
    });

    // The `app` object is a bare `as` cast over JSON.parse, so its declared
    // `id: number` is an assertion about GitHub's response, not a guarantee.
    // This covers the OTHER served page (the pre-installed happy path) and a
    // value that is not the URL.
    test("a non-numeric app id is escaped rather than interpolated raw", async () => {
      lookupQueue = [99999];
      manifestConversionResponse = {
        ok: true,
        body: { ...FAKE_APP_RESPONSE, id: "<script>alert(1)</script>" },
      };

      const { port, result } = await startProvisionerOnFreePort({
        timeoutMs: 30_000,
        installationLookup: makeLookup(),
      });

      await new Promise((r) => setTimeout(r, 50));
      const resp = await fetch(`http://localhost:${port}/callback?code=abc123`);
      const body = await resp.text();
      await result;

      expect(body).not.toContain("<script>");
      expect(body).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    });
  });

  test("two-phase: /check-install before installation is set returns 404, eventual timeout", async () => {
    // Both lookups (during /callback + /check-install) return undefined.
    lookupQueue = [undefined, undefined];

    // mt#5834: the test fires the deadline itself. A real 200ms one could
    // elapse before the two requests on a busy machine.
    let expire = () => {};
    let deadlineMs: number | undefined;

    const { port, result: promise } = await startProvisionerOnFreePort({
      timeoutMs: 200,
      installationLookup: makeLookup(),
      scheduleDeadline: (fire, ms) => {
        expire = fire;
        deadlineMs = ms;
        return () => {};
      },
    });

    const callbackResp = await fetch(`http://localhost:${port}/callback?code=abc123`);
    expect(callbackResp.status).toBe(200);

    const checkResp = await fetch(`http://localhost:${port}/check-install`);
    expect(checkResp.status).toBe(404);

    // Provisioner still pending; let it time out — App created but not installed.
    expect(deadlineMs).toBe(200);
    expire();
    await expect(promise).rejects.toThrow(/App was created but not installed in time/);
  });

  test("browser-cancel timeout fires BrowserCancelledError and shuts down server", async () => {
    const { result } = await startProvisionerOnFreePort({
      timeoutMs: 100,
      installationLookup: makeLookup(),
    });
    await expect(result).rejects.toBeInstanceOf(BrowserCancelledError);
  });

  test("BrowserCancelledError message describes the failure clearly when no callback arrives", async () => {
    const { result } = await startProvisionerOnFreePort({
      timeoutMs: 80,
      installationLookup: makeLookup(),
    });
    await expect(result).rejects.toThrow("App creation not approved in browser");
  });

  test("GitHub API error from manifest conversion surfaces as a typed error", async () => {
    manifestConversionResponse = {
      ok: false,
      status: 500,
      body: "internal error",
    };

    const { port, result: promise } = await startProvisionerOnFreePort({
      timeoutMs: 30_000,
      installationLookup: makeLookup(),
    });

    await new Promise((r) => setTimeout(r, 50));
    fetch(`http://localhost:${port}/callback?code=baddata`).catch(() => {
      /* connection reset is expected when server shuts down */
    });

    await expect(promise).rejects.toThrow(/GitHub API error during manifest conversion/);
  });

  test("mt#3605: a lost probe-to-bind race retries on a fresh port instead of failing the suite", async () => {
    lookupQueue = [99999];

    // Hold a port and hand it to the FIRST probe, so attempt 1's bind is
    // guaranteed to lose exactly the way the real TOCTOU race loses. This is
    // the failure that fired twice on port 52595 in one gated run (2026-08-03).
    const contested = await getFreePort();
    const squatter = Bun.serve({ port: contested, fetch: () => new Response("held") });

    try {
      let probes = 0;
      const { port, result, attempts } = await startProvisionerOnFreePort(
        { timeoutMs: 30_000, installationLookup: makeLookup() },
        SAMPLE_SPEC,
        async () => {
          probes += 1;
          return probes === 1 ? contested : await getFreePort();
        }
      );

      // The race was lost and retried — not merely "it happened to work".
      expect(probes).toBeGreaterThan(1);
      expect(attempts).toBeGreaterThan(1);
      expect(port).not.toBe(contested);

      // And the provisioner is genuinely serving on the replacement port.
      await new Promise((r) => setTimeout(r, 50));
      await fetch(`http://localhost:${port}/callback?code=abc123`);
      const creds = await result;
      expect(creds.installationId).toBe(99999);
    } finally {
      squatter.stop(true);
    }
  });

  test("mt#3605: a non-bind rejection is NOT retried — the retry cannot mask a real failure", async () => {
    // BrowserCancelledError is the shape a genuine timeout takes. If the retry
    // discriminator were loose, this would burn all 3 attempts and change the
    // error the caller sees; it must pass through on the first attempt.
    const { result, attempts } = await startProvisionerOnFreePort({
      timeoutMs: 60,
      installationLookup: makeLookup(),
    });

    await expect(result).rejects.toBeInstanceOf(BrowserCancelledError);
    expect(attempts).toBe(1);
  });

  describe("construction-failure path (mt#3124)", () => {
    test("serve() throwing (port already bound) surfaces the underlying port-conflict error, not a ReferenceError, and clears the pending timer", async () => {
      const port = await getFreePort();

      // Hold the port externally so ManifestFlowProvisioner's own serve()
      // call throws synchronously inside provision() — reproducing the
      // EADDRINUSE collision from the mt#3124 incident directly.
      const holder = Bun.serve({ port, fetch: () => new Response("hold") });

      const originalSetTimeout = globalThis.setTimeout;
      const originalClearTimeout = globalThis.clearTimeout;
      // Track ONLY the provisioner's own deadline timer, identified by its
      // distinctive delay, rather than every timer scheduled during the window
      // (PR #2256 R1): Bun internals, the fetch stack, and other in-flight work
      // can schedule timers here too, and requiring all of them to be cleared
      // would make this test flake on timers it does not own.
      const DEADLINE_MS = 30_000;
      const deadlineIds = new Set<ReturnType<typeof setTimeout>>();
      const clearedIds = new Set<ReturnType<typeof setTimeout>>();

      globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
        const id = originalSetTimeout(...args);
        if (args[1] === DEADLINE_MS) deadlineIds.add(id);
        return id;
      }) as typeof setTimeout;
      globalThis.clearTimeout = ((id: Parameters<typeof clearTimeout>[0]) => {
        clearedIds.add(id as ReturnType<typeof setTimeout>);
        return originalClearTimeout(id);
      }) as typeof clearTimeout;

      try {
        const provisioner = new ManifestFlowProvisioner({
          port,
          // A long timeout: if the construction-failure path did NOT clear
          // this timer, it would sit pending for the full 30s and could
          // fire — as the TDZ ReferenceError — into whichever unrelated
          // test happens to be running when it elapses (the exact
          // cross-file leak this task fixes). Asserting the timer was
          // cleared (below) is what actually proves it can't fire, without
          // needing to wait out the deadline.
          timeoutMs: DEADLINE_MS,
          installationLookup: makeLookup(),
        });

        // The rejection must name the real, underlying error — not a TDZ
        // ReferenceError about `server`.
        // Matches Bun's current phrasing plus the platform variants a
        // port-conflict can surface as (PR #2256 R1) — broad enough not to
        // false-negative off-macOS, still narrow enough that a TDZ
        // ReferenceError (the actual regression) does not match.
        await expect(provisioner.provision(SAMPLE_SPEC)).rejects.toThrow(
          new RegExp(`EADDRINUSE|address already in use|port ${port} in use`, "i")
        );

        // The construction-failure path must have scheduled the deadline
        // timer and then cleared it — leaving nothing pending.
        expect(deadlineIds.size).toBe(1);
        for (const id of deadlineIds) {
          expect(clearedIds.has(id)).toBe(true);
        }
      } finally {
        globalThis.setTimeout = originalSetTimeout;
        globalThis.clearTimeout = originalClearTimeout;
        holder.stop(true);
      }
    });
  });
});
