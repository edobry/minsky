/**
 * mt#6379: the Morph key check, the listing and the edit tools agree on which key
 * is configured and which address it is sent to.
 *
 * Real files in a temp folder and a real local server, because what is under
 * test is reading the key file and sending a request to the configured address.
 */
/* eslint-disable custom/no-real-fs-in-tests -- mt#6379: reading a key file named by the config is the behaviour under test */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { DefaultAIConfigurationService } from "../../ai/config-service";
import { listCredentials, recheckCredential } from "../lifecycle";
import { createMorphProvider } from "./morph";

const FILE_KEY = "made-up-key-from-a-file";

let home: string;
let keyFile: string;
const saved: Record<string, string | undefined> = {};

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "minsky-morph-key-"));
  keyFile = join(home, "bakery.txt");
  await writeFile(keyFile, `${FILE_KEY}\n`);
  await mkdir(join(home, ".config", "minsky"), { recursive: true });
  await writeFile(
    join(home, ".config", "minsky", "config.yaml"),
    `ai:\n  providers:\n    morph:\n      apiKeyFile: ${JSON.stringify(keyFile)}\n`
  );
  for (const name of ["HOME", "XDG_CONFIG_HOME"]) saved[name] = process.env[name];
  process.env["HOME"] = home;
  process.env["XDG_CONFIG_HOME"] = join(home, ".config");
});

afterEach(async () => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(home, { recursive: true, force: true });
});

/** A server on this machine that records what reached it and answers with `status`. */
function stubServer(status: number) {
  const seen: Array<{ path: string; authorization: string | null }> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      seen.push({
        path: new URL(request.url).pathname,
        authorization: request.headers.get("authorization"),
      });
      const body = status === 200 ? { data: [{ id: "made-up" }] } : { error: request.url };
      return Response.json(body, { status });
    },
  });
  return { seen, address: `http://127.0.0.1:${server.port}/v1`, stop: () => server.stop(true) };
}

async function editServiceKey(settings: Record<string, string>): Promise<string | undefined> {
  const service = new DefaultAIConfigurationService({
    getConfig: () => ({ ai: { providers: { morph: settings } } }),
  });
  return (await service.getProviderConfig("morph"))?.apiKey;
}

describe("a key supplied through apiKeyFile", () => {
  test("is listed as configured", async () => {
    const listed = await listCredentials([createMorphProvider()]);

    expect(listed.find((entry) => entry.provider === "morph")?.configured).toBe(true);
  });

  test("is the key the edit tools use", async () => {
    expect(await editServiceKey({ apiKeyFile: keyFile })).toBe(FILE_KEY);
    expect(await editServiceKey({ apiKey: "made-up-inline", apiKeyFile: keyFile })).toBe(
      "made-up-inline"
    );
    expect(await editServiceKey({ apiKeyFile: join(home, "absent.txt") })).toBeUndefined();
  });

  test("is the key a recheck sends", async () => {
    // A 500 records nothing, so the recheck stays inside this test's folder.
    const stub = stubServer(500);
    try {
      const result = await recheckCredential("morph", () =>
        createMorphProvider({ readBaseURL: () => stub.address })
      );

      expect(result.configured).toBe(true);
      expect(stub.seen).toEqual([{ path: "/v1/models", authorization: `Bearer ${FILE_KEY}` }]);
    } finally {
      stub.stop();
    }
  });
});

describe("the configured address", () => {
  test("receives the check, with or without a trailing slash", async () => {
    const stub = stubServer(200);
    try {
      const provider = createMorphProvider({ readBaseURL: () => `${stub.address}/` });

      const result = await provider.validate("made-up");

      expect(result.ok).toBe(true);
      expect(stub.seen).toEqual([{ path: "/v1/models", authorization: "Bearer made-up" }]);
    } finally {
      stub.stop();
    }
  });

  test("is in no result, whether it refuses or does not answer", async () => {
    const stub = stubServer(500);
    const provider = createMorphProvider({ readBaseURL: () => stub.address });

    const refused = await provider.validate("made-up");
    stub.stop();
    const unanswered = await provider.validate("made-up");

    expect(refused).toEqual({ ok: false, detail: "HTTP 500" });
    expect(unanswered).toEqual({ ok: false, detail: "network error: request failed" });
  });

  test("when it cannot be read, the key is sent nowhere", async () => {
    let calls = 0;
    const provider = createMorphProvider({
      fetchImpl: async () => {
        calls += 1;
        return { status: 200, ok: true, json: async () => ({ data: [] }) };
      },
      readBaseURL: () => {
        throw new Error("made-up configuration failure");
      },
    });

    const result = await provider.validate("made-up");

    expect(result).toEqual({ ok: false, detail: "configuration not loaded; the key was not sent" });
    expect(calls).toBe(0);
  });
});
