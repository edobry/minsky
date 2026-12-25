/**
 * `credentials.request` / `credentials.request-status` — schema-shape tests (mt#4030).
 *
 * This is Success Criterion 6 in executable form: "a grep over the request's own
 * persisted rows, its MCP tool inputs/results, and any ask payload it touches
 * shows no field capable of holding a credential value."
 *
 * A grep is a one-time check that rots the moment someone adds a parameter. These
 * assert the parameter sets EXACTLY, so adding a `token` field fails here rather
 * than shipping — which matters because a value passed to a tool sits in the
 * caller's tool-call input, i.e. the transcript.
 */
import { describe, test, expect } from "bun:test";
import { FakeAskRepository } from "@minsky/domain/ask/repository";
import {
  createCredentialRequestRegistration,
  createCredentialRequestStatusRegistration,
} from "./credential-request-command";

/**
 * Substrings that would indicate a value-bearing field.
 *
 * `provider`, `reason`, `requestId` and `parentTaskId` are all identifiers or
 * prose — none can carry a credential.
 */
const VALUE_BEARING = ["token", "secret", "password", "apikey", "credential", "value", "key"];

function paramNames(registration: { parameters: Record<string, unknown> }): string[] {
  return Object.keys(registration.parameters).sort();
}

describe("credentials.request — no field can carry a value", () => {
  const registration = createCredentialRequestRegistration();

  test("declares exactly the identifier-and-prose parameters, and nothing else", () => {
    expect(paramNames(registration)).toEqual(["json", "parentTaskId", "provider", "reason"]);
  });

  test("no parameter name is value-bearing", () => {
    for (const name of paramNames(registration)) {
      for (const needle of VALUE_BEARING) {
        expect(name.toLowerCase()).not.toContain(needle);
      }
    }
  });

  test("takes no token", () => {
    // The reason this command exists: the value never crosses the MCP boundary.
    expect(Object.keys(registration.parameters)).not.toContain("token");
  });
});

describe("credentials.request — a reason that holds a credential", () => {
  // Joined at run time so no key-shaped literal sits in the file.
  const MADE_UP_KEY = ["sk", "made-up-reason-key-0123456789"].join("-");

  async function file(reason: string) {
    const repo = new FakeAskRepository();
    const registration = createCredentialRequestRegistration(undefined, async () => repo);
    let refusal = "";
    await registration
      .execute({ provider: "morph", reason } as never, {} as never)
      .catch((error: Error) => void (refusal = error.message));
    return { repo, refusal };
  }

  test("is refused and nothing is stored", async () => {
    const { repo, refusal } = await file(`the current one is ${MADE_UP_KEY}, it stopped working`);

    expect(repo.all).toEqual([]);
    expect(refusal).toContain("Describe in words");
  });

  test("the refusal repeats no part of the reason", async () => {
    const { refusal } = await file(`zebra ${MADE_UP_KEY} walrus`);

    expect(refusal).not.toBe("");
    for (const part of ["zebra", "walrus", "made-up-reason-key", "0123456789"]) {
      expect(refusal).not.toContain(part);
    }
  });

  test("a plain reason is stored unchanged", async () => {
    const reason = "The current key stopped working and the edit step needs a new one.";

    const { repo, refusal } = await file(reason);

    expect(refusal).toBe("");
    expect(repo.all.length).toBe(1);
    expect(repo.all[0]?.question).toContain(reason);
  });
});

describe("credentials.request-status — the observable is a status, not a value", () => {
  const registration = createCredentialRequestStatusRegistration();

  test("declares only the request id", () => {
    expect(paramNames(registration)).toEqual(["json", "requestId"]);
  });

  test("no parameter name is value-bearing", () => {
    for (const name of paramNames(registration)) {
      for (const needle of VALUE_BEARING) {
        expect(name.toLowerCase()).not.toContain(needle);
      }
    }
  });

  test("its description promises what the schema enforces", () => {
    expect(registration.description).toContain("Never returns the credential");
  });
});
