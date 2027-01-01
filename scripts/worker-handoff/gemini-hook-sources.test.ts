import { expect, test } from "bun:test";
import { verifyGeminiWrapper } from "./gemini-hook-observer";
import {
  HookDiscoveryRefused,
  inspectHookSources,
  sanitizedDiscoveryRefusal,
  type DiscoverySource,
} from "./gemini-hook-sources";

const home = "/users/synthetic";
const cwd = "/var/tmp/private";
const config = `${home}/.gemini/config`;
const plugin = `${config}/plugins/demo`;
const manifest = `${plugin}/plugin.json`;
const schema = "https://antigravity.google/schemas/v1/plugin.json";
const headers = { $schema: schema, name: "example", version: "1.0.0" };

function fixture() {
  const entries = new Map<string, "directory" | "file" | "link">();
  const watched = new Set<string>();
  function put(path: string, type: "directory" | "file" | "link" = "directory") {
    const folders = path.split("/");
    for (let i = 1; i < folders.length; i++)
      entries.set(folders.slice(0, i).join("/") || "/", "directory");
    entries.set(path, type);
  }
  put(cwd);
  put(manifest, "file");
  const source: DiscoverySource = {
    guard(path) {
      const type = entries.get(path);
      if (type) watched.add(path);
      return type ?? "absent";
    },
    entries(path) {
      if (!watched.has(path)) throw new Error("Enumeration before observation");
      const prefix = `${path}/`;
      return [...entries.keys()]
        .filter((name) => name.startsWith(prefix) && !name.slice(prefix.length).includes("/"))
        .map((name) => name.slice(prefix.length));
    },
    manifest: () => headers,
  };
  return { source, put, watched, scan: () => inspectHookSources({ home, cwd }, source) };
}

test("starts observing before enumerating each potential hook root", () => {
  const { watched, scan, put } = fixture();
  put("/var/.agent");
  scan();
  for (const path of ["/", cwd, "/var/tmp", "/var/.agent", home, config, plugin, manifest]) {
    expect(watched.has(path)).toBe(true);
  }
});

test("workspace aliases, parents, personal hooks and native plugins are independent", () => {
  for (const root of [config, "/.agent", "/var/_agent", "/var/tmp/.agents", "/var/_agents"]) {
    for (const leaf of ["hooks.json", "plugins.json", "plugins/demo/hooks.json"]) {
      const { put, scan } = fixture();
      put(`${root}/${leaf}`, "file");
      expect(scan).toThrow();
    }
  }
});

test("uncertain roots, registry failures, unrecognized layouts and links fail closed", () => {
  for (const path of ["/var", config, plugin, manifest, "/var/_agents", "/var/tmp/.git"]) {
    const { put, scan } = fixture();
    put(path, "link");
    expect(scan).toThrow();
  }
  const { source, scan } = fixture();
  for (const bad of [null, {}, { ...headers, hooks: {} }, { ...headers, $schema: "unknown" }]) {
    source.manifest = () => bad;
    expect(scan).toThrow();
  }
  source.entries = () => {
    throw new Error("unavailable");
  };
  expect(scan).toThrow();
  for (const bad of ["relative", "/tmp/../work", "/", home, `${cwd}/`]) {
    expect(() => inspectHookSources({ home, cwd: bad }, fixture().source)).toThrow();
  }
});

test("a quiet private child of home still checks the home customization folder", () => {
  const { put, source } = fixture();
  const path = `${home}/.local/share/minsky/isolated`;
  put(path);
  put(`${home}/.agents`);
  const scan = () => inspectHookSources({ home, cwd: path }, source);
  scan();
  put(`${home}/.agents/hooks.json`, "file");
  expect(scan).toThrow();
});

test("a second recognized plugin descriptor cannot hide behind a clean root manifest", () => {
  for (const name of [".gemini-plugin", ".antigravity-plugin"]) {
    const { put, scan } = fixture();
    put(`${plugin}/${name}/plugin.json`, "file");
    expect(scan).toThrow();
  }
});

test("duplicate plugin entries cannot stand in for an unambiguous enumeration", () => {
  const { source, scan } = fixture();
  const enumerate = source.entries;
  source.entries = (path) => (path === `${config}/plugins` ? ["demo", "demo"] : enumerate(path));
  expect(scan).toThrow();
});

test("the launcher must name the observed executable literally and forward every argument", () => {
  const binary = "/fixture/antigravity";
  const wrapper = `#!/bin/bash\nAGY_CLI_DISABLE_AUTO_UPDATE="true" exec "${binary}"  "$@"\n`;
  verifyGeminiWrapper(wrapper, binary);
  for (const changed of [
    wrapper.replace(binary, "<binary>"),
    wrapper.replace(binary, "antigravity"),
    wrapper.replace('"true"', '"true'),
    wrapper.replace('"$@"', '"$1"'),
    wrapper.replace(binary, `${binary}.other`),
  ]) {
    expect(() => verifyGeminiWrapper(changed, binary)).toThrow(/unverified/i);
  }
});

const cli = `${home}/.gemini/antigravity-cli`;
const settings = `${cli}/settings.json`;

test("the saved CLI settings and their nearest existing parent are pinned before parsing", () => {
  const { source, put, watched, scan } = fixture();
  scan();
  expect(watched.has(`${home}/.gemini`)).toBe(true);
  put(cli);
  scan();
  expect(watched.has(cli)).toBe(true);
  put(settings, "file");
  let reads = 0;
  source.manifest = (path) => {
    if (path !== settings) return headers;
    expect(watched.has(settings)).toBe(true);
    reads++;
    return { useG1Credits: false, showThinking: false };
  };
  scan();
  expect(reads).toBe(1);
});

test("inline overrides do not authorize other discovery or access selectors", () => {
  for (const saved of [
    null,
    [],
    { hooks: {} },
    { plugins: [] },
    { pluginRoot: "/unobserved" },
    { permissions: { allow: ["command(*)"] } },
    { useG1Credits: true },
    { showThinking: "false" },
    { settings: { root: "/unobserved" } },
    { modelProvider: "unapproved" },
  ]) {
    const { source, put, scan } = fixture();
    put(settings, "file");
    source.manifest = (path) => (path === settings ? saved : headers);
    expect(scan).toThrow(/unsupported hook source/);
  }
});

test("unreadable or indirect settings cannot establish a clean observation", () => {
  for (const [path, kind] of [
    [cli, "link"],
    [cli, "file"],
    [settings, "link"],
    [settings, "directory"],
  ] as const) {
    const { put, scan } = fixture();
    put(path, kind);
    expect(scan).toThrow();
  }
  const { source, put, scan } = fixture();
  put(settings, "file");
  source.manifest = (path) => {
    if (path === settings) throw new Error("Fixture read failed");
    return headers;
  };
  expect(scan).toThrow();
});

const settingsCategory = "settings-shape";
const unsupportedField = "unsupported-field";
const incompatiblePolicy = "incompatible-policy";
const mixed = "mixed";

test("settings rejections identify the issue group without copying input", () => {
  const marker = "synthetic-private";
  const extra = { [marker]: { nested: marker } };
  for (const [saved, settingsFailure] of [
    [null, "non-object"],
    [[], "non-object"],
    [extra, unsupportedField],
    [{ hideActiveItems: true }, unsupportedField],
    [{ showThinking: marker }, "invalid-value"],
    [{ usageIndicators: [marker] }, "invalid-value"],
    [{ modelProvider: marker }, incompatiblePolicy],
    [{ permissions: { allow: [marker] } }, incompatiblePolicy],
    [{ plugins: [] }, incompatiblePolicy],
    [{ hooks: {} }, incompatiblePolicy],
    [{ ...extra, permissions: {} }, mixed],
    [{ ...extra, verbosity: "medium" }, unsupportedField],
    [{ useG1Credits: true }, incompatiblePolicy],
    [{ enableTerminalSandbox: false }, incompatiblePolicy],
    [{ allowNonWorkspaceAccess: true }, incompatiblePolicy],
    [{ ...extra, useG1Credits: true }, mixed],
    [{ ...extra, showThinking: marker }, mixed],
  ] as const) {
    const { source, put, scan } = fixture();
    put(settings, "file");
    source.manifest = () => saved;
    let failure: unknown;
    try {
      scan();
    } catch (error) {
      // intentional-swallow: inspect only the bounded rejection.
      failure = error;
    }
    expect(failure).toMatchObject({ category: settingsCategory, settingsFailure });
    const exposed = JSON.stringify(failure);
    expect(exposed).not.toContain(marker);
    expect(exposed).not.toContain(home);
    for (const key of Object.keys(saved ?? {})) expect(exposed).not.toContain(key);
  }
});

test("the discovery rethrow keeps only authentic bounded settings details", () => {
  const marker = "invented-source-label";
  const { source, put, scan } = fixture();
  put(settings, "file");
  source.manifest = () => ({ useG1Credits: true });
  let original: unknown;
  try {
    scan();
  } catch (error) {
    // intentional-swallow: exercise the observer's cleanup boundary with the actual error.
    original = error;
  }
  if (!(original instanceof HookDiscoveryRefused)) throw new Error("Expected discovery refusal");
  const clean = sanitizedDiscoveryRefusal(
    Object.assign(original, { cause: marker, other: marker })
  );
  expect(clean).not.toBe(original);
  expect(clean).toMatchObject({
    category: settingsCategory,
    settingsFailure: incompatiblePolicy,
  });
  expect(JSON.stringify(clean)).not.toContain(marker);
  Object.assign(original, { settingsFailure: marker });
  expect(sanitizedDiscoveryRefusal(original)).not.toHaveProperty("settingsFailure");
  const spoof = Object.assign(new HookDiscoveryRefused(settingsCategory), {
    settingsFailure: "invalid-value",
  });
  expect(sanitizedDiscoveryRefusal(spoof)).not.toHaveProperty("settingsFailure");
});

test("the operator can distinguish refused sources without exposing settings or paths", () => {
  function expectRefusal(scan: () => void, category: string) {
    let failure: unknown;
    try {
      scan();
    } catch (error) {
      // intentional-swallow: assert only the public error category and redaction below.
      failure = error;
    }
    expect(failure).toMatchObject({ category });
    const visible = `${String(failure)} ${JSON.stringify(failure)}`;
    for (const secret of [home, config, "fixture-private"]) expect(visible).not.toContain(secret);
  }
  const shape = fixture();
  shape.put(settings, "file");
  shape.source.manifest = () => ({ unknown: "fixture-private" });
  expectRefusal(shape.scan, "settings-shape");

  const unreadable = fixture();
  unreadable.put(settings, "file");
  unreadable.source.manifest = () => {
    throw new Error("fixture-private");
  };
  expectRefusal(unreadable.scan, "settings-unreadable");

  const identity = fixture();
  identity.put(cli, "link");
  expectRefusal(identity.scan, "source-identity");

  const hook = fixture();
  hook.put(`${config}/hooks.json`, "file");
  expectRefusal(hook.scan, "hook-source");

  const indirect = fixture();
  indirect.put(`${plugin}/.gemini-plugin`);
  expectRefusal(indirect.scan, "plugin-source");
});
