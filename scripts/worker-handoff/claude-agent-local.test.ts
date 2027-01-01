import { createMockFilesystem } from "../../src/utils/test-utils/filesystem/mock-filesystem";
import { expect, test } from "bun:test";
import { prompt, session } from "./claude-agent-fixture";
import { readRegister } from "@minsky/domain/watch/supervisor-register";
import { accountBindingFor } from "@minsky/domain/capacity/promotions";
import {
  signedClaude,
  nativeBinding,
  originCandidate,
  activeHolder,
  includedAccount,
  commandMode,
} from "./claude-agent-local";
const now = Date.parse("2026-12-29T19:00:00.000Z");
const owner = "b04e9a2e-d34f-45c9-ab5c-40220a982d47";
const appointment = "2026-12-28T04:05:01.000Z";
test("command requires explicit execution and never accepts a packet or privilege flags in argv", () => {
  expect(commandMode([])).toBe("preview");
  expect(commandMode(["--execute"])).toBe("execute");
  expect(commandMode(["--help"])).toBe("help");
  for (const args of [
    ["--execute", "--execute"],
    ["--execute", prompt],
    ["--model", "sonnet"],
    ["--grant"],
  ])
    expect(commandMode(args)).toBe("invalid");
});

test("only a single current appointment matches the independently known Codex holder", () => {
  const row = { holder: owner, app: "codex", phase: "active", since: appointment, log: [] };
  const register = (value: unknown) => readRegister(JSON.stringify(value));
  expect(activeHolder(register({ rules: row }), owner, now)).toEqual({ owner, appointment });
  expect(activeHolder(register({ rules: row }), session, now)).toBeUndefined();
  expect(activeHolder(register({ rules: row, other: row }), owner, now)).toBeUndefined();
  expect(activeHolder(register({ rules: { ...row, app: "claude" } }), owner, now)).toBeUndefined();
  expect(activeHolder(register({ rules: row }), owner, now - 86400000 * 2)).toBeUndefined();
  const pending = { ...row, phase: "preparing", next: { id: session, app: "codex" } };
  expect(activeHolder(register({ rules: pending }), owner, now)).toBeUndefined();
  expect(
    activeHolder(
      register({
        rules: row,
        other: { ...pending, holder: session, next: { id: owner, app: "codex" } },
      }),
      owner,
      now
    )
  ).toBeUndefined();
});

test("unclear or changed Claude sign-in is never evidence of the same included plan", () => {
  const record = {
    loggedIn: true,
    authMethod: "claude.ai",
    apiProvider: "firstParty",
    subscriptionType: "max",
    email: "sample@example.test",
    orgId: "synthetic-only",
  };
  const binding = includedAccount(record);
  expect(binding).toBeTruthy();
  expect(binding).not.toContain("@");
  expect(includedAccount({ ...record, email: "different@example.test" })).not.toBe(binding);
  for (const delta of [
    { loggedIn: false },
    { apiProvider: "other" },
    { authMethod: "api_key" },
    { apiKeySource: "environment" },
    { email: null },
    { subscriptionType: "free" },
  ])
    expect(includedAccount({ ...record, ...delta })).toBeUndefined();
});

test("the host uses only the verified account shared by enrollment and the usage cache", () => {
  const expected = accountBindingFor("anthropic", owner);
  expect(nativeBinding({ accountUuid: owner, usageCache: { accountUuid: owner } })).toBe(expected);
  expect(
    nativeBinding({ accountUuid: owner, usageCache: { accountUuid: session } })
  ).toBeUndefined();
  expect(nativeBinding({ accountUuid: owner, usageCache: null })).toBeUndefined();
  expect(nativeBinding({ accountUuid: "", usageCache: { accountUuid: "" } })).toBeUndefined();
  expect(expected).not.toContain(owner);
});

test("a known holder or successor never falls through to direct ownership", () => {
  const row = { holder: session, app: "codex", phase: "active", since: appointment, log: [] };
  const resolve = (value: unknown) =>
    originCandidate(readRegister(JSON.stringify(value)), owner, now);
  expect(resolve({ rules: row })).toEqual({ owner, appointment: "direct" });
  expect(resolve({ rules: { ...row, holder: owner } })).toEqual({ owner, appointment });
  expect(
    resolve({ rules: { ...row, phase: "preparing", next: { id: owner, app: "codex" } } })
  ).toBeUndefined();
  expect(
    resolve({
      rules: { ...row, holder: owner, phase: "preparing", next: { id: session, app: "codex" } },
    })
  ).toBeUndefined();
  expect(resolve({ rules: { ...row, log: [`released by ${owner}`] } })).toBeUndefined();
  expect(resolve({ rules: { ...row, holder: owner, app: "claude" } })).toBeUndefined();
  const enrollment = `${appointment} first appointment of ${session} (codex) for rules by ${owner} under mem#26`;
  expect(resolve({ rules: { ...row, log: [enrollment] } })).toEqual({
    owner,
    appointment: "direct",
  });
  expect(resolve({ rules: { ...row, log: [enrollment.replace(session, owner)] } })).toBeUndefined();
  expect(originCandidate({}, "unknown", now)).toBeUndefined();
});

function installation() {
  const home = "/synthetic/home";
  const file = `${home}/.local/share/claude/versions/2.1.99`;
  const link = `${home}/.local/bin/claude`;
  const mockFs = createMockFilesystem({ [file]: "synthetic", [link]: file });
  // The shared in-memory filesystem models paths and file types. Supply Mac metadata independently.
  const entry = { uid: 501n, mode: 0o700n, dev: 1n, ino: 42n, mtimeNs: 7n, ctimeNs: 7n };
  const directory = { ...entry };
  const host = {
    platform: "darwin",
    uid: 501,
    resolve: (path: string) => (path === link ? (mockFs.files.get(link) ?? "") : path),
    metadata(path: string) {
      const stat = mockFs.statSync(path);
      if (!stat) throw new Error("Missing synthetic file metadata.");
      return { ...stat, ...(stat.isDirectory() ? directory : entry), size: BigInt(stat.size) };
    },
  };
  return { home, file, link, mockFs, host, entry, directory };
}

test("verify the Claude Code developer and executable before any account probe", () => {
  const { home, file, mockFs, link, host } = installation();
  const events: string[] = [];
  const deps = {
    ...host,
    verify(args: string[]) {
      expect(args[0]).toBe("/usr/bin/codesign");
      expect(args.at(-1)).toBe(file);
      expect(args).toContain("--verify");
      expect(args).toContain("--strict");
      const requirement = args.find((arg) => arg.startsWith("-R="));
      expect(requirement).toContain("anchor apple generic");
      expect(requirement).toContain('identifier "com.anthropic.claude-code"');
      expect(requirement).toContain('certificate leaf[subject.OU] = "Q6L2SF6YDW"');
      expect(requirement).toContain("certificate 1[field.1.2.840.113635.100.6.2.6]");
      expect(requirement).toContain("certificate leaf[field.1.2.840.113635.100.6.1.13]");
      events.push("signature");
      return true;
    },
    probe(path: string) {
      events.push(path);
      return "synthetic-account";
    },
  };
  expect(signedClaude(home, { ...deps, platform: "linux" })).toBeUndefined();
  expect(signedClaude(home, { ...deps, verify: () => false })).toBeUndefined();
  expect(events).toEqual([]);
  const installed = signedClaude(home, deps);
  expect(installed?.binary).toBe(file);
  expect(installed?.probe()).toBe("synthetic-account");
  expect(events).toEqual(["signature", file]);
  mockFs.files.set(link, "/elsewhere/claude");
  expect(installed?.current()).toBe(false);
  expect(installed?.probe()).toBeUndefined();
  expect(signedClaude(home, deps)).toBeUndefined();
  expect(events).toEqual(["signature", file]);
});

test("reject changes in place, a replacement at the same path or an unsafe install", () => {
  const { home, file, mockFs, host, entry, directory } = installation();
  let probes = 0;
  const deps = {
    ...host,
    verify: () => true,
    probe() {
      probes++;
      return "account";
    },
  };
  expect(
    signedClaude(home, {
      ...deps,
      verify() {
        entry.mtimeNs++;
        return true;
      },
    })
  ).toBeUndefined();
  const installed = signedClaude(home, deps);
  expect(installed?.current()).toBe(true);
  entry.ino++;
  expect(installed?.current()).toBe(false);
  expect(installed?.probe()).toBeUndefined();
  expect(probes).toBe(0);
  const swapped = signedClaude(home, {
    ...deps,
    probe() {
      entry.ctimeNs++;
      return "account";
    },
  });
  expect(swapped?.probe()).toBeUndefined();
  expect(swapped?.current()).toBe(false);
  entry.mode = 0o777n;
  expect(signedClaude(home, deps)).toBeUndefined();
  entry.mode = 0o600n;
  expect(signedClaude(home, deps)).toBeUndefined();
  entry.mode = 0o700n;
  directory.mode = 0o720n;
  expect(signedClaude(home, deps)).toBeUndefined();
  directory.mode = 0o700n;
  entry.uid = 502n;
  expect(signedClaude(home, deps)).toBeUndefined();
  entry.uid = 501n;
  mockFs.files.delete(file);
  expect(signedClaude(home, deps)).toBeUndefined();
});
