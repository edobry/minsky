#!/bin/bash
# The Ops opt-in accepts a range of Claude Code versions and keeps a working client.
# Run from the repository root. Isolated HOME and a fake client; needs only Bun.
set -euo pipefail
umask 077
root=$(mktemp -d "${TMPDIR:-/tmp}/capacity-ops-setting.XXXXXXXX")
trap 'rm -rf "$root"' EXIT
state="$root/.local/state/minsky/conductor"
mkdir -p "$state"
chmod 700 "$state"
client() {
  printf '#!/bin/sh\necho "%s (Claude Code)"\n' "$1" >"$root/claude"
  chmod 700 "$root/claude"
}
# Extra arguments are environment assignments for the preparation.
prepare() {
  env -i HOME="$root" BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 PATH=/usr/bin:/bin BUN_BIN="$(command -v bun)" CLAUDE_BIN="$root/claude" "$@" \
    bash scripts/prepare-capacity-sampler.sh --ops 2>"$root/err"
}
refused() {
  if prepare "$@"; then
    echo "FAIL: the preparation replaced a working client" >&2
    exit 1
  fi
  grep -q '^Not written' "$root/err"
}
# The recorded version, or the reason no client is recorded.
setting() {
  bun --no-env-file -e '
    const setting = JSON.parse(await Bun.file(process.argv[1]).text());
    console.log(setting.pin?.[2] ?? setting.disabled);
  ' "$state/ops.json"
}

client 2.1.353
prepare
test "$(setting)" = 2.1.353
client 2.1.357
prepare
test "$(setting)" = 2.1.357
test "$(stat -f %Lp "$state/ops.json")" = 600
echo 'PASS the lowest accepted version and a later release of the same major version are recorded'

kept=$(cat "$state/ops.json")
range=$(bun --no-env-file -e '
  import { SUPPORTED_CLAUDE_RANGE } from "./packages/domain/src/capacity/claude-source";
  console.log(SUPPORTED_CLAUDE_RANGE);
')
test -n "$range"
for version in 3.0.0 2.1.352 2.1.357-beta; do
  client "$version"
  refused
  test "$(cat "$state/ops.json")" = "$kept"
  # The refusal names the version as printed and the range in the definition's own words.
  grep -qF "Claude Code $version is outside the accepted versions: $range." "$root/err"
done
rm "$root/claude"
refused
test "$(cat "$state/ops.json")" = "$kept"
echo 'PASS an unaccepted or missing client leaves a working setting as it was, with exit 1'

client 3.0.0
prepare REPLACE_WORKING_CLIENT=1
test "$(setting)" = unsupported-version
client 0.0.0
prepare
test "$(setting)" = unsupported-version
echo 'PASS an explicit replacement, and a setting without a client, are written as before'
