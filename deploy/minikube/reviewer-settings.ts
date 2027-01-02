#!/usr/bin/env bun
/**
 * Every setting and background job of the Reviewer, and what its pod does about each.
 *
 * The live Reviewer on the Mac takes its settings from `services/reviewer/.env.local` and
 * `scripts/local-start.ts`. The pod sees neither, so a setting that is missing here is a
 * function the pod does not have, and nothing says so. `reviewer-settings.test.ts` therefore
 * fails when the Reviewer reads a setting, or starts a job, that this file does not name.
 *
 * `.env.local` is not in the repository, so no test can see what is really set on the Mac.
 * Compare it before the move. This prints names, never values:
 *
 *   bun deploy/minikube/reviewer-settings.ts services/reviewer/.env.local
 */

/** What the pod does about one setting. */
export type Setting =
  /** Set to this value. `differs` says why, where a documented setting has another value. */
  | {
      value: string;
      differs?: string;
      /** Also reported when the Mac does not set it: this one exists only for a while. */
      temporary?: true;
    }
  /**
   * Read from the Secret `reviewer-env`, under the same name. The pod does not start without
   * it, unless it is `optional`.
   */
  | { secret: string; optional?: true }
  /** Set by another part of the chart or by the image, named here. */
  | { elsewhere: string }
  /** Not set, for this reason. */
  | { unset: string };

const each = (setting: Setting, ...names: string[]): Record<string, Setting> =>
  Object.fromEntries(names.map((name) => [name, setting]));

export const REVIEWER_SETTINGS: Record<string, Setting> = {
  // Which reviews, by which model.
  REVIEWER_PROVIDER: { value: "openai" },
  REVIEWER_OPENAI_AUTH: { value: "subscription" },
  REVIEWER_MODEL: { value: "gpt-6.2-sol" },
  // Without it, pull requests written together with an agent are skipped.
  MINSKY_REVIEWER_TIER2_ENABLED: { value: "true" },
  // Someone else's model reviews: ChatGPT what Claude wrote, and the other way round. When
  // one plan is used up or its sign-in is refused, the other one reviews.
  REVIEWER_ROUTE_BY_AUTHOR: { value: "true" },
  REVIEWER_ANTHROPIC_AUTH: { value: "subscription" },
  // Chosen by Eugene on 2026-12-22. Written out, so that a changed default changes nothing here.
  REVIEWER_MODEL_ANTHROPIC: { value: "claude-opus-5-6" },
  // When ChatGPT and Claude are out of usage, Gemini then Grok review on their CLI plans.
  REVIEWER_GOOGLE_AUTH: { value: "subscription" },
  REVIEWER_GROK_AUTH: { value: "subscription" },
  REVIEWER_MODEL_GOOGLE: { value: "gemini-4-neon-high" },
  REVIEWER_MODEL_GROK: { value: "grok-4.7" },
  CLAUDE_CODE_OAUTH_TOKEN: {
    secret: "Made with `claude setup-token`, valid for a year (CLAUDE-SIGN-IN.md)",
    optional: true,
  },
  ANTHROPIC_AUTH_TOKEN: { unset: "A sign-in for a gateway. It would take the place of the plan." },
  REVIEWER_MODEL_OPENAI: { unset: "REVIEWER_MODEL is ChatGPT's model already." },
  REVIEWER_CLAUDE_EFFORT: { unset: "The built-in value, as in the documented local setup." },
  // Chosen by Eugene on 2026-12-23. The way back is `unset`: the built-in value of 3 applies
  // then. Set to 1, the parts are reviewed one after another again.
  // Not measured: how many calls at once the Claude plan accepts, and the pod's memory with 5.
  // A part the plan refuses fails the whole split review or moves it to the other plan, so
  // such fallbacks on split reviews are the sign to lower the value. Each part is a `claude`
  // process of its own: see the sizing beside `resources` in chart.ts.
  REVIEWER_CHUNK_CONCURRENCY: {
    value: "5",
    differs:
      "The built-in value is 3. With it a review in 4 parts took 167 seconds, because the fourth part waited for one of the first three. The pod's memory peaked at 594 of 2560 MiB then, measured with 3 at a time, not with 5.",
  },
  // A change that can delete files or data, or migrates a database, gets a second, fresh review
  // before its approval counts. services/reviewer/src/diff-risk.ts says which changes those are.
  // This chart opts in. Only the exact string "true" enables the second review.
  // To restore the service default, set this value to "false" and deploy the reviewed change.
  REVIEWER_SECOND_REVIEW: { value: "true" },
  ...each(
    { unset: "The claude program gets the pod's usual surroundings, in /tmp." },
    "CLAUDE_CONFIG_DIR",
    "LC_ALL"
  ),
  ...each(
    {
      unset:
        "The agy and grok programs inherit these from the pod when they are set. Unset, each CLI uses its default under HOME.",
    },
    "XDG_CACHE_HOME",
    "XDG_DATA_HOME"
  ),
  ...each(
    {
      unset:
        "Metered. Reviews run on plans only, and the owner lock refuses to start beside a key.",
    },
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "GOOGLE_AI_API_KEY",
    "GOOGLE_GENERATIVE_AI_API_KEY",
    "GEMINI_API_KEY",
    "XAI_API_KEY",
    "CURSOR_API_KEY"
  ),

  // How a review works. The other flags of this family are experiments and are off, except the
  // comparison of two models below.
  REVIEWER_COMPOSITION_CONVERGENCE_ENABLED: { value: "true" },
  REVIEWER_STRUCTURAL_CLAIM_VERIFICATION_ENABLED: { value: "true" },
  REVIEWER_INCREMENTAL_DIFF_ENABLED: { value: "true" },
  ...each(
    { unset: "An experiment, off unless someone runs it." },
    "REVIEWER_DIFF_SCOPE_BOUNDED_ENABLED",
    "REVIEWER_MONOTONICITY_RECOVERY_ENABLED",
    "REVIEWER_REFUTATION_RECOVERY_ENABLED"
  ),
  // A running comparison: it reviews every second pull request that ChatGPT reviews. Owned by
  // the Reviewer supervisor, ends with the report of mt#6069. Not `differs`: the Mac has the same
  // value, and a change there has to show up in the comparison before the move.
  REVIEWER_EXPERIMENT_MODEL: { value: "gpt-6.1-terra", temporary: true },

  // The switches of the background jobs are written out, so that a changed default in the
  // code cannot turn one off or on. REVIEWER_JOBS below says why each is on or off.
  SWEEPER_ENABLED: { value: "true" },
  MERGE_STATE_SWEEPER_ENABLED: { value: "true" },
  PR_WATCH_ENABLED: { value: "true" },
  ASKS_RECONCILE_ENABLED: { value: "false" },
  FINDINGS_AGGREGATION_ENABLED: { value: "false" },
  TIMEOUT_REGIME_WATCH_ENABLED: { value: "false" },
  REVIEWER_BOOT_RECOVERY_ENABLED: { value: "true" },
  // The workspaces are on the Mac. Their records stay, so that the Mac can remove the folders.
  REVIEWER_WORKSPACE_CLEANUP: {
    value: "false",
    differs: "On the Mac the Reviewer can see the folders and removes them itself.",
  },

  // Identities and tokens.
  MINSKY_REVIEWER_APP_ID: { secret: "GitHub App" },
  MINSKY_REVIEWER_INSTALLATION_ID: { secret: "GitHub App" },
  MINSKY_REVIEWER_PRIVATE_KEY: { secret: "GitHub App" },
  MINSKY_REVIEWER_WEBHOOK_SECRET: { secret: "GitHub App" },
  MINSKY_PERSISTENCE_POSTGRES_URL: { secret: "The Reviewer's own database login" },
  REVIEWER_RETRIGGER_TOKEN: {
    secret: "mcp.auth.token of the Minsky config. Without it `reviewer.retrigger` is refused.",
  },
  // On the Mac both come from the Pulumi stack through the `pulumi` program.
  TELEGRAM_BOT_TOKEN: { secret: "Sends an incident to the principal's phone" },
  TELEGRAM_CHAT_ID: { secret: "Sends an incident to the principal's phone" },
  MINSKY_REVIEWER_PRIVATE_KEY_FILE: { unset: "The pod gets the key itself, not a path to it." },
  REVIEWER_EXPECTED_SUBJECT: { unset: "Only the one-time sign-in reads it (enrollment.ts)." },

  ...each(
    { elsewhere: "chart.ts" },
    "PATH",
    "PORT",
    "XDG_CONFIG_HOME",
    "MINSKY_LOG_MODE",
    "MINSKY_PERSISTENCE_BACKEND",
    "ADOPTION_SWEEPER_ENABLED",
    "REVIEWER_DRAIN_TIMEOUT_MS",
    "REVIEWER_STOP_LIMIT_SECONDS",
    "REVIEWER_EXCLUSIVE_SUBSCRIPTION",
    "MINSKY_REVIEWER_MIGRATIONS"
  ),
  MINSKY_BUILD_COMMIT: { elsewhere: "the image" },

  ...each(
    { unset: "Older names for MINSKY_PERSISTENCE_POSTGRES_URL." },
    "MINSKY_POSTGRES_URL",
    "MINSKY_SESSIONDB_POSTGRES_URL"
  ),
  MINSKY_AUTO_MIGRATE: { unset: "The Reviewer's login may not change the schema, only check it." },
  ...each(
    { unset: "The hosted Minsky server. The local Reviewer has none either." },
    "MINSKY_MCP_URL",
    "MINSKY_MCP_AUTH_TOKEN"
  ),
  ...each(
    { unset: "A second way to send alerts, off in the documented local setup." },
    "ALERT_SINK_TYPE",
    "ALERT_SINK_URL",
    "ALERT_SINK_SECRET"
  ),
  BRAINTRUST_API_KEY: {
    unset: "Copies each review's cost to an outside service. The database has the figures.",
  },
  REVIEWER_DISABLE_STALENESS_EXIT: { unset: "Turns itself off: the image has no checkout." },
  ...each(
    { unset: "Railway only. The pod has a grace period instead." },
    "RAILWAY_DEPLOYMENT_DRAINING_SECONDS",
    "RAILWAY_DEPLOYMENT_OVERLAP_SECONDS"
  ),
  ...each(
    { unset: "The built-in value, as in the documented local setup." },
    "LOG_LEVEL",
    "SWEEPER_INTERVAL_MS",
    "SWEEPER_BOOT_CATCHUP_ENABLED",
    "SWEEPER_REPO_OWNER",
    "SWEEPER_REPO_NAME",
    "MERGE_STATE_SWEEPER_INTERVAL_MS",
    "MERGE_STATE_SWEEPER_BOOT_CATCHUP_ENABLED",
    "MERGE_STATE_SWEEPER_GITHUB_TIMEOUT_MS",
    "PR_WATCH_POLL_INTERVAL_MS",
    "REVIEWER_MODEL_TIMEOUT_MS",
    "REVIEWER_GITHUB_TIMEOUT_MS",
    "REVIEWER_TOOLLOOP_RETRY_ON_TIMEOUT",
    "REVIEWER_TOOLLOOP_RETRY_TIMEOUT_MS",
    "REVIEWER_INFLIGHT_MARKER_TTL_MS",
    "REVIEWER_BOOT_RECOVERY_MAX_AGE_MS",
    "REVIEWER_BOOT_RECOVERY_MAX_ROWS",
    "REVIEWER_AUTH_HEALTH_FAILURE_THRESHOLD",
    "MINSKY_REVIEWER_WEBHOOK_EVENT_RETENTION_DAYS"
  ),
  ...each(
    { unset: "Belongs to a job that is off." },
    "ADOPTION_SWEEPER_INTERVAL_MS",
    "ADOPTION_SWEEPER_LOOKBACK_DAYS",
    "ASKS_RECONCILE_POLL_INTERVAL_MS",
    "FINDINGS_AGGREGATION_INTERVAL_MS",
    "FINDINGS_AGGREGATION_TOP_N",
    "FINDINGS_AGGREGATION_WINDOW_DAYS",
    "TIMEOUT_REGIME_WATCH_INTERVAL_MS",
    "TIMEOUT_REGIME_WATCH_WINDOW_DAYS",
    "TIMEOUT_REGIME_WATCH_CAP_MS",
    "TIMEOUT_REGIME_MAX_UNRECOVERED",
    "TIMEOUT_REGIME_MAX_P999_MS",
    "TIMEOUT_REGIME_MIN_RECOVERY_BP"
  ),
};

/** Every job `server.ts` starts, by the call that starts it. `by` is the setting that switches it. */
export const REVIEWER_JOBS: Record<string, { runs: boolean; by?: string; note: string }> = {
  recoverPendingReviews: {
    runs: true,
    by: "REVIEWER_BOOT_RECOVERY_ENABLED",
    note: "Repeats reviews that a restart interrupted.",
  },
  startSweeper: {
    runs: true,
    by: "SWEEPER_ENABLED",
    note: "Finds pull requests whose review was missed.",
  },
  startMergeStateSweeper: {
    runs: true,
    by: "MERGE_STATE_SWEEPER_ENABLED",
    note: "Records merges whose message from GitHub was missed.",
  },
  startPrWatchScheduler: { runs: true, by: "PR_WATCH_ENABLED", note: "Serves the PR watches." },
  setInterval: { runs: true, note: "Deletes stored webhook messages after 90 days." },
  "staleness.start": {
    runs: false,
    note: "Restarts onto new code of a checkout. A pod has none and gets a new image instead.",
  },
  startAdoptionSweeper: {
    runs: false,
    by: "ADOPTION_SWEEPER_ENABLED",
    note: "Needs the hosted Minsky server. Off on the Mac too.",
  },
  startAsksReconcileScheduler: {
    runs: false,
    by: "ASKS_RECONCILE_ENABLED",
    note: "Off in the documented local setup.",
  },
  startFindingsAggregationScheduler: {
    runs: false,
    by: "FINDINGS_AGGREGATION_ENABLED",
    note: "Off in the documented local setup.",
  },
  startTimeoutRegimeWatch: {
    runs: false,
    by: "TIMEOUT_REGIME_WATCH_ENABLED",
    note: "Off in the documented local setup.",
  },
};

const CLAUDE_ONLY = [
  "REVIEWER_ANTHROPIC_AUTH",
  "REVIEWER_MODEL_ANTHROPIC",
  "CLAUDE_CODE_OAUTH_TOKEN",
];

/**
 * What the chart puts into the Reviewer's container from this file. `withClaude` is false for
 * the lab (README.md), which cannot fetch the claude program and has no sign-in.
 */
export function reviewerEnvironment(withClaude: boolean) {
  const values: Record<string, string> = {};
  const secrets: { name: string; optional?: true }[] = [];
  for (const [name, setting] of Object.entries(REVIEWER_SETTINGS)) {
    if (!withClaude && CLAUDE_ONLY.includes(name)) continue;
    if ("value" in setting) values[name] = setting.value;
    if ("secret" in setting) secrets.push({ name, optional: setting.optional });
  }
  if (!withClaude) values.REVIEWER_ROUTE_BY_AUTHOR = "false";
  return { values, secrets };
}

/** Says where a file could not be read as settings, never what stands there. */
export class UnreadableSettings extends Error {}

/**
 * The settings in a dotenv file. The live file can hold keys, also over several lines, so a
 * line that is not clearly a setting stops the reading. Taken for a name, part of a key
 * would be printed.
 */
export function parseSettings(text: string): Map<string, string> {
  const found = new Map<string, string>();
  const lines = text.split(/\r?\n/);
  for (let at = 0; at < lines.length; at++) {
    const line = lines[at].trim();
    if (line === "" || line.startsWith("#")) continue;
    const first = at + 1;
    const match = /^(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*([^=].*)?$/.exec(line);
    if (!match) throw new UnreadableSettings(`Line ${first} is not a setting`);
    let value = match[2] ?? "";
    const quote = /^["'`]/.exec(value)?.[0];
    if (quote) {
      while (value.indexOf(quote, 1) < 0) {
        if (++at >= lines.length)
          throw new UnreadableSettings(`The quote that begins in line ${first} has no end`);
        value += `\n${lines[at]}`;
      }
      value = value.slice(1, value.indexOf(quote, 1));
    } else value = value.replace(/\s+#.*$/, "");
    found.set(match[1], value);
  }
  return found;
}

export interface Difference {
  name: string;
  /** Never holds a value of the compared file. */
  text: string;
  /** False when this file already gives the reason. */
  open: boolean;
}

/** Where a dotenv file and the pod differ. */
export function differences(live: Map<string, string>, settings = REVIEWER_SETTINGS): Difference[] {
  // Unset is how an experiment ends. The other values are written out here on purpose, also where
  // the Mac relies on a default, so only a temporary one is missed.
  const ended = Object.entries(settings).flatMap(([name, setting]): Difference[] =>
    "value" in setting && setting.temporary && !live.get(name)
      ? [{ name, open: true, text: "set in the pod, but no longer on the Mac" }]
      : []
  );
  const compared = [...live].flatMap(([name, value]): Difference[] => {
    const setting = settings[name];
    if (!setting) {
      // The end of a key can have the form of a setting, such as "AB12=". A name is shown
      // only when it can be nothing else.
      const shown = value !== "" && /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$/.test(name);
      return [
        {
          name: shown ? name : "(name not shown)",
          open: true,
          text: "the chart does not know this setting",
        },
      ];
    }
    if ("unset" in setting)
      return value === "" ? [] : [{ name, open: true, text: `not in the pod: ${setting.unset}` }];
    if ("secret" in setting)
      return [{ name, open: false, text: "from the Secret in the pod, not compared" }];
    if (!("value" in setting) || setting.value === value) return [];
    return [
      {
        name,
        open: setting.differs === undefined,
        text: `another value in the pod${setting.differs ? `: ${setting.differs}` : ""}`,
      },
    ];
  });
  // Set to nothing is unset, and reported once.
  return [...compared.filter(({ name }) => !ended.some((one) => one.name === name)), ...ended];
}

/** What the command prints and its exit code: 0 nothing open, 1 something open, 2 not compared. */
export async function report(path: string | undefined): Promise<{ text: string; exit: number }> {
  if (!path)
    return { text: "Usage: bun reviewer-settings.ts <.env.local of the live Reviewer>", exit: 2 };
  let content: string;
  try {
    content = await Bun.file(path).text();
  } catch {
    // intentional-swallow: only this fixed text leaves the program, never an error's own words.
    return { text: "Cannot read the file. Nothing was compared.", exit: 2 };
  }
  try {
    const found = differences(parseSettings(content));
    const open = found.filter((entry) => entry.open).length;
    const lines = found.map((e) => `${e.open ? "OPEN " : "known"} ${e.name}: ${e.text}`);
    return { text: [...lines, `${open} open`].join("\n"), exit: open ? 1 : 0 };
  } catch (error) {
    const where = error instanceof UnreadableSettings ? error.message : "Unexpected error";
    return { text: `${where}. Nothing was compared.`, exit: 2 };
  }
}

if (import.meta.main) {
  const { text, exit } = await report(Bun.argv[2]);
  await Bun.write(Bun.stdout, `${text}\n`);
  process.exit(exit);
}
