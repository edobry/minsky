import { describe, expect, test } from "bun:test";
import { preflightLine, publishChecked } from "./pr-publication-check";

const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const args = {
  owner: "example",
  repo: "repo",
  head: "task/a",
  base: "main",
  title: "Title",
  body: "## Summary\nResult",
  draft: false,
};
const line = preflightLine(args, headSha, baseSha);
const checked = { ...args, body: `${line}\n${args.body}` };

describe("last check before GitHub PR creation", () => {
  test("both references match and only the original text is published", async () => {
    const refs: string[] = [];
    const result = await publishChecked(
      checked,
      async (branch) => {
        refs.push(branch);
        return branch === args.base ? baseSha : headSha;
      },
      async (input) => input
    );
    expect(result).toEqual(args);
    expect(refs.sort()).toEqual(["main", "task/a"]);
  });
  test("an update or a different submission stops before publication", async () => {
    let writes = 0;
    for (const [change, head, base] of [
      [{}, "c".repeat(40), baseSha],
      [{}, headSha, "d".repeat(40)],
      [{}, "", baseSha],
      [{ repo: "other" }, headSha, baseSha],
      [{ head: "other" }, headSha, baseSha],
      [{ base: "other" }, headSha, baseSha],
      [{ title: "Changed" }, headSha, baseSha],
      [{ body: `${checked.body}!` }, headSha, baseSha],
      [{ body: `${line}\n${checked.body}` }, headSha, baseSha],
      [{ body: `text\n${checked.body}` }, headSha, baseSha],
    ] as const) {
      await expect(
        publishChecked(
          { ...checked, ...change },
          async (ref) => (ref === args.base ? base : head),
          async () => ++writes
        )
      ).rejects.toThrow();
    }
    await expect(
      publishChecked(
        checked,
        async () => {
          throw new Error("No ref");
        },
        async () => ++writes
      )
    ).rejects.toThrow();
    expect(writes).toBe(0);
  });
  test("legacy descriptions require no preflight fields or lookups", async () => {
    const ordinary = { ...args, body: "A plain description" };
    const result = await publishChecked(
      ordinary,
      async () => {
        throw new Error("Unexpected lookup");
      },
      async (a) => a
    );
    expect(result).toEqual(ordinary);
  });
});
