import { describe, test, expect } from "bun:test";
import {
  buildEntityLink,
  changesetLinkId,
  findEntityWebLinks,
  normalizeLinkBase,
  parseEntityLink,
  withEntityLink,
  type EntityLinkBases,
} from "./entity-links";
import { entityToPath, type RoutableEntityType } from "../../cockpit/web/lib/entity-codec";
import { resolveDeeplinkBridge } from "../../mcp/deeplink-bridge";

const COCKPIT = "http://my-node.tail1234.ts.net:3737";
const BRIDGE = "https://mcp.example.com";
const TASK_ID = "mt#2865";
const ASK_UUID = "38b1c0de-1234-4abc-8def-000000000001";
const MEMORY_UUID = "87181969-2d58-4a41-bc5e-a0d328b36a2e";
const WORKSPACE_UUID = "e884fda2-ffd8-4342-b6cb-fedd91604fc5";

const cockpitOnly: EntityLinkBases = { cockpitUrl: COCKPIT };
const bridgeOnly: EntityLinkBases = { bridgeUrl: BRIDGE };

describe("normalizeLinkBase", () => {
  test("keeps scheme, host and port; drops a trailing slash", () => {
    expect(normalizeLinkBase(COCKPIT)).toBe(COCKPIT);
    expect(normalizeLinkBase(`${COCKPIT}/`)).toBe(COCKPIT);
    expect(normalizeLinkBase(`  ${BRIDGE}//  `)).toBe(BRIDGE);
  });

  test("keeps a path prefix", () => {
    expect(normalizeLinkBase("https://host.example/minsky/")).toBe("https://host.example/minsky");
  });

  test("refuses anything that is not an absolute http(s) URL", () => {
    expect(normalizeLinkBase(undefined)).toBeUndefined();
    expect(normalizeLinkBase("")).toBeUndefined();
    expect(normalizeLinkBase("   ")).toBeUndefined();
    expect(normalizeLinkBase(3737)).toBeUndefined();
    expect(normalizeLinkBase("my-node.tail1234.ts.net:3737")).toBeUndefined();
    expect(normalizeLinkBase("minsky://task")).toBeUndefined();
    expect(normalizeLinkBase("javascript:alert(1)")).toBeUndefined();
    expect(normalizeLinkBase("file:///etc/hosts")).toBeUndefined();
  });

  // A link lands in chat messages and stored transcripts, so a base that could
  // carry a credential is refused outright instead of being cleaned up.
  test("refuses a base that carries userinfo, a query or a fragment", () => {
    expect(normalizeLinkBase("https://user:secret@host.example")).toBeUndefined();
    expect(normalizeLinkBase("https://user@host.example")).toBeUndefined();
    expect(normalizeLinkBase("https://host.example/?token=abc")).toBeUndefined();
    expect(normalizeLinkBase("https://host.example/#frag")).toBeUndefined();
    expect(normalizeLinkBase("https://host.example/?")).toBeUndefined();
    expect(normalizeLinkBase("https://host.example/#")).toBeUndefined();
  });
});

describe("buildEntityLink — cockpit page form", () => {
  test("task: the `#` is percent-encoded so it is not read as a fragment", () => {
    expect(buildEntityLink("task", TASK_ID, cockpitOnly)).toBe(`${COCKPIT}/tasks/mt%232865`);
  });

  test("ask, memory and session link by uuid; changeset by PR number", () => {
    expect(buildEntityLink("ask", ASK_UUID, cockpitOnly)).toBe(`${COCKPIT}/ask/${ASK_UUID}`);
    expect(buildEntityLink("memory", MEMORY_UUID, cockpitOnly)).toBe(
      `${COCKPIT}/memory/${MEMORY_UUID}`
    );
    expect(buildEntityLink("session", WORKSPACE_UUID, cockpitOnly)).toBe(
      `${COCKPIT}/agents/${WORKSPACE_UUID}`
    );
    expect(buildEntityLink("changeset", "4004", cockpitOnly)).toBe(`${COCKPIT}/changeset/4004`);
  });

  test("the path is the cockpit's own route for the entity, not a second copy of it", () => {
    for (const [type, id] of [
      ["task", TASK_ID],
      ["ask", ASK_UUID],
      ["changeset", "4004"],
    ] as const) {
      expect(buildEntityLink(type, id, cockpitOnly)).toBe(`${COCKPIT}${entityToPath(type, id)}`);
    }
  });

  test("is preferred over the bridge form when both are configured", () => {
    expect(buildEntityLink("task", TASK_ID, { cockpitUrl: COCKPIT, bridgeUrl: BRIDGE })).toBe(
      `${COCKPIT}/tasks/mt%232865`
    );
  });
});

describe("buildEntityLink — bridge form", () => {
  test("is used when only the bridge origin is configured", () => {
    expect(buildEntityLink("task", TASK_ID, bridgeOnly)).toBe(`${BRIDGE}/r/task/mt%232865`);
    expect(buildEntityLink("ask", ASK_UUID, bridgeOnly)).toBe(`${BRIDGE}/r/ask/${ASK_UUID}`);
    expect(buildEntityLink("changeset", "4004", bridgeOnly)).toBe(`${BRIDGE}/r/changeset/4004`);
  });

  test("is used when the cockpit origin is set but unusable", () => {
    expect(buildEntityLink("task", TASK_ID, { cockpitUrl: "not a url", bridgeUrl: BRIDGE })).toBe(
      `${BRIDGE}/r/task/mt%232865`
    );
  });

  // The route receives the path params percent-decoded, so the pair a bridge link
  // carries is exactly (type, id). Every link built here must be one it serves.
  test("every link built is one the bridge route answers", () => {
    for (const [type, id] of [
      ["task", TASK_ID],
      ["ask", ASK_UUID],
      ["memory", MEMORY_UUID],
      ["session", WORKSPACE_UUID],
      ["changeset", "4004"],
    ] as const) {
      expect(buildEntityLink(type, id, bridgeOnly)).toBe(
        `${BRIDGE}/r/${type}/${encodeURIComponent(id)}`
      );
      expect(resolveDeeplinkBridge(type, id).status).toBe(200);
    }
  });
});

describe("buildEntityLink — no link rather than a wrong one", () => {
  test("nothing configured", () => {
    expect(buildEntityLink("task", TASK_ID, {})).toBeUndefined();
  });

  test("no usable base", () => {
    expect(
      buildEntityLink("task", TASK_ID, {
        cockpitUrl: "https://user:secret@host.example",
        bridgeUrl: "ftp://host.example",
      })
    ).toBeUndefined();
  });

  test("a missing id, or a type with no route", () => {
    expect(buildEntityLink("task", undefined, cockpitOnly)).toBeUndefined();
    expect(buildEntityLink("task", null, cockpitOnly)).toBeUndefined();
    expect(buildEntityLink("task", "", cockpitOnly)).toBeUndefined();
    expect(buildEntityLink("workspace", WORKSPACE_UUID, cockpitOnly)).toBeUndefined();
    expect(buildEntityLink("bogus", TASK_ID, cockpitOnly)).toBeUndefined();
  });

  test("an id the shared codec does not accept", () => {
    // A changeset id is a PR number (or `owner/repo#N`); anything else has no route.
    expect(buildEntityLink("changeset", "abc", cockpitOnly)).toBeUndefined();
    // The codec strips trailing prose punctuation, so this id would open a
    // different entity than the one named.
    expect(buildEntityLink("task", "mt#2865)", cockpitOnly)).toBeUndefined();
  });

  test("a built link holds nothing but the base and the entity's path", () => {
    const link = buildEntityLink("ask", ASK_UUID, cockpitOnly) ?? "";
    const url = new URL(link);
    expect(url.username).toBe("");
    expect(url.password).toBe("");
    expect(url.search).toBe("");
    expect(url.hash).toBe("");
  });
});

// A PR number is unique only per repository, and a bare number in a link means the
// default project's PR.
describe("changesetLinkId", () => {
  const OTHER_REPO = "https://github.com/other-org/other-repo.git";

  test("a row from the default project links by its bare PR number", () => {
    expect(changesetLinkId("4004", { kind: "ambient" })).toBe("4004");
  });

  test("a row from an explicitly named repository links by the qualified id", () => {
    expect(changesetLinkId("4004", { kind: "explicit", repoUrl: OTHER_REPO })).toBe(
      "other-org/other-repo#4004"
    );
    expect(
      changesetLinkId("7", { kind: "explicit", repoUrl: "git@github.com:other-org/other-repo.git" })
    ).toBe("other-org/other-repo#7");
  });

  test("no id, so no link, when the named repository cannot be expressed", () => {
    expect(changesetLinkId("4004", { kind: "explicit", repoUrl: null })).toBeUndefined();
    expect(
      changesetLinkId("4004", { kind: "explicit", repoUrl: "/Users/me/some/local/checkout" })
    ).toBeUndefined();
    expect(
      changesetLinkId("4004", { kind: "explicit", repoUrl: "https://gitlab.com/a/b.git" })
    ).toBeUndefined();
  });

  test("an id that already names its repository is kept, whatever the scope", () => {
    expect(changesetLinkId("a/b#12", { kind: "ambient" })).toBe("a/b#12");
    expect(changesetLinkId("a/b#12", { kind: "explicit", repoUrl: OTHER_REPO })).toBe("a/b#12");
  });

  test("an id that is not a changeset id yields nothing", () => {
    expect(changesetLinkId("abc", { kind: "ambient" })).toBeUndefined();
    expect(changesetLinkId("", { kind: "explicit", repoUrl: OTHER_REPO })).toBeUndefined();
  });

  test("the qualified id builds a link the cockpit route and the bridge both resolve", () => {
    const id = changesetLinkId("4004", { kind: "explicit", repoUrl: OTHER_REPO });
    expect(buildEntityLink("changeset", id, cockpitOnly)).toBe(
      `${COCKPIT}/changeset/other-org%2Fother-repo%234004`
    );
    expect(resolveDeeplinkBridge("changeset", id ?? "").status).toBe(200);
  });
});

describe("withEntityLink", () => {
  test("adds `link` beside the row's own fields", () => {
    const row = { id: TASK_ID, title: "a task" };
    expect(withEntityLink(row, "task", row.id, cockpitOnly)).toEqual({
      id: TASK_ID,
      title: "a task",
      link: `${COCKPIT}/tasks/mt%232865`,
    });
  });

  test("returns the same object, with no `link` key, when no link can be built", () => {
    const row = { id: TASK_ID, title: "a task" };
    const result = withEntityLink(row, "task", row.id, {});
    expect(result).toBe(row);
    expect("link" in result).toBe(false);
  });

  test("does not mutate the row it was given", () => {
    const row = { id: TASK_ID };
    withEntityLink(row, "task", row.id, cockpitOnly);
    expect("link" in row).toBe(false);
  });
});

describe("parseEntityLink (mt#5919)", () => {
  const both: EntityLinkBases = { cockpitUrl: COCKPIT, bridgeUrl: BRIDGE };

  // A Record, so a new entity type does not compile until it has a case here: the
  // parser reads its prefixes back from the builder with a placeholder id.
  const ids: Record<RoutableEntityType, string> = {
    task: TASK_ID,
    ask: ASK_UUID,
    memory: MEMORY_UUID,
    session: WORKSPACE_UUID,
    changeset: "12",
    conversation: ASK_UUID,
    interceptor: "turn-end-bare-ref-scan",
  };

  test.each(Object.entries(ids) as Array<[RoutableEntityType, string]>)(
    "reads back a %s link the builder makes, in both forms",
    (type, id) => {
      for (const bases of [cockpitOnly, bridgeOnly]) {
        const link = buildEntityLink(type, id, bases) ?? "";
        const expected = { type, rawId: encodeURIComponent(id) };
        expect(parseEntityLink(link, both)).toEqual(expected);
        expect(parseEntityLink(link)).toEqual(expected);
      }
    }
  );

  test("returns a wrong id as written only when the origin is known", () => {
    const url = `${COCKPIT}/ask/15026`;
    expect(parseEntityLink(url, cockpitOnly)).toEqual({ type: "ask", rawId: "15026" });
    expect(parseEntityLink(url)).toBeNull();
  });

  test("refuses another origin when one is configured, and non-entity pages", () => {
    expect(parseEntityLink(`https://other.example.com/ask/${ASK_UUID}`, both)).toBeNull();
    expect(parseEntityLink(`${COCKPIT}/digest`, both)).toBeNull();
    expect(parseEntityLink(`${COCKPIT}/ask/`, both)).toBeNull();
    expect(parseEntityLink("not a url")).toBeNull();
  });

  test("finds links in prose, without the trailing punctuation", () => {
    const url = `${COCKPIT}/ask/${ASK_UUID}`;
    expect(findEntityWebLinks(`Filed ([the ask](${url})) and ${url}.`)).toEqual([
      { type: "ask", rawId: ASK_UUID, url, index: 17 },
      { type: "ask", rawId: ASK_UUID, url, index: 24 + url.length },
    ]);
  });
});
