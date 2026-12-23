export type Role = "ops" | "reviewer";
export interface Database {
  host: string;
  port: number;
}

// Serialized into the pod command. Keep this pure and self-contained so that the
// chart and the deployed guard use the same decision without shipping a second image.
export function admit(
  role: Role,
  host: string,
  port: number,
  dsn: string,
  data: unknown,
  validation: "cold" | "locked" = "cold"
): boolean {
  if (!URL.canParse(dsn) || /[\s\\]/.test(dsn)) return false;
  const url = new URL(dsn);
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !url.username ||
    !url.password ||
    url.hostname !== host ||
    Number(url.port || 5432) !== port ||
    url.pathname.length < 2 ||
    url.search !== "?sslmode=verify-full" ||
    url.hash
  )
    return false;
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  const fields = data as Record<string, unknown>;
  if (role === "reviewer") {
    return (
      fields.clientId !== "dynamic_agent_client" &&
      Number.isFinite(fields.expiresAtMs) &&
      typeof fields.scope === "string" &&
      fields.scope.split(" ").includes("chatgpt.tokens.use.direct") &&
      ["clientId", "hostId", "accessToken", "refreshToken"].every(
        (key) => typeof fields[key] === "string" && fields[key].trim().length > 0
      )
    );
  }
  const job = fields["package-lifecycle"];
  if (Object.keys(fields).length !== 1 || !job || typeof job !== "object") return false;
  const { lastStartedAt, lastRunAt, lastErrorAt } = job as Record<string, unknown>;
  if (typeof lastStartedAt !== "string" || !Number.isFinite(Date.parse(lastStartedAt)))
    return false;
  if (
    [lastRunAt, lastErrorAt].some(
      (t) => t !== null && (typeof t !== "string" || !Number.isFinite(Date.parse(t)))
    )
  )
    return false;
  // A launcher cannot distinguish first transfer from an interrupted writer.
  // Only the locked application's private receipt can authorize recovery.
  if (validation === "locked") return true;
  if (typeof lastRunAt !== "string") return false;
  const start = Date.parse(lastStartedAt);
  const end = Date.parse(lastRunAt);
  return (
    end >= start &&
    (lastErrorAt === null || (typeof lastErrorAt === "string" && Date.parse(lastErrorAt) < start))
  );
}

// Both the deployed entry point and the isolated validator checks supply
// lstatSync and readFileSync in scope. No fixture enters the command builder.
export function validatorProgram(role: Role) {
  const reviewer = role === "reviewer";
  const directory = reviewer ? "/state/minsky" : "/state/ops";
  const file = reviewer ? "reviewer-siwc.json" : "loops.json";
  return `
 const admit=${admit.toString()};
 const fail=()=>{console.error("Handoff state or DB configuration rejected");process.exit(1)};
 try {
   const dir="${directory}";
   const path=dir+"/${file}";
   const parent=lstatSync(dir);
   const entry=lstatSync(path);
   if (!parent.isDirectory() || parent.uid!==10001 || (parent.mode&0o7777)!==0o700 ||
       !entry.isFile() || entry.nlink!==1 || entry.uid!==10001 || ${reviewer ? "(entry.mode&0o7777)!==0o600" : "(entry.mode&0o022)!==0"}) fail();
   const [,host,port,role]=Bun.argv;
   const raw=readFileSync(path);
   if (!admit(role,host,Number(port),process.env.MINSKY_PERSISTENCE_POSTGRES_URL,JSON.parse(raw.toString("utf8")),"locked")) fail();
   if (role==="ops") process.stdout.write(new Bun.CryptoHasher("sha256").update(raw).digest("hex"));
 } catch { fail() }`;
}

/**
 * After a restart of the cluster everything starts at once, and the database last. Ops would
 * fail its first job then and try again only a quarter of an hour later. The Service answers
 * only once the database is ready. If it never is, the pod fails and Kubernetes starts it again.
 */
export function waitProgram(seconds = 120, address = "const [,host,port]=Bun.argv;", code = 1) {
  return `
 const until=Date.now()+${seconds * 1000};
 ${address}
 const open=()=>new Promise((done)=>{
   const socket=connect({host,port:Number(port),timeout:2000},()=>{socket.destroy();done(true)});
   for (const event of ["error","timeout"]) socket.on(event,()=>{socket.destroy();done(false)});
 });
 while (!(await open())) {
   if (Date.now()>until) {console.error("The database does not answer");process.exit(${code})}
   await Bun.sleep(1000);
 }`;
}

export function guardedCommand(role: Role, db: Database, command: string[]) {
  // sh's $0 carries a fixed filesystem import and the validator. Recheck on
  // every container start, then replace the shell so Bun receives SIGTERM.
  const program = `
 import {connect} from "node:net";
 import {lstatSync,readFileSync} from "node:fs";${waitProgram()}${validatorProgram(role)}`;
  const reviewer = role === "reviewer";
  const check = `bun -e "$0" ${db.host} ${db.port} ${role}`;
  // Preserve a failed assignment's exit status. A combined export would mask
  // the check's failure. mt#5581 compares this digest under the lifetime lock.
  const gate = reviewer
    ? check
    : `snapshot=$(${check}) || exit 1
test "\${#snapshot}" -eq 64 || exit 1
export OPS_REQUIRED_STATE_SHA256="$snapshot"`;
  return ["/bin/sh", "-ec", `${gate}\nexec "$@"`, program, ...command];
}
