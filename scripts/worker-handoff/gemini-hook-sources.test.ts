import { expect, test } from "bun:test";
import { verifyGeminiWrapper } from "./gemini-hook-observer";
import { inspectHookSources, type DiscoverySource } from "./gemini-hook-sources";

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
