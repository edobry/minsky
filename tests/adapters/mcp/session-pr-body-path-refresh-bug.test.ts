import { describe, expect, test } from "bun:test";
import { FakeGitService } from "@minsky/domain/git/fake-git-service";
import { SessionPRParametersSchema } from "@minsky/domain/schemas/session-schemas";
import { FakeSessionProvider } from "@minsky/domain/session/fake-session-provider";
import { resolvePrDescription, sessionPrImpl } from "@minsky/domain/session/session-pr-operations";
import { createMockFilesystem } from "../../../src/utils/test-utils/mocking";

const bodyPath = "/tmp/test-pr-body.md";
const fileBody = "## New PR Body\n\nThis content should be used instead of existing body.";
const directBody = "## Direct Body\n\nProvided via --body parameter.";
const title = "Existing title";
const oldBody = "This existing body should be reused";

function sources(body = oldBody) {
  const mockFilesystem = createMockFilesystem({ [bodyPath]: fileBody });
  return {
    readBodyFile: async (path: string) => {
      const content = mockFilesystem.readFile(path);
      if (typeof content !== "string") throw new Error("Expected a text file");
      return content;
    },
    loadExisting: async () => ({ title, body }),
  };
}

// These refresh examples cover the description resolver. The public create
// operation validates its required fields before it reaches that resolver.
describe("PR description resolution", () => {
  test("retains the file body when retrieving a title from a PR with an empty body", async () => {
    const description = await resolvePrDescription({ bodyPath }, sources(""));

    expect(description).toEqual({ title, body: fileBody });
    expect(description.body).not.toBe("");
  });

  test("retains a direct body while filling in the existing title", async () => {
    const description = await resolvePrDescription({ body: directBody }, sources());

    expect(description).toEqual({ title, body: directBody });
    expect(description.body).not.toBe(oldBody);
  });

  test("reuses the existing description when neither field is supplied", async () => {
    expect(await resolvePrDescription({}, sources())).toEqual({ title, body: oldBody });
  });

  test("reads the requested file without looking up a complete description", async () => {
    const lookups: string[] = [];
    const description = await resolvePrDescription(
      { title, bodyPath },
      {
        ...sources(),
        loadExisting: async () => {
          lookups.push("lookup");
          return null;
        },
      }
    );

    expect(description).toEqual({ title, body: fileBody });
    expect(lookups).toEqual([]);
  });

  test("reports the missing file even if an existing body is available", async () => {
    const request = resolvePrDescription({ bodyPath: "/tmp/missing-file.md" }, sources());

    await expect(request).rejects.toThrow(/ENOENT.*missing-file\.md/);
  });

  test("creation still requires a body or path before workspace resolution", async () => {
    const params = SessionPRParametersSchema.parse({ title });
    const deps = { gitService: new FakeGitService(), sessionDB: new FakeSessionProvider() };

    await expect(sessionPrImpl(params, deps)).rejects.toThrow("PR description is required");
  });
});
