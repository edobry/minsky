import { describe, expect, test } from "bun:test";
import { codexHookTrustNotice } from "./codex-hook-trust-notice";

const entry = (script: string, timeout = 5) => ({
  matcher: "Bash",
  hooks: [{ type: "command", command: `"/x/.codex/hooks/${script}.ts"`, timeout }],
});
const list = (...entries: object[]) => JSON.stringify({ hooks: { PreToolUse: entries } });

describe("codexHookTrustNotice", () => {
  test("says nothing when no entry changed", () => {
    expect(codexHookTrustNotice(list(entry("a")), list(entry("a")))).toBeNull();
  });

  test("names only the new entry when it is added at the end", () => {
    const notice = codexHookTrustNotice(list(entry("a")), list(entry("a"), entry("b")));
    expect(notice).toContain("1 entry");
    expect(notice).toContain("b");
    expect(notice).toContain("codex-hook-trust-status.ts");
    expect(notice).not.toContain("moved");
  });

  test("names every later entry when one is put in the middle, and says they only moved", () => {
    const notice = codexHookTrustNotice(
      list(entry("first"), entry("last")),
      list(entry("first"), entry("middle"), entry("last"))
    );
    expect(notice).toContain("2 entries");
    expect(notice).toContain("middle, last");
    expect(notice).toContain("1 only moved");
    expect(notice).not.toContain("first,");
  });

  test("an edited timeout counts as a change", () => {
    expect(codexHookTrustNotice(list(entry("a", 5)), list(entry("a", 30)))).toContain("1 entry");
  });

  test("with no earlier list, every entry is new", () => {
    expect(codexHookTrustNotice(null, list(entry("a"), entry("b")))).toContain("2 entries");
  });
});
