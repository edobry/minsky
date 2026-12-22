import { basename } from "node:path";
import { requireValid } from "./recovery";

const cli = "/usr/local/bin/docker";
const image = "pgvector/pgvector:pg17";
const serverUser = "postgres";
const socket = "/tmp";
export const volumeRoot = "/var/lib/postgresql/data";

// A named volume and not a bind mount. Docker Desktop reports bind-mounted files
// as owned by whichever user asks, so PostgreSQL could not check its own data
// directory. It was also slower: 23 s for the first recovery of a 1 GiB copy.
export function isolation(run: string) {
  return [
    ...["--label", "minsky.task=mt5741", "--label", `minsky.run=${run}`],
    ...["--pull", "never", "--network", "none"],
    ...["--cpus", "2", "--memory", "1g", "--pids-limit", "256"],
    ...["--cap-drop", "ALL", "--security-opt", "no-new-privileges"],
    ...["--read-only", "--tmpfs", socket, "--user", serverUser],
    ...["--volume", `${run}:${volumeRoot}`],
  ];
}

// One disposable server. The run name is the private directory's own unique name,
// and only containers and the volume carrying it are ever stopped or removed.
export class ReplayServer {
  private readonly run: string;
  private readonly env: Record<string, string>;
  private pinned = "";
  private child?: Bun.Subprocess;
  private interrupted = false;

  constructor(
    private readonly root: string,
    private readonly timeout: () => number
  ) {
    this.run = basename(root);
    requireValid(/^minsky-verify-[A-Za-z0-9]{6}$/.test(this.run));
    this.env = { PATH: "/usr/bin:/bin", HOME: root, DOCKER_HOST: "unix:///var/run/docker.sock" };
  }

  private docker(...args: string[]) {
    requireValid(!this.interrupted);
    return this.command(args);
  }

  private command(args: string[]) {
    const result = Bun.spawnSync([cli, ...args], {
      env: this.env,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: this.timeout(),
      maxBuffer: 1024 ** 2,
    });
    if (result.exitCode !== 0) throw Error("docker");
    return result.stdout.toString("utf8").trim();
  }

  // Resolve the local tag once, so every later step uses the same image.
  versions() {
    this.pinned = this.docker("image", "inspect", "--format", "{{.Id}}", image);
    requireValid(/^sha256:[0-9a-f]{64}$/.test(this.pinned));
    this.docker("volume", "create", "--label", "minsky.task=mt5741", this.run);
    const report = 'for tool in postgres psql pg_isready; do "$tool" --version; done';
    const args = ["--rm", ...isolation(this.run), "--entrypoint", "/bin/sh"];
    return this.docker("run", ...args, this.pinned, "-ec", report).split("\n");
  }

  // Verify the copy that will be replayed, not only the one it was made from.
  async stage() {
    // Read past the end marker. The sender fails if its last padded block is refused.
    const load = `tar -xf - -C ${volumeRoot}
cat > /dev/null
pg_verifybackup -q -n -i postgresql.conf -i pg_hba.conf ${volumeRoot}/base`;
    const pack =
      'set -o pipefail; /usr/bin/tar -b 2048 --no-xattrs --no-mac-metadata -cf - -C "$0" base wal | "$@"';
    const args = ["--rm", "-i", ...isolation(this.run), "--entrypoint", "/bin/sh"];
    const status = await this.spawn(
      ["/bin/bash", "-c", pack, this.root, cli, "run", ...args, this.pinned, "-ec", load],
      this.timeout()
    ).exited;
    requireValid(status === 0 && !this.interrupted);
  }

  private spawn(argv: string[], timeout?: number) {
    requireValid(!this.interrupted);
    const child = Bun.spawn(argv, {
      env: this.env,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      ...(timeout ? { timeout } : {}),
    });
    this.child = child;
    return child;
  }

  // Attached, so the client relays signals and reports PostgreSQL's own status.
  start() {
    const args = ["--name", this.run, ...isolation(this.run), "--entrypoint", serverUser];
    this.spawn([cli, "run", ...args, this.pinned, "-D", `${volumeRoot}/base`]);
  }

  // The loop around this bounds a slow or not yet created container.
  ready() {
    const probe = Bun.spawnSync(
      [cli, "exec", this.run, "pg_isready", "-q", "-t", "1", "-h", socket],
      { env: this.env, timeout: 2000, stdio: ["ignore", "ignore", "ignore"] }
    );
    if (probe.exitCode === 0) return true;
    requireValid(probe.exitCode === null || probe.exitCode === 1 || probe.exitCode === 2);
    requireValid(this.child?.exitCode === null && !this.interrupted);
    return false;
  }

  query(database: string, sql: string) {
    const login = ["-h", socket, "-U", serverUser, "-d", database];
    const options = ["-XwAtq", "-v", "ON_ERROR_STOP=1"];
    return this.docker("exec", this.run, "psql", ...options, ...login, "-c", sql);
  }

  readonly interrupt = () => {
    this.interrupted = true;
    this.child?.kill("SIGINT");
  };

  async stop() {
    const child = this.child;
    requireValid(child);
    if (child.exitCode === null) child.kill("SIGINT");
    const status = await Promise.race([
      child.exited,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 30000).unref()),
    ]);
    requireValid(status === 0);
  }

  // Runs after success, refusal and interruption. A leftover is a failure.
  discard() {
    const mine = ["ps", "-aq", "--no-trunc", "--filter", `label=minsky.run=${this.run}`];
    const ids = this.command(mine).split("\n").filter(Boolean);
    if (ids.length > 0) this.command(["rm", "-f", ...ids]);
    const volumes = ["volume", "ls", "-q", "--filter", `name=^${this.run}$`];
    if (this.command(volumes) === this.run) this.command(["volume", "rm", this.run]);
    requireValid(this.command(mine) === "" && this.command(volumes) === "");
  }
}
