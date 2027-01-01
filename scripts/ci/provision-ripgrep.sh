#!/usr/bin/env bash
# The three test jobs need rg on PATH. Keep the signed Ubuntu package as the
# source without configuring a system package or running triggers on every hit.
set -euo pipefail

deb="$HOME/rg-deb/ripgrep.deb"
if [[ ${1-} == --extract ]]; then
  # This branch runs in its own shell under timeout. A failed command must
  # stop extraction even though the caller tests the result in an if.
  work=$2
  cp "$deb" "$work/package.deb"
  deb="$work/package.deb"
  actual=$(sha256sum "$deb" | cut -d' ' -f1)
  if [[ "$actual" != "$RG_DEB_SHA256" ]]; then
    echo "::warning::cached ripgrep digest $actual differs from pin $RG_DEB_SHA256"
    exit 1
  fi

  # Reading package fields and extracting data don't run maintainer scripts.
  # Check the installed dependencies, not just whether the loader starts.
  arch=$(dpkg --print-architecture)
  [[ "$(dpkg-deb -f "$deb" Architecture)" == "$arch" ]]
  depends=$(dpkg-deb -f "$deb" Depends)
  extra=$(dpkg-deb -f "$deb" Pre-Depends Breaks Conflicts)
  [[ -n "$depends" && -z "$extra" ]]
  # dpkg-checkbuilddeps reads a control file even with an explicit -d.
  printf 'Source: ripgrep\n\nPackage: ripgrep\nArchitecture: any\n' > "$work/control"
  dpkg-checkbuilddeps -I -d "$depends" "$work/control"

  dpkg-deb -x "$deb" "$work/unpacked"
  mkdir "$work/bin"
  cp "$work/unpacked/usr/bin/rg" "$work/bin/rg"
  chmod 700 "$work/bin/rg"
  "$work/bin/rg" --version
  exit 0
fi

source=""
if [[ "$RG_DEB_CACHE_HIT" == true && -f "$deb" && ! -L "$deb" ]]; then
  if work=$(mktemp -d "$RUNNER_TEMP/ripgrep.XXXXXXXX") &&
    timeout 90 bash "${BASH_SOURCE[0]}" --extract "$work"; then
    # GITHUB_PATH only affects subsequent steps.
    printf '%s\n' "$work/bin" >> "$GITHUB_PATH"
    export PATH="$work/bin:$PATH"
    source="cache"
  else
    echo "::warning::cached ripgrep could not be verified or used, falling back to apt"
  fi
fi
if [ -z "$source" ]; then
  for i in 1 2 3; do
    if sudo timeout 90 apt-get update && sudo timeout 90 apt-get install -y ripgrep; then break; fi
    if [ "$i" = 3 ]; then exit 1; fi
    echo "ripgrep install failed or hung (mt#4300) - retry $i"; sleep 10
  done
  source="apt"
  # Offer the file apt just verified to the cache, but only if it is the
  # pinned one: a cache entry can then only ever hold the pinned file.
  # Best-effort: ripgrep is already installed, so a failure here skips
  # the save and must not fail the step. Called from an `if`, where
  # `set -e` does not apply, so each command checks its own result.
  stage_for_cache() {
    local index_sha downloaded file_sha
    index_sha=$(apt-cache show --no-all-versions ripgrep | awk '/^SHA256:/ { print $2; exit }') || return 1
    downloaded=$(find /var/cache/apt/archives -maxdepth 1 -name 'ripgrep_*.deb' | head -n 1) || return 1
    if [ -z "$downloaded" ]; then
      echo "ripgrep .deb: apt index SHA256=$index_sha; apt kept no .deb in /var/cache/apt/archives, nothing to cache"
      return 0
    fi
    file_sha=$(sha256sum "$downloaded" | cut -d' ' -f1) || return 1
    echo "ripgrep .deb: $(basename "$downloaded") apt index SHA256=$index_sha file SHA256=$file_sha pin=$RG_DEB_SHA256"
    if [ "$index_sha" != "$RG_DEB_SHA256" ]; then
      echo "::warning::apt served ripgrep SHA256 $index_sha, not the pinned $RG_DEB_SHA256, so it is not cached. Either Ubuntu has a newer build (update RG_DEB_SHA256) or this runner's CPU gets a different build variant (mt#5346)"
      return 0
    fi
    if [ "$file_sha" = "$RG_DEB_SHA256" ]; then
      mkdir -p "$HOME/rg-deb" || return 1
      cp "$downloaded" "$deb" || return 1
      echo "save=true" >> "$GITHUB_OUTPUT" || return 1
    fi
  }
  if ! stage_for_cache; then
    echo "::warning::could not stage the ripgrep .deb for the cache; not saving it (mt#5346)"
  fi
fi
echo "ripgrep installed from: $source"
rg --version
