#!/usr/bin/env bash
# Parallel pg_dump discovery per PG major and Alpine release

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
VERIFY_SCRIPT="${SCRIPT_DIR}/verify-alpine-pgdump-version.sh"

if [[ ! -x "${VERIFY_SCRIPT}" ]]; then
  printf 'verify script not executable: %s\n' "${VERIFY_SCRIPT}" >&2
  exit 1
fi

if ! command -v parallel >/dev/null 2>&1; then
  printf 'GNU parallel is required but not found in PATH.\n' >&2
  exit 1
fi

BASE_URL="https://dl-cdn.alpinelinux.org/alpine"
ARCH="x86_64"
ALPINE_RELEASES=(v3.15 v3.18 edge)
REPOSITORIES=(main community)
VERSIONS=(10 11 12 13 14 15 16 17 18)

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/find-alpine-pgdump.XXXXXX")"
JOB_FILE="${WORK_DIR}/jobs.txt"
RAW_RESULTS="${WORK_DIR}/raw_results.txt"
RUNNER="${WORK_DIR}/run_job.sh"

cleanup() {
  rm -rf "${WORK_DIR}"
}
trap cleanup INT TERM EXIT

generate_jobs() {
  : > "${JOB_FILE}"
  for release in "${ALPINE_RELEASES[@]}"; do
    for major in "${VERSIONS[@]}"; do
      for repo in "${REPOSITORIES[@]}"; do
        printf '%s %s %s\n' "${release}" "${major}" "${repo}" >> "${JOB_FILE}"
      done
    done
  done
}

generate_runner() {
  cat <<EOF > "${RUNNER}"
#!/usr/bin/env bash
set -euo pipefail

release="\$1"
major="\$2"
repo="\$3"

export REPOSITORIES="\${repo}"
export BASE_URL="${BASE_URL}"
export ARCH="${ARCH}"

if output="\$("${VERIFY_SCRIPT}" "\${release}" "\${major}")"; then
  printf '%s %s\n' "\${output}" "\${release}"
fi
EOF
  chmod +x "${RUNNER}"
}

run_parallel() {
  if ! parallel --jobs 30 --colsep ' ' "${RUNNER}" :::: "${JOB_FILE}" > "${RAW_RESULTS}"; then
    printf 'parallel reported failures during verification.\n' >&2
  fi
}

pick_oldest_per_major() {
  declare -A release_rank=()
  for idx in "${!ALPINE_RELEASES[@]}"; do
    release_rank["${ALPINE_RELEASES[${idx}]}"]="${idx}"
  done

  declare -A best_release=()
  declare -A best_url=()

  while read -r url major release; do
    [[ -z "${url:-}" ]] && continue
    [[ -z "${release:-}" ]] && continue
    [[ -z "${release_rank[${release}]:-}" ]] && continue

    current_release="${best_release[${major}]:-}"
    if [[ -z "${current_release}" ]]; then
      best_release["${major}"]="${release}"
      best_url["${major}"]="${url}"
      continue
    fi

    current_rank="${release_rank[${current_release}]}"
    candidate_rank="${release_rank[${release}]}"
    if (( candidate_rank < current_rank )); then
      best_release["${major}"]="${release}"
      best_url["${major}"]="${url}"
    fi
  done < "${RAW_RESULTS}"

  for major in "${VERSIONS[@]}"; do
    if [[ -n "${best_url[${major}]:-}" ]]; then
      printf '%s %s %s\n' "${best_url[${major}]}" "${major}" "${best_release[${major}]}"
    fi
  done
}

main() {
  generate_jobs
  generate_runner
  run_parallel
  pick_oldest_per_major
}

main "$@"

