# OpenClaw Proposal-Tool Readiness Gate

**Purpose:** Record the project-scoped activation and verification of ClawClip’s proposal-only OpenClaw tool. The current live pilot is enabled for `main`; this record is not a request to create or approve a proposal.

## Current observed state (2026-12-03)

- The loopback ClawClip Core is active at port 4317 with schema migrations 1–4. `/healthz`, `/review`, and the protected API routes are present.
- Pilot project: `clowy-pilot-2026-12` (`ClawClip` / `Pilot`). Agent `main` is mapped to principal `clowy-main` and has only `tasks.propose.create` for this project; no update grant exists.
- Reviewer `gateway-owner` has `task_proposals.review` and the separate `agent_chat.send` capability for this project. Reviewer and agent credentials remain separate; no credential values are stored in this repository.
- The `clawclip` plugin is enabled and loaded. Its configured agent ID is `main`; `main` allows `clawclip_list_my_tasks` and `clawclip_propose_task`. Other agents were not allowlisted.
- `clawclip_propose_task` can submit bounded proposals only. The Core checks the mapped agent and project capability; a reviewer must separately approve before a task row changes.
- No task proposal was created or approved during activation. The live project currently has no tasks or proposals.
- A local pre-v4 SQLite snapshot was integrity-checked at `~/.local/share/clawclip/backups/clawclip-pre-chat-20261203T100507553Z.sqlite`; off-host Borg coverage remains unverified.

## Activation record

1. Confirm the Core schema and service are current and healthy; preserve a mode-0600 verified rollback snapshot before migration or restart.
2. Verify the exact project exists and configure the agent credential with only `tasks.propose.create` for that project. Do not grant update capability unless a separate task requires it.
3. Provision a separate reviewer credential. Keep reviewer project access distinct from agent write authority; grant `task_proposals.review` only to the reviewer who should inspect proposals.
4. In OpenClaw configuration, bind `plugins.entries.clawclip.config.agentId` to `main` and add only `clawclip_propose_task` alongside the existing read tool in `agents.entries.main.tools.alsoAllow`.
5. Reload the plugin through its managed reload path, then read the effective Gateway config and plugin inventory to verify the agent binding and allowlist.
6. Stop before any live proposal invocation unless the operator explicitly wants a proposal created. A capability check is not permission to create or approve work.

This activation sequence is complete for the pilot. The live configuration and plugin inventory were re-read after reload; no proposal was submitted as part of verification.

## Remaining limits

- Human identity remains a prototype bearer-token bootstrap with in-memory 30-minute sessions; there is no durable identity provider.
- The proposal flow has not been used to create or approve a live task.
- The workspace’s direct chat is separately authorized by `agent_chat.send`; it calls the local OpenClaw CLI under the Core service identity and passes project context. This is not a reason to expand `main`’s ClawClip project grant.
- Off-host Borg coverage for the live Core database is still unverified. The local snapshot is only a rollback point.
- Keep Core loopback-only. Do not expose it directly on LAN or the public Internet.
