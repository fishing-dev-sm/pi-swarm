import { readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { atomicJson, ensureStorageRoot, SECRET_PATTERNS, WORKER_RECYCLING_DIRECTORY } from "./context-recycling.js";
import { isRecord } from "./internal-utils.js";
import type { WorkerRole } from "./profiles.js";

export type MissionState =
  | "active"
  | "converging"
  | "final_wrap_up"
  | "completed"
  | "auto_completed"
  | "closed_by_handoff";

export type MissionOutcome = "achieved" | "with_residuals" | "handoff";

const MISSION_STATES: ReadonlySet<MissionState> = new Set(
  "active converging final_wrap_up completed auto_completed closed_by_handoff".split(" ") as MissionState[],
);

export interface MissionCountdownSettings {
  /** Enable first-principles mission countdown support. */
  enabled: boolean;
  /** Enforce starting a mission (first-principles goal + time estimate) before spawning workers. */
  requireBeforeSpawn: boolean;
  /** Minimum allowed duration in minutes (smaller positive estimates are clamped up). */
  minMinutes: number;
  /** Maximum allowed duration in minutes (larger estimates are clamped down). */
  maxMinutes: number;
  /** Wrap-up grace window in ms after initial timeout before final wrap-up and autonomous auto-close. */
  wrapUpGraceMs: number;
}

export const DEFAULT_MISSION_COUNTDOWN_SETTINGS: Readonly<MissionCountdownSettings> = Object.freeze({
  enabled: true,
  requireBeforeSpawn: false,
  minMinutes: 2,
  maxMinutes: 90,
  wrapUpGraceMs: 5 * 60_000,
});

/** Autonomous final buffer after `final_wrap_up` reminder before host auto-archives the mission. */
export const FINAL_WRAP_UP_AUTO_CLOSE_FACTOR = 0.4;
export const MIN_FINAL_WRAP_UP_MS = 100;

export interface SwarmMissionRecord {
  schemaVersion: 1;
  missionId: string;
  leaderSessionId: string;
  firstPrinciples: string;
  acceptanceCriteria: string;
  constraints?: string;
  requestedMinutes: number;
  estimatedMinutes: number;
  clamped: boolean;
  startedAt: number;
  deadlineAt: number;
  convergingAt?: number;
  finalWrapUpAt?: number;
  completedAt?: number;
  state: MissionState;
  outcome?: MissionOutcome;
  summary?: string;
  residuals?: string[];
}

export interface MissionStartInput {
  firstPrinciples: string;
  acceptanceCriteria: string;
  constraints?: string;
  estimatedMinutes: number;
}

export interface MissionCompleteInput {
  summary: string;
  outcome?: "achieved" | "with_residuals";
  residuals?: string[];
}

export interface MissionPaths {
  root: string;
  missionsDirectory: string;
  activePath: string;
  historyDirectory: string;
}

export function missionPaths(projectRoot: string): MissionPaths {
  const root = resolve(projectRoot);
  const storageRoot = resolve(root, WORKER_RECYCLING_DIRECTORY);
  const missionsDirectory = join(storageRoot, "missions");
  return {
    root: storageRoot,
    missionsDirectory,
    activePath: join(missionsDirectory, "active.json"),
    historyDirectory: join(missionsDirectory, "history"),
  };
}

export function isMissionLive(record: SwarmMissionRecord | undefined): record is SwarmMissionRecord {
  return (
    record !== undefined &&
    (record.state === "active" || record.state === "converging" || record.state === "final_wrap_up")
  );
}

export function isMissionConverging(record: SwarmMissionRecord | undefined): boolean {
  return record !== undefined && (record.state === "converging" || record.state === "final_wrap_up");
}

function requireBoundedMissionText(value: unknown, maxChars: number, message: string): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (trimmed.length === 0 || trimmed.length > maxChars) throw new Error(message);
  return trimmed;
}

function assertNoMissionSecrets(text: string, label: string): void {
  if (SECRET_PATTERNS.some((pattern) => pattern.test(text))) {
    throw new Error(`Mission ${label} must not contain swarm invite tokens or secret credentials.`);
  }
}

export function validateMissionStartInput(
  input: MissionStartInput,
  settings: MissionCountdownSettings,
): {
  firstPrinciples: string;
  acceptanceCriteria: string;
  constraints?: string;
  requestedMinutes: number;
  estimatedMinutes: number;
  clamped: boolean;
} {
  const firstPrinciples = requireBoundedMissionText(
    input.firstPrinciples,
    4_096,
    "Mission firstPrinciples must be a non-empty string (max 4096 chars).",
  );
  const acceptanceCriteria = requireBoundedMissionText(
    input.acceptanceCriteria,
    4_096,
    "Mission acceptanceCriteria must be a non-empty string (max 4096 chars).",
  );
  const constraints =
    typeof input.constraints === "string" && input.constraints.trim().length > 0
      ? input.constraints.trim().slice(0, 4_096)
      : undefined;
  assertNoMissionSecrets(`${firstPrinciples}\n${acceptanceCriteria}\n${constraints ?? ""}`, "definition");
  const requestedMinutes = input.estimatedMinutes;
  if (typeof requestedMinutes !== "number" || !Number.isFinite(requestedMinutes) || requestedMinutes <= 0) {
    throw new Error("Mission estimatedMinutes must be a positive finite number.");
  }
  const min = Math.max(0.001, settings.minMinutes);
  const estimatedMinutes = Math.min(Math.max(min, settings.maxMinutes), Math.max(min, requestedMinutes));
  return {
    firstPrinciples,
    acceptanceCriteria,
    ...(constraints ? { constraints } : {}),
    requestedMinutes,
    estimatedMinutes,
    clamped: estimatedMinutes !== requestedMinutes,
  };
}

export function validateMissionCompleteInput(input: MissionCompleteInput): {
  summary: string;
  outcome: "achieved" | "with_residuals";
  residuals: string[];
} {
  const summary = requireBoundedMissionText(
    input.summary,
    8_192,
    "Mission complete requires a non-empty summary (max 8192 chars).",
  );
  const residuals = Array.isArray(input.residuals)
    ? input.residuals
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .map((item) => item.trim().slice(0, 1_024))
        .slice(0, 32)
    : [];
  assertNoMissionSecrets(`${summary}\n${residuals.join("\n")}`, "completion");
  const outcome: "achieved" | "with_residuals" =
    input.outcome === "with_residuals" || residuals.length > 0 ? "with_residuals" : "achieved";
  return { summary, outcome, residuals };
}

export async function readActiveMission(projectRoot: string): Promise<SwarmMissionRecord | undefined> {
  const paths = missionPaths(projectRoot);
  try {
    const rec = JSON.parse(await readFile(paths.activePath, "utf8")) as unknown;
    if (!isRecord(rec)) return undefined;
    if (
      rec.schemaVersion !== 1 ||
      typeof rec.missionId !== "string" ||
      typeof rec.leaderSessionId !== "string" ||
      typeof rec.firstPrinciples !== "string" ||
      typeof rec.acceptanceCriteria !== "string" ||
      typeof rec.deadlineAt !== "number" ||
      !Number.isFinite(rec.deadlineAt) ||
      typeof rec.startedAt !== "number" ||
      !Number.isFinite(rec.startedAt) ||
      rec.startedAt <= 0 ||
      rec.deadlineAt < rec.startedAt ||
      typeof rec.estimatedMinutes !== "number" ||
      !Number.isFinite(rec.estimatedMinutes) ||
      rec.estimatedMinutes <= 0 ||
      typeof rec.state !== "string" ||
      !MISSION_STATES.has(rec.state as MissionState)
    ) {
      return undefined;
    }
    return rec as unknown as SwarmMissionRecord;
  } catch {
    return undefined;
  }
}

export async function writeActiveMission(projectRoot: string, record: SwarmMissionRecord): Promise<void> {
  const paths = missionPaths(projectRoot);
  await ensureStorageRoot(paths);
  await atomicJson(paths.activePath, record);
}

export async function archiveMission(projectRoot: string, record: SwarmMissionRecord): Promise<string> {
  const paths = missionPaths(projectRoot);
  await ensureStorageRoot(paths);
  const safeId = record.missionId.replace(/[^A-Za-z0-9_-]/gu, "_");
  const historyPath = join(paths.historyDirectory, `${safeId}.json`);
  await atomicJson(historyPath, record);
  await rm(paths.activePath, { force: true }).catch(() => undefined);
  return historyPath;
}

export interface MissionSpawnGateResult {
  allowed: boolean;
  reason?: string;
}

export function checkMissionSpawnGate(params: {
  mission: SwarmMissionRecord | undefined;
  role: WorkerRole | "fanout";
  settings: MissionCountdownSettings;
  busToolName: "session_bus" | "swarm_bus";
}): MissionSpawnGateResult {
  if (!params.settings.enabled) return { allowed: true };
  const live = isMissionLive(params.mission) ? params.mission : undefined;
  if (!live) {
    if (!params.settings.requireBeforeSpawn) return { allowed: true };
    return {
      allowed: false,
      reason: `Mission countdown gate: before spawning workers, you must first establish this round's first-principles goal and time estimate via ${params.busToolName}(action="mission", missionAction="start", firstPrinciples="...", acceptanceCriteria="...", estimatedMinutes=<number>).`,
    };
  }
  if (live.state === "converging" || live.state === "final_wrap_up") {
    if (params.role === "reviewer") {
      return { allowed: true };
    }
    return {
      allowed: false,
      reason: `Mission "${live.missionId}" has timed out and is in wrap-up convergence mode (${live.state}). Do NOT spawn new ${params.role} workers or expand scope. Wrap up current results (residuals/open contradictions are explicitly acceptable) and call ${params.busToolName}(action="mission", missionAction="complete", summary="...", outcome="with_residuals", residuals=[...]).`,
    };
  }
  return { allowed: true };
}

export function formatMissionTimeoutInjection(params: {
  mission: SwarmMissionRecord;
  stage: "converging" | "final_wrap_up";
  now: number;
  inFlightWorkerCount: number;
  busToolName: "session_bus" | "swarm_bus";
}): string {
  const { mission, stage, now, inFlightWorkerCount, busToolName } = params;
  const elapsedMin = Math.max(0, (now - mission.startedAt) / 60_000).toFixed(1);
  const header =
    stage === "final_wrap_up"
      ? `[MISSION FINAL WRAP-UP — COMPLETE IMMEDIATELY] Mission "${mission.missionId}" exceeded both its time estimate and wrap-up grace period.`
      : `[MISSION COUNTDOWN EXPIRED — CONVERGE TO COMPLETE] Mission "${mission.missionId}" reached its estimated time budget (${mission.estimatedMinutes}m; elapsed ${elapsedMin}m).`;
  const lines = [
    header,
    "",
    "### First-Principles Requirement (Re-Anchor)",
    mission.firstPrinciples,
    "",
    "### Acceptance Criteria",
    mission.acceptanceCriteria,
    ...(mission.constraints ? ["", "### Hard Constraints", mission.constraints] : []),
    "",
    `### Current Runtime State`,
    `- Mission state: ${stage} (elapsed ${elapsedMin}m / budget ${mission.estimatedMinutes}m)`,
    `- In-flight workers awaiting reply: ${inFlightWorkerCount}`,
    "",
    "### Required Action (Converge — Only Two Outcomes)",
    `1. Complete now if the first-principles objective is met: call ${busToolName}(action="mission", missionAction="complete", summary="...", outcome="achieved").`,
    `2. Otherwise converge and complete ASAP with honest residuals: you do NOT need to solve every edge case or contradiction — completing cleanly with documented residuals/contradictions is strictly preferred over endless iteration. Spawning new implementers/researchers/fanout is now locked (you may still message/shutdown active workers or run a quick read-only reviewer).`,
    `   Call ${busToolName}(action="mission", missionAction="complete", summary="...", outcome="with_residuals", residuals=["..."]).`,
  ];
  if (stage === "final_wrap_up") {
    lines.push(
      "",
      "This is the final autonomous convergence notice. If you do not call mission complete shortly, the host will automatically archive this mission as auto_completed (with_residuals) so the next round can start cleanly.",
    );
  }
  return lines.join("\n");
}
