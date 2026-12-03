# ClawClip Core (prototype)

A deliberately small local Core prototype for the OpenClaw task adapter and proposal-first workflow. It includes a same-origin reviewer workspace with project navigation and a human-review inbox backed by an in-memory browser-session boundary, but no production-ready human identity provider.

## Scope

- Binds only to `127.0.0.1`; there is no LAN or public bind option.
- Stores principals, hashed agent credentials, projects, and tasks in SQLite using Node's built-in `node:sqlite` API.
- Implements `GET /healthz`, agent task listing/proposal submission, and a separate reviewer API for pending-proposal listing and approve/reject decisions.
- Agent identity comes from the authenticated bearer-token mapping. The caller-supplied `assignee` on task listing must match that mapping; authorization does not trust the query parameter.
- Task listing returns only a bounded projection; list size is capped at 50.
- Proposal intake creates a pending proposal plus audit event; only the separate reviewer API can apply it. Agent and reviewer credentials use separate tables/configuration and project-scoped capabilities.
- A reviewer bearer credential is used only to establish a fixed, non-sliding 30-minute in-memory session. Review routes require an HttpOnly, SameSite=Strict cookie; decisions and logout require a CSRF token and same-origin request. The cookie has no Secure attribute because the service supports loopback HTTP only. The minimal `/review` page keeps the bearer token out of persistent browser storage and renders proposal data as text. Reviewer session creation has a local in-memory failure throttle (five failures per socket peer per 15-minute window); there is no durable human identity provider, general API rate limiting, an application-specific restore-verified backup procedure, or AppImage.

## Requirements

Node.js 24.22.1 or later. This prototype uses Node's built-in `node:sqlite`, which is experimental in the selected runtime; expect to replace or isolate that storage adapter before production.

## Local development

Set `CLAWCLIP_AGENT_CREDENTIALS` to a JSON array with one or more entries:

```json
[
  {
    "token": "<at-least-32-character-secret>",
    "agentId": "<OpenClaw-agent-id>",
    "principalId": "<ClawClip-principal-id>",
    "displayName": "<display-name>",
    "projectGrants": [
      {
        "projectId": "<existing-project-id>",
        "capabilities": ["tasks.propose.create", "tasks.propose.update"]
      }
    ]
  }
]
```

Supply tokens through protected credential files or an approved secret manager, never in repository files or logs. Agent credentials come from `CLAWCLIP_AGENT_CREDENTIALS` (local development) or `CLAWCLIP_AGENT_CREDENTIALS_FILE` (service file); the latter takes precedence. Optional reviewer credentials are a separate JSON array configured by `CLAWCLIP_REVIEWER_CREDENTIALS` or `CLAWCLIP_REVIEWER_CREDENTIALS_FILE`:

```json
[
  {
    "token": "<separate-at-least-32-character-reviewer-secret>",
    "principalId": "<human-principal-id>",
    "displayName": "<reviewer-name>",
    "projectGrants": [
      { "projectId": "<existing-project-id>", "capability": "task_proposals.review" }
    ]
  }
]
```

The Core hashes tokens with SHA-256 before storing them in SQLite. Project metadata can be bootstrapped separately using `CLAWCLIP_PROJECTS` or `CLAWCLIP_PROJECTS_FILE` with an array such as `[{"id":"project-id","organizationName":"Example Org","name":"Pilot"}]`. Startup inserts missing projects, leaves exact matches unchanged, and fails on metadata conflicts; it never renames or deletes projects. This catalog is administrative configuration and should be write-protected. Startup then replaces configured grants and disables credentials omitted from their files. Missing agent grants deny proposals; missing reviewer configuration disables all human review access. Agent and reviewer tokens must be distinct. Do not reuse either token for the OpenClaw Gateway or another service.

`systemd/clawclip-core.service` is a user-service template that binds the agent credential JSON as a systemd runtime credential and binds the API/database to local paths. Before installing it, create `~/.config/clawclip/agent-credentials.json` with mode `0600`, containing the JSON entry above, and create `~/.local/share/clawclip` with mode `0700`. Reviewer access is optional and disabled unless configured. To enable the prototype reviewer API, store a separate reviewer JSON at `~/.config/clawclip/reviewer-credentials.json` (mode `0600`) and add `LoadCredential=reviewer-credentials.json:%h/.config/clawclip/reviewer-credentials.json` and `Environment=CLAWCLIP_REVIEWER_CREDENTIALS_FILE=%d/reviewer-credentials.json` to the unit. The bearer credential is only the prototype login bootstrap; the reviewer API then uses an in-memory cookie session. For insert-only project bootstrap, create a write-protected `~/.config/clawclip/projects.json` and set `Environment=CLAWCLIP_PROJECTS_FILE=%h/.config/clawclip/projects.json` in the unit; omit that setting when no project catalog is configured. Install/configure services only after reviewing the deployment boundary; do not copy credentials into this repository.

Optional variables:

- `CLAWCLIP_PORT` (default `4317`)
- `CLAWCLIP_DATABASE_PATH` (default `~/.local/share/clawclip/clawclip.sqlite`)
- `CLAWCLIP_REVIEWER_CREDENTIALS` or `CLAWCLIP_REVIEWER_CREDENTIALS_FILE` (optional; separate reviewer tokens, latter takes precedence)
- `CLAWCLIP_PROJECTS` or `CLAWCLIP_PROJECTS_FILE` (optional; insert-only project bootstrap, latter takes precedence)

Run from this directory:

```sh
npm start
```

The HTTP API intentionally accepts only loopback traffic. Keep it local; do not put it behind a reverse proxy. Reviewer bearer credentials are accepted only at session creation; other reviewer routes require the session cookie. Do not expose this prototype over untrusted HTTP.

## Task data

Agents have no direct task-mutation endpoint. Proposals remain pending until a separately authenticated reviewer approves or rejects them. Approval and task change are committed together; stale updates remain unapplied. An insert-only project catalog can bootstrap project metadata; project rename/delete and membership management remain unsupported. Do not use ad-hoc SQL against a live database. Schema migrations 1–3 are initialized by the service. The operational SQLite backup/restore procedure is in [BACKUP_RESTORE.md](BACKUP_RESTORE.md); a local snapshot and isolated migration rehearsal are verified, but off-host archive coverage remains unverified.

## API

`GET /api/v1/agent/tasks?assignee=<agentId>&limit=50`

Requires `Authorization: Bearer <token>`. The token maps server-side to one enabled agent principal. The requested assignee must exactly match the mapped agent ID. Unknown tokens return 401, identity mismatch returns 403, invalid limits return 400, and results are capped at 50.

Response:

```json
{
  "items": [
    {
      "id": "task-id",
      "title": "Task title",
      "status": "open",
      "projectName": "Project name"
    }
  ]
}
```

`POST /api/v1/agent/task-proposals` requires the same bearer token plus JSON content type. The body accepts one `operation` (`task.create` or `task.update`), `projectId`, `idempotencyKey`, and bounded `changes`. Create requires `title` and always proposes initial status `open`. Update also requires `taskId` and `expectedVersion`; it can target only a task assigned to the authenticated agent in that project. The only change fields are `title` (1–500 nonblank characters) and `status` (`open`, `in_progress`, `blocked`, or `done`). Status transitions are `open` → `in_progress|blocked`, `in_progress` → `open|blocked|done`, `blocked` → `open|in_progress`, and `done` is terminal. Request bodies are capped at 16 KiB. Success returns `{proposalId, status:"pending"}` with HTTP 201; exact idempotent replay returns the same proposal with HTTP 200; scope denial returns 403; stale version or reused key with different content returns 409. No task row is changed by this endpoint. Proposals can be listed and decided only through the separate reviewer API below.

`GET /api/v1/human/projects` requires a reviewer session and returns only projects with the caller's `task_proposals.review` grant, including the pending-proposal count. `GET /api/v1/human/agents?projectId=<id>` requires that same reviewer session and an explicit review grant for the requested project; it returns only enabled agent identities, proposal capabilities granted in that project, and whether the reviewer also has the separate `agent_chat.send` capability. `POST /api/v1/human/session` exchanges a configured reviewer bearer token for a fixed, non-sliding 30-minute in-memory session. It returns an HttpOnly, SameSite=Strict cookie scoped to `/api/v1/human` and a CSRF token in a no-store response. The bearer token is not accepted on review routes. `DELETE /api/v1/human/session` requires the session cookie and `X-CSRF-Token`, invalidates the session, and clears the cookie. `GET /api/v1/human/task-proposals?projectId=<id>&limit=50` requires the reviewer session and project-scoped `task_proposals.review` grant. It returns pending proposals, their bounded action fields, and the canonical `actionSha256`. `POST /api/v1/human/task-proposals/<proposalId>/decision` requires the session cookie and `X-CSRF-Token`, and accepts `{"decision":"approve"|"reject","actionSha256":"<digest>","rationale":"<optional, at most 1000 characters>"}`. The digest must match the immutable proposal action. Approvals re-check the agent’s proposal grant and current task version/status; task write, proposal decision, and audit event share one SQLite transaction. Rejects are terminal; approvals create unassigned tasks or apply the allowlisted title/status update. Repeated decisions and stale actions conflict. `GET /api/v1/human/chat?projectId=<id>&agentId=<id>` requires a reviewer session, `task_proposals.review` and `agent_chat.send` for that project, and a project grant for the selected agent; it returns at most the latest 100 messages for the reviewer/project/agent thread. `POST /api/v1/human/chat` additionally requires `X-CSRF-Token` and accepts `{ "projectId", "agentId", "prompt" }` with a non-empty prompt up to 12 KiB. Core invokes the local OpenClaw CLI as its service user, using a stable separate Gateway session for this reviewer/project/agent; no Gateway credential is sent to the browser. The agent runs with its normal OpenClaw tool policy. The project is supplied as context, and task changes remain subject to the existing proposal/review workflow. Chat history is stored in the Core database and pruned to the latest 100 messages per thread. Overlapping turns on the same thread return 409; a timed-out run returns 504. Chat permission is a separate configured human project grant, never implied by review permission. The human routes do not accept agent credentials.

## Runtime verification

Prior runtime checks against temporary SQLite databases confirmed `/healthz`, bearer authentication, agent-scoped task results, rejection of a mismatched assignee (403), rejection of a missing token (401), invalid-limit rejection (400), and clamping a requested limit above 50. A proposal-API check used temporary credentials, a temporary database, and an isolated Core process. It verified migration from both an empty v1 schema and a populated v1 database (existing tasks received version 1 unchanged), granted create/update proposal submission, no project-scope access for an ungranted agent, idempotent replay/conflict, assigned-task and expected-version checks, invalid status transition rejection, unsupported identity-field rejection, authentication/content-type failures, append-only audit, and that task rows remained unchanged. Temporary database and credentials were removed. The built OpenClaw plugin tool was separately invoked against a temporary Core fixture to verify a non-empty task projection and all three invocation guards. Separately, the plugin was loaded in the local OpenClaw 2026.11.5 Gateway and invoked after a successful reload; SecretRef resolution succeeded and the live Core returned an empty task list. No ad-hoc SQL or fixture data was added to the live Core database. The Gateway check confirms the configured empty-list path; non-empty read and proposal checks were isolated from the Gateway. An isolated short-lived Core run with temporary SQLite and credentials additionally verified migration 3, insert-only project bootstrap, startup failure on conflicting project metadata without overwriting the existing row, agent/reviewer route separation, default-deny grants, digest-bound approval/rejection, approved create/update, stale-version rejection without a decision or task overwrite, and immutable proposal/decision records. Temporary database and credentials were removed. A separate isolated race/revocation run sent parallel approvals for two proposals targeting one task/version and duplicate decisions for one proposal: exactly one succeeded in each race, the loser returned 409, and each target received only one decision/version increment. After restart with the agent grant removed, approval returned 403 without changing the pending task; with the reviewer grant removed, list and decision returned 403. These fixtures were also removed. A session-auth fixture separately verified reviewer-token exchange, HttpOnly/SameSite/path cookie attributes, bearer denial on reviewer routes, cookie-session listing, CSRF and origin rejection for decisions, logout invalidation, restart invalidation, and server-side expiry after 30 minutes using a temporary clock offset. The short-lived process and fixture were removed. A temporary browser-run check also loaded `/review`, established a reviewer session, listed one non-sensitive fixture proposal, and confirmed the proposal is rendered in the browser; it left the proposal pending and removed the temporary Core process, credentials, database, and browser tab. The active service remained untouched. A follow-up temporary-browser run exercised both decisions end to end: rejection stored its rationale and disappeared from the pending list; approval passed the confirmation dialog, created the expected task, and disappeared from the pending list. A wrong CSRF token returned 403 with proposals unchanged, and an anonymous list returned 401. After restarting only the temporary Core, the browser received 401 for its invalidated session, cleared the old proposal cards, and stayed clear after reauthentication until an explicit reload. Temporary fixtures were deleted; the live service stayed active and untouched. This does not verify the running service, durable human identity, or deployment.

### Reviewer login throttle verification

A temporary Core with temporary credentials was checked on loopback: a wrong Origin was denied (403); two invalid reviewer tokens returned 401; a valid login succeeded and cleared those earlier failures; five subsequent invalid tokens returned 401, then another attempt returned 429 with `Retry-After: 900`. A request carrying a forged `X-Forwarded-For` header remained rate-limited, confirming that the service keys on the socket peer rather than forwarded metadata. The test did not mutate proposals or tasks; the temporary process, database, and credentials were removed, and the live service remained active.

## Current limits

This remains a spike, not a complete product Core. The `/review` workspace is a local prototype boundary bootstrapped by a separately provisioned bearer token; there is no durable human identity provider. Sessions are memory-only and use CSRF/origin checks. Reviewer-token session creation is throttled after five failed attempts per socket peer in a 15-minute process-local window; forwarded-address headers are ignored and a process restart resets this state. This is only a local brute-force speed bump, not general API rate limiting or a production control. There is also no project admin UI or membership management, backup guarantee, full role model, multi-organization isolation, or API version compatibility policy. The insert-only startup project catalog is bootstrap configuration, not an administrative interface. As of 2026-12-03, the running user service has been restarted on the current source: `/` and `/review` return the reviewer UI, and schema migrations 1–4 are applied. The human API route is present. A separate reviewer credential for Sven is configured through the systemd user credential mechanism and stored in Vaultwarden as `ClawClip Reviewer - Sven`; its session login was verified (HTTP 200, HttpOnly/SameSite=Strict cookie). The `/review` workspace now discovers grant-authorized projects through `GET /api/v1/human/projects`. The live DB has the pilot project `clowy-pilot-2026-12` (`ClawClip` / `Pilot`) and grants Sven's reviewer identity `task_proposals.review` and `agent_chat.send` only for that project; `agent_chat.send` is a separate capability and does not follow automatically from review access. Login and its proposal-list request were verified; the list is currently empty. Agent `main` now has only the `tasks.propose.create` capability for the pilot project. The `clawclip_propose_task` tool was loaded and allowlisted for `main`; the Core still applies its project grant and reviewer approval before any task mutation. The reviewer workspace now has a project-scoped direct chat via the local OpenClaw CLI. No synthetic prompt was sent during rollout; first live chat response is not yet verified. Before migration v4, a mode-0600 local rollback snapshot at `~/.local/share/clawclip/backups/clawclip-pre-chat-20261203T100507553Z.sqlite` was verified (`integrity_check=ok`, schema v1–v3); the live database is now schema v4 and remains `integrity_check=ok`. Off-host backup coverage remains unknown. Keep the service loopback-only and resolve these limits before broader exposure or important data use.

### Reviewer workspace UI

The same-origin workspace at `/review` supports a persistent light/dark theme preference, a client-side search across authorized projects/agents/proposals, a project-scoped direct OpenClaw chat, and a separate review inbox. Chat calls use the Core service's local OpenClaw CLI session and require both the reviewer `agent_chat.send` grant and an enabled agent project grant; they do not expose Gateway tokens to the browser. The message is scoped to the selected project, and the agent's regular OpenClaw permissions remain in effect. Task changes still go through `clawclip_propose_task` and human approval. The reviewer agent-list endpoint returns only enabled project-granted agents and a boolean indicating whether the reviewer can chat; it never returns credentials.
