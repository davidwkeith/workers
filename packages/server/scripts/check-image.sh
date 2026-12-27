#!/usr/bin/env bash
# Start a self-host image and check its answers. Usage: check-image.sh <image>
set -euo pipefail

image="$1"
container=$(docker run --detach --publish 127.0.0.1::3000 "$image")
trap 'docker logs "$container"; docker rm --force --volumes "$container" >/dev/null' EXIT
base="http://$(docker port "$container" 3000/tcp)"

# expect <path> <status>: POST an empty JSON object to the path.
expect() {
  local status
  status=$(curl --silent --output /dev/null --write-out '%{http_code}' \
    --retry 10 --retry-delay 1 --retry-all-errors \
    --header 'content-type: application/json' --data '{}' "$base$1")
  echo "$1: $status"
  [ "$status" = "$2" ] || {
    echo "::error::$1 answered $status and not $2"
    exit 1
  }
}

expect /authenticate/options 200
# The composition of the image has no rule for registration, so it is closed.
expect /register/options 401
