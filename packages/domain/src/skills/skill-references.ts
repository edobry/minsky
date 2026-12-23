/**
 * Which skills a piece of guidance text sends its reader to.
 *
 * Three written forms count, because all three tell an agent "there is a skill
 * with this name here":
 *
 *   - a slash command: `/plan-task`, `/implement-task mt#1`, and every name of
 *     a chain such as `/create-task → /plan-task → /implement-task`, whether
 *     the chain sits in backticks, in a fenced block or in plain text
 *   - a compiled skill file: `.claude/skills/git-safety/SKILL.md`
 *   - a hyphenated name followed by the word "skill": "the git-safety skill"
 *
 * ## What makes a `/name` a slash command
 *
 * Its position, not its surroundings: it opens a backtick span, opens a line,
 * or follows an arrow. A URL path does none of these. `GET /health` and
 * `cd /tmp` sit behind other text, `'/api'` behind a quote,
 * `${PREFIX}/users` behind a brace, and `/agents/<id>` or `/usr/bin/env`
 * continue with another slash.
 *
 * The scan errs towards finding too much. A path that does open a line is
 * reported as a skill and fails the reference test loudly, where it can be
 * excused by name; a skill name that is missed fails nothing.
 */

/** What may stand between the start of a line and a slash command on it. */
const LINE_LEAD = "^[ \\t>*+-]*";
/** An arrow between the steps of a chain. */
const ARROW = "→|->|=>";

const SLASH_COMMAND = new RegExp(
  `(?<=(?:${LINE_LEAD}|\`|${ARROW})[ \\t]*)/([a-z][a-z0-9-]*)(?![\\w/-]|\\.\\w)`,
  "gm"
);
const SKILL_FILE = /skills\/([a-z][a-z0-9-]*)\/SKILL\.md/g;
const NAMED_SKILL = /\b([a-z][a-z0-9]*(?:-[a-z0-9]+)+)`? skill\b/g;

/** Skill names the text refers to, sorted, each once. */
export function findSkillReferences(text: string): string[] {
  const names = new Set<string>();
  for (const pattern of [SLASH_COMMAND, SKILL_FILE, NAMED_SKILL]) {
    for (const match of text.matchAll(pattern)) {
      if (match[1]) names.add(match[1]);
    }
  }
  return [...names].sort();
}
