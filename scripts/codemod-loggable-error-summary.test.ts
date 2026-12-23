import { describe, expect, test } from "bun:test";
import { hasHelperImport, insertNewImport } from "./codemod-loggable-error-summary";

const SPEC = "@minsky/domain/errors/index";
const SHEBANG = "#!/usr/bin/env bun";
const LINE = `import { getLoggableErrorSummary } from "${SPEC}";`;

describe("insertNewImport with no existing imports", () => {
  test("keeps a shebang on line 1 when the file has no blank line", () => {
    const src = `${SHEBANG}\nconsole.log(1);\n`;
    const out = insertNewImport(src, SPEC);
    const lines = out.split("\n");
    expect(lines[0]).toBe(SHEBANG);
    expect(lines[1]).toBe(LINE);
    expect(lines[2]).toBe("console.log(1);");
  });

  test("keeps a shebang on line 1 when the file is only a shebang", () => {
    const out = insertNewImport(SHEBANG, SPEC);
    expect(out.split("\n")[0]).toBe(SHEBANG);
    expect(out).toContain(LINE);
  });

  test("inserts at the first blank line when there is one", () => {
    const src = `${SHEBANG}\n// header\n\nconsole.log(1);\n`;
    const out = insertNewImport(src, SPEC);
    expect(out.startsWith(`${SHEBANG}\n// header\n\n`)).toBe(true);
    expect(out.indexOf(LINE)).toBeLessThan(out.indexOf("console.log"));
  });

  test("puts the import at the top of a file with no shebang and no blank line", () => {
    expect(insertNewImport("console.log(1);", SPEC)).toBe(`${LINE}\nconsole.log(1);`);
  });
});

describe("hasHelperImport", () => {
  test("false when the name appears only in a comment", () => {
    const src = `import { x } from "./x";\n// switch to getLoggableErrorSummary later\n`;
    expect(hasHelperImport(src)).toBe(false);
  });

  test("true when a value import binds the helper", () => {
    expect(hasHelperImport(`import { a, getLoggableErrorSummary } from "${SPEC}";\n`)).toBe(true);
  });

  test("false when only a type import mentions it", () => {
    expect(hasHelperImport(`import type { getLoggableErrorSummary } from "${SPEC}";\n`)).toBe(
      false
    );
  });
});
