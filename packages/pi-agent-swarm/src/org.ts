import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { WORKER_RECYCLING_DIRECTORY } from "./context-recycling.js";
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
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("org.json must be a JSON object");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== undefined && obj.schemaVersion !== 1) {
    throw new Error(`Unsupported org.json schemaVersion: ${String(obj.schemaVersion)}`);
  }
  const version = typeof obj.version === "string" && obj.version.trim().length > 0 ? obj.version.trim() : "v1-custom";
  const strictTaskId = obj.strictTaskId === true;
  let reviewPolicy: SwarmReviewPolicy | undefined;
  if (obj.reviewPolicy !== undefined) {
    if (obj.reviewPolicy !== "off" && obj.reviewPolicy !== "suggest" && obj.reviewPolicy !== "required") {
      throw new Error(`org.json has invalid reviewPolicy "${String(obj.reviewPolicy)}"`);
    }
    reviewPolicy = obj.reviewPolicy;
  }

  if (!obj.roles || typeof obj.roles !== "object" || Array.isArray(obj.roles)) {
    throw new Error("org.json requires a roles object");
  }
  const roles: Record<string, OrgRoleDefinition> = {};
  for (const [roleKey, rawRole] of Object.entries(obj.roles as Record<string, unknown>)) {
    if (!SAFE_ROLE_KEY_RE.test(roleKey)) {
      throw new Error(`org.json role key "${roleKey}" is invalid`);
    }
    if (!rawRole || typeof rawRole !== "object" || Array.isArray(rawRole)) {
      throw new Error(`org.json role "${roleKey}" must be an object`);
    }
    const rec = rawRole as Record<string, unknown>;
    for (const key of Object.keys(rec)) {
      if (FORBIDDEN_ROLE_KEYS.has(key)) {
        throw new Error(`org.json role "${roleKey}" forbids working-directory key "${key}"`);
      }
    }
    if (typeof rec.role !== "string" || !VALID_ROLES.has(rec.role as SwarmRole)) {
      throw new Error(`org.json role "${roleKey}" has invalid governance role "${String(rec.role)}"`);
    }
    const profile = rec.profile === undefined ? "default" : rec.profile;
    if (typeof profile !== "string" || !SAFE_PROFILE_RE.test(profile)) {
      throw new Error(`org.json role "${roleKey}" has invalid profile "${String(profile)}"`);
    }
    let maxChildren: number | undefined;
    if (rec.maxChildren !== undefined) {
      if (
        typeof rec.maxChildren !== "number" ||
        !Number.isInteger(rec.maxChildren) ||
        rec.maxChildren < 0 ||
        rec.maxChildren > 16
      ) {
        throw new Error(`org.json role "${roleKey}" maxChildren must be an integer from 0 to 16`);
      }
      maxChildren = rec.maxChildren;
    }
    let readableDirs: string[] | undefined;
    if (rec.readableDirs !== undefined) {
      if (
        !Array.isArray(rec.readableDirs) ||
        rec.readableDirs.some((item) => typeof item !== "string" || item.trim().length === 0 || item.includes("\0"))
      ) {
        throw new Error(`org.json role "${roleKey}" readableDirs must be an array of non-empty strings`);
      }
      readableDirs = rec.readableDirs as string[];
    }
    let defaultModelHint: string | undefined;
    if (rec.defaultModelHint !== undefined) {
      if (typeof rec.defaultModelHint !== "string" || rec.defaultModelHint.trim().length === 0) {
        throw new Error(`org.json role "${roleKey}" defaultModelHint must be a non-empty string`);
      }
      defaultModelHint = rec.defaultModelHint.trim();
    }
    roles[roleKey] = {
      id: roleKey,
      role: rec.role as SwarmRole,
      profile,
      ...(maxChildren !== undefined ? { maxChildren } : {}),
      ...(readableDirs ? { readableDirs } : {}),
      ...(defaultModelHint ? { defaultModelHint } : {}),
    };
  }

  const edges: OrgEdgeDefinition[] = [];
  if (obj.edges !== undefined) {
    if (!Array.isArray(obj.edges)) throw new Error("org.json edges must be an array");
    for (const rawEdge of obj.edges) {
      if (!rawEdge || typeof rawEdge !== "object" || Array.isArray(rawEdge)) {
        throw new Error("org.json edge entry must be an object");
      }
      const edge = rawEdge as Record<string, unknown>;
      if (typeof edge.from !== "string" || typeof edge.to !== "string" || !roles[edge.from] || !roles[edge.to]) {
        throw new Error(`org.json edge references unknown role (${String(edge.from)} -> ${String(edge.to)})`);
      }
      let allowedIntents: SemanticIntent[] | undefined;
      if (edge.allowedIntents !== undefined) {
        if (
          !Array.isArray(edge.allowedIntents) ||
          edge.allowedIntents.some((i) => typeof i !== "string" || !VALID_INTENTS.has(i as SemanticIntent))
        ) {
          throw new Error("org.json edge allowedIntents contains an invalid intent");
        }
        allowedIntents = edge.allowedIntents as SemanticIntent[];
      }
      edges.push({
        from: edge.from,
        to: edge.to,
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

export function loadProjectOrgConfig(projectRoot: string): {
  config: SwarmOrgConfig;
  source: "project" | "built-in";
  path: string;
  warning?: string;
} {
  const path = orgConfigPathForProject(projectRoot);
  if (!existsSync(path)) {
    return { config: DEFAULT_STAR_ORG, source: "built-in", path };
  }
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return { config: validateOrgDocument(parsed), source: "project", path };
  } catch (error) {
    return {
      config: DEFAULT_STAR_ORG,
      source: "built-in",
      path,
      warning: `Ignored invalid org.json (${path}): ${error instanceof Error ? error.message : String(error)}`,
    };
  }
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
  if (env.intent === "assign") {
    if (params.fromRole !== "lead" || params.toRole === "lead") {
      throw new Error(
        `Org governance violation: intent "assign" flows strictly downward (lead -> worker), got ${params.fromRole} -> ${params.toRole}`,
      );
    }
  } else if (env.intent === "evidence") {
    if (params.fromRole === "lead" || params.toRole !== "lead") {
      throw new Error(
        `Org governance violation: intent "evidence" flows strictly upward (worker -> lead), got ${params.fromRole} -> ${params.toRole}`,
      );
    }
  } else if (env.intent === "verdict") {
    if (params.fromRole !== "reviewer" || params.toRole !== "lead") {
      throw new Error(
        `Org governance violation: intent "verdict" is restricted strictly to reviewer -> lead, got ${params.fromRole} -> ${params.toRole}`,
      );
    }
  }
}
