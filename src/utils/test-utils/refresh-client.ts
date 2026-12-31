import { safeShellQuote } from "@minsky/shared/exec";

// Synthetic values only. The tests check that even the fake's private fields stay out of reports.
export const PRIVATE = "fixture-private";
const OTHER = "abcdabcd-0000-4000-8000-00000000dddd";
const AUTH = { authMethod: "claude.ai", apiProvider: "firstParty" };
const SIGNED_IN = JSON.stringify({ loggedIn: true, ...AUTH, email: PRIVATE });

/** The client's own config file: `account` is signed in and its usage was read `ageMs` ago. */
export function usageCache(account: string, ageMs: number): string {
  return JSON.stringify({
    oauthAccount: { accountUuid: account },
    cachedUsageUtilization: {
      accountUuid: account,
      fetchedAtMs: Date.now() - ageMs,
      utilization: {
        limits: [
          {
            kind: "weekly_all",
            percent: 24,
            scope_key: null,
            resets_at: new Date(Date.now() + 86_400_000).toISOString().replace(/\.\d+Z$/, "Z"),
          },
        ],
      },
    },
  });
}

/**
 * One copyable executable for the refresh tests, including the code for every mode.
 * The real gate has already admitted this process. Answer plain status in place. A tier,
 * a state change or an unfamiliar mode goes through the original program with the same
 * PID and arguments. In Bun's -e form, $0 occupies the script's slot in process.argv.
 */
export function refreshClientProgram(bun: string, clockShift: string): string {
  return `#!/bin/sh
# The read is only a probe. Redirect it before opening mode so only the client reports errors.
if [ "$1" = auth ] && [ ! -e "$HOME/tier" ] && IFS= read -r mode 2>/dev/null < "$HOME/mode"; then
  case "$mode" in
    normal|model|nonzero|invalid|drift|hang|linger|foreign|delay:*)
      printf '1\\n' >> "$HOME/launches" || exit 1
      printf '%s\\n' ${safeShellQuote(SIGNED_IN)}
      exit $?
      ;;
  esac
fi
exec ${safeShellQuote(bun)} --no-env-file -e ${safeShellQuote(clockShift + FAKE)} "$0" "$@"
`;
}

// The fake client: `auth status` signs in. Usage behaves according to the mode file.
const FAKE = `
import { appendFileSync, existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
const h = process.env.HOME;
appendFileSync(h + "/launches", "1\\n");
const argv = process.argv.slice(2);
// The version this program reports: the "version" file, or the lowest accepted one.
if (argv[0] === "--version") {
  let version = "2.1.353";
  try { version = readFileSync(h + "/version", "utf8").trim(); } catch {}
  let how = "";
  try { how = readFileSync(h + "/mode", "utf8").trim(); } catch {}
  // "version-slow": the first start of a new file takes longer than the read waits.
  if (how === "version-slow") {
    // A private ready signal for the test. The version command stays silent on stdout.
    writeFileSync(2, "V");
    await Bun.sleep(30000);
  }
  // "version-crash": the program ends abnormally, as a half-written file can.
  if (how === "version-crash") process.exit(7);
  // "version-repoint": the install changes its link once more while the version is read.
  if (how === "version-repoint") { rmSync(h + "/claude"); symlinkSync(h + "/client-next", h + "/claude"); }
  console.log(version + " (Claude Code)");
  process.exit(0);
}
// Optional synthetic plan tier reported by "auth status".
let planTier;
try { planTier = readFileSync(h + "/tier", "utf8").trim(); } catch {}
const mode = readFileSync(h + "/mode", "utf8").trim();
// Another client signed in to the same account refreshes the shared usage cache.
const otherClientWrites = (at) => {
  const path = h + "/.claude.json";
  const next = JSON.parse(readFileSync(path, "utf8"));
  next.cachedUsageUtilization.fetchedAtMs = at;
  writeFileSync(path, JSON.stringify(next));
};
if (argv[0] === "auth") {
  // "self-update": the install re-points its link at a newer program during the sign-in check.
  if (mode === "self-update") { rmSync(h + "/claude"); symlinkSync(h + "/client-next", h + "/claude"); }
  // "auth-hang": the sign-in check gives no answer in time. "auth-text": one that is no JSON.
  if (mode === "auth-hang") await Bun.sleep(30000);
  if (mode === "auth-text") { console.log("${PRIVATE} rendered text"); process.exit(0); }
  if (mode === "interactive") otherClientWrites(Date.now());
  // Newer than the cache the check started from, but from before the check.
  if (mode === "interactive-before") otherClientWrites(Date.now() - 60_000);
  console.log(JSON.stringify({ loggedIn: !mode.startsWith("signout"), ...${JSON.stringify(AUTH)}, planTier, email: "${PRIVATE}" }));
  // "signout-hang": the answer is complete, but the client does not exit.
  if (mode === "signout-hang") await Bun.sleep(30000);
  // "switch": another account signs in between "auth status" and "/usage".
  if (mode === "switch") {
    const path = h + "/.claude.json";
    const next = JSON.parse(readFileSync(path, "utf8"));
    next.oauthAccount.accountUuid = next.cachedUsageUtilization.accountUuid = "${OTHER}";
    writeFileSync(path, JSON.stringify(next));
  }
  process.exit(0);
}
if (argv.at(-1) !== "/usage" || !argv.includes("--max-turns") || argv[argv.indexOf("--tools") + 1] !== "") process.exit(9);
if (mode === "hang") await Bun.sleep(30000);
// "delay:<ms>": the usage command is slow to produce its first output.
if (mode.startsWith("delay:")) await Bun.sleep(Number(mode.slice(6)));
const config = h + "/.claude.json";
const body = JSON.parse(readFileSync(config, "utf8"));
if (mode !== "invalid") body.cachedUsageUtilization.fetchedAtMs = Date.now();
// "foreign": another account signs in while the usage command runs.
if (mode === "foreign") body.oauthAccount.accountUuid = body.cachedUsageUtilization.accountUuid = "${OTHER}";
writeFileSync(config, JSON.stringify(body));
if (mode === "invalid") { console.log("${PRIVATE} rendered text"); process.exit(0); }
const result = { type: "result", subtype: "success", is_error: false, num_turns: mode === "model" ? 1 : 0,
  total_cost_usd: 0, modelUsage: {}, usage: { input_tokens: 0, output_tokens: 0 }, duration_api_ms: 0,
  local_command: "usage", result: "${PRIVATE}", session_id: "${PRIVATE}" };
if (mode === "drift") { delete result.local_command; result.localCommand = "usage"; }
console.log(JSON.stringify(result));
// "linger": the result is complete, then the client does not exit until it is let go. The end of
// the wait is there only so that no client outlives a test that went wrong.
if (mode === "linger") {
  const giveUpAt = performance.now() + 30000;
  while (!existsSync(h + "/let-go") && performance.now() < giveUpAt) await Bun.sleep(5);
}
process.exit(mode === "nonzero" ? 3 : 0);
`;
