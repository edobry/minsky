#!/usr/bin/env bash
# mt#5281 — print the distinct `oven/bun` base-image references that the given
# Dockerfiles build FROM, one per line, exactly as written.
#
# usage: bun-base-refs.sh <dockerfile> [<dockerfile> ...]
#
# Two callers need the same answer and must not drift apart: the build wrapper
# (docker-build-with-mirrored-base.sh), which redirects these references to
# the GHCR mirror, and mirror-ci-images.yml, which fills the mirror with them.
#
# The image is the first FROM argument that is not a flag, so
# `FROM --platform=linux/amd64 oven/bun:… AS x` is handled.

set -uo pipefail

if [ "$#" -lt 1 ]; then
  echo "usage: $(basename "$0") <dockerfile> [<dockerfile> ...]" >&2
  exit 2
fi

for dockerfile in "$@"; do
  if [ ! -f "$dockerfile" ]; then
    echo "::error::mt#5281: Dockerfile not found: ${dockerfile}" >&2
    exit 2
  fi
done

awk 'toupper($1) == "FROM" { for (i = 2; i <= NF; i++) if ($i !~ /^--/) { print $i; break } }' "$@" \
  | grep -E '^(docker\.io/)?oven/bun[:@]' \
  | sort -u

# grep exits 1 when no Dockerfile uses a bun base; that is an empty answer,
# not an error.
exit 0
