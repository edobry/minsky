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
  // review: escaped quotes in a shell payload
  'sh -c "echo \\"hello world\\" && minikube delete --all"',
  'bash -lc "git commit -m \\"a b\\"; docker rm -f local-minsky"',
  // review: a global option before compose
  "docker --context desktop-linux compose -p local-minsky-backup down -v",
  "docker -H unix:///x.sock compose -p local-minsky-backup stop",
  // review: a here-string is not a here-document
  "cat <<< yes\nminikube delete --all",
  'cat <<< "abc"\ndocker rm -f local-minsky',
  // review: attached redirects and brace lists
  "docker rm -f local-minsky>/dev/null",
  "docker stop local-minsky>/dev/null",
  "docker rm -f minsky-audit-pg-closed>/dev/null 2>&1",
  "docker rm -f 2>&1 local-minsky",
  "minikube delete>/dev/null",
  "docker system prune>/dev/null",
  "docker rm -f minsky-audit-pg-{closed,before-minikube}",
  "docker rm -f {local-minsky,other}",
  // review: the backup project under its default name
  "docker rm -f minsky-backup-backup-1",
  "docker volume rm minsky-backup_scratch",
  // the backstop: the words stand there, but the program is not read
  "caffeinate -i minikube delete --all",
  "sudo --user root minikube delete --all",
  'env -S "minikube delete --all"',
  'su -c "docker rm -f local-minsky"',
  'ssh localhost "docker stop local-minsky"',
  "find . -maxdepth 0 -exec docker rm -f local-minsky \\;",
  'bash <<< "minikube delete --all"',
  'x="$(docker rm -f local-minsky)"',
  // second review: a substitution inside double quotes runs
  'out="$(docker system prune -af)"',
  'x="$(minikube delete)"',
  'sh -c "x=\\"$(minikube delete)\\""',
  'echo "done: `minikube delete --all`"',
  'gh pr create --body "$(docker rm -f local-minsky)"',
  'docker rm -f "$(docker ps -aq)"',
  // third review: the forms of Minsky's command line that run a command
  'minsky session exec --task mt#1 "minikube delete --all"',
  'bun run src/cli.ts session exec --task mt#1 "docker rm -f local-minsky"',
  'minsky sess exec --session-id abc "minikube delete"',
  'minsky tools session exec --task mt#1 "docker system prune -f"',
  "minsky session exec --task mt#1 minikube delete --all",
  'minsky mcp call session_exec --arg task=mt#1 --arg command="minikube delete --all"',
  'minsky mcp call session.exec --arg "command=docker stop local-minsky"',
  'minsky mcp inspect --tool-name session_exec --tool-arg command="minikube delete"',
  'minsky mcp proxy --child-command minikube --child-args "delete --all"',
  // third review: the program right after a quote, a parenthesis or a separator
  "python3 -c \"print('docker rm local-minsky')\"",
  "python3 -c \"import os; os.system('docker rm -f local-minsky')\"",
  "python3 -c \"import os; os.system('minikube delete --all')\"",
  'ssh localhost "cd /tmp;docker stop local-minsky"',
  'su -c "(docker rm -f local-minsky)"',
  // fourth review: whatever stands in front of the command
  'minsky session exec --task=mt#1 "minikube delete"',
  'minsky session exec --sessionId x "minikube delete"',
  'minsky session exec --timeout=5 "docker rm -f local-minsky"',
  'minsky session exec --foo bar "docker system prune -f"',
  'minsky session exec "minikube delete" --task mt#1',
  'minsky mcp call session_exec --arg=command="minikube delete"',
  'minsky mcp proxy --child-command=docker --child-args="rm -f local-minsky"',
  // fifth review: a run form is read from the first program the guard knows
  "minsky session exec --task=mt#1 minikube delete --all",
  'minsky session exec --foo bar "cd /tmp && minikube delete"',
  "minsky session exec --task mt#1 sudo docker rm -f local-minsky",
  'minsky mcp call session_exec --arg command="docker system prune -af"',
  'minsky session exec --task mt#1 bash -c "minikube delete"',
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
  'sh -c "echo \\"hello world\\" && minikube profile list"',
  "cat <<< yes\nminikube profile list",
  "docker logs local-minsky>/tmp/node.log",
  "docker stop other>/dev/null 2>&1",
  "docker rm -f pg-{one,two}",
  "docker --context desktop-linux compose -p trial-backup down",
  // ordinary work the backstop must leave alone
  "minikube delete -p gitops-migrate && docker logs local-minsky",
  "docker rm -f other && docker ps --all",
  "docker rm -f $(docker ps --all -q --filter name=pg-test)",
  "docker run --rm -v /tmp/local-minsky:/x alpine ls",
  "docker compose -p trial -f /x/cluster/local-minsky/backup/compose.yaml down",
  "docker stop pg-test; kubectl --context local-minsky get pods",
  "sh -c 'echo docker rm local-minsky'",
  'sh -c "echo docker rm local-minsky"',
  'git commit -m "refuse docker rm local-minsky"',
  'grep -rn "minikube delete --all" docs | head',
  "which minikube docker",
  // second review: texts for gh and minsky, and an option's value
  'gh pr create --title "refuse docker rm local-minsky"',
  'minsky tasks create --title "refuse minikube delete --all"',
  'bun run src/cli.ts tasks create --title "refuse minikube delete --all"',
  "echo 'not run: $(minikube delete)'",
  'x="$(minikube profile list)"',
  "kubectl --context minikube delete pods --all",
  "kubectl --context=minikube delete pods --all",
  // third review
  'minsky session exec --task mt#1 "minikube profile list"',
  'minsky mcp call tasks_create --arg title="refuse minikube delete --all"',
  // fourth review
  'minsky session exec --task mt#1 "bun test"',
  'minsky session exec --task=mt#1 "minikube delete -p gitops-migrate"',
  'minsky session exec --task mt#1 "minikube delete -p gitops-migrate"',
  'minsky session exec --task mt#1 "docker logs local-minsky"',
  'minsky session exec "minikube delete -p gitops-migrate" --timeout=5',
  'minsky tasks create --title "refuse minikube delete --all"',
  // fifth review: searches, echoes and commit messages through session exec
  "minsky session exec --task mt#1 'git commit -m \"refuse docker rm local-minsky\"'",
  "minsky session exec --task mt#1 'grep -rn \"minikube delete --all\" docs'",
  "minsky session exec --task mt#1 'echo \"minikube delete --all\"'",
  'minsky session exec --task mt#1 git commit -m "refuse docker rm local-minsky"',
  "minsky session exec --task mt#1 \"grep 'minikube delete --all' notes.txt\"",
  "minsky session exec --task mt#1 grep 'minikube delete --all' notes.txt",
  "minsky session exec --task=mt#1 minikube delete --profile=trial",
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
    expect(reason).toContain("MINSKY_HOOK_OVERRIDE=block-live-cluster-deletion");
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
