#!/usr/bin/env bash

set -euo pipefail

if [ -d /docker-entrypoint-init.d ]; then
  for f in /docker-entrypoint-init.d/*.sh; do
    echo >&2 "INFO: sourcing $f"
    source "$f"
  done
fi

exec "$@"
