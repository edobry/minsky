import { describe, test, expect } from "bun:test";
import { processFileContentWithLineRange } from "../../../src/adapters/mcp/session-workspace";

describe("session_read_file line range processing", () => {
  const filePath = "test.ts";
  const testContent = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n");

  describe("Basic line range functionality", () => {
    test("should read entire file when no range specified", () => {
      const result = processFileContentWithLineRange(testContent, {
        filePath,
      });

      expect(result.totalLines).toBe(20);
      expect(result.linesShown).toBe("1-20");
      expect(result.content).toBe(testContent);
      expect(result.summary).toBeUndefined();
    });

    test("should read specific line range", () => {
      const result = processFileContentWithLineRange(testContent, {
        startLine: 5,
        endLine: 10,
        filePath,
      });

      expect(result.totalLines).toBe(20);
      expect(result.linesShown).toBe("5-10");
      expect(result.content).toContain("line 5");
      expect(result.content).toContain("line 10");
      expect(result.content).not.toContain("line 4");
      expect(result.content).not.toContain("line 11");
    });

    test("returns only the requested line in a 20-line file", () => {
      const result = processFileContentWithLineRange(testContent, {
        startLine: 10,
        endLine: 10,
        filePath,
      });

      expect(result.totalLines).toBe(20);
      expect(result.content).toBe("line 10");
      expect(result.linesShown).toBe("10");
    });

    test("should handle should_read_entire_file flag", () => {
      const result = processFileContentWithLineRange(testContent, {
        startLine: 5,
        endLine: 10,
        shouldReadEntireFile: true,
        filePath,
      });

      expect(result.totalLines).toBe(20);
      expect(result.linesShown).toBe("1-20");
      expect(result.content).toBe(testContent);
    });
  });

  describe("Content summarization", () => {
    test("should provide summary for partial content", () => {
      const result = processFileContentWithLineRange(testContent, {
        startLine: 8,
        endLine: 12,
        filePath,
      });

      expect(result.totalLines).toBe(20);
      expect(result.summary).toContain("Lines 1-7: [Earlier content...]");
      expect(result.summary).toContain("Lines 13-20: [Later content...]");
    });

    test("should handle reading from beginning", () => {
      const result = processFileContentWithLineRange(testContent, {
        startLine: 1,
        endLine: 5,
        filePath,
      });

      expect(result.totalLines).toBe(20);
      expect(result.summary).toContain("Lines 6-20: [Later content...]");
      expect(result.summary).not.toContain("Earlier content");
    });

    test("should handle reading to end", () => {
      const result = processFileContentWithLineRange(testContent, {
        startLine: 16,
        endLine: 20,
        filePath,
      });

      expect(result.totalLines).toBe(20);
      expect(result.summary).toContain("Lines 1-15: [Earlier content...]");
      expect(result.summary).not.toContain("Later content");
    });
  });

  describe("Edge cases", () => {
    test("labels the empty file as line 1", () => {
      const result = processFileContentWithLineRange("", {
        filePath: "empty.ts",
      });

      expect(result.totalLines).toBe(1); // Empty string has 1 line
      expect(result.content).toBe("");
      expect(result.linesShown).toBe("1");
    });

    test("labels a one-line file as line 1", () => {
      const result = processFileContentWithLineRange("single line", {
        filePath: "single.ts",
      });

      expect(result.totalLines).toBe(1);
      expect(result.content).toBe("single line");
      expect(result.linesShown).toBe("1");
    });

    test("returns no content when the start is beyond the last line", () => {
      const result = processFileContentWithLineRange(testContent, {
        startLine: 25,
        endLine: 30,
        filePath,
      });

      expect(result.totalLines).toBe(20);
      expect(result.content).toBe("");
      expect(result.linesShown).toBe("25-20");
    });

    test("returns no content for a reversed range", () => {
      const result = processFileContentWithLineRange(testContent, {
        startLine: 10,
        endLine: 5,
        filePath,
      });

      expect(result.totalLines).toBe(20);
      expect(result.content).toBe("");
      expect(result.linesShown).toBe("10-5");
    });

    test("should handle negative line numbers", () => {
      const result = processFileContentWithLineRange(testContent, {
        startLine: -5,
        endLine: 3,
        filePath,
      });

      expect(result.totalLines).toBe(20);
      // Should clamp start to 1
      expect(result.linesShown).toBe("1-3");
      expect(result.content).toContain("line 1");
      expect(result.content).toContain("line 3");
    });
  });

  describe("Exact ranges across file sizes", () => {
    test("returns only the requested line in a 100-line file", () => {
      const largeContent = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join("\n");

      const result = processFileContentWithLineRange(largeContent, {
        startLine: 50,
        endLine: 50,
        filePath: "large.ts",
      });

      expect(result.totalLines).toBe(100);
      expect(result.content).toBe("line 50");
      expect(result.linesShown).toBe("50");
    });

    test("should not expand context for larger ranges", () => {
      const result = processFileContentWithLineRange(testContent, {
        startLine: 5,
        endLine: 15,
        filePath,
      });

      expect(result.totalLines).toBe(20);
      expect(result.linesShown).toBe("5-15");
      expect(result.content).toContain("line 5");
      expect(result.content).toContain("line 15");
      expect(result.content).not.toContain("line 4");
      expect(result.content).not.toContain("line 16");
    });

    test("should not expand context in small files", () => {
      const smallContent = "line 1\nline 2\nline 3\nline 4\nline 5";

      const result = processFileContentWithLineRange(smallContent, {
        startLine: 3,
        endLine: 3,
        filePath: "small.ts",
      });

      expect(result.totalLines).toBe(5);
      expect(result.linesShown).toBe("3");
      expect(result.content).toBe("line 3");
    });
  });
});
