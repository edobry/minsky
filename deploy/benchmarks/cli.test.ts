import { describe, expect, mock, test } from "bun:test";
import { join } from "node:path";
import { main, realDeps } from "./cli";
import type { Kubectl } from "./execute";

const FIXTURE = join(import.meta.dir, "fixtures", "featurebench-shape");
const COMMON = ["--task", FIXTURE, "--suite", "featurebench", "--trial", "t1"];
const IMAGE = ["--image", "example:tag"];

function world() {
  const printed: string[] = [];
  const failed: string[] = [];
  const kubectl = mock<Kubectl>(async () => ({ code: 1, stdout: "", stderr: "no cluster" }));
  const write = mock(() => {});
  const deps = { ...realDeps, kubectl, write, home: "/mock/home", exists: () => false };
  const run = (argv: string[]) =>
    main(argv, deps, {
      print: (text) => printed.push(text),
      fail: (text) => failed.push(text),
    });
  return { run, printed, failed, kubectl, write };
}

const kinds = (list: string) =>
  JSON.parse(list).items.map((item: { kind: string }) => item.kind) as string[];

describe("render", () => {
  test("prints two v1 Lists and contacts nothing", async () => {
    const w = world();
    expect(await w.run(["render", ...COMMON, ...IMAGE, "--control", "reference"])).toBe(0);
    expect(w.printed).toHaveLength(2);
    const [worker = "", grader = ""] = w.printed;
    expect(JSON.parse(worker)).toMatchObject({ apiVersion: "v1", kind: "List" });
    expect(kinds(worker)).toEqual([
      "Namespace",
      "NetworkPolicy",
      "ResourceQuota",
      "ServiceAccount",
      "ConfigMap",
      "ConfigMap",
      "Pod",
    ]);
    expect(kinds(grader)).toEqual(["ConfigMap", "ConfigMap", "ConfigMap", "Pod"]);
    expect(w.kubectl).toHaveBeenCalledTimes(0);
    expect(w.write).toHaveBeenCalledTimes(0);
  });

  test("leaves solution/ out of an untouched control", async () => {
    const w = world();
    await w.run(["render", ...COMMON, ...IMAGE, "--control", "untouched"]);
    expect(w.printed[0]).not.toContain('"name": "solution"');
    expect(kinds(w.printed[0] ?? "")).toHaveLength(6);
  });
});

describe("run", () => {
  const target = ["--out", "/mock/out/t1", "--kubeconfig", "/mock/kc", "--context", "trials"];
  const argv = ["run", ...COMMON, ...IMAGE, "--control", "marker", ...target];

  test("without --execute says what it would do and makes no kubectl call", async () => {
    const w = world();
    expect(await w.run(argv)).toBe(0);
    expect(w.printed.join("\n")).toContain("context trials (kubeconfig /mock/kc)");
    expect(w.printed.join("\n")).toContain("Pod/grader");
    expect(w.kubectl).toHaveBeenCalledTimes(0);
    expect(w.write).toHaveBeenCalledTimes(0);
  });

  test("with --execute reaches the cluster", async () => {
    const w = world();
    expect(await w.run([...argv, "--execute"])).toBe(2);
    expect(w.kubectl).toHaveBeenCalledTimes(1);
    expect(w.failed.join("\n")).toContain("Refused: cannot list namespaces");
  });

  test("says which option is missing", async () => {
    const w = world();
    expect(await w.run(["run", ...COMMON, ...IMAGE, "--control", "marker"])).toBe(2);
    expect(w.failed.join("\n")).toContain("--out is needed");
  });

  test("prints the usage for an unknown command", async () => {
    const w = world();
    expect(await w.run(["apply"])).toBe(2);
    expect(w.failed.join("\n")).toContain("Usage:");
  });
});
