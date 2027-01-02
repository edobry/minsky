import { expect, test } from "bun:test";
import {
  trackedDocker,
  verifyImage,
  verifyContainer,
  verifyAbsent,
} from "./working-memory-fixture";
import type { Docker } from "./throwaway-postgres";

const image = `sha256:${"b".repeat(64)}`;
const id = "a".repeat(64);
const handle = { name: "minsky-throwaway-pg-working-memory-sample", owner: "abc" };
const box = { ...handle, id, image, port: 57283 };
const read =
  (stdout: string): Docker =>
  () => ({ stdout, ok: true, stderr: "" });
const observed = {
  id,
  name: `/${handle.name}`,
  image,
  owner: handle.owner,
  purpose: "working-memory",
  running: true,
  restarts: 0,
  cpus: 2_000_000_000,
  memory: 1_073_741_824,
  tmpfs: { "/var/lib/postgresql/data": "" },
  ports: { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: "57283" }] },
};

test("requires the admitted local image and platform before creation", () => {
  const inspect = read(`${image} linux arm64`);
  expect(() => verifyImage(inspect, image)).not.toThrow();
  expect(() => verifyImage(inspect, `sha256:${id}`)).toThrow();
  expect(() => verifyImage(read(`${image} linux amd64`), image)).toThrow();
  expect(() => verifyImage(read("latest linux arm64"), "latest")).toThrow();
});

test("refuses a different owner, image, limits or port before any SQL", () => {
  expect(() => verifyContainer(read(JSON.stringify(observed)), box)).not.toThrow();
  for (const change of [
    { image: `sha256:${id}` },
    { owner: "other" },
    { name: "unrelated" },
    { id: "c".repeat(64) },
    { running: false },
    { cpus: 0 },
    { memory: 0 },
    { tmpfs: {} },
    { restarts: 1 },
    { ports: { "5432/tcp": [{ HostIp: "0.0.0.0", HostPort: "57283" }] } },
  ]) {
    expect(() => verifyContainer(read(JSON.stringify({ ...observed, ...change })), box)).toThrow();
  }
});

test("cleanup must include stopped containers and all known identities", () => {
  const calls: string[][] = [];
  verifyAbsent(
    (args) => {
      calls.push(args);
      return read("")(args);
    },
    handle,
    id
  );
  expect(calls).toHaveLength(3);
  expect(calls.every((args) => args.includes("--all") && args.includes("--no-trunc"))).toBe(true);
  expect(calls.map((args) => args.at(-1))).toEqual([
    `id=${id}`,
    `name=^/${handle.name}$`,
    "label=minsky.throwaway-postgres.owner=abc",
  ]);
  expect(() => verifyAbsent(read(id), handle, id)).toThrow();
  expect(() => verifyAbsent(() => ({ ok: false, stdout: "", stderr: "" }), handle)).toThrow();
});

test("tracks a created ID even when the helper fails and refuses a different cleanup target", () => {
  const calls: string[][] = [];
  const observedRun = trackedDocker((args) => {
    calls.push(args);
    return read(id)(args);
  });
  expect(() => observedRun.run(["rm", "--force", "--volumes", id])).toThrow();
  observedRun.run(["create"]);
  expect(observedRun.container()).toBe(id);
  expect(() => observedRun.run(["rm", "--force", "--volumes", "d".repeat(64)])).toThrow();
  observedRun.run(["rm", "--force", "--volumes", id]);
  expect(calls).toEqual([["create"], ["rm", "--force", "--volumes", id]]);
});
