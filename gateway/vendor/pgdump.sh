#!/usr/bin/env bash
# Resolves and runs a pg_dump binary that matches a requested PostgreSQL major version.

set -euo pipefail

PGDUMP_TARGET_MAJOR="${PGDUMP_TARGET_MAJOR:-}"
PGDUMP_BINARIES_PATH="${PGDUMP_BINARIES_PATH:-/usr/bin}"
PGDUMP_DOCKER_TAG="${PGDUMP_DOCKER_TAG:-}"
PGDUMP_DOCKERFILE="${PGDUMP_DOCKERFILE:-}"
PGDUMP_DOCKER_NETWORK="${PGDUMP_DOCKER_NETWORK:-}"
PGDUMP_DRY_RUN="${PGDUMP_DRY_RUN:-0}"
PGDUMP_IS_TTY="${PGDUMP_IS_TTY:-false}"
TARGET_MAJOR="$PGDUMP_TARGET_MAJOR"

SCRIPT_PATH="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

show_help() {
  cat <<'EOF'
Usage: pgdump.sh [-h]

Configuration is done via environment variables:
  PGDUMP_TARGET_MAJOR   (required) PostgreSQL major version to match, e.g., 17
  PGDUMP_BINARIES_PATH  (optional) Directory or glob for pg_dump binaries (default /usr/bin)
  PGDUMP_DOCKER_TAG     (optional) Re-run inside docker run TAG ...
  PGDUMP_DOCKERFILE     (optional) Dockerfile to build before running (requires TAG)
  PGDUMP_DRY_RUN        (optional) When set to 1, just print the detected command
  PGDUMP_DOCKER_NETWORK (optional) Docker network to attach when PGDUMP_DOCKER_TAG is set

Behavior:
  - Locates a pg_dump binary whose --version matches PGDUMP_TARGET_MAJOR.
  - Runs the resolved binary with the provided CLI arguments (behaves like pg_dump).
  - When PGDUMP_DOCKERFILE is supplied, the specified image is built (if needed) and
    the wrapper overrides its entrypoint to run /pgdump.sh, so the underlying CMD
    in the Dockerfile is never invoked.

Pass --pgdump-help to this wrapper to display this message. All other CLI arguments
are forwarded to pg_dump unchanged.
EOF
}

error() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

contains_glob() {
  case "$1" in
    *\**|*\?*|*\[*\]*)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

quote_sh() {
  val="$1"
  printf "'%s'" "$(printf "%s" "$val" | sed "s/'/'\\\\''/g")"
}

check_args() {
  for arg in "$@"; do
    if [ "$arg" = "--pgdump-help" ]; then
      show_help
      exit 0
    fi
  done
}

validate_inputs() {
  [ -n "$PGDUMP_TARGET_MAJOR" ] || error "PGDUMP_TARGET_MAJOR is required"
  case "$PGDUMP_TARGET_MAJOR" in
    *[!0-9]*)
      error "PGDUMP_TARGET_MAJOR must be a positive integer"
      ;;
  esac
  case "$PGDUMP_DRY_RUN" in
    0|1) ;;
    *) error "PGDUMP_DRY_RUN must be 0 or 1 (received $PGDUMP_DRY_RUN)" ;;
  esac
  if [ -n "$PGDUMP_DOCKERFILE" ] && [ -z "$PGDUMP_DOCKER_TAG" ]; then
    error "PGDUMP_DOCKERFILE specified without PGDUMP_DOCKER_TAG"
  fi
}

is_tty() {
  if [ -t 0 ]; then
    echo -n true
  else
    echo -n false
  fi
}

maybe_run_in_docker() {
  if [ -z "$PGDUMP_DOCKER_TAG" ] || [ "${PGDUMP_SKIP_DOCKER:-}" = "1" ]; then
    return 0
  fi

  docker_network_args=""
  if [ -n "$PGDUMP_DOCKER_NETWORK" ]; then
    docker_network_args="--network $PGDUMP_DOCKER_NETWORK"
  else
    docker_network_args="--network host"
  fi

  if [ "$PGDUMP_DRY_RUN" = "1" ]; then
    echo -n docker run --rm \
      -e PGDUMP_TARGET_MAJOR \
      -e PGDUMP_BINARIES_PATH \
      -e PGDUMP_SKIP_DOCKER=1 \
      -e PGDUMP_DRY_RUN=0 \
      -e PGHOST \
      -e PGPORT \
      -e PGDATABASE \
      -e PGUSER \
      -e PGPASSWORD \
      $docker_network_args \
      -v $(command printf '%q' "$SCRIPT_PATH"):/pgdump.sh \
      --entrypoint /pgdump.sh \
      "$PGDUMP_DOCKER_TAG" ' '
    exit 0
  fi

  exec docker run --rm \
      -e PGDUMP_TARGET_MAJOR \
      -e PGDUMP_BINARIES_PATH \
      -e PGDUMP_SKIP_DOCKER=1 \
      -e PGDUMP_DRY_RUN \
      -e PGDUMP_IS_TTY=$(is_tty) \
      -e PGHOST \
      -e PGPORT \
      -e PGDATABASE \
      -e PGUSER \
      -e PGPASSWORD \
      $docker_network_args \
      -v $(command printf '%q' "$SCRIPT_PATH"):/pgdump.sh \
      --entrypoint /pgdump.sh \
      "$PGDUMP_DOCKER_TAG" \
      "$@"
}

build_docker_image_if_needed() {
  if [ -z "$PGDUMP_DOCKER_TAG" ] || [ "${PGDUMP_SKIP_DOCKER:-}" = "1" ]; then
    return 0
  fi
  if [ -n "$PGDUMP_DOCKERFILE" ]; then
    docker build -t "$PGDUMP_DOCKER_TAG" -f "$PGDUMP_DOCKERFILE" --build-arg PGDUMP_TARGET_MAJOR "$(dirname "$PGDUMP_DOCKERFILE")"
  fi
}

print_escaped_args() {
  for arg in "$@"; do
    printf ' %q '  "$arg"
  done
}

print_docker_run_command() {
  printf 'docker run --rm \\\n'
  for pg_var in PGHOST PGPORT PGDATABASE PGUSER PGPASSWORD; do
    eval "pg_val=\${$pg_var:-}"
    if [ -n "$pg_val" ]; then
      printf '  -e %s \\\n' "$pg_var"
    fi
  done
  printf '  -e PGDUMP_TARGET_MAJOR=%s \\\n' "$(quote_sh "$PGDUMP_TARGET_MAJOR")"
  printf '  -e PGDUMP_BINARIES_PATH=%s \\\n' "$(quote_sh "$PGDUMP_BINARIES_PATH")"
  if [ -n "$PGDUMP_DOCKERFILE" ]; then
    printf '  -e PGDUMP_DOCKERFILE=%s \\\n' "$(quote_sh "$PGDUMP_DOCKERFILE")"
  fi
  printf '  -e PGDUMP_DOCKER_TAG=%s \\\n' "$(quote_sh "$PGDUMP_DOCKER_TAG")"
  printf '  -e PGDUMP_DRY_RUN=%s \\\n' "$(quote_sh "$PGDUMP_DRY_RUN")"
  printf '  -e PGDUMP_SKIP_DOCKER=1 \\\n'
  printf '  -v %s \\\n' "$(quote_sh "$PWD:$PWD")"
  printf '  -v %s \\\n' "$(quote_sh "$SCRIPT_DIR:$SCRIPT_DIR")"
  printf '  -w %s \\\n' "$(quote_sh "$PWD")"
  if [ -n "$PGDUMP_DOCKER_NETWORK" ]; then
    printf '  --network %s \\\n' "$(quote_sh "$PGDUMP_DOCKER_NETWORK")"
  else
    printf '  --network host \\\n'
  fi
  printf '  %s \\\n' "$(quote_sh "$PGDUMP_DOCKER_TAG")"
  printf '  /bin/sh %s' "$(quote_sh "$SCRIPT_PATH")"
  for arg in "$@"; do
    printf ' %s' "$(quote_sh "$arg")"
  done
  printf '\n'
}

build_candidate_list() {
  path="$1"
  major="$2"
  if contains_glob "$path"; then
    set -- $path
    echo "$@"
  else
    base="${path%/}"
    echo "${base}/pg_dump_${major} ${base}/pg_dump${major} ${base}/pg_dump"
  fi
}

extract_major_from_version() {
  printf '%s\n' "$1" | sed -n 's/.* \([0-9][0-9]*\)\.[0-9].*/\1/p' | head -n 1
}

find_matching_binary() {
  candidates=$(build_candidate_list "$PGDUMP_BINARIES_PATH" "$TARGET_MAJOR")
  for candidate in $candidates; do
    if [ -x "$candidate" ]; then
      if output=$("$candidate" --version 2>/dev/null); then
        major=$(extract_major_from_version "$output")
        if [ "$major" = "$TARGET_MAJOR" ]; then
          MATCHING_BINARY="$candidate"
          return 0
        fi
      fi
    fi
  done
  return 1
}

print_detected_command() {
  command printf '%q' "$MATCHING_BINARY"
  for arg in "$@"; do
    command printf ' %q ' "$arg"
  done
  if [ -t 0 ] || [ "$PGDUMP_IS_TTY" = "true" ]; then
    echo
  fi
}

run_detected_command() {
  if [ "$PGDUMP_DRY_RUN" = "1" ]; then
    print_detected_command "$@"
    exit 0
  fi
  exec "$MATCHING_BINARY" "$@"
}

main() {
  check_args "$@"
  validate_inputs
  build_docker_image_if_needed
  maybe_run_in_docker "$@"
  if ! find_matching_binary; then
    error "Unable to locate pg_dump matching major $TARGET_MAJOR under $PGDUMP_BINARIES_PATH"
  fi
  run_detected_command "$@"
}

main "$@"

