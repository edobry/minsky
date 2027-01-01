import { describe, it, expect } from "bun:test";
import { sessionStartParamsSchema } from "./session";

const TASK_ASSOCIATION_ERROR =
  "Task association is required. Please provide --task <id> or --description <text>";

describe("sessionStartParamsSchema", () => {
  it("refuses input with neither task nor description using the required-association message", () => {
    const emptyResult = sessionStartParamsSchema.safeParse({});
    expect(emptyResult.success).toBe(false);
    if (!emptyResult.success) {
      expect(emptyResult.error.issues.map((issue) => issue.message)).toEqual([
        TASK_ASSOCIATION_ERROR,
      ]);
    }

    const sessionIdOnlyResult = sessionStartParamsSchema.safeParse({ sessionId: "ws-1" });
    expect(sessionIdOnlyResult.success).toBe(false);
    if (!sessionIdOnlyResult.success) {
      expect(sessionIdOnlyResult.error.issues.map((issue) => issue.message)).toEqual([
        TASK_ASSOCIATION_ERROR,
      ]);
    }
  });

  it("accepts input with task alone", () => {
    const result = sessionStartParamsSchema.safeParse({ task: "mt#6186" });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.task).toBe("mt#6186");
      expect(result.data.description).toBeUndefined();
    }
  });

  it("accepts input with description alone", () => {
    const result = sessionStartParamsSchema.safeParse({ description: "Restore missing tests" });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.description).toBe("Restore missing tests");
      expect(result.data.task).toBeUndefined();
    }
  });
});
