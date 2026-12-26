import { describe, expect, mock, test } from "bun:test";
import { FallbackTokenProvider } from "../auth/fallback-token-provider";
import { applyMergeAuthorshipLabel, LABEL_CO_AUTHORED } from "./authorship-labels";
import { AuthorshipTier } from "./types";

const owner = "example";
const repo = "project";
const target = { owner, repo, prNumber: 72, tier: AuthorshipTier.CO_AUTHORED };
const installation = "fixture-installation";

function labelClient() {
  const issues = {
    getLabel: mock(async () => ({})),
    createLabel: mock(async () => ({})),
    addLabels: mock(async () => ({})),
  };
  const createClient = mock((_credential: string) => ({ rest: { issues } }));
  return { createClient, issues };
}

describe("authorship label after merge", () => {
  test("applies the tier using the scoped App credential in an App-only installation", async () => {
    const provider = {
      getUserToken: mock(async () => ""),
      getServiceToken: mock(async (_scope?: string) => installation),
    };
    const { createClient, issues } = labelClient();

    await applyMergeAuthorshipLabel(target, provider, createClient);

    expect(provider.getServiceToken).toHaveBeenCalledWith(`${owner}/${repo}`);
    expect(provider.getUserToken).toHaveBeenCalledTimes(1);
    expect(createClient).toHaveBeenCalledWith(installation);
    expect(issues.addLabels).toHaveBeenCalledTimes(1);
    expect(issues.addLabels).toHaveBeenCalledWith({
      owner,
      repo,
      issue_number: target.prNumber,
      labels: [LABEL_CO_AUTHORED],
    });
  });

  for (const covered of [true, false]) {
    test(`keeps the personal credential when the App ${covered ? "covers" : "excludes"} the repo`, async () => {
      const personal = "fixture-user";
      const provider = {
        getUserToken: mock(async () => personal),
        getServiceToken: mock(async () => {
          if (!covered) throw new Error("repository excluded");
          return installation;
        }),
      };
      const { createClient, issues } = labelClient();
      await applyMergeAuthorshipLabel(target, provider, createClient);
      expect(provider.getServiceToken).not.toHaveBeenCalled();
      expect(createClient).toHaveBeenCalledWith(personal);
      expect(issues.addLabels).toHaveBeenCalledTimes(1);
      expect(issues.addLabels).toHaveBeenCalledWith({
        owner,
        repo,
        issue_number: target.prNumber,
        labels: [LABEL_CO_AUTHORED],
      });
    });
  }

  test("does not switch identities after a rejected label write", async () => {
    const { createClient, issues } = labelClient();
    const getServiceToken = mock(async () => installation);
    issues.addLabels.mockImplementationOnce(() => Promise.reject(new Error("write denied")));
    await applyMergeAuthorshipLabel(
      target,
      { getUserToken: async () => "personal", getServiceToken },
      createClient
    );
    expect(issues.addLabels).toHaveBeenCalledTimes(1);
    expect(getServiceToken).not.toHaveBeenCalled();
    expect(createClient).toHaveBeenCalledTimes(1);
  });

  test("uses the existing fallback provider in a user-only installation", async () => {
    const credential = "fixture-fallback";
    const { createClient, issues } = labelClient();
    await applyMergeAuthorshipLabel(target, new FallbackTokenProvider(credential), createClient);
    expect(createClient).toHaveBeenCalledWith(credential);
    expect(issues.addLabels).toHaveBeenCalledTimes(1);
  });

  test("skips the service call without a known tier", async () => {
    const getServiceToken = mock(async () => installation);
    const { createClient } = labelClient();
    await applyMergeAuthorshipLabel(
      { ...target, tier: undefined },
      { getServiceToken, getUserToken: async () => "" },
      createClient
    );
    expect(getServiceToken).not.toHaveBeenCalled();
    expect(createClient).not.toHaveBeenCalled();
  });

  test("skips the client when the fallback has no credential", async () => {
    const { createClient } = labelClient();
    await applyMergeAuthorshipLabel(target, new FallbackTokenProvider(""), createClient);
    expect(createClient).not.toHaveBeenCalled();
  });

  test("a failed installation lookup neither undoes a merge nor retries under the user", async () => {
    const { createClient } = labelClient();
    const provider = {
      getUserToken: mock(async () => ""),
      getServiceToken: mock(async () => {
        throw new Error("installation unavailable");
      }),
    };
    await applyMergeAuthorshipLabel(target, provider, createClient);
    expect(provider.getServiceToken).toHaveBeenCalledTimes(1);
    expect(provider.getUserToken).toHaveBeenCalledTimes(1);
    expect(createClient).not.toHaveBeenCalled();
  });
});
