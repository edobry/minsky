/**
 * Asserts that both provisioners authenticate to GitHub with the shared
 * `buildAppJwt` token shape: RS256/JWT header, `iss` as a string, iat
 * backdated 60s, exp 300s past the current time. Hermetic: global fetch is
 * replaced, so no live GitHub call is made.
 *
 * @see mt#5370
 */

import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { setupTestMocks } from "../../../../../src/utils/test-utils/mocking";
import { GuidedWizardProvisioner, type WizardPrompts } from "./guided-wizard-provisioner";
import { ManifestFlowProvisioner } from "./manifest-flow-provisioner";
import net from "node:net";
import type { AppManifestSpec } from "./types";

setupTestMocks();

const TEST_PEM = `-----BEGIN RSA PRIVATE KEY-----
MIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8Qu
KUpRKfFLfRYC9AIKjbJTWit+CqvjWYzvQwECAwEAAQJAIJLixBy2qpFoS4DSmoEm
o3qGy0t6z09AIJtH+5OeRV1be+N4cDYJKffGzDa88vQENZiRm0GRq6a+HPGQMd2k
TQIhAKMSvzIBnni7ot/OSie2TmJLY4SwTQAevXysE2RbFDYdAiEBCUEaRQnMnbp7
9mxDXDf6AU0cN/RPBjb9qSHDcWZHGzUCIG2Es59z8ugGrDY+pxLQnwfotadxd+Uy
v/Ow5T0q5gIJAiEAyS4RaI9YG8EWx/2w0T67ZUVAw8eOMB6BIUg0Xcu+3okCIBOs
/5OiPgoTdSy7bcF9IGpSE8ZgGKzgYQVZeN97YE00
-----END RSA PRIVATE KEY-----
`;

const SPEC: AppManifestSpec = {
  name: "test-app",
  repo: "owner/repo",
  owner: "owner",
  permissions: { pull_requests: "write" },
  events: [],
  inactive: true,
};

/** Bind an OS-assigned port and release it so the provisioner can bind it. */
async function getFreePort(): Promise<number> {
  const server = net.createServer();
  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("listener has no address"));
        return;
      }
      resolve(addr.port);
    });
  });
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function nowSeconds(): number {
  return Math.floor(new Date().getTime() / 1000);
}

function decodeSegment(segment: string): Record<string, unknown> {
  const padded = segment.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(padded)) as Record<string, unknown>;
}

function expectAppJwtShape(authorization: string, appId: number, before: number, after: number) {
  expect(authorization.startsWith("Bearer ")).toBe(true);
  const parts = authorization.slice("Bearer ".length).split(".");
  expect(parts).toHaveLength(3);
  expect(parts[2]).toMatch(/^[A-Za-z0-9_-]+$/);

  expect(decodeSegment(parts[0] as string)).toEqual({ alg: "RS256", typ: "JWT" });

  const payload = decodeSegment(parts[1] as string);
  expect(Object.keys(payload).sort()).toEqual(["exp", "iat", "iss"]);
  expect(payload.iss).toBe(String(appId));
  const iat = payload.iat as number;
  expect(iat).toBeGreaterThanOrEqual(before - 60);
  expect(iat).toBeLessThanOrEqual(after - 60);
  expect(payload.exp).toBe(iat + 360);
}

let originalFetch: typeof fetch;
let capturedAuthorization: string | undefined;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  capturedAuthorization = undefined;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("provisioner app JWTs", () => {
  test("GuidedWizardProvisioner validation request carries the buildAppJwt shape", async () => {
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      capturedAuthorization = (init?.headers as Record<string, string>).Authorization;
      return new Response(JSON.stringify({ html_url: "https://github.com/apps/test-app" }), {
        status: 200,
      });
    }) as unknown as typeof fetch;

    const texts = ["12345", "test-app", "Iv1.abc", "shh", TEST_PEM, ""];
    let textIdx = 0;
    const prompts: WizardPrompts = {
      text: async () => texts[textIdx++],
      confirm: async () => true,
      note: () => undefined,
      cancel: () => undefined,
      isCancel: () => false,
    };

    const before = nowSeconds();
    await new GuidedWizardProvisioner(prompts).provision(SPEC);
    const after = nowSeconds();

    expectAppJwtShape(capturedAuthorization as string, 12345, before, after);
  });

  test("ManifestFlowProvisioner default installation lookup carries the buildAppJwt shape", async () => {
    // No `installationLookup` injected: the provisioner's default callback path
    // calls lookupInstallationId, which signs with buildAppJwt. Only the two
    // GitHub endpoints are stubbed (via global fetch; the default lookup has no
    // injection seam for a request function); the local callback server is real.
    const originalFetchRef = originalFetch;
    globalThis.fetch = (async (input: string | Request | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/app-manifests/") && url.endsWith("/conversions")) {
        return new Response(
          JSON.stringify({
            id: 4242,
            slug: "test-app",
            pem: TEST_PEM,
            client_id: "Iv1.abc",
            client_secret: "shh",
            html_url: "https://github.com/apps/test-app",
          }),
          { status: 200 }
        );
      }
      if (url === "https://api.github.com/app/installations") {
        capturedAuthorization = (init?.headers as Record<string, string>).Authorization;
        return new Response(JSON.stringify([{ id: 777, account: { login: "owner" } }]), {
          status: 200,
        });
      }
      return originalFetchRef(input as Parameters<typeof fetch>[0], init);
    }) as unknown as typeof fetch;

    const originalSpawn = Bun.spawn;
    Bun.spawn = ((..._args: unknown[]) =>
      ({
        pid: -1,
        kill: () => undefined,
        exited: Promise.resolve(0),
      }) as unknown as ReturnType<typeof Bun.spawn>) as typeof Bun.spawn;

    try {
      const port = await getFreePort();
      const before = nowSeconds();
      const pending = new ManifestFlowProvisioner({ port, timeoutMs: 30_000 }).provision(SPEC);
      await new Promise((r) => setTimeout(r, 50));
      await originalFetchRef(`http://localhost:${port}/callback?code=abc123`);
      const creds = await pending;
      const after = nowSeconds();

      expect(creds.installationId).toBe(777);
      expectAppJwtShape(capturedAuthorization as string, 4242, before, after);
    } finally {
      Bun.spawn = originalSpawn;
    }
  });
});
