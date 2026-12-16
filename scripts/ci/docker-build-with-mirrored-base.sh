#!/usr/bin/env bash
# mt#5281 — `docker buildx build` with the bun base image taken from the GHCR
# mirror instead of Docker Hub.
#
# usage: docker-build-with-mirrored-base.sh <dockerfile> [docker buildx build args...]
#   e.g. docker-build-with-mirrored-base.sh services/reviewer/Dockerfile --tag smoke:1 .
#
# The Dockerfiles pin their base as `FROM oven/bun:<tag>@sha256:<digest>`. This
# script leaves them alone and passes BuildKit a named build context for each
# such reference:
#
#   --build-context "oven/bun:<tag>@sha256:<digest>=docker-image://<mirror>@sha256:<digest>"
#
# BuildKit matches the key against the FROM reference exactly as written, so
# the key is read out of the Dockerfile rather than restated here. Because the
# mirror is addressed by the SAME digest, the build gets byte-identical base
# content; only the registry it comes from changes. Local builds and anything
# else that runs plain `docker build` keep using the Dockerfile's own reference.
#
# If a pinned digest is not in the mirror yet (a base-image bump), the script
# copies it there first. If it cannot — the job's token may not write packages
# (fork and Dependabot PRs), or Docker Hub is unreachable — it builds WITHOUT
# the override for that reference and says so. That fallback is the previous
# behaviour, so it can fail the way CI used to; it never produces a different
# image.
#
# A reference with no digest is never overridden: without a digest there is no
# way to hold the mirror to the same content.
#
# The caller must already be logged in to the mirror registry.

set -uo pipefail

DOCKER_BIN="${DOCKER_BIN:-docker}"
BUN_MIRROR_REPOSITORY="${BUN_MIRROR_REPOSITORY:-ghcr.io/edobry/minsky-ci-mirror/bun}"
MIRROR_IMAGE_SCRIPT="${MIRROR_IMAGE_SCRIPT:-$(dirname "$0")/mirror-image.sh}"

if [ "$#" -lt 1 ]; then
  echo "usage: $(basename "$0") <dockerfile> [docker buildx build args...]" >&2
  exit 2
fi

DOCKERFILE="$1"
shift

if [ ! -f "$DOCKERFILE" ]; then
  echo "::error::mt#5281: Dockerfile not found: ${DOCKERFILE}" >&2
  exit 2
fi

mirror_has() {
  "$DOCKER_BIN" buildx imagetools inspect "$1" > /dev/null 2>&1
}

overrides=()

# Image is the first FROM argument that is not a flag (`FROM --platform=… image`).
base_refs="$(awk 'toupper($1) == "FROM" { for (i = 2; i <= NF; i++) if ($i !~ /^--/) { print $i; break } }' "$DOCKERFILE" \
  | grep -E '^(docker\.io/)?oven/bun[:@]' | sort -u)"

for ref in $base_refs; do
  case "$ref" in
    *@sha256:*) ;;
    *)
      echo "mt#5281: ${ref} is not pinned by digest — building it from its own registry."
      continue
      ;;
  esac

  digest="${ref##*@}"
  name_and_tag="${ref%@*}"
  tag="${name_and_tag##*:}"
  if [ "$tag" = "$name_and_tag" ]; then
    tag="pinned"
  fi
  mirror_ref="${BUN_MIRROR_REPOSITORY}@${digest}"

  if ! mirror_has "$mirror_ref"; then
    echo "mt#5281: ${digest} is not in the mirror yet — copying ${ref} to ${BUN_MIRROR_REPOSITORY}:${tag}"
    DOCKER_BIN="$DOCKER_BIN" "$MIRROR_IMAGE_SCRIPT" "$ref" "${BUN_MIRROR_REPOSITORY}:${tag}" || true
  fi

  if mirror_has "$mirror_ref"; then
    echo "mt#5281: base ${ref} will be pulled from ${mirror_ref}"
    overrides+=(--build-context "${ref}=docker-image://${mirror_ref}")
  else
    echo "::warning::mt#5281: ${ref} could not be read from or copied to the mirror — building it from its own registry (the pre-mirror behaviour)."
  fi
done

# `${overrides[@]+…}` keeps an empty array from tripping `set -u` on bash 3.
exec "$DOCKER_BIN" buildx build ${overrides[@]+"${overrides[@]}"} --file "$DOCKERFILE" "$@"
