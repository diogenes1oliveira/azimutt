#!/usr/bin/env sh
set -eu

BASE_URL="${BASE_URL:-https://dl-cdn.alpinelinux.org/alpine}"
ARCH="${ARCH:-x86_64}"
REPOSITORIES="community main"

log() {
  ts="$(date +"%Y-%m-%dT%H:%M:%S%z")"
  printf '[%s] %s\n' "${ts}" "$*" >&2
}

usage() {
  printf 'Usage: %s <alpine_release> <pg_major>\n' "$0" >&2
}

if [ "$#" -ne 2 ]; then
  usage
  exit 1
fi

ALPINE_RELEASE="$1"
PG_MAJOR="$2"
PKG="postgresql${PG_MAJOR}-client"

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/verify-pgdump.XXXXXX")"

cleanup() {
  rm -rf "${TMP_DIR}"
}
trap cleanup INT TERM EXIT

log "Starting verification for Alpine=${ALPINE_RELEASE} PG=${PG_MAJOR}"

for repo in ${REPOSITORIES}; do
  INDEX_URL="${BASE_URL}/${ALPINE_RELEASE}/${repo}/${ARCH}"
  log "Searching ${INDEX_URL} for ${PKG}"

  html="$(curl -fsSL "${INDEX_URL}/" 2>/dev/null || true)"
  if [ -z "${html}" ]; then
    log "Unable to fetch index ${INDEX_URL}"
    continue
  fi

  pkg_file="$(printf '%s' "${html}" | grep -Eo "${PKG}-[^\"']+\\.apk" | sort -V | tail -n1 || true)"
  if [ -z "${pkg_file}" ]; then
    log "Package ${PKG} not found in ${repo}"
    continue
  fi

  APK_URL="${INDEX_URL}/${pkg_file}"
  log "Candidate ${APK_URL}"

  if ! wget -q -O "${TMP_DIR}/pkg.apk" "${APK_URL}"; then
    log "Download failed for ${APK_URL}"
    continue
  fi

  if ! tar -xzf "${TMP_DIR}/pkg.apk" -C "${TMP_DIR}" >/dev/null 2>&1; then
    log "Failed to extract ${APK_URL}"
    continue
  fi

  PG_DUMP="$(find "${TMP_DIR}" -type f -path "*/pg_dump" | head -n1 || true)"
  if [ -z "${PG_DUMP}" ] || [ ! -x "${PG_DUMP}" ]; then
    log "pg_dump not found in ${APK_URL}"
    continue
  fi

  log "Found pg_dump at ${PG_DUMP}"
  printf '%s %s\n' "${APK_URL}" "${PG_MAJOR}"
  exit 0
done

log "No matching pg_dump binaries found."
exit 0

