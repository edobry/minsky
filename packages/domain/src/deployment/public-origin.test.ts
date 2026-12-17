import { describe, expect, test } from "bun:test";
import type { DeploymentConfig } from "./config";
import { findServiceProjectRoot, publicOriginOf, resolveDeclaredEndpoints } from "./public-origin";

const RAILWAY: DeploymentConfig = {
  platform: "railway",
  healthUrl: "https://svc-production.up.railway.app/health",
  railway: { projectId: "p", environmentId: "e", serviceId: "s" },
};

const LOCAL: DeploymentConfig = {
  platform: "local",
  healthUrl: "https://node.example.ts.net/health",
  local: {
    startCommand: "bun start",
    workingDirectory: "services/x",
    port: 3000,
    publicUrl: "https://node.example.ts.net/",
  },
  railway: { projectId: "p", environmentId: "e", serviceId: "s" },
};

describe("publicOriginOf", () => {
  test("a local target's origin is its tunnel URL, not its dormant Railway block", () => {
    expect(publicOriginOf(LOCAL)).toBe("https://node.example.ts.net");
  });

  test("a Railway target's origin comes from its health URL", () => {
    expect(publicOriginOf(RAILWAY)).toBe("https://svc-production.up.railway.app");
  });

  test("no declared URL means no origin", () => {
    expect(publicOriginOf({ ...RAILWAY, healthUrl: null })).toBeNull();
  });
});

describe("resolveDeclaredEndpoints", () => {
  test("returns the origin and health URL of the loaded config", async () => {
    const result = await resolveDeclaredEndpoints("x", "/mock/root", async () => LOCAL);
    expect(result).toEqual({
      origin: "https://node.example.ts.net",
      healthUrl: "https://node.example.ts.net/health",
    });
  });

  test("an unloadable config yields null so the caller's default applies", async () => {
    const result = await resolveDeclaredEndpoints("x", "/mock/root", async () => {
      throw new Error("not found");
    });
    expect(result).toBeNull();
  });

  test("the repository's reviewer declaration resolves to its declared origin", async () => {
    const result = await resolveDeclaredEndpoints("reviewer");
    expect(result?.origin).toMatch(/^https:\/\//);
    expect(result?.healthUrl).toBe(`${result?.origin}/health`);
  });
});

describe("findServiceProjectRoot (cwd-independent, mt#5327 review)", () => {
  const ROOT = "/install";
  const has = (path: string) => path === "/install/services/reviewer/deploy.config.ts";

  test("walks up from a subdirectory to the directory holding the declaration", () => {
    expect(findServiceProjectRoot("reviewer", ["/install/services/reviewer/src"], has)).toBe(ROOT);
  });

  test("falls through to the next start when the working directory is unrelated", () => {
    expect(
      findServiceProjectRoot("reviewer", ["/Users/someone/elsewhere", "/install/dist"], has)
    ).toBe(ROOT);
  });

  test("no start that leads to a declaration yields null", () => {
    expect(findServiceProjectRoot("reviewer", ["/a/b", "/c"], has)).toBeNull();
  });

  test("a null root resolves to null without loading anything", async () => {
    const result = await resolveDeclaredEndpoints("reviewer", null, async () => {
      throw new Error("should not load");
    });
    expect(result).toBeNull();
  });

  test("from a subdirectory of this repository, the real reviewer declaration is found", async () => {
    const root = findServiceProjectRoot("reviewer", [`${import.meta.dir}/local`]);
    expect(root).not.toBeNull();
    const result = await resolveDeclaredEndpoints("reviewer", root);
    expect(result?.healthUrl).toBe(`${result?.origin}/health`);
  });
});
