/**
 * Tests for the guard against commands that delete the live cluster.
 *
 * Every command here is a STRING handed to a pure function. Nothing is run, and
 * nothing here may ever be run.
 */

import { describe, expect, test } from "bun:test";

import { findLiveClusterDeletion, run } from "./block-live-cluster-deletion";
import { getGuardsForEvent, GUARD_REGISTRY } from "./registry";
import type { DispatchContext } from "./registry";
import { canonicalMinskyToolName } from "./types";
import type { ToolHookInput } from "./types";

const PROFILE_LIST = "minikube profile list";

const REFUSED: readonly string[] = [
  // minikube: everything, the live profile, or no profile
  "minikube delete",
  "minikube delete --all",
  "minikube delete --all=true",
  "minikube delete --all --purge",
  "minikube delete --purge",
  "minikube delete -p local-minsky",
  "minikube delete -plocal-minsky",
  "minikube delete -p=local-minsky",
  "minikube delete --profile=local-minsky",
  "minikube delete --profile local-minsky",
  "minikube -p local-minsky delete",
  "minikube --profile=local-minsky delete --purge",
  "minikube delete -p other --all",
  "minikube delete -p other -p local-minsky",
  'minikube delete -p "local-minsky"',
  "MINIKUBE_HOME=/tmp/x minikube delete",
  "MINIKUBE_HOME=/tmp/x minikube delete -p local-minsky",
  "MINIKUBE_PROFILE=local-minsky minikube delete",
  "MINIKUBE_PROFILE=other minikube delete",
  "env MINIKUBE_HOME=/tmp/x minikube delete",
  "/opt/homebrew/bin/minikube delete -p local-minsky",
  "sudo minikube delete --all",
  "sudo -E /usr/local/bin/minikube delete",
  "timeout 60 minikube delete --all",
  "sh -c 'minikube delete --all'",
  'bash -lc "minikube delete -p local-minsky"',
  "/bin/zsh -c 'cd /tmp && minikube delete'",
  'sh -c "minikube delete -p \\"local-minsky\\""',
  "eval 'minikube delete --all'",
  "echo ok && minikube delete --all",
  "minikube status; minikube delete",
  "true || minikube delete -p local-minsky",
  `${PROFILE_LIST}\nminikube delete -p local-minsky`,
  "minikube delete \\\n  --all",
  "(minikube delete -p local-minsky)",
  "out=$(minikube delete --all)",
  "if true; then minikube delete; fi",
  "minikube delete -p $PROFILE",
  'minikube delete -p "${PROFILE}"',
  "minikube delete --profile=$(cat name.txt)",
  "echo local-minsky | xargs minikube delete -p",
  "bash <<EOF\nminikube delete --all\nEOF",
  // docker: the listed containers and volumes
  "docker rm local-minsky",
  "docker rm -f a local-minsky",
  "docker rm -f local-minsky-backup-backup-1",
  "docker stop local-minsky-backup-watch-1",
  "docker kill minsky-audit-pg-closed",
  "docker stop -t 30 minsky-audit-pg-before-minikube",
  "docker container rm -f local-minsky",
  "docker container stop local-minsky",
  "docker container kill /local-minsky",
  "docker --context desktop-linux rm -f local-minsky",
  "/usr/local/bin/docker rm -f local-minsky",
  "sudo docker stop local-minsky",
  "sh -c 'docker rm -f local-minsky'",
  "docker ps && docker stop local-minsky",
  "docker volume rm local-minsky",
  "docker volume rm -f other local-minsky",
  "docker volume remove local-minsky-backup_scratch",
  // docker: everything
  "docker system prune",
  "docker system prune -af --volumes",
  "docker volume prune -f",
  "docker container prune",
  "docker rm -f $(docker ps -aq)",
  "docker stop `docker ps -q`",
  "docker ps -aq | xargs docker rm -f",
  // the backup's compose project
  "docker compose -p local-minsky-backup down",
  "docker compose --project-name=local-minsky-backup stop",
  "docker compose -f deploy/minikube/backup.compose.yaml down -v",
  "docker-compose -f backup.compose.yaml kill",
  "COMPOSE_PROJECT_NAME=local-minsky-backup docker compose rm -sf",
];

const ALLOWED: readonly string[] = [
  "minikube delete -p gitops-migrate",
  "minikube delete --profile=trial-6131 --purge",
  "minikube -p gitops-migrate delete",
  "minikube delete -p gitops-migrate --all=false",
  "MINIKUBE_HOME=/tmp/x minikube delete -p gitops-migrate",
  "MINIKUBE_HOME=$(brew --prefix)/x minikube delete -p gitops-migrate",
  "(minikube delete -p gitops-migrate)",
  "minikube delete -p gitops-migrate 2>&1 | tail -3",
  "minikube delete --help",
  PROFILE_LIST,
  "minikube status -p local-minsky",
  "minikube -p local-minsky ip",
  "minikube logs -p local-minsky",
  "command -v minikube",
  "docker rm -f other",
  "docker rm -f pg-test-1 pg-test-2",
  "docker stop gitops-migrate",
  "docker volume rm gitops-migrate",
  "docker logs local-minsky",
  "docker inspect local-minsky",
  "docker ps -a --filter name=local-minsky",
  "docker volume ls",
  "docker image prune -f",
  "docker builder prune",
  "docker system df",
  "docker system prune --help",
  "docker rm -f $(docker ps -aq --filter name=pg-test)",
  "docker rm -f other; docker ps -aq",
  "docker compose -f backup.compose.yaml logs watch",
  "docker compose -f backup.compose.yaml up",
  "docker compose -p trial-backup -f deploy/minikube/backup.compose.yaml down -v",
  "docker compose down",
  "grep 'minikube delete --all' notes.txt",
  'rg -n "docker rm -f local-minsky" docs',
  'echo "minikube delete --all"',
  'echo "a && minikube delete -p local-minsky"',
  "git commit -m 'fix: refuse minikube delete --all; docker system prune too'",
  "git commit -F - <<'EOF'\nminikube delete --all\ndocker rm -f local-minsky\nEOF",
  "ls # then minikube delete --all",
  "bun deploy/minikube/install.ts remove",
  "bun deploy/minikube/install.ts remove --execute",
  "bun deploy/minikube/install.ts handback --execute",
  "kubectl --context local-minsky get pods",
];

describe("findLiveClusterDeletion", () => {
  test.each(REFUSED.map((c) => [c]))("refuses %p", (command) => {
    expect(findLiveClusterDeletion(command)).not.toBeNull();
  });

  test.each(ALLOWED.map((c) => [c]))("allows %p", (command) => {
    expect(findLiveClusterDeletion(command)).toBeNull();
  });
});

const ctx = {} as DispatchContext;

function input(toolName: string, command: string): ToolHookInput {
  return {
    tool_name: toolName,
    tool_input: { command },
    session_id: "s1",
    cwd: "/tmp",
    hook_event_name: "PreToolUse",
  } as ToolHookInput;
}

describe("run", () => {
  test("the refusal names what is lost, whom to ask and the wrong advice", () => {
    const reason = run(input("Bash", "minikube delete --all"), ctx)?.deny?.reason ?? "";
    expect(reason).toContain("live database, the Reviewer and Ops");
    expect(reason).toContain("Local production supervisor");
    expect(reason).toContain(PROFILE_LIST);
    expect(reason).toContain("invalid");
  });

  test("says nothing for a command it allows", () => {
    expect(run(input("Bash", PROFILE_LIST), ctx)).toBeNull();
  });
});

describe("registration", () => {
  test.each([
    ["Bash"],
    ["mcp__minsky__session_exec"],
    ["mcp__446a1d19__session_exec"],
    ["mcp__terminal__run_in_terminal"],
    ["Monitor"],
  ])("runs for %s", (harnessName) => {
    // The dispatcher's input reader renames a Minsky tool before guards are picked.
    const toolName = canonicalMinskyToolName(harnessName);
    const names = getGuardsForEvent([...GUARD_REGISTRY], "PreToolUse", toolName).map((g) => g.name);
    expect(names).toContain("block-live-cluster-deletion");
  });
});
