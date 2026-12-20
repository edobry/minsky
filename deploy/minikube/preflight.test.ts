import { expect, test } from "bun:test";
import { admit } from "./preflight";

const db = "db.example.test";
const dsn = "postgres://synthetic:fake@db.example.test:6543/example?sslmode=verify-full";
const started = "2026-01-01T00:00:00.000Z";
const settled = { lastStartedAt: started, lastRunAt: started, lastErrorAt: null, startedByPid: 1 };
const schedule = (record: unknown) => ({ "package-lifecycle": record });
const grant = { hostId: "fixture", refreshToken: "synthetic", clientId: "fixture" };
function valid(data: unknown, app: "reviewer" | "ops" = "ops", url = dsn) {
  return admit(app, db, 6543, url, data);
}

test("only a single completed transferred schedule may boot", () => {
  expect(valid(schedule(settled))).toBe(true);
  for (const record of [
    null,
    {},
    [],
    { ...settled, lastRunAt: null },
    { ...settled, lastStartedAt: null },
    { ...settled, lastRunAt: "invalid" },
    { ...settled, lastRunAt: "2025-12-31T00:00:00.000Z" },
    { ...settled, lastErrorAt: started },
  ])
    expect(valid(schedule(record))).toBe(false);
  for (const data of [null, [], {}, { ...schedule(settled), native: settled }])
    expect(valid(data)).toBe(false);
});
test("Reviewer needs a refreshable grant and cannot accept the Ops record", () => {
  expect(valid(grant, "reviewer")).toBe(true);
  for (const data of [
    null,
    {},
    schedule(settled),
    { ...grant, refreshToken: "" },
    { ...grant, clientId: null },
  ])
    expect(valid(data, "reviewer")).toBe(false);
});
test("reject mismatched URL, multiple hosts, TLS downgrades and extra options", () => {
  for (const url of [
    "",
    dsn.replace(db, "db2.example.test"),
    dsn.replace("6543", "5432"),
    dsn.replace(db, `host.test,${db}`),
    dsn.replace("verify-full", "prefer"),
    `${dsn}&sslmode=disable`,
    `${dsn}&host=x`,
    dsn.replace("postgres:", "http:"),
    dsn.replace("synthetic:fake@", ""),
  ]) {
    expect(valid(schedule(settled), "ops", url)).toBe(false);
    expect(valid(grant, "reviewer", url)).toBe(false);
  }
});
