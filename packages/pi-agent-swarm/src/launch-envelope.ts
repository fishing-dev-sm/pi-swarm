import { type ContextRecyclingLaunch, normalizeContextRecyclingPolicy } from "./context-recycling.js";
import type { WorkerRole } from "./profiles.js";

type SwarmThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export const SWARM_LAUNCH_ENV_KEYS = [
  "PI_SWARM_INVITE",
  "PI_SWARM_PARENT_SESSION_ID",
  "PI_SWARM_LAUNCH_ID",
  "PI_SWARM_KICKOFF_CAPABILITY",
  "PI_SWARM_CHILD_NAME",
  "PI_SWARM_COLOR",
  "PI_SWARM_ACCEPT_REQUESTS",
  "PI_SWARM_MODEL_PROVIDER",
  "PI_SWARM_MODEL_ID",
  "PI_SWARM_THINKING",
  "PI_SWARM_CONTEXT_RECYCLING",
  "PI_SWARM_ROLE",
  "PI_SWARM_PROFILE",
  "PI_SWARM_RUNTIME",
  "PI_SWARM_RUNTIME_MODEL",
  "PI_SWARM_READABLE_DIRS",
] as const;

export interface SwarmLaunchEnvelope {
  invite: string;
  parentSessionId: string;
  launchId: string;
  kickoffCapability: string;
  childName?: string;
  childColor?: string;
  acceptsRequests: boolean;
  contextRecycling?: ContextRecyclingLaunch;
  model?: { provider: string; id: string; thinkingLevel?: SwarmThinkingLevel };
  role?: WorkerRole;
  profile?: string;
  runtime?: "pi" | "agy";
  runtimeModel?: string;
  readableDirs?: string[];
}

const THINKING_LEVELS = new Set<SwarmThinkingLevel>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const VALID_ROLES = new Set<WorkerRole>(["implementer", "researcher", "reviewer"]);
const VALID_RUNTIMES = new Set<"pi" | "agy">(["pi", "agy"]);
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/u;

export function consumeLaunchEnvelope(environment: NodeJS.ProcessEnv = process.env): SwarmLaunchEnvelope | undefined {
  const values = Object.fromEntries(SWARM_LAUNCH_ENV_KEYS.map((key) => [key, environment[key]]));
  for (const key of SWARM_LAUNCH_ENV_KEYS) delete environment[key];
  if (values.PI_SWARM_INVITE === undefined) {
    if (Object.values(values).some((value) => value !== undefined)) {
      throw new Error("Pi Agent Swarm launch envelope is incomplete");
    }
    return undefined;
  }
  const invite = bounded(values.PI_SWARM_INVITE, "invite", 256);
  const parentSessionId = safeId(values.PI_SWARM_PARENT_SESSION_ID, "parent session id");
  const launchId = safeId(values.PI_SWARM_LAUNCH_ID, "launch id");
  const kickoffCapability = safeId(values.PI_SWARM_KICKOFF_CAPABILITY, "kickoff capability");
  const childName = optionalBounded(values.PI_SWARM_CHILD_NAME, "child name", 200);
  const childColor = optionalHexColor(values.PI_SWARM_COLOR);
  const acceptsRequests = parseBoolean(values.PI_SWARM_ACCEPT_REQUESTS);
  const contextRecycling = parseContextRecycling(values.PI_SWARM_CONTEXT_RECYCLING);
  const provider = optionalBounded(values.PI_SWARM_MODEL_PROVIDER, "model provider", 200);
  const id = optionalBounded(values.PI_SWARM_MODEL_ID, "model id", 500);
  if ((provider === undefined) !== (id === undefined)) {
    throw new Error("Pi Agent Swarm launch model identity is incomplete");
  }
  const thinking = values.PI_SWARM_THINKING;
  if (thinking !== undefined && (!provider || !id)) {
    throw new Error("Pi Agent Swarm launch model identity is incomplete");
  }
  if (thinking !== undefined && !THINKING_LEVELS.has(thinking as SwarmThinkingLevel)) {
    throw new Error("Pi Agent Swarm launch thinking level is invalid");
  }
  const role = parseRole(values.PI_SWARM_ROLE);
  const profile = optionalBounded(values.PI_SWARM_PROFILE, "profile", 64);
  const runtime = parseRuntime(values.PI_SWARM_RUNTIME);
  const runtimeModel = optionalBounded(values.PI_SWARM_RUNTIME_MODEL, "runtime model", 200);
  if (runtime === "agy" && !runtimeModel) {
    throw new Error("Pi Agent Swarm launch runtime model is required for agy runtime");
  }
  const readableDirs = parseReadableDirs(values.PI_SWARM_READABLE_DIRS);
  return {
    invite,
    parentSessionId,
    launchId,
    kickoffCapability,
    ...(childName ? { childName } : {}),
    ...(childColor ? { childColor } : {}),
    acceptsRequests,
    ...(contextRecycling ? { contextRecycling } : {}),
    ...(provider && id
      ? {
          model: {
            provider,
            id,
            ...(thinking ? { thinkingLevel: thinking as SwarmThinkingLevel } : {}),
          },
        }
      : {}),
    ...(role ? { role } : {}),
    ...(profile ? { profile } : {}),
    ...(runtime ? { runtime } : {}),
    ...(runtimeModel ? { runtimeModel } : {}),
    ...(readableDirs ? { readableDirs } : {}),
  };
}

export function launchEnvelopeEnvironment(envelope: SwarmLaunchEnvelope): Record<string, string> {
  return {
    PI_SWARM_INVITE: envelope.invite,
    PI_SWARM_PARENT_SESSION_ID: envelope.parentSessionId,
    PI_SWARM_LAUNCH_ID: envelope.launchId,
    PI_SWARM_KICKOFF_CAPABILITY: envelope.kickoffCapability,
    PI_SWARM_ACCEPT_REQUESTS: envelope.acceptsRequests ? "1" : "0",
    ...(envelope.contextRecycling ? { PI_SWARM_CONTEXT_RECYCLING: JSON.stringify(envelope.contextRecycling) } : {}),
    ...(envelope.childName ? { PI_SWARM_CHILD_NAME: envelope.childName } : {}),
    ...(envelope.childColor ? { PI_SWARM_COLOR: envelope.childColor } : {}),
    ...(envelope.model
      ? {
          PI_SWARM_MODEL_PROVIDER: envelope.model.provider,
          PI_SWARM_MODEL_ID: envelope.model.id,
          ...(envelope.model.thinkingLevel ? { PI_SWARM_THINKING: envelope.model.thinkingLevel } : {}),
        }
      : {}),
    ...(envelope.role ? { PI_SWARM_ROLE: envelope.role } : {}),
    ...(envelope.profile ? { PI_SWARM_PROFILE: envelope.profile } : {}),
    ...(envelope.runtime ? { PI_SWARM_RUNTIME: envelope.runtime } : {}),
    ...(envelope.runtimeModel ? { PI_SWARM_RUNTIME_MODEL: envelope.runtimeModel } : {}),
    ...(envelope.readableDirs?.length ? { PI_SWARM_READABLE_DIRS: JSON.stringify(envelope.readableDirs) } : {}),
  };
}

function parseContextRecycling(value: string | undefined): ContextRecyclingLaunch | undefined {
  if (value === undefined) return undefined;
  const boundedValue = bounded(value, "context recycling policy", 4096);
  let parsed: unknown;
  try {
    parsed = JSON.parse(boundedValue);
  } catch {
    throw new Error("Pi Agent Swarm launch context recycling policy is invalid");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Pi Agent Swarm launch context recycling policy is invalid");
  }
  const candidate = parsed as Record<string, unknown>;
  const allowed = ["lineageId", "generation", "replacementCount", "policy", "handoffPath"];
  if (Object.keys(candidate).some((key) => !allowed.includes(key))) {
    throw new Error("Pi Agent Swarm launch context recycling policy is invalid");
  }
  const lineageId = safeId(candidate.lineageId as string | undefined, "lineage id");
  if (!Number.isInteger(candidate.generation) || (candidate.generation as number) < 1) {
    throw new Error("Pi Agent Swarm launch context recycling generation is invalid");
  }
  if (!Number.isInteger(candidate.replacementCount) || (candidate.replacementCount as number) < 0) {
    throw new Error("Pi Agent Swarm launch context recycling replacement count is invalid");
  }
  const handoffPath = optionalBounded(candidate.handoffPath as string | undefined, "context handoff path", 4096);
  if ((candidate.generation === 1) !== (handoffPath === undefined)) {
    throw new Error("Pi Agent Swarm launch context handoff path is inconsistent");
  }
  const policy = normalizeContextRecyclingPolicy(candidate.policy);
  if (
    candidate.generation !== (candidate.replacementCount as number) + 1 ||
    (candidate.replacementCount as number) > policy.maxReplacements
  ) {
    throw new Error("Pi Agent Swarm launch context recycling generation is inconsistent");
  }
  return {
    lineageId,
    generation: candidate.generation as number,
    replacementCount: candidate.replacementCount as number,
    policy,
    ...(handoffPath ? { handoffPath } : {}),
  };
}

function parseBoolean(value: string | undefined): boolean {
  if (value === undefined || value === "0") return false;
  if (value === "1") return true;
  throw new Error("Pi Agent Swarm launch request policy is invalid");
}

function safeId(value: string | undefined, label: string): string {
  if (!value || !SAFE_ID.test(value)) throw new Error(`Pi Agent Swarm launch ${label} is invalid`);
  return value;
}

function bounded(value: string | undefined, label: string, maxBytes: number): string {
  if (!value || value.includes("\0") || Buffer.byteLength(value) > maxBytes) {
    throw new Error(`Pi Agent Swarm launch ${label} is invalid`);
  }
  return value;
}

function optionalBounded(value: string | undefined, label: string, maxBytes: number): string | undefined {
  return value === undefined ? undefined : bounded(value, label, maxBytes);
}

function parseRole(value: string | undefined): WorkerRole | undefined {
  if (value === undefined) return undefined;
  if (!VALID_ROLES.has(value as WorkerRole)) throw new Error("Pi Agent Swarm launch role is invalid");
  return value as WorkerRole;
}

function parseRuntime(value: string | undefined): "pi" | "agy" | undefined {
  if (value === undefined) return undefined;
  if (!VALID_RUNTIMES.has(value as "pi" | "agy")) throw new Error("Pi Agent Swarm launch runtime is invalid");
  return value as "pi" | "agy";
}

function parseReadableDirs(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const boundedValue = bounded(value, "readable dirs", 16_384);
  let parsed: unknown;
  try {
    parsed = JSON.parse(boundedValue);
  } catch {
    throw new Error("Pi Agent Swarm launch readable dirs is invalid");
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length > 32 ||
    parsed.some(
      (item) => typeof item !== "string" || item.length === 0 || item.includes("\0") || Buffer.byteLength(item) > 4_096,
    )
  ) {
    throw new Error("Pi Agent Swarm launch readable dirs is invalid");
  }
  return parsed as string[];
}

function optionalHexColor(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const lower = value.toLowerCase();
  if (!/^#[0-9a-f]{6}$/u.test(lower)) throw new Error("Pi Agent Swarm launch color is invalid");
  return lower;
}
