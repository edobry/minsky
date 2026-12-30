import { describe, expect, test } from "bun:test";

import {
  createHandoverKeyPair,
  fingerprint,
  groupHex,
} from "../../packages/domain/src/session/cloud/key-handover";
import { isSensitiveKey } from "../../src/utils/redaction";
import { type ImportDeps, runImportSealedCredential } from "./import-sealed-credential";

/** The part of a made-up value that no output may hold. */
const SECRET_PART = "InventedForThisTestOnly";
const SECRET = `tskey-client-kMadeUpCNTRL-${SECRET_PART}`;
const KEY_FILE = "/state/key-pair.json";
const IMPORT = ["import", "--provider", "tailscale"];

/** A Mac in memory: its key file, what was stored and everything that was printed. */
function mac(faults: Partial<Pick<ImportDeps, "store" | "isMasked">> = {}) {
  const files = new Map<string, string>();
  const stored: [string, string][] = [];
  const out: string[] = [];
  const err: string[] = [];
  let input = "";
  const deps: ImportDeps = {
    keyFile: KEY_FILE,
    files: {
      read: (path) => files.get(path) ?? null,
      writePrivate: (path, text) => void files.set(path, text),
      remove: (path) => void files.delete(path),
    },
    readInput: async () => input,
    isMasked: isSensitiveKey,
    store: async (provider, value) => {
      stored.push([provider, value]);
      return {
        provider,
        validate: { ok: true, detail: "accepted" },
        stored: { configFilePath: "/config.yaml" },
        test: { ok: true, detail: "accepted" },
      };
    },
    print: (line) => void out.push(line),
    printError: (line) => void err.push(line),
    ...faults,
  };
  const printed = (name: string) =>
    out.find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2) ?? "";
  return {
    files,
    stored,
    out,
    err,
    printed,
    run: (args: string[], stdin = "") => {
      input = stdin;
      return runImportSealedCredential(args, deps);
    },
  };
}

/** What the page in the browser does with the printed public key and label. */
async function sealInBrowser(value: string, publicKey: string, label: string): Promise<string> {
  const algorithm = { name: "RSA-OAEP", hash: "SHA-256" };
  const spki = Buffer.from(publicKey.replaceAll(" ", ""), "hex");
  const key = await crypto.subtle.importKey("spki", spki, algorithm, false, ["encrypt"]);
  const text = new TextEncoder();
  const block = await crypto.subtle.encrypt(
    { name: "RSA-OAEP", label: text.encode(label) },
    key,
    text.encode(value)
  );
  return Buffer.from(block).toString("hex");
}

/** A machine after `prepare`, with a way to seal a value for it. */
async function prepared(faults: Parameters<typeof mac>[0] = {}) {
  const machine = mac(faults);
  expect(await machine.run(["prepare"])).toBe(0);
  const publicKey = machine.printed("Public key (SPKI, hex)");
  const label = machine.printed("Label");
  return { ...machine, publicKey, label, seal: (v: string) => sealInBrowser(v, publicKey, label) };
}

type Machine = Awaited<ReturnType<typeof prepared>>;

function expectRefused(machine: Machine, exitCode: number): void {
  expect(exitCode).toBe(1);
  expect(machine.stored).toEqual([]);
  expect(machine.files.has(KEY_FILE)).toBe(true);
  expect([...machine.out, ...machine.err].join("\n")).not.toContain(SECRET_PART);
}

describe("prepare", () => {
  test("prints the public key in groups of 8 with its SHA-256, and no private key", async () => {
    const machine = await prepared();

    expect(machine.publicKey).toMatch(/^([0-9a-f]{8} )+[0-9a-f]{1,8}$/);
    expect(machine.printed("SHA-256 of the public key")).toBe(fingerprint(machine.publicKey));
    expect(machine.files.get(KEY_FILE)).toContain("PRIVATE KEY");
    expect(machine.out.join("\n")).not.toContain("PRIVATE");
  });
});

describe("import", () => {
  test("the writer gets exactly the sealed value, and no output holds it", async () => {
    const machine = await prepared();
    const block = await machine.seal(SECRET);
    const args = [...IMPORT, "--sha256", fingerprint(block)];

    expect(await machine.run(args, `${groupHex(block)}\n`)).toBe(0);

    expect(machine.stored).toEqual([["tailscale", SECRET]]);
    expect(machine.out).toContain(`stored (${SECRET.length} characters)`);
    expect(machine.err).toEqual([]);
    expect([...machine.out, ...args].join("\n")).not.toContain(SECRET_PART);
    expect(machine.files.has(KEY_FILE)).toBe(false);
  });

  test("a block for another label is refused", async () => {
    const machine = await prepared();
    const block = await sealInBrowser(SECRET, machine.publicKey, "another-label");

    expectRefused(machine, await machine.run(IMPORT, block));
  });

  test("a block for another public key is refused", async () => {
    const machine = await prepared();
    const block = await sealInBrowser(SECRET, createHandoverKeyPair().publicKey, machine.label);

    expectRefused(machine, await machine.run(IMPORT, block));
  });

  test("a block with another SHA-256 is refused, and the right one passes afterwards", async () => {
    const machine = await prepared();
    const block = await machine.seal(SECRET);

    expectRefused(machine, await machine.run([...IMPORT, "--sha256", fingerprint("00")], block));
    expect(await machine.run(IMPORT, block)).toBe(0);
  });

  test.each([
    ["the value in clear", async () => SECRET],
    ["another kind of key", (m: Machine) => m.seal(`tskey-auth-k1-${SECRET_PART}`)],
    ["a value with settings attached", (m: Machine) => m.seal(`${SECRET}?ephemeral=false`)],
  ])("%s on standard input is refused without being repeated", async (_name, input) => {
    const machine = await prepared();

    expectRefused(machine, await machine.run(IMPORT, await input(machine)));
  });

  test("a setting that would be shown in clear is not stored", async () => {
    const machine = await prepared({ isMasked: () => false });

    expectRefused(machine, await machine.run(IMPORT, await machine.seal(SECRET)));
  });

  test("a credential that the provider refuses is not reported as stored", async () => {
    const machine = await prepared({
      store: async (provider) => ({ provider, validate: { ok: false, detail: "HTTP 401" } }),
    });

    expectRefused(machine, await machine.run(IMPORT, await machine.seal(SECRET)));
    expect(machine.err.join("\n")).toContain("HTTP 401");
  });

  const OK = { ok: true, detail: "accepted" };
  const GAP = { ok: true, scopeGap: true, detail: "it lacks the auth_keys scope" };
  test.each([
    ["a scope gap", { validate: GAP, test: GAP }],
    ["a scope gap that only the first check saw", { validate: GAP, test: OK }],
    [
      "a failed check",
      { validate: OK, test: { ok: false, detail: "it lacks the auth_keys scope" } },
    ],
  ])("%s after storing is a warning and a failed command", async (_name, checks) => {
    const machine = await prepared({
      store: async (provider) => ({
        provider,
        ...checks,
        stored: { configFilePath: "/config.yaml" },
      }),
    });

    expect(await machine.run(IMPORT, await machine.seal(SECRET))).toBe(1);

    expect(machine.out).toContain(`stored (${SECRET.length} characters)`);
    expect(machine.err).toHaveLength(1);
    expect(machine.err[0]).toContain("stored, but");
    expect(machine.err[0]).toContain("it lacks the auth_keys scope");
    expect([...machine.out, ...machine.err].join("\n")).not.toContain(SECRET_PART);
    expect(machine.files.has(KEY_FILE)).toBe(false);
  });

  test("a replaced credential is reported with every backup that holds it", async () => {
    const machine = await prepared({
      store: async (provider) => ({
        provider,
        validate: OK,
        test: OK,
        stored: { configFilePath: "/config.yaml" },
        previousKeyBackup: "/config.yaml.backup",
        olderBackupFiles: ["/config.yaml.backup.older"],
      }),
    });

    expect(await machine.run(IMPORT, await machine.seal(SECRET))).toBe(0);
    expect(machine.out.join("\n")).toContain("/config.yaml.backup,");
    expect(machine.out.join("\n")).toContain("/config.yaml.backup.older");
  });

  test("an error of the writer is reported without its text", async () => {
    const machine = await prepared({
      store: async (_provider, value) => {
        throw new Error(`could not write ${value}`);
      },
    });

    expectRefused(machine, await machine.run(IMPORT, await machine.seal(SECRET)));
  });

  test("without a key pair it says to prepare first", async () => {
    const machine = mac();

    expect(await machine.run(IMPORT, "00")).toBe(1);
    expect(machine.err.join("\n")).toContain("prepare");
  });

  test.each([
    [["import", SECRET]],
    [["import", "--value", SECRET]],
    [["import", "--provider", SECRET]],
    [[SECRET]],
  ])("a credential passed as an argument is refused and not repeated", async (args) => {
    const machine = await prepared();

    expectRefused(machine, await machine.run(args));
  });
});
