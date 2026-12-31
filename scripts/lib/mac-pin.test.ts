import { describe, expect, test } from "bun:test";
import {
  createMacPin,
  parseMacPin,
  requireProtectedMacDirectory,
  verifyMacCandidate,
  type MacCandidate,
  type MacGit,
} from "./mac-pin";

const infra = "a".repeat(40);
const build = {
  version: "0.9.0-dev.2",
  platform: "darwin-arm64",
  bun: "1.4.2",
  commit: "b".repeat(40),
};
const bytes = new TextEncoder().encode("abc");
const digest = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
const blob = "c".repeat(40);
const entry = `100644 blob ${blob}\tmac-services.json\0`;
const bootstrap = `initial ${infra}\n`;

function input(changes: Partial<MacCandidate> = {}): MacCandidate {
  return {
    infraCommit: infra,
    platform: build.platform,
    bun: build.bun,
    history: bootstrap,
    ...changes,
  };
}

function source(
  text: string,
  options: { entry?: string; signature?: boolean; type?: string; size?: string } = {}
): MacGit {
  return (command, ...args) => {
    if (command === "cat-file" && args[0] === "-t" && args[1] === infra) {
      return options.type ?? "commit\n";
    }
    if (command === "verify-commit" && args[0] === infra) {
      if (options.signature === false) throw new Error("Signature not trusted");
      return "";
    }
    if (command === "ls-tree" && args.includes(infra) && args.includes("mac-services.json")) {
      return options.entry ?? entry;
    }
    if (command === "cat-file" && args[1] === blob) {
      if (args[0] === "-s") return options.size ?? `${text.length}\n`;
      if (args[0] === "blob") return text;
    }
    throw new Error("Unexpected Git object request");
  };
}

describe("Mac signer trust directory", () => {
  const path = "/opt/services/policy";
  const uid = 501;

  test("checks the entire protected path from the root before using the directory", () => {
    const seen: string[] = [];
    requireProtectedMacDirectory(path, uid, (current) => {
      seen.push(current);
      return { uid: current === path ? uid : 0, mode: 0o755, isDirectory: () => true };
    });
    expect(seen).toEqual(["/", "/opt", "/opt/services", path]);
  });

  test("rejects a replaceable parent before reading any descendant", () => {
    // A protected leaf alone can still be swapped through an unprotected ancestor.
    for (const unsafe of [
      { uid, mode: 0o770, isDirectory: () => true },
      { uid, mode: 0o707, isDirectory: () => true },
      { uid: uid + 1, mode: 0o700, isDirectory: () => true },
      { uid, mode: 0o700, isDirectory: () => false },
    ]) {
      const seen: string[] = [];
      expect(() =>
        requireProtectedMacDirectory(path, uid, (current) => {
          seen.push(current);
          return current === "/opt" ? unsafe : { uid, mode: 0o700, isDirectory: () => true };
        })
      ).toThrow("protected");
      expect(seen).toEqual(["/", "/opt"]);
    }
  });

  test("rejects ambiguous paths before consulting the filesystem", () => {
    for (const input of ["policy", "/opt/../policy", "/opt//policy", "/opt/./policy"]) {
      let reads = 0;
      expect(() =>
        requireProtectedMacDirectory(input, uid, () => {
          reads++;
          return { uid, mode: 0o700, isDirectory: () => true };
        })
      ).toThrow("absolute");
      expect(reads).toBe(0);
    }
  });
});

describe("Mac service pin", () => {
  test("produces one complete, byte-exact release selection", () => {
    const text = createMacPin(build, 8, bytes);
    expect(text).toBe(
      `{"format":1,"serial":8,"commit":"${build.commit}","version":"0.9.0-dev.2","platform":"darwin-arm64","bun":"1.4.2","bytes":3,"sha256":"${digest}"}\n`
    );
    expect(parseMacPin(text)).toEqual({ ...build, format: 1, serial: 8, bytes: 3, sha256: digest });
  });

  test("rejects duplicate fields, ignored data and alternative encodings", () => {
    const text = createMacPin(build, 8, bytes);
    for (const candidate of [
      "",
      "null",
      "[]",
      "{",
      text.trim(),
      `${text}\n`,
      `\uFEFF${text}`,
      text.replace("{", '{"serial":2,'),
      text.replace("{", '{"unexpected":null,'),
      text.replace('"serial":8', '"serial":8.0'),
      text.replace('"serial":8', '"serial":8e0'),
      text.replace('"serial":8', '"serial":"8"'),
      text.replace('"format":1,', ""),
    ]) {
      expect(() => parseMacPin(candidate)).toThrow();
    }
  });

  test("requires a complete source, a precise build and an unambiguous serial and length", () => {
    const valid = parseMacPin(createMacPin(build, 8, bytes));
    for (const patch of [
      { format: 2 },
      { bytes: -1 },
      { bytes: 0 },
      { bytes: 2.5 },
      { serial: 0 },
      { serial: 8.5 },
      { serial: Number.MAX_SAFE_INTEGER + 1 },
      { sha256: digest.toUpperCase() },
      { sha256: digest.slice(1) },
      { commit: "main" },
      { commit: build.commit.slice(1) },
      { version: "1.0" },
      { version: "1.0.0-.." },
      { bun: "1.0.0/evil" },
      { bun: ["1.0.0"] },
      { platform: "linux-arm64" },
    ]) {
      expect(() => parseMacPin(`${JSON.stringify({ ...valid, ...patch })}\n`)).toThrow();
    }
    expect(() => createMacPin(build, 0, bytes)).toThrow();
    expect(() => createMacPin(build, 1, new Uint8Array())).toThrow();
  });
});

describe("Mac archive admission", () => {
  const text = createMacPin(build, 8, bytes);

  test("accepts an explicitly trusted first commit and returns only the exact verified bytes", () => {
    const result = verifyMacCandidate(input(), source(text), (length) => {
      expect(length).toBe(3);
      return bytes;
    });
    expect(result).toEqual({ pin: parseMacPin(text), archive: bytes, decision: "initial" });
  });

  test("treats an identical selection in another signed revision as unchanged", () => {
    const result = verifyMacCandidate(input({ history: text }), source(text), () => bytes);
    expect(result.decision).toBe("unchanged");
  });

  test("a higher serial accepts a new build at the same version and an intentional return", () => {
    const updated = createMacPin({ ...build, commit: "d".repeat(40) }, 9, bytes);
    const next = verifyMacCandidate(input({ history: text }), source(updated), () => bytes);
    expect(next.decision).toBe("advance");
    const restored = verifyMacCandidate(
      input({ history: updated }),
      source(createMacPin(build, 10, bytes)),
      () => bytes
    );
    expect(restored.decision).toBe("advance");
    expect(restored.pin.commit).toBe(build.commit);
  });

  test("refuses old and equivocal selections even when a source or package version repeats", () => {
    for (const proposed of [
      createMacPin(build, 7, bytes),
      createMacPin({ ...build, version: "1.2.0" }, 8, bytes),
      createMacPin({ ...build, commit: blob }, 8, bytes),
      createMacPin(build, 8, new Uint8Array([3, 2, 1])),
    ]) {
      expect(() =>
        verifyMacCandidate(input({ history: text }), source(proposed), () => bytes)
      ).toThrow("serial");
    }
  });

  test("never infers trust or first use from missing, damaged or conflicting history", () => {
    for (const history of ["", "{}", "null", text.trim(), `initial ${blob}\n`, bootstrap + text]) {
      expect(() => verifyMacCandidate(input({ history }), source(text), () => bytes)).toThrow(
        "history"
      );
    }
  });

  test("a mismatch cannot reach the archive reader", () => {
    let reads = 0;
    const read = () => {
      reads++;
      return bytes;
    };
    for (const changes of [
      { platform: "darwin-x64" },
      { bun: "1.4.3" },
      { infraCommit: "main" },
      { infraCommit: infra.slice(1) },
      { history: "" },
    ]) {
      expect(() => verifyMacCandidate(input(changes), source(text), read)).toThrow();
    }
    for (const options of [
      { signature: false },
      { type: "tag\n" },
      { entry: "" },
      { entry: entry.replace("100644", "120000") },
      { entry: entry.replace("100644", "100755") },
      { entry: entry + entry },
      { entry: entry.replace("blob", "tree") },
      { entry: entry.replace("mac-services", "other") },
      { size: "9999999\n" },
      { size: "5\n" },
    ]) {
      expect(() => verifyMacCandidate(input(), source(text, options), read)).toThrow();
    }
    expect(reads).toBe(0);
  });

  test("untrusted revisions and unsuccessful authentication stop before any blob read", () => {
    const calls: string[] = [];
    const git: MacGit = (command) => {
      calls.push(command);
      if (command === "cat-file") return "commit\n";
      throw new Error("No trusted signature");
    };
    expect(() => verifyMacCandidate(input({ infraCommit: "HEAD" }), git, () => bytes)).toThrow(
      "commit"
    );
    expect(calls).toEqual([]);
    expect(() => verifyMacCandidate(input(), git, () => bytes)).toThrow("signature");
    expect(calls).toEqual(["cat-file", "verify-commit"]);
  });

  test("checks size and digest again even on an unchanged pin", () => {
    for (const archive of [bytes.slice(1), Uint8Array.of(97, 98, 0)]) {
      expect(() =>
        verifyMacCandidate(input({ history: text }), source(text), () => archive)
      ).toThrow("archive");
    }
  });
});
