/**
 * Strip ANSI CSI escape sequences (`ESC [ <digits;> <letter>`) from bun test output.
 *
 * Bun colorizes its reporter whenever a child process inherits a FORCE_COLOR-set
 * environment (agent sessions set it), and the anchored line-matching regexes in
 * the test-runner scripts would silently stop matching (mt#3075). Stripping first
 * makes the parsers agnostic to colorization; it is a no-op on already-plain output.
 *
 * Deliberately narrower than `@minsky/shared/strip-ansi`, which also handles OSC
 * sequences and private-parameter CSI (`ESC[?25l`): the fail-closed gate's matching
 * behavior is kept exactly as it was when this was inlined in two scripts.
 */
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex -- deliberately matching the ESC (0x1B) CSI sequences bun's colorized reporter emits
  return text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
}
