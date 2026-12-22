# BoDealer process supervisor

This is the small HTTP service used by `bodealer-ui`. It starts one native Walrus process per uploaded task, captures its output, exposes its result, and terminates Walrus and its Oscar child when a task is cancelled.

## Prerequisites

- Node.js 18 or newer
- A CMake build of BoDealer with Walrus and Oscar colocated in `build/bin`

Install the server packages with `npm install`. Installing npm packages does not install native solvers; build or supply Walrus and Oscar separately.

## Configure and run

The server resolves Walrus in this order:

1. `WALRUS_PATH` (the full executable path)
2. `BODEALER_BIN_DIR` plus `Walrus.exe` on Windows or `walrus` on macOS/Linux
3. Platform-local runtime directory: `exes/darwin`, `exes/linux`, or `exes/win32`, selected automatically

The matching runtime directory must contain the pair produced by that platform's CMake build:

- macOS: `exes/darwin/walrus` and `exes/darwin/oscar`
- Linux: `exes/linux/walrus` and `exes/linux/oscar`
- Windows: `exes/win32/Walrus.exe` and `exes/win32/Oscar.exe`

To refresh a platform, copy both files from BoDealer's `build/bin` into its directory. Do not mix binaries from different platforms or builds. `WALRUS_PATH` and `BODEALER_BIN_DIR` remain useful when executables should stay outside this repository.

To run directly against the local sibling checkout on macOS or Linux instead:

```sh
BODEALER_BIN_DIR=/Users/nastya/private/BoDealer/build/bin npm start
```

The same build can be selected by its full path:

```sh
WALRUS_PATH=/Users/nastya/private/BoDealer/build/bin/walrus npm start
```

Linux uses the same environment-variable syntax. Ensure both `walrus` and `oscar` are executable and colocated.

Windows PowerShell:

```powershell
$env:BODEALER_BIN_DIR = 'C:\src\BoDealer\build\bin'
npm start
```

Or set `$env:WALRUS_PATH` to the full `Walrus.exe` path. The service listens on port 3001 by default; set `PORT` to override it.

## API and lifecycle

`POST /tasks` accepts multipart form data with a required `configFile` and returns HTTP 202 with the task ID. Walrus runs directly with `-cfgname`, `-logresult`, and `-exitondone`, using its executable directory as the working directory so it can locate Oscar.

`GET /tasks/:id` returns `running`, `completed`, `failed`, or `cancelled`. While a task is running, `resultText` contains Oscar's result file as currently written and `logTail` contains the latest combined Walrus stdout/stderr (up to 64 KiB). These fields continue to contain the final output after completion; `result` remains an alias of `resultText` for existing clients. `DELETE /tasks/:id` cancels an active process tree.

Task files remain isolated under `jobs/<uuid>/`. In-memory process handles do not survive a server restart, so tasks from an earlier server process can be inspected but not cancelled.

Run focused tests with `npm test`.

For development, `npm run dev` watches only the server source and package manifest. Job state, logs, and results under `jobs/` are deliberately excluded so creating a task cannot restart the supervisor while Walrus is running.

## Service token authentication

The Next.js BFF authenticates beta users and forwards backend requests with:

```text
Authorization: Bearer <BACKEND_API_TOKEN>
```

`BACKEND_API_TOKEN` is a private server-side environment variable. When configured,
all endpoints require it except **GET /health**. This covers submission, listing,
polling/progress/results, cancellation, and any future routes by default. The
legacy Nest server in `bodealer-server/` uses the same middleware, including its
`/tasks/hello` route. No separate result/download/management route exists in the
production supervisor today; future additions inherit protection.

Missing, malformed and incorrect credentials receive the same HTTP 401 JSON:
`{"error":"Unauthorized"}`, with `WWW-Authenticate: Bearer`. Existing authorized
responses are unchanged. Tokens are compared as equal-sized SHA-256 digests using
[Node's timingSafeEqual](https://nodejs.org/docs/latest-v22.x/api/crypto.html#cryptotimingsafeequala-b).
Authentication runs before body/upload parsing and task access. The token is not
stored in task state, returned by the API, logged, or forwarded to Walrus/Oscar.
Health responses expose only service status, task counts and the concurrency limit.

Environment behavior:

| Environment | Missing, empty or whitespace-only token | Configured token |
| --- | --- | --- |
| `NODE_ENV=production` | Startup fails before recovery or listening | Authentication required |
| Development/test or unset `NODE_ENV` | Authentication disabled for local compatibility | Authentication required |

A configured token must use Bearer-token characters (hex/base64url work); invalid
characters fail startup without printing the value. Do not use the no-token
local mode for a publicly reachable service. Tokens are read once at startup;
restart/recreate the service when rotating them. There is no cookie or user
account authentication in this backend.

For local authenticated development, export `BACKEND_API_TOKEN` securely in the
shell and run `npm start`. With Node.js 22, an existing private `.env` file can
instead be loaded explicitly:

```sh
node --env-file=.env server.js
```

`npm start` does not automatically load `.env`; Docker Compose does. Ordinary
`npm test` remains usable without a token. Auth tests and real solver tests use
random, disposable test credentials and never require your deployment secret.

For Docker/VPS deployment, create `.env` from `.env.example` and fill in a strong
random token, or inject the variable from your host's secret configuration.
Keep the same value only in the BFF's private server environment. `.env` files
are ignored by Git and excluded from the Docker build context; `.env.example`
contains no secret. Do not put the token in the Dockerfile or a build argument.
Compose requires a nonempty variable, and the production server independently
checks it.

An alternative that creates a fresh private `.env` without printing the token
or overwriting an existing file is:

```sh
node <<'NODE'
const fs = require('node:fs');
const { randomBytes } = require('node:crypto');
fs.writeFileSync('.env', `BACKEND_API_TOKEN=${randomBytes(32).toString('hex')}\n`,
  { mode: 0o600, flag: 'wx' });
NODE

docker compose up -d --build
curl http://127.0.0.1:3001/health
```

When rotating the token in `.env`, recreate the container (`docker compose up -d
--force-recreate`); `docker compose restart` does not apply new environment values.
Keep HTTPS between Vercel and the VPS and keep the backend bound behind the
reverse proxy. Configure request logging to exclude Authorization headers.

### Required BFF changes

The sibling `bodealer-ui/bodealer-ui` currently needs these **server-side** edits
before it can call the protected backend:

- `app/lib/actions.ts`: add the Bearer header to multipart calculation submission.
- `app/api/tasks/[taskId]/route.ts`: replace `X-API-Key` on GET/DELETE with the
  Bearer header for polling and cancellation.
- `app/api/tasks/route.ts`: replace `X-API-Key` there too. This older POST route
  also sends JSON; the production supervisor requires multipart `configFile`,
  so align its payload or retire it if the server action is the active path.

Use the private `BACKEND_API_TOKEN` environment variable on Vercel/Next.js, never
`NEXT_PUBLIC_*`, client components, browser storage, URLs, or response payloads.
A shared server-only fetch helper can validate that the variable is present and
set `Authorization: Bearer ...` consistently. Do not forward the browser's
Authorization header to this backend. All BFF routes **and server actions** must
check the beta user's session before making backend calls. This backend change
does not add those frontend user checks or modify the sibling UI repository.

## Read-only admin API

Set `ADMIN_BACKEND_API_TOKEN` to a separate, random bearer token to enable
admin access. Missing or empty values disable admin access. The server
rejects malformed values and configurations that reuse the beta token.
Keep both tokens server-side. For a future production deployment, add the
admin value to the existing VPS `.env` and to the Next.js server-only
environment once Phase 2 is ready. Compose injects the value when the API
container is recreated. The backend strips both tokens from the solver
environment. Keep the API behind HTTPS and exclude Authorization headers
from proxy logs.

| Credential | `GET /health` | Existing beta endpoints | `/admin/*` |
| --- | --- | --- | --- |
| None or invalid | Public | 401 in production | 401 |
| Beta token | Public | Allowed | 401 |
| Configured admin token | Public | 401 | Read access |

Local development still allows beta requests without a token when
`BACKEND_API_TOKEN` is unset. A configured admin bearer token still cannot
authorize beta routes in that mode. Admin responses use JSON and
`Cache-Control: private, no-store`, including errors. Error responses use
`{"error":"…"}`. An invalid ID or malformed path returns 400, rejected
credentials return 401, an unknown job or route returns 404, and an
unexpected read error returns a generic 500. The admin API exposes no
operations that modify jobs.

```sh
export BACKEND_API_TOKEN=local-beta-placeholder
export ADMIN_BACKEND_API_TOKEN=local-admin-placeholder
npm start
# In a second terminal, set ADMIN_BACKEND_API_TOKEN to the same local value.
curl -fsS -H "Authorization: Bearer $ADMIN_BACKEND_API_TOKEN" http://127.0.0.1:3001/admin/overview
curl -fsS -H "Authorization: Bearer $ADMIN_BACKEND_API_TOKEN" \
  http://127.0.0.1:3001/admin/jobs/9f9600f5-2596-449d-8c64-c8e9599592ab
```

### GET /admin/overview

Returns one snapshot. The server status is `ok` (HTTP 200), `starting`,
`stopping`, or `unavailable` (HTTP 503 with the same snapshot shape).
`observedAt` is the UTC time the response snapshot was assembled.
`uptimeSeconds` is Node process uptime, which may be fractional.

```json
{
  "server": { "status": "ok", "observedAt": "2026-01-01T12:00:03.000Z", "uptimeSeconds": 231.6 },
  "resources": {
    "cpu": { "scope": "cgroup-v2", "usageCores": 1.25, "capacityCores": 2 },
    "memory": { "scope": "cgroup-v2", "usageBytes": 104857600, "limitBytes": null },
    "disk": { "scope": "jobs-filesystem", "totalBytes": 10737418240, "availableBytes": 8589934592 }
  },
  "scheduler": { "occupiedSlots": 0, "maxConcurrentTasks": 2, "queueDepth": 0, "maxQueuedTasks": 20 },
  "jobCounts": { "running": 0, "queued": 0, "completed": 1, "failed": 0, "cancelled": 0, "total": 1 },
  "recentJobs": [
    {
      "id": "9f9600f5-2596-449d-8c64-c8e9599592ab", "taskName": "Example", "solverType": "walrus",
      "status": "completed", "createdAt": "2026-01-01T12:00:00.000Z", "startedAt": "2026-01-01T12:00:00.100Z",
      "finishedAt": "2026-01-01T12:00:02.100Z", "queueWaitMs": 100, "executionMs": 2000, "exitCode": 0
    }
  ]
}
```

The last completed resource sample is read from memory. Sampling runs every
two seconds while admin access is enabled. CPU and memory are scoped to the
Linux v2 cgroup containing the API process, which includes its solver
children. CPU usage is the delta in cgroup CPU time divided by elapsed
monotonic time, in cores. It can exceed 1 and is `null` until there are two
usable samples. CPU capacity is the smaller of a finite local quota and the
effective CPU-set count when both are available. An unlimited quota
contributes no numeric limit. Memory reports cgroup usage and the finite
local cgroup limit in bytes. An ancestor cgroup can impose a tighter quota
or memory limit than the values reported here.

Unavailable values are `null`. On platforms without a visible v2 cgroup,
CPU and memory values and their scopes are `null`. Disk reports total and
available bytes from the filesystem containing `JOBS_DIR`, including
availability on non-Linux hosts that support filesystem stats. It measures
filesystem capacity rather than the size of job files.

`jobCounts` covers the recovered in-memory registry. Its `running` count can
differ from occupied slots while a job starts, stops, or finalizes.
`recentJobs` contains up to 50 entries ordered by descending `createdAt`,
with missing dates last and IDs breaking ties. This endpoint reads no job
artifacts. Job durations are milliseconds. A queued job's wait advances
until it starts or finishes. A running job's execution time advances until
it finishes. An unknown start, finish, or creation time can make the
corresponding duration `null`. A cancelled job that never started has no
execution duration. Task names are recorded for new submissions with one
unambiguous active `TASK NAME` header up to 200 characters. Historical jobs
without recorded metadata may have a null name or solver type.

### GET /admin/jobs/:id

Returns the same job fields as overview, plus an `error` object with a safe
`code` and `message`, or `null`. Treat codes as display hints. Error
messages omit raw solver arguments and OS paths. Existing UUID directories
with missing, invalid, or unreadable state can still return artifact
previews with status `unknown`. These directories are excluded from the
overview registry.

```json
{
  "job": {
    "id": "9f9600f5-2596-449d-8c64-c8e9599592ab", "taskName": "Example", "solverType": "walrus",
    "status": "completed", "createdAt": "2026-01-01T12:00:00.000Z", "startedAt": "2026-01-01T12:00:00.100Z",
    "finishedAt": "2026-01-01T12:00:02.100Z", "queueWaitMs": 100, "executionMs": 2000, "exitCode": 0, "error": null
  },
  "artifacts": {
    "configuration": { "exists": true, "preview": "TASK NAME: Example\n", "sizeBytes": 19, "truncated": false },
    "result": { "exists": true, "preview": "", "sizeBytes": 0, "truncated": false },
    "logs": { "exists": false, "preview": null, "sizeBytes": null, "truncated": false }
  }
}
```

The configuration and result previews read up to 256 KiB each from the
start of their files. The log preview reads up to 64 KiB from the tail.
`sizeBytes` is the file size observed before that artifact's read. The
three reads are independent and a running solver can append or truncate
data during a request. A short read can yield a shorter preview, flagged
as truncated relative to the observed size. Empty files have an empty
string preview. Missing files have a null preview and size. Windows-1251
configuration uploads are decoded using their recorded encoding. Historical
configurations without saved encoding, results, and logs use UTF-8. A partial
multibyte character or legacy text without encoding metadata may display a
replacement character. The underlying bytes and beta responses are preserved.

Run `npm test` for admin HTTP, sampler, and backend regression tests.
`npm run test:docker` also checks admin authentication, previews, and live
resource collection with the Linux solver image.

## Queue, health, and recovery

`MAX_CONCURRENT_TASKS` is a positive integer, default **2**. One Node instance
owns a FIFO queue; each running task consumes one slot until its process closes
and state/log finalization finishes. `MAX_QUEUED_TASKS` is a positive integer
with a default of **20** waiting jobs. Additional tasks return HTTP 202 with
`queued` status while there is room. A full queue returns HTTP 429 with
`{"error":"Task queue is full"}` before a job directory is created.
Cancelling a waiting job frees its queue position without launching it.
Uploads are admitted when configuration and initial state are saved.

`MAX_TASK_RUNTIME_SECONDS` defaults to **3600** and accepts whole seconds from
1 to 2,147,483. The timer starts when Walrus is launched. A timeout marks the
task failed with the configured limit in the error and uses the same process
termination mechanism as cancellation. Queued time is excluded.

`GET /health` returns `status`, `runningTasks`, `queuedTasks`, and
`maxConcurrentTasks`, without starting a calculation. Counts include slots
reserved during startup/finalization. It returns 503 during shutdown or recovery
failure.

`JOBS_DIR` overrides the default `<repository>/jobs` directory. Task paths are
absolute; each UUID retains its configuration, logs, results and state. State
updates are serialized and atomically renamed. Walrus still runs with its
executable directory as cwd. Oscar remains beside Walrus. On POSIX each solver
pair has a dedicated process group; cancellation signals the whole group with
SIGTERM and, after 500 ms, SIGKILL. Windows retains `taskkill /T /F`.

Startup reads existing states before accepting requests. Completed, failed and
cancelled tasks and their files remain available. Previously **running and queued
work becomes failed**, with an interruption explanation and end timestamp.
Nothing is automatically retried. Persisted PIDs are historical data and are
never signalled on recovery. Startup logs the job ID and reason when a state
file is missing, unreadable, or malformed, then continues with the other jobs.
Files in skipped directories are preserved. A direct task lookup can still
return logs and results with status `unknown`.

SIGTERM and SIGINT stop admissions and queue scheduling, mark unfinished tasks
failed, terminate their process groups, and flush final state before exit.
Shutdown has a 15-second deadline; Compose allows 25 seconds. A forced container
stop kills its processes; the next startup recovers interrupted disk states.
Outside containers, killing Node with SIGKILL can leave native children; use
normal signals and an OS process supervisor. Never run two Node instances
against the same jobs directory.

## Docker on a single Linux host

The production image uses the committed Linux AMD64 pair in `exes/linux`.
Docker Engine/Desktop or Colima and Compose v2 are required. To rebuild
the production solvers from the sibling C++ checkout, use:

```sh
sh scripts/build-linux-solvers.sh ../BoDealer linux/amd64
DOCKER_DEFAULT_PLATFORM=linux/amd64 docker compose build api
```

The helper copies only build sources into a temporary Docker context, compiles
in a Debian bookworm AMD64 image and validates both executables before writing
them into `exes/linux`. It leaves the
C++ checkout unchanged and does not rely on Colima sharing the host project path.
It retains the platform-specific image `bodealer-native-build:amd64` for
inspection and build caching. Its temporary copy container and host context
are removed automatically. On an ARM host, the AMD64 build requires Docker
AMD64 emulation.

Build the unchanged native source on Debian 12/bookworm for the deployment CPU.
The sibling BoDealer checkout uses CMake, C++17, Threads, curses, and a static DDS
library. For example, in a Debian bookworm Linux build environment:

```sh
apt-get update
apt-get install -y build-essential cmake libncurses-dev
cmake -S /src/BoDealer -B /tmp/bodealer-build -DCMAKE_BUILD_TYPE=Release -DBUILD_TESTING=OFF
cmake --build /tmp/bodealer-build --parallel 2
cp /tmp/bodealer-build/bin/walrus /src/bodealer-server/exes/linux/walrus
cp /tmp/bodealer-build/bin/oscar /src/bodealer-server/exes/linux/oscar
```

`/src/BoDealer` and `/src/bodealer-server` above are paths mounted into that
build environment; the server repository does not contain the native source.
Do not copy macOS builds or compile on a newer glibc distribution and assume
compatibility.

For native Linux ARM64 development, build a separate pair and explicitly
select it for the local Docker image:

```sh
sh scripts/build-linux-solvers.sh ../BoDealer linux/arm64
DOCKER_DEFAULT_PLATFORM=linux/arm64 docker compose build --build-arg LINUX_SOLVER_DIR=build/linux-arm64 api
DOCKER_DEFAULT_PLATFORM=linux/arm64 docker compose up -d --no-build api
```

The ARM64 output directory is gitignored. The production SSH archive includes
only the AMD64 solver directory. Direct macOS development uses `exes/darwin`.

Native runtime inspection: the sibling `CMakeLists.txt` links DDS statically
and Walrus to curses; the Docker image installs `libncurses6`, `libncursesw6`, `libtinfo6`,
`libstdc++6` and `libgcc-s1` (glibc comes from Debian). The build checks each
solver's ELF format, architecture/loader and `ldd` dependencies, and fails if
anything is missing. CI also validates the ELF architecture of both committed
binaries before starting the Linux Docker suite on an x64 runner.

In the inspected POSIX implementation, `waOwl.cpp` resolves Oscar from Walrus's
executable directory and forwards `-logresult`; `waConfig.cpp` accepts the
absolute config path, and Oscar's pipe mode appends to the supplied result file.
The scoring tables are compiled into the executables. No external resource
pack was identified for the normal pipe-mode calculation. The image copies
**all of `exes/linux`**, so include any resources required by your specific
build there. Legacy command/progress/solution names are relative to cwd; only
the regular API/pipe-mode workload has been concurrency-tested. Additional
native modes or different builds need the real Linux integration check before
use. Do not configure a shared Oscar HTTP service for these per-task launches.

Build and start from this repository:

```sh
docker compose build
docker compose up -d
curl http://127.0.0.1:3001/health
```

The image uses Node.js 22 on Debian bookworm, runs as the `node` user, and uses
tini to forward signals and reap native children. The named Compose `jobs`
volume mounts at `/app/jobs` and survives container recreation. The image's
health check probes the API only. Compose restarts the service unless stopped
explicitly; an unhealthy result alone does not restart a running container.
See the [Docker Compose service reference](https://docs.docker.com/reference/compose-file/services/)
for restart, healthcheck, port and shutdown settings.

Settings:

```sh
MAX_CONCURRENT_TASKS=2 PORT=3001 docker compose up -d
```

`PORT` here selects the host port; the container API remains on 3001. Compose
binds to **127.0.0.1**. A host HTTPS reverse proxy should expose it to the Vercel
UI. The service requires the private BFF token and does not set a browser CORS
policy. Keep requests server-to-server through authenticated Next.js routes and
server actions. Public unrestricted solver access is not a deployment assumption.

Inside Docker, `BODEALER_BIN_DIR` defaults to `/app/exes/linux`; `WALRUS_PATH`
can override it. Paths passed to Compose must refer to locations **inside the
container**. Custom runtime paths require a corresponding bind mount and
read/execute access for UID 1000. Direct `docker run` can override `JOBS_DIR`;
mount a writable volume at the same location. Compose intentionally fixes the
persistent path at `/app/jobs`.

Operations:

```sh
docker compose logs -f api
docker compose stop api
docker compose start api
docker compose restart api
docker compose down
docker compose up -d
```

`down` preserves the named jobs volume. Do not use `down -v` if you want to keep
results. Inspect task files with `docker compose exec api ls -l /app/jobs`.
For a host bind mount instead of the named volume, ensure UID 1000 can write it.

## GitHub Actions and the Hetzner VPS

The [CI and production deployment workflow](.github/workflows/ci-deploy.yml)
runs `npm test` and the real Linux Docker lifecycle suite for pull requests
to `main`. Pushes to `main` and manual runs from `main` run those same tests
before requesting approval in the `production` GitHub Environment. Docker CI
uses isolated test containers and volumes.

### One-time setup

1. On the VPS, identify the existing project and check the CPU architecture.
   Verify the existing API belongs to `bodealer-server` and uses the named
   volume `bodealer-server_jobs` at `/app/jobs`.

   ```sh
   uname -m
   sudo docker compose version
   sudo docker ps -a --filter label=com.docker.compose.service=api \
     --format '{{.ID}} {{.Names}} {{.Label "com.docker.compose.project"}}'
   sudo docker inspect --format '{{range .Mounts}}{{println .Name .Destination}}{{end}}' API_CONTAINER_ID
   ```

   Production requires `x86_64`. CI always uses an x64 runner and checks
   both committed AMD64 solvers. The former `SOLVER_ARCH` repository variable
   is no longer used. The VPS Docker build rechecks the binaries before
   replacing the running API.

2. Provision a dedicated SSH user. The script needs Bash, Python 3, `flock`,
   and Docker Compose v2 with `up --wait` on the VPS. Example for a new user
   on the existing Ubuntu installation

   ```sh
   sudo adduser --disabled-password --gecos '' bodealer-deploy
   sudo usermod -aG docker bodealer-deploy
   sudo install -d -m 0700 -o bodealer-deploy -g bodealer-deploy \
     /home/bodealer-deploy/.ssh /opt/bodealer/bodealer-server/.deploy
   sudo -u bodealer-deploy test -r /opt/bodealer/bodealer-server/.env
   ```

   If the last command fails, grant the user traverse access on the parent
   directories as needed and read access to the existing `.env`, for example
   with `sudo setfacl -m u:bodealer-deploy:r-- /opt/bodealer/bodealer-server/.env`.
   The user needs write access to `.deploy` and access to the existing Docker
   daemon. Docker group membership grants root-equivalent access.

3. Generate a dedicated deployment key on your workstation.

   ```sh
   ssh-keygen -t ed25519 -N '' -C bodealer-github-production -f ./bodealer-production
   ```

   On the VPS, add the contents of `bodealer-production.pub` as a single line
   in `/home/bodealer-deploy/.ssh/authorized_keys`, prefixed with `restrict `.
   Set the file owner to `bodealer-deploy` and mode to `0600`. Obtain the
   server's public host key through a trusted VPS console, for example with
   `sudo cat /etc/ssh/ssh_host_ed25519_key.pub`. Construct the known-hosts
   line using the exact SSH hostname or IP, then the key type and key data.
   Use `[host]:port` in the first field for a non-default SSH port. Ensure
   the GitHub-hosted runner can reach the VPS SSH port.

4. **Before pushing the workflow to `main`**, open **Settings → Environments**
   in the GitHub repository and create `production`. Under deployment
   protection rules enable **Required reviewers**, add the approver(s), and
   restrict deployment branches to the branch `main`. Enable **Prevent
   self-review** if a separate approver is available. Disable administrator
   bypass if your repository offers that setting. The environment name alone
   does not require approval. If your plan or repository visibility does
   not offer required reviewers, leave the deployment credentials unset
   until you have a GitHub configuration that supports the approval rule.
   [GitHub environment setup and plan requirements](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments)

5. Add these **Environment secrets** and **Environment variables** to
   `production`.

   | Type | Name | Value |
   | --- | --- | --- |
   | Secret | `VPS_SSH_HOST` | VPS hostname or IP, without a port |
   | Secret | `VPS_SSH_USER` | `bodealer-deploy`, or your prepared SSH user |
   | Secret | `VPS_SSH_PRIVATE_KEY` | Full contents of `bodealer-production` |
   | Secret | `VPS_SSH_KNOWN_HOSTS` | Verified known-hosts line from step 3 |
   | Variable | `VPS_COMPOSE_PROJECT` | `bodealer-server` |
   | Variable | `VPS_SSH_PORT` | SSH port, defaults to `22` |

   Keep the application token and production settings in the existing VPS
   `.env`. No Git checkout or GitHub credential is required on the VPS.

6. Merge the workflow into `main`. The push starts CI and, after it passes,
   the production job waits for approval. For a manual run, open **Actions →
   CI and production deployment → Run workflow**, select the `main` branch,
   and run it. A reviewer approves under **Review deployments** when ready.

### What happens during a deployment

The workflow streams the tested commit's Docker build files to a new directory
under `/opt/bodealer/bodealer-server/.deploy/releases` using SSH with host-key
verification. It uses the existing production `.env` and explicit Compose
project name. The VPS script checks the existing API container and compares
its jobs volume to the planned mount before building. It builds only `api`
while the old container serves traffic, then recreates only `api` and waits
up to 120 seconds for its Docker health check, which probes `GET /health`.
GitHub job concurrency and a VPS lock prevent overlapping deployments through
this workflow. The workflow leaves the original project files and Docker
volumes in place.

Expect a brief API interruption during recreation. An orderly stop terminates
running solver process groups and marks running and queued jobs failed.
After an abrupt stop, startup marks any remaining running or queued snapshots
failed. Players must resubmit unfinished jobs. Completed results, partial
results, and other job files stay on the existing volume. Check `/health`
and choose an idle window before approval if you need to avoid interrupting
work. New submissions can arrive after that check.

A failed build leaves the existing container serving. Each release has its
own local image tag. After the API passes its health check, the script records
the release in `.deploy/last-good`. If recreation or the health check fails,
the script recreates `api` from the last known-good release and its existing
image, then checks health again. The workflow reports whether rollback
succeeded and fails either way so the bad deployment remains visible.

On the first run without metadata, the script saves the existing healthy
container's image and a copy of the original `docker-compose.yml`. It requires
the existing container's Compose label to point to that single file in the
project root, and the file resolved with the production `.env` to match the
container's configuration hash. If verification fails, deployment stops
before replacing the existing API. This can happen if the API was started with
an override or from a staged release, if its config or env changed, or if
Compose versions disagree on the hash. Bring up a known-good version from
the original project file before retrying. The initial snapshot assumes the
repository's self-contained Compose layout. It does not snapshot external
config files, the production `.env`, or job data.

Keep the recorded release files and image tag available. Removing the image
with an image prune can make rollback unavailable. To retry a failed rollback
manually, take the same lock and use the pinned image and Compose files from
the recorded release.

```sh
root=/opt/bodealer/bodealer-server
flock -n "$root/.deploy/lock" sh -ec '
  release="$1/.deploy/releases/$(cat "$1/.deploy/last-good")"
  docker compose -p bodealer-server --env-file "$1/.env" \
    -f "$release/docker-compose.yml" -f "$release/compose.image.yml" \
    up -d --no-deps --no-build --pull never --force-recreate --wait --wait-timeout 120 api
' sh "$root"
```

## Tests and current validation

```sh
npm test
npm run test:concurrency
npm run test:docker
```

- `npm test`: authentication and controlled fake executable tests for HTTP behavior, FIFO capacity,
  completion/failure promotion, queued/running cancellation, live progress,
  recovery with corrupt job directories, queue overflow, runtime timeouts,
  invalid limit configuration, and actual SIGTERM/SIGINT
  handling of a standalone Node server. These are **not real solver tests**.
- `test:concurrency`: two real native solver pairs using the known working
  configuration, independent config/result inodes, process samples, overlap,
  result validation and nondeterministic output comparison. See
  [the test report](test/CONCURRENCY.md).
- `test:docker`: a host-side runner builds a uniquely named test image, reuses
  the real pair test inside Linux, then launches its own API and volume. It
  checks two running tasks, third-task queueing and promotion after natural
  completion, independent files, partial results, queued cancellation, real
  Walrus/Oscar process disappearance on cancellation, normal shutdown, container
  recreation with preserved files, and recovery after SIGKILL. HTTP polling,
  subprocesses and the whole test have bounded timeouts. In Docker,
  `CONCURRENCY_TIMEOUT_MS` defaults to 360,000 ms for the pair test and the
  waits for real solver completion and queue promotion. It removes only its
  own container, image and volume, even on failure; it never uses the Compose
  service's volume. Linux binaries and a reachable engine are required.

The initial Docker run was blocked by a stale Colima socket and missing Linux
binaries. On 2026-11-15, the socket connection was restored without restarting
existing containers, both Linux ARM64 solvers were built from unchanged source,
and `docker compose build` passed, including ELF and dynamic dependency checks.
The real pair test inside Linux passed with 114.371 seconds of overlap, exit
codes 0, independent valid results and no shared-runtime file changes. Linux
outputs differed beyond timing, consistent with nondeterministic sampling.
The local controlled-fixture/configuration suite previously passed 14 tests;
integration tests are opt-in. The full real Docker lifecycle test also passed in 315.303 seconds, including
queue promotion, partial results, cancellation of both native processes, volume
persistence and graceful/forced restart recovery. Details are recorded in
[test/CONCURRENCY.md](test/CONCURRENCY.md).

## Before a VPS deployment

1. Supply matching Linux binaries/resources, build the image, and pass
   `npm run test:docker` on the deployment architecture.
2. Choose CPU/RAM limits and concurrency for the host: each Walrus calculation
   can use native threads, so a limit of two tasks is not a limit of two CPUs.
3. Configure DNS, TLS, reverse proxy routing and UI connectivity. Configure the
   private service token on both servers and require beta user sessions in the
   BFF. Backend user accounts were not added.
4. Set up volume backups, disk monitoring and an explicit result-retention
   policy. Task data and the in-memory queue are not bounded by a disk quota.
5. Run exactly one server container for this volume. There is no distributed
   locking, durable queue replay, database or automatic calculation retry.

Authentication validation on 2026-11-16: `npm test` passed 20 local tests (the two
native integration tests are opt-in). `npm run test:docker` passed the full real
Linux solver suite with authentication enabled, including live polling,
cancellation and restart recovery (365.794 seconds). The legacy Nest build and
live route-authentication smoke check also passed. No frontend code was modified.
