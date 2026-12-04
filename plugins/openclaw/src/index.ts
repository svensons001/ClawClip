import { Type } from "typebox";
import { defineToolPlugin } from "openclaw/plugin-sdk/tool-plugin";
import { resolveConfiguredSecretInputString } from "openclaw/plugin-sdk/secret-input-runtime";
import type { AnyAgentTool, OpenClawPluginToolContext } from "openclaw/plugin-sdk/core";

type ClawClipPluginConfig = {
  baseUrl?: string;
  agentId?: string;
  apiToken?: string | { source: string; provider?: string; id: string };
};

type Task = {
  id: string;
  title: string;
  status: string;
  projectId: string;
  version: number;
  projectName?: string;
};

type CreateProposalInput = {
  operation: "task.create";
  projectId: string;
  idempotencyKey: string;
  changes: { title: string };
};

type UpdateProposalInput = {
  operation: "task.update";
  projectId: string;
  taskId: string;
  expectedVersion: number;
  idempotencyKey: string;
  changes: { title?: string; status?: "open" | "in_progress" | "blocked" | "done" };
};

type ProposalInput = CreateProposalInput | UpdateProposalInput;

type ProposalReceipt = {
  proposalId: string;
  status: "pending" | "approved" | "rejected";
  created: boolean;
  message: string;
};

function configuredBaseUrl(value: unknown): URL {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("ClawClip is not configured: baseUrl is required.");
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("ClawClip baseUrl must be a valid HTTP(S) URL.");
  }

  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("ClawClip baseUrl must use HTTP or HTTPS.");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("ClawClip baseUrl must not include credentials, query, or fragment.");
  }
  if (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new Error("ClawClip only permits plain HTTP to loopback addresses.");
  }

  return url;
}

function readToken(value: unknown): string {
  if (typeof value !== "string" || value.length < 32) {
    throw new Error("ClawClip is not configured: apiToken must be at least 32 characters.");
  }
  return value;
}

async function readJsonBounded(response: Response, maxBytes = 128 * 1024): Promise<unknown> {
  const announcedLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(announcedLength) && announcedLength > maxBytes) {
    throw new Error("ClawClip response exceeds the allowed size.");
  }

  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error("ClawClip returned an empty response.");
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > maxBytes) {
      await reader.cancel();
      throw new Error("ClawClip response exceeds the allowed size.");
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
}

function parseTasks(input: unknown): Task[] {
  if (input === null || typeof input !== "object" || !("items" in input) || !Array.isArray(input.items)) {
    throw new Error("ClawClip returned an invalid task response.");
  }

  if (input.items.length > 50) {
    throw new Error("ClawClip returned more tasks than the allowed response limit.");
  }

  return input.items.map((item): Task => {
    if (item === null || typeof item !== "object") {
      throw new Error("ClawClip returned an invalid task item.");
    }
    const row = item as Record<string, unknown>;
    if (
      typeof row.id !== "string" ||
      row.id.length > 128 ||
      typeof row.title !== "string" ||
      row.title.length > 500 ||
      typeof row.status !== "string" ||
      row.status.length > 64 ||
      typeof row.projectId !== "string" || row.projectId.length > 128 ||
      !Number.isInteger(row.version) || Number(row.version) < 0 ||
      (row.projectName !== undefined && (typeof row.projectName !== "string" || row.projectName.length > 200))
    ) {
      throw new Error("ClawClip returned a task with invalid fields.");
    }

    return {
      id: row.id,
      title: row.title,
      status: row.status,
      projectId: row.projectId,
      version: Number(row.version),
      ...(typeof row.projectName === "string" ? { projectName: row.projectName } : {}),
    };
  });
}

function proposalRequestBody(input: unknown): Record<string, unknown> {
  if (input === null || typeof input !== "object") {
    throw new Error("ClawClip proposal arguments must be an object.");
  }
  const proposal = input as ProposalInput;
  if (proposal.operation === "task.create") {
    return {
      operation: proposal.operation,
      projectId: proposal.projectId,
      idempotencyKey: proposal.idempotencyKey,
      changes: { title: proposal.changes.title },
    };
  }
  if (proposal.operation === "task.update") {
    const changes: Record<string, unknown> = {};
    if (proposal.changes.title !== undefined) changes.title = proposal.changes.title;
    if (proposal.changes.status !== undefined) changes.status = proposal.changes.status;
    if (Object.keys(changes).length === 0) {
      throw new Error("ClawClip task updates require a title or status change.");
    }
    return {
      operation: proposal.operation,
      projectId: proposal.projectId,
      taskId: proposal.taskId,
      expectedVersion: proposal.expectedVersion,
      idempotencyKey: proposal.idempotencyKey,
      changes,
    };
  }
  throw new Error("ClawClip proposal operation is not supported.");
}

function parseProposalReceipt(input: unknown, created: boolean): ProposalReceipt {
  if (input === null || typeof input !== "object") {
    throw new Error("ClawClip returned an invalid proposal response.");
  }
  const row = input as Record<string, unknown>;
  if (typeof row.proposalId !== "string" || row.proposalId.length === 0 || row.proposalId.length > 128 ||
      !["pending", "approved", "rejected"].includes(String(row.status))) {
    throw new Error("ClawClip returned an invalid proposal response.");
  }
  const status = row.status as ProposalReceipt["status"];
  return {
    proposalId: row.proposalId,
    status,
    created,
    message: created
      ? "Proposal submitted. A reviewer must approve it before the task changes."
      : `This idempotency key already refers to a ${status} proposal; no new proposal was created.`,
  };
}

const taskOutputSchema = Type.Object({
  items: Type.Array(
    Type.Object({
      id: Type.String(),
      title: Type.String(),
      status: Type.String(),
      projectId: Type.String(),
      version: Type.Integer({ minimum: 0 }),
      projectName: Type.Optional(Type.String()),
    }),
  ),
});

const projectIdSchema = Type.String({ minLength: 1, maxLength: 128, pattern: "^[a-zA-Z0-9._:-]+$", description: "Existing project ID where the mapped agent has proposal permission." });
const idempotencyKeySchema = Type.String({ minLength: 8, maxLength: 128, pattern: "^[a-zA-Z0-9._:-]+$", description: "Unique per intended proposal; reuse only when retrying the exact same request." });
const titleSchema = Type.String({ minLength: 1, maxLength: 500, pattern: "\\S" });
const proposalParameters = Type.Union([
  Type.Object({
    operation: Type.Literal("task.create"),
    projectId: projectIdSchema,
    idempotencyKey: idempotencyKeySchema,
    changes: Type.Object({ title: titleSchema }, { additionalProperties: false }),
  }, { additionalProperties: false }),
  Type.Object({
    operation: Type.Literal("task.update"),
    projectId: projectIdSchema,
    taskId: Type.String({ minLength: 1, maxLength: 128, pattern: "^[a-zA-Z0-9._:-]+$", description: "Existing task ID assigned to the mapped agent in this project." }),
    expectedVersion: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "Current task version; stale versions are rejected by Core." }),
    idempotencyKey: idempotencyKeySchema,
    changes: Type.Object({
      title: Type.Optional(titleSchema),
      status: Type.Optional(Type.Union([
        Type.Literal("open"),
        Type.Literal("in_progress"),
        Type.Literal("blocked"),
        Type.Literal("done"),
      ])),
    }, { additionalProperties: false, minProperties: 1 }),
  }, { additionalProperties: false }),
]);
const proposalOutputSchema = Type.Object({
  proposalId: Type.String(),
  status: Type.Union([Type.Literal("pending"), Type.Literal("approved"), Type.Literal("rejected")]),
  created: Type.Boolean(),
  message: Type.String(),
});

export default defineToolPlugin({
  id: "clawclip",
  name: "ClawClip",
  description: "Read assigned ClawClip tasks and submit review-required task proposals.",
  configSchema: Type.Object(
    {
      baseUrl: Type.Optional(
        Type.String({ description: "ClawClip service base URL; HTTP is allowed only for loopback." }),
      ),
      agentId: Type.Optional(Type.String({ pattern: "^[a-zA-Z0-9._:-]{1,128}$", description: "Expected OpenClaw agent ID for the proposal tool; must match the host context and the Core token mapping." })),
      apiToken: Type.Optional(
        Type.Union([
          Type.String({ minLength: 32, description: "ClawClip integration token." }),
          Type.Object(
            {
              source: Type.Union([
                Type.Literal("env"),
                Type.Literal("file"),
                Type.Literal("exec"),
                Type.Literal("store"),
              ]),
              provider: Type.Optional(Type.String()),
              id: Type.String({ minLength: 1 }),
            },
            { additionalProperties: false },
          ),
        ], { description: "ClawClip integration token; prefer an OpenClaw SecretRef." }),
      ),
    },
    { additionalProperties: false },
  ),
  tools: (tool) => [
    tool({
      name: "clawclip_list_my_tasks",
      label: "List my ClawClip tasks",
      description: "List tasks assigned to the current OpenClaw agent from ClawClip.",
      parameters: Type.Object({}),
      optional: true,
      factory({ config, toolContext }: { config: ClawClipPluginConfig; toolContext: OpenClawPluginToolContext }): AnyAgentTool | null {
        const agentId = toolContext.agentId;
        const assertInvocationCurrent = toolContext.assertInvocationCurrent;
        if (!agentId || !assertInvocationCurrent || !config.baseUrl || !config.apiToken) {
          return null;
        }

        const runtimeTool: AnyAgentTool = {
          name: "clawclip_list_my_tasks",
          label: "List my ClawClip tasks",
          description: "List tasks assigned to the current OpenClaw agent from ClawClip.",
          parameters: Type.Object({}),
          outputSchema: taskOutputSchema,
          async execute(_toolCallId: string, _params: unknown, signal?: AbortSignal) {
            assertInvocationCurrent();

            const baseUrl = configuredBaseUrl(config.baseUrl);
            baseUrl.pathname = `${baseUrl.pathname.replace(/\/$/, "")}/api/v1/agent/tasks`;
            baseUrl.search = "";
            baseUrl.hash = "";
            baseUrl.searchParams.set("assignee", agentId);
            baseUrl.searchParams.set("limit", "50");

            const runtimeConfig = toolContext.getRuntimeConfig?.() ?? toolContext.runtimeConfig ?? toolContext.config;
            if (!runtimeConfig) {
              throw new Error("ClawClip cannot resolve apiToken without the active OpenClaw runtime config.");
            }
            const resolvedToken = await resolveConfiguredSecretInputString({
              config: runtimeConfig,
              env: process.env,
              value: config.apiToken,
              path: "plugins.entries.clawclip.config.apiToken",
            });
            const token = readToken(resolvedToken.value);
            assertInvocationCurrent();
            const timeoutSignal = AbortSignal.timeout(10_000);
            const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
            const response = await fetch(baseUrl, {
              method: "GET",
              headers: {
                accept: "application/json",
                authorization: `Bearer ${token}`,
              },
              redirect: "error",
              signal: requestSignal,
            });

            if (!response.ok) {
              throw new Error(`ClawClip request failed with HTTP ${response.status}.`);
            }

            const contentType = response.headers.get("content-type") ?? "";
            if (!contentType.toLowerCase().includes("application/json")) {
              throw new Error("ClawClip returned a non-JSON response.");
            }

            const payload = await readJsonBounded(response);
            const items = parseTasks(payload);
            assertInvocationCurrent();

            return {
              content: [{ type: "text", text: JSON.stringify({ items }) }],
              details: { items },
            };
          },
        };
        return runtimeTool;
      },
    }),
    tool({
      name: "clawclip_propose_task",
      label: "Propose a ClawClip task change",
      description: "Submit a bounded task creation or update proposal to ClawClip for human review. This tool never changes a task directly.",
      parameters: proposalParameters,
      optional: true,
      factory({ config, toolContext }: { config: ClawClipPluginConfig; toolContext: OpenClawPluginToolContext }): AnyAgentTool | null {
        const agentId = toolContext.agentId;
        const assertInvocationCurrent = toolContext.assertInvocationCurrent;
        if (!agentId || !config.agentId || agentId !== config.agentId ||
            !assertInvocationCurrent || !config.baseUrl || !config.apiToken) {
          return null;
        }

        const runtimeTool: AnyAgentTool = {
          name: "clawclip_propose_task",
          label: "Propose a ClawClip task change",
          description: "Submit a bounded task creation or update proposal to ClawClip for human review. This tool never changes a task directly.",
          parameters: proposalParameters,
          outputSchema: proposalOutputSchema,
          async execute(_toolCallId: string, params: unknown, signal?: AbortSignal) {
            assertInvocationCurrent();
            const body = proposalRequestBody(params);
            const baseUrl = configuredBaseUrl(config.baseUrl);
            baseUrl.pathname = `${baseUrl.pathname.replace(/\/$/, "")}/api/v1/agent/task-proposals`;
            baseUrl.search = "";
            baseUrl.hash = "";

            const runtimeConfig = toolContext.getRuntimeConfig?.() ?? toolContext.runtimeConfig ?? toolContext.config;
            if (!runtimeConfig) {
              throw new Error("ClawClip cannot resolve apiToken without the active OpenClaw runtime config.");
            }
            const resolvedToken = await resolveConfiguredSecretInputString({
              config: runtimeConfig,
              env: process.env,
              value: config.apiToken,
              path: "plugins.entries.clawclip.config.apiToken",
            });
            const token = readToken(resolvedToken.value);
            assertInvocationCurrent();
            const timeoutSignal = AbortSignal.timeout(10_000);
            const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
            const response = await fetch(baseUrl, {
              method: "POST",
              headers: {
                accept: "application/json",
                "content-type": "application/json",
                authorization: `Bearer ${token}`,
              },
              body: JSON.stringify(body),
              redirect: "error",
              signal: requestSignal,
            });
            assertInvocationCurrent();
            if (response.status !== 200 && response.status !== 201) {
              throw new Error(`ClawClip proposal request failed with HTTP ${response.status}.`);
            }
            const contentType = response.headers.get("content-type") ?? "";
            if (!contentType.toLowerCase().includes("application/json")) {
              throw new Error("ClawClip returned a non-JSON proposal response.");
            }
            const payload = await readJsonBounded(response, 16 * 1024);
            const receipt = parseProposalReceipt(payload, response.status === 201);
            assertInvocationCurrent();
            return {
              content: [{ type: "text", text: JSON.stringify(receipt) }],
              details: receipt,
            };
          },
        };
        return runtimeTool;
      },
    }),
  ],
});
