import { lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { WORKER_RECYCLING_DIRECTORY } from "./context-recycling.js";
import { errorMessage, isMissingError, isRecord } from "./internal-utils.js";
import { DEFAULT_ORG_VERSION } from "./ledger.js";
import type { SwarmRole } from "./profiles.js";
import type { SwarmReviewPolicy } from "./settings.js";

export type SemanticIntent = "assign" | "evidence" | "verdict" | "handoff" | "escalate";

export interface OrgRoleDefinition {
  id: string;
  role: SwarmRole;
  profile: string;
  maxChildren?: number;
  readableDirs?: string[];
  /** Optional hint only — Lead still chooses the exact concrete model dynamically. */
  defaultModelHint?: string;
}

export interface OrgEdgeDefinition {
  from: string;
  to: string;
  allowedIntents?: SemanticIntent[];
}

export interface SwarmOrgConfig {
  schemaVersion: 1;
  version: string;
  strictTaskId: boolean;
  reviewPolicy?: SwarmReviewPolicy;
  roles: Record<string, OrgRoleDefinition>;
  edges: OrgEdgeDefinition[];
}

export interface SemanticEnvelope {
  intent: SemanticIntent;
  task_id: string;
  budget_left?: Record<string, number | null>;
}

const VALID_ROLES = new Set<SwarmRole>(["lead", "implementer", "researcher", "reviewer"]);
const VALID_INTENTS = new Set<SemanticIntent>(["assign", "evidence", "verdict", "handoff", "escalate"]);
const FORBIDDEN_ROLE_KEYS = new Set(["cwd", "defaultCwd", "workingDirectory", "workdir"]);
const SAFE_ROLE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const SAFE_PROFILE_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const MAX_ORG_CACHE_ENTRIES = 64;

interface OrgLoadResult {
  config: SwarmOrgConfig;
  source: "project" | "built-in";
  path: string;
  warning?: string;
}

interface OrgCacheEntry {
  dev: number;
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  result: Readonly<OrgLoadResult>;
}

const orgConfigCache = new Map<string, OrgCacheEntry>();

export const DEFAULT_STAR_ORG: Readonly<SwarmOrgConfig> = Object.freeze<SwarmOrgConfig>({
  schemaVersion: 1,
  version: DEFAULT_ORG_VERSION,
  strictTaskId: false,
  roles: {
    lead: { id: "lead", role: "lead", profile: "default", maxChildren: 4 },
    implementer: { id: "implementer", role: "implementer", profile: "default" },
    researcher: { id: "researcher", role: "researcher", profile: "default" },
    reviewer: { id: "reviewer", role: "reviewer", profile: "default" },
  },
  edges: [],
});

export function orgConfigPathForProject(projectRoot: string): string {
  return join(resolve(projectRoot), WORKER_RECYCLING_DIRECTORY, "org.json");
}

export function validateOrgDocument(raw: unknown): SwarmOrgConfig {
  if (!isRecord(raw)) throw new Error("org.json must be a JSON object");
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== 1) {
    throw new Error(`Unsupported org.json schemaVersion: ${String(raw.schemaVersion)}`);
  }
  const version = typeof raw.version === "string" && raw.version.trim().length > 0 ? raw.version.trim() : "v1-custom";
  const strictTaskId = raw.strictTaskId === true;
  let reviewPolicy: SwarmReviewPolicy | undefined;
  if (raw.reviewPolicy !== undefined) {
    if (raw.reviewPolicy !== "off" && raw.reviewPolicy !== "suggest" && raw.reviewPolicy !== "required") {
      throw new Error(`org.json has invalid reviewPolicy "${String(raw.reviewPolicy)}"`);
    }
    reviewPolicy = raw.reviewPolicy;
  }
  if (!isRecord(raw.roles)) throw new Error("org.json requires a roles object");

  const roles: Record<string, OrgRoleDefinition> = {};
  for (const [roleKey, rawRole] of Object.entries(raw.roles)) {
    if (!SAFE_ROLE_KEY_RE.test(roleKey)) throw new Error(`org.json role key "${roleKey}" is invalid`);
    if (!isRecord(rawRole)) throw new Error(`org.json role "${roleKey}" must be an object`);
    for (const key of Object.keys(rawRole)) {
      if (FORBIDDEN_ROLE_KEYS.has(key)) {
        throw new Error(`org.json role "${roleKey}" forbids working-directory key "${key}"`);
      }
    }
    if (typeof rawRole.role !== "string" || !VALID_ROLES.has(rawRole.role as SwarmRole)) {
      throw new Error(`org.json role "${roleKey}" has invalid governance role "${String(rawRole.role)}"`);
    }
    const profile = rawRole.profile === undefined ? "default" : rawRole.profile;
    if (typeof profile !== "string" || !SAFE_PROFILE_RE.test(profile)) {
      throw new Error(`org.json role "${roleKey}" has invalid profile "${String(profile)}"`);
    }
    let maxChildren: number | undefined;
    if (rawRole.maxChildren !== undefined) {
      if (
        typeof rawRole.maxChildren !== "number" ||
        !Number.isInteger(rawRole.maxChildren) ||
        rawRole.maxChildren < 0 ||
        rawRole.maxChildren > 16
      ) {
        throw new Error(`org.json role "${roleKey}" maxChildren must be an integer from 0 to 16`);
      }
      maxChildren = rawRole.maxChildren;
    }
    let readableDirs: string[] | undefined;
    if (rawRole.readableDirs !== undefined) {
      if (
        !Array.isArray(rawRole.readableDirs) ||
        rawRole.readableDirs.some((item) => typeof item !== "string" || item.trim().length === 0 || item.includes("\0"))
      ) {
        throw new Error(`org.json role "${roleKey}" readableDirs must be an array of non-empty strings`);
      }
      readableDirs = rawRole.readableDirs as string[];
    }
    let defaultModelHint: string | undefined;
    if (rawRole.defaultModelHint !== undefined) {
      if (typeof rawRole.defaultModelHint !== "string" || rawRole.defaultModelHint.trim().length === 0) {
        throw new Error(`org.json role "${roleKey}" defaultModelHint must be a non-empty string`);
      }
      defaultModelHint = rawRole.defaultModelHint.trim();
    }
    roles[roleKey] = {
      id: roleKey,
      role: rawRole.role as SwarmRole,
      profile,
      ...(maxChildren !== undefined ? { maxChildren } : {}),
      ...(readableDirs ? { readableDirs } : {}),
      ...(defaultModelHint ? { defaultModelHint } : {}),
    };
  }

  const edges: OrgEdgeDefinition[] = [];
  if (raw.edges !== undefined) {
    if (!Array.isArray(raw.edges)) throw new Error("org.json edges must be an array");
    for (const rawEdge of raw.edges) {
      if (!isRecord(rawEdge)) throw new Error("org.json edge entry must be an object");
      if (
        typeof rawEdge.from !== "string" ||
        typeof rawEdge.to !== "string" ||
        !roles[rawEdge.from] ||
        !roles[rawEdge.to]
      ) {
        throw new Error(`org.json edge references unknown role (${String(rawEdge.from)} -> ${String(rawEdge.to)})`);
      }
      let allowedIntents: SemanticIntent[] | undefined;
      if (rawEdge.allowedIntents !== undefined) {
        if (
          !Array.isArray(rawEdge.allowedIntents) ||
          rawEdge.allowedIntents.some((i) => typeof i !== "string" || !VALID_INTENTS.has(i as SemanticIntent))
        ) {
          throw new Error("org.json edge allowedIntents contains an invalid intent");
        }
        allowedIntents = rawEdge.allowedIntents as SemanticIntent[];
      }
      edges.push({
        from: rawEdge.from,
        to: rawEdge.to,
        ...(allowedIntents ? { allowedIntents } : {}),
      });
    }
  }

  return {
    schemaVersion: 1,
    version,
    strictTaskId,
    ...(reviewPolicy ? { reviewPolicy } : {}),
    roles,
    edges,
  };
}

export function loadProjectOrgConfig(projectRoot: string): OrgLoadResult {
  const path = orgConfigPathForProject(projectRoot);
  let stats: ReturnType<typeof lstatSync>;
  try {
    stats = lstatSync(path);
  } catch (error) {
    orgConfigCache.delete(path);
    if (isMissingError(error)) return { config: DEFAULT_STAR_ORG, source: "built-in", path };
    return {
      config: DEFAULT_STAR_ORG,
      source: "built-in",
      path,
      warning: `Ignored invalid org.json (${path}): ${errorMessage(error)}`,
    };
  }

  const cached = orgConfigCache.get(path);
  if (
    cached &&
    cached.dev === stats.dev &&
    cached.ino === stats.ino &&
    cached.mtimeMs === stats.mtimeMs &&
    cached.ctimeMs === stats.ctimeMs &&
    cached.size === stats.size
  ) {
    return cached.result;
  }

  let result: OrgLoadResult;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    result = Object.freeze({ config: freezeOrgConfig(validateOrgDocument(parsed)), source: "project" as const, path });
  } catch (error) {
    result = Object.freeze({
      config: DEFAULT_STAR_ORG,
      source: "built-in" as const,
      path,
      warning: `Ignored invalid org.json (${path}): ${errorMessage(error)}`,
    });
  }

  if (orgConfigCache.size >= MAX_ORG_CACHE_ENTRIES) {
    const oldest = orgConfigCache.keys().next().value as string | undefined;
    if (oldest !== undefined) orgConfigCache.delete(oldest);
  }
  orgConfigCache.set(path, {
    dev: stats.dev,
    ino: stats.ino,
    mtimeMs: stats.mtimeMs,
    ctimeMs: stats.ctimeMs,
    size: stats.size,
    result,
  });
  return result;
}

/**
 * Three code-enforced governance laws for semantic envelopes (S7):
 * 1. `evidence` flows strictly upward (worker -> lead).
 * 2. `assign` flows strictly downward (lead -> worker).
 * 3. `verdict` flows strictly reviewer -> lead (never lead/implementer).
 * 4. When `strictTaskId` is enabled, messages without a non-empty `task_id` are rejected.
 */
export function validateSemanticEnvelopeRouting(params: {
  envelope?: Partial<SemanticEnvelope>;
  fromRole: SwarmRole;
  toRole: SwarmRole;
  strictTaskId: boolean;
}): void {
  const env = params.envelope;
  if (!env) {
    if (params.strictTaskId) {
      throw new Error("Semantic envelope with non-empty task_id is required when org.strictTaskId is enabled");
    }
    return;
  }
  if (!env.task_id || typeof env.task_id !== "string" || env.task_id.trim().length === 0) {
    throw new Error("Semantic envelope requires a non-empty task_id");
  }
  if (!env.intent || !VALID_INTENTS.has(env.intent)) {
    throw new Error(`Semantic envelope has invalid intent "${String(env.intent)}"`);
  }
  if (env.intent === "assign" && (params.fromRole !== "lead" || params.toRole === "lead")) {
    throw new Error(
      `Org governance violation: intent "assign" flows strictly downward (lead -> worker), got ${params.fromRole} -> ${params.toRole}`,
    );
  }
  if (env.intent === "evidence" && (params.fromRole === "lead" || params.toRole !== "lead")) {
    throw new Error(
      `Org governance violation: intent "evidence" flows strictly upward (worker -> lead), got ${params.fromRole} -> ${params.toRole}`,
    );
  }
  if (env.intent === "verdict" && (params.fromRole !== "reviewer" || params.toRole !== "lead")) {
    throw new Error(
      `Org governance violation: intent "verdict" is restricted strictly to reviewer -> lead, got ${params.fromRole} -> ${params.toRole}`,
    );
  }
}

function freezeOrgConfig(config: SwarmOrgConfig): SwarmOrgConfig {
  for (const role of Object.values(config.roles)) {
    if (role.readableDirs) Object.freeze(role.readableDirs);
    Object.freeze(role);
  }
  Object.freeze(config.roles);
  for (const edge of config.edges) {
    if (edge.allowedIntents) Object.freeze(edge.allowedIntents);
    Object.freeze(edge);
  }
  Object.freeze(config.edges);
  return Object.freeze(config);
}
