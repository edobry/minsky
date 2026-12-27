/**
 * The step against a stand-in for the Mac. That the API server then refuses the deletions cannot
 * be shown here: it was tried in a test cluster.
 */
import { describe, expect, test } from "bun:test";
import { parse } from "./install";
import { installSteps, toolbox } from "./install-steps";
import { keepLiveData } from "./keep-live-data";
import type { Mac } from "./mac";

interface Sent {
  kind: string;
  spec: {
    validationActions?: string[];
    validations?: { message: string }[];
    matchConstraints?: { resourceRules: { operations: string[]; resources: string[] }[] };
  };
}

const HOME = "/private/cluster";
const PROFILE = "test-keep";
const POLICY = "validatingadmissionpolicy";
const BINDING = "validatingadmissionpolicybinding";

/** A cluster that keeps what is applied to it and gives it back. */
function cluster(home = HOME) {
  const objects = new Map<string, Sent>();
  const acts: string[][] = [];
  const mac: Mac = {
    read: (argv) => {
      const found = objects.get(argv[argv.indexOf("get") + 1]);
      return found && JSON.stringify(found);
    },
    act: (argv, input) => {
      acts.push(argv);
      for (const item of (JSON.parse(input ?? "") as { items: Sent[] }).items)
        objects.set(item.kind.toLowerCase(), item);
      return "";
    },
    file: () => undefined,
    write: () => {},
    erase: () => {},
  };
  const { kubectl } = toolbox(mac, { home, profile: PROFILE });
  return { mac, objects, acts, step: keepLiveData(mac, kubectl, "local-minsky"), kubectl };
}

describe("the protection of the live data", () => {
  test("install puts protection in place before it creates database objects", () => {
    const { mac, step } = cluster();
    const { settings } = parse(["install", "--home", HOME, "--profile", PROFILE]);

    const names = installSteps(mac, settings).map(({ name }) => name);

    const protection = names.indexOf(step.name);
    const networkReady = names.indexOf("Network of the cluster is ready");
    expect(networkReady).toBeGreaterThanOrEqual(0);
    expect(protection).toBeGreaterThan(networkReady);
    expect(protection).toBeLessThan(
      names.indexOf("Network rules, storage and services, with everything still switched off")
    );
  });

  test("is applied with one command to this cluster, and then counts as done", () => {
    const { objects, acts, step, kubectl } = cluster();
    expect(step.done()).toBe(false);
    step.run();
    expect(acts).toEqual([kubectl("apply", "--filename=-")]);
    expect([...objects.keys()]).toEqual([POLICY, BINDING]);
    expect(step.done()).toBe(true);
  });

  test("refuses deletions of every kind that holds the data", () => {
    const { objects, step } = cluster();
    step.run();
    expect(objects.get(BINDING)?.spec.validationActions).toEqual(["Deny"]);
    const [rule] = objects.get(POLICY)?.spec.matchConstraints?.resourceRules ?? [];
    expect(rule.operations).toEqual(["DELETE"]);
    expect(rule.resources).toEqual([
      "namespaces",
      "persistentvolumeclaims",
      "persistentvolumes",
      "secrets",
      "statefulsets",
    ]);
  });

  test("says the one command that takes it away, for this cluster", () => {
    const { objects, step, kubectl } = cluster();
    step.run();
    expect(objects.get(POLICY)?.spec.validations?.[0].message).toContain(
      `${kubectl("delete", BINDING, "keep-live-data").join(" ")} (`
    );
  });

  test.each([
    ["spaces and shell metacharacters", "/private/Cluster 'Data' $HOME\\notes [A]"],
    ["line breaks and terminal controls", "/private/Cluster\nData\r\t\u001b\u2028"],
  ])("the refusal preserves the exact kubeconfig argument with %s", (_, home) => {
    const { objects, step, kubectl } = cluster(home);

    step.run();
    const message = objects.get(POLICY)?.spec.validations?.[0].message ?? "";
    const command = message.match(/first run: (.+) \(afterwards /s)?.[1];
    if (!command) throw Error("The refusal did not include a command.");
    expect(command).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);

    // The shell evaluates the word boundaries and passes every argument to a recording stub.
    const capture = 'kubectl() { printf "%s\\0" "$@"; }';
    const result = Bun.spawnSync(["/bin/bash", "-c", [capture, command].join("\n")], {
      env: { PATH: "" },
    });
    expect(result.exitCode).toBe(0);
    const expected = kubectl("delete", BINDING, "keep-live-data").slice(1);
    expect(result.stdout.toString().split("\0").slice(0, -1)).toEqual(expected);
  });

  test.each([
    ["the binding was deleted", (objects: Map<string, Sent>) => objects.delete(BINDING)],
    ["the policy was deleted", (objects: Map<string, Sent>) => objects.delete(POLICY)],
    [
      "the binding only warns",
      (objects: Map<string, Sent>) =>
        objects.set(BINDING, {
          kind: "ValidatingAdmissionPolicyBinding",
          spec: { ...objects.get(BINDING)?.spec, validationActions: ["Warn"] },
        }),
    ],
  ])("is not done when %s, and a repeat puts it back", (_, spoil) => {
    const { objects, step } = cluster();
    step.run();
    spoil(objects);
    expect(step.done()).toBe(false);
    step.run();
    expect(step.done()).toBe(true);
  });
});
