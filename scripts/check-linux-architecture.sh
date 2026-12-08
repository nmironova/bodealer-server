#!/bin/sh
set -eu

runtime=$1
case "$2" in
  amd64) machine='x86-64';;
  arm64) machine='ARM aarch64';;
  *) echo "Unsupported Linux solver architecture: $2" >&2; exit 1;;
esac

failed=0
for name in walrus oscar; do
  binary="$runtime/$name"
  if [ ! -f "$binary" ] || [ ! -x "$binary" ]; then
    echo "Missing or non-executable Linux solver: $binary" >&2
    failed=1
    continue
  fi
  description=$(LC_ALL=C file -b "$binary")
  case "$description" in
    "ELF 64-bit LSB "*,\ "$machine",\ *) printf '%s: %s\n' "$binary" "$description";;
    *)
      printf '%s: expected Linux %s ELF, found %s\n' "$binary" "$2" "$description" >&2
      failed=1;;
  esac
done
exit "$failed"
