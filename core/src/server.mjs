import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const DEFAULT_PORT = 4317;
const MAX_LIMIT = 50;
const MAX_BODY_BYTES = 32 * 1024;
const MAX_CHAT_PROMPT_BYTES = 12 * 1024;
const MAX_CHAT_RESPONSE_BYTES = 32000;
const MAX_CHAT_TURN_MS = 120_000;
const REVIEWER_SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_REVIEWER_SESSIONS = 256;
const REVIEWER_LOGIN_FAILURE_LIMIT = 5;
const REVIEWER_LOGIN_FAILURE_WINDOW_MS = 15 * 60 * 1000;
const reviewerSessions = new Map();
const reviewerLoginFailures = new Map();
const activeChatSessions = new Set();
const SOURCE_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const REVIEW_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
const REVIEW_ASSETS = new Map([
  ["/review", { contentType: "text/html; charset=utf-8", body: readFileSync(resolve(SOURCE_DIRECTORY, "review.html")) }],
  ["/review.js", { contentType: "text/javascript; charset=utf-8", body: readFileSync(resolve(SOURCE_DIRECTORY, "review.js")) }],
  ["/review.css", { contentType: "text/css; charset=utf-8", body: readFileSync(resolve(SOURCE_DIRECTORY, "review.css")) }],
]);
const TOKEN_AGENT_ID = /^[a-zA-Z0-9._:-]{1,128}$/;
const PROPOSAL_OPERATIONS = new Set(["task.create", "task.update"]);
const PROPOSAL_CAPABILITIES = new Set(["tasks.propose.create", "tasks.propose.update"]);
const REVIEW_CAPABILITY = "task_proposals.review";
const CHAT_CAPABILITY = "agent_chat.send";
const HUMAN_CAPABILITIES = new Set([REVIEW_CAPABILITY, CHAT_CAPABILITY]);
const ORGANIZATION_READ_CAPABILITY = "organizations.read";
const ORGANIZATION_CREATE_CAPABILITY = "organizations.create";
const ORGANIZATION_ROLE_ASSIGN_CAPABILITY = "organization_roles.assign";
const ORGANIZATION_ASSIGNABLE_ROLES = new Set(["INTERNET_RESEARCH_AGENT", "SECURITY_AGENT"]);
const HUMAN_GLOBAL_CAPABILITIES = new Set([ORGANIZATION_READ_CAPABILITY, ORGANIZATION_CREATE_CAPABILITY, ORGANIZATION_ROLE_ASSIGN_CAPABILITY]);
const TASK_STATUSES = new Set(["open", "in_progress", "blocked", "done"]);
const STATUS_TRANSITIONS = {
  open: new Set(["in_progress", "blocked"]),
  in_progress: new Set(["open", "blocked", "done"]),
  blocked: new Set(["open", "in_progress"]),
  done: new Set(),
};
const MIGRATION_1 = [
  "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);",
  "CREATE TABLE IF NOT EXISTS principals (id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('human', 'agent')), display_name TEXT NOT NULL);",
  "CREATE TABLE IF NOT EXISTS agent_credentials (token_sha256 BLOB PRIMARY KEY, principal_id TEXT NOT NULL REFERENCES principals(id), agent_id TEXT NOT NULL UNIQUE, enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)));",
  "CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, organization_name TEXT NOT NULL, name TEXT NOT NULL);",
  "CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), title TEXT NOT NULL, status TEXT NOT NULL, assignee_agent_id TEXT, created_at TEXT NOT NULL);",
  "CREATE INDEX IF NOT EXISTS tasks_assignee_created_idx ON tasks (assignee_agent_id, created_at DESC);",
].join("\n");
const MIGRATION_2 = [
  "CREATE TABLE IF NOT EXISTS agent_project_grants (agent_id TEXT NOT NULL REFERENCES agent_credentials(agent_id) ON DELETE CASCADE, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, capability TEXT NOT NULL CHECK (capability IN ('tasks.propose.create', 'tasks.propose.update')), PRIMARY KEY (agent_id, project_id, capability));",
  "CREATE TABLE IF NOT EXISTS task_proposals (id TEXT PRIMARY KEY, requester_principal_id TEXT NOT NULL REFERENCES principals(id), requester_agent_id TEXT NOT NULL REFERENCES agent_credentials(agent_id), project_id TEXT NOT NULL REFERENCES projects(id), task_id TEXT REFERENCES tasks(id), operation TEXT NOT NULL CHECK (operation IN ('task.create', 'task.update')), expected_version INTEGER, changes_json TEXT NOT NULL, action_sha256 TEXT NOT NULL, idempotency_key TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')), created_at TEXT NOT NULL, UNIQUE (requester_principal_id, idempotency_key), CHECK ((operation = 'task.create' AND task_id IS NULL AND expected_version IS NULL) OR (operation = 'task.update' AND task_id IS NOT NULL AND expected_version IS NOT NULL)));",
  "CREATE INDEX IF NOT EXISTS task_proposals_project_status_created_idx ON task_proposals (project_id, status, created_at DESC);",
  "CREATE TABLE IF NOT EXISTS proposal_decisions (id TEXT PRIMARY KEY, proposal_id TEXT NOT NULL REFERENCES task_proposals(id), proposal_action_sha256 TEXT NOT NULL, reviewer_principal_id TEXT NOT NULL REFERENCES principals(id), decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')), rationale TEXT, created_at TEXT NOT NULL);",
  "CREATE TABLE IF NOT EXISTS activity_events (id TEXT PRIMARY KEY, actor_principal_id TEXT REFERENCES principals(id), action TEXT NOT NULL, target_type TEXT NOT NULL, target_id TEXT, outcome TEXT NOT NULL, metadata_json TEXT NOT NULL, created_at TEXT NOT NULL);",
  "CREATE INDEX IF NOT EXISTS activity_events_target_created_idx ON activity_events (target_type, target_id, created_at);",
  "CREATE TRIGGER IF NOT EXISTS activity_events_no_update BEFORE UPDATE ON activity_events BEGIN SELECT RAISE(ABORT, 'activity events are append-only'); END;",
  "CREATE TRIGGER IF NOT EXISTS activity_events_no_delete BEFORE DELETE ON activity_events BEGIN SELECT RAISE(ABORT, 'activity events are append-only'); END;",
].join("\n");
const MIGRATION_3 = [
  "CREATE TABLE IF NOT EXISTS human_credentials (token_sha256 BLOB PRIMARY KEY, principal_id TEXT NOT NULL UNIQUE REFERENCES principals(id), enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)));",
  "CREATE TABLE IF NOT EXISTS human_project_grants (principal_id TEXT NOT NULL REFERENCES human_credentials(principal_id) ON DELETE CASCADE, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, capability TEXT NOT NULL CHECK (capability = 'task_proposals.review'), PRIMARY KEY (principal_id, project_id, capability));",
  "CREATE UNIQUE INDEX IF NOT EXISTS proposal_decisions_one_per_proposal_idx ON proposal_decisions (proposal_id);",
  "CREATE TRIGGER IF NOT EXISTS task_proposals_action_immutable BEFORE UPDATE OF requester_principal_id, requester_agent_id, project_id, task_id, operation, expected_version, changes_json, action_sha256, idempotency_key, created_at ON task_proposals BEGIN SELECT RAISE(ABORT, 'proposal action is immutable'); END;",
  "CREATE TRIGGER IF NOT EXISTS proposal_decisions_no_update BEFORE UPDATE ON proposal_decisions BEGIN SELECT RAISE(ABORT, 'proposal decisions are append-only'); END;",
  "CREATE TRIGGER IF NOT EXISTS proposal_decisions_no_delete BEFORE DELETE ON proposal_decisions BEGIN SELECT RAISE(ABORT, 'proposal decisions are append-only'); END;",
].join("\n");
const MIGRATION_4 = [
  "CREATE TABLE human_project_grants_v4 (principal_id TEXT NOT NULL REFERENCES human_credentials(principal_id) ON DELETE CASCADE, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, capability TEXT NOT NULL CHECK (capability IN ('task_proposals.review', 'agent_chat.send')), PRIMARY KEY (principal_id, project_id, capability));",
  "INSERT INTO human_project_grants_v4(principal_id, project_id, capability) SELECT principal_id, project_id, capability FROM human_project_grants;",
  "DROP TABLE human_project_grants;",
  "ALTER TABLE human_project_grants_v4 RENAME TO human_project_grants;",
  "CREATE TABLE IF NOT EXISTS reviewer_chat_messages (id TEXT PRIMARY KEY, principal_id TEXT NOT NULL REFERENCES human_credentials(principal_id), project_id TEXT NOT NULL REFERENCES projects(id), agent_id TEXT NOT NULL REFERENCES agent_credentials(agent_id), role TEXT NOT NULL CHECK (role IN ('user', 'assistant')), content TEXT NOT NULL CHECK (length(content) <= 32000), created_at TEXT NOT NULL);",
  "CREATE INDEX IF NOT EXISTS reviewer_chat_history_idx ON reviewer_chat_messages (principal_id, project_id, agent_id, created_at, id);",
].join("\n");

const MIGRATION_5 = [
  "CREATE TABLE IF NOT EXISTS organizations (id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE, created_by_principal_id TEXT REFERENCES principals(id), create_idempotency_key TEXT, create_request_sha256 TEXT, created_at TEXT NOT NULL, CHECK ((create_idempotency_key IS NULL AND create_request_sha256 IS NULL) OR (create_idempotency_key IS NOT NULL AND create_request_sha256 IS NOT NULL)));",
  "CREATE UNIQUE INDEX IF NOT EXISTS organizations_creator_idempotency_idx ON organizations (created_by_principal_id, create_idempotency_key) WHERE create_idempotency_key IS NOT NULL;",
  "CREATE TABLE IF NOT EXISTS organization_role_assignments (id TEXT PRIMARY KEY, organization_id TEXT NOT NULL REFERENCES organizations(id), principal_id TEXT NOT NULL REFERENCES principals(id), role_name TEXT NOT NULL CHECK (role_name = 'CEO'), assigned_by_principal_id TEXT NOT NULL REFERENCES principals(id), created_at TEXT NOT NULL, revoked_at TEXT);",
  "CREATE UNIQUE INDEX IF NOT EXISTS organization_one_active_ceo_idx ON organization_role_assignments (organization_id, role_name) WHERE revoked_at IS NULL;",
  "CREATE INDEX IF NOT EXISTS organization_role_assignments_principal_idx ON organization_role_assignments (principal_id, organization_id);",
  "CREATE TABLE IF NOT EXISTS human_global_grants (principal_id TEXT NOT NULL REFERENCES human_credentials(principal_id) ON DELETE CASCADE, capability TEXT NOT NULL CHECK (capability IN ('organizations.create', 'organization_roles.assign')), PRIMARY KEY (principal_id, capability));",
].join("\n");
const MIGRATION_6 = [
  "CREATE TABLE human_global_grants_v6 (principal_id TEXT NOT NULL REFERENCES human_credentials(principal_id) ON DELETE CASCADE, capability TEXT NOT NULL CHECK (capability IN ('organizations.read', 'organizations.create', 'organization_roles.assign')), PRIMARY KEY (principal_id, capability));",
  "INSERT INTO human_global_grants_v6(principal_id, capability) SELECT principal_id, capability FROM human_global_grants;",
  "DROP TABLE human_global_grants;",
  "ALTER TABLE human_global_grants_v6 RENAME TO human_global_grants;",
].join("\n");
const MIGRATION_7 = [
  "CREATE TABLE organization_role_assignments_v7 (id TEXT PRIMARY KEY, organization_id TEXT NOT NULL REFERENCES organizations(id), principal_id TEXT NOT NULL REFERENCES principals(id), role_name TEXT NOT NULL CHECK (role_name IN ('CEO', 'INTERNET_RESEARCH_AGENT')), assigned_by_principal_id TEXT NOT NULL REFERENCES principals(id), created_at TEXT NOT NULL, revoked_at TEXT);",
  "INSERT INTO organization_role_assignments_v7(id, organization_id, principal_id, role_name, assigned_by_principal_id, created_at, revoked_at) SELECT id, organization_id, principal_id, role_name, assigned_by_principal_id, created_at, revoked_at FROM organization_role_assignments;",
  "DROP TABLE organization_role_assignments;",
  "ALTER TABLE organization_role_assignments_v7 RENAME TO organization_role_assignments;",
  "CREATE UNIQUE INDEX organization_one_active_role_idx ON organization_role_assignments (organization_id, role_name) WHERE revoked_at IS NULL;",
  "CREATE INDEX organization_role_assignments_principal_idx ON organization_role_assignments (principal_id, organization_id);",
].join("\n");
const MIGRATION_8 = [
  "CREATE TABLE organization_role_assignments_v8 (id TEXT PRIMARY KEY, organization_id TEXT NOT NULL REFERENCES organizations(id), principal_id TEXT NOT NULL REFERENCES principals(id), role_name TEXT NOT NULL CHECK (role_name IN ('CEO', 'INTERNET_RESEARCH_AGENT', 'SECURITY_AGENT')), assigned_by_principal_id TEXT NOT NULL REFERENCES principals(id), created_at TEXT NOT NULL, revoked_at TEXT);",
  "INSERT INTO organization_role_assignments_v8(id, organization_id, principal_id, role_name, assigned_by_principal_id, created_at, revoked_at) SELECT id, organization_id, principal_id, role_name, assigned_by_principal_id, created_at, revoked_at FROM organization_role_assignments;",
  "DROP TABLE organization_role_assignments;",
  "ALTER TABLE organization_role_assignments_v8 RENAME TO organization_role_assignments;",
  "CREATE UNIQUE INDEX organization_one_active_role_idx ON organization_role_assignments (organization_id, role_name) WHERE revoked_at IS NULL;",
  "CREATE INDEX organization_role_assignments_principal_idx ON organization_role_assignments (principal_id, organization_id);",
].join("\n");

class HttpError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function parseCredentials(raw) {
  if (!raw) throw new Error("CLAWCLIP_AGENT_CREDENTIALS is required.");
  let rows;
  try {
    rows = JSON.parse(raw);
  } catch {
    throw new Error("CLAWCLIP_AGENT_CREDENTIALS must be valid JSON.");
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error("CLAWCLIP_AGENT_CREDENTIALS must be a non-empty JSON array.");
  }

  const seenAgents = new Set();
  const seenTokenHashes = new Set();
  return rows.map((row, index) => {
    if (!row || typeof row !== "object" || typeof row.token !== "string" ||
        row.token.length < 32 || typeof row.agentId !== "string" ||
        !TOKEN_AGENT_ID.test(row.agentId) ||
        typeof row.principalId !== "string" ||
        !TOKEN_AGENT_ID.test(row.principalId) ||
        typeof row.displayName !== "string" || row.displayName.length > 200) {
      throw new Error("Invalid agent credential entry at index " + index + "; require token (32+ chars), agentId, principalId, displayName.");
    }
    if (seenAgents.has(row.agentId)) throw new Error("Agent IDs in credentials must be unique.");
    seenAgents.add(row.agentId);
    const tokenHash = createHash("sha256").update(row.token, "utf8").digest();
    const tokenHashKey = tokenHash.toString("hex");
    if (seenTokenHashes.has(tokenHashKey)) throw new Error("Agent credentials must use distinct tokens.");
    seenTokenHashes.add(tokenHashKey);

    const grants = row.projectGrants ?? [];
    if (!Array.isArray(grants)) throw new Error("projectGrants must be an array when supplied.");
    const seenGrants = new Set();
    const projectGrants = grants.map((grant) => {
      if (!grant || typeof grant !== "object" || typeof grant.projectId !== "string" ||
          !TOKEN_AGENT_ID.test(grant.projectId) || !Array.isArray(grant.capabilities) ||
          grant.capabilities.length === 0 ||
          grant.capabilities.some((capability) => !PROPOSAL_CAPABILITIES.has(capability))) {
        throw new Error("Invalid project grant for configured agent.");
      }
      const key = grant.projectId + "\0" + [...grant.capabilities].sort().join(",");
      if (seenGrants.has(key)) throw new Error("Duplicate project grant for configured agent.");
      seenGrants.add(key);
      return { projectId: grant.projectId, capabilities: [...new Set(grant.capabilities)] };
    });

    return {
      tokenHash,
      agentId: row.agentId,
      principalId: row.principalId,
      displayName: row.displayName,
      projectGrants,
    };
  });
}

function parseReviewerCredentials(raw) {
  if (!raw) return [];
  let rows;
  try { rows = JSON.parse(raw); } catch { throw new Error("CLAWCLIP_REVIEWER_CREDENTIALS must be valid JSON."); }
  if (!Array.isArray(rows)) throw new Error("CLAWCLIP_REVIEWER_CREDENTIALS must be a JSON array.");
  const seenPrincipals = new Set();
  const seenTokenHashes = new Set();
  return rows.map((row, index) => {
    if (!row || typeof row !== "object" || typeof row.token !== "string" || row.token.length < 32 ||
        typeof row.principalId !== "string" || !TOKEN_AGENT_ID.test(row.principalId) ||
        typeof row.displayName !== "string" || row.displayName.length > 200 || !Array.isArray(row.projectGrants)) {
      throw new Error("Invalid reviewer credential at index " + index + ".");
    }
    if (seenPrincipals.has(row.principalId)) throw new Error("Reviewer principal IDs must be unique.");
    seenPrincipals.add(row.principalId);
    const tokenHash = createHash("sha256").update(row.token, "utf8").digest();
    const tokenHashKey = tokenHash.toString("hex");
    if (seenTokenHashes.has(tokenHashKey)) throw new Error("Reviewer credentials must use distinct tokens.");
    seenTokenHashes.add(tokenHashKey);
    const seenProjects = new Set();
    const projectGrants = row.projectGrants.map((grant) => {
      const capabilities = grant?.capabilities ?? (grant?.capability ? [grant.capability] : [REVIEW_CAPABILITY]);
      if (!grant || typeof grant !== "object" || !isSafeId(grant.projectId) ||
          !Array.isArray(capabilities) || capabilities.length === 0 ||
          capabilities.some((capability) => !HUMAN_CAPABILITIES.has(capability)) ||
          new Set(capabilities).size !== capabilities.length || seenProjects.has(grant.projectId)) {
        throw new Error("Invalid reviewer project grant.");
      }
      seenProjects.add(grant.projectId);
      return { projectId: grant.projectId, capabilities };
    });
    const globalCapabilities = row.globalCapabilities ?? [];
    if (!Array.isArray(globalCapabilities) ||
        globalCapabilities.some((capability) => !HUMAN_GLOBAL_CAPABILITIES.has(capability)) ||
        new Set(globalCapabilities).size !== globalCapabilities.length) {
      throw new Error("Invalid reviewer global capability grant.");
    }
    return {
      tokenHash,
      principalId: row.principalId,
      displayName: row.displayName,
      projectGrants,
      globalCapabilities,
    };
  });
}

function parseProjectCatalog(raw) {
  if (!raw) return [];
  let rows;
  try { rows = JSON.parse(raw); } catch { throw new Error("CLAWCLIP_PROJECTS must be valid JSON."); }
  if (!Array.isArray(rows)) throw new Error("CLAWCLIP_PROJECTS must be a JSON array.");
  const seenIds = new Set();
  return rows.map((row, index) => {
    if (!row || typeof row !== "object" || !isSafeId(row.id) ||
        typeof row.organizationName !== "string" || row.organizationName.trim().length === 0 || row.organizationName.length > 200 ||
        typeof row.name !== "string" || row.name.trim().length === 0 || row.name.length > 200) {
      throw new Error("Invalid configured project at index " + index + ".");
    }
    if (seenIds.has(row.id)) throw new Error("Configured project IDs must be unique.");
    seenIds.add(row.id);
    return {
      id: row.id,
      organizationName: row.organizationName.trim(),
      name: row.name.trim(),
    };
  });
}

function getDatabasePath() {
  const configured = process.env.CLAWCLIP_DATABASE_PATH;
  if (configured) return resolve(configured);
  return resolve(homedir(), ".local", "share", "clawclip", "clawclip.sqlite");
}

function openDatabase(path, credentials, reviewerCredentials, projectCatalog) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  chmodSync(path, 0o600);
  db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  db.exec(MIGRATION_1);
  db.prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (1, ?)").run(new Date().toISOString());

  db.exec("BEGIN IMMEDIATE");
  try {
    const taskColumns = db.prepare("PRAGMA table_info(tasks)").all().map((column) => column.name);
    if (!taskColumns.includes("version")) db.exec("ALTER TABLE tasks ADD COLUMN version INTEGER NOT NULL DEFAULT 1");
    db.exec(MIGRATION_2);
    db.prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (2, ?)").run(new Date().toISOString());
    db.exec(MIGRATION_3);
    db.prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (3, ?)").run(new Date().toISOString());
    if (!db.prepare("SELECT 1 FROM schema_migrations WHERE version = 4").get()) {
      db.exec(MIGRATION_4);
      db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (4, ?)").run(new Date().toISOString());
    }
    if (!db.prepare("SELECT 1 FROM schema_migrations WHERE version = 5").get()) {
      db.exec(MIGRATION_5);
      const projectColumns = db.prepare("PRAGMA table_info(projects)").all().map((column) => column.name);
      if (!projectColumns.includes("organization_id")) {
        db.exec("ALTER TABLE projects ADD COLUMN organization_id TEXT REFERENCES organizations(id)");
      }
      const oldOrganizations = db.prepare("SELECT DISTINCT organization_name FROM projects ORDER BY organization_name COLLATE NOCASE").all();
      const findOrganization = db.prepare("SELECT id FROM organizations WHERE name = ? COLLATE NOCASE");
      const insertLegacyOrganization = db.prepare("INSERT OR IGNORE INTO organizations(id, name, created_at) VALUES (?, ?, ?)");
      const linkProjects = db.prepare("UPDATE projects SET organization_id = ? WHERE organization_name = ? COLLATE NOCASE AND organization_id IS NULL");
      for (const row of oldOrganizations) {
        const existing = findOrganization.get(row.organization_name);
        const organizationId = existing?.id ?? "legacy-" + createHash("sha256").update(row.organization_name, "utf8").digest("hex").slice(0, 32);
        insertLegacyOrganization.run(organizationId, row.organization_name, new Date().toISOString());
        linkProjects.run(findOrganization.get(row.organization_name).id, row.organization_name);
      }
      db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (5, ?)").run(new Date().toISOString());
    }
    if (!db.prepare("SELECT 1 FROM schema_migrations WHERE version = 6").get()) {
      db.exec(MIGRATION_6);
      db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (6, ?)").run(new Date().toISOString());
    }
    if (!db.prepare("SELECT 1 FROM schema_migrations WHERE version = 7").get()) {
      db.exec(MIGRATION_7);
      db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (7, ?)").run(new Date().toISOString());
    }
    if (!db.prepare("SELECT 1 FROM schema_migrations WHERE version = 8").get()) {
      db.exec(MIGRATION_8);
      db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (8, ?)").run(new Date().toISOString());
    }

    const insertPrincipal = db.prepare("INSERT INTO principals(id, kind, display_name) VALUES (?, 'agent', ?) ON CONFLICT(id) DO UPDATE SET display_name = excluded.display_name WHERE principals.kind = 'agent'");
    const getPrincipal = db.prepare("SELECT kind FROM principals WHERE id = ?");
    const upsertCredential = db.prepare("INSERT INTO agent_credentials(token_sha256, principal_id, agent_id, enabled) VALUES (?, ?, ?, 1) ON CONFLICT(agent_id) DO UPDATE SET token_sha256 = excluded.token_sha256, principal_id = excluded.principal_id, enabled = 1");
    const projectExists = db.prepare("SELECT 1 FROM projects WHERE id = ?");
    const insertProject = db.prepare("INSERT INTO projects(id, organization_name, name, organization_id) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING");
    const getProject = db.prepare("SELECT organization_name, name, organization_id FROM projects WHERE id = ?");
    const findOrganization = db.prepare("SELECT id FROM organizations WHERE name = ? COLLATE NOCASE");
    const insertCatalogOrganization = db.prepare("INSERT OR IGNORE INTO organizations(id, name, created_at) VALUES (?, ?, ?)");
    const insertGrant = db.prepare("INSERT INTO agent_project_grants(agent_id, project_id, capability) VALUES (?, ?, ?)");
    const upsertHumanCredential = db.prepare("INSERT INTO human_credentials(token_sha256, principal_id, enabled) VALUES (?, ?, 1) ON CONFLICT(principal_id) DO UPDATE SET token_sha256 = excluded.token_sha256, enabled = 1");
    const insertHumanGrant = db.prepare("INSERT INTO human_project_grants(principal_id, project_id, capability) VALUES (?, ?, ?)");
    const insertHumanGlobalGrant = db.prepare("INSERT INTO human_global_grants(principal_id, capability) VALUES (?, ?)");

    db.prepare("UPDATE agent_credentials SET enabled = 0").run();
    db.prepare("DELETE FROM agent_project_grants").run();
    db.prepare("UPDATE human_credentials SET enabled = 0").run();
    db.prepare("DELETE FROM human_project_grants").run();
    db.prepare("DELETE FROM human_global_grants").run();
    for (const project of projectCatalog) {
      let organization = findOrganization.get(project.organizationName);
      if (!organization) {
        const organizationId = "catalog-" + createHash("sha256").update(project.organizationName.toLowerCase(), "utf8").digest("hex").slice(0, 32);
        insertCatalogOrganization.run(organizationId, project.organizationName, new Date().toISOString());
        organization = findOrganization.get(project.organizationName);
      }
      insertProject.run(project.id, project.organizationName, project.name, organization.id);
      const stored = getProject.get(project.id);
      if (stored.organization_name !== project.organizationName || stored.name !== project.name || stored.organization_id !== organization.id) {
        throw new Error("Configured project conflicts with an existing project; project metadata is immutable in startup configuration.");
      }
    }
    for (const row of credentials) {
      insertPrincipal.run(row.principalId, row.displayName);
      if (getPrincipal.get(row.principalId)?.kind !== "agent") {
        throw new Error("Configured principal " + row.principalId + " already exists with a non-agent kind.");
      }
      upsertCredential.run(row.tokenHash, row.principalId, row.agentId);
      for (const grant of row.projectGrants) {
        if (!projectExists.get(grant.projectId)) throw new Error("Configured project grant references an unknown project.");
        for (const capability of grant.capabilities) insertGrant.run(row.agentId, grant.projectId, capability);
      }
    }
    for (const row of reviewerCredentials) {
      db.prepare("INSERT INTO principals(id, kind, display_name) VALUES (?, 'human', ?) ON CONFLICT(id) DO UPDATE SET display_name = excluded.display_name WHERE principals.kind = 'human'")
        .run(row.principalId, row.displayName);
      if (getPrincipal.get(row.principalId)?.kind !== "human") {
        throw new Error("Configured reviewer principal has a non-human kind.");
      }
      upsertHumanCredential.run(row.tokenHash, row.principalId);
      for (const capability of row.globalCapabilities) insertHumanGlobalGrant.run(row.principalId, capability);
      for (const grant of row.projectGrants) {
        if (!projectExists.get(grant.projectId)) throw new Error("Reviewer grant references an unknown project.");
        for (const capability of grant.capabilities) insertHumanGrant.run(row.principalId, grant.projectId, capability);
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    db.close();
    throw error;
  }
  return db;
}

function readBearerToken(request) {
  const header = request.headers.authorization;
  if (typeof header !== "string") return null;
  const match = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/.exec(header);
  return match?.[1] ?? null;
}

function authenticate(request, db) {
  const token = readBearerToken(request);
  if (!token) return null;
  const candidate = createHash("sha256").update(token, "utf8").digest();
  const rows = db.prepare("SELECT token_sha256, principal_id, agent_id FROM agent_credentials WHERE enabled = 1").all();
  for (const row of rows) {
    const expected = Buffer.from(row.token_sha256);
    if (expected.length === candidate.length && timingSafeEqual(expected, candidate)) {
      return { principalId: row.principal_id, agentId: row.agent_id };
    }
  }
  return null;
}

function authenticateReviewer(request, db) {
  const token = readBearerToken(request);
  if (!token) return null;
  const candidate = createHash("sha256").update(token, "utf8").digest();
  const rows = db.prepare("SELECT token_sha256, principal_id FROM human_credentials WHERE enabled = 1").all();
  for (const row of rows) {
    const expected = Buffer.from(row.token_sha256);
    if (expected.length === candidate.length && timingSafeEqual(expected, candidate)) {
      return { principalId: row.principal_id };
    }
  }
  return null;
}

function isAllowedLocalOrigin(request) {
  const origin = request.headers.origin;
  if (origin === undefined) return true;
  let parsedOrigin;
  let host;
  try {
    parsedOrigin = new URL(origin);
    host = new URL("http://" + (request.headers.host ?? ""));
  } catch {
    return false;
  }
  const loopbacks = new Set(["127.0.0.1", "localhost", "[::1]"]);
  return parsedOrigin.protocol === "http:" && parsedOrigin.origin === origin &&
    host.protocol === "http:" && loopbacks.has(host.hostname) &&
    loopbacks.has(parsedOrigin.hostname) && parsedOrigin.host === host.host;
}

function reviewerLoginPeer(request) {
  return request.socket.remoteAddress ?? "unknown";
}

function reviewerLoginRetryAfter(request, now = Date.now()) {
  const peer = reviewerLoginPeer(request);
  const failures = reviewerLoginFailures.get(peer);
  if (!failures) return 0;
  const remainingMs = failures.windowStartedAt + REVIEWER_LOGIN_FAILURE_WINDOW_MS - now;
  if (remainingMs <= 0) {
    reviewerLoginFailures.delete(peer);
    return 0;
  }
  return failures.count >= REVIEWER_LOGIN_FAILURE_LIMIT ? Math.ceil(remainingMs / 1000) : 0;
}

function recordReviewerLoginFailure(request, now = Date.now()) {
  const peer = reviewerLoginPeer(request);
  const failures = reviewerLoginFailures.get(peer);
  if (!failures || failures.windowStartedAt + REVIEWER_LOGIN_FAILURE_WINDOW_MS <= now) {
    reviewerLoginFailures.set(peer, { windowStartedAt: now, count: 1 });
    return;
  }
  failures.count += 1;
}

function reviewerSessionFromRequest(request) {
  const cookieHeader = request.headers.cookie;
  if (typeof cookieHeader !== "string") return null;
  const matchingCookies = cookieHeader.split(";").map((part) => part.trim())
    .filter((part) => part.startsWith("clawclip_review_session="));
  if (matchingCookies.length !== 1) return null;
  const token = matchingCookies[0].slice("clawclip_review_session=".length);
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const key = createHash("sha256").update(token, "utf8").digest("hex");
  const session = reviewerSessions.get(key);
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    reviewerSessions.delete(key);
    return null;
  }
  return { principalId: session.principalId, csrfHash: session.csrfHash, key };
}

function requireReviewerSession(request, response, needsCsrf) {
  const session = reviewerSessionFromRequest(request);
  if (!session) {
    sendJson(response, 401, { error: "reviewer_session_required" });
    return null;
  }
  if (!isAllowedLocalOrigin(request)) {
    sendJson(response, 403, { error: "origin_denied" });
    return null;
  }
  if (needsCsrf) {
    const csrfToken = request.headers["x-csrf-token"];
    if (typeof csrfToken !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(csrfToken)) {
      sendJson(response, 403, { error: "csrf_required" });
      return null;
    }
    const candidate = createHash("sha256").update(csrfToken, "utf8").digest();
    const expected = Buffer.from(session.csrfHash, "hex");
    if (candidate.length !== expected.length || !timingSafeEqual(candidate, expected)) {
      sendJson(response, 403, { error: "csrf_invalid" });
      return null;
    }
  }
  return session;
}

function startReviewerSession(request, response, db) {
  if (!isAllowedLocalOrigin(request)) return sendJson(response, 403, { error: "origin_denied" });
  const retryAfter = reviewerLoginRetryAfter(request);
  if (retryAfter > 0) {
    return sendJson(response, 429, { error: "reviewer_login_rate_limited" }, { "retry-after": String(retryAfter) });
  }
  const principal = authenticateReviewer(request, db);
  if (!principal) {
    recordReviewerLoginFailure(request);
    return sendJson(response, 401, { error: "unauthorized" });
  }
  reviewerLoginFailures.delete(reviewerLoginPeer(request));
  const now = Date.now();
  for (const [key, session] of reviewerSessions) {
    if (session.expiresAt <= now) reviewerSessions.delete(key);
  }
  if (reviewerSessions.size >= MAX_REVIEWER_SESSIONS) {
    return sendJson(response, 503, { error: "reviewer_session_capacity" });
  }
  const sessionToken = randomBytes(32).toString("base64url");
  const csrfToken = randomBytes(32).toString("base64url");
  const key = createHash("sha256").update(sessionToken, "utf8").digest("hex");
  reviewerSessions.set(key, {
    principalId: principal.principalId,
    csrfHash: createHash("sha256").update(csrfToken, "utf8").digest("hex"),
    expiresAt: now + REVIEWER_SESSION_TTL_MS,
  });
  return sendJson(response, 200, { csrfToken, expiresInSeconds: REVIEWER_SESSION_TTL_MS / 1000 }, {
    "set-cookie": "clawclip_review_session=" + sessionToken + "; Path=/api/v1/human; HttpOnly; SameSite=Strict; Max-Age=1800",
  });
}

function endReviewerSession(request, response) {
  const session = reviewerSessionFromRequest(request);
  if (!session) return sendJson(response, 401, { error: "reviewer_session_required" });
  if (!isAllowedLocalOrigin(request)) return sendJson(response, 403, { error: "origin_denied" });
  const csrfToken = request.headers["x-csrf-token"];
  if (typeof csrfToken !== "string") return sendJson(response, 403, { error: "csrf_required" });
  const candidate = createHash("sha256").update(csrfToken, "utf8").digest();
  const expected = Buffer.from(session.csrfHash, "hex");
  if (candidate.length !== expected.length || !timingSafeEqual(candidate, expected)) {
    return sendJson(response, 403, { error: "csrf_invalid" });
  }
  reviewerSessions.delete(session.key);
  return sendJson(response, 200, { status: "logged_out" }, {
    "set-cookie": "clawclip_review_session=; Path=/api/v1/human; HttpOnly; SameSite=Strict; Max-Age=0",
  });
}

function sendReviewAsset(response, asset) {
  response.writeHead(200, {
    "content-type": asset.contentType,
    "content-length": asset.body.byteLength,
    "cache-control": "no-store",
    "content-security-policy": REVIEW_CSP,
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
  });
  response.end(asset.body);
}

function sendJson(response, status, value, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(value));
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": body.byteLength,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...extraHeaders,
  });
  response.end(body);
}

async function readJsonBody(request) {
  if ((request.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new HttpError(415, "content_type_required");
  }
  const announcedLength = Number(request.headers["content-length"]);
  if (Number.isFinite(announcedLength) && announcedLength > MAX_BODY_BYTES) {
    throw new HttpError(413, "request_too_large");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "request_too_large");
    chunks.push(chunk);
  }
  let value;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid_json");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "invalid_request");
  return value;
}

function isSafeId(value) {
  return typeof value === "string" && TOKEN_AGENT_ID.test(value);
}

function normalizeProposal(input) {
  if (typeof input.operation !== "string" || !PROPOSAL_OPERATIONS.has(input.operation) ||
      !isSafeId(input.projectId) || typeof input.idempotencyKey !== "string" ||
      !/^[a-zA-Z0-9._:-]{8,128}$/.test(input.idempotencyKey)) {
    throw new HttpError(400, "invalid_proposal");
  }
  const create = input.operation === "task.create";
  const allowedTopLevel = create
    ? new Set(["operation", "projectId", "changes", "idempotencyKey"])
    : new Set(["operation", "projectId", "taskId", "expectedVersion", "changes", "idempotencyKey"]);
  if (Object.keys(input).some((key) => !allowedTopLevel.has(key))) throw new HttpError(400, "unexpected_field");
  if (!create && (!isSafeId(input.taskId) || !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1)) {
    throw new HttpError(400, "invalid_target");
  }
  if (!input.changes || typeof input.changes !== "object" || Array.isArray(input.changes)) {
    throw new HttpError(400, "invalid_changes");
  }
  const changeKeys = Object.keys(input.changes);
  const allowedChangeKeys = new Set(["title", "status"]);
  if (changeKeys.length === 0 || changeKeys.some((key) => !allowedChangeKeys.has(key))) {
    throw new HttpError(400, "unsupported_change");
  }
  const changes = {};
  if (Object.hasOwn(input.changes, "title")) {
    if (typeof input.changes.title !== "string" || input.changes.title.trim().length === 0 ||
        input.changes.title.length > 500) throw new HttpError(400, "invalid_title");
    changes.title = input.changes.title.trim();
  }
  if (Object.hasOwn(input.changes, "status")) {
    if (!TASK_STATUSES.has(input.changes.status)) throw new HttpError(400, "invalid_status");
    changes.status = input.changes.status;
  }
  if (create && !Object.hasOwn(changes, "title")) throw new HttpError(400, "title_required");
  if (create && changes.status !== undefined && changes.status !== "open") throw new HttpError(400, "invalid_initial_status");
  if (create) changes.status = "open";

  const normalized = {
    operation: input.operation,
    projectId: input.projectId,
    taskId: create ? null : input.taskId,
    expectedVersion: create ? null : input.expectedVersion,
    changes,
    idempotencyKey: input.idempotencyKey,
  };
  const action = {
    operation: normalized.operation,
    projectId: normalized.projectId,
    taskId: normalized.taskId,
    expectedVersion: normalized.expectedVersion,
    changes: Object.fromEntries(["title", "status"].filter((key) => Object.hasOwn(changes, key)).map((key) => [key, changes[key]])),
  };
  normalized.canonicalChanges = JSON.stringify(action);
  normalized.actionSha256 = createHash("sha256").update(normalized.canonicalChanges, "utf8").digest("hex");
  return normalized;
}

function recordActivity(db, event) {
  db.prepare("INSERT INTO activity_events (id, actor_principal_id, action, target_type, target_id, outcome, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(
      randomUUID(),
      event.actorPrincipalId ?? null,
      event.action,
      event.targetType,
      event.targetId ?? null,
      event.outcome,
      JSON.stringify(event.metadata ?? {}),
      new Date().toISOString(),
    );
}

async function submitTaskProposal(request, response, db, principal) {
  let targetId = null;
  let projectId = null;
  let action = "agent.task_proposal.submit";
  try {
    const input = await readJsonBody(request);
    if (typeof input.projectId === "string" && isSafeId(input.projectId)) {
      projectId = input.projectId;
      targetId = projectId;
    }
    if (input.operation === "task.update") {
      action = "agent.task_proposal.update";
      if (typeof input.taskId === "string" && isSafeId(input.taskId)) targetId = input.taskId;
    } else if (input.operation === "task.create") {
      action = "agent.task_proposal.create";
    }
    const proposal = normalizeProposal(input);
    projectId = proposal.projectId;
    targetId = proposal.taskId ?? proposal.projectId;
    const requiredCapability = proposal.operation === "task.create"
      ? "tasks.propose.create"
      : "tasks.propose.update";

    db.exec("BEGIN IMMEDIATE");
    try {
      const grant = db.prepare("SELECT 1 FROM agent_project_grants WHERE agent_id = ? AND project_id = ? AND capability = ?")
        .get(principal.agentId, proposal.projectId, requiredCapability);
      if (!grant) throw new HttpError(403, "project_scope_denied");

      const existing = db.prepare("SELECT id, action_sha256, status FROM task_proposals WHERE requester_principal_id = ? AND idempotency_key = ?")
        .get(principal.principalId, proposal.idempotencyKey);
      if (existing) {
        if (existing.action_sha256 !== proposal.actionSha256) throw new HttpError(409, "idempotency_conflict");
        recordActivity(db, {
          actorPrincipalId: principal.principalId,
          action,
          targetType: "task_proposal",
          targetId: existing.id,
          outcome: "idempotent_replay",
          metadata: { projectId: proposal.projectId, operation: proposal.operation },
        });
        db.exec("COMMIT");
        return sendJson(response, 200, { proposalId: existing.id, status: existing.status });
      }

      if (proposal.operation === "task.update") {
        const task = db.prepare("SELECT id, project_id, assignee_agent_id, status, version FROM tasks WHERE id = ?")
          .get(proposal.taskId);
        if (!task || task.project_id !== proposal.projectId || task.assignee_agent_id !== principal.agentId) {
          throw new HttpError(404, "task_not_found");
        }
        if (task.version !== proposal.expectedVersion) throw new HttpError(409, "task_version_conflict");
        if (proposal.changes.status && proposal.changes.status !== task.status &&
            !STATUS_TRANSITIONS[task.status]?.has(proposal.changes.status)) {
          throw new HttpError(400, "invalid_status_transition");
        }
      }

      const proposalId = randomUUID();
      db.prepare("INSERT INTO task_proposals (id, requester_principal_id, requester_agent_id, project_id, task_id, operation, expected_version, changes_json, action_sha256, idempotency_key, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)")
        .run(
          proposalId,
          principal.principalId,
          principal.agentId,
          proposal.projectId,
          proposal.taskId,
          proposal.operation,
          proposal.expectedVersion,
          JSON.stringify(proposal.changes),
          proposal.actionSha256,
          proposal.idempotencyKey,
          new Date().toISOString(),
        );
      recordActivity(db, {
        actorPrincipalId: principal.principalId,
        action,
        targetType: "task_proposal",
        targetId: proposalId,
        outcome: "pending_review",
        metadata: {
          projectId: proposal.projectId,
          operation: proposal.operation,
          changedFields: Object.keys(proposal.changes).sort(),
        },
      });
      db.exec("COMMIT");
      return sendJson(response, 201, { proposalId, status: "pending" });
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } catch (error) {
    request.resume();
    const status = error instanceof HttpError ? error.status : 500;
    const code = error instanceof HttpError ? error.code : "proposal_failed";
    try {
      db.exec("BEGIN IMMEDIATE");
      recordActivity(db, {
        actorPrincipalId: principal.principalId,
        action,
        targetType: action.endsWith(".update") ? "task" : "project",
        targetId,
        outcome: "denied",
        metadata: { projectId, reason: code },
      });
      db.exec("COMMIT");
    } catch {
      try { db.exec("ROLLBACK"); } catch {}
    }
    return sendJson(response, status, { error: code });
  }
}

function listOrganizations(response, db, principal) {
  const grant = db.prepare("SELECT 1 FROM human_global_grants WHERE principal_id = ? AND capability = ?")
    .get(principal.principalId, ORGANIZATION_READ_CAPABILITY);
  if (!grant) return sendJson(response, 403, { error: "organization_scope_denied" });
  const rows = db.prepare("SELECT o.id, o.name, o.created_at AS createdAt, ra.role_name AS roleName, ra.principal_id AS principalId, p.display_name AS displayName FROM organizations AS o LEFT JOIN organization_role_assignments AS ra ON ra.organization_id = o.id AND ra.revoked_at IS NULL LEFT JOIN principals AS p ON p.id = ra.principal_id ORDER BY o.name COLLATE NOCASE, o.id, ra.role_name, p.display_name COLLATE NOCASE")
    .all();
  const organizations = new Map();
  for (const row of rows) {
    let organization = organizations.get(row.id);
    if (!organization) {
      organization = { id: row.id, name: row.name, createdAt: row.createdAt, roles: [] };
      organizations.set(row.id, organization);
    }
    if (row.roleName) {
      const role = { roleName: row.roleName, principalId: row.principalId, displayName: row.displayName };
      organization.roles.push(role);
      if (row.roleName === "CEO") {
        organization.ceoPrincipalId = row.principalId;
        organization.ceoDisplayName = row.displayName;
      }
    }
  }
  return sendJson(response, 200, { items: [...organizations.values()] });
}

async function assignOrganizationRole(request, response, db, principal, organizationId) {
  let transactionOpen = false;
  try {
    const input = await readJsonBody(request);
    if (Object.keys(input).some((key) => !new Set(["principalId", "displayName", "roleName"]).has(key)) ||
        !isSafeId(input.principalId) || typeof input.displayName !== "string" ||
        input.displayName.trim().length === 0 || input.displayName.trim().length > 200 ||
        /[\u0000-\u001f\u007f]/.test(input.displayName) ||
        !ORGANIZATION_ASSIGNABLE_ROLES.has(input.roleName)) {
      throw new HttpError(400, "invalid_organization_role");
    }
    const displayName = input.displayName.trim();
    db.exec("BEGIN IMMEDIATE");
    transactionOpen = true;
    const grant = db.prepare("SELECT 1 FROM human_global_grants WHERE principal_id = ? AND capability = ?")
      .get(principal.principalId, ORGANIZATION_ROLE_ASSIGN_CAPABILITY);
    if (!grant) throw new HttpError(403, "organization_scope_denied");
    const organization = db.prepare("SELECT id, name FROM organizations WHERE id = ?").get(organizationId);
    if (!organization) throw new HttpError(404, "organization_not_found");

    const knownPrincipal = db.prepare("SELECT id, kind, display_name AS displayName FROM principals WHERE id = ?").get(input.principalId);
    if (knownPrincipal && (knownPrincipal.kind !== "agent" || knownPrincipal.displayName !== displayName)) {
      throw new HttpError(409, "principal_identity_conflict");
    }
    if (!knownPrincipal) {
      db.prepare("INSERT INTO principals(id, kind, display_name) VALUES (?, 'agent', ?)")
        .run(input.principalId, displayName);
    }

    const activeAssignment = db.prepare("SELECT id, principal_id AS principalId FROM organization_role_assignments WHERE organization_id = ? AND role_name = ? AND revoked_at IS NULL")
      .get(organizationId, input.roleName);
    if (activeAssignment) {
      if (activeAssignment.principalId !== input.principalId) throw new HttpError(409, "organization_role_occupied");
      db.exec("COMMIT");
      transactionOpen = false;
      return sendJson(response, 200, {
        organization: { id: organization.id, name: organization.name },
        roleAssignment: { roleName: input.roleName, principalId: input.principalId, displayName },
        status: "unchanged",
      });
    }

    const now = new Date().toISOString();
    db.prepare("INSERT INTO organization_role_assignments (id, organization_id, principal_id, role_name, assigned_by_principal_id, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(randomUUID(), organizationId, input.principalId, input.roleName, principal.principalId, now);
    recordActivity(db, {
      actorPrincipalId: principal.principalId,
      action: "human.organization.role.assign",
      targetType: "organization",
      targetId: organizationId,
      outcome: "completed",
      metadata: { roleName: input.roleName, principalId: input.principalId },
    });
    db.exec("COMMIT");
    transactionOpen = false;
    return sendJson(response, 201, {
      organization: { id: organization.id, name: organization.name },
      roleAssignment: { roleName: input.roleName, principalId: input.principalId, displayName },
      status: "assigned",
    });
  } catch (error) {
    request.resume();
    if (transactionOpen) {
      try { db.exec("ROLLBACK"); } catch {}
    }
    const status = error instanceof HttpError ? error.status : 500;
    const code = error instanceof HttpError ? error.code : "organization_role_assignment_failed";
    return sendJson(response, status, { error: code });
  }
}

async function createOrganization(request, response, db, principal) {
  let targetId = null;
  let transactionOpen = false;
  try {
    const input = await readJsonBody(request);
    if (Object.keys(input).some((key) => !new Set(["name", "ceoPrincipalId", "idempotencyKey"]).has(key)) ||
        typeof input.name !== "string" || input.name.trim().length === 0 || input.name.trim().length > 200 ||
        /[\u0000-\u001f\u007f]/.test(input.name) || !isSafeId(input.ceoPrincipalId) ||
        typeof input.idempotencyKey !== "string" || !/^[a-zA-Z0-9._:-]{8,128}$/.test(input.idempotencyKey)) {
      throw new HttpError(400, "invalid_organization");
    }
    const name = input.name.trim();
    const requestSha256 = createHash("sha256")
      .update(JSON.stringify({ name, ceoPrincipalId: input.ceoPrincipalId }), "utf8")
      .digest("hex");

    db.exec("BEGIN IMMEDIATE");
    transactionOpen = true;
    const createGrant = db.prepare("SELECT 1 FROM human_global_grants WHERE principal_id = ? AND capability = ?")
      .get(principal.principalId, ORGANIZATION_CREATE_CAPABILITY);
    const roleGrant = db.prepare("SELECT 1 FROM human_global_grants WHERE principal_id = ? AND capability = ?")
      .get(principal.principalId, ORGANIZATION_ROLE_ASSIGN_CAPABILITY);
    if (!createGrant || !roleGrant) throw new HttpError(403, "organization_scope_denied");

    const prior = db.prepare("SELECT id, name, create_request_sha256 FROM organizations WHERE created_by_principal_id = ? AND create_idempotency_key = ?")
      .get(principal.principalId, input.idempotencyKey);
    if (prior) {
      if (prior.create_request_sha256 !== requestSha256) throw new HttpError(409, "idempotency_conflict");
      const assignment = db.prepare("SELECT principal_id FROM organization_role_assignments WHERE organization_id = ? AND role_name = 'CEO' AND revoked_at IS NULL")
        .get(prior.id);
      if (!assignment || assignment.principal_id !== input.ceoPrincipalId) throw new HttpError(409, "idempotency_conflict");
      recordActivity(db, {
        actorPrincipalId: principal.principalId,
        action: "human.organization.create",
        targetType: "organization",
        targetId: prior.id,
        outcome: "idempotent_replay",
        metadata: { role: "CEO", ceoPrincipalId: assignment.principal_id },
      });
      db.exec("COMMIT");
      transactionOpen = false;
      return sendJson(response, 200, {
        organization: { id: prior.id, name: prior.name },
        roleAssignment: { role: "CEO", principalId: assignment.principal_id },
      });
    }

    const activePrincipal = db.prepare("SELECT p.id FROM principals AS p LEFT JOIN agent_credentials AS a ON a.principal_id = p.id AND a.enabled = 1 LEFT JOIN human_credentials AS h ON h.principal_id = p.id AND h.enabled = 1 WHERE p.id = ? AND ((p.kind = 'agent' AND a.principal_id IS NOT NULL) OR (p.kind = 'human' AND h.principal_id IS NOT NULL))")
      .get(input.ceoPrincipalId);
    if (!activePrincipal) throw new HttpError(404, "principal_not_found");
    if (db.prepare("SELECT 1 FROM organizations WHERE name = ? COLLATE NOCASE").get(name)) {
      throw new HttpError(409, "organization_name_conflict");
    }

    const organizationId = randomUUID();
    targetId = organizationId;
    const now = new Date().toISOString();
    db.prepare("INSERT INTO organizations (id, name, created_by_principal_id, create_idempotency_key, create_request_sha256, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(organizationId, name, principal.principalId, input.idempotencyKey, requestSha256, now);
    db.prepare("INSERT INTO organization_role_assignments (id, organization_id, principal_id, role_name, assigned_by_principal_id, created_at) VALUES (?, ?, ?, 'CEO', ?, ?)")
      .run(randomUUID(), organizationId, input.ceoPrincipalId, principal.principalId, now);
    recordActivity(db, {
      actorPrincipalId: principal.principalId,
      action: "human.organization.create",
      targetType: "organization",
      targetId: organizationId,
      outcome: "completed",
      metadata: { role: "CEO", ceoPrincipalId: input.ceoPrincipalId },
    });
    db.exec("COMMIT");
    transactionOpen = false;
    return sendJson(response, 201, {
      organization: { id: organizationId, name },
      roleAssignment: { role: "CEO", principalId: input.ceoPrincipalId },
    });
  } catch (error) {
    request.resume();
    if (transactionOpen) {
      try { db.exec("ROLLBACK"); } catch {}
      transactionOpen = false;
    }
    const status = error instanceof HttpError ? error.status : 500;
    const code = error instanceof HttpError ? error.code : "organization_create_failed";
    try {
      db.exec("BEGIN IMMEDIATE");
      recordActivity(db, {
        actorPrincipalId: principal.principalId,
        action: "human.organization.create",
        targetType: "organization",
        targetId,
        outcome: "denied",
        metadata: { reason: code },
      });
      db.exec("COMMIT");
    } catch {
      try { db.exec("ROLLBACK"); } catch {}
    }
    return sendJson(response, status, { error: code });
  }
}

async function listTaskProposals(response, db, principal, url) {
  const projectId = url.searchParams.get("projectId");
  if (!isSafeId(projectId)) return sendJson(response, 400, { error: "project_required" });
  const rawLimit = url.searchParams.get("limit") ?? String(MAX_LIMIT);
  if (!/^[1-9][0-9]{0,2}$/.test(rawLimit)) return sendJson(response, 400, { error: "invalid_limit" });
  const limit = Math.min(Number(rawLimit), MAX_LIMIT);
  const grant = db.prepare("SELECT 1 FROM human_project_grants WHERE principal_id = ? AND project_id = ? AND capability = ?")
    .get(principal.principalId, projectId, REVIEW_CAPABILITY);
  if (!grant) return sendJson(response, 403, { error: "project_scope_denied" });
  const rows = db.prepare("SELECT id, requester_agent_id, project_id, task_id, operation, expected_version, changes_json, action_sha256, status, created_at FROM task_proposals WHERE project_id = ? AND status = 'pending' ORDER BY created_at ASC, id ASC LIMIT ?")
    .all(projectId, limit);
  return sendJson(response, 200, {
    items: rows.map((row) => ({
      id: row.id,
      requesterAgentId: row.requester_agent_id,
      projectId: row.project_id,
      taskId: row.task_id,
      operation: row.operation,
      expectedVersion: row.expected_version,
      changes: JSON.parse(row.changes_json),
      actionSha256: row.action_sha256,
      status: row.status,
      createdAt: row.created_at,
    })),
  });
}

async function decideTaskProposal(request, response, db, principal, proposalId) {
  let projectId = null;
  try {
    const input = await readJsonBody(request);
    if (Object.keys(input).some((key) => !new Set(["decision", "actionSha256", "rationale"]).has(key)) ||
        !["approve", "reject"].includes(input.decision) ||
        typeof input.actionSha256 !== "string" || !/^[a-f0-9]{64}$/.test(input.actionSha256) ||
        (input.rationale !== undefined && (typeof input.rationale !== "string" || input.rationale.length > 1000))) {
      throw new HttpError(400, "invalid_decision");
    }
    const rationale = input.rationale?.trim() || null;
    db.exec("BEGIN IMMEDIATE");
    try {
      const proposal = db.prepare("SELECT id, requester_principal_id, requester_agent_id, project_id, task_id, operation, expected_version, changes_json, action_sha256, status FROM task_proposals WHERE id = ?")
        .get(proposalId);
      if (!proposal) throw new HttpError(404, "proposal_not_found");
      projectId = proposal.project_id;
      const reviewerGrant = db.prepare("SELECT 1 FROM human_project_grants WHERE principal_id = ? AND project_id = ? AND capability = ?")
        .get(principal.principalId, projectId, REVIEW_CAPABILITY);
      if (!reviewerGrant) throw new HttpError(403, "project_scope_denied");
      if (proposal.requester_principal_id === principal.principalId) throw new HttpError(403, "self_review_denied");
      if (proposal.status !== "pending") throw new HttpError(409, "proposal_not_pending");
      if (proposal.action_sha256 !== input.actionSha256) throw new HttpError(409, "proposal_digest_conflict");

      let appliedTaskId = proposal.task_id;
      if (input.decision === "approve") {
        const capability = proposal.operation === "task.create" ? "tasks.propose.create" : "tasks.propose.update";
        const agentGrant = db.prepare("SELECT 1 FROM agent_project_grants WHERE agent_id = ? AND project_id = ? AND capability = ?")
          .get(proposal.requester_agent_id, projectId, capability);
        if (!agentGrant) throw new HttpError(403, "requester_grant_revoked");
        const changes = JSON.parse(proposal.changes_json);
        if (proposal.operation === "task.create") {
          appliedTaskId = randomUUID();
          db.prepare("INSERT INTO tasks (id, project_id, title, status, assignee_agent_id, created_at, version) VALUES (?, ?, ?, 'open', NULL, ?, 1)")
            .run(appliedTaskId, projectId, changes.title, new Date().toISOString());
        } else {
          const task = db.prepare("SELECT id, project_id, status, version FROM tasks WHERE id = ?").get(proposal.task_id);
          if (!task || task.project_id !== projectId || task.version !== proposal.expected_version) {
            throw new HttpError(409, "task_version_conflict");
          }
          if (changes.status && changes.status !== task.status &&
              !STATUS_TRANSITIONS[task.status]?.has(changes.status)) {
            throw new HttpError(409, "task_status_conflict");
          }
          const assignments = [];
          const values = [];
          if (Object.hasOwn(changes, "title")) { assignments.push("title = ?"); values.push(changes.title); }
          if (Object.hasOwn(changes, "status")) { assignments.push("status = ?"); values.push(changes.status); }
          assignments.push("version = version + 1");
          values.push(proposal.task_id, projectId, proposal.expected_version);
          const result = db.prepare("UPDATE tasks SET " + assignments.join(", ") + " WHERE id = ? AND project_id = ? AND version = ?")
            .run(...values);
          if (result.changes !== 1) throw new HttpError(409, "task_version_conflict");
        }
      }

      const decision = input.decision === "approve" ? "approved" : "rejected";
      const now = new Date().toISOString();
      db.prepare("INSERT INTO proposal_decisions (id, proposal_id, proposal_action_sha256, reviewer_principal_id, decision, rationale, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(randomUUID(), proposal.id, proposal.action_sha256, principal.principalId, decision, rationale, now);
      db.prepare("UPDATE task_proposals SET status = ? WHERE id = ? AND status = 'pending'").run(decision, proposal.id);
      recordActivity(db, {
        actorPrincipalId: principal.principalId,
        action: "human.task_proposal.decision",
        targetType: "task_proposal",
        targetId: proposal.id,
        outcome: decision,
        metadata: { projectId, operation: proposal.operation, taskId: appliedTaskId },
      });
      db.exec("COMMIT");
      return sendJson(response, 200, {
        proposalId: proposal.id,
        status: decision,
        taskId: input.decision === "approve" ? appliedTaskId : undefined,
      });
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } catch (error) {
    request.resume();
    const status = error instanceof HttpError ? error.status : 500;
    const code = error instanceof HttpError ? error.code : "proposal_decision_failed";
    try {
      db.exec("BEGIN IMMEDIATE");
      recordActivity(db, {
        actorPrincipalId: principal.principalId,
        action: "human.task_proposal.decision",
        targetType: "task_proposal",
        targetId: proposalId,
        outcome: "denied",
        metadata: { projectId, reason: code },
      });
      db.exec("COMMIT");
    } catch {
      try { db.exec("ROLLBACK"); } catch {}
    }
    return sendJson(response, status, { error: code });
  }
}

function projectAgentGrant(db, principalId, projectId, agentId) {
  const reviewerGrant = db.prepare("SELECT 1 FROM human_project_grants WHERE principal_id = ? AND project_id = ? AND capability = ?")
    .get(principalId, projectId, REVIEW_CAPABILITY);
  if (!reviewerGrant) throw new HttpError(403, "project_scope_denied");
  const chatGrant = db.prepare("SELECT 1 FROM human_project_grants WHERE principal_id = ? AND project_id = ? AND capability = ?")
    .get(principalId, projectId, CHAT_CAPABILITY);
  if (!chatGrant) throw new HttpError(403, "agent_chat_scope_denied");
  const agent = db.prepare("SELECT c.agent_id AS agentId, p.display_name AS displayName FROM agent_credentials AS c INNER JOIN principals AS p ON p.id = c.principal_id INNER JOIN agent_project_grants AS g ON g.agent_id = c.agent_id WHERE c.enabled = 1 AND c.agent_id = ? AND g.project_id = ? LIMIT 1")
    .get(agentId, projectId);
  if (!agent) throw new HttpError(403, "agent_project_scope_denied");
  return agent;
}

function chatSessionKey(principalId, projectId, agentId) {
  const digest = createHash("sha256").update([principalId, projectId, agentId].join("|"), "utf8").digest("hex").slice(0, 40);
  return `agent:${agentId}:clawclip:${digest}`;
}

function extractAgentReply(payload) {
  if (!payload || typeof payload !== "object") return "";
  const result = payload.result && typeof payload.result === "object" ? payload.result : payload;
  const candidates = Array.isArray(result.payloads) ? result.payloads :
    Array.isArray(payload.payloads) ? payload.payloads : [];
  const texts = candidates.map((item) => item && typeof item.text === "string" ? item.text : "").filter(Boolean);
  const direct = typeof result.text === "string" ? result.text :
    typeof result.reply === "string" ? result.reply :
    typeof payload.summary === "string" ? payload.summary : "";
  const reply = (texts.join("\n\n") || direct).trim();
  if (!reply || Buffer.byteLength(reply, "utf8") > MAX_CHAT_RESPONSE_BYTES) {
    throw new HttpError(502, "agent_response_invalid");
  }
  return reply;
}

function runOpenClawTurn(agentId, sessionKey, prompt) {
  const cliEntrypoint = process.env.CLAWCLIP_OPENCLAW_CLI || "openclaw.mjs";
  return new Promise((resolveTurn, rejectTurn) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const child = spawn(process.execPath, [cliEntrypoint, "agent", "--agent", agentId, "--session-key", sessionKey, "--message-file", "-", "--json", "--timeout", "110"], {
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("CLAWCLIP_"))),
    });
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) rejectTurn(error);
      else resolveTurn(value);
    };
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      finish(new HttpError(504, "agent_timeout"));
    }, MAX_CHAT_TURN_MS);
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      if (Buffer.byteLength(stdout, "utf8") > 1024 * 1024) {
        child.kill("SIGTERM");
        finish(new HttpError(502, "agent_output_too_large"));
      }
    });
    child.stderr.on("data", (chunk) => {
      if (Buffer.byteLength(stderr, "utf8") < 8192) stderr += chunk.toString("utf8").slice(0, 8192);
    });
    child.on("error", () => finish(new HttpError(503, "agent_runtime_unavailable")));
    child.on("close", (code) => {
      if (settled) return;
      if (code !== 0) return finish(new HttpError(502, "agent_turn_failed"));
      try {
        const parsed = JSON.parse(stdout.trim());
        if (parsed.status && parsed.status !== "ok") throw new HttpError(502, "agent_turn_failed");
        finish(null, extractAgentReply(parsed));
      } catch (error) {
        finish(error instanceof HttpError ? error : new HttpError(502, "agent_response_invalid"));
      }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(prompt, "utf8");
  });
}

async function listReviewerChat(response, db, principalId, url) {
  const projectId = url.searchParams.get("projectId");
  const agentId = url.searchParams.get("agentId");
  if (!isSafeId(projectId) || !isSafeId(agentId)) throw new HttpError(400, "chat_target_required");
  projectAgentGrant(db, principalId, projectId, agentId);
  const items = db.prepare("SELECT id, role, content, created_at AS createdAt FROM reviewer_chat_messages WHERE principal_id = ? AND project_id = ? AND agent_id = ? ORDER BY created_at DESC, id DESC LIMIT 100")
    .all(principalId, projectId, agentId).reverse();
  return sendJson(response, 200, { items });
}

async function sendReviewerChat(request, response, db, reviewer) {
  const input = await readJsonBody(request);
  if (Object.keys(input).some((key) => !["projectId", "agentId", "prompt"].includes(key)) ||
      !isSafeId(input.projectId) || !isSafeId(input.agentId) || typeof input.prompt !== "string" ||
      input.prompt.trim().length === 0 || Buffer.byteLength(input.prompt, "utf8") > MAX_CHAT_PROMPT_BYTES) {
    throw new HttpError(400, "invalid_chat_message");
  }
  const agent = projectAgentGrant(db, reviewer.principalId, input.projectId, input.agentId);
  const userMessage = input.prompt.trim();
  const sessionKey = chatSessionKey(reviewer.principalId, input.projectId, input.agentId);
  if (activeChatSessions.has(sessionKey)) throw new HttpError(409, "chat_turn_in_progress");
  activeChatSessions.add(sessionKey);
  const now = new Date().toISOString();
  const userMessageId = randomUUID();
  db.prepare("INSERT INTO reviewer_chat_messages(id, principal_id, project_id, agent_id, role, content, created_at) VALUES (?, ?, ?, ?, 'user', ?, ?)")
    .run(userMessageId, reviewer.principalId, input.projectId, input.agentId, userMessage, now);
  let reply;
  try {
    const project = db.prepare("SELECT organization_name AS organizationName, name FROM projects WHERE id = ?").get(input.projectId);
    const contextualPrompt = `ClawClip-Projekt: ${project.organizationName} / ${project.name} (ID ${input.projectId}). Du chattest direkt mit einem berechtigten Reviewer. Beachte deine normalen OpenClaw-Berechtigungen. Wenn der Reviewer eine neue ClawClip-Aufgabe beauftragt, darfst du sie ausschließlich als reviewpflichtigen Vorschlag für dieses Projekt einreichen; ändere keine Tasks direkt.\n\nNachricht:\n${userMessage}`;
    reply = await runOpenClawTurn(input.agentId, sessionKey, contextualPrompt);
  } catch (error) {
    activeChatSessions.delete(sessionKey);
    recordActivity(db, {
      actorPrincipalId: reviewer.principalId,
      action: "human.agent_chat.send",
      targetType: "agent",
      targetId: input.agentId,
      outcome: "failed",
      metadata: { projectId: input.projectId, reason: error instanceof HttpError ? error.code : "agent_turn_failed" },
    });
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, "agent_turn_failed");
  }
  activeChatSessions.delete(sessionKey);
  const assistantMessageId = randomUUID();
  db.prepare("INSERT INTO reviewer_chat_messages(id, principal_id, project_id, agent_id, role, content, created_at) VALUES (?, ?, ?, ?, 'assistant', ?, ?)")
    .run(assistantMessageId, reviewer.principalId, input.projectId, input.agentId, reply, new Date().toISOString());
  db.prepare("DELETE FROM reviewer_chat_messages WHERE id IN (SELECT id FROM reviewer_chat_messages WHERE principal_id = ? AND project_id = ? AND agent_id = ? ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET 100)")
    .run(reviewer.principalId, input.projectId, input.agentId);
  recordActivity(db, {
    actorPrincipalId: reviewer.principalId,
    action: "human.agent_chat.send",
    targetType: "agent",
    targetId: input.agentId,
    outcome: "completed",
    metadata: { projectId: input.projectId },
  });
  return sendJson(response, 200, {
    userMessage: { id: userMessageId, role: "user", content: userMessage, createdAt: now },
    assistantMessage: { id: assistantMessageId, role: "assistant", content: reply, createdAt: new Date().toISOString() },
  });
}

function createHandler(db) {
  const listTasks = db.prepare("SELECT tasks.id, tasks.title, tasks.status, tasks.project_id AS projectId, tasks.version, projects.name AS projectName FROM tasks INNER JOIN projects ON projects.id = tasks.project_id WHERE tasks.assignee_agent_id = ? ORDER BY tasks.created_at DESC, tasks.id ASC LIMIT ?");

  return async (request, response) => {
    if (request.method === "GET" && request.url === "/healthz") {
      return sendJson(response, 200, { status: "ok" });
    }

    let url;
    try {
      url = new URL(request.url ?? "/", "http://127.0.0.1");
    } catch {
      return sendJson(response, 400, { error: "invalid_request" });
    }

    if (request.method === "GET") {
      const reviewAsset = REVIEW_ASSETS.get(url.pathname === "/" ? "/review" : url.pathname);
      if (reviewAsset) return sendReviewAsset(response, reviewAsset);
    }

    const isTaskList = request.method === "GET" && url.pathname === "/api/v1/agent/tasks";
    const isTaskProposal = request.method === "POST" && url.pathname === "/api/v1/agent/task-proposals";
    const isReviewerSessionStart = request.method === "POST" && url.pathname === "/api/v1/human/session";
    const isReviewerSessionEnd = request.method === "DELETE" && url.pathname === "/api/v1/human/session";
    const isReviewerProjectList = request.method === "GET" && url.pathname === "/api/v1/human/projects";
    const isReviewerProposalList = request.method === "GET" && url.pathname === "/api/v1/human/task-proposals";
    const isReviewerAgentList = request.method === "GET" && url.pathname === "/api/v1/human/agents";
    const isReviewerChatList = request.method === "GET" && url.pathname === "/api/v1/human/chat";
    const isReviewerChatSend = request.method === "POST" && url.pathname === "/api/v1/human/chat";
    const isOrganizationList = request.method === "GET" && url.pathname === "/api/v1/human/organizations";
    const isOrganizationCreate = request.method === "POST" && url.pathname === "/api/v1/human/organizations";
    const organizationRoleAssignMatch = request.method === "POST"
      ? /^\/api\/v1\/human\/organizations\/([a-zA-Z0-9._:-]{1,128})\/roles$/.exec(url.pathname)
      : null;
    const decisionMatch = request.method === "POST"
      ? /^\/api\/v1\/human\/task-proposals\/([a-zA-Z0-9._:-]{1,128})\/decision$/.exec(url.pathname)
      : null;
    if (!isTaskList && !isTaskProposal && !isReviewerSessionStart && !isReviewerSessionEnd && !isReviewerProjectList &&
        !isReviewerProposalList && !isReviewerAgentList && !isReviewerChatList && !isReviewerChatSend && !isOrganizationList && !isOrganizationCreate && !organizationRoleAssignMatch && !decisionMatch) {
      return sendJson(response, 404, { error: "not_found" });
    }

    if (isReviewerSessionStart) return startReviewerSession(request, response, db);
    if (isReviewerSessionEnd) return endReviewerSession(request, response);
    if (isReviewerProjectList || isReviewerProposalList || isReviewerAgentList || isReviewerChatList || isReviewerChatSend || isOrganizationList || isOrganizationCreate || organizationRoleAssignMatch || decisionMatch) {
      const reviewer = requireReviewerSession(request, response, Boolean(decisionMatch) || isReviewerChatSend || isOrganizationCreate || Boolean(organizationRoleAssignMatch));
      if (!reviewer) return;
      if (isOrganizationList) return listOrganizations(response, db, reviewer);
      if (isOrganizationCreate) return createOrganization(request, response, db, reviewer);
      if (organizationRoleAssignMatch) return assignOrganizationRole(request, response, db, reviewer, organizationRoleAssignMatch[1]);
      if (isReviewerProjectList) {
        const projects = db.prepare("SELECT p.id, p.organization_id AS organizationId, p.organization_name AS organizationName, p.name, COUNT(DISTINCT tp.id) AS pendingCount, (SELECT GROUP_CONCAT(grant.capability) FROM human_project_grants AS grant WHERE grant.principal_id = ? AND grant.project_id = p.id) AS capabilities FROM projects AS p LEFT JOIN task_proposals AS tp ON tp.project_id = p.id AND tp.status = 'pending' WHERE EXISTS (SELECT 1 FROM human_project_grants AS review_grant WHERE review_grant.principal_id = ? AND review_grant.project_id = p.id AND review_grant.capability = ?) GROUP BY p.id, p.organization_id, p.organization_name, p.name ORDER BY p.organization_name COLLATE NOCASE, p.name COLLATE NOCASE, p.id")
          .all(reviewer.principalId, reviewer.principalId, REVIEW_CAPABILITY);
        return sendJson(response, 200, { items: projects.map((project) => ({ ...project, capabilities: project.capabilities.split(",").sort() })) });
      }
      if (isReviewerProposalList) return listTaskProposals(response, db, reviewer, url);
      if (isReviewerChatList || isReviewerChatSend) {
        try {
          if (isReviewerChatList) return await listReviewerChat(response, db, reviewer.principalId, url);
          return await sendReviewerChat(request, response, db, reviewer);
        } catch (error) {
          const status = error instanceof HttpError ? error.status : 500;
          const code = error instanceof HttpError ? error.code : "chat_request_failed";
          return sendJson(response, status, { error: code });
        }
      }
      if (isReviewerAgentList) {
        const projectId = url.searchParams.get("projectId");
        if (!isSafeId(projectId)) return sendJson(response, 400, { error: "project_required" });
        const grant = db.prepare("SELECT 1 FROM human_project_grants WHERE principal_id = ? AND project_id = ? AND capability = ?")
          .get(reviewer.principalId, projectId, REVIEW_CAPABILITY);
        if (!grant) return sendJson(response, 403, { error: "project_scope_denied" });
        const agents = db.prepare("SELECT c.agent_id AS agentId, p.display_name AS displayName, GROUP_CONCAT(g.capability, ',') AS capabilities FROM agent_credentials AS c INNER JOIN principals AS p ON p.id = c.principal_id INNER JOIN agent_project_grants AS g ON g.agent_id = c.agent_id WHERE c.enabled = 1 AND g.project_id = ? GROUP BY c.agent_id, p.display_name ORDER BY p.display_name COLLATE NOCASE, c.agent_id")
          .all(projectId);
        const chatGrant = db.prepare("SELECT 1 FROM human_project_grants WHERE principal_id = ? AND project_id = ? AND capability = ?")
          .get(reviewer.principalId, projectId, CHAT_CAPABILITY);
        return sendJson(response, 200, { items: agents.map((agent) => ({ ...agent, capabilities: agent.capabilities.split(",").sort(), canChat: Boolean(chatGrant) })) });
      }
      return decideTaskProposal(request, response, db, reviewer, decisionMatch[1]);
    }

    const principal = authenticate(request, db);
    if (!principal) return sendJson(response, 401, { error: "unauthorized" });
    if (isTaskProposal) return submitTaskProposal(request, response, db, principal);

    const assignee = url.searchParams.get("assignee");
    if (assignee !== principal.agentId) return sendJson(response, 403, { error: "assignee_mismatch" });

    const rawLimit = url.searchParams.get("limit") ?? String(MAX_LIMIT);
    if (!/^[1-9][0-9]{0,2}$/.test(rawLimit)) return sendJson(response, 400, { error: "invalid_limit" });
    const limit = Math.min(Number(rawLimit), MAX_LIMIT);
    const items = listTasks.all(principal.agentId, limit).map((row) => ({
      id: row.id,
      title: row.title,
      status: row.status,
      projectId: row.projectId,
      version: row.version,
      projectName: row.projectName,
    }));
    return sendJson(response, 200, { items });
  };
}

const port = Number(process.env.CLAWCLIP_PORT ?? DEFAULT_PORT);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("CLAWCLIP_PORT must be an integer between 1 and 65535.");
}

const credentialsRaw = process.env.CLAWCLIP_AGENT_CREDENTIALS_FILE
  ? readFileSync(process.env.CLAWCLIP_AGENT_CREDENTIALS_FILE, "utf8")
  : process.env.CLAWCLIP_AGENT_CREDENTIALS;
const credentials = parseCredentials(credentialsRaw);
const reviewerCredentialsRaw = process.env.CLAWCLIP_REVIEWER_CREDENTIALS_FILE
  ? readFileSync(process.env.CLAWCLIP_REVIEWER_CREDENTIALS_FILE, "utf8")
  : process.env.CLAWCLIP_REVIEWER_CREDENTIALS;
const reviewerCredentials = parseReviewerCredentials(reviewerCredentialsRaw);
const agentTokenHashes = new Set(credentials.map((credential) => credential.tokenHash.toString("hex")));
if (reviewerCredentials.some((credential) => agentTokenHashes.has(credential.tokenHash.toString("hex")))) {
  throw new Error("Agent and reviewer credentials must use distinct tokens.");
}
const projectCatalogRaw = process.env.CLAWCLIP_PROJECTS_FILE
  ? readFileSync(process.env.CLAWCLIP_PROJECTS_FILE, "utf8")
  : process.env.CLAWCLIP_PROJECTS;
const projectCatalog = parseProjectCatalog(projectCatalogRaw);
const databasePath = getDatabasePath();
const db = openDatabase(databasePath, credentials, reviewerCredentials, projectCatalog);
const handler = createHandler(db);
const server = createServer((request, response) => {
  void handler(request, response);
});

server.listen(port, "127.0.0.1", () => {
  console.log("ClawClip Core listening on http://127.0.0.1:" + port);
  console.log("Database: " + databasePath);
});

function close() {
  server.close(() => {
    db.close();
    process.exit(0);
  });
}
process.on("SIGINT", close);
process.on("SIGTERM", close);
