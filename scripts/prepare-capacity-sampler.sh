#!/bin/bash
# Prepare a private bundle and plist. Does not register or start a job.
set -euo pipefail
umask 077
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
bun_bin="${BUN_BIN:-$HOME/.bun/bin/bun}"
claude_bin="${CLAUDE_BIN:-$(type -P claude || true)}"
interval="${INTERVAL_SECONDS:-60}"
[[ "$interval" =~ ^[1-9][0-9]{1,4}$ && "$interval" -ge 30 ]]
[[ "$bun_bin" = /* && -x "$bun_bin" ]]
mode="${1:-}"
[[ $# = 0 || ( $# = 1 && "$mode" = --ops ) ]]
set --
disabled=client-missing
accepted=
if [[ "$claude_bin" = /* && -x "$claude_bin" ]] &&
  fingerprint=$(stat -Lf '%d-%i-%z-%m' "$claude_bin" 2>/dev/null) &&
  version=$("$bun_bin" -e '
    const start = performance.now();
    const result = Bun.spawnSync([process.argv[1], "--version"], {
      timeout: 5000, killSignal: "SIGKILL", stderr: "ignore", stdin: "ignore"
    });
    // A suffix such as -beta is kept, so that the refusal below can name the version.
    const version = result.stdout.toString().match(/^(\d+\.\d+\.\d+[A-Za-z0-9.+_-]*)(?=\s|$)/)?.[1];
    if (result.signalCode === "SIGKILL" && performance.now() - start >= 5000) process.exit(124);
    if (!result.success || !version) process.exit(1);
    console.log(version);
  ' "$claude_bin" 2>/dev/null) &&
  [[ "$fingerprint" = "$(stat -Lf '%d-%i-%z-%m' "$claude_bin" 2>/dev/null)" ]]; then
  # The accepted versions are defined once, in the adapter that reads the usage cache. For a
  # refused version the check prints that definition's own wording of the range.
  if accepted=$(cd "$repo" && "$bun_bin" --no-env-file -e '
      import {
        isSupportedClaudeVersion,
        SUPPORTED_CLAUDE_RANGE,
      } from "./packages/domain/src/capacity/claude-source";
      if (isSupportedClaudeVersion(process.argv[1])) process.exit(0);
      console.log(SUPPORTED_CLAUDE_RANGE);
      process.exit(1);
    ' "$version" 2>/dev/null); then
    set -- "$claude_bin" "$fingerprint" "$version"
    disabled=
  else
    disabled=unsupported-version
  fi
elif [[ $? = 124 ]]; then
  disabled=probe-timeout
elif [[ "$claude_bin" = /* && -x "$claude_bin" ]]; then
  disabled=probe-failed
fi
if [[ "$disabled" = client-missing && -n "${CLAUDE_BIN:-}" ]]; then
  echo "CLAUDE_BIN is not an absolute path to an executable: $CLAUDE_BIN" >&2
elif [[ "$disabled" = client-missing ]]; then
  echo 'Claude Code client not found: install it so that claude is on PATH, or set CLAUDE_BIN to its absolute path.' >&2
else
  echo "Claude Code client: $claude_bin, version ${version:-not read}" >&2
fi
if [[ "$disabled" = unsupported-version ]]; then
  echo "Claude Code $version is outside the accepted versions${accepted:+: $accepted}. Set CLAUDE_BIN to the absolute path of an accepted version." >&2
fi
if [[ "$mode" = --ops ]]; then
  # Reuse the exact same version check, without installing code or a job.
  dir="$HOME/.local/state/minsky/conductor"
  [[ -d "$dir" && ! -L "$dir" && -O "$dir" && "$(stat -f %Lp "$dir")" = 700 ]]
  # A setting that names a working client is never replaced by a result without one.
  if [[ -n "$disabled" && "${REPLACE_WORKING_CLIENT:-}" != 1 && -f "$dir/ops.json" && ! -L "$dir/ops.json" ]] &&
    "$bun_bin" --no-env-file -e '
      const setting = JSON.parse(await Bun.file(process.argv[1]).text());
      process.exit(Array.isArray(setting?.pin) ? 0 : 1);
    ' "$dir/ops.json" 2>/dev/null; then
    echo "Not written: the Ops setting names a working Claude Code client, and this run found none it can use ($disabled). The setting is kept as it is." >&2
    echo 'To move the usage check to another client: bun scripts/refresh-claude-usage.ts --rebind /absolute/path/to/claude' >&2
    echo 'To replace the setting anyway and sample only Codex: REPLACE_WORKING_CLIENT=1 bash scripts/prepare-capacity-sampler.sh --ops' >&2
    exit 1
  fi
fi
if [[ -n "$disabled" ]]; then
  echo 'Claude unavailable or unsupported. Only Codex will be sampled.' >&2
fi
if [[ "$mode" = --ops ]]; then
  marker=$(mktemp "$dir/.ops.XXXXXXXX")
  trap 'rm -f "$marker"' EXIT
  "$bun_bin" --no-env-file -e '
    const [disabled, ...pin] = process.argv.slice(1);
    console.log(JSON.stringify(disabled ? {enabled:true, disabled} : {enabled:true, pin}));
  ' "$disabled" "$@" > "$marker"
  mv "$marker" "$dir/ops.json"
  exit 0
fi
dir="$HOME/.local/lib/minsky/conductor"
[[ ! -L "$dir" ]]
mkdir -p "$dir"
chmod 700 "$dir"
stage=$(mktemp -d "$dir/build.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
"$bun_bin" build scripts/sample-capacity.ts --target bun --outfile "$stage/sample.js"
label=local.minsky.capacity
plist="$stage/$label.plist"
plutil -create xml1 "$plist"
plutil -insert Label -string "$label" "$plist"
plutil -insert ProgramArguments -array "$plist"
index=0
for arg in "$bun_bin" --no-env-file "$dir/sample.js" "$@"; do
  plutil -insert "ProgramArguments.$index" -string "$arg" "$plist"
  index=$((index + 1))
done
plutil -insert EnvironmentVariables -dictionary "$plist"
if [[ -n "$disabled" ]]; then
  plutil -insert EnvironmentVariables.CAPACITY_CLAUDE_DISABLED -string "$disabled" "$plist"
fi
plutil -insert EnvironmentVariables.PATH -string "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin" "$plist"
plutil -insert EnvironmentVariables.CAPACITY_INTERVAL_SECONDS -string "$interval" "$plist"
plutil -insert WorkingDirectory -string "$dir" "$plist"
plutil -insert StartInterval -integer "$interval" "$plist"
plutil -insert RunAtLoad -bool YES "$plist"
plutil -insert ProcessType -string Background "$plist"
plutil -lint "$plist" >/dev/null
mv "$stage/sample.js" "$dir/"
mv "$plist" "$dir/"
