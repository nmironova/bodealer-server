#!/usr/bin/env bash
set -euo pipefail
umask 077

fail() { printf '%s\n' "$1" >&2; exit 1; }

project=${1:-}
revision=${2:-}
[[ "$project" == bodealer-server && "$revision" =~ ^[0-9a-f]{40}$ ]] ||
  fail 'Expected Compose project bodealer-server and a full Git commit SHA.'

root=/opt/bodealer/bodealer-server
env_file="$root/.env"
[[ -f "$env_file" && -r "$env_file" ]] || fail 'The existing production .env must be readable.'
deploy_dir="$root/.deploy"
last_good="$deploy_dir/last-good"
jobs_volume=bodealer-server_jobs
mkdir -p "$deploy_dir/releases"
exec 9>"$deploy_dir/lock"
flock -n 9 || fail 'Another production deployment holds the VPS lock.'

container=$(docker ps -aq \
  --filter "label=com.docker.compose.project=$project" \
  --filter label=com.docker.compose.service=api \
  --filter label=com.docker.compose.oneoff=False)
[[ "$container" =~ ^[0-9a-f]+$ ]] || fail 'Expected exactly one existing api container in the configured Compose project.'
volume=$(docker inspect --format '{{range .Mounts}}{{if and (eq .Destination "/app/jobs") (eq .Type "volume")}}{{.Name}}{{end}}{{end}}' "$container")
[[ "$volume" == "$jobs_volume" ]] || fail 'The existing api must mount bodealer-server_jobs at /app/jobs.'

image_for() { printf '%s-api:%s\n' "$project" "${1##*/}"; }

write_image_override() {
  printf 'services:\n  api:\n    image: %s\n' "$(image_for "$1")" > "$1/compose.image.yml"
}

compose_for() {
  local release=$1
  shift
  docker compose --project-name "$project" --env-file "$env_file" \
    --file "$release/docker-compose.yml" --file "$release/compose.image.yml" "$@"
}

check_volume() {
  local planned_volume
  # Never print resolved Compose config. It contains the production environment.
  if ! planned_volume=$(compose_for "$1" config --format json 2>/dev/null | python3 -c '
import json, sys
config = json.load(sys.stdin)
mount, = (m for m in config["services"]["api"]["volumes"] if m["target"] == "/app/jobs")
if mount["type"] != "volume":
    sys.exit("The planned /app/jobs mount must be a named volume.")
print(config["volumes"][mount["source"]]["name"])
' 2>/dev/null); then
    printf 'Cannot resolve the planned jobs volume. Check the Compose files and production .env on the VPS.\n' >&2
    return 1
  fi
  if [[ "$planned_volume" != "$jobs_volume" ]]; then
    printf 'Compose would change the existing /app/jobs volume.\n' >&2
    return 1
  fi
}

healthy() {
  [[ "$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$1")" == healthy ]]
}

activate() {
  local running
  compose_for "$1" up --detach --no-deps --no-build --pull never --force-recreate --wait --wait-timeout 120 api ||
    return 1
  running=$(compose_for "$1" ps -q api) || return 1
  [[ "$running" =~ ^[0-9a-f]+$ ]] && healthy "$running"
}

record_last_good() {
  printf '%s\n' "${1##*/}" > "$last_good.tmp"
  mv -f "$last_good.tmp" "$last_good"
}

release=$(mktemp -d "$deploy_dir/releases/$revision.XXXXXXXX")
tar --extract --file=- --directory="$release" --no-same-owner
write_image_override "$release"
check_volume "$release"

if [[ -e "$last_good" ]]; then
  IFS= read -r previous_name < "$last_good" || fail 'Cannot read the last known-good release.'
  [[ "$previous_name" =~ ^([0-9a-f]{40}|initial)\.[a-zA-Z0-9]{8}$ ]] ||
    fail 'Invalid last known-good release metadata.'
  previous="$deploy_dir/releases/$previous_name"
else
  # Import the initial API only when the original Compose config can be verified.
  healthy "$container" || fail 'No rollback metadata and the existing API is unhealthy. Restore it before deploying.'
  config_files=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project.config_files"}}' "$container")
  [[ "$config_files" == "$root/docker-compose.yml" ]] ||
    fail 'No rollback metadata and the existing API was not created with the original Compose file. Restore a known-good API from that file before deploying.'
  running_hash=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.config-hash"}}' "$container")
  if ! resolved_hash=$(docker compose --project-name "$project" --env-file "$env_file" \
    --file "$config_files" config --hash api 2>/dev/null); then
    fail 'Cannot verify the original Compose configuration for rollback.'
  fi
  [[ -n "$running_hash" && "$resolved_hash" == "api $running_hash" ]] ||
    fail 'The original Compose configuration differs from the running API. Restore a matching configuration before deploying.'
  previous=$(mktemp -d "$deploy_dir/releases/initial.XXXXXXXX")
  cp "$config_files" "$previous/docker-compose.yml"
  write_image_override "$previous"
  check_volume "$previous"
  original_image=$(docker inspect --format '{{.Image}}' "$container")
  docker image tag "$original_image" "$(image_for "$previous")"
  record_last_good "$previous"
  printf 'Saved the healthy initial API as rollback release %s.\n' "${previous##*/}"
fi

check_volume "$previous"
docker image inspect "$(image_for "$previous")" >/dev/null 2>&1 ||
  fail 'The last known-good Docker image is missing. Restore it before deploying.'

printf 'Building api for %s in %s\n' "$revision" "$release"
compose_for "$release" build api
printf 'Recreating api and waiting for its Docker health check.\n'
if ! activate "$release"; then
  printf 'Deployment failed. Rolling back to %s.\n' "${previous##*/}" >&2
  if check_volume "$previous" && activate "$previous"; then
    fail 'Rollback succeeded. The previous API is healthy. The deployment failed.'
  fi
  fail 'Rollback failed. The previous API could not be restored to health. Operator intervention is required.'
fi
record_last_good "$release"
printf 'Production api is healthy for %s\n' "$revision"
