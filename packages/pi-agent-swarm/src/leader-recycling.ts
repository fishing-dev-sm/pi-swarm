import type { Dirent } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  atomicJson,
  atomicText,
  ensureStorageRoot,
  hasRequiredHandoffSections,
  isWithin,
  renderHandoffDocument,
  SAFE_LINEAGE_ID,
  SECRET_PATTERNS,
  validateHandoff,
  WORKER_RECYCLING_DIRECTORY,
  type WorkerHandoffContent,
  withLineageLock,
} from "./context-recycling.js";

export const LEADER_LINEAGES_DIRECTORY = join(WORKER_RECYCLING_DIRECTORY, "leader-lineages");
export const MAX_LEADER_REPLACEMENTS = 100;
export const MIN_BUDGET_OVERRIDE_REASON_CHARS = 10;
export const MAX_BUDGET_OVERRIDE_TEXT_BYTES = 1_024;
export const DEFAULT_LEADER_SOFT_CONTEXT_PERCENT = 50;
export const DEFAULT_LEADER_SOFT_CONTEXT_TOKENS = 100_000;
export const DEFAULT_LEADER_HIGH_WATER_PERCENT = 75;
export const LEADER_SOFT_TOKEN_WINDOW_CAP = 0.6;
export const LEADER_OLD_TOOL_OUTPUT_PERCENT = 50;
export const LEADER_OLD_TOOL_OUTPUT_TOKENS = 40_000;
export const LEADER_TURN_SIGNAL_COUNT = 25;
export const LEADER_TURN_SIGNAL_TOKENS = 35_000;
export const LEADER_COOLDOWN_TURNS = 5;
export const LEADER_COOLDOWN_TOKENS = 20_000;
export const LEADER_RECENT_TURNS_TO_EXCLUDE = 6;

/** Leader replacement budget: integer 0..MAX_LEADER_REPLACEMENTS, or `null` for unlimited (`Gn/∞`). */
export type LeaderMaxReplacements = number | null;
export type LeaderBudgetOverrideSource = "model" | "user_command";

export interface LeaderBudgetOverrideRecord {
  at: string;
  generation: number;
  source: LeaderBudgetOverrideSource;
  previousMaxReplacements: LeaderMaxReplacements;
  newMaxReplacements: LeaderMaxReplacements;
  unlimited: boolean;
  reason: string;
  userAuthorization?: string;
}

export interface LeaderBudgetOverrideInput {
  addGenerations?: number;
  maxGenerations?: number;
  maxReplacements?: number;
  unlimited?: boolean;
  userAuthorizedUnlimited?: boolean;
  userAuthorization?: string;
  reason: string;
}

export interface ResolvedLeaderBudgetOverride {
  newMaxReplacements: LeaderMaxReplacements;
  unlimited: boolean;
  reason: string;
  userAuthorization?: string;
}

export interface LeaderRecyclingPolicy {
  softContextPercent: number;
  softContextTokens: number;
  highWaterPercent: number;
  highWaterTokens?: number;
  maxReplacements: LeaderMaxReplacements;
}

export type LeaderRecyclingPolicyInput = Partial<LeaderRecyclingPolicy>;

export const DEFAULT_LEADER_RECYCLING_POLICY: Readonly<LeaderRecyclingPolicy> = Object.freeze({
  softContextPercent: DEFAULT_LEADER_SOFT_CONTEXT_PERCENT,
  softContextTokens: DEFAULT_LEADER_SOFT_CONTEXT_TOKENS,
  highWaterPercent: DEFAULT_LEADER_HIGH_WATER_PERCENT,
  maxReplacements: 3,
});

export interface LeaderContextUsage {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

export interface LeaderSessionAnalysis {
  status: "known" | "unknown";
  completedTurns: number;
  contextTokens: number | null;
  contextWindow: number | null;
  percent: number | null;
  oldToolOutputTokens: number;
  toolResultCountOver2KB: number;
  compactionCount: number;
}

export interface LeaderRecyclingSnapshot extends LeaderSessionAnalysis {
  replacementCount: number;
}

export interface LeaderRecyclingCooldown {
  turnsSinceReplacement: number;
  tokensSinceReplacement: number | null;
}

export interface LeaderRecyclingGate {
  armed: boolean;
  reason: string[];
  priority: "normal" | "high";
}

export type LeaderLineageState =
  | "active"
  | "handoff_pending"
  | "handoff_ready"
  | "replacing"
  | "paused"
  | "completed"
  | "failed";

export type LeaderHandoffContent = WorkerHandoffContent;

export type LeaderLineage = {
  schemaVersion: 1;
  lineageId: string;
  projectRoot: string;
  leaderSessionId: string;
  successorSessionId?: string;
  originalObjective: string;
  policy: LeaderRecyclingPolicy;
  currentGeneration: number;
  replacementCount: number;
  state: LeaderLineageState;
  currentHandoffPath?: string;
  nextAction?: string;
  contextUsage?: LeaderSessionAnalysis;
  /** Consecutive automatic replacement failures survive successor session creation. */
  autoFailures?: number;
  /** Persisted circuit state; manual handoffs do not clear it. */
  autoCircuitOpen?: boolean;
  /** Runtime budget expansion audit log (lineage-scoped; never mutates global defaults). */
  budgetOverrides?: LeaderBudgetOverrideRecord[];
  updatedAt: string;
} & Record<string, unknown>;

export interface LeaderLineagePaths {
  root: string;
  lineageDirectory: string;
  lineagePath: string;
  handoffPath: string;
}

const LEADER_LINEAGE_STATES = new Set<LeaderLineageState>([
  "active",
  "handoff_pending",
  "handoff_ready",
  "replacing",
  "paused",
  "completed",
  "failed",
]);

const LEADER_LINEAGE_TRANSITIONS: Record<LeaderLineageState, readonly LeaderLineageState[]> = {
  active: ["handoff_pending", "paused", "completed", "failed"],
  handoff_pending: ["active", "handoff_ready", "paused", "failed"],
  handoff_ready: ["replacing", "paused", "failed"],
  replacing: ["active", "failed"],
  paused: ["active", "completed", "failed"],
  completed: [],
  failed: ["active"],
};

export function isUnlimitedReplacements(maxReplacements: LeaderMaxReplacements): maxReplacements is null {
  return maxReplacements === null;
}

export function isReplacementBudgetExhausted(
  replacementCount: number,
  maxReplacements: LeaderMaxReplacements,
): boolean {
  return maxReplacements !== null && replacementCount >= maxReplacements;
}

export function mergeLeaderMaxReplacements(
  configured: LeaderMaxReplacements,
  lineageCap: LeaderMaxReplacements | undefined,
): LeaderMaxReplacements {
  if (lineageCap === undefined) return configured;
  if (configured === null || lineageCap === null) return null;
  return Math.max(configured, lineageCap);
}

export function resolveLeaderBudgetOverride(options: {
  input: LeaderBudgetOverrideInput;
  source: LeaderBudgetOverrideSource;
  currentGeneration: number;
  currentReplacementCount: number;
  currentMaxReplacements: LeaderMaxReplacements;
}): ResolvedLeaderBudgetOverride {
  const { input, source, currentGeneration, currentReplacementCount, currentMaxReplacements } = options;
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (source === "model" && reason.length < MIN_BUDGET_OVERRIDE_REASON_CHARS) {
    throw new Error(
      `Leader budget override requires a clear reason (at least ${MIN_BUDGET_OVERRIDE_REASON_CHARS} characters explaining why the chosen generation limit is reasonable).`,
    );
  }
  if (reason.length === 0) {
    throw new Error("Leader budget override requires a non-empty reason.");
  }
  if (Buffer.byteLength(reason, "utf8") > MAX_BUDGET_OVERRIDE_TEXT_BYTES) {
    throw new Error("Leader budget override reason is too long.");
  }
  assertNoSecrets(reason, "reason");

  const selectors = [
    input.unlimited === true ? "unlimited" : undefined,
    input.addGenerations !== undefined ? "addGenerations" : undefined,
    input.maxGenerations !== undefined ? "maxGenerations" : undefined,
    input.maxReplacements !== undefined ? "maxReplacements" : undefined,
  ].filter((item): item is string => item !== undefined);

  if (selectors.length !== 1) {
    throw new Error(
      "Leader budget override requires exactly one expansion target: addGenerations, maxGenerations, maxReplacements, or unlimited=true.",
    );
  }

  let userAuthorization: string | undefined;
  if (input.userAuthorization !== undefined) {
    if (typeof input.userAuthorization !== "string") {
      throw new Error("Leader budget override userAuthorization must be a string.");
    }
    const trimmed = input.userAuthorization.trim();
    if (trimmed.length > 0) {
      if (Buffer.byteLength(trimmed, "utf8") > MAX_BUDGET_OVERRIDE_TEXT_BYTES) {
        throw new Error("Leader budget override userAuthorization is too long.");
      }
      assertNoSecrets(trimmed, "userAuthorization");
      userAuthorization = trimmed;
    }
  }

  if (input.unlimited === true) {
    if (source === "model") {
      if (input.userAuthorizedUnlimited !== true) {
        throw new Error(
          "Refusing unlimited leader budget override: unlimited expansion is forbidden unless the user explicitly authorized unlimited iterations in their prompt. Choose a concrete finite maxGenerations/addGenerations and justify that number in reason.",
        );
      }
      if (!userAuthorization || userAuthorization.length < 4) {
        throw new Error(
          "Refusing unlimited leader budget override: userAuthorization must quote or cite the user's explicit unlimited authorization.",
        );
      }
    }
    return {
      newMaxReplacements: null,
      unlimited: true,
      reason,
      ...(userAuthorization ? { userAuthorization } : {}),
    };
  }

  if (currentMaxReplacements === null) {
    throw new Error("Leader replacement budget is already unlimited; cannot shrink it to a finite limit.");
  }

  const currentEffectiveGenerations = Math.max(currentGeneration, currentMaxReplacements + 1);
  let targetReplacements: number;
  if (input.addGenerations !== undefined) {
    if (
      typeof input.addGenerations !== "number" ||
      !Number.isInteger(input.addGenerations) ||
      input.addGenerations < 1
    ) {
      throw new Error("Leader budget override addGenerations must be a positive integer.");
    }
    targetReplacements = currentEffectiveGenerations - 1 + input.addGenerations;
  } else if (input.maxGenerations !== undefined) {
    if (
      typeof input.maxGenerations !== "number" ||
      !Number.isInteger(input.maxGenerations) ||
      input.maxGenerations < 2
    ) {
      throw new Error("Leader budget override maxGenerations must be an integer >= 2.");
    }
    targetReplacements = input.maxGenerations - 1;
  } else {
    if (
      typeof input.maxReplacements !== "number" ||
      !Number.isInteger(input.maxReplacements) ||
      input.maxReplacements < 1
    ) {
      throw new Error("Leader budget override maxReplacements must be a positive integer.");
    }
    targetReplacements = input.maxReplacements;
  }

  const minRequired = Math.max(currentMaxReplacements, currentReplacementCount) + 1;
  if (targetReplacements < minRequired) {
    throw new Error(
      `Leader budget override must be strictly greater than the current cap (minimum maxGenerations=${minRequired + 1}, maxReplacements=${minRequired}).`,
    );
  }
  if (targetReplacements > MAX_LEADER_REPLACEMENTS) {
    throw new Error(
      `Leader budget override maxReplacements cannot exceed ${MAX_LEADER_REPLACEMENTS} (maxGenerations=${MAX_LEADER_REPLACEMENTS + 1}).`,
    );
  }

  return {
    newMaxReplacements: targetReplacements,
    unlimited: false,
    reason,
    ...(userAuthorization ? { userAuthorization } : {}),
  };
}

export function normalizeLeaderRecyclingPolicy(input: unknown = {}): LeaderRecyclingPolicy {
  const value = record(input, "leader recycling policy");
  const allowed = ["softContextPercent", "softContextTokens", "highWaterPercent", "highWaterTokens", "maxReplacements"];
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown) throw new Error(`Pi Agent Swarm leader recycling policy has unknown field ${unknown}`);
  const softContextPercent = value.softContextPercent ?? DEFAULT_LEADER_SOFT_CONTEXT_PERCENT;
  const softContextTokens = value.softContextTokens ?? DEFAULT_LEADER_SOFT_CONTEXT_TOKENS;
  const highWaterPercent = value.highWaterPercent ?? DEFAULT_LEADER_HIGH_WATER_PERCENT;
  const highWaterTokens = value.highWaterTokens;
  const maxReplacements =
    value.maxReplacements === undefined ? DEFAULT_LEADER_RECYCLING_POLICY.maxReplacements : value.maxReplacements;
  for (const [key, percentage] of [
    ["softContextPercent", softContextPercent],
    ["highWaterPercent", highWaterPercent],
  ] as const) {
    if (typeof percentage !== "number" || !Number.isFinite(percentage) || percentage <= 0 || percentage > 100) {
      throw new Error(`Pi Agent Swarm leader recycling ${key} must be greater than 0 and at most 100`);
    }
  }
  if (typeof softContextTokens !== "number" || !Number.isFinite(softContextTokens) || softContextTokens <= 0) {
    throw new Error("Pi Agent Swarm leader recycling softContextTokens must be greater than 0");
  }
  if (
    highWaterTokens !== undefined &&
    (typeof highWaterTokens !== "number" || !Number.isFinite(highWaterTokens) || highWaterTokens <= 0)
  ) {
    throw new Error("Pi Agent Swarm leader recycling highWaterTokens must be greater than 0");
  }
  if (
    maxReplacements !== null &&
    (!Number.isInteger(maxReplacements) ||
      (maxReplacements as number) < 0 ||
      (maxReplacements as number) > MAX_LEADER_REPLACEMENTS)
  ) {
    throw new Error(
      `Pi Agent Swarm leader recycling replacements must be an integer from 0 to ${MAX_LEADER_REPLACEMENTS} or null`,
    );
  }
  return {
    softContextPercent: softContextPercent as number,
    softContextTokens,
    highWaterPercent: highWaterPercent as number,
    ...(highWaterTokens !== undefined ? { highWaterTokens } : {}),
    maxReplacements: maxReplacements as LeaderMaxReplacements,
  };
}

/** Inspect only entry metadata until context pressure can plausibly arm the leader gate. */
export function shouldAnalyzeLeaderBranch(
  branch: readonly unknown[],
  usage: LeaderContextUsage | undefined,
  policyInput: LeaderRecyclingPolicyInput = {},
): boolean {
  if (!finiteNonNegative(usage?.tokens) || !finitePositive(usage?.contextWindow)) return false;
  const tokens = usage.tokens;
  const window = usage.contextWindow;
  const policy = normalizeLeaderRecyclingPolicy(policyInput);
  const percent = (tokens / window) * 100;
  if (
    percent >= policy.softContextPercent ||
    percent >= policy.highWaterPercent ||
    tokens >= Math.min(policy.softContextTokens, window * LEADER_SOFT_TOKEN_WINDOW_CAP) ||
    (policy.highWaterTokens !== undefined && tokens >= Math.min(policy.highWaterTokens, window * 0.85))
  ) {
    return true;
  }
  let completedTurns = 0;
  for (const entry of branch) {
    const value = asRecord(entry);
    if (!value) continue;
    if (value.type === "compaction") return true;
    if (value.type !== "message") continue;
    const message = asRecord(value.message);
    if (
      message?.role === "assistant" &&
      (message.stopReason === "stop" || message.stopReason === "length" || message.stopReason === "toolUse")
    ) {
      completedTurns += 1;
    }
  }
  return (
    (completedTurns >= LEADER_TURN_SIGNAL_COUNT && tokens >= LEADER_TURN_SIGNAL_TOKENS) ||
    tokens >= LEADER_OLD_TOOL_OUTPUT_TOKENS
  );
}

/**
 * Analyze serializable session entries without importing Pi runtime objects.
 * A completed turn is an assistant `stop`, `length`, or `toolUse` response; aborted responses do not add a turn.
 * Old-output evidence starts after the latest compaction so summarized output is not counted as live context.
 */
export function analyzeSessionBranch(
  branch: readonly unknown[],
  usage: LeaderContextUsage | undefined,
): LeaderSessionAnalysis {
  const completedResponseIndices: number[] = [];
  let compactionCount = 0;
  let lastCompactionIndex = -1;

  for (const [index, entry] of branch.entries()) {
    const value = asRecord(entry);
    if (!value) continue;
    if (value.type === "compaction") {
      compactionCount += 1;
      lastCompactionIndex = index;
    }
    if (value.type !== "message") continue;
    const message = asRecord(value.message);
    if (
      message?.role === "assistant" &&
      (message.stopReason === "stop" || message.stopReason === "length" || message.stopReason === "toolUse")
    ) {
      completedResponseIndices.push(index);
    }
  }

  const completedTurns = completedResponseIndices.length;
  const recentResponseIndices = completedResponseIndices.filter((index) => index > lastCompactionIndex);
  const lastOldEntryIndex =
    recentResponseIndices.length > LEADER_RECENT_TURNS_TO_EXCLUDE
      ? recentResponseIndices[recentResponseIndices.length - LEADER_RECENT_TURNS_TO_EXCLUDE - 1]
      : lastCompactionIndex;
  let oldToolOutputTokens = 0;
  let toolResultCountOver2KB = 0;
  for (const [index, entry] of branch.entries()) {
    if (index <= lastCompactionIndex) continue;
    const message = asRecord(asRecord(entry)?.message);
    if (message?.role !== "toolResult") continue;
    // Measure payload bytes directly; JSON.stringify duplicated every large tool result.
    const bytes = toolResultContentBytes(message.content);
    if (bytes > 2_048) toolResultCountOver2KB += 1;
    if (index <= lastOldEntryIndex) {
      oldToolOutputTokens += Math.ceil(bytes / 4);
    }
  }

  const contextTokens = finiteNonNegative(usage?.tokens) ? usage.tokens : null;
  const contextWindow = finitePositive(usage?.contextWindow) ? usage.contextWindow : null;
  const known = contextTokens !== null && contextWindow !== null;
  return {
    status: known ? "known" : "unknown",
    completedTurns,
    contextTokens,
    contextWindow,
    percent: known ? (contextTokens / contextWindow) * 100 : null,
    oldToolOutputTokens,
    toolResultCountOver2KB,
    compactionCount,
  };
}

function toolResultContentBytes(content: unknown): number {
  if (typeof content === "string") return Buffer.byteLength(content, "utf8");
  if (!Array.isArray(content)) return 0;
  let bytes = 0;
  for (const item of content) {
    if (typeof item === "string") {
      bytes += Buffer.byteLength(item, "utf8");
      continue;
    }
    const value = asRecord(item);
    if (typeof value?.text === "string") bytes += Buffer.byteLength(value.text, "utf8");
    if (typeof value?.data === "string") bytes += Buffer.byteLength(value.data, "utf8");
  }
  return bytes;
}

export function evaluateLeaderRecyclingGate(
  snapshot: LeaderRecyclingSnapshot,
  policyInput: LeaderRecyclingPolicyInput = {},
  cooldown: LeaderRecyclingCooldown = {
    turnsSinceReplacement: Number.POSITIVE_INFINITY,
    tokensSinceReplacement: Number.POSITIVE_INFINITY,
  },
): LeaderRecyclingGate {
  const policy = normalizeLeaderRecyclingPolicy(policyInput);
  const known =
    snapshot.status === "known" &&
    snapshot.contextTokens !== null &&
    snapshot.contextWindow !== null &&
    snapshot.percent !== null
      ? {
          tokens: snapshot.contextTokens,
          window: snapshot.contextWindow,
          percent: snapshot.percent,
        }
      : undefined;
  const signals: string[] = [];
  if (known) {
    if (known.percent >= policy.softContextPercent) signals.push("soft_context_percent");
    const softTokenThreshold = Math.min(policy.softContextTokens, known.window * LEADER_SOFT_TOKEN_WINDOW_CAP);
    if (known.tokens >= softTokenThreshold) signals.push("soft_context_tokens");
    if (
      known.tokens > 0 &&
      snapshot.oldToolOutputTokens >= LEADER_OLD_TOOL_OUTPUT_TOKENS &&
      (snapshot.oldToolOutputTokens / known.tokens) * 100 > LEADER_OLD_TOOL_OUTPUT_PERCENT
    ) {
      signals.push("old_tool_output");
    }
    if (snapshot.completedTurns >= LEADER_TURN_SIGNAL_COUNT && known.tokens >= LEADER_TURN_SIGNAL_TOKENS) {
      signals.push("long_running_session");
    }
  }
  if (snapshot.compactionCount >= 1) signals.push("compaction_detected");

  const highWater =
    known !== undefined &&
    (known.percent >= policy.highWaterPercent ||
      (policy.highWaterTokens !== undefined && known.tokens >= Math.min(policy.highWaterTokens, known.window * 0.85)));
  const reason = [...signals];
  if (highWater) reason.push("high_water_context");
  if (known === undefined) reason.push("context_tokens_unknown");
  if (isReplacementBudgetExhausted(snapshot.replacementCount, policy.maxReplacements)) {
    reason.push("replacement_budget_exhausted");
  }
  const bypassCooldown = highWater || snapshot.compactionCount >= 1;
  if (!bypassCooldown && !(cooldown.turnsSinceReplacement >= LEADER_COOLDOWN_TURNS)) reason.push("cooldown_turns");
  if (
    !bypassCooldown &&
    (cooldown.tokensSinceReplacement === null || !(cooldown.tokensSinceReplacement >= LEADER_COOLDOWN_TOKENS))
  ) {
    reason.push("cooldown_tokens");
  }

  const hardSilence = reason.some((item) =>
    ["context_tokens_unknown", "replacement_budget_exhausted", "cooldown_turns", "cooldown_tokens"].includes(item),
  );
  if (reason.length === 0) reason.push("below_handoff_thresholds");
  return {
    armed: signals.length > 0 && !hardSilence,
    reason,
    priority: highWater ? "high" : "normal",
  };
}

/** Build evidence-only guidance. Exact percentages are deliberately omitted to avoid anchoring the leader's decision. */
export function buildLeaderHandoffAdvisory(evidence: {
  snapshot: LeaderRecyclingSnapshot;
  gate: LeaderRecyclingGate;
  inFlightWorkerCount: number;
  maxReplacements: LeaderMaxReplacements;
}): string {
  const { snapshot, gate } = evidence;
  const remaining =
    evidence.maxReplacements === null
      ? "unlimited"
      : String(Math.max(0, evidence.maxReplacements - snapshot.replacementCount));
  return [
    "[Pi Agent Swarm leader context handoff advisory]",
    `priority=${gate.priority}`,
    "This is decision evidence, not an instruction to replace the session.",
    `- Current context token range: ${tokenRange(snapshot.contextTokens)}.`,
    `- Old tool-output estimate: ${snapshot.oldToolOutputTokens.toLocaleString("en-US")} tokens.`,
    `- Tool results larger than 2KB: ${snapshot.toolResultCountOver2KB}.`,
    `- Completed turns: ${snapshot.completedTurns}; compactions: ${snapshot.compactionCount}.`,
    `- Signals: ${gate.reason.join(", ")}.`,
    `- In-flight workers: ${evidence.inFlightWorkerCount}.`,
    `- Remaining leader handoff budget: ${remaining}.`,
    "Handoff criteria: substantial work remains, the current session is at a stable boundary, and a concise handoff would preserve decisions and verification better than continuing to accumulate context.",
    "Do not interrupt a healthy turn, repeat completed work, or hand off merely because one signal is present.",
    "If no handoff is needed, answer normally and do not mention this advisory.",
  ].join("\n");
}

export function leaderLineagePaths(projectRoot: string, lineageId: string, generation: number): LeaderLineagePaths {
  if (!SAFE_LINEAGE_ID.test(lineageId)) throw new Error("Pi Agent Swarm leader lineage id is invalid");
  if (!Number.isInteger(generation) || generation < 1) {
    throw new Error("Pi Agent Swarm leader lineage generation is invalid");
  }
  const root = resolve(projectRoot);
  const storageRoot = resolve(root, WORKER_RECYCLING_DIRECTORY);
  if (!isWithin(root, storageRoot)) throw new Error("Pi Agent Swarm leader lineage storage escapes the project root");
  const lineageDirectory = join(storageRoot, "leader-lineages", lineageId);
  return {
    root: storageRoot,
    lineageDirectory,
    lineagePath: join(lineageDirectory, "lineage.json"),
    handoffPath: join(lineageDirectory, "generations", `${String(generation).padStart(4, "0")}-handoff.md`),
  };
}

export function canTransitionLeaderLineageState(from: LeaderLineageState, to: LeaderLineageState): boolean {
  return LEADER_LINEAGE_TRANSITIONS[from].includes(to);
}

export async function initializeLeaderLineage(options: {
  projectRoot: string;
  lineageId: string;
  leaderSessionId: string;
  originalObjective: string;
  policy: LeaderRecyclingPolicyInput;
}): Promise<LeaderLineage> {
  const paths = leaderLineagePaths(options.projectRoot, options.lineageId, 1);
  return withLineageLock(
    options.projectRoot,
    options.lineageId,
    async () => {
      const existing = await readLeaderLineageOptional(options.projectRoot, options.lineageId);
      if (existing) return existing;
      const lineage = validateLeaderLineage(
        {
          schemaVersion: 1,
          lineageId: options.lineageId,
          projectRoot: resolve(options.projectRoot),
          leaderSessionId: options.leaderSessionId,
          originalObjective: options.originalObjective,
          policy: normalizeLeaderRecyclingPolicy(options.policy),
          currentGeneration: 1,
          replacementCount: 0,
          state: "active",
          autoFailures: 0,
          autoCircuitOpen: false,
          updatedAt: new Date().toISOString(),
        },
        options.projectRoot,
        options.lineageId,
      );
      await ensureStorageRoot(paths);
      await atomicJson(paths.lineagePath, lineage, "leader lineage");
      return lineage;
    },
    paths,
  );
}

/** Find a reusable current leader lineage without scanning the worker lineages namespace. */
export async function findLeaderLineage(
  projectRoot: string,
  leaderSessionId: string,
  onWarning?: (message: string) => void,
): Promise<LeaderLineage | undefined> {
  const directory = resolve(projectRoot, LEADER_LINEAGES_DIRECTORY);
  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const matches: LeaderLineage[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !SAFE_LINEAGE_ID.test(entry.name)) continue;
    let lineage: LeaderLineage | undefined;
    try {
      lineage = await readLeaderLineage(projectRoot, entry.name);
    } catch (error) {
      onWarning?.(
        `Ignored damaged leader lineage ${entry.name}: ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }
    if (
      lineage.leaderSessionId === leaderSessionId &&
      (lineage.state === "active" ||
        lineage.state === "handoff_pending" ||
        lineage.state === "handoff_ready" ||
        lineage.state === "replacing" ||
        lineage.state === "failed")
    ) {
      matches.push(lineage);
    }
  }
  matches.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return matches[0];
}

export async function readLeaderLineage(projectRoot: string, lineageId: string): Promise<LeaderLineage> {
  const paths = leaderLineagePaths(projectRoot, lineageId, 1);
  const value = JSON.parse(await readFile(paths.lineagePath, "utf8")) as unknown;
  return validateLeaderLineage(value, projectRoot, lineageId);
}

/** Update non-lifecycle metadata while retaining the state machine as the only lifecycle mutation path. */
export async function updateLeaderLineage(
  projectRoot: string,
  lineageId: string,
  patch: Record<string, unknown>,
  expected: { generation?: number; state?: LeaderLineageState } = {},
): Promise<LeaderLineage> {
  for (const key of ["state", "currentGeneration", "replacementCount"]) {
    if (key in patch) throw new Error(`Pi Agent Swarm leader metadata update must not change ${key}`);
  }
  const paths = leaderLineagePaths(projectRoot, lineageId, 1);
  return withLineageLock(
    projectRoot,
    lineageId,
    async () => {
      const existing = await readLeaderLineage(projectRoot, lineageId);
      assertExpectedLeaderLineage(existing, expected);
      const updated = validateLeaderLineage(
        {
          ...existing,
          ...patch,
          lineageId,
          projectRoot: resolve(projectRoot),
          state: existing.state,
          currentGeneration: existing.currentGeneration,
          replacementCount: existing.replacementCount,
          updatedAt: new Date().toISOString(),
        },
        projectRoot,
        lineageId,
      );
      await atomicJson(paths.lineagePath, updated, "leader lineage");
      return updated;
    },
    paths,
    { createDir: false },
  );
}

export async function overrideLeaderLineageBudget(options: {
  projectRoot: string;
  lineageId: string;
  input: LeaderBudgetOverrideInput;
  source: LeaderBudgetOverrideSource;
  configuredMaxReplacements: LeaderMaxReplacements;
  expectedGeneration?: number;
}): Promise<{ lineage: LeaderLineage; record: LeaderBudgetOverrideRecord }> {
  const paths = leaderLineagePaths(options.projectRoot, options.lineageId, 1);
  return withLineageLock(
    options.projectRoot,
    options.lineageId,
    async () => {
      const existing = await readLeaderLineage(options.projectRoot, options.lineageId);
      assertExpectedLeaderLineage(existing, { generation: options.expectedGeneration });
      const currentEffective = mergeLeaderMaxReplacements(
        options.configuredMaxReplacements,
        existing.policy.maxReplacements,
      );
      const resolved = resolveLeaderBudgetOverride({
        input: options.input,
        source: options.source,
        currentGeneration: existing.currentGeneration,
        currentReplacementCount: existing.replacementCount,
        currentMaxReplacements: currentEffective,
      });
      const nowIso = new Date().toISOString();
      const recordEntry: LeaderBudgetOverrideRecord = {
        at: nowIso,
        generation: existing.currentGeneration,
        source: options.source,
        previousMaxReplacements: currentEffective,
        newMaxReplacements: resolved.newMaxReplacements,
        unlimited: resolved.unlimited,
        reason: resolved.reason,
        ...(resolved.userAuthorization ? { userAuthorization: resolved.userAuthorization } : {}),
      };
      const updated = validateLeaderLineage(
        {
          ...existing,
          policy: {
            ...existing.policy,
            maxReplacements: resolved.newMaxReplacements,
          },
          budgetOverrides: [...(existing.budgetOverrides ?? []), recordEntry],
          updatedAt: nowIso,
        },
        options.projectRoot,
        options.lineageId,
      );
      await atomicJson(paths.lineagePath, updated, "leader lineage");
      return { lineage: updated, record: recordEntry };
    },
    paths,
    { createDir: false },
  );
}

export async function transitionLeaderLineage(
  projectRoot: string,
  lineageId: string,
  nextState: LeaderLineageState,
  options: {
    expectedGeneration?: number;
    patch?: Record<string, unknown>;
  } = {},
): Promise<LeaderLineage> {
  const paths = leaderLineagePaths(projectRoot, lineageId, 1);
  return withLineageLock(
    projectRoot,
    lineageId,
    async () => {
      const existing = await readLeaderLineage(projectRoot, lineageId);
      assertExpectedLeaderLineage(existing, { generation: options.expectedGeneration });
      if (!canTransitionLeaderLineageState(existing.state, nextState)) {
        throw new Error(`Pi Agent Swarm leader lineage transition ${existing.state} -> ${nextState} is invalid`);
      }
      if (nextState === "handoff_ready") {
        throw new Error("Pi Agent Swarm leader handoff_ready must be published with its handoff artifact");
      }
      const effectivePolicy =
        options.patch && "policy" in options.patch
          ? normalizeLeaderRecyclingPolicy(options.patch.policy)
          : existing.policy;
      if (
        nextState === "replacing" &&
        isReplacementBudgetExhausted(existing.replacementCount, effectivePolicy.maxReplacements)
      ) {
        throw new Error("Pi Agent Swarm leader lineage replacement budget is exhausted");
      }
      const advances = existing.state === "replacing" && nextState === "active";
      const currentGeneration = existing.currentGeneration + (advances ? 1 : 0);
      const replacementCount = existing.replacementCount + (advances ? 1 : 0);
      const updated = validateLeaderLineage(
        {
          ...existing,
          ...(options.patch ?? {}),
          lineageId,
          projectRoot: resolve(projectRoot),
          currentGeneration,
          replacementCount,
          state: nextState,
          updatedAt: new Date().toISOString(),
        },
        projectRoot,
        lineageId,
      );
      await atomicJson(paths.lineagePath, updated, "leader lineage");
      return updated;
    },
    paths,
    { createDir: false },
  );
}

export function validateLeaderHandoffContent(content: LeaderHandoffContent, projectRoot: string): void {
  validateHandoff(content, "leader");
  const root = resolve(projectRoot);
  for (const artifact of content.artifacts) {
    if (!isWithin(root, resolve(root, artifact))) {
      throw new Error("Pi Agent Swarm leader handoff artifact is outside the project root");
    }
  }
}

export async function publishLeaderHandoff(options: {
  projectRoot: string;
  lineageId: string;
  generation: number;
  content: LeaderHandoffContent;
}): Promise<LeaderLineagePaths> {
  validateLeaderHandoffContent(options.content, options.projectRoot);
  const paths = leaderLineagePaths(options.projectRoot, options.lineageId, options.generation);
  return withLineageLock(
    options.projectRoot,
    options.lineageId,
    async () => {
      const existing = await readLeaderLineage(options.projectRoot, options.lineageId);
      if (existing.currentGeneration !== options.generation) {
        throw new Error("Pi Agent Swarm leader lineage generation was superseded");
      }
      if (existing.state !== "handoff_pending") {
        throw new Error("Pi Agent Swarm leader lineage is not waiting for a handoff");
      }
      await ensureStorageRoot(paths);
      await atomicText(paths.handoffPath, renderLeaderHandoff(options.content));
      const lineage = validateLeaderLineage(
        {
          ...existing,
          originalObjective: options.content.originalObjective,
          state: "handoff_ready",
          currentHandoffPath: paths.handoffPath,
          nextAction: options.content.nextAction,
          remainingWork: options.content.remainingWork,
          updatedAt: new Date().toISOString(),
        },
        options.projectRoot,
        options.lineageId,
      );
      await atomicJson(paths.lineagePath, lineage, "leader lineage");
      return paths;
    },
    paths,
    { createDir: false },
  );
}

export function renderLeaderHandoff(content: LeaderHandoffContent): string {
  return renderHandoffDocument("Leader handoff", content, "leader");
}

export async function verifyLeaderHandoffReadable(
  projectRoot: string,
  lineageId: string,
  generation: number,
  handoffPath: string,
): Promise<void> {
  if (generation === 1) return;
  const expected = leaderLineagePaths(projectRoot, lineageId, generation - 1).handoffPath;
  if (resolve(handoffPath) !== expected) {
    throw new Error("Pi Agent Swarm leader successor handoff path does not match its predecessor generation");
  }
  const markdown = await readFile(expected, "utf8");
  if (!hasRequiredHandoffSections(markdown)) {
    throw new Error("Pi Agent Swarm leader successor handoff is incomplete");
  }
}

function validateLeaderLineage(value: unknown, projectRoot: string, lineageId: string): LeaderLineage {
  const lineage = record(value, "leader lineage");
  if (lineage.schemaVersion !== 1 || lineage.lineageId !== lineageId || lineage.projectRoot !== resolve(projectRoot)) {
    throw new Error("Pi Agent Swarm leader lineage identity is invalid");
  }
  if (typeof lineage.leaderSessionId !== "string" || Buffer.byteLength(lineage.leaderSessionId, "utf8") > 256) {
    throw new Error("Pi Agent Swarm leader lineage ownership is invalid");
  }
  if (typeof lineage.originalObjective !== "string") {
    throw new Error("Pi Agent Swarm leader lineage objective is invalid");
  }
  if (!Number.isInteger(lineage.currentGeneration) || (lineage.currentGeneration as number) < 1) {
    throw new Error("Pi Agent Swarm leader lineage generation is invalid");
  }
  if (!Number.isInteger(lineage.replacementCount) || (lineage.replacementCount as number) < 0) {
    throw new Error("Pi Agent Swarm leader lineage replacement count is invalid");
  }
  if (typeof lineage.state !== "string" || !LEADER_LINEAGE_STATES.has(lineage.state as LeaderLineageState)) {
    throw new Error("Pi Agent Swarm leader lineage state is invalid");
  }
  if (
    lineage.autoFailures !== undefined &&
    (!Number.isInteger(lineage.autoFailures) || (lineage.autoFailures as number) < 0)
  ) {
    throw new Error("Pi Agent Swarm leader lineage automatic failure count is invalid");
  }
  if (lineage.autoCircuitOpen !== undefined && typeof lineage.autoCircuitOpen !== "boolean") {
    throw new Error("Pi Agent Swarm leader lineage automatic circuit state is invalid");
  }
  const policy = normalizeLeaderRecyclingPolicy(lineage.policy);
  if (
    lineage.replacementCount !== (lineage.currentGeneration as number) - 1 ||
    (policy.maxReplacements !== null && (lineage.replacementCount as number) > policy.maxReplacements)
  ) {
    throw new Error("Pi Agent Swarm leader lineage replacement budget is invalid");
  }
  if (lineage.budgetOverrides !== undefined) {
    if (!Array.isArray(lineage.budgetOverrides)) {
      throw new Error("Pi Agent Swarm leader lineage budget overrides must be an array");
    }
    for (const item of lineage.budgetOverrides) {
      const entry = asRecord(item);
      if (
        !entry ||
        typeof entry.at !== "string" ||
        !Number.isInteger(entry.generation) ||
        (entry.generation as number) < 1 ||
        (entry.source !== "model" && entry.source !== "user_command") ||
        typeof entry.unlimited !== "boolean" ||
        typeof entry.reason !== "string" ||
        entry.reason.trim().length === 0
      ) {
        throw new Error("Pi Agent Swarm leader lineage budget override record is invalid");
      }
    }
  }
  if (lineage.currentHandoffPath !== undefined) {
    if (typeof lineage.currentHandoffPath !== "string") {
      throw new Error("Pi Agent Swarm leader lineage handoff path is invalid");
    }
    const handoffPath = resolve(lineage.currentHandoffPath);
    const generations = join(leaderLineagePaths(projectRoot, lineageId, 1).lineageDirectory, "generations");
    if (
      !isWithin(generations, handoffPath) ||
      !/^\d{4}-handoff\.md$/u.test(handoffPath.slice(generations.length + 1))
    ) {
      throw new Error("Pi Agent Swarm leader lineage handoff path is invalid");
    }
  }
  for (const key of ["successorSessionId", "nextAction"] as const) {
    if (lineage[key] !== undefined && typeof lineage[key] !== "string") {
      throw new Error(`Pi Agent Swarm leader lineage ${key} is invalid`);
    }
  }
  if (typeof lineage.updatedAt !== "string") throw new Error("Pi Agent Swarm leader lineage update time is invalid");
  return { ...lineage, policy } as unknown as LeaderLineage;
}

function assertExpectedLeaderLineage(
  lineage: LeaderLineage,
  expected: { generation?: number; state?: LeaderLineageState },
): void {
  if (expected.generation !== undefined && lineage.currentGeneration !== expected.generation) {
    throw new Error("Pi Agent Swarm leader lineage generation was superseded");
  }
  if (expected.state !== undefined && lineage.state !== expected.state) {
    throw new Error("Pi Agent Swarm leader lineage state changed before its update");
  }
}

async function readLeaderLineageOptional(projectRoot: string, lineageId: string): Promise<LeaderLineage | undefined> {
  try {
    return await readLeaderLineage(projectRoot, lineageId);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function tokenRange(tokens: number | null): string {
  if (tokens === null) return "unknown";
  if (tokens < 35_000) return "below 35k";
  if (tokens < 50_000) return "35k-50k";
  if (tokens < 100_000) return "50k-100k";
  return "100k+";
}

function finiteNonNegative(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function finitePositive(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function assertNoSecrets(text: string, label: string): void {
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.test(text)) {
      throw new Error(`Pi Agent Swarm leader budget override ${label} must not contain secret material`);
    }
  }
}

function record(value: unknown, label: string): Record<string, unknown> {
  const result = asRecord(value);
  if (!result) throw new Error(`Pi Agent Swarm ${label} must be an object`);
  return result;
}
