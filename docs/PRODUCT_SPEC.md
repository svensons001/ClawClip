# ClawClip V1 — Product and Architecture Proposal

**Status:** Proposal for review; not an implementation contract
**Date:** 2026-12-03
**Product:** ClawClip
**Initial organization:** Serenity Lightning

## 1. Context and goal

ClawClip is an independently developed control plane for organizing human and AI work: companies, roles, reporting lines, projects, tasks, approvals, and activity history. It complements OpenClaw rather than reimplementing its runtime.

The product should eventually provide an OpenClaw plugin/connector, a separate frontend on a configurable port, and a desktop AppImage. Existing projects should be importable later through a reviewed, reversible process.

Paperclip is a product and architecture reference only. ClawClip will not depend on Paperclip's SDK or copy its implementation.

## 2. V1 goals

- Create an organization and manage people/agent role assignments and reporting lines.
- Track projects, tasks, ownership, status, deadlines, dependencies, and decisions.
- Record approvals and a human-readable, append-only activity trail.
- Define distinct read, propose, execute, and approve capabilities.
- Integrate with OpenClaw through a narrow adapter, after the current plugin contract is verified.
- Establish an import format and preview/review flow before importing a pilot project.
- Keep service, browser UI, plugin/connector, and desktop packaging as distinct boundaries; the Linux AppImage must reach Core/plugin-backed workflows and include a controlled OpenSSH tunnel for remote loopback-only Core access.

## 3. Out of scope for initial V1

- Legal representation, autonomous contracting, spending, or public commitments.
- Autonomous public posting or sending external messages.
- General-purpose agent execution/runtime, model hosting, or secret brokerage.
- Marketplace installation of third-party plugins.
- Multi-tenant public SaaS, billing, or broad external integrations.
- Destructive or unreviewed migration of source projects.
- Committing to a language/framework/database before technical discovery.

## 4. Initial organization and role model

| Principal | Proposed role | Initial boundary |
|---|---|---|
| Sven | Owner / human approver | Final approval for external, financial, access-changing, and irreversible actions |
| Clowy | Virtual CEO | Organize, delegate, prepare proposals, and report; no legal authority |
| Edgar | Security lead | Security assessment and assigned security work |
| Sorah | Research and online presence | Research and online work within approved scope |
| CTO (future) | Operational technical lead | Delegated operational authority with explicit scope and reporting |

A role assignment is data, not an authorization by itself. Permissions must be explicit, scoped, revocable, and auditable. No agent approves its own action. The CEO title does not bypass human approval boundaries.

## 5. Approval policy

### May proceed without action-specific human approval

- Draft internal documents and status reports.
- Propose tasks, plans, classifications, and assignments inside authorized scope.
- Read data explicitly granted to the acting principal.
- Update reversible internal workflow state when permission is granted.

### Requires action-specific human approval

- Sending external messages or publishing public content.
- Spending, contracts, purchases, or commitments with financial/legal effect.
- Changing access, credentials, integrations, or secret references.
- Exporting sensitive or personal data.
- Deleting data or other irreversible operations.
- Any action whose authority or target is unclear.

Approval records should bind to the exact action, target, scope, and proposal version. Record requester, approver, decision, time, and execution result. The V1 agent task-write boundary is proposal-only with separate human review; see [Task-write workflow and authorization boundaries](TASK_WRITE_WORKFLOW.md).

## 6. Proposed domain model

- **Organization** — name, settings, lifecycle.
- **Principal** — human or agent identity; external runtime identity is a reference.
- **Team** — organizational unit.
- **RoleAssignment** — principal, role, manager/reporting line, scope, validity.
- **Project** — objective, status, owner, source/import provenance.
- **Task** — project, description, assignee, status, priority, due date, dependencies.
- **Approval** — exact proposed operation, requester, approver, decision, rationale, timestamps.
- **ActivityEvent** — actor, action, target, interface, outcome, timestamp; append-only.
- **Integration** — connector identity, health, and granted scopes; secret values do not belong in exports.

The model is deliberately small. Add entities only when a validated V1 workflow needs them.

## 7. Project import flow

1. Select an identified source and read-only access method.
2. Read source data without modifying it.
3. Preview field mapping to organizations, projects, tasks, principals, and statuses.
4. Mark unknown fields, duplicates, sensitive content, and unmatched owners.
5. Exclude credentials/tokens by default; do not import source secrets.
6. Obtain human confirmation for the mapping and import scope.
7. Create new ClawClip records with provenance links; leave originals unchanged.
8. Produce an import report listing created, skipped, and failed records.
9. Provide rollback for the newly created ClawClip records.

Markdown, CSV, and GitHub projects are candidate sources, not yet committed integrations. Verify source format and API access before choosing the first pilot.

## 8. Proposed component boundaries

### Core service

Owns authentication, authorization, domain operations, persistence, audit events, approvals, and import. The browser must not connect directly to the database.

### Web frontend

Separate UI that talks only to the Core API. Serve it from a configurable listener/port. Do not bind to LAN or the internet by default; document any exposure explicitly.

### OpenClaw connector/plugin

Keep the plugin as a small agent-tool adapter to the ClawClip Core API. Do not use a native Control UI page as the primary ClawClip frontend: the locally installed OpenClaw 2026.11.5 docs say native plugin UI is trusted JavaScript in the Gateway Control UI origin and shares the signed-in viewer's Gateway authority. Plugin HTTP routes are on the Gateway listener, not a separate port; plugin background services follow the Gateway lifecycle.

The ClawClip service must validate every operation independently. Do not trust model-authored role, principal, approval, or permission fields. Agent-originated task writes are proposal-only until the authorization and review flow in [Task-write workflow](TASK_WRITE_WORKFLOW.md) is implemented. The Plugin SDK is documented as experimental; pin and verify the host/API version used by each release. See [the technical discovery](TECHNICAL_DISCOVERY.md).

### Desktop packaging

The Linux AppImage is a human-facing ClawClip desktop client for the independent Core, including access to agent/plugin-backed Core workflows and an integrated, user-controlled OpenSSH local tunnel for remote loopback-only Core access. The OpenClaw plugin itself remains installed in the Gateway and talks to Core; the AppImage does not embed Gateway/plugin runtime, install or enable the plugin, or bypass Core auth. Keep Core lifecycle/data independent from the AppImage. Follow [Desktop AppImage and OpenSSH Tunnel](DESKTOP_APPIMAGE.md) for the connection contract, fail-closed behavior, and packaging requirements.

### Persistence and portability

Choose storage after platform discovery. Require versioned schema migrations, backup/restore, and a versioned secret-scrubbed export format from the first persistent prototype.

## 9. Security and operational requirements

- Default to local-only exposure and explicit authentication appropriate to the deployment.
- Enforce authorization in the Core API, not only in the UI or plugin.
- Separate read/propose/execute/approve; use least privilege and revocation.
- Keep credentials in an approved secret store; persist references, never values.
- Audit denied actions and approval decisions without logging secret material.
- Provide backup/restore and migration behavior before storing important project data.
- Do not claim AppImage, host, or Gateway compatibility before it is verified.

## 10. Delivery phases

1. **Technical discovery:** inspect the actual OpenClaw plugin contract, runtime/process model, auth/scopes, local service conventions, and packaging constraints.
2. **Product contract:** agree on V1 workflows, approval matrix, deployment target, and import pilot.
3. **Core prototype:** organization, role assignments, projects, tasks, approvals, and audit through a local service/UI.
4. **OpenClaw adapter:** minimal, scoped connector with documented failure behavior.
5. **Import pilot:** read-only source scan, preview, mapping, confirmation, report, rollback.
6. **Desktop packaging:** decide and build AppImage only after service lifecycle and data path are stable.

## 11. Acceptance criteria

- Serenity Lightning and its role/reporting structure can be represented and reviewed.
- A principal cannot perform operations outside its explicit project/org scopes.
- Agent-originated task changes create proposals and cannot be applied without an authorized human review decision bound to the exact proposal version.
- External, financial, access-changing, and irreversible actions remain blocked without matching approval.
- Activity history identifies actor, action, target, decision, and result.
- Import previews mapping, leaves source unchanged, excludes secrets, and reports outcomes.
- Backup/restore and secret-scrubbed export behavior are documented.
- Network exposure is explicit and defaults to local-only; remote AppImage access uses a loopback-bound OpenSSH local forward with strict host-key verification and no credentials bundled in the AppImage.
- The Linux AppImage can access Core data/workflows exposed by the matching OpenClaw plugin through authenticated Core APIs, clearly reports missing integration readiness, and cannot expose Gateway/Core integration credentials to its renderer.

## 12. Decisions still required

- Supported host OS/runtime and OpenClaw plugin entrypoint/API.
- Auth model and whether initial use is single-user or multi-user.
- Port and local-only/network exposure policy.
- Database choice and backup destination.
- First project-import source and pilot project.
- Exact human review-capability bootstrap and CTO delegation/reporting policy; the V1 agent task-write boundary is proposed in [Task-write workflow](TASK_WRITE_WORKFLOW.md).
- The existing desktop prototype uses Electron 45.3.4 and builds Linux x86_64 AppImage; production Linux baseline, release/update/signing strategy, and runtime validation remain open. The Core/SSH tunnel behavior is documented in [DESKTOP_APPIMAGE.md](DESKTOP_APPIMAGE.md).

## 13. Evidence and related context

The initial product analysis and Paperclip source notes are in the Obsidian note ClawClip-Konzept-2026-12-03.md; the V1 recommendation is in ClawClip-V1-Zielbild-2026-12-03.md. This document converts those notes into a repository-owned proposal. OpenClaw-specific observations are summarized in [TECHNICAL_DISCOVERY.md](TECHNICAL_DISCOVERY.md); check its version and evidence limits before implementation.
