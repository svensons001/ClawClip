# ClawClip

ClawClip is an independently developed organization and project control plane for human and AI teams. It is designed to work alongside OpenClaw: OpenClaw provides agent runtime and tools; ClawClip owns organizational structure, projects, assignments, approvals, and an auditable activity history.

## Product direction

- First organization: **Serenity Lightning**.
- Initial roles: Clowy as virtual CEO role, Edgar for security, Sorah for research and online presence; a CTO role may be added later.
- These are internal workflow roles, not legal authority or real-world representation.
- External, financial, permission-changing, and irreversible actions require explicit human approval.

## Current status

The V1 scope is in [docs/PRODUCT_SPEC.md](docs/PRODUCT_SPEC.md), with OpenClaw integration findings in [docs/TECHNICAL_DISCOVERY.md](docs/TECHNICAL_DISCOVERY.md). The [OpenClaw adapter](plugins/openclaw) provides a bounded task-read tool and a review-required proposal tool, enabled for `main` only. The [Core prototype](core/README.md) provides loopback-only task/proposal APIs and a same-origin reviewer workspace with project overview, direct agent chat, and proposal inbox. The live Core runs schema migrations 1â4; Svenâs reviewer has separate `task_proposals.review` and `agent_chat.send` grants only for pilot project `clowy-pilot-2026-12`. Chat calls the local OpenClaw CLI from the Core service and does not expose Gateway credentials to the browser. `main` retains only `tasks.propose.create` for the pilot; all task changes still require reviewer approval. The Clowy Desktop 0.8.3 prototype adds a Linux x86_64 AppImage target with ClawClip Core client mode and integrated OpenSSH local tunnel to remote loopback-only Core; see [docs/DESKTOP_APPIMAGE.md](docs/DESKTOP_APPIMAGE.md). This remains a prototype: durable identity, broader rate limits, off-host backup coverage, and production TLS/deployment policy remain open.

## Principles

1. Build ClawClip independently; Paperclip is a product reference, not a dependency or code source.
2. Keep the OpenClaw runtime separate from ClawClip's control-plane data and UI.
3. Make permissions explicit and least-privilege; separate proposing, executing, and approving.
4. Preserve auditability and provide preview/rollback for project imports.
5. Keep secrets out of project exports and repository history.

## Planned components

- ClawClip Core API and persistent data store.
- Separate web frontend, served by a configurable ClawClip service.
- Small OpenClaw plugin/connector with narrowly scoped integration.
- Linux desktop AppImage client with optional integrated OpenSSH local tunnel; it does not bundle the Gateway/plugin or own Core persistence. See [docs/DESKTOP_APPIMAGE.md](docs/DESKTOP_APPIMAGE.md).

See [the V1 product specification](docs/PRODUCT_SPEC.md) for proposed scope, safeguards, import flow, and implementation phases.

## Copilot issue dispatch

Maintainers can inspect the repository's **Actions** tab to review the status of Copilot issue dispatch workflow runs.

## License

This repository version is licensed under the PolyForm Noncommercial License 1.0.0; see [LICENSE](./LICENSE).

Earlier revisions remain subject to the licenses under which they were offered. This change does not revoke rights already granted.
<<<END_EXTERNAL_UNTRUSTED_CONTENT id="b7366832b83f8496">>>

## Licensing

Noncommercial use is permitted under the [PolyForm Noncommercial License 1.0.0](LICENSE). Commercial use requires a separate written license from Sven Hotzkow. See [LICENSE-COMMERCIAL.md](LICENSE-COMMERCIAL.md) for how to request one; commercial use is not authorized until approval is confirmed in writing.
