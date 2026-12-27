/**
 * mt#6381: a name a provider reports for the account is shown only when it has a
 * name's shape and does not contain the key; otherwise a fixed sentence.
 */
import { describe, test, expect, afterEach } from "bun:test";
import { getCredentialProvider } from "./index";

const KEY = "made-up-marker-rye-loaf";

/** Names that must not be shown. */
const UNSHOWABLE: Array<[string, string]> = [
  ["contains the key", `ann-${KEY}`],
  ["is too long", "a".repeat(65)],
  ["holds an escape character", "ann\u001b[31m"],
  ["holds a line break", "ann\nbob"],
  ["holds a null character", "ann\u0000"],
];

/** For each provider: the answer that names the account, and the sentences. */
const PROVIDERS = [
  {
    id: "github",
    answer: (name: string) => ({ login: name }),
    fixed: "authenticated",
    shown: "authenticated as @ann-baker",
  },
  {
    id: "railway",
    answer: (name: string) => ({ data: { me: { name, email: name } } }),
    fixed: "railway:authenticated",
    shown: "railway:ann-baker",
  },
  {
    id: "telegram",
    answer: (name: string) => ({ ok: true, result: { username: name, first_name: name } }),
    fixed: "bot token accepted",
    shown: "telegram:@ann-baker",
  },
];

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe.each(PROVIDERS)("$id account name", ({ id, answer, fixed, shown }) => {
  async function detailFor(name: string): Promise<string | undefined> {
    globalThis.fetch = (async () => Response.json(answer(name))) as unknown as typeof fetch;
    const result = await getCredentialProvider(id)?.validate(KEY);
    expect(result?.ok).toBe(true);
    return result?.detail;
  }

  test("a name is shown", async () => {
    expect(await detailFor("ann-baker")).toBe(shown);
  });

  test.each(UNSHOWABLE)("a name that %s is replaced", async (_why, name) => {
    expect(await detailFor(name)).toBe(fixed);
  });
});
