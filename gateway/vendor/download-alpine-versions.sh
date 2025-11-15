#!/bin/sh
# Downloads pg_dump/pg_restore binaries from verified Alpine APK URLs.
# Usage: ./vendor/download-alpine-versions.sh [--verify] [verified-url-list]

set -eu

OUT_DIR="${OUT_DIR:-/usr/bin}"
SCRIPT_PATH="$0"
case "${SCRIPT_PATH}" in
  /*) SCRIPT_DIR="$(dirname "${SCRIPT_PATH}")" ;;
  *) SCRIPT_DIR="$(cd "$(dirname "${SCRIPT_PATH}")" && pwd)" ;;
esac
DEFAULT_LIST="${SCRIPT_DIR}/alpine-pgdump-versions.list"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/pgdump-download.XXXXXX")"
VERIFY=0
INPUT_PATH=""

cleanup() {
  rm -rf "${TMP_DIR}"
}
trap cleanup INT TERM EXIT

usage() {
  cat <<EOF
Usage: $(basename "$0") [--verify] [list-file]

Downloads pg_dump/pg_restore binaries listed in <list-file> (default:
${DEFAULT_LIST}) into OUT_DIR (default: ${OUT_DIR}).

Options:
  --out-dir DIR  Directory where binaries will be stored (overrides OUT_DIR env).
  --verify   Run each downloaded binary with --version after extraction.
  -h, --help Show this help.
EOF
}

ensure_out_dir() {
  if ! mkdir -p "${OUT_DIR}"; then
    echo "ERROR: Unable to create OUT_DIR=${OUT_DIR}" >&2
    exit 1
  fi
}

download_and_extract() {
  apk_url="$1"
  major="$2"
  apk_path="${TMP_DIR}/pgdump-${major}.apk"
  work_dir="${TMP_DIR}/work-${major}"

  echo "[${major}] Downloading ${apk_url}" >&2
  if ! wget -q -O "${apk_path}" "${apk_url}"; then
    echo "[${major}] ERROR: Download failed" >&2
    return 1
  fi

  mkdir -p "${work_dir}"
  if ! tar -xzf "${apk_path}" -C "${work_dir}" >/dev/null 2>&1; then
    echo "[${major}] ERROR: Failed to extract APK contents" >&2
    rm -rf "${work_dir}" "${apk_path}"
    return 1
  fi

  pg_dump_path="$(find "${work_dir}" -type f -name pg_dump -print -quit || true)"
  pg_restore_path="$(find "${work_dir}" -type f -name pg_restore -print -quit || true)"

  if [ -z "${pg_dump_path}" ] || [ -z "${pg_restore_path}" ]; then
    echo "[${major}] ERROR: Could not locate pg_dump or pg_restore inside APK" >&2
    rm -rf "${work_dir}" "${apk_path}"
    return 1
  fi

  cp "${pg_dump_path}" "${OUT_DIR}/pg_dump_${major}"
  cp "${pg_restore_path}" "${OUT_DIR}/pg_restore_${major}"
  chmod +x "${OUT_DIR}/pg_dump_${major}" "${OUT_DIR}/pg_restore_${major}"
  rm -rf "${work_dir}" "${apk_path}"
  echo "[${major}] Stored pg_dump_${major} and pg_restore_${major} in ${OUT_DIR}" >&2
}

verify_binary() {
  bin_path="$1"
  major="$2"
  tool_name="$3"

  if "${bin_path}" --version >/dev/null 2>&1; then
    echo "[${major}] Verified ${tool_name}" >&2
    return 0
  fi
  if ! "${bin_path}" --version 1>&2; then  # should fail again but now with output
    echo "[${major}] WARNING: ${tool_name} verification failed" >&2
    return 1
  fi
}

parse_args() {
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --out-dir)
        if [ "$#" -lt 2 ]; then
          echo "ERROR: --out-dir requires a value." >&2
          exit 1
        fi
        OUT_DIR="$2"
        shift 2
        ;;
      --verify)
        VERIFY=1
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      -*)
        echo "ERROR: Unknown option $1" >&2
        usage >&2
        exit 1
        ;;
      *)
        if [ -n "${INPUT_PATH}" ]; then
          echo "ERROR: Multiple list files provided." >&2
          exit 1
        fi
        INPUT_PATH="$1"
        shift
        ;;
    esac
  done

  if [ -z "${INPUT_PATH}" ]; then
    INPUT_PATH="${DEFAULT_LIST}"
  fi

  if [ ! -s "${INPUT_PATH}" ]; then
    echo "ERROR: Input list ${INPUT_PATH} is missing or empty." >&2
    exit 1
  fi
}

main() {
  parse_args "$@"
  ensure_out_dir

  success=0
  total=0

  while IFS=' ' read -r apk_url major rest; do
    [ -z "${apk_url}" ] && continue
    case "${apk_url}" in
      \#*) continue ;;
    esac
    if [ -n "${PGDUMP_TARGET_MAJOR:-}" ] && [ "${PGDUMP_TARGET_MAJOR}" != "${major}" ]; then
      continue
    fi
    total=$((total + 1))
    if download_and_extract "${apk_url}" "${major}"; then
      success=$((success + 1))
      if [ "${VERIFY}" -eq 1 ]; then
        verify_binary "${OUT_DIR}/pg_dump_${major}" "${major}" "pg_dump_${major}"
        verify_binary "${OUT_DIR}/pg_restore_${major}" "${major}" "pg_restore_${major}"
      fi
    else
      echo "[${major}] WARNING: Failed to process ${apk_url}" >&2
    fi
  done < "${INPUT_PATH}"

  echo "Completed ${success}/${total} downloads into ${OUT_DIR}" >&2
  if [ "${success}" -eq 0 ]; then
    exit 1
  fi
}

main "$@"
