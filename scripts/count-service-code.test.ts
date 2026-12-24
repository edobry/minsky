import { describe, expect, test } from "bun:test";
import {
  countFile,
  isTestFile,
  languageOf,
  partOf,
  report,
  rustTestLines,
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
});

describe("parts and report", () => {
  test("a file and its tests are one part", () => {
    expect(partOf("deploy/minikube/backup.test.ts")).toBe("deploy/minikube/backup");
    expect(partOf("deploy/minikube/backup.ts")).toBe("deploy/minikube/backup");
    expect(partOf("deploy/minikube/backup-rehearsal.ts")).toBe("deploy/minikube/backup-rehearsal");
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
