/**
 * Which skills a piece of guidance text sends its reader to.
 *
 * Three written forms count, because all three tell an agent "there is a skill
 * with this name here":
 *
 *   - a slash command in backticks: `/plan-task`, `/implement-task mt#1`
 *   - a compiled skill file: `.claude/skills/git-safety/SKILL.md`
 *   - a hyphenated name followed by the word "skill": "the git-safety skill"
 *
 * A URL path (`/health`, `/agents/<id>`) is not a slash command: it either sits
 * behind other text inside the backticks or continues with another slash. An
 * unhyphenated word before "skill" ("the next skill") is prose.
 */

const SLASH_COMMAND = /`\/([a-z][a-z0-9-]*)(?:\s[^`]*)?`/g;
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
