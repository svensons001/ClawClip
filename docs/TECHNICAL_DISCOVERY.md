# OpenClaw integration — technical discovery

**Status:** Local-install findings; design recommendation, not implementation
**Observed host:** OpenClaw 2026.11.5, commit e13cf15
**Observed locally:** 2026-12-03. Sorah's public-source cross-check: OpenClaw main docs on 2026-12-03; release v2026.12.1 published 2026-12-02. Local host is one release-train snapshot behind.

## Executive recommendation

Build ClawClip as a standalone local control-plane service with its own API, UI, data, and configurable port. Treat the OpenClaw plugin as a small adapter that exposes explicitly selected agent tools and calls the ClawClip API. Do not make the main UI a native OpenClaw Control UI plugin page.

This matches the requirement for a distinct frontend/AppImage and keeps ClawClip's data, authorization, and release lifecycle independent from the Gateway. The Plugin SDK is useful for the agent-facing adapter, but the currently installed SDK contract is explicitly experimental and the plugin executes as trusted Gateway-side code.

## Verified facts from the installed OpenClaw documentation

The following facts were checked against the installed OpenClaw 2026.11.5 documentation under the local package's docs/plugins and docs/gateway directories:

1. **Plugin surface and runtime**
   - OpenClaw plugins use the typed Plugin SDK and can register agent tools, hooks, background services, Gateway HTTP routes, Gateway methods, providers, and native Control UI contributions.
   - The plugin entry/package contract uses TypeScript ESM. The installed building guide lists Node 24.22.1+ or Node 26.12.1+.
   - Published external plugins should point runtime entries at built JavaScript. The manifest declares runtime-owned agent tools in contracts.tools.
   - Plugin APIs are marked experimental; plugin authors are instructed to pin the host version and test each version declared compatible.
   - External distribution paths include ClawHub and npm. The current guide prefers ClawHub discovery; npm packages can be explicitly installed with npm:<package>.

2. **Native Control UI**
   - Feature plugins can register a page and navigation destination in the Control UI.
   - Native plugin UI runs trusted JavaScript in the Control UI origin and shares the signed-in viewer's Gateway authority. It is not a security sandbox.
   - Plugin assets must be loaded from the Control UI served by the connected Gateway; the native surface is therefore not the distinct standalone frontend/port requested for ClawClip.
   - Authenticated native UI needs HTTPS or a browser-trusted loopback origin.

3. **HTTP routes and background services**
   - api.registerHttpRoute registers a route under the Gateway HTTP server. The route must explicitly select Gateway auth or plugin-managed auth. It does not create a new listener or port.
   - api.registerService registers a long-lived background service in the Gateway/plugin lifecycle. Its start/stop and health are controlled by that lifecycle; it is not itself a separately supervised ClawClip service.
   - Plugin route auth/scope behavior is distinct from authorization enforced by a standalone ClawClip API.

4. **Trust, capabilities, and approval**
   - Third-party plugin installation/enablement can require operator review of the declared capability surface. Capability consent is not a sandbox or proof of the executable code's safety.
   - Optional tools gate whether an agent sees a tool; per-call plugin approvals can pause plugin actions. Neither replaces ClawClip's own domain authorization and approval records.
   - Gateway plugin HTTP routes are Gateway-owned surfaces, with explicit auth/scope contracts; they are not a general-purpose substitute for a separate app API.

5. **External applications**
   - Current docs direct code outside the OpenClaw process to the Gateway protocol: WebSocket transport plus RPC methods. The docs distinguish this from in-process plugins and recommend pinning the Gateway version used by external apps. Sorah's cross-check notes stable npm client packages at version 2026.8.1; verify the exact package/version against the supported Gateway before adopting it.
   - Public source checked by Sorah: current OpenClaw main docs and release v2026.12.1 (2026-12-02). Source URLs include https://docs.openclaw.ai/plugins/building-plugins, https://docs.openclaw.ai/plugins/tool-plugins, https://docs.openclaw.ai/plugins/manifest, https://docs.openclaw.ai/plugins/feature-plugins, https://docs.openclaw.ai/plugins/sdk-overview, https://docs.openclaw.ai/plugins/sdk-overview/infrastructure, https://docs.openclaw.ai/plugins/architecture-internals/gateway-routes, https://docs.openclaw.ai/plugins/manage-plugins, https://docs.openclaw.ai/plugins/plugin-permission-requests, and https://docs.openclaw.ai/gateway/external-apps. Public-source claims are summarized, not a local execution proof.

## Design consequences

- **Separate frontend:** serve the ClawClip UI from the ClawClip service on a configurable port. Bind to loopback by default. The ClawClip service, rather than OpenClaw, owns the web session/authentication and domain data.
- **OpenClaw plugin:** keep it narrow: expose typed, preferably optional agent tools and translate approved domain operations to authenticated ClawClip API requests. Do not register native UI as the primary ClawClip UI.
- **OpenClaw integration boundary:** use the plugin for agent-facing operations; use the documented Gateway client/protocol from the ClawClip service for external app-to-Gateway control when a workflow actually needs to start or observe agent runs. Keep UI/browser code away from long-lived Gateway credentials; mediate calls through ClawClip's authenticated service. Do not duplicate the Gateway protocol inside the plugin.
- **Authority:** the ClawClip service must validate every operation independently. Never accept role, principal, approval, or permission claims directly from model-authored tool arguments. The installed v2 plugin tool context provides host-supplied optional agentId, requesterSenderId, senderIsOwner, and assertInvocationCurrent. Bind the first three to a server-side principal mapping; deny mutations when required identity facts are absent, and call assertInvocationCurrent immediately before the final effect. runId is correlation metadata, not authority.
- **Approvals:** ClawClip records and enforces its own approvals. OpenClaw per-call plugin approvals can be an additional confirmation prompt, not the source of ClawClip governance state.
- **Versioning:** pin the first supported OpenClaw host/API version, build the adapter against its SDK, and state compatibility only for versions actually verified. The current host is an observation, not an automatic product minimum. OpenClaw's docs mark all Plugin SDK/runtime/native UI APIs experimental; avoid a broad compatibility range without per-version verification.
- **Packaging and remote access:** Clowy Desktop 0.8.3 adds a Linux x86_64 Electron AppImage target for the authenticated Core UI and workflows supplied by the separately installed OpenClaw plugin; it does not embed or install the Gateway/plugin. Its existing system-OpenSSH manager creates a local-only forward to remote 127.0.0.1, and its own host-key confirmation pins an independently verified fingerprint. Private keys remain user-managed; an optional one-attempt password prompt uses a private local askpass socket and is not persisted. The Core remains the authorization authority. The build is a prototype artifact, not proof of tunnel, auth, update, or production readiness. Details are in [DESKTOP_APPIMAGE.md](DESKTOP_APPIMAGE.md).

## Proposed first integration shape

1. ClawClip Core API and web UI run as an independent local service.
2. OpenClaw plugin registers a small set of bounded agent tools, such as reading assigned work, proposing a task update, or submitting an action for approval.
3. The plugin authenticates to Core using a specifically provisioned integration identity; credential storage must use supported SecretRef/config facilities and must not be hard-coded.
4. Core maps the authenticated integration and verified invocation context to an allowed principal and checks the action against the role/capability policy.
5. High-impact operations are represented as pending ClawClip approvals; an agent tool cannot approve its own request.
6. The external UI shows the proposal, approval state, and audit trail. It is not embedded as trusted JavaScript into the Gateway Control UI.

The read-only tool spike under plugins/openclaw uses the installed host's `defineToolPlugin` static-metadata contract with a runtime factory so agent identity remains host-derived. The local Core source implements `/healthz`, `GET /api/v1/agent/tasks`, agent proposal submission, and separate reviewer routes, and binds to loopback. On OpenClaw 2026.11.5, the plugin was loaded in the local Gateway; after reload, the real tool call resolved its SecretRef and completed with an empty task list. A separate isolated temporary Core/database fixture verified the plugin runtime's non-empty projection and all three invocation-guard checks. No fixture data was written to the live Core database. `openclaw plugins lint` completes with a non-blocking `runtime-code-generation` warning in TypeBox 1.4.7. These checks do not establish non-empty data through the live Gateway or production readiness. The local Core source now contains proposal intake plus a session-protected reviewer list/decision API; approval applies allowlisted changes atomically with decision and audit records. An isolated temporary Core/SQLite run verified project-bootstrap, grant revocation, competing approvals, digest binding, approve/reject, and stale-version denial. A separate session fixture verified bearer-to-cookie exchange, CSRF/origin rejection, logout, and restart invalidation; fixtures were removed. The reviewer routes and UI are not enabled in the running service. The same-origin `/review` page is a minimal local prototype bootstrapped by a manually provisioned bearer token, not a durable human identity provider. See [Task-write workflow](TASK_WRITE_WORKFLOW.md).

## Remaining questions before enabling agent writes or shipping

- Before exposure, extend concurrency/revocation coverage across multiple processes, build the ClawClip UI, and replace manual bearer-token session bootstrap with the durable human identity provider; the isolated fixture coverage is summarized in [Task-write workflow](TASK_WRITE_WORKFLOW.md).
- How should a ClawClip human principal be authenticated in the local UI without trusting plugin-provided sender/account fields?
- What local pairing/credential provisioning flow is supported without storing secrets in plaintext config?
- Which Linux/glibc baseline beyond the built x86_64 prototype, AppImage update/signing model, and release support matrix will be supported? The Electron 45.3.4 client and Core/SSH behavior are documented in [DESKTOP_APPIMAGE.md](DESKTOP_APPIMAGE.md); runtime tunnel/auth validation and production deployment remain open.
- Do the product's eventual external app workflows need to start/observe Gateway runs, or is an agent-tool adapter sufficient?

## Spike scope and current limitations

- One optional tool, clawclip_list_my_tasks, returns at most 50 bounded task projections from GET /api/v1/agent/tasks.
- The plugin takes agentId only from OpenClaw's v2 host context. It checks assertInvocationCurrent before and after credential resolution, before the request, and before returning task data.
- The integration token is a SecretRef-backed plugin config field resolved through the supported Plugin SDK helper. Plain HTTP is permitted only for loopback; redirects are rejected; responses are capped at 128 KiB.
- The local Core source implements health, read-only task listing, agent proposal submission, and separate reviewer proposal listing/decision routes. Agent and reviewer credentials map server-side to distinct principal kinds and config-provisioned per-project capabilities on a loopback-only listener. Reviewer approval applies the allowlisted task change, records the decision, and appends audit in one transaction; the agent endpoint never mutates tasks. Reviewer routes use an in-memory session cookie bootstrapped by a separate reviewer bearer credential, and the same-origin `/review` browser page now supports pending-list review, approve/reject, and rationale. Temporary browser checks verified the decision flow, CSRF rejection without mutation, and client-side proposal clearing after session invalidation. The session-bootstrap endpoint now throttles after five failed attempts per socket peer per 15-minute in-memory window, ignores forwarded-address headers, and returns 429/Retry-After; a successful login clears that peer's failure count, and a process restart resets the throttle. A temporary-runtime check verified 401 failures, successful reset, then 429 with Retry-After and a still-blocked request carrying a forged X-Forwarded-For header. The routes/UI remain disabled in the running service. There is still no durable human identity provider, project admin UI or membership management, general API rate limiting, backup/restore, or AppImage; the API has prototype CSRF/origin checks but no production browser security review. The OpenClaw adapter now contains optional `clawclip_propose_task`: its factory requires a configured agent ID to match the host context, its model schema excludes identity/approval fields, and it submits only allowlisted create/update proposals. Isolated plugin-to-Core verification confirmed pending-only intake, idempotent replay, invocation guards, and unchanged task rows. The new tool has not been installed or allowlisted in the running Gateway. The spike targets exactly OpenClaw 2026.11.5.
- Validation on the pinned OpenClaw 2026.11.5 host: TypeScript build succeeded; `openclaw plugins build` generated the manifest; `openclaw plugins validate` passed; `npm pack --dry-run` contained source-built JS, declarations, manifest, README, and package metadata. `openclaw plugins lint` completed with one dependency warning (`typebox` runtime code generation). A real Gateway invocation verified the SecretRef-backed empty-list read path; isolated runtime verification covered one non-empty fixture. No automated test suite exists. Do not treat the spike as production-ready.

## Primary local references inspected

Paths below are relative to the installed OpenClaw package root:

- docs/plugins/building-plugins.md — plugin packaging and authoring quickstart.
- docs/plugins/sdk-overview.md — Plugin SDK scope and experimental API-stability policy.
- docs/plugins/feature-plugins.md — native page/navigation and trusted Control UI behavior.
- docs/plugins/sdk-overview/infrastructure.md — plugin infrastructure registration categories.
- docs/plugins/architecture-internals/gateway-routes.md — Gateway route auth, scopes, and lifecycle.
- docs/plugins/sdk-runtime/gateway-and-nodes.md — Gateway plugin-service lifecycle.
- docs/plugins/manifest/package-json.md — manifest/package entrypoint and compatibility fields.
- docs/plugins/manifest/capabilities.md — static capability declarations and consent metadata.
- docs/plugins/manage-plugins.md — install/enable and capability-consent behavior.
- docs/plugins/plugin-permission-requests.md — optional tools and per-call approval distinction.
- docs/plugins/tool-plugins.md — agent tool factories and invocation context.
- docs/gateway/external-apps.md — Gateway protocol path for external applications.
