import { expect, test } from "bun:test";
import {
  readCodexReading,
  signedInAccount,
  safeMetadata,
  supportsFileAccount,
} from "./conductor-codex-reading";
import { parseAssessment, readingIssue } from "./web/lib/conductor";

const now = 1_800_000_000_000;
const account = "f04eed14-32e2-40f8-b0da-ef409f7d1255";
const weekly = {
  durationMinutes: 10080,
  observedAt: now - 1000,
  usedPercent: 13,
  resetAt: now + 800000,
  coherent: true,
};
const read = (rows: unknown[]) =>
  readCodexReading({
    account: async () => account,
    latest: async () => rows,
    now: () => now,
  });

test("requires an unambiguous local ChatGPT sign-in and an owner-only file", () => {
  const tokens = { account_id: account };
  expect(signedInAccount({ auth_mode: "chatgpt", tokens })).toBe(account);
  expect(signedInAccount({ auth_mode: "apikey", tokens })).toBeNull();
  expect(signedInAccount({ auth_mode: "chatgpt", tokens: { account_id: "bogus" } })).toBeNull();
  const file = { uid: 4, mode: 0o600, nlink: 1, size: 2048, isFile: () => true };
  expect(safeMetadata(file, 4)).toBe(true);
  for (const patch of [
    { uid: 5 },
    { mode: 0o644 },
    { nlink: 2 },
    { size: 1e9 },
    { isFile: () => false },
  ]) {
    expect(safeMetadata({ ...file, ...patch }, 4)).toBe(false);
  }
});

test("a dormant file cannot override another configured login store or a forced workspace", () => {
  expect(supportsFileAccount({}, account)).toBe(true);
  expect(
    supportsFileAccount(
      { cli_auth_credentials_store: "file", forced_chatgpt_workspace_id: account },
      account
    )
  ).toBe(true);
  for (const config of [
    { cli_auth_credentials_store: "keyring" },
    { cli_auth_credentials_store: "auto" },
    { forced_login_method: "api" },
    { forced_chatgpt_workspace_id: "other" },
  ]) {
    expect(supportsFileAccount(config, account)).toBe(false);
  }
});

test("does not query history without a binding or return a previous account's reading", async () => {
  let id: string | null = null;
  let calls = 0;
  const run = () =>
    readCodexReading({
      account: async () => id,
      latest: async (key) => {
        calls++;
        expect(key).toBe(account);
        id = "27c13499-e03c-4b2e-8961-65cc76fe488c";
        return [weekly];
      },
      now: () => now,
    });
  expect(await run()).toEqual({ status: "unavailable", reason: "not-signed-in" });
  expect(calls).toBe(0);
  id = account;
  expect((await run()).status).toBe("unavailable");
  expect(calls).toBe(1);
});

test("projects only reported Codex windows and drops all private metadata", async () => {
  const result = await read([{ ...weekly, privateId: account }]);
  expect(result.status).toBe("ok");
  if (result.status !== "ok") throw new Error("missing reading");
  const text = JSON.stringify(result.reading);
  expect(text).not.toContain(account);
  const snapshot = parseAssessment(text, now);
  expect(snapshot.source).toBe("Codex");
  expect(snapshot.rows).toHaveLength(1);
  expect(snapshot.rows[0]).toMatchObject({
    left: 87,
    observedAt: weekly.observedAt,
    resetAt: weekly.resetAt,
  });
  const both = await read([weekly, { ...weekly, durationMinutes: 300 }]);
  expect(both.status === "ok" && both.reading.observations).toHaveLength(2);
});

test("re-reading an old snapshot never makes it newer or asserts a renewal", async () => {
  for (const [patch, issue] of [
    [{ observedAt: now - 141000 }, undefined],
    [{ resetAt: now - 1 }, "Check renewal"],
  ] as const) {
    const result = await read([{ ...weekly, ...patch }]);
    if (result.status !== "ok") throw new Error("missing balance");
    const row = parseAssessment(JSON.stringify(result.reading), now).rows[0];
    expect(row?.left).toBe(87);
    if (!row) throw new Error("no window");
    expect(readingIssue(row, now) ?? "comparable").toBe(issue ?? "comparable");
    expect(row.observedAt).toBe(patch && "observedAt" in patch ? patch.observedAt : now - 1000);
    expect(row.expiresAt).toBeLessThanOrEqual(now);
  }
});

test("rejects conflicting or invalid evidence and masks operational errors", async () => {
  for (const rows of [
    [weekly, weekly],
    [{ ...weekly, usedPercent: 101 }],
    [{ ...weekly, coherent: false }],
    [{ ...weekly, observedAt: now + 1 }],
    [{ ...weekly, durationMinutes: 0 }],
    [weekly, { ...weekly, durationMinutes: 300, observedAt: now - 2000 }],
  ]) {
    expect((await read(rows)).status).toBe("unavailable");
  }
  expect(await read([])).toEqual({ status: "unavailable", reason: "no-reading" });
  expect(
    await readCodexReading({
      account: async () => account,
      latest: async () => {
        throw new Error(account);
      },
      now: () => now,
    })
  ).toEqual({ status: "unavailable", reason: "unavailable" });
});
