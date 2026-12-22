#!/usr/bin/env bash
# Gives the images of one commit their common tag, once all of them are in the registry:
#
#   scripts/ci/tag-image-pair.sh <tag of a single image> <common tag> <image>...
#
# If an image is missing, none gets the common tag, and the output names the missing one. So a
# common tag says that every image of the commit has arrived. The new tag points to the same image;
# nothing is uploaded again.
#
# The tags are written one after the other. If a later one fails for good, the earlier ones stay,
# and the run is red. The images are there then, and running the job again writes the rest.
#
# GitHub's registry sometimes does not know at once what it has just accepted, so every question
# is repeated. The two variables are for the tests.
set -uo pipefail

DOCKER_BIN="${DOCKER_BIN:-docker}"
ATTEMPTS="${TAG_PAIR_ATTEMPTS:-6}"
BASE_DELAY="${TAG_PAIR_BASE_DELAY:-2}"

if [ "$#" -lt 3 ]; then
  echo "usage: $(basename "$0") <tag of a single image> <common tag> <image>..." >&2
  exit 2
fi
single=$1 common=$2
shift 2

repeat() {
  local attempt output
  for ((attempt = 1; ; attempt++)); do
    output=$("$DOCKER_BIN" buildx imagetools "$@" 2>&1) && return 0
    if [ "$attempt" -ge "$ATTEMPTS" ]; then
      echo "$output"
      return 1
    fi
    sleep $((BASE_DELAY * 2 ** (attempt - 1)))
  done
}

missing=()
for image in "$@"; do
  repeat inspect "$image:$single" || missing+=("$image")
done
if [ "${#missing[@]}" -gt 0 ]; then
  echo "::error::Not published as a pair, because the registry does not show this image: ${missing[*]}. No image got the tag $common. Docker's answer is above."
  exit 1
fi

for image in "$@"; do
  # Without this option a list with one entry would be made, which is another image id.
  if ! repeat create --prefer-index=false --tag "$image:$common" "$image:$single"; then
    echo "::error::All images are there, but $image did not get the tag $common. Run this job again."
    exit 1
  fi
  echo "$image:$common"
done
