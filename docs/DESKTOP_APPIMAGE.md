# ClawClip Desktop AppImage and OpenSSH Tunnel

**Status:** V1 desktop contract; Clowy Desktop 0.8.3 prototype AppImage built for Linux x86_64 (not yet a production release).
**Updated:** 2026-12-03

## Goal

The Linux AppImage must give a human operator access to the ClawClip Core UI and to workflows provided by the ClawClip OpenClaw plugin, including reviewing agent proposals. It must also offer an integrated, user-controlled OpenSSH tunnel for reaching a Core that is loopback-bound on a separate host.

“Access to the plugin” means access to plugin-mediated ClawClip data and workflow through the Core API. It does **not** mean loading OpenClaw plugin code in the AppImage, embedding the Gateway, or bypassing the Core's authentication and authorization.

## Component and trust boundary

- **AppImage / desktop client:** presents the ClawClip UI, manages a tunnel process when configured, and talks to the Core's same-origin HTTP UI/API endpoint. It contains no Gateway or Core integration tokens.
- **ClawClip Core:** owns reviewer authentication/session, project/task/proposal authorization, persistence, audit, and the HTTP API/UI. It remains a separate service and keeps its persistent data outside the AppImage.
- **OpenClaw Gateway plugin:** remains installed and enabled on the Gateway host by an operator. Its agent tools call the Core API using their separately provisioned integration credential. It provides no human reviewer identity and cannot approve its own proposal.
- **OpenSSH client:** supplied by the host OS and invoked by the Electron main process as a subprocess with an argument array (never through a shell). Private keys and SSH-agent/config remain user-managed and outside the AppImage. The current desktop prototype keeps app-specific, explicitly confirmed host-key pins.

The AppImage must not attempt to install/enable the Gateway plugin, edit Gateway configuration, provision tokens, or migrate the live Core automatically.

## Supported connection modes

### Remote Core (first desktop target)

The Core and the Gateway plugin run together on a Linux server. The Core listens only on that server's loopback interface (currently 127.0.0.1:4317). The AppImage starts an OpenSSH **local** forward from an available local loopback port to the Core loopback port on a configured SSH host alias:

127.0.0.1:<local-port> → SSH → 127.0.0.1:<core-port on remote host>

The client opens the Core UI at the local forwarded origin. The forwarded UI and API share one origin, so the existing same-origin cookie, Origin, and CSRF checks remain applicable. The Core should continue to see the connection as loopback; network peers and forwarded-address headers are not identity.

The Core, not the AppImage renderer, authenticates the reviewer and checks every domain capability. The local browser session is cleared when logout/session expiry is reported; it must not be reconstructed from cached proposal data. Keep tokens out of URLs, renderer local storage, tunnel arguments, command output, and logs.

### Co-located Core

When the Core is on the same host, connect to its loopback UI/API directly and do not start SSH. The user can explicitly select a local Core endpoint; never silently fall back from a configured remote tunnel to another host.

### Optional direct Gateway control (later, not required for the first AppImage)

The initial desktop client needs Core UI/API access, not Gateway administration or arbitrary agent-run control. If a later workflow must start or observe Gateway runs, implement it as a separate, explicitly authorized Core-mediated external-app integration using the Gateway's supported WebSocket/RPC contract. Do not expose a Gateway token to the renderer or reuse the Core integration credential as a Gateway credential. If remote Gateway RPC needs transport, use a separately configured forward to the Gateway loopback port with distinct authorization and status.

## SSH tunnel lifecycle and safeguards

- Store only non-secret connection metadata: target, SSH host/user/port, remote service host/port, and local port. The current setup UI accepts the SSH endpoint explicitly and OpenSSH uses the user's normal SSH configuration for keys/agent and supported connection settings.
- Use the system OpenSSH client. Do not bundle private keys or persist an SSH password, scan arbitrary private-key files, or ask the user to paste a key into the app. The existing app supports user-managed keys/ssh-agent and an optional one-attempt password prompt passed to OpenSSH through a private local askpass socket; clear it after that attempt.
- Bind the local forward explicitly to 127.0.0.1, never 0.0.0.0 or a LAN address. Use a collision-free local port unless the user pinned one.
- Invoke SSH with a fixed argv template and no shell, including -N -T, ExitOnForwardFailure=yes, StrictHostKeyChecking=yes, ServerAliveInterval=30, ServerAliveCountMax=3, and exactly one -L 127.0.0.1:<local-port>:127.0.0.1:<remote-core-port> forward. Do not accept arbitrary SSH options or command text from Core data, plugin responses, or model-authored fields.
- The current app uses a private app-specific OpenSSH known-hosts file, not the system known_hosts database. It obtains a candidate fingerprint, requires the operator to compare it against a trusted source and explicitly confirm, then pins that public key with restrictive file mode. Unknown and changed keys fail closed pending this confirmation; never use StrictHostKeyChecking=no or silent trust-on-first-use.
- Prefer a dedicated SSH identity constrained on the server to local forwarding for exactly the Core listener, with no PTY, agent forwarding, X11 forwarding, or user startup hooks. Server policy should disallow remote/dynamic forwarding for that identity. Do not automatically edit server authorized_keys or sshd_config.
- Show tunnel states: not configured, starting, connected, failed (with bounded sanitized reason), stopping, stopped. A connected state requires both a live SSH process and successful Core health check through the forwarded endpoint.
- Start only on user action (or a separately enabled, visible autostart preference). Stop the child process on disconnect/app quit and reap it. Reconnect only with bounded backoff and an explicit enabled preference. Never leave a hidden tunnel after the UI exits.
- Log state transitions and sanitized error categories only. Do not log command environment, identity contents, tokens, cookies, or response bodies.

## Core/plugin readiness and fail-closed behavior

The AppImage may display Core-provided agent/plugin data only through authenticated Core endpoints. A healthy tunnel is transport, not authorization. If the plugin is absent, disabled, stale, or missing its grants, show the Core's integration status and a clear unavailable state; do not simulate agent data or fall back to direct Gateway/database access.

The current Core and plugin remain prototypes. The live Core previously observed only schema migration 1, while proposal/review APIs are in later source branches; the optional proposal tool is not enabled in the running Gateway. Do not claim proposal-review support in a released AppImage until the matching Core schema/service and plugin are deployed and verified. Do not migrate or restart the live Core as part of AppImage installation.

## Packaging boundary

- The existing Clowy Desktop is an Electron desktop client (Electron 45.3.4) with a small main-process boundary for OpenSSH. The ClawClip Core target uses its own persistent Electron session partition to avoid sharing Gateway browser cookies. The current prototype/build is Linux x86_64; other platforms are not claimed.
- Initially it may depend on the host's supported OpenSSH executable and existing SSH agent rather than bundling SSH. Detect missing/unsupported ssh and explain the OS package prerequisite without silently installing software.
- Store only non-secret app preferences and explicitly confirmed host-key pins under Electron's user-data directory with restrictive file modes. Session cookies remain in the dedicated ClawClip Electron profile and subject to Core logout/expiry; SSH identities remain with system OpenSSH/agent.
- Keep mutable Core data, credentials, backups, logs, and updates out of the mounted/read-only AppImage. AppImage updates must not overwrite those paths or change server configuration.
- Define signature/update verification, minimum supported Linux/glibc baseline, architecture, desktop entry/icon, and crash recovery before publishing a release artifact.

## Acceptance criteria

1. A desktop operator can reach a local Core or a remote loopback-only Core from the AppImage without exposing either Core or tunnel listener to the LAN.
2. Remote mode reuses OpenSSH host aliases and user-managed identities, rejects unknown/changed host keys, and creates only the exact loopback-bound Core forward.
3. Tunnel failure, SSH exit, Core health failure, logout, session expiry, and application exit produce visible states and do not leave an orphan tunnel or stale reviewer UI.
4. AppImage human actions remain authenticated and are authorized by the Core; plugin-agent credentials and Gateway credentials are never stored in or exposed to the renderer.
5. Agent-created proposals appear only when the matching Core schema/API and Gateway plugin deployment are present; otherwise the UI fails closed and reports integration readiness.
6. Installing/updating the AppImage does not install plugins, change Gateway settings, migrate the Core, or alter server-side data.
7. A release artifact is built and its AppImage startup, tunnel lifecycle, host-key failure, loopback binding, session clearing, and update behavior are verified on the declared host baseline.

## Delivery sequence

1. Existing Clowy Desktop provides the Electron shell and on-demand system OpenSSH manager for the Gateway Control UI.
2. Clowy Desktop 0.8.3 adds a ClawClip Core target, loopback-only direct mode, SSH forwarding fixed to remote 127.0.0.1:<core-port>, a dedicated persistent Core session partition, and a /healthz gate before opening the Core UI.
3. Clowy Desktop branch feat/clawclip-core-access-0.8.3-20261203, commit 533aa720a0764f0435c67589fe1c8e7a899fee60, adds the Core target. The Linux x86_64 AppImage Clowy-Desktop-0.8.3-x86_64.AppImage built successfully (SHA-256 631b5f1bba004411e35ab046669519613dcdbdb2b0c955ffd1c351d11437829f). Source syntax checks and diff hygiene passed; no actual SSH connection, Core login, or proposal/review flow was exercised. This establishes packaging success only, not runtime tunnel/authentication verification or production readiness.
4. Establish durable human identity/session bootstrap and application backup/restore coverage before treating proposal review as production-ready.
5. Deploy a matching Core migration/API and plugin capability set on a non-production target; verify proposal review end to end.
6. Define AppImage signing/update verification and additional supported Linux baselines before publishing a release candidate.
