#!/bin/sh
set -eu
runtime=${1:-/app/exes/linux}
case "$(uname -m)" in
  x86_64) architecture=amd64;;
  aarch64) architecture=arm64;;
  *) echo 'Unsupported solver runtime architecture' >&2; exit 1;;
esac
sh "$(dirname "$0")/check-linux-architecture.sh" "$runtime" "$architecture"
for name in walrus oscar; do
  binary="$runtime/$name"
  # Statically linked binaries have no loader or shared dependencies to check.
  if readelf -l "$binary" | grep -q INTERP; then
    dependencies=$(ldd "$binary") || exit 1
    echo "$dependencies"
    if echo "$dependencies" | grep -q 'not found'; then
      echo "Missing native dependency for $binary" >&2
      exit 1
    fi
  fi
done
