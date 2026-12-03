# Task-write workflow and authorization boundaries

**Status:** Proposal intake, reviewer decisions, a local in-memory browser-session API, and a same-origin reviewer workspace with grant-scoped project discovery, dark mode, agent overview, and direct OpenClaw chat are implemented. The live Core serves the UI and project-scoped APIs on loopback with schema v1–v4. A separate bearer token bootstraps the reviewer session; there is no durable human identity provider. `clawclip_propose_task` is enabled for `main` only. The Core grants `main` only `tasks.propose.create` on `clowy-pilot-2026-12`; no update capability is configured. Task changes still require reviewer approval; no direct task-mutation tool exists. Sven’s separate `agent_chat.send` grant permits project-scoped prompting through the Core service’s local OpenClaw CLI; it is not implied by review access.
**Scope:** Agent-originated task creation and updates in the standalone ClawClip Core.

The live opt-in preflight and current activation blockers are recorded in [OPENCLAW_PROPOSAL-READINESS.md](OPENCLAW_PROPOSAL-READINESS.md).

## Context and evidence

The Core prototype exposes an authenticated, bounded task-list endpoint and a proposal-only POST endpoint. The OpenClaw adapter has been loaded in the local OpenClaw 2026.11.5 Gateway and its SecretRef-backed read call succeeded. A non-empty task projection was verified separately against an isolated temporary Core/database fixture. The proposal endpoint and built optional OpenClaw proposal tool have been exercised against a temporary Core/database fixture; the tool submitted create/update proposals and an idempotent replay, while task rows remained unchanged. The new tool has not been installed or allowlisted in the live Gateway.

The product policy permits agents to propose tasks and permits reversible internal workflow changes only when explicitly granted. It prohibits an agent from approving its own action. Migrations 2–3 create project-scoped agent/reviewer grants, task versions, pending proposals, proposal-decision storage, and append-only activity events. The source now has separate reviewer credentials, session creation/logout, and session-protected list/decision routes; a protected insert-only project catalog can bootstrap missing project metadata. Durable human identity and project membership administration remain absent.

## Assumptions

- V1 agent writes are proposals, not direct task mutations.
- A task is internal ClawClip data. Creating or changing it does not itself execute external actions.
- Project membership and scoped capabilities must be explicit Core-owned records; an OpenClaw tool allowlist is not a ClawClip authorization.
- The initial API remains loopback-only, but loopback is not an authentication or authorization boundary.

## Options and trade-offs

1. **Direct agent CRUD:** low friction, but a tool call could immediately change shared work and the prototype has no mature role/scope model.
2. **Agent proposals plus human approval (selected):** adds a review step, but makes intent reviewable and produces a clean authorization/audit boundary before any agent-originated mutation.
3. **Mixed direct writes for selected low-risk fields:** potentially efficient, but requires a specifically agreed capability matrix and conflict policy. Defer until observed use justifies it.

## V1 decision

All agent-originated task writes create a pending, immutable proposal. Agents cannot directly create, update, reassign, complete, or delete tasks in V1. Product intent is that a human with an explicit project-scoped approval capability approves/rejects the exact proposal through authenticated ClawClip UI/session auth. The current Core-only prototype exchanges an independently provisioned reviewer bearer credential for a 30-minute in-memory session. Its small same-origin page is a prototype client, not a durable identity provider, and is not production-ready.

Approvals are bound to one proposal version and its canonical action digest. A changed proposal requires a new decision. An approval does not grant authority to edit the proposal or broaden its scope.

## Permission matrix

| Operation | Agent integration | Human project member | Human owner/approver |
|---|---|---|---|
| Read assigned tasks | tasks.read.assigned, own mapped agent only | Read only within project membership | Read within granted organization scope |
| Propose task creation | tasks.propose.create, explicit project scope | Not through agent endpoint | May create directly within UI scope |
| Propose task update | tasks.propose.update, explicit project scope and eligible target | Not through agent endpoint | May update directly within UI scope |
| Change assignee/project/scope | Not allowed in V1 | Only through separately authorized UI operation | Explicit capability required; audit |
| Approve/reject an agent proposal | Never | Only if separately granted task_proposals.review | Allowed within granted project/org scope |
| Delete task / change roles, credentials, integrations | Not allowed | Not by default | Separate explicit capability; approval/audit policy applies |
| Execute external, financial, or irreversible action | Not exposed by task tools | Not exposed by task tools | Requires its own action-specific proposal and approval |

A project role name alone is not authority: the Core evaluates concrete capability, project scope, validity period, and principal status on every request. Deny by default when any required identity or scope fact is missing. Requesters cannot approve their own proposals; for V1, every agent-originated proposal requires human review.

## Proposed API contract

### Submit a proposal

POST /api/v1/agent/task-proposals

The authenticated credential maps server-side to exactly one active agent principal and its project grants. Operators configure grants on each credential entry using projectGrants, for example [{projectId: "project-id", capabilities: ["tasks.propose.create", "tasks.propose.update"]}]. Grants are reconciled from that file at Core startup; omitted grants mean no proposal authority. Referenced projects must already exist. The body proposes one supported operation and includes an idempotency key:

- operation: task.create or task.update
- projectId: required for create; checked against the grant and target task for update
- taskId: required for update
- expectedVersion: required for update
- changes: the current implementation allows title (1–500 characters) and status only. Task creation requires a title and always starts as open. Updates may change title and/or status; allowed transitions are open to in_progress/blocked, in_progress to open/blocked/done, blocked to open/in_progress, and done is terminal.
- idempotencyKey: caller-generated opaque key, unique per principal

Do not accept principalId, role, permission, approval status, reviewer, organization, or authoritative agentId from the body. The Core derives the actor and organization from the authenticated credential and database mapping. Any compatibility assignee query parameter is only an assertion and must match the token-bound agent; it never selects identity.

The server caps JSON bodies at 16 KiB and validates the project grant, allowed operation/fields, target visibility, task assignment, expected task version, status transition, and idempotency before creating a pending proposal. An update proposal can target only a task assigned to the authenticated agent in that same project. It returns only {proposalId, status: "pending"}; neither create nor update changes a task. Reusing the same idempotency key and same canonical request returns the original proposal; reusing it for different content returns 409 Conflict. Accepted proposals remain pending until handled by the separate reviewer routes.

### Review and apply

The same-origin reviewer workspace is served at `GET /review` (also `/`); its JavaScript and stylesheet use fixed `/review.js` and `/review.css` paths with a restrictive CSP, no-store caching, and no dynamic filesystem route. After session bootstrap, `GET /api/v1/human/projects` discovers only projects for which the reviewer has a `task_proposals.review` grant, including pending counts. The Agenten-Chat uses a separate `agent_chat.send` project grant, session/CSRF protection, and agent project grants; the Core calls the local OpenClaw CLI and never sends Gateway credentials to the browser. Chat history is kept per reviewer/project/agent (latest 100 messages); task changes remain behind the proposal inbox and approval step. The reviewer enters the separately provisioned bearer token only to bootstrap a session; the page clears the input, retains the CSRF token in memory, and uses the HttpOnly cookie for subsequent requests. It renders untrusted proposal fields using text nodes. An initial temporary-browser check verified session creation and listing/rendering of a non-sensitive fixture proposal; no decision was submitted, and the active service was not touched. A follow-up browser run rejected one fixture with a rationale and approved another through the confirmation dialog, then confirmed the approved task existed and both proposals left the pending list. A wrong CSRF token returned 403 without changing either proposal; an anonymous list returned 401. After a temporary Core restart invalidated the session, the UI received 401, hid the review panel, and cleared rendered proposals before login; reauthentication did not restore stale proposal content. All fixture data/processes were removed; the active service stayed untouched. This is not a deployment or production-authentication check.

The intended product boundary is a separate authenticated UI/session, never the agent bearer token. The local prototype exchanges the independently provisioned reviewer bearer credential at `POST /api/v1/human/session` for a fixed, non-sliding 30-minute in-memory session. It returns an HttpOnly, SameSite=Strict cookie scoped to `/api/v1/human` and a CSRF token; `DELETE /api/v1/human/session` invalidates it. The cookie has no Secure attribute because the current listener is loopback-only HTTP. The UI offers grant-scoped project discovery, project selection, approve/reject controls, and an optional bounded rationale. Project creation/administration and durable login are not implemented. `GET /api/v1/human/task-proposals?projectId=…&limit=…` requires the session and project-scoped `task_proposals.review` capability. `POST /api/v1/human/task-proposals/<id>/decision` additionally requires the CSRF token and same-origin request, and accepts approve/reject, the exact listed `actionSha256`, and optional bounded rationale. The server verifies the configured human principal, project grant, non-self-review rule, pending status, and exact action digest. On session loss, the page clears rendered proposals and its in-memory CSRF token before exposing the login panel.

On approval, the Core revalidates grants and target state, then applies the proposal and records the approval, task version change, and audit event in one database transaction. A stale expectedVersion, changed scope, revoked principal, or changed proposal returns 409/403 and does not mutate the task. Rejected proposals are terminal. Reopening or editing requires a new proposal.

## Data and audit requirements

Migrations 2–3 currently add:

- agent_project_grants: credential-mapped agent, pre-existing project, and explicit proposal capability. Grants are config-managed and replaced from the protected credential file on service startup.
- task_proposals: requester principal/agent, project/target, operation, canonical changes, expected version, SHA-256 action digest, idempotency key, pending status, and timestamp.
- human_credentials and human_project_grants, configured separately from agent credentials and reconciled at startup. No reviewer configuration means no reviewer access.
- proposal_decisions: one immutable, digest-bound human decision per proposal, with optional bounded rationale.
- activity_events: append-only actor, action, target, outcome, bounded metadata, and timestamp. SQLite triggers reject event update/delete.
- tasks.version, initialized to 1 for existing tasks and used for update proposal conflict checks.
- immutable proposal action fields guarded by a SQLite trigger; the decision route may only transition status from pending.

Persist proposal fields and rationale as untrusted user content, escape them in UI, and bound their size. Do not log bearer tokens, SecretRefs, credential material, or entire sensitive task payloads. Audit denials and state transitions with identifiers and changed-field names. Store audit and domain changes in the same transaction; prevent ordinary application paths from updating or deleting past audit events.

## Failure and security rules

- Missing/disabled credential, principal, project grant, or host invocation identity: deny; do not infer authority from a model parameter, session-key pattern, display name, or tool visibility.
- Keep one integration credential per mapped agent principal; avoid a shared token that can choose among agent identities.
- Recheck the OpenClaw invocation guard immediately before sending a proposal and before accepting any result. Core authorization remains authoritative even if the plugin is modified.
- Require TLS for non-loopback deployments; reject redirects for authenticated API calls. Keep the current loopback-only prototype default.
- Apply request-size (currently 16 KiB), field, enum, and response bounds. Reviewer session creation now allows five failed bearer attempts per socket peer per 15-minute in-memory window, then returns 429 with Retry-After; forwarded-address headers are ignored. This local-only throttle resets on process restart and does not provide general API rate limiting, distributed protection, or broader-exposure readiness.
- Never let the agent integration call the human decision endpoint or set proposal state. The reviewer bearer credential is accepted only at session creation; list/decision routes require the separate session cookie, and mutating routes require CSRF plus same-origin checks.
- Make creation/update idempotent and audit every accepted, denied, approved, rejected, stale, and failed outcome without recording secrets.
- Do not implement deletion or external side effects through this workflow.

## Implementation and verification sequence

1. Review/agree the capability matrix, task field bounds, status transitions, and production human reviewer/session model.
2. Migrations 2–3, insert-only config project bootstrap, config-scoped agent/reviewer grants, proposal intake, reviewer listing, atomic review/apply, and the minimal `/review` browser page are implemented in local source; there is no project admin UI or membership management.
3. Proposal intake, project bootstrap, reviewer route separation, default-deny grants, digest-bound decisions, approved create/update, rejection, stale-version rollback, and immutable action/decision records were runtime-verified with temporary SQLite/credentials; all fixtures were removed. Parallel approvals for competing proposals and duplicate decisions yielded one success/one 409; revoked agent/reviewer grants after restart denied approval/listing without mutating tasks. The active service was not used.
4. Replace the manually provisioned bearer-token bootstrap with the product's durable human identity provider before production; the prototype UI and session API remain disabled in the running service and need deployment review.
5. The optional `clawclip_propose_task` tool is implemented after the human-review boundary. Keep it explicitly optional/allowlisted, require the configured agent ID to match host context and Core token mapping, and keep the existing read tool unchanged. Do not enable it in the live Gateway until deployment/auth review.
6. Verify all write cases using temporary databases and credentials; never seed ad-hoc fixtures into the live Core database.
7. Reassess whether a narrowly scoped direct update is needed only after the approval-first flow has working audit and measured usage.

## Open decisions

- Which durable human identity provider and reviewer-grant bootstrap replace the prototype bearer-token login before production?
- Which project membership/reviewer-grant administration path ships beyond the current protected-file bootstrap?
- The proposal endpoint currently enforces the documented open/in_progress/blocked/done transition graph; is this product workflow correct?
- Is direct agent execution of any low-impact internal field ever required? Not in V1.
- What retention/backup policy applies to proposal payloads, decisions, and audit events?
