import { describe, expect, test } from "bun:test";
import {
  fixtureImage,
  verifyContainer,
  verifyRemoved,
  tookAnswer,
  withheldAnswer,
} from "./background-ask-fixture";
import { LABEL, OWNER_LABEL, type Docker } from "./throwaway-postgres";

const handle = { name: "minsky-throwaway-pg-example", owner: "synthetic-owner" };
const purpose = "example";
const created = { id: "a".repeat(64), port: 49555 };
const image = `sha256:${"f".repeat(64)}`;
const observed = {
  id: created.id,
  name: `/${handle.name}`,
  owner: handle.owner,
  purpose,
  image,
  running: true,
  memory: 1024 ** 3,
  nanoCpus: 2_000_000_000,
  binds: 0,
  tmpfs: { "/var/lib/postgresql/data": "" },
  ports: { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: String(created.port) }] },
};
const expected = { ...created, handle, image, purpose };

function inspection(change: Record<string, unknown> = {}): Docker {
  return (args) => {
    expect(args[0]).toBe("inspect");
    expect(args.at(-1)).toBe(created.id);
    const format = args[args.indexOf("--format") + 1];
    expect(format).toContain(OWNER_LABEL);
    expect(format).toContain(LABEL);
    return { ok: true, stdout: JSON.stringify({ ...observed, ...change }), stderr: "" };
  };
}

describe("the isolated background wait", () => {
  test("uses only the resolved cached image, and stops on a changed or malformed pin", () => {
    const cached: Docker = (args) => {
      expect(args.slice(0, 2)).toEqual(["image", "inspect"]);
      return { ok: true, stdout: image, stderr: "" };
    };
    const tag = "fixture:local";
    expect(fixtureImage(cached, tag, [])).toBe(image);
    expect(fixtureImage(cached, tag, [`--expected-image-id=${image}`])).toBe(image);
    for (const pin of ["", "latest", `sha256:${"b".repeat(64)}`]) {
      expect(() => fixtureImage(cached, tag, [`--expected-image-id=${pin}`])).toThrow();
    }
    expect(() => fixtureImage(cached, tag, ["--ignored"])).toThrow();
    expect(() => fixtureImage(() => ({ ok: false, stdout: "", stderr: "" }), tag, [])).toThrow();
  });

  test("checks the observed container before migrations", () => {
    expect(() => verifyContainer(expected, inspection())).not.toThrow();
  });

  test.each([
    { id: "b".repeat(64) },
    { name: "/different" },
    { owner: "different" },
    { purpose: "different" },
    { image: "other" },
    { running: false },
    { memory: 0 },
    { nanoCpus: 0 },
    { binds: 1 },
    { tmpfs: {} },
    { ports: { "5432/tcp": [{ HostIp: "0.0.0.0", HostPort: String(created.port) }] } },
    { ports: { ...observed.ports, "1234/tcp": [] } },
  ])("stops on unexpected observed state %#", (change) => {
    expect(() => verifyContainer(expected, inspection(change))).toThrow("isolation");
  });

  test("a stopped container with any remaining identity is a cleanup failure", () => {
    const filters: string[] = [];
    const listed: Docker = (args) => {
      expect(args).toContain("--all");
      filters.push(args.join(" "));
      return { ok: true, stdout: "", stderr: "" };
    };
    verifyRemoved(handle, created.id, listed);
    expect(filters).toHaveLength(3);
    const all = filters.join("\n");
    for (const value of [created.id, handle.name, handle.owner]) expect(all).toContain(value);
    for (const filter of filters) {
      const left: Docker = (args) => ({
        ok: true,
        stdout: args.join(" ") === filter ? created.id : "",
        stderr: "",
      });
      expect(() => verifyRemoved(handle, created.id, left)).toThrow("cleanup");
    }
    expect(() =>
      verifyRemoved(handle, created.id, () => ({ ok: false, stdout: "", stderr: "" }))
    ).toThrow();
  });

  test("a choice alone, a copied note, an agent answer or the wrong authority fail the proof", () => {
    const answer = { payload: { chosen: "sample" }, note: "Dry run only." };
    const response = { ...answer, responder: "operator" };
    const taken = {
      id: "one",
      status: "answered",
      approved: false,
      response,
      mayAct: "Read payload and note together.",
    };
    const wanted = { ...answer, id: taken.id, approved: false };
    expect(tookAnswer(taken, wanted)).toBeTrue();
    for (const change of [
      { response: { ...response, note: undefined } },
      { response: { ...response, note: "other" } },
      { response: { ...response, payload: { chosen: "other" } } },
      { response: { ...response, responder: "agent" } },
      { id: "two" },
      { status: "ready" },
      { approved: true },
      { mayAct: "Act now." },
    ]) {
      expect(tookAnswer({ ...taken, ...change }, wanted)).toBeFalse();
    }
    const missed = { id: taken.id, status: "unarmed", approved: false };
    expect(withheldAnswer(missed, wanted)).toBeTrue();
    expect(withheldAnswer({ ...missed, response }, wanted)).toBeFalse();
    expect(withheldAnswer({ ...missed, reason: answer.note }, wanted)).toBeFalse();
    expect(withheldAnswer({ ...missed, reason: answer.payload.chosen }, wanted)).toBeFalse();
    const lines = { ...wanted, note: "Use the copy.\nNo writes." };
    expect(withheldAnswer({ ...missed, reason: lines.note }, lines)).toBeFalse();
    expect(withheldAnswer({ ...missed, status: "answered" }, wanted)).toBeFalse();
  });
});
