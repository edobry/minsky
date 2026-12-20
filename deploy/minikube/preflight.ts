export type Role = "ops" | "reviewer";
export interface Database {
  host: string;
  port: number;
}

// Serialized into the pod command. Keep this pure and self-contained so that the
// chart and the deployed guard use the same decision without shipping a second image.
export function admit(role: Role, host: string, port: number, dsn: string, data: unknown): boolean {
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
    return ["clientId", "hostId", "refreshToken"].every(
      (key) => typeof fields[key] === "string" && fields[key].trim().length > 0
    );
  }
  const job = fields["package-lifecycle"];
  if (Object.keys(fields).length !== 1 || !job || typeof job !== "object") return false;
  const { lastStartedAt, lastRunAt, lastErrorAt } = job as Record<string, unknown>;
  if (typeof lastStartedAt !== "string" || typeof lastRunAt !== "string") return false;
  const start = Date.parse(lastStartedAt);
  const end = Date.parse(lastRunAt);
  return (
    end >= start &&
    (lastErrorAt === null || (typeof lastErrorAt === "string" && Date.parse(lastErrorAt) < start))
  );
}

export function guardedCommand(role: Role, db: Database, command: string[]) {
  const reviewer = role === "reviewer";
  const directory = reviewer ? "/state/minsky" : "/state/ops";
  const file = reviewer ? "reviewer-siwc.json" : "loops.json";
  // Pass the program as sh's $0, never interpolate a Secret into a shell
  // command. Recheck each container start and exec Bun as PID 1.
  const program = `
 import {lstatSync,readFileSync} from "node:fs";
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
   if (!admit(role,host,Number(port),process.env.MINSKY_PERSISTENCE_POSTGRES_URL,JSON.parse(readFileSync(path,"utf8")))) fail();
 } catch { fail() }`;
  return [
    "/bin/sh",
    "-ec",
    `bun -e "$0" ${db.host} ${db.port} ${role}\nexec "$@"`,
    program,
    ...command,
  ];
}
