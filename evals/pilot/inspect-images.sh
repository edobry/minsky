#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
mkdir -p pilot/images
tail -n+2 pilot/candidates.csv | cut -d, -f1 | while read -r task; do
    image=$(awk -F'"' '/^docker_image/{print $2}' "suite/v2/tasks/$task/task.toml")
    docker buildx imagetools inspect --raw "$image" > "pilot/images/$task.json" || echo "Unavailable $task"
done
