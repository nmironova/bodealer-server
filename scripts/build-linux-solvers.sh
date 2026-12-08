#!/bin/sh
# Build Linux binaries without writing to the native source checkout.
set -eu
source_dir=${1:-../BoDealer}
platform=${2:-linux/amd64}
repo_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
case "$platform" in
  linux/amd64) output_dir="$repo_dir/exes/linux";;
  linux/arm64) output_dir="$repo_dir/build/linux-arm64";;
  *) echo "Expected linux/amd64 or linux/arm64, got $platform" >&2; exit 1;;
esac
source_dir=$(CDPATH= cd -- "$source_dir" && pwd)
if [ ! -f "$source_dir/CMakeLists.txt" ]; then
  echo "Expected a BoDealer CMake checkout: $source_dir" >&2
  exit 1
fi
context=$(mktemp -d "${TMPDIR:-/tmp}/bodealer-native.XXXXXX")
container="bodealer-native-copy-$$"
created=false
cleanup() {
  if [ "$created" = true ]; then docker rm "$container" >/dev/null; fi
  rm -rf "$context"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir -p "$context/src/sln"
cp "$source_dir/CMakeLists.txt" "$context/src/"
cp -R "$source_dir/walrus" "$source_dir/dds-develop" "$context/src/"
cp -R "$source_dir/sln/Oscar" "$context/src/sln/"
cat > "$context/Dockerfile" <<'BUILD'
FROM node:22-bookworm-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential cmake libncurses-dev && rm -rf /var/lib/apt/lists/*
COPY src/ /src/
RUN cmake -S /src -B /build -DCMAKE_BUILD_TYPE=Release -DBUILD_TESTING=OFF \
    && cmake --build /build --parallel 2
FROM scratch
COPY --from=build /build/bin/walrus /walrus
COPY --from=build /build/bin/oscar /oscar
CMD ["/walrus"]
BUILD
image="bodealer-native-build:${platform#linux/}"
docker build --platform "$platform" -t "$image" "$context"
docker create --platform "$platform" --name "$container" "$image" >/dev/null
created=true
docker cp "$container:/walrus" "$context/walrus"
docker cp "$container:/oscar" "$context/oscar"
chmod 755 "$context/walrus" "$context/oscar"
sh "$repo_dir/scripts/check-linux-architecture.sh" "$context" "${platform#linux/}"
mkdir -p "$output_dir"
cp "$context/walrus" "$context/oscar" "$output_dir/"
echo "$platform solvers written to $output_dir."
