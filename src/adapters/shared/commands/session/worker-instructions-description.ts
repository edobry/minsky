/**
 * The text of the `instructions` field of `session_generate_prompt` and `tasks_dispatch`
 * (mt#6236). A caller reads it while writing the worker's brief.
 */
export const WORKER_INSTRUCTIONS_DESCRIPTION =
  "Specific work instructions for the subagent. A ban in here carries its basis and an " +
  'explicit licence to falsify it ("do not attempt X because <the channel you checked>; if ' +
  "that basis doesn't hold, say so and proceed\"): bare, it strips the worker of standing to " +
  "correct you. Before you write that something is impossible or unavailable, run one search " +
  "for the capability itself, not the mechanism you already ruled out. If you call in a " +
  "stronger model because you are stuck, name its reporting register here: receipts " +
  "(narrated checkpoints, verification evidence inline, report before a consequential move), " +
  "whatever the model.";
