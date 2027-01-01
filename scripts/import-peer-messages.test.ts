import { describe, expect, test } from "bun:test";
import { prepareFixture, verifyFixture } from "./smoke-peer-message-import";
import { localPeerTarget, peerImportRequest } from "./import-peer-messages";

describe("peer history import options", () => {
  const input = { file: "/private/observations.json", project: "example/project" };
  const fingerprint = "a".repeat(64);
  test("previews by default and requires both an execute flag and an exact fingerprint to apply", () => {
    expect(peerImportRequest(input)).toEqual({
      path: input.file,
      slug: input.project,
      intent: { execute: false },
    });
    expect(peerImportRequest({ ...input, execute: true, fingerprint }).intent).toEqual({
      execute: true,
      fingerprint,
    });
    expect(() => peerImportRequest({ ...input, fingerprint })).toThrow("preview does not take");
    expect(() => peerImportRequest({ ...input, execute: true })).toThrow("matching preview");
    expect(() => peerImportRequest({ ...input, execute: true, fingerprint: "bad" })).toThrow(
      "matching preview"
    );
    expect(() => peerImportRequest({ project: input.project })).toThrow("explicit project");
    expect(() => peerImportRequest({ ...input, project: "all" })).toThrow("explicit project");
  });

  test("identifies a single local target without keeping its user or TLS options", () => {
    expect(
      localPeerTarget("postgresql://example@localhost:5432/database?sslmode=verify-full")
    ).toBe("localhost:5432/database");
    expect(localPeerTarget("postgres://127.0.0.1:5435/other")).toBe("127.0.0.1:5435/other");
  });

  test("rejects alternative targets and option overrides before connection", () => {
    for (const url of [
      "https://localhost:5432/db",
      "postgres://host.invalid:5432/db",
      "postgres://localhost/db",
      "postgres://localhost:5432/one?host=remote",
      "postgres://localhost:5432/db?options=other",
      "postgres://127.0.0.1:5435/other#tag",
      "postgres://localhost:5432/one?sslmode=disable",
      "postgres://localhost:5432/one?sslmode=verify-full&host=other",
      "postgres://localhost:5432/",
      "postgres://localhost:5432/db/extra",
      "postgres://localhost:5432,remote:5432/db",
    ])
      expect(() => localPeerTarget(url)).toThrow();
  });
});

describe("private disposable database preflight", () => {
  test("checks an optional immutable pin before creation and records only a private owner digest", () => {
    const image = `sha256:${"a".repeat(64)}`;
    const handle = { name: "private-check", owner: "fixture-owner" };
    const inspected: string[] = [];
    const run = (args: string[]) => {
      inspected.push(args.slice(0, 2).join(" "));
      return { ok: true, stdout: image, stderr: "" };
    };
    expect(prepareFixture([], handle, run)).toEqual({ image, receipt: null });
    const plan = prepareFixture([`--expect-image=${image}`], handle, run);
    expect(plan.image).toBe(image);
    expect(plan.receipt).toEqual({
      name: handle.name,
      ownerDigest: Bun.CryptoHasher.hash("sha256", handle.owner, "hex"),
    });
    expect(JSON.stringify(plan)).not.toContain(handle.owner);
    for (const args of [
      [`--expect-image=sha256:${"b".repeat(64)}`],
      ["--expect-image="],
      [`--expect-image=${image}`, "--extra"],
    ]) {
      expect(() => prepareFixture(args, handle, run)).toThrow("pin");
    }
    expect(inspected.every((command) => command === "image inspect")).toBe(true);
  });
  const binding = { id: "container", image: "image", owner: "fixture", port: 65431 };
  const expected = [
    "container",
    "image",
    "fixture",
    "peer-import",
    2_000_000_000,
    1073741824,
    1073741824,
    { "/var/lib/postgresql/data": "size=512m" },
    [{ HostIp: "127.0.0.1", HostPort: "65431" }],
    "none",
    [],
  ];
  function check(fields: unknown[], fs = "tmpfs:4096:131072", port = binding.port) {
    return verifyFixture({ ...binding, port }, (args) => {
      if (args.join(" ").includes(".Env")) throw new Error("unexpected environment access");
      return {
        ok: true,
        stdout: args[0] === "exec" ? fs : fields.map((v) => JSON.stringify(v)).join("\n"),
        stderr: "",
      };
    });
  }
  test("checks the actual image, owner, resource limits, mounts, port and data filesystem", () => {
    expect(() => check(expected)).not.toThrow();
    for (const row of expected.keys()) {
      const wrong: unknown[] = [...expected];
      wrong[row] = null;
      expect(() => check(wrong)).toThrow("disposable");
    }
    for (const actual of ["overlayfs:4096:131072", "tmpfs:4096:262144", "tmpfs:0:0"]) {
      expect(() => check(expected, actual)).toThrow("disposable");
    }
    for (const port of [51282, 55432]) {
      const wrong = [...expected];
      wrong[8] = [{ HostIp: "127.0.0.1", HostPort: String(port) }];
      expect(() => check(wrong, undefined, port)).toThrow("disposable");
    }
  });
});
