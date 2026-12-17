#!/bin/sh
# Maps the host CPU to the architecture names Chrome packages use. Oracle (ARM64) and other
# aarch64 machines map to arm64; x86_64/amd64 maps to amd64. Anything else fails clearly instead
# of downloading an x86-only package. GRAFT_UNAME_M is a test hook; production uses uname -m.
set -eu

machine="${GRAFT_UNAME_M:-$(uname -m)}"
case "$machine" in
  x86_64|amd64|x64)
    printf '%s\n' "amd64"
    ;;
  aarch64|arm64|armv8*|armv9*)
    printf '%s\n' "arm64"
    ;;
  *)
    printf 'Unsupported CPU architecture: %s (supported: amd64, arm64)\n' "$machine" >&2
    exit 1
    ;;
esac
