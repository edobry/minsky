import { describe, test, expect } from "bun:test";

import { countsAreEmpty, isClaudeAppChat, linkifyDelta, linkifyLine } from "./entity-linkify";
import {
  cachedLinkBases,
  folderLinkBases,
  unusedLinkBasesFiles,
  decideDisplay,
  LINK_BASES_MAX_AGE_MS,
  linkTargetFor,
  type LinkBasesCacheDeps,
} from "./linkify-message-display";
import { parseMinskyUri } from "../../src/cockpit/web/lib/entity-codec";

/** Convenience: run a single complete line through the delta transform. */
function line(text: string, inFence = false): string {
  return linkifyDelta(`${text}\n`, { inFence }).text.replace(/\n$/, "");
}

describe("linkifyDelta — what it rewrites", () => {
  test("links a bare task ref", () => {
    expect(line("see mt#2565 for detail")).toBe(
      "see [mt#2565](minsky://task/mt%232565) for detail"
    );
  });

  test("links EVERY occurrence, not just the first", () => {
    const out = line("mt#1 then mt#2 then mt#1 again");
    expect(out).toBe(
      "[mt#1](minsky://task/mt%231) then [mt#2](minsky://task/mt%232) then [mt#1](minsky://task/mt%231) again"
    );
  });

  test("links a PR ref to the changeset type", () => {
    expect(line("landed in PR #2749")).toBe("landed in [PR #2749](minsky://changeset/2749)");
  });

  test("leaves a bare #N alone — it carries no entity id", () => {
    expect(line("issue #2749 is unrelated")).toBe("issue #2749 is unrelated");
  });

  test("every emitted URI round-trips through parseMinskyUri", () => {
    const out = line("mt#2565 and PR #2749");
    const targets = [...out.matchAll(/\]\((minsky:\/\/[^)]+)\)/g)].map((m) => m[1] as string);
    expect(targets).toHaveLength(2);
    expect(parseMinskyUri(targets[0] as string)).toEqual({ type: "task", id: "mt#2565" });
    expect(parseMinskyUri(targets[1] as string)).toEqual({ type: "changeset", id: "2749" });
  });
});

describe("linkifyDelta — what it must not touch", () => {
  test("an already-linked ref is not double-linked", () => {
    const already = "see [mt#2565](minsky://task/mt%232565) for detail";
    expect(line(already)).toBe(already);
  });

  test("a ref inside an inline code span is left alone", () => {
    expect(line("the id `mt#2565` is a literal")).toBe("the id `mt#2565` is a literal");
  });

  test("a ref inside a blockquote is left alone", () => {
    expect(line("> quoting mt#2565 from the spec")).toBe("> quoting mt#2565 from the spec");
  });

  test("a reference-style link label is left alone", () => {
    const refLink = "see [mt#2565][spec] for detail";
    expect(line(refLink)).toBe(refLink);
  });

  test("a reference-style link definition is left alone", () => {
    const definition = "[mt#2565]: https://example.test/spec";
    expect(line(definition)).toBe(definition);
  });

  test("an image's alt text and target are left alone", () => {
    const image = "![mt#2565 diagram](https://example.test/mt#2565.png)";
    expect(line(image)).toBe(image);
  });

  test("a ref inside a bare URL is left alone", () => {
    const url = "https://example.test/mt#2565";
    expect(line(url)).toBe(url);
  });

  test("a ref inside a fence opened and closed in the same delta is left alone", () => {
    const delta = "```\nmt#2565\n```\nand mt#2566 outside\n";
    expect(linkifyDelta(delta, { inFence: false }).text).toBe(
      "```\nmt#2565\n```\nand [mt#2566](minsky://task/mt%232566) outside\n"
    );
  });

  test("prose after a fence closes is linkified again", () => {
    const { text, state } = linkifyDelta("```\nmt#1\n```\nmt#2\n", { inFence: false });
    expect(state.inFence).toBe(false);
    expect(text).toContain("[mt#2](minsky://task/mt%232)");
    expect(text).toContain("\nmt#1\n");
  });
});

describe("linkifyDelta — the cross-delta fence case", () => {
  test("carries the open-fence flag out of a delta that opens a fence", () => {
    const { state } = linkifyDelta("here is the spec:\n```md\n", { inFence: false });
    expect(state.inFence).toBe(true);
  });

  test("a ref inside a fence that opened in an EARLIER delta is left alone", () => {
    const { text } = linkifyDelta("quoted mt#2565 inside the fence\n", { inFence: true });
    expect(text).toBe("quoted mt#2565 inside the fence\n");
  });

  test("the closing fence clears the flag and later prose links again", () => {
    const first = linkifyDelta("mt#1 still fenced\n```\n", { inFence: true });
    expect(first.text).toBe("mt#1 still fenced\n```\n");
    expect(first.state.inFence).toBe(false);
    const second = linkifyDelta("mt#2 is prose\n", first.state);
    expect(second.text).toBe("[mt#2](minsky://task/mt%232) is prose\n");
  });
});

describe("linkifyDelta — partial trailing lines", () => {
  test("a trailing fragment is left alone mid-stream", () => {
    const { text } = linkifyDelta("done mt#1\nstill writing mt#2", { inFence: false });
    expect(text).toBe("done [mt#1](minsky://task/mt%231)\nstill writing mt#2");
  });

  test("a trailing fragment IS rewritten on the final flush", () => {
    const { text } = linkifyDelta("last line mt#2", { inFence: false }, { final: true });
    expect(text).toBe("last line [mt#2](minsky://task/mt%232)");
  });
});

describe("linkifyLine", () => {
  test("rewrites around, but never inside, a protected span", () => {
    expect(linkifyLine("mt#1 `mt#2` mt#3")).toBe(
      "[mt#1](minsky://task/mt%231) `mt#2` [mt#3](minsky://task/mt%233)"
    );
  });
});

describe("decideDisplay", () => {
  const base = {
    session_id: "s",
    cwd: "/tmp",
    hook_event_name: "MessageDisplay",
    message_id: "m1",
    index: 0,
  };

  test("emits nothing when the delta contains no rewritable ref", () => {
    const { display } = decideDisplay({ ...base, delta: "nothing to link here\n" }, null);
    expect(display).toBeNull();
  });

  test("emits the rewritten delta and carries the fence state forward", () => {
    const { display, nextState } = decideDisplay({ ...base, delta: "mt#5\n```\n" }, null);
    expect(display).toBe("[mt#5](minsky://task/mt%235)\n```\n");
    // mt#4145 added the running tally to this record; assert the display-relevant
    // fields rather than the whole shape, so a future bookkeeping field does not
    // break a test about fence carrying.
    expect(nextState?.messageId).toBe("m1");
    expect(nextState?.inFence).toBe(true);
  });

  test("consumes carried state belonging to the same message", () => {
    const { display } = decideDisplay(
      { ...base, index: 1, delta: "mt#5 fenced\n" },
      { messageId: "m1", inFence: true }
    );
    expect(display).toBeNull();
  });

  test("ignores carried state from a DIFFERENT message", () => {
    const { display } = decideDisplay(
      { ...base, message_id: "m2", delta: "mt#5 is prose\n" },
      { messageId: "m1", inFence: true }
    );
    expect(display).toBe("[mt#5](minsky://task/mt%235) is prose\n");
  });

  test("clears the carried state on the final flush", () => {
    const { nextState } = decideDisplay(
      { ...base, delta: "", final: true },
      {
        messageId: "m1",
        inFence: true,
      }
    );
    expect(nextState).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Short-id resolution (mt#3914)
// ---------------------------------------------------------------------------

const ASK_UUID = "b3a3da5f-1a2b-4c3d-8e9f-0a1b2c3d4e5f";
const MEM_UUID = "1aa78e4a-5148-461c-b3a0-e7bba039d704";
const WS_UUID = "525dae4d-fd35-48fb-ad5a-d899865a9cb5";

const MAP = {
  ask: { "6891": ASK_UUID },
  memory: { "623": MEM_UUID },
  session: { "12": WS_UUID },
};

/** The one line used by both the resolution test and its negative control. */
const ASK_LINE = "see ask#6891 for the decision";

/** Convenience: one complete line through the transform WITH a map. */
function mapped(text: string, shortIdMap: Record<string, Record<string, string>> = MAP): string {
  return linkifyDelta(`${text}\n`, { inFence: false }, { shortIdMap }).text.replace(/\n$/, "");
}

describe("linkifyDelta — short-id resolution", () => {
  test("links a mapped ask ref to its UUID", () => {
    expect(mapped(ASK_LINE)).toBe(`see [ask#6891](minsky://ask/${ASK_UUID}) for the decision`);
  });

  test("maps mem# to the memory type and ws# to the session type", () => {
    expect(mapped("mem#623 and ws#12")).toBe(
      `[mem#623](minsky://memory/${MEM_UUID}) and [ws#12](minsky://session/${WS_UUID})`
    );
  });

  test("leaves an UNMAPPED short id bare", () => {
    expect(mapped("mem#999 is not in the map")).toBe("mem#999 is not in the map");
  });

  test("NEGATIVE CONTROL: the same ref stays bare against an empty map", () => {
    // The control for the resolution path: with no entries, the assertion above
    // (a rendered link) is unreachable — so a passing link test cannot be
    // passing for an unrelated reason.
    expect(mapped(ASK_LINE, {})).toBe(ASK_LINE);
  });

  test("leaves every short id bare when no map is supplied at all", () => {
    expect(line("ask#6891 and mem#623 and ws#12")).toBe("ask#6891 and mem#623 and ws#12");
  });

  test("never emits the short id itself as the target", () => {
    const out = mapped("ask#6891 and mem#999");
    expect(out).not.toContain("minsky://ask/ask%236891");
    expect(out).not.toContain("minsky://memory/mem%23999");
  });

  test("emitted target round-trips through parseMinskyUri", () => {
    const out = mapped("ask#6891");
    const uri = out.slice(out.indexOf("(") + 1, out.lastIndexOf(")"));
    expect(parseMinskyUri(uri)).toEqual({ type: "ask", id: ASK_UUID });
  });

  test("still links task refs on the same line", () => {
    expect(mapped("mt#3914 tracks ask#6891")).toBe(
      `[mt#3914](minsky://task/mt%233914) tracks [ask#6891](minsky://ask/${ASK_UUID})`
    );
  });

  test("respects fenced code blocks", () => {
    const out = linkifyDelta("ask#6891\n", { inFence: true }, { shortIdMap: MAP }).text;
    expect(out).toBe("ask#6891\n");
  });

  test("respects inline code spans and existing links", () => {
    expect(mapped("`ask#6891` stays")).toBe("`ask#6891` stays");
    expect(mapped("[ask#6891](minsky://ask/other) stays")).toBe(
      "[ask#6891](minsky://ask/other) stays"
    );
  });

  test("skips an entry whose UUID is empty rather than emitting an empty target", () => {
    expect(mapped("ask#5", { ask: { "5": "" } })).toBe("ask#5");
  });
});

// ---------------------------------------------------------------------------
// Claude app chats get web links (mt#5964)
// ---------------------------------------------------------------------------

describe("link targets by surface (mt#5964)", () => {
  const ORIGIN = "https://node.tail0000.ts.net:9443";
  const APP = { CLAUDE_CODE_ENTRYPOINT: "claude-desktop" };
  const TERMINAL = { CLAUDE_CODE_ENTRYPOINT: "cli" };
  const TEXT = "mt#680, PR #12, ask#6891, mem#623 and ws#12\n";

  const show = async (
    delta: string,
    env: Record<string, string>,
    bases: { cockpitUrl?: string; bridgeUrl?: string } = { cockpitUrl: ORIGIN }
  ) => {
    const linkFor = await linkTargetFor(delta, env, async () => bases);
    return linkifyDelta(delta, { inFence: false }, { shortIdMap: MAP, linkFor }).text;
  };

  test("desktop: the web address the Minsky tools return", async () => {
    expect(await show(TEXT, APP)).toBe(
      `[mt#680](${ORIGIN}/tasks/mt%23680), [PR #12](${ORIGIN}/changeset/12), ` +
        `[ask#6891](${ORIGIN}/ask/${ASK_UUID}), [mem#623](${ORIGIN}/memory/${MEM_UUID}) ` +
        `and [ws#12](${ORIGIN}/agents/${WS_UUID})\n`
    );
  });

  test("desktop, bridge origin only: the bridge form", async () => {
    expect(await show("mt#680\n", APP, { bridgeUrl: "https://bridge.example.test" })).toBe(
      "[mt#680](https://bridge.example.test/r/task/mt%23680)\n"
    );
  });

  test("terminal: minsky:// as before, and no configuration is loaded", async () => {
    let loads = 0;
    const linkFor = await linkTargetFor(TEXT, TERMINAL, async () => {
      loads += 1;
      return { cockpitUrl: ORIGIN };
    });
    const out = linkifyDelta(TEXT, { inFence: false }, { shortIdMap: MAP, linkFor }).text;
    expect(out).toContain("[mt#680](minsky://task/mt%23680)");
    expect(out).toContain(`[ask#6891](minsky://ask/${ASK_UUID})`);
    expect(out).not.toContain(ORIGIN);
    expect(loads).toBe(0);
  });

  test("desktop with no address configured: ids stay bare and are not counted", async () => {
    const linkFor = await linkTargetFor(TEXT, APP, async () => ({}));
    const result = linkifyDelta(TEXT, { inFence: false }, { shortIdMap: MAP, linkFor });
    expect(result.text).toBe(TEXT);
    expect(countsAreEmpty(result.counts)).toBe(true);
  });

  test("desktop: a short id missing from the map stays bare", async () => {
    expect(await show("ask#1\n", APP)).toBe("ask#1\n");
  });

  test("desktop: a delta with no id loads nothing", async () => {
    let loads = 0;
    await linkTargetFor("nothing to link\n", APP, async () => {
      loads += 1;
      return {};
    });
    expect(loads).toBe(0);
  });

  test("desktop: code, quotes and existing links are left alone", async () => {
    const delta = `\`mt#1\` [mt#2](${ORIGIN}/tasks/mt%232)\n> mt#3\n\`\`\`\nmt#4\n\`\`\`\n`;
    expect(await show(delta, APP)).toBe(delta);
  });

  test("decideDisplay writes the targets it is given", async () => {
    const linkFor = await linkTargetFor("mt#5\n", APP, async () => ({ cockpitUrl: ORIGIN }));
    const { display } = decideDisplay(
      { session_id: "s", cwd: "/tmp", hook_event_name: "MessageDisplay", delta: "mt#5\n" },
      null,
      undefined,
      undefined,
      linkFor
    );
    expect(display).toBe(`[mt#5](${ORIGIN}/tasks/mt%235)\n`);
  });

  // mt#6881: a Grok Build Agents Window chat drops minsky:// the same way.
  // MOLTEN_GLASS_* is the hook signal; CURSOR_* alone is not.
  const GROK = { MOLTEN_GLASS_APP_VERSION: "3.36.17" };
  const CURSOR_ONLY = { CURSOR_TRACE_ID: "abc" };

  test("Grok Build Agents Window env writes the web address, with CLAUDE_CODE_ENTRYPOINT unset", async () => {
    expect(await show("mt#680\n", GROK)).toBe(`[mt#680](${ORIGIN}/tasks/mt%23680)\n`);
  });

  // mt#6920: Antigravity chats render minsky:// as inert non-clickable chips.
  const ANTIGRAVITY = { ANTIGRAVITY_AGENT: "1" };

  test("Antigravity env writes the web address, with CLAUDE_CODE_ENTRYPOINT unset", async () => {
    expect(await show("mt#6920\n", ANTIGRAVITY)).toBe(`[mt#6920](${ORIGIN}/tasks/mt%236920)\n`);
  });

  test("CURSOR_* alone keeps minsky:// and loads no configuration", async () => {
    let loads = 0;
    const linkFor = await linkTargetFor("mt#680\n", CURSOR_ONLY, async () => {
      loads += 1;
      return { cockpitUrl: ORIGIN };
    });
    const out = linkifyDelta("mt#680\n", { inFence: false }, { linkFor }).text;
    expect(out).toBe("[mt#680](minsky://task/mt%23680)\n");
    expect(loads).toBe(0);
  });
});

describe("isClaudeAppChat surface detection (mt#6881)", () => {
  test("a Claude app chat is still detected from CLAUDE_CODE_ENTRYPOINT", () => {
    expect(isClaudeAppChat({ CLAUDE_CODE_ENTRYPOINT: "claude-desktop" })).toBe(true);
  });

  test("a MOLTEN_GLASS_* env is treated like a Claude app chat", () => {
    expect(isClaudeAppChat({ MOLTEN_GLASS_APP_VERSION: "3.36.17" })).toBe(true);
  });

  test("a set empty MOLTEN_GLASS_* env is still that surface", () => {
    expect(isClaudeAppChat({ MOLTEN_GLASS_APP_VERSION: "" })).toBe(true);
  });

  test("an ANTIGRAVITY_* env is treated like a Claude app chat (mt#6920)", () => {
    expect(isClaudeAppChat({ ANTIGRAVITY_AGENT: "1" })).toBe(true);
  });

  test("a set empty ANTIGRAVITY_* env is still that surface (mt#6920)", () => {
    expect(isClaudeAppChat({ ANTIGRAVITY_AGENT: "" })).toBe(true);
  });

  test("MINSKY_ANTIGRAVITY_PLAN alone is not that surface (mt#6920)", () => {
    expect(isClaudeAppChat({ MINSKY_ANTIGRAVITY_PLAN: "pro" })).toBe(false);
  });

  test("CURSOR_* alone is not that surface", () => {
    expect(isClaudeAppChat({ CURSOR_TRACE_ID: "abc" })).toBe(false);
  });

  test("a terminal entrypoint keeps minsky://", () => {
    expect(isClaudeAppChat({ CLAUDE_CODE_ENTRYPOINT: "cli" })).toBe(false);
  });
});

describe("cachedLinkBases (mt#5964)", () => {
  const BASES = { cockpitUrl: "https://node.tail0000.ts.net:9443" };
  const NOW = 1_000_000_000;

  const deps = (stored: string | null, load: LinkBasesCacheDeps["load"]) => {
    const written: string[] = [];
    const value: LinkBasesCacheDeps = {
      read: () => stored,
      write: (next) => written.push(next),
      load,
      nowMs: NOW,
    };
    return { value, written };
  };
  const record = (age: number) => JSON.stringify({ refreshedAt: NOW - age, bases: BASES });
  const neverLoads = async (): Promise<never> => {
    throw new Error("loaded although the cache is fresh");
  };

  test("a fresh record is used without loading", async () => {
    const { value, written } = deps(record(1000), neverLoads);
    expect(await cachedLinkBases(value)).toEqual(BASES);
    expect(written).toEqual([]);
  });

  test.each([
    ["absent", null],
    ["expired", record(LINK_BASES_MAX_AGE_MS + 1)],
    ["from the future", record(-LINK_BASES_MAX_AGE_MS)],
    ["unreadable", "{"],
  ])("a record that is %s is loaded again and stored", async (_name, stored) => {
    const { value, written } = deps(stored, async () => BASES);
    expect(await cachedLinkBases(value)).toEqual(BASES);
    expect(JSON.parse(written[0] ?? "")).toEqual({ refreshedAt: NOW, bases: BASES });
  });

  test("only what can carry a link is stored", async () => {
    const { value, written } = deps(null, async () => ({
      cockpitUrl: "https://user:secret@host.example.test",
    }));
    expect(await cachedLinkBases(value)).toEqual({});
    expect(written[0]).not.toContain("secret");
  });

  // The configuration, and so the address, depends on the folder a chat runs in (mt#6067).
  test("a chat in a folder without an address leaves the other folders' links alone", async () => {
    const files = new Map<string, string>();
    const store = {
      read: (file: string) => files.get(file) ?? null,
      write: (file: string, record: string) => void files.set(file, record),
    };
    const inWork = (load = neverLoads as LinkBasesCacheDeps["load"]) =>
      folderLinkBases("/work", load, store, NOW);
    const inOther = (load = neverLoads as LinkBasesCacheDeps["load"]) =>
      folderLinkBases("/other", load, store, NOW);

    expect(await inOther(async () => ({}))).toEqual({});
    expect(await inWork(async () => BASES)).toEqual(BASES);
    // Both read their own record from now on.
    expect(await inOther()).toEqual({});
    expect(await inWork()).toEqual(BASES);
    expect(files.size).toBe(2);
  });

  test("removes address records that nobody has written for a day, and nothing else", () => {
    const DAY = 24 * 60 * 60 * 1000;
    const files = [
      { name: "entity-link-bases-aaaa.json", mtimeMs: NOW - DAY - 1 },
      { name: "entity-link-bases-aaaa.json.123.tmp", mtimeMs: NOW - DAY - 1 },
      { name: "entity-link-bases.json", mtimeMs: NOW - DAY - 1 },
      { name: "entity-link-bases-bbbb.json", mtimeMs: NOW - DAY },
      { name: "short-id-map.json", mtimeMs: 0 },
    ];
    expect(unusedLinkBasesFiles(files, NOW)).toEqual(files.slice(0, 3).map((f) => f.name));
  });

  test("a failed load is stored as no address, so the next delta does not retry", async () => {
    const { value, written } = deps(null, async () => {
      throw new Error("config unreadable");
    });
    expect(await cachedLinkBases(value)).toEqual({});
    expect(written).toHaveLength(1);
  });
});
