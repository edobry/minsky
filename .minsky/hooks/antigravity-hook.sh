#!/bin/sh
# Starts Minsky's checks for one Antigravity event. `.agents/hooks.json` calls it as
#   sh ./minsky-hook.sh <event> <seconds>
#
# Antigravity goes on as if nothing was said when a hook crashes, runs out of time or prints no
# valid answer. So this script always ends with exit 0 and an answer: a tool call that could not
# be checked is refused with the reason, and every other event goes on.

event=$1
seconds=$2
here=$(cd "$(dirname "$0")" && pwd)

not_checked() {
  if [ "$event" = PreToolUse ]; then
    printf '{"decision":"deny","reason":"Minsky could not check this call: %s. The call was refused. Tell the user: running bun install and then bun run src/cli.ts compile in this checkout repairs a missing or outdated file, and setting enabled to false in .agents/hooks.json switches the checks off."}\n' "$1"
  else
    echo '{}'
  fi
  exit 0
}

# An app started from the Dock may not have Bun on its path.
bun=$(command -v bun 2>/dev/null)
for candidate in "${BUN_INSTALL:-$HOME/.bun}/bin/bun" "$HOME/.bun/bin/bun" /opt/homebrew/bin/bun /usr/local/bin/bun; do
  [ -n "$bun" ] && break
  [ -x "$candidate" ] && bun=$candidate
done
[ -n "$bun" ] || not_checked "Bun was not found"

bridge="$here/../.codex/hooks/antigravity-bridge.ts"
[ -f "$bridge" ] || not_checked ".codex/hooks/antigravity-bridge.ts is missing"

# The bridge stops a slow check by itself. The alarm is for a bridge that hangs, and it ends
# before Antigravity's own limit, after which the call would go through unchecked.
if command -v perl >/dev/null 2>&1; then
  answer=$(perl -e 'alarm shift; exec @ARGV' "$seconds" "$bun" "$bridge" "$event" "$here/minsky-hooks.json")
else
  answer=$("$bun" "$bridge" "$event" "$here/minsky-hooks.json")
fi
status=$?
[ "$status" -eq 0 ] || not_checked "the program that runs the checks ended with code $status"

case $answer in
  "{"*"}") printf '%s\n' "$answer" ;;
  *) not_checked "the program that runs the checks gave no answer" ;;
esac
