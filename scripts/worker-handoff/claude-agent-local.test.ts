import { expect, test } from "bun:test";
import { prompt, session } from "./claude-agent-fixture";
import { readRegister } from "@minsky/domain/watch/supervisor-register";
import { accountBindingFor } from "@minsky/domain/capacity/promotions";
import {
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
