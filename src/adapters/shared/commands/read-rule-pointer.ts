/**
 * The MCP server and client can have different working directories. Neither is guaranteed
 * to contain the rule, even after `minsky init`.
 */
export function readRulePointer(name: string): string {
  return (
    `read the rule \`${name}\` if available (use the listed MCP tool \`rules_get\` or \`rules.get\` ` +
    `in the server's working directory or check \`.minsky/rules/${name}.mdc\` in your project)`
  );
}
