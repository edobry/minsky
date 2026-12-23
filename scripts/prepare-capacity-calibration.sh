#!/bin/bash
# Prepare a private bundle and plist. Does not register or start a job.
set -euo pipefail
umask 077
bun_bin="${BUN_BIN:-$HOME/.bun/bin/bun}"
[[ "$bun_bin" = /* && -x "$bun_bin" ]]
dir="$HOME/.local/lib/minsky/conductor/calibration"
[[ ! -L "$dir" ]]
mkdir -p "$dir"
chmod 700 "$dir"
stage=$(mktemp -d "$dir/build.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
"$bun_bin" build scripts/calibrate-capacity.ts --target bun --outfile "$stage/calibrate.js"
label=local.minsky.capacity-calibration
plist="$stage/$label.plist"
plutil -create xml1 "$plist"
plutil -insert Label -string "$label" "$plist"
plutil -insert ProgramArguments -array "$plist"
index=0
for arg in "$bun_bin" --no-env-file "$dir/calibrate.js"; do
  plutil -insert "ProgramArguments.$index" -string "$arg" "$plist"
  index=$((index + 1))
done
plutil -insert EnvironmentVariables -dictionary "$plist"
plutil -insert EnvironmentVariables.PATH -string "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin" "$plist"
plutil -insert WorkingDirectory -string "$dir" "$plist"
plutil -insert StartInterval -integer 3600 "$plist"
plutil -insert RunAtLoad -bool YES "$plist"
plutil -insert ProcessType -string Background "$plist"
plutil -insert ExitTimeOut -integer 10 "$plist"
plutil -lint "$plist" >/dev/null
mv "$stage/calibrate.js" "$dir/"
mv "$plist" "$dir/"
