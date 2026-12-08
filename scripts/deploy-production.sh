#!/usr/bin/env bash
set -euo pipefail
umask 077

fail() { printf '%s\n' "$1" >&2; exit 1; }

project=${1:-}
revision=${2:-}
[[ "$project" =~ ^[a-z0-9][a-z0-9_-]*$ && "$revision" =~ ^[0-9a-f]{40}$ ]] ||
  fail 'Expected the existing Compose project name and a full Git commit SHA.'

root=/opt/bodealer/bodealer-server
env_file="$root/.env"
[[ -f "$env_file" && -r "$env_file" ]] || fail 'The existing production .env must be readable.'
deploy_dir="$root/.deploy"
mkdir -p "$deploy_dir/releases"
exec 9>"$deploy_dir/lock"
flock -n 9 || fail 'Another production deployment holds the VPS lock.'

container=$(docker ps -aq \
  --filter "label=com.docker.compose.project=$project" \
  --filter label=com.docker.compose.service=api \
  --filter label=com.docker.compose.oneoff=False)
[[ "$container" =~ ^[0-9a-f]+$ ]] || fail 'Expected exactly one existing api container in the configured Compose project.'
volume=$(docker inspect --format '{{range .Mounts}}{{if and (eq .Destination "/app/jobs") (eq .Type "volume")}}{{.Name}}{{end}}{{end}}' "$container")
[[ -n "$volume" ]] || fail 'The existing api container must have a named volume at /app/jobs.'

release=$(mktemp -d "$deploy_dir/releases/$revision.XXXXXXXX")
tar --extract --file=- --directory="$release" --no-same-owner
compose=(docker compose --project-name "$project" --env-file "$env_file" --file "$release/docker-compose.yml")

# Resolve the new mount without printing the environment values in Compose output.
if ! planned_volume=$("${compose[@]}" config --format json 2>/dev/null | python3 -c '
import json, sys
config = json.load(sys.stdin)
mount, = (m for m in config["services"]["api"]["volumes"] if m["target"] == "/app/jobs")
if mount["type"] != "volume":
    sys.exit("The planned /app/jobs mount must be a named volume.")
print(config["volumes"][mount["source"]]["name"])
' 2>/dev/null); then
  fail 'Cannot resolve the planned jobs volume. Check the release Compose file and production .env on the VPS.'
fi
[[ "$planned_volume" == "$volume" ]] || fail 'Deployment would change the existing /app/jobs volume.'

printf 'Building api for %s in %s\n' "$revision" "$release"
"${compose[@]}" build api
printf 'Recreating api and waiting for its Docker health check.\n'
"${compose[@]}" up --detach --no-deps --no-build --force-recreate --wait --wait-timeout 120 api
container=$("${compose[@]}" ps -q api)
[[ "$container" =~ ^[0-9a-f]+$ ]] || fail 'Expected one running api container after deployment.'
health=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$container")
[[ "$health" == healthy ]] || fail 'The deployed api did not pass its Docker health check.'
printf 'Production api is healthy for %s\n' "$revision"
