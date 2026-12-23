export type Role = "ops" | "reviewer";
export interface Database {
  host: string;
  port: number;
}

// Serialized into the pod command, as `admit` is. Keep both pure so that the chart and the
// deployed guard use the same decision without shipping a second image.
export function validUrl(dsn: string, host: string, port: number): boolean {
  if (!URL.canParse(dsn) || /[\s\\]/.test(dsn)) return false;
  const url = new URL(dsn);
  return Boolean(
    ["postgres:", "postgresql:"].includes(url.protocol) &&
      url.username &&
      url.password &&
      url.hostname === host &&
      Number(url.port || 5432) === port &&
      url.pathname.length >= 2 &&
      url.search === "?sslmode=verify-full" &&
      !url.hash
  );
}

export function admit(role: Role, host: string, port: number, dsn: string, data: unknown): boolean {
  if (!validUrl(dsn, host, port)) return false;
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
export function validatorProgram() {
  return `
 const validUrl=${validUrl.toString()};
 const admit=${admit.toString()};
 const fail=()=>{console.error("Handoff state or DB configuration rejected");process.exit(1)};
 try {
   const dir="/state/minsky";
   const path=dir+"/reviewer-siwc.json";
   const parent=lstatSync(dir);
   const entry=lstatSync(path);
   if (!parent.isDirectory() || parent.uid!==10001 || (parent.mode&0o7777)!==0o700 ||
       !entry.isFile() || entry.nlink!==1 || entry.uid!==10001 || (entry.mode&0o7777)!==0o600) fail();
   const [,host,port]=Bun.argv;
   const data=JSON.parse(readFileSync(path).toString("utf8"));
   if (!admit("reviewer",host,Number(port),process.env.MINSKY_PERSISTENCE_POSTGRES_URL,data)) fail();
 } catch { fail() }`;
}

function addressProgram() {
  return `
 const validUrl=${validUrl.toString()};
 if (!validUrl(process.env.MINSKY_PERSISTENCE_POSTGRES_URL??"",Bun.argv[1],Number(Bun.argv[2]))) {
   console.error("Handoff DB configuration rejected");process.exit(1)
 }`;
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
  // sh's $0 carries a fixed filesystem import and the check. Run it on every container
  // start, then replace the shell so Bun receives SIGTERM.
  // Ops checks the address of its database and waits for it. Its schedule was checked for the
  // move from the Mac (install-services.ts), and holds a record for each job since then.
  const reviewer = role === "reviewer";
  const files = reviewer
    ? `
 import {lstatSync,readFileSync} from "node:fs";`
    : "";
  const checks = reviewer ? validatorProgram() : addressProgram();
  const program = `
 import {connect} from "node:net";${files}${waitProgram()}${checks}`;
  const check = `bun -e "$0" ${db.host} ${db.port}`;
  return ["/bin/sh", "-ec", `${check}\nexec "$@"`, program, ...command];
}
