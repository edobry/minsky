/**
 * How a tool's text points to a rule (mt#6236). The text is served to clients that have no
 * Minsky checkout, so it names the rule and both ways to read it.
 */
export function readRulePointer(name: string): string {
  return `read the rule \`${name}\` (with \`rules_get\`, or at \`.minsky/rules/${name}.mdc\`)`;
}
