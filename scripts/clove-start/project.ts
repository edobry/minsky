import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { FakeGitService } from "@minsky/domain/git/fake-git-service";
import { SESSION_UPDATE_STASH_MESSAGE } from "@minsky/domain/session/session-stash-restore";
import {
  COMMIT_ARGS,
  GIT,
  cleanEnvironment,
  runBounded,
  safePath,
} from "@minsky/domain/session/clove/seed";
import { commitId, workspaceId } from "@minsky/domain/session/clove/volume";
import { taskIdToBranchName } from "@minsky/domain/tasks/task-id";

const MAIN = "main";
const ORIGIN = "origin";
const REV = "rev-parse";
const HEAD = "HEAD";
const MANIFEST = "package.json";
const REMOTE_MAIN = "origin/main";
const INITIAL = "1.0.0";
const SHARED = "@fixture/shared";
const FORMAT = "@fixture/format";
const members = { [SHARED]: "packages/shared", [FORMAT]: "services/format" };
const INPUT = "input.txt";
const HOOK = ".git/hooks/pre-commit";
const MARKER = ".git/prepared";
const OUTPUT = "generated.txt";
const USER_FILE = "notes.txt";
const USER_EDIT = "private workspace note";
export const RECOVER = "mt#9102";
export const DISPATCH = "mt#9101";
export const DIRECT = "pilot-direct";
export const CONTROL = "ordinary-control";

export function ensure(condition: unknown): asserts condition {
  if (!condition) throw new Error("Inconsistent offline fixture evidence");
}

const read = (dir: string, name: string) => readFileSync(join(dir, name), "utf8");

// Only generated files and two workspace links. No package can resolve from a registry.
function writeProject(repo: string, executable: string) {
  const put = (name: string, value: string) => writeFileSync(join(repo, name), value);
  const dependencies = { [SHARED]: "workspace:*", [FORMAT]: "workspace:*" };
  for (const dir of ["src", ".minsky", ...Object.values(members)]) {
    mkdirSync(join(repo, dir), { recursive: true, mode: 0o700 });
  }
  put(".gitignore", "node_modules/\ngenerated.txt\n");
  put(".minsky/config.yaml", "compile:\n  targets:\n    - fixture\n");
  put("bunfig.toml", "[test]\nrandomize = true\n");
  put(USER_FILE, "base note");
  put(
    MANIFEST,
    JSON.stringify({
      name: "@edobry/minsky",
      private: true,
      workspaces: ["packages/*", "services/*"],
      dependencies,
      scripts: { prepare: `${executable} --no-env-file --no-install prepare.ts` },
    })
  );
  put(join(members[FORMAT], "index.js"), 'export const format = (v, text) => v + "/" + text;');
  put(
    join(members[SHARED], "index.js"),
    'import pkg from "./package.json"; export default pkg.version;'
  );
  put(
    "src/cli.ts",
    `import version from "${SHARED}";
import { format } from "${FORMAT}";
if (process.argv[2] !== "compile") throw new Error("Expected compile");
await Bun.write("${OUTPUT}", format(version, await Bun.file("${INPUT}").text()));
const report = process.env.COMPILE_REPORT_FILE;
if (report) await Bun.write(report, JSON.stringify({ skippedSources: [] }));
`
  );
  put(
    "prepare.ts",
    `import { mkdirSync, writeFileSync, chmodSync } from "node:fs";
import version from "${SHARED}";
mkdirSync(".git/hooks", {recursive: true});
writeFileSync("${HOOK}", '#!/usr/bin/env bun\\nawait Bun.write(".git/fixture-hook", "ran");\\n');
chmodSync("${HOOK}", 0o755);
writeFileSync("${MARKER}", version);
`
  );
  const manifest = (version: string) => {
    const shared = { name: SHARED, version };
    const format = { name: FORMAT, version: INITIAL };
    put(join(members[SHARED], MANIFEST), JSON.stringify(shared));
    put(join(members[FORMAT], MANIFEST), JSON.stringify(format));
    put(
      "bun.lock",
      JSON.stringify({
        lockfileVersion: 1,
        configVersion: 0,
        workspaces: {
          "": { name: "minsky", dependencies },
          [members[SHARED]]: shared,
          [members[FORMAT]]: format,
        },
        packages: Object.fromEntries(
          Object.entries(members).map(([name, path]) => [name, [`${name}@workspace:${path}`]])
        ),
      })
    );
  };
  manifest(INITIAL);
  return { put, manifest };
}

export function verifyInstallation(dir: string) {
  const physical = realpathSync(dir);
  for (const [name, member] of Object.entries(members)) {
    const link = join(dir, "node_modules", name);
    ensure(lstatSync(link).isSymbolicLink() && realpathSync(link) === join(physical, member));
  }
  const hook = lstatSync(join(dir, HOOK));
  ensure(hook.isFile() && (hook.mode & 0o111) !== 0);
  const shared = JSON.parse(read(dir, join(members[SHARED], MANIFEST)));
  ensure(read(dir, MARKER) === shared.version);
}

export function verifyOutputs(dir: string) {
  verifyInstallation(dir);
  ensure(read(dir, OUTPUT) === `${read(dir, MARKER)}/${read(dir, INPUT)}`);
}

export async function createProject(state: string) {
  const source = join(state, MAIN);
  const remote = join(state, "published.git");
  const executable = safePath(realpathSync(process.execPath));
  const sessions = join(state, "sessions");
  const workspacePath = (id: string) => join(sessions, workspaceId.parse(id));
  const clean = cleanEnvironment(state);
  const env = { ...clean, PATH: `${dirname(executable)}:${clean.PATH}` };
  const git = async (cwd: string, ...args: string[]) => {
    const resolved = realpathSync(cwd);
    ensure(resolved === state || resolved.startsWith(`${state}/`));
    // Clone, checkout and push write ordinary progress to stderr. Drain it privately.
    return (await runBounded({ executable: GIT, args, cwd }, env)).trimEnd();
  };
  const head = async (cwd: string) => commitId.parse(await git(cwd, REV, HEAD));
  const commit = async (cwd: string) => {
    await git(cwd, "add", ".");
    await git(cwd, ...COMMIT_ARGS);
    return head(cwd);
  };
  const publish = async (cwd: string, branch: string) => {
    ensure((await git(cwd, "remote", "get-url", "--push", "--all", ORIGIN)) === remote);
    ensure((await git(cwd, "branch", "--show-current")) === branch);
    const ref = `refs/heads/${branch}`;
    await git(cwd, "push", ORIGIN, `HEAD:${ref}`);
    ensure((await head(cwd)) === (await git(remote, REV, ref)));
  };
  mkdirSync(source, { mode: 0o700 });
  mkdirSync(remote, { mode: 0o700 });
  mkdirSync(sessions, { mode: 0o700 });
  await git(remote, "init", "--bare", "--template=", "-b", MAIN);
  await git(source, "init", "--template=", "-b", MAIN);
  await git(source, "remote", "add", ORIGIN, remote);
  const { put, manifest } = writeProject(source, executable);
  async function revision(text: string, version = INITIAL) {
    put(INPUT, text);
    return { commit: await commit(source), output: `${version}/${text}` };
  }
  const base = await revision("common");
  const recoveredBranch = taskIdToBranchName(RECOVER);
  await git(source, "checkout", "-b", recoveredBranch);
  const recovered = await revision("recover");
  await publish(source, recoveredBranch);
  await git(source, "checkout", MAIN);
  const seed = await revision("seed");
  await publish(source, MAIN);

  // The command-shaped adapter is deliberately read-only. Every write has a typed call below.
  const service = new FakeGitService();
  service.execInRepository = async (cwd, command) => {
    if (command === "git stash list --format='%gd %H %gs'") {
      return git(cwd, "stash", "list", "--format=%gd %H %gs");
    }
    const plain = command.replaceAll("'", "");
    if (
      plain === "git config --get-all remote.origin.fetch" ||
      plain === "git remote get-url origin" ||
      plain === "git rev-parse HEAD" ||
      plain === "git rev-parse stash@{0}" ||
      plain === "git rev-list --count refs/remotes/origin/main..HEAD" ||
      /^git ls-remote --heads origin refs\/heads\/[a-zA-Z0-9_/-]+$/.test(plain)
    ) {
      return git(cwd, ...plain.split(" ").slice(1));
    }
    throw new Error("Unexpected Git command in offline fixture");
  };
  service.clone = async ({ workdir, session, repoUrl, referenceRepo }) => {
    ensure(
      session &&
        workdir &&
        workdir === workspacePath(session) &&
        repoUrl === remote &&
        referenceRepo === source
    );
    await git(state, "clone", "--template=", "--no-local", "--reference", source, remote, workdir);
    return { workdir, session };
  };
  service.branchWithoutSession = async ({ session, branch }) => {
    const workdir = workspacePath(session);
    ensure(branch === CONTROL);
    await git(workdir, "checkout", "-b", branch);
    return { branch, workdir };
  };
  service.getCurrentBranch = (dir) => git(dir, "branch", "--show-current");
  service.hasUncommittedChanges = async (dir) => Boolean(await git(dir, "status", "--porcelain"));
  service.fetchLatest = async (workdir) => {
    await git(workdir, "fetch", "--no-recurse-submodules", ORIGIN);
    return { workdir, updated: true };
  };
  service.smartSessionUpdate = async (workdir, branch, main) => {
    ensure((branch === DIRECT || branch === taskIdToBranchName(DISPATCH)) && main === MAIN);
    await git(workdir, ...COMMIT_ARGS.slice(0, 4), "merge", "--ff-only", REMOTE_MAIN);
    return { workdir, updated: true, skipped: false };
  };
  service.stashChanges = async (workdir) => {
    await git(
      workdir,
      ...COMMIT_ARGS.slice(0, 4),
      "stash",
      "push",
      "-m",
      SESSION_UPDATE_STASH_MESSAGE
    );
    return { workdir, stashed: true };
  };
  service.popStash = async (workdir) => {
    await git(workdir, "stash", "pop");
    return { workdir, stashed: true };
  };

  return {
    source,
    remote,
    workspacePath,
    service,
    seed,
    recovered,
    recoveredBranch,
    publish,
    async advance(changeInputs = false, sourceText = "new-main") {
      const version = changeInputs ? "1.0.1" : INITIAL;
      if (changeInputs) manifest(version);
      const next = await revision(changeInputs ? "refresh" : sourceText, version);
      await publish(source, MAIN);
      return next;
    },
    async verify(dir: string, branch: string, expected: typeof seed, main = expected) {
      ensure((await head(dir)) === expected.commit);
      ensure((await git(dir, "branch", "--show-current")) === branch);
      ensure((await git(dir, REV, "--is-shallow-repository")) === "false");
      ensure((await git(dir, REV, REMOTE_MAIN)) === main.commit);
      ensure((await git(dir, "remote", "get-url", "--all", ORIGIN)) === remote);
      ensure((await git(dir, "remote", "get-url", "--push", "--all", ORIGIN)) === remote);
      if (branch === recoveredBranch) {
        ensure((await git(dir, REV, "@{upstream}")) === expected.commit);
        ensure((await git(dir, "merge-base", HEAD, REMOTE_MAIN)) === base.commit);
      }
      verifyOutputs(dir);
      ensure(read(dir, OUTPUT) === expected.output);
    },
    edit(dir: string) {
      writeFileSync(join(dir, USER_FILE), USER_EDIT);
    },
    async checkEdit(dir: string) {
      ensure(read(dir, USER_FILE) === USER_EDIT && (await git(dir, "stash", "list")) === "");
    },
    async stageManifest(dir: string) {
      const path = join(dir, MANIFEST);
      const original = read(dir, MANIFEST);
      const edit = original.replace(/^\{/, '{"description":"local change",');
      ensure(edit !== original);
      writeFileSync(path, edit);
      await git(dir, "add", "--", MANIFEST);
      ensure((await git(dir, "show", `:${MANIFEST}`)) === edit);
      return {
        async restoreOriginal() {
          ensure(read(dir, MANIFEST) === edit && (await git(dir, "stash", "list")) === "");
          ensure((await git(dir, "show", `HEAD:${MANIFEST}`)) === original);
          writeFileSync(path, original);
          await git(dir, "add", "--", MANIFEST);
          ensure((await git(dir, "status", "--porcelain")) === "");
        },
        async publishEdit() {
          // Keep the exact restored bytes in the private origin for the publication proof.
          ensure(read(dir, MANIFEST) === original && (await git(dir, "stash", "list")) === "");
          writeFileSync(path, edit);
          await commit(dir);
          ensure((await git(dir, "show", `HEAD:${MANIFEST}`)) === edit);
        },
      };
    },
    async userCommit(dir: string) {
      ensure(!lstatSync(join(dir, ".git/fixture-hook"), { throwIfNoEntry: false }));
      const prior = await head(dir);
      ensure((await commit(dir)) !== prior && read(dir, ".git/fixture-hook") === "ran");
      ensure((await git(dir, "show", `HEAD:${USER_FILE}`)) === USER_EDIT);
      await publish(dir, DIRECT);
    },
  };
}

export type Project = Awaited<ReturnType<typeof createProject>>;
