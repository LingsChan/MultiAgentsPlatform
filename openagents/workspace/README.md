# OpenAgents Workspace

A managed agent collaboration environment built on the [OpenAgents Network Model](../docs/openagents_network_model.md).

## Upgrading

For the v1.1 collaboration release, see the [migration note](docs/migrate-to-v1.1.md), including device ownership, sharing changes and rollout steps.

## Quick Start

```bash
# Start everything (PostgreSQL + backend + frontend)
cd workspace
make dev

# Backend: http://localhost:8000
# Frontend: http://localhost:3000
```

## Architecture

```
workspace/
├── backend/          FastAPI + SQLAlchemy (event-native API)
├── frontend/         Next.js + React (workspace UI)
└── docker-compose.yml
```

The workspace backend implements the ONM event protocol:
- `POST /v1/events` — send events into the network pipeline
- `GET /v1/events` — poll events from the network
- `POST /v1/join` / `POST /v1/leave` — agent lifecycle
- `GET /v1/discover` — discover agents, channels, resources

Events flow through a mod pipeline: `mod/auth` → `mod/workspace` → `mod/persistence`.

## Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `DATABASE_URL` | `postgresql://postgres:dev@localhost:5432/openagents_workspace` | PostgreSQL connection |
| `AUTH_MODE` | `workspace_token` | Auth method: `workspace_token` or `firebase` |
| `IDENTITY_MODE` | `standalone` | Agent identity: `standalone` or `shared` |
| `CORS_ORIGINS` | `*` | Allowed CORS origins (comma-separated) |
| `AGENT_TIMEOUT_SECONDS` | `60` | Seconds before agent is considered offline |
| `AGENT_STREAM_WORKSPACES` | _(unset: off)_ | Workspace ids (comma-separated, or `*` for all) whose agent connectors may use the wake-up stream `GET /v1/events/agent-stream` instead of timed polling. Needs `REDIS_URL`. Connectors fall back to polling when it is off. |

## Self-Hosting

### Start MultiAgentsPlatform locally

From `openagents/workspace`, create a local `.env` once and launch the
self-hosted stack. The following commands use PowerShell and Docker Compose.

```powershell
if (-not (Test-Path -LiteralPath .env)) {
    @(
        "DB_PASSWORD=$([Security.Cryptography.RandomNumberGenerator]::GetHexString(32))"
        "WORKSPACE_SESSION_SECRET=$([Security.Cryptography.RandomNumberGenerator]::GetHexString(32))"
    ) | Set-Content -LiteralPath .env -Encoding ascii
}
docker compose -f docker-compose.prod.yml up -d --build
```

The backend applies database migrations as it starts. Provision each person's
account from an interactive terminal. Each command prompts for a password.

```powershell
docker compose -f docker-compose.prod.yml exec backend python -m scripts.create_local_account owner@example.com --name "Owner"
docker compose -f docker-compose.prod.yml exec backend python -m scripts.create_local_account teammate@example.com --name "Teammate"
```

Open `http://localhost:8180` and sign in as the owner. Create or open a
workspace, then go to **Settings → Members** and invite the teammate by their
provisioned email. Without a mail provider, the invitation link is copied and
can also be copied again under **Pending invitations**. If clipboard access is
blocked, the copy action displays the link. Open the link in a
separate browser profile or device and sign in as the teammate. The link
grants workspace membership to the matching account. It does not carry a
machine token.

The proxy binds to loopback by default. For other devices, set
`WORKSPACE_URL` to the HTTPS origin they can reach and route that origin
through your TLS reverse proxy to the published workspace port. Rebuild
when the public origin changes because the frontend embeds its API URL.
The local account workflow is enabled by default in this Compose file and
can be switched off with `WORKSPACE_LOCAL_AUTH_ENABLED=0`.

### Windows desktop client

The MultiAgentsPlatform Windows client opens the self-hosted workspace in an
Electron window. Sign in with the account provisioned on that workspace. The
client defaults to `http://localhost:3000` for the local development preview.
To connect to the Compose deployment or an HTTPS workspace, pass its web
address as `--workspace-url`.

Build the Windows x64 preview from `openagents/packages/launcher`.

```powershell
npm ci
npm run build:self-hosted:win
.\dist\self-hosted\0.2.1\win-unpacked\MultiAgentsPlatform.exe --workspace-url=http://localhost:8180
```

Keep the executable with the rest of the `win-unpacked` directory. To run the
same client directly from source, use `npm run dev:self-hosted -- --workspace-url=http://localhost:8180`.

### Review a GitHub Issue or PR from its link

Set `OPENAGENTS_PR_REPO` in the Codex connector environment to the absolute path of the local clone shared by the two agents. Its `origin` must be the linked GitHub repository (HTTPS or `git@github.com`). Both agents need read access, and the connector needs Git fetch access.

Enable `THREAD_COLLABORATION_ENABLED` and `AUTOMATIC_REVIEW_HANDOFF_ENABLED` on the backend. In a proactive thread, add both agents and assign the reviewer's `review_after` to the execution agent. Send a GitHub PR URL on its own. The connector fetches its head into a local ref that includes the commit SHA. The executor includes that SHA in its reply for the reviewer. A later push to the PR can be reviewed by sending the link again.

For a public Issue, send its `https://github.com/OWNER/REPO/issues/NUMBER` URL in the same thread. The connector reads the Issue through GitHub's public API and saves a local JSON snapshot. The executor hands the reviewer the snapshot path and its SHA-256 digest. Both agents must be able to read that path. Sending the link again after an edit starts a review of the updated Issue. GitHub comments are outside the snapshot.

The initiating message carries the review record. Its summary shows the short version, current status and who is expected to act next. Expand it to see the full version and reviewers' comments. Resending the same URL starts a separate request, so later replies to the first request stay with its original version. A completed review records the reviewers' replies and leaves the merge decision to a person.

### Implement a reviewed Issue on a local branch

1. On the execution agent's paired device, set `OPENAGENTS_ISSUE_WRITE_ENABLED=1` alongside `OPENAGENTS_PR_REPO` in that Codex connector's environment and restart the connector. Run the connector, Git and Codex CLI in the same environment with a local checkout. On Windows, use native Windows tools or run all three inside the same WSL distribution. Reviews that use Codex across the Windows/WSL boundary do not offer local implementation. Keep the ordinary chat sandbox at its read-only default.
2. Send the Issue link in the review thread. The executor records both the Issue snapshot and the current local commit. Existing reviews created before the connector recorded a base commit can be refreshed by sending the link again.
3. Once the review is complete, the execution agent's owner can expand the original message, choose **在独立分支实施** in the Chinese client, check the agent, repository and base commit, and confirm. The workspace's approval policy and thread access also apply.
4. Expand the same message to see the outcome, branch and full commit. The checkout lives in a sibling directory named `<repo>.openagents-worktrees/<task-id>`. Inspect the result there or run `git diff <base-sha> <commit-sha>` in the configured clone. Failed runs can leave edits in the task checkout for inspection.

Each authorization covers one local run. Re-delivery of its message cannot start a second run. Publishing a branch or opening a PR requires a separate decision.

If Git reports a busy ref lock during publication, the connector keeps the pending result and retries. After an interrupted Git process, the device owner can inspect the lock and the running Git processes. Once the lock is released, delivery resumes for the same task.

### Upstream OpenAgents releases

Self-hosted releases are cut from `develop` onto the `release` branch and tagged
`workspace-vX.Y.Z` (see [Releases](https://github.com/openagents-org/openagents/releases)).
Each release publishes the backend image
`ghcr.io/openagents-org/openagents-workspace-backend:<version>`. The frontend
bakes its API URL in at build time, so build it from source with
`docker compose -f docker-compose.prod.yml up -d --build` and
`API_URL=https://<your-backend>`.

Optional integrations are enabled by environment variables, e.g. set
`BROWSERFABRIC_API_KEY` to use the BrowserFabric cloud browser (otherwise a
local Playwright browser is used).

### Desktop app Workspace updates

The desktop launcher ships the Workspace front end inside its installer, and on
the hosted endpoint it also downloads newer signed builds of it between
launcher releases (`.github/workflows/workspace-bundle-publish.yml` publishes
them). Pointed at a self-hosted endpoint, it keeps the build it shipped with
unless you give it a feed of your own. Set these in the launcher's environment:

- `OPENAGENTS_WORKSPACE_BUNDLE_FEED` — URL of your `latest.json`, or `off` to
  disable bundle updates entirely.
- `OPENAGENTS_WORKSPACE_BUNDLE_PUBLIC_KEY` — the base64 ed25519 public key your
  feed is signed with (it replaces the built-in one). Generate a key pair with
  `node packages/launcher/scripts/pack-workspace-bundle.mjs --keygen`, then
  publish with `npm --prefix workspace/frontend run build:desktop` and
  `WORKSPACE_BUNDLE_SIGNING_KEY=<private PEM> node packages/launcher/scripts/pack-workspace-bundle.mjs --out <dir>`.

### Run Backend Locally (with external PostgreSQL)

```bash
cd workspace/backend
pip install -r requirements.txt

DATABASE_URL="postgresql://user:pass@host:5432/dbname?sslmode=require" \
AUTH_MODE=workspace_token \
PYTHONPATH=. \
alembic upgrade head

DATABASE_URL="postgresql://user:pass@host:5432/dbname?sslmode=require" \
AUTH_MODE=workspace_token \
PYTHONPATH=. \
uvicorn app.main:app --host 0.0.0.0 --port 8000
```

### Connect Agents

```bash
# Create a workspace
curl -X POST https://your-endpoint/v1/workspaces \
  -H "Content-Type: application/json" \
  -d '{"name": "my-workspace"}'
# Returns: { "data": { "token": "<TOKEN>", "slug": "<SLUG>" } }

# Connect an agent
openagents create claude --name my-agent \
  --join-workspace <TOKEN> \
  --endpoint https://your-endpoint \
  --no-browser
```

### Run Frontend Locally

```bash
cd workspace/frontend
npm install
NEXT_PUBLIC_API_URL=https://your-endpoint npm run dev
```

### Deploy Frontend to Vercel / Insforge

The frontend uses `output: 'standalone'` in `next.config.mjs` for Docker deployments.
When deploying to Vercel or Insforge, remove that setting before deploying so the
platform can handle the build natively:

```js
// next.config.mjs — for Vercel/Insforge deployment
const nextConfig = {};
export default nextConfig;
```

Set the environment variable `NEXT_PUBLIC_API_URL` to your backend URL (e.g. `https://your-backend.example.com`).

## Development

```bash
# Run backend tests
make test

# Run database migrations
make migrate

# Create new migration
make migration msg="add_new_table"

# Reset database
make reset-db
```


## Shared issues

Issues are durable workspace discussions for ideas, problems, and decisions.
They are available before any agent connects. Creating an issue, commenting,
linking a thread, or adding a task never starts agent work.

- Browse issues as a list or board, search them, and filter by Open, In progress,
  or Closed. The same issue remains the home for discussion as its scope evolves.
- Type **@** in a comment or issue description to search workspace people and
  agents, including offline teammates. Select with the mouse, arrow keys and
  Enter/Tab; Escape dismisses the picker. Mentions keep stable identities in the
  saved text and render with display names. They do not send notifications or
  start agent work; use **Bring in an agent** to request execution.
- Choose **Bring in an agent**, select workspace agents, and give them an
  instruction to start a linked execution thread. The kickoff includes the issue
  description and the latest 20 discussion entries (bounded in size).
- Link an existing thread, or select one when creating an issue to preserve the
  connection to an earlier conversation.
- Create a scoped task or link an existing task. New tasks enter Backlog and are
  assigned/run from the existing task board; their kickoff includes issue context.
- Share the latest agent reply from linked work into the discussion. Shared
  results retain the agent's attribution and cannot be duplicated. Agent replies
  do not automatically close the issue; the team reviews the outcome and closes
  or reopens it. Status changes remain in the discussion history.
- Copy an issue link for another workspace member. The link excludes workspace
  credentials; recipients authenticate through the existing workspace access flow.

Before running this version against an existing database, apply migration `056`
with `alembic upgrade head` from `workspace/backend`.

The API is under `/v1/issues`, with `network=<workspace id or slug>` on every
request. It uses the existing workspace-token or bearer authentication. Identity
viewers can read; members can write. Machine credentials retain their existing
workspace-wide trust. Verified human identities override client-supplied authors.

| Method | Path | Action |
|---|---|---|
| GET / POST | `/v1/issues` | List (paginated, with `q` / `status` filters) / create |
| GET / PATCH | `/v1/issues/{id}` | Discussion and linked work / edit or change status; `{id}` may be the issue id or its workspace number (`42`) |
| POST | `/v1/issues/{id}/comments` | Comment, or share a linked `source_event_id` |
| POST | `/v1/issues/{id}/links` | Link an existing `channel_name` |
| POST | `/v1/issues/{id}/threads` | Start selected `agents` with an `instruction` |
| POST | `/v1/issues/{id}/tasks` | Create a scoped task or link a `task_id` |
