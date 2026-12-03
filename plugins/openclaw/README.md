# ClawClip OpenClaw adapter (spike)

This package is an early OpenClaw agent-tool adapter. It is not a production integration; the ClawClip Core API is still a local prototype.

## Tools

- `clawclip_list_my_tasks` is optional and must be explicitly allowed in OpenClaw tool policy. It requests `GET /api/v1/agent/tasks?assignee=<host-agent-id>&limit=50` and returns a bounded projection of task ID, title, status, and optional project name.
- `clawclip_propose_task` is optional and must be explicitly allowed separately. It submits only a `task.create` proposal (title) or `task.update` proposal (title and/or status with task ID and expected version) to `POST /api/v1/agent/task-proposals`.
- Both tools require configured `baseUrl`, API token, a host-provided agent ID, and the invocation-current guard. The model cannot provide or override the agent identity. The proposal tool is created only when the explicit plugin `agentId` config equals the host-provided agent ID; configure that value to match the server-side token mapping.
- The proposal tool sends only allowlisted fields, requires a model-provided idempotency key, rejects empty updates, bounds identifiers and titles, and returns a proposal receipt. The Core checks the mapped principal and project grant; a human reviewer must approve a pending proposal before it changes a task.
- The tool does not expose direct task mutation, approval/rejection, reassignment, deletion, messaging, or public actions.

The proposal endpoint is implemented by the local Core prototype and remains subject to design and security review before production use.

## Configuration

Configure `plugins.entries.clawclip.config.baseUrl` and `apiToken`. To expose `clawclip_propose_task`, also set `plugins.entries.clawclip.config.agentId` to the exact OpenClaw agent ID mapped to that Core token. Store the token through OpenClaw SecretRef support; do not put a real token in JSON, logs, exports, or this repository. Plain HTTP is accepted only for loopback URLs; use HTTPS for any remote service.

The Core must authenticate the integration token, resolve the supplied host-derived agent ID against an explicit server-side principal mapping, apply authorization independently, and reject unknown agents. Missing OpenClaw invocation identity means the tool is not exposed.

## Build and validate

This spike targets exactly OpenClaw 2026.11.5. Plugin SDK APIs are experimental; widen compatibility only after verifying each additional host version. It uses `defineToolPlugin` static metadata and a runtime factory so the host-provided tool context remains authoritative.

- `npm run plugin:build` — TypeScript compile plus generated manifest.
- `npm run plugin:validate` — passed against OpenClaw 2026.11.5.
- `openclaw plugins lint --root ./plugins/openclaw --json` — complete; reports a non-blocking `runtime-code-generation` warning in dependency TypeBox 1.4.7.
- `npm pack --dry-run --json` — package contents inspected; built entry and manifest are included.
- Isolated plugin-to-Core runtime check — the built tool called a local Core backed by temporary SQLite, returned only the mapped agent task, rejected a mismatched host agent ID, and ran the invocation guard before and after the request. Demo database and credentials were removed.

No test suite is included. The plugin was loaded in the local OpenClaw 2026.11.5 Gateway and `clawclip_list_my_tasks` was invoked after a successful plugin reload. The call completed without a SecretRef/token error and returned `{ items: [] }` for the live service's then-empty task set. Separately, an isolated non-empty end-to-end fixture used a temporary Core process, temporary SQLite database, and generated demo credential; the built plugin tool returned exactly the fixture projection and all three invocation-guard checks ran. The fixture data and credential were removed. The non-empty fixture was not inserted into the live service/database. The new proposal tool was separately compiled from `dist/index.js` and run against a temporary Core/database: create and update proposals remained pending, an idempotent retry created no duplicate, the task fixture remained unchanged, invocation guards ran at each asynchronous boundary, and a mismatched host agent context did not receive the tool. Its generated manifest declares it optional. It has not been installed or allowlisted in the running Gateway. These checks do not establish behavior on other host versions or production readiness.
