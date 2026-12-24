/**
 * The text of the `instructions` field of `session_generate_prompt` and `tasks_dispatch`
 * (mt#6236). A caller reads it while writing the worker's brief.
 */
export const WORKER_INSTRUCTIONS_DESCRIPTION = [
  "Specific work instructions for the subagent.",
  "Give every ban in here its basis and an explicit licence to falsify it",
  '("do not attempt X because <your basis>; if that basis doesn\'t hold, say so and proceed"):',
  "bare, it strips the worker of standing to correct you.",
  "Before you write a negative conclusion in here (blocked, unavailable, not there), run one",
  "search for the capability itself, not the mechanism you already ruled out.",
  'Name the channel you checked ("verified unavailable via <channel>"), never a bare "blocked".',
  "If this dispatch is an escalation to Opus (you are struggling: the same tool error twice,",
  "an architecture question you cannot resolve, multi-file reasoning that is not converging;",
  "or it is a deep investigation), name its reporting register here: receipts (narrated",
  "checkpoints, verification evidence inline, report before a consequential move), whatever",
  "the model tier.",
].join(" ");
