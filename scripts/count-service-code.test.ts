import { describe, expect, test } from "bun:test";
import {
  countFile,
  isTestFile,
  languageOf,
  partOf,
  report,
  run,
  rustTestLines,
  type Sources,
} from "./count-service-code";

const lines = (...text: string[]) => `${text.join("\n")}\n`;

describe("what counts as a test file", () => {
  test.each([
    "deploy/minikube/backup.test.ts",
    "deploy/minikube/backup-rehearsal.ts",
    "deploy/minikube/reviewer-standin.ts",
    "cockpit-tray/scripts/smoke-status.sh",
    "cockpit-tray/scripts/verify-deeplink-hotstart.sh",
    "cockpit-tray/src-tauri/src/supervisor/port_ownership_tests.rs",
    "cockpit-tray/src-tauri/tests/startup.rs",
    "deploy/minikube/test_supervise.py",
    "deploy/minikube/recovery-smoke.py",
  ])("%s is test code", (path) => {
    expect(isTestFile(path)).toBe(true);
  });

  test.each([
    "deploy/minikube/backup.ts",
    "deploy/minikube/trial.ts",
    "deploy/minikube/verify-recovery.ts",
    "deploy/minikube/logins.sql",
    "cockpit-tray/scripts/install-local.sh",
    "cockpit-tray/src-tauri/src/supervisor.rs",
  ])("%s is production code", (path) => {
    expect(isTestFile(path)).toBe(false);
  });

  test("documents, configuration and secrets are not program files", () => {
    for (const path of ["README.md", "package.json", "Cargo.lock", "backup.Dockerfile", ".env"]) {
      expect(languageOf(`deploy/minikube/${path}`)).toBeUndefined();
    }
  });
});

describe("test lines inside a Rust file", () => {
  test("counts a test module to its closing brace, and only that", () => {
    const source = lines(
      "fn run() {}",
      "#[cfg(test)]",
      "mod tests {",
      '    const BODY: &str = r#"{ "a": "}" }"#;',
      "    // a stray } in a comment",
      "    fn brace<'a>(x: &'a str) -> char { '}' }",
      "}",
      "fn after() {}"
    );
    expect(rustTestLines(source)).toBe(6);
    expect(countFile("cockpit-tray/a.rs", source)).toMatchObject({ production: 2, test: 6 });
  });

  test("counts single test items and platform-limited ones", () => {
    const source = lines(
      "#[cfg(all(test, unix))]",
      "mod port_tests;",
      "struct S {",
      "    #[cfg(test)]",
      "    probe: u8,",
      "    real: u8,",
      "}",
      "#[cfg(test)]",
      "fn helper<A, B>() {",
      "}"
    );
    expect(rustTestLines(source)).toBe(7);
  });

  test("leaves code that is compiled outside tests alone", () => {
    const source = lines("#[cfg(not(test))]", "fn real() {}", '// #[cfg(test)] "in a comment"');
    expect(rustTestLines(source)).toBe(0);
  });

  test.each([
    "#[cfg(all(not(test), unix))]",
    "#[cfg(all(unix, not(test)))]",
    "#[cfg(all(not(any(test, windows)), unix))]",
  ])("%s is production code", (attribute) => {
    expect(rustTestLines(lines(attribute, "fn real() {", "}"))).toBe(0);
  });

  test("masks an escaped quote, so that the braces after it still match", () => {
    const source = lines(
      "#[cfg(test)]",
      "mod tests {",
      `    m!['\\''|'"'];`,
      "    fn a() {}",
      "}",
      'const AFTER: &str = "}";'
    );
    expect(rustTestLines(source)).toBe(5);
  });
});

describe("parts and report", () => {
  test("a file and its tests are one part", () => {
    const paths = [
      "deploy/minikube/backup.ts",
      "deploy/minikube/backup.test.ts",
      "deploy/minikube/test_supervise.py",
      "deploy/minikube/supervise.py",
    ];
    expect(paths.map((path) => partOf(path, paths))).toEqual([
      "deploy/minikube/backup",
      "deploy/minikube/backup",
      "deploy/minikube/supervise",
      "deploy/minikube/supervise",
    ]);
  });

  test.each([
    "deploy/minikube/install-moves.test.ts",
    "cockpit-tray/src-tauri/src/supervisor/port_ownership_tests.rs",
  ])("%s with no file beside it keeps its own name", (path) => {
    expect(partOf(path, [path, "deploy/minikube/install.ts"])).toBe(path);
  });

  test("production and tests are summed apart for each folder", () => {
    const files = [
      countFile("deploy/minikube/a.ts", lines("1", "2")),
      countFile("deploy/minikube/a.test.ts", lines("1", "2", "3")),
      countFile("cockpit-tray/b.rs", lines("1")),
    ];
    const text = report(files, "working files", true);
    expect(text).toMatch(/^deploy\/minikube\/ +2 +3$/m);
    expect(text).toMatch(/^cockpit-tray\/ +1 +0$/m);
    expect(text).toMatch(/^deploy\/minikube\/a +2 +3$/m);
    expect(text).toMatch(/^total +3 +3$/m);
  });
});

describe("the files a run reads", () => {
  const committed: Record<string, string> = {
    "deploy/minikube/a.ts": lines("1", "2"),
    "deploy/minikube/a.test.ts": lines("1"),
    "deploy/minikube/.env": lines("never opened"),
  };
  const working: Record<string, string> = {
    "/repo/deploy/minikube/a.ts": lines("1", "2", "3", "4"),
  };

  function fake() {
    const calls: string[] = [];
    const from: Sources = {
      git(_cwd, args) {
        calls.push(args.join(" "));
        if (args[1] === "--show-toplevel") return "/repo\n";
        if (args[0] === "rev-parse") return "abc123\n";
        if (args[0] === "show") return committed[args[1]?.replace("abc123:", "") ?? ""] ?? "";
        return `${Object.keys(committed).join("\0")}\0`;
      },
      async readFile(path) {
        calls.push(`read ${path}`);
        return working[path];
      },
    };
    return { calls, from };
  }

  test("--ref counts the commit and reads no working file", async () => {
    const { calls, from } = fake();
    const text = await run(["--ref", "main"], "/repo/scripts", from);
    expect(text).toContain("commit abc123");
    expect(text).toMatch(/^total +2 +1$/m);
    expect(calls).toContain("rev-parse --verify --end-of-options main^{commit}");
    expect(calls.filter((call) => call.startsWith("read "))).toEqual([]);
    expect(calls.join("\n")).not.toContain(".env");
  });

  test("without --ref it counts the working files, and a deleted one has no lines", async () => {
    const { calls, from } = fake();
    const text = await run([], "/repo/scripts", from);
    expect(text).toMatch(/^total +4 +0$/m);
    expect(calls.filter((call) => call.startsWith("show "))).toEqual([]);
    expect(calls.join("\n")).not.toContain(".env");
  });

  test("--ref with no commit is refused", async () => {
    await expect(run(["--ref"], "/repo/scripts", fake().from)).rejects.toThrow("usage:");
  });
});
