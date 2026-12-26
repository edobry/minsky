/**
 * Tests for the bounded local readers (mt#5510) over an in-memory filesystem port.
 *
 * Readers must locate the selected Codex session only under the sessions root,
 * ignore symlinks and partial lines, cap what they read, and keep exactly two
 * values from Claude Code's config.
 */
import { describe, expect, test } from "bun:test";
import { CapacitySourceError } from "./collector";
import {
  MAX_TAIL_BYTES,
  createClaudeConfigReader,
  createClaudeNoticeReader,
  createClaudePlanReader,
  createCodexSessionReader,
  latestRateLimitLine,
  parseRolloutName,
  recentRollouts,
  type DirEntry,
  type LocalFs,
  type ReadWindow,
} from "./local-sources";

const ROOT = "/mock/codex/sessions";
const SESSION_ID = "019b3a1c-0000-7000-8000-00000000abcd";
const FILE = `${ROOT}/2026/12/19/rollout-2026-12-19T10-00-00-${SESSION_ID}.jsonl`;
const CONFIG = "/mock/home/.claude.json";
const signal = new AbortController().signal;

const meta = JSON.stringify({ type: "session_meta", payload: { id: SESSION_ID } });
const rateLine = (used: number) =>
  JSON.stringify({
    type: "event_msg",
    payload: {
      type: "token_count",
      rate_limits: { limit_id: "codex", primary: { used_percent: used } },
    },
  });
const nullLimits = JSON.stringify({
  type: "event_msg",
  payload: { type: "token_count", rate_limits: null },
});

interface FakeTree {
  readonly dirs: Readonly<Record<string, readonly DirEntry[]>>;
  readonly files: Readonly<Record<string, string>>;
}

function fakeFs(tree: FakeTree): LocalFs & { readonly reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    readdir: async (path) => {
      const entries = tree.dirs[path];
      if (entries === undefined) throw new CapacitySourceError("unavailable");
      return entries;
    },
    read: async (path, window: ReadWindow) => {
      reads.push(path);
      const content = tree.files[path];
      if (content === undefined) throw new CapacitySourceError("unavailable");
      const bytes = new TextEncoder().encode(content);
      const coversFile = bytes.length <= window.maxBytes;
      const slice =
        window.from === "start"
          ? bytes.slice(0, window.maxBytes)
          : bytes.slice(Math.max(0, bytes.length - window.maxBytes));
      return { text: new TextDecoder().decode(slice), coversFile };
    },
  };
}

const dir = (name: string): DirEntry => ({ name, kind: "dir" });
const file = (name: string): DirEntry => ({ name, kind: "file" });

function sessionTree(content: string, extra: Partial<FakeTree["dirs"]> = {}): FakeTree {
  return {
    dirs: {
      [ROOT]: [dir("2025"), dir("2026"), dir("notes"), { name: "9999", kind: "other" }],
      [`${ROOT}/2026`]: [dir("12")],
      [`${ROOT}/2026/12`]: [dir("19"), dir("20")],
      [`${ROOT}/2026/12/20`]: [file("rollout-2026-12-20T01-00-00-other.jsonl")],
      [`${ROOT}/2026/12/19`]: [file(`rollout-2026-12-19T10-00-00-${SESSION_ID}.jsonl`)],
      [`${ROOT}/2025`]: [],
      ...extra,
    },
    files: { [FILE]: content },
  };
}

describe("createCodexSessionReader", () => {
  test("finds the selected session under the dated tree and reads its first line", async () => {
    const fs = fakeFs(sessionTree(`${meta}\n${rateLine(5)}\n`));
    const reader = createCodexSessionReader({ sessionsRoot: ROOT, fs });
    expect(await reader.readMetaLine(SESSION_ID, signal)).toBe(meta);
    expect(await reader.readLatestRateLimitLine(SESSION_ID, signal)).toBe(rateLine(5));
    expect(new Set(fs.reads)).toEqual(new Set([FILE]));
  });

  test("ignores a symlinked or non-file entry with the session's name", async () => {
    const tree = sessionTree(meta, {
      [`${ROOT}/2026/12/19`]: [{ name: `rollout-x-${SESSION_ID}.jsonl`, kind: "other" }],
    });
    const reader = createCodexSessionReader({ sessionsRoot: ROOT, fs: fakeFs(tree) });
    await expect(reader.readMetaLine(SESSION_ID, signal)).rejects.toMatchObject({
      code: "unavailable",
    });
  });

  test("a first line with no terminator is interrupted", async () => {
    const reader = createCodexSessionReader({ sessionsRoot: ROOT, fs: fakeFs(sessionTree(meta)) });
    await expect(reader.readMetaLine(SESSION_ID, signal)).rejects.toMatchObject({
      code: "interrupted",
    });
  });

  test("returns null when no rate-limit event exists", async () => {
    const fs = fakeFs(sessionTree(`${meta}\n${nullLimits}\n`));
    const reader = createCodexSessionReader({ sessionsRoot: ROOT, fs });
    expect(await reader.readLatestRateLimitLine(SESSION_ID, signal)).toBeNull();
  });
});

describe("latestRateLimitLine", () => {
  test("selects one specific observation for plan evidence without guessing from a later line", async () => {
    const at = 1_800_000_000_000;
    function line(timestamp: number, plan = "promax") {
      const event = JSON.parse(rateLine(4));
      event.timestamp = new Date(timestamp).toISOString();
      event.payload.rate_limits.plan_type = plan;
      return JSON.stringify(event);
    }
    const dated = line(at);
    const newer = line(at + 1000);
    const chunk = [meta, dated, newer, ""].join("\n");
    const reader = createCodexSessionReader({
      fs: fakeFs(sessionTree(chunk)),
      sessionsRoot: ROOT,
      rateLimitAt: at,
    });
    expect(await reader.readLatestRateLimitLine(SESSION_ID, signal)).toBe(dated);
    expect(latestRateLimitLine(chunk, true)).toBe(newer);
    expect(latestRateLimitLine(chunk, true, at + 1)).toBeNull();
    expect(latestRateLimitLine([dated, dated, ""].join("\n"), true, at)).toBeNull();
    expect(latestRateLimitLine([dated, line(at + 1, "plus"), ""].join("\n"), true, at)).toBeNull();
    expect(latestRateLimitLine([dated, ""].join("\n"), false, at)).toBeNull();
  });
  test("takes the last complete rate-limit line and skips a partial trailing write", () => {
    const chunk = `${rateLine(1)}\n${rateLine(2)}\n${nullLimits}\n${rateLine(3).slice(0, 30)}`;
    expect(latestRateLimitLine(chunk, true)).toBe(rateLine(2));
  });

  test("discards the first line of a tail window, which may be cut", () => {
    const chunk = `${rateLine(9).slice(20)}\n{"type":"other"}\n`;
    expect(latestRateLimitLine(chunk, false)).toBeNull();
    expect(latestRateLimitLine(`${rateLine(9)}\n`, true)).toBe(rateLine(9));
  });

  test("skips malformed and oversized lines", () => {
    const huge = `{"type":"event_msg","pad":"${"x".repeat(MAX_TAIL_BYTES)}"}`;
    expect(latestRateLimitLine(`${rateLine(4)}\n{not json\n${huge}\n`, true)).toBe(rateLine(4));
  });
});

describe("createClaudeConfigReader", () => {
  const config = (value: unknown) =>
    fakeFs({ dirs: {}, files: { [CONFIG]: JSON.stringify(value) } });

  test("keeps only the account id and the usage cache", async () => {
    const reader = createClaudeConfigReader({
      configPath: CONFIG,
      fs: config({
        oauthAccount: { accountUuid: "uuid-1", emailAddress: "a@example.invalid" },
        cachedUsageUtilization: { accountUuid: "uuid-1" },
        primaryApiKey: "never-kept",
        projects: { "/x": {} },
      }),
    });
    expect(await reader.read(signal)).toEqual({
      accountUuid: "uuid-1",
      usageCache: { accountUuid: "uuid-1" },
    });
  });

  test("reports a missing account as undefined rather than guessing", async () => {
    const reader = createClaudeConfigReader({ configPath: CONFIG, fs: config({}) });
    expect(await reader.read(signal)).toEqual({ accountUuid: undefined, usageCache: undefined });
  });

  test("refuses malformed and oversized config", async () => {
    const malformed = fakeFs({ dirs: {}, files: { [CONFIG]: '{"oauthAccount":' } });
    await expect(
      createClaudeConfigReader({ configPath: CONFIG, fs: malformed }).read(signal)
    ).rejects.toMatchObject({ code: "malformed" });
    const large = fakeFs({
      dirs: {},
      files: { [CONFIG]: JSON.stringify({ pad: "y".repeat(64) }) },
    });
    await expect(
      createClaudeConfigReader({ configPath: CONFIG, fs: large, maxBytes: 16 }).read(signal)
    ).rejects.toMatchObject({ code: "too-large" });
  });
});

describe("latestRateLimitLine — a suspect newest event is a failure, not a fallback", () => {
  const codeOf = (fn: () => unknown): unknown => {
    try {
      fn();
      return null;
    } catch (error) {
      return error instanceof CapacitySourceError ? error.code : error;
    }
  };

  test("an unfinished trailing rate-limit write is interrupted", () => {
    const chunk = `${rateLine(1)}\n${rateLine(2).slice(0, -5)}`;
    expect(codeOf(() => latestRateLimitLine(chunk, true))).toBe("interrupted");
  });

  test("a corrupt newer rate-limit line is malformed", () => {
    const corrupt = rateLine(2).replace('"limit_id"', "limit_id");
    expect(codeOf(() => latestRateLimitLine(`${rateLine(1)}\n${corrupt}\n`, true))).toBe(
      "malformed"
    );
    const wrongShape = JSON.stringify({
      type: "event_msg",
      payload: { type: "token_count", rate_limits: "garbage" },
    });
    expect(codeOf(() => latestRateLimitLine(`${rateLine(1)}\n${wrongShape}\n`, true))).toBe(
      "malformed"
    );
  });

  test("an oversized newer rate-limit line is too large", () => {
    const pad = "z".repeat(MAX_TAIL_BYTES);
    const huge = `{"type":"event_msg","pad":"${pad}","payload":{"rate_limits":{}}}`;
    expect(codeOf(() => latestRateLimitLine(`${rateLine(1)}\n${huge}\n`, true))).toBe("too-large");
  });

  test("takes a rate-limit line of exactly 256 KiB and refuses one character more", () => {
    const limit = 256 * 1024;
    const build = (pad: string) =>
      JSON.stringify({
        type: "event_msg",
        payload: { type: "token_count", rate_limits: {} },
        pad,
      });
    const lineOf = (length: number) => build("z".repeat(length - build("").length));
    const atLimit = lineOf(limit);

    expect(atLimit).toHaveLength(limit);
    expect(latestRateLimitLine(`${atLimit}\n`, true)).toBe(atLimit);
    expect(codeOf(() => latestRateLimitLine(`${lineOf(limit + 1)}\n`, true))).toBe("too-large");
  });

  test("text that merely mentions rate_limits inside a string is unrelated", () => {
    const transcript = JSON.stringify({ type: "response_item", text: '{"rate_limits": broken' });
    expect(latestRateLimitLine(`${rateLine(1)}\n${transcript}\n`, true)).toBe(rateLine(1));
  });

  test("the reader propagates the failure", async () => {
    const fs = fakeFs(sessionTree(`${meta}\n${rateLine(1)}\n${rateLine(2).slice(0, -5)}`));
    const reader = createCodexSessionReader({ sessionsRoot: ROOT, fs });
    await expect(reader.readLatestRateLimitLine(SESSION_ID, signal)).rejects.toMatchObject({
      code: "interrupted",
    });
  });
});

describe("createClaudeConfigReader — selective scan", () => {
  const raw = (text: string) => fakeFs({ dirs: {}, files: { [CONFIG]: text } });
  const read = (text: string) =>
    createClaudeConfigReader({ configPath: CONFIG, fs: raw(text) }).read(signal);

  test("skips credential values without decoding them", async () => {
    // Each skipped value carries an escape JSON.parse would reject, so a decode would throw.
    const text = [
      '{"primaryApiKey":"\\q-never-decoded",',
      '"oauthAccount":{"emailAddress":"\\u12zz","accountUuid":"uuid-1","token":{"a":["\\q"]}},',
      '"projects":{"/x":[1,2,{"k":null}]},"n":-1.5e3,"t":true,',
      '"cachedUsageUtilization":{"accountUuid":"uuid-1","limits":[]}}',
    ].join("");
    expect(await read(text)).toEqual({
      accountUuid: "uuid-1",
      usageCache: { accountUuid: "uuid-1", limits: [] },
    });
  });

  test("a non-string account id reads as absent", async () => {
    expect(await read('{"oauthAccount":{"accountUuid":7}}')).toEqual({
      accountUuid: undefined,
      usageCache: undefined,
    });
  });

  test("refuses duplicate target keys, unbalanced values and trailing content", async () => {
    const bad = [
      '{"oauthAccount":{"accountUuid":"a"},"oauthAccount":{"accountUuid":"b"}}',
      '{"oauthAccount":{"accountUuid":"a","accountUuid":"b"}}',
      '{"projects":{"x":[1,2}],"oauthAccount":{}}',
      '{"oauthAccount":{}} trailing',
      '{"cachedUsageUtilization":{"a":tru}}',
      '{"primaryApiKey":"unterminated}',
      "[]",
    ];
    for (const text of bad) {
      await expect(read(text)).rejects.toMatchObject({ code: "malformed" });
    }
  });
});

describe("createClaudeNoticeReader — separate bounded scan (mt#5799)", () => {
  const options = (text: string, maxBytes?: number) => ({
    configPath: CONFIG,
    fs: fakeFs({ dirs: {}, files: { [CONFIG]: text } }),
    ...(maxBytes === undefined ? {} : { maxBytes }),
  });
  const read = (text: string, maxBytes?: number) =>
    createClaudeNoticeReader(options(text, maxBytes)).read(signal);
  const file = (features: string, rest = "") =>
    `{${rest}"cachedGrowthBookFeatures":{${features}},"cachedGrowthBookFeaturesAt":1797955200000}`;
  const LIST = '"tengu_rate_limit_promo_notices":[{"bar":"seven_day","text":"2x usage"}]';
  const found = { cachedAt: 1797955200000, texts: ["2x usage"], dated: [] };

  test("skips credentials, other features and decoration without decoding them", async () => {
    // Each skipped value carries an escape JSON.parse would reject, so a decode would throw.
    const entry =
      '"code_name":{"from":"2026-12-21T19:00:00Z","to":"2027-01-04T00:00:00Z","label":"2x",' +
      '"notice":"2x usage","grantId":"\\q","header":{"light":["\\q"]}}';
    const text = file(
      `"flag":"\\q","other":{"k":"\\q"},${LIST},${entry}`,
      '"primaryApiKey":"\\q-never-decoded","oauthAccount":{"accountUuid":"\\u12zz"},'
    );
    expect(await read(text)).toEqual({
      ...found,
      dated: [
        {
          from: Date.parse("2026-12-21T19:00:00Z"),
          to: Date.parse("2027-01-04T00:00:00Z"),
          maxFactor: 2,
        },
      ],
    });
  });

  test("an empty notice list, or no cache at all, reads as null", async () => {
    expect(await read(file('"tengu_rate_limit_promo_notices":[]'))).toBeNull();
    expect(await read("{}")).toBeNull();
  });

  test("refuses duplicate, unbalanced and unreadable parts with a code and no source text", async () => {
    const bad = [
      file(`${LIST},${LIST}`),
      file(LIST).replace("{", `{"cachedGrowthBookFeatures":{},`),
      file('"tengu_rate_limit_promo_notices":[private}'),
      file('"tengu_rate_limit_promo_notices":[private]'),
      `${file(LIST)} trailing`,
      "[]",
    ];
    for (const text of bad) {
      await expect(read(text)).rejects.toMatchObject({ code: "malformed", message: "malformed" });
    }
  });

  test("a file over the size cap is refused, exactly like the usage reading", async () => {
    const text = file(LIST);
    expect(await read(text, text.length)).toEqual(found);
    await expect(read(text, text.length - 1)).rejects.toMatchObject({ code: "too-large" });
  });

  test("a missing file and an expired deadline are failures, not an empty notice", async () => {
    const missing = createClaudeNoticeReader({
      configPath: CONFIG,
      fs: fakeFs({ dirs: {}, files: {} }),
    });
    await expect(missing.read(signal)).rejects.toMatchObject({ code: "unavailable" });
    const late = createClaudeNoticeReader(options(file(LIST))).read(AbortSignal.abort());
    await expect(late).rejects.toMatchObject({ code: "unavailable" });
  });
});

const CONT_A = "019b3a1c-1111-7000-8000-00000000aaaa";
const CONT_B = "019b3a1c-2222-7000-8000-00000000bbbb";
const DAY19 = `${ROOT}/2026/12/19`;
const DAY21 = `${ROOT}/2026/12/21`;
const STAMP_0900 = "2026-12-21T09-00-00";
const ORIGINAL = `rollout-2026-12-19T10-00-00-${SESSION_ID}.jsonl`;
const resumed = (stamp: string, cont: string) => `rollout-${stamp}-${SESSION_ID}_${cont}.jsonl`;
const metaFor = (id: string) => JSON.stringify({ type: "session_meta", payload: { id } });

function resumedTree(
  days: Readonly<Record<string, readonly DirEntry[]>>,
  files: Readonly<Record<string, string>>
): FakeTree {
  const dates = Object.keys(days).sort();
  return {
    dirs: {
      [ROOT]: [dir("2026")],
      [`${ROOT}/2026`]: [dir("12")],
      [`${ROOT}/2026/12`]: dates.map((d) => dir(d.slice(-2))),
      ...days,
    },
    files,
  };
}

const SAMPLER_NOW = new Date(2026, 11, 21, 12).getTime();
const HOUR = 3_600_000;
const SAMPLER_ROOT = "/mock/sessions";
const day = (d: number) => `${SAMPLER_ROOT}/2026/12/${String(d).padStart(2, "0")}`;

interface SamplerEntry {
  readonly name: string;
  readonly isFile?: boolean;
  readonly ageHours: number;
}

/** Drains the real selection over an in-memory tree; returns every selected path. */
type SamplerDay = readonly SamplerEntry[] | "unreadable" | "linked";

async function sampled(
  tree: Readonly<Record<number, SamplerDay>>,
  maxEntries = 1000,
  maxSessions = 8,
  callsPerPage: number[] = []
): Promise<string[]> {
  let calls = 0;
  const mtimes = new Map<string, number>();
  const dirs = new Map<string, readonly SamplerEntry[]>();
  const linked = new Set<string>();
  const unreadable = new Set<string>();
  for (const [d, entries] of Object.entries(tree)) {
    const path = day(Number(d));
    if (entries === "linked") linked.add(path);
    else if (entries === "unreadable") unreadable.add(path);
    else dirs.set(path, entries);
    if (typeof entries === "string") continue;
    for (const e of entries) mtimes.set(`${path}/${e.name}`, SAMPLER_NOW - e.ageHours * HOUR);
  }
  const scan = recentRollouts({
    root: SAMPLER_ROOT,
    now: () => SAMPLER_NOW,
    windowMs: 24 * HOUR,
    days: 7,
    maxEntries,
    maxSessions,
    fs: {
      entryKind: async (path) => {
        if (linked.has(path)) return "other";
        const isDay = /\/2026\/12\/\d\d$/.test(path);
        return !isDay || dirs.has(path) || unreadable.has(path) ? "dir" : "missing";
      },
      opendir: async function* (path) {
        if (unreadable.has(path)) throw Object.assign(new Error("denied"), { code: "EACCES" });
        const entries = dirs.get(path);
        if (entries === undefined) throw Object.assign(new Error("gone"), { code: "ENOENT" });
        for (const e of entries) {
          calls++;
          yield { name: e.name, isFile: e.isFile ?? true };
        }
      },
      fileMtimeMs: async (path) => {
        calls++;
        const entry = [...dirs.entries()]
          .flatMap(([p, es]) => es.map((e) => ({ p, e })))
          .find(({ p, e }) => `${p}/${e.name}` === path);
        return entry && (entry.e.isFile ?? true) ? (mtimes.get(path) ?? null) : null;
      },
    },
  });
  const paths: string[] = [];
  for (let step = await scan.next(); ; step = await scan.next()) {
    callsPerPage.push(calls);
    calls = 0;
    paths.push(...step.value.map((r) => r.path));
    if (step.done) return paths;
  }
}

describe("createClaudePlanReader — the plan name and its age only (mt#5961)", () => {
  const read = (text: string, maxBytes?: number) =>
    createClaudePlanReader({
      configPath: CONFIG,
      fs: fakeFs({ dirs: {}, files: { [CONFIG]: text } }),
      ...(maxBytes === undefined ? {} : { maxBytes }),
    }).read(signal);
  const account = (fields: string) => `{"oauthAccount":{${fields}}}`;
  const ID = '"accountUuid":"uuid-1"';

  test("returns the plan name and the profile time, and decodes nothing else", async () => {
    // Each skipped value carries an escape JSON.parse would reject, so a decode would throw.
    // The account id carries one too: only its presence is looked at.
    const text = [
      '{"primaryApiKey":"\\q-never-decoded","oauthAccount":{"emailAddress":"\\u12zz",',
      '"accountUuid":"\\q-id","planDisplayName":"Ultra","profileFetchedAt":1797900000000},',
      '"projects":{"/x":["\\q"]}}',
    ].join("");
    expect(await read(text)).toEqual({
      signedIn: true,
      planName: "Ultra",
      profileAt: 1797900000000,
    });
  });

  test("says that nobody is signed in when there is no account id", async () => {
    const nobody = { signedIn: false, planName: null, profileAt: null };
    for (const text of ["{}", '{"oauthAccount":null}', account('"accountUuid":""')]) {
      expect(await read(text)).toEqual(nobody);
    }
  });

  test("a plan name or time of another type or length reads as absent", async () => {
    const absent = { signedIn: true, planName: null, profileAt: null };
    expect(await read(account(ID))).toEqual(absent);
    const long = "x".repeat(200);
    for (const rest of [
      '"planDisplayName":7,"profileFetchedAt":"yesterday"',
      `"planDisplayName":"${long}","profileFetchedAt":${"9".repeat(200)}`,
    ]) {
      expect(await read(account(`${ID},${rest}`))).toEqual(absent);
    }
  });

  test("refuses duplicate, unbalanced and oversized files with a code and no source text", async () => {
    const bad = [
      '{"oauthAccount":{},"oauthAccount":{}}',
      account(`${ID},"planDisplayName":"Max","planDisplayName":"Ultra"`),
      '{"oauthAccount":{"accountUuid":"private"',
    ];
    for (const text of bad) {
      await expect(read(text)).rejects.toMatchObject({ code: "malformed", message: "malformed" });
    }
    await expect(read(account(ID), 8)).rejects.toMatchObject({ code: "too-large" });
  });
});

describe("recentRollouts - actual sampler selection", () => {
  const oldName = `rollout-2026-12-20T08-00-00-${SESSION_ID}.jsonl`;
  const newName = `rollout-2026-12-21T09-00-00-${SESSION_ID}_${CONT_A}.jsonl`;

  test("a stale original becomes the resumed file", async () => {
    const paths = await sampled({
      21: [{ name: newName, ageHours: 1 }],
      20: [{ name: oldName, ageHours: 4 }],
    });
    expect(paths).toEqual([`${day(21)}/${newName}`]);
  });

  test("a page split between the original and the continuation still selects the newest", async () => {
    const paths = await sampled(
      { 21: [{ name: newName, ageHours: 1 }], 20: [{ name: oldName, ageHours: 4 }] },
      1
    );
    expect(paths).toEqual([`${day(21)}/${newName}`]);
  });

  test("an in-window original is never used when the newest segment is a symlink", async () => {
    const paths = await sampled({
      21: [{ name: newName, ageHours: 1, isFile: false }],
      20: [{ name: oldName, ageHours: 4 }],
    });
    expect(paths).toEqual([]);
  });

  test("a newest segment outside the window does not fall back to the original", async () => {
    const paths = await sampled({
      21: [{ name: newName, ageHours: 48 }],
      20: [{ name: oldName, ageHours: 4 }],
    });
    expect(paths).toEqual([]);
  });

  test("a tie between older segments does not suppress the newer one", async () => {
    const tieA = `rollout-2026-12-19T08-00-00-${SESSION_ID}_${CONT_A}.jsonl`;
    const tieB = `rollout-2026-12-19T08-00-00-${SESSION_ID}_${CONT_B}.jsonl`;
    const paths = await sampled({
      21: [{ name: newName, ageHours: 1 }],
      19: [
        { name: tieA, ageHours: 5 },
        { name: tieB, ageHours: 5 },
      ],
    });
    expect(paths).toEqual([`${day(21)}/${newName}`]);
  });

  test("a tie at the newest timestamp is refused", async () => {
    const other = `rollout-2026-12-21T09-00-00-${SESSION_ID}_${CONT_B}.jsonl`;
    const paths = await sampled({
      21: [
        { name: newName, ageHours: 1 },
        { name: other, ageHours: 1 },
      ],
    });
    expect(paths).toEqual([]);
  });

  test("an older symlink does not suppress a newer regular continuation, in either order", async () => {
    const symlinked = { name: oldName.replace("2026-12-20T08", "2026-12-21T08"), ageHours: 4 };
    const regular = { name: newName, ageHours: 1 };
    for (const order of [
      [{ ...symlinked, isFile: false }, regular],
      [regular, { ...symlinked, isFile: false }],
    ]) {
      expect(await sampled({ 21: order })).toEqual([`${day(21)}/${newName}`]);
    }
  });

  test("finalizing a day stays inside the per-page filesystem budget", async () => {
    const conv = (n: number) => `019b3a1c-0000-7000-8000-${String(n).padStart(12, "0")}`;
    const names = Array.from({ length: 6 }, (_, n) => ({
      name: `rollout-2026-12-21T09-00-00-${conv(n)}.jsonl`,
      ageHours: 1,
    }));
    const callsPerPage: number[] = [];
    const paths = await sampled({ 21: names }, 4, 8, callsPerPage);
    expect(paths).toHaveLength(6);
    // Updated bound: listing and mtime lookups have separate per-page budgets of
    // maxEntries (4) each, so a page performs at most 2 * maxEntries operations.
    expect(Math.max(...callsPerPage)).toBeLessThanOrEqual(8);
    expect(callsPerPage.length).toBeGreaterThan(1);
  });

  /**
   * Names of the files picked by the FIRST page. File 1 is fresh and the others are
   * stale, so an empty first page is an idle tick that would let file 1 expire.
   */
  async function firstTickPicks(count: number, maxEntries: number): Promise<string[]> {
    const conv = (n: number) => `019b3a1c-0000-7000-8000-${String(n).padStart(12, "0")}`;
    const names = Array.from(
      { length: count },
      (_, n) => `rollout-2026-12-21T09-00-${String(n).padStart(2, "0")}-${conv(n)}.jsonl`
    );
    const mtimes = new Map(
      names.map((n, i) => [`${day(21)}/${n}`, SAMPLER_NOW - (i === 1 ? 70_000 : 500_000)])
    );
    const scan = recentRollouts({
      root: SAMPLER_ROOT,
      now: () => SAMPLER_NOW,
      windowMs: 100_000,
      days: 1,
      maxEntries,
      maxSessions: 8,
      fs: {
        entryKind: async () => "dir",
        opendir: async function* () {
          for (const name of names) yield { name, isFile: true };
        },
        fileMtimeMs: async (path) => mtimes.get(path) ?? null,
      },
    });
    return (await scan.next()).value.map((r) => r.path.slice(day(21).length + 1));
  }

  test("a day that ends one entry short of the page budget is finalized in the first tick", async () => {
    expect(await firstTickPicks(3, 4)).toHaveLength(1);
  });

  test("a day of exactly one page is finalized in the first tick, without an idle page", async () => {
    expect(await firstTickPicks(3, 3)).toHaveLength(1);
  });

  test("one entry past the page budget still emits every conversation across pages", async () => {
    for (const count of [4, 6, 7]) {
      const paths = await sampled(
        {
          21: Array.from({ length: count }, (_, n) => ({
            name: `rollout-2026-12-21T09-00-${String(n).padStart(2, "0")}-019b3a1c-0000-7000-8000-${String(n).padStart(12, "0")}.jsonl`,
            ageHours: 1,
          })),
        },
        3,
        2
      );
      expect(paths).toHaveLength(count);
    }
  });

  test("a page across two full dates stays within 2 x maxEntries plus one lookahead read", async () => {
    const conv = (n: number) => `019b3a1c-0000-7000-8000-${String(n).padStart(12, "0")}`;
    const file = (dayOfMonth: number, n: number) => ({
      name: `rollout-2026-12-${dayOfMonth}T09-00-00-${conv(dayOfMonth * 100 + n)}.jsonl`,
      ageHours: 1,
    });
    const maxEntries = 3;
    const callsPerPage: number[] = [];
    const paths = await sampled(
      {
        21: [0, 1, 2].map((n) => file(21, n)),
        20: [0, 1, 2].map((n) => file(20, n)),
      },
      maxEntries,
      8,
      callsPerPage
    );
    expect(paths).toHaveLength(6);
    // Counts directory entries read and mtime lookups only (not directory checks or opens):
    // maxEntries of each, plus the one entry read to prove the next date has more.
    expect(Math.max(...callsPerPage)).toBe(2 * maxEntries + 1);
  });

  test("a linked dated directory is never opened and stops the older days", async () => {
    const paths = await sampled({
      21: "linked",
      20: [{ name: oldName, ageHours: 4 }],
    });
    expect(paths).toEqual([]);
  });

  test("an unreadable newer day never lets the older original stand in", async () => {
    const paths = await sampled({
      21: "unreadable",
      20: [{ name: oldName, ageHours: 4 }],
    });
    expect(paths).toEqual([]);
  });

  test("a missing newer day is skipped and the older day is still sampled", async () => {
    const paths = await sampled({ 20: [{ name: oldName, ageHours: 4 }] });
    expect(paths).toEqual([`${day(20)}/${oldName}`]);
  });

  test("a single day larger than the page still yields every conversation", async () => {
    const conv = (n: number) => `019b3a1c-0000-7000-8000-${String(n).padStart(12, "0")}`;
    const names = Array.from({ length: 12 }, (_, n) => ({
      name: `rollout-2026-12-21T09-00-${String(n).padStart(2, "0")}-${conv(n)}.jsonl`,
      ageHours: 1,
    }));
    // Pages of 5 entries, 2 sessions per page: the day spans several pages and
    // every conversation is still emitted exactly once.
    const paths = await sampled({ 21: names }, 5, 2);
    expect(paths.slice().sort()).toEqual(names.map((e) => `${day(21)}/${e.name}`).sort());
  });

  test("a conversation resolved in a newer day does not take slots again from an older one", async () => {
    const conv = (n: number) => `019b3a1c-0000-7000-8000-${String(n).padStart(12, "0")}`;
    const originals = Array.from({ length: 9 }, (_, n) => ({
      name: `rollout-2026-12-20T08-00-00-${conv(n)}.jsonl`,
      ageHours: 3,
    }));
    const resumedFiles = originals.slice(0, 8).map((e, n) => ({
      name: `rollout-2026-12-21T09-00-00-${conv(n)}_${CONT_A}.jsonl`,
      ageHours: 1,
    }));
    const paths = await sampled({ 21: resumedFiles, 20: originals }, 9, 8);
    expect(paths).toHaveLength(9);
    expect(paths.filter((p) => p.includes(`${day(20)}/`))).toEqual([
      `${day(20)}/${originals[8]?.name}`,
    ]);
  });

  test("uppercase ids keep their case", async () => {
    const upper = SESSION_ID.toUpperCase();
    const name = `rollout-2026-12-21T09-00-00-${upper}.jsonl`;
    const paths = await sampled({ 21: [{ name, ageHours: 1 }] });
    expect(paths).toEqual([`${day(21)}/${name}`]);
    expect(parseRolloutName(name)?.conversationId).toBe(upper);
  });
});

describe("parseRolloutName", () => {
  test("recognizes the original and resumed forms and binds the first UUID", () => {
    expect(parseRolloutName(ORIGINAL)).toEqual({
      timestamp: "2026-12-19T10-00-00",
      conversationId: SESSION_ID,
    });
    expect(parseRolloutName(resumed(STAMP_0900, CONT_A))).toEqual({
      timestamp: STAMP_0900,
      conversationId: SESSION_ID,
      continuationId: CONT_A,
    });
  });

  test("rejects malformed names", () => {
    for (const name of [
      `rollout-2026-12-19T10-00-00-${SESSION_ID}_.jsonl`,
      `rollout-2026-12-19T10-00-00-${SESSION_ID}_${CONT_A}_${CONT_B}.jsonl`,
      `rollout-2026-12-19T10-00-00-${SESSION_ID}_nope.jsonl`,
      `rollout-x-${SESSION_ID}.jsonl`,
      `rollout-2026-12-19T10-00-00-${SESSION_ID}.jsonl.bak`,
      `prefix-rollout-2026-12-19T10-00-00-${SESSION_ID}.jsonl`,
    ]) {
      expect(parseRolloutName(name)).toBeNull();
    }
  });
});

describe("createCodexSessionReader - resumed rollouts", () => {
  const newName = resumed(STAMP_0900, CONT_A);
  const original = { [`${DAY19}/${ORIGINAL}`]: `${metaFor(SESSION_ID)}\n${rateLine(1)}\n` };

  test("reads the newer resumed file on a later date, not the stale original", async () => {
    const tree = resumedTree(
      { [DAY19]: [file(ORIGINAL)], [DAY21]: [file(newName)] },
      { ...original, [`${DAY21}/${newName}`]: `${metaFor(SESSION_ID)}\n${rateLine(9)}\n` }
    );
    const fs = fakeFs(tree);
    const reader = createCodexSessionReader({ sessionsRoot: ROOT, fs });
    expect(await reader.readLatestRateLimitLine(SESSION_ID, signal)).toBe(rateLine(9));
    expect(fs.reads.every((p) => p.endsWith(newName))).toBe(true);
  });

  test("chooses the newest of several continuations in one directory", async () => {
    const older = resumed("2026-12-21T08-00-00", CONT_A);
    const newest = resumed("2026-12-21T09-30-00", CONT_B);
    const tree = resumedTree(
      { [DAY21]: [file(older), file(newest), file(`rollout-x-${SESSION_ID}_${CONT_A}.jsonl`)] },
      {
        [`${DAY21}/${older}`]: `${metaFor(SESSION_ID)}\n${rateLine(3)}\n`,
        [`${DAY21}/${newest}`]: `${metaFor(SESSION_ID)}\n${rateLine(7)}\n`,
      }
    );
    const reader = createCodexSessionReader({ sessionsRoot: ROOT, fs: fakeFs(tree) });
    expect(await reader.readLatestRateLimitLine(SESSION_ID, signal)).toBe(rateLine(7));
  });

  test("two continuations with the same timestamp are ambiguous and refused", async () => {
    const a = resumed(STAMP_0900, CONT_A);
    const b = resumed(STAMP_0900, CONT_B);
    const tree = resumedTree({ [DAY21]: [file(a), file(b)] }, {});
    const reader = createCodexSessionReader({ sessionsRoot: ROOT, fs: fakeFs(tree) });
    await expect(reader.readMetaLine(SESSION_ID, signal)).rejects.toMatchObject({
      code: "malformed",
    });
  });

  test("a symlinked newest continuation is refused, never replaced by the original", async () => {
    const tree = resumedTree(
      { [DAY19]: [file(ORIGINAL)], [DAY21]: [{ name: newName, kind: "other" }] },
      original
    );
    const fs = fakeFs(tree);
    const reader = createCodexSessionReader({ sessionsRoot: ROOT, fs });
    await expect(reader.readMetaLine(SESSION_ID, signal)).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(fs.reads).toEqual([]);
  });

  test("a continuation whose metadata names another conversation is returned as-is", async () => {
    const tree = resumedTree(
      { [DAY19]: [file(ORIGINAL)], [DAY21]: [file(newName)] },
      { ...original, [`${DAY21}/${newName}`]: `${metaFor(CONT_A)}\n${rateLine(9)}\n` }
    );
    const reader = createCodexSessionReader({ sessionsRoot: ROOT, fs: fakeFs(tree) });
    // The reader hands back the active file's metadata so the collector can
    // refuse the mismatch; it must not substitute the original's.
    expect(await reader.readMetaLine(SESSION_ID, signal)).toBe(metaFor(CONT_A));
  });

  test("a second UUID is never accepted as the conversation", async () => {
    const tree = resumedTree({ [DAY21]: [file(newName)] }, {});
    const reader = createCodexSessionReader({ sessionsRoot: ROOT, fs: fakeFs(tree) });
    await expect(reader.readMetaLine(CONT_A, signal)).rejects.toMatchObject({
      code: "unavailable",
    });
  });

  test("malformed active data is not replaced by the older original", async () => {
    const tree = resumedTree(
      { [DAY19]: [file(ORIGINAL)], [DAY21]: [file(newName)] },
      { ...original, [`${DAY21}/${newName}`]: `${metaFor(SESSION_ID)}\n{"rate_limits":` }
    );
    const reader = createCodexSessionReader({ sessionsRoot: ROOT, fs: fakeFs(tree) });
    await expect(reader.readLatestRateLimitLine(SESSION_ID, signal)).rejects.toMatchObject({
      code: "interrupted",
    });
  });
});
