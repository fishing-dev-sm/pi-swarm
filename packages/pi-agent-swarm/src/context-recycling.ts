import { createHash } from "node:crypto";
import { mkdir, open, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { errorMessage, isMissingError, isRecord, writeFileAtomic } from "./internal-utils.js";
import type { WorkerRole } from "./profiles.js";

export const WORKER_RECYCLING_DIRECTORY = join(".pi", "agent-swarm");
export const DEFAULT_MAX_CONTEXT_PERCENT = 50;
export const DEFAULT_MAX_REPLACEMENTS = 3;
export const MAX_REPLACEMENTS = 10;

export const SAFE_LINEAGE_ID = /^[A-Za-z0-9_-]{1,128}$/u;
const TASK_PROFILES = new Set(["short", "long", "auto"]);
const LINEAGE_STATES = new Set([
  "working",
  "handoff_pending",
  "handoff_ready",
  "replacing",
  "retired",
  "completed",
  "failed",
]);
export const SECRET_PATTERNS = [
  /piagentswarm:v1:/iu,
  /PI_SWARM_INVITE/iu,
  /PI_SWARM_KICKOFF_CAPABILITY/iu,
  /PI_SWARM_GROUP_SECRET/iu,
  /PI_SWARM_MCP_TOKEN/iu,
  /Bearer\s+[a-f0-9]{64}\b/iu,
];

export type WorkerTaskProfile = "short" | "long" | "auto";
export type WorkerTaskStatus = "working" | "completed";
export type WorkerLineageState =
  | "working"
  | "handoff_pending"
  | "handoff_ready"
  | "replacing"
  | "retired"
  | "completed"
  | "failed";

export interface ContextRecyclingPolicyInput {
  taskProfile: WorkerTaskProfile;
  maxContextPercent?: number;
  maxReplacements?: number;
}

export interface ContextRecyclingPolicy {
  taskProfile: WorkerTaskProfile;
  maxContextPercent: number;
  maxReplacements: number;
}

export interface ContextRecyclingLaunch {
  lineageId: string;
  generation: number;
  replacementCount: number;
  policy: ContextRecyclingPolicy;
  /** Successors must prove this predecessor handoff is readable during session_start. */
  handoffPath?: string;
}

export interface WorkerLaunchSpecification {
  cwd: string;
  name?: string;
  color?: string;
  model?: string;
  allowRequests: boolean;
  role?: WorkerRole;
  profile?: string;
  readableDirs?: string[];
}

export interface WorkerContextMetric {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
  updatedAt: string;
}

export interface HandoffEvidenceRef {
  type: "file" | "artifact" | "log" | "diff" | "command";
  ref: string;
  /** Optional `sha256:<hex>` integrity digest verified against the file on disk. */
  hash?: string;
}

/**
 * S3 machine-verifiable handoff header (optional; missing header falls back cleanly to
 * the legacy 10-section Markdown validation).
 * Minimal required fields (`task_id`, `status`, `nextAction`, `evidence`) prevent models
 * from fabricating filler content.
 */
export interface StructuredHandoffHeader {
  task_id: string;
  status: "working" | "completed" | "blocked" | "handoff";
  nextAction: string;
  evidence: HandoffEvidenceRef[];
  generation?: number;
  facts?: Record<string, unknown>;
  uncertainties?: string[];
  requested_next_action?: string;
}

export interface WorkerHandoffContent {
  originalObjective: string;
  currentState: string;
  completedWork: string;
  remainingWork: string;
  modifiedFiles: string;
  verification: string;
  decisions: string;
  blocker: string;
  nextAction: string;
  artifacts: string[];
  /** Optional S3 structured header embedded ahead of the 10-section Markdown body. */
  structuredHeader?: StructuredHandoffHeader;
}

const HANDOFF_HEADER_OPEN = "<!-- pi-swarm-handoff-header:v1\n";
const HANDOFF_HEADER_CLOSE = "\n-->";
const SHA256_PREFIX = "sha256:";
const VALID_EVIDENCE_TYPES = new Set(["file", "artifact", "log", "diff", "command"]);
const VALID_HEADER_STATUSES = new Set(["working", "completed", "blocked", "handoff"]);

const HANDOFF_SECTIONS = [
  ["Original objective and constraints", "originalObjective"],
  ["Current state", "currentState"],
  ["Completed work", "completedWork"],
  ["Remaining work", "remainingWork"],
  ["Modified files and Git state", "modifiedFiles"],
  ["Verification performed and its results", "verification"],
  ["Key decisions and their rationale", "decisions"],
  ["Current problem or blocker", "blocker"],
  ["Exact next action", "nextAction"],
  ["Required project files and artifact paths", "artifacts"],
] as const satisfies readonly (readonly [string, keyof WorkerHandoffContent])[];

export const HANDOFF_SECTION_TITLES: readonly string[] = HANDOFF_SECTIONS.map(([title]) => title);

export type WorkerLineage = {
  schemaVersion: 1;
  lineageId: string;
  projectRoot: string;
  leaderSessionId: string;
  workerSessionId?: string;
  successorSessionId?: string;
  originalObjective: string;
  taskProfile: WorkerTaskProfile;
  policy: ContextRecyclingPolicy;
  launch: WorkerLaunchSpecification;
  currentGeneration: number;
  replacementCount: number;
  state: WorkerLineageState;
  currentHandoffPath?: string;
  nextAction?: string;
  contextUsage?: WorkerContextMetric;
  updatedAt: string;
} & Record<string, unknown>;

export interface WorkerLineagePaths {
  root: string;
  lineageDirectory: string;
  lineagePath: string;
  handoffPath: string;
  artifactsDirectory: string;
}

export function normalizeContextRecyclingPolicy(input: unknown): ContextRecyclingPolicy {
  const value = record(input, "context recycling policy");
  assertKeys(value, ["taskProfile", "maxContextPercent", "maxReplacements"], "context recycling policy");
  if (typeof value.taskProfile !== "string" || !TASK_PROFILES.has(value.taskProfile)) {
    throw new Error("Pi Agent Swarm context recycling task profile is invalid");
  }
  const maxContextPercent = value.maxContextPercent ?? DEFAULT_MAX_CONTEXT_PERCENT;
  if (
    typeof maxContextPercent !== "number" ||
    !Number.isFinite(maxContextPercent) ||
    maxContextPercent <= 0 ||
    maxContextPercent > 100
  ) {
    throw new Error("Pi Agent Swarm context recycling percent must be greater than 0 and at most 100");
  }
  const maxReplacements = value.maxReplacements ?? DEFAULT_MAX_REPLACEMENTS;
  if (
    !Number.isInteger(maxReplacements) ||
    (maxReplacements as number) < 0 ||
    (maxReplacements as number) > MAX_REPLACEMENTS
  ) {
    throw new Error(`Pi Agent Swarm context recycling replacements must be an integer from 0 to ${MAX_REPLACEMENTS}`);
  }
  return {
    taskProfile: value.taskProfile as WorkerTaskProfile,
    maxContextPercent,
    maxReplacements: maxReplacements as number,
  };
}

export function contextHandoffDecision(
  percent: number | null | undefined,
  taskStatus: WorkerTaskStatus | undefined,
  threshold = DEFAULT_MAX_CONTEXT_PERCENT,
): "continue" | "complete" | "handoff" {
  if (percent === null || percent === undefined || percent < threshold) return "continue";
  return taskStatus === "completed" ? "complete" : "handoff";
}

export function buildLineagePaths(
  projectRoot: string,
  namespace: "lineages" | "leader-lineages",
  lineageId: string,
  generation: number,
  label: string,
): { root: string; lineageDirectory: string; lineagePath: string; handoffPath: string } {
  if (!SAFE_LINEAGE_ID.test(lineageId)) throw new Error(`Pi Agent Swarm ${label} id is invalid`);
  if (!Number.isInteger(generation) || generation < 1) throw new Error(`Pi Agent Swarm ${label} generation is invalid`);
  const root = resolve(projectRoot);
  const storageRoot = resolve(root, WORKER_RECYCLING_DIRECTORY);
  if (!isWithin(root, storageRoot)) throw new Error(`Pi Agent Swarm ${label} storage escapes the project root`);
  const lineageDirectory = join(storageRoot, namespace, lineageId);
  return {
    root: storageRoot,
    lineageDirectory,
    lineagePath: join(lineageDirectory, "lineage.json"),
    handoffPath: join(lineageDirectory, "generations", `${String(generation).padStart(4, "0")}-handoff.md`),
  };
}

export function workerLineagePaths(projectRoot: string, lineageId: string, generation: number): WorkerLineagePaths {
  const base = buildLineagePaths(projectRoot, "lineages", lineageId, generation, "lineage");
  return {
    ...base,
    artifactsDirectory: join(base.root, "artifacts", lineageId, String(generation).padStart(4, "0")),
  };
}

/** Whether a recorded handoff path belongs to the lineage's current generation document. */
export function isCurrentGenerationHandoffPath(
  projectRoot: string,
  lineageId: string,
  generation: number,
  handoffPath: string | undefined,
): boolean {
  if (!handoffPath) return false;
  return resolve(handoffPath) === workerLineagePaths(projectRoot, lineageId, generation).handoffPath;
}

export async function verifyWorkerHandoffReadable(projectRoot: string, launch: ContextRecyclingLaunch): Promise<void> {
  if (launch.generation === 1) return;
  const expected = workerLineagePaths(projectRoot, launch.lineageId, launch.generation - 1).handoffPath;
  if (!launch.handoffPath || resolve(launch.handoffPath) !== expected) {
    throw new Error("Pi Agent Swarm successor handoff path does not match its predecessor generation");
  }
  const markdown = await readFile(expected, "utf8");
  if (!hasRequiredHandoffSections(markdown)) {
    throw new Error("Pi Agent Swarm successor handoff is incomplete");
  }
  const header = parseStructuredHandoffHeader(markdown);
  if (header) {
    await verifyHandoffEvidence(projectRoot, header.evidence);
  }
}

export async function computeFileSha256(filePath: string): Promise<string> {
  const buf = await readFile(filePath);
  return `${SHA256_PREFIX}${createHash("sha256").update(buf).digest("hex")}`;
}

export function validateStructuredHandoffHeader(raw: unknown): StructuredHandoffHeader {
  const obj = record(raw, "handoff structured header");
  if (typeof obj.task_id !== "string" || obj.task_id.trim().length === 0) {
    throw new Error("Pi Agent Swarm handoff header requires a non-empty task_id");
  }
  if (typeof obj.status !== "string" || !VALID_HEADER_STATUSES.has(obj.status)) {
    throw new Error(`Pi Agent Swarm handoff header status is invalid: "${String(obj.status)}"`);
  }
  if (typeof obj.nextAction !== "string" || obj.nextAction.trim().length === 0) {
    throw new Error("Pi Agent Swarm handoff header requires a non-empty nextAction");
  }
  if (!Array.isArray(obj.evidence)) {
    throw new Error("Pi Agent Swarm handoff header evidence must be an array");
  }
  const evidence: HandoffEvidenceRef[] = obj.evidence.map((entry) => {
    const item = record(entry, "handoff evidence");
    if (typeof item.type !== "string" || !VALID_EVIDENCE_TYPES.has(item.type)) {
      throw new Error(`Pi Agent Swarm handoff evidence type is invalid: "${String(item.type)}"`);
    }
    if (typeof item.ref !== "string" || item.ref.trim().length === 0 || item.ref.includes("\0")) {
      throw new Error("Pi Agent Swarm handoff evidence ref must be a non-empty string without NUL bytes");
    }
    if (item.hash !== undefined) {
      if (typeof item.hash !== "string" || !/^sha256:[a-f0-9]{64}$/iu.test(item.hash)) {
        throw new Error(`Pi Agent Swarm handoff evidence hash is invalid: "${String(item.hash)}"`);
      }
    }
    return {
      type: item.type as HandoffEvidenceRef["type"],
      ref: item.ref.trim(),
      ...(typeof item.hash === "string" ? { hash: item.hash.toLowerCase() } : {}),
    };
  });
  return {
    task_id: obj.task_id.trim(),
    status: obj.status as StructuredHandoffHeader["status"],
    nextAction: obj.nextAction.trim(),
    evidence,
    ...(typeof obj.generation === "number" && Number.isInteger(obj.generation) && obj.generation >= 1
      ? { generation: obj.generation }
      : {}),
    ...(obj.facts && typeof obj.facts === "object" && !Array.isArray(obj.facts)
      ? { facts: obj.facts as Record<string, unknown> }
      : {}),
    ...(Array.isArray(obj.uncertainties) && obj.uncertainties.every((u) => typeof u === "string")
      ? { uncertainties: obj.uncertainties as string[] }
      : {}),
    ...(typeof obj.requested_next_action === "string" ? { requested_next_action: obj.requested_next_action } : {}),
  };
}

export function parseStructuredHandoffHeader(markdown: string): StructuredHandoffHeader | undefined {
  if (!markdown.startsWith(HANDOFF_HEADER_OPEN)) return undefined;
  const closeIdx = markdown.indexOf(HANDOFF_HEADER_CLOSE, HANDOFF_HEADER_OPEN.length);
  if (closeIdx < 0) {
    throw new Error("Pi Agent Swarm handoff structured header is malformed (missing closing marker)");
  }
  const rawJson = markdown.slice(HANDOFF_HEADER_OPEN.length, closeIdx).trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error) {
    throw new Error(`Pi Agent Swarm handoff structured header JSON is invalid: ${errorMessage(error)}`);
  }
  return validateStructuredHandoffHeader(parsed);
}

export async function verifyHandoffEvidence(
  projectRoot: string,
  evidence: readonly HandoffEvidenceRef[],
  extraAllowedDirs: readonly string[] = [],
): Promise<void> {
  const root = await realpath(resolve(projectRoot)).catch(() => resolve(projectRoot));
  const allowedRoots = [root];
  for (const dir of extraAllowedDirs) {
    allowedRoots.push(await realpath(resolve(dir)).catch(() => resolve(dir)));
  }
  for (const item of evidence) {
    if (item.type === "command") continue;
    const candidate = resolve(root, item.ref);
    // Resolve symlinks so a project-internal symlink cannot read a file outside the allowed roots.
    const realCandidate = await realpath(candidate).catch(() => candidate);
    if (!allowedRoots.some((allowed) => isWithin(allowed, realCandidate))) {
      throw new Error(`Pi Agent Swarm handoff evidence ref "${item.ref}" escapes allowed project roots`);
    }
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(realCandidate);
    } catch {
      throw new Error(`Pi Agent Swarm handoff evidence ref does not exist on disk: "${item.ref}"`);
    }
    if (!info.isFile()) {
      throw new Error(`Pi Agent Swarm handoff evidence ref is not a regular file: "${item.ref}"`);
    }
    if (item.hash) {
      const actual = await computeFileSha256(realCandidate);
      if (actual !== item.hash.toLowerCase()) {
        throw new Error(
          `Pi Agent Swarm handoff evidence hash mismatch for "${item.ref}": expected ${item.hash}, got ${actual}`,
        );
      }
    }
  }
}

export async function initializeWorkerLineage(options: {
  projectRoot: string;
  launch: ContextRecyclingLaunch;
  leaderSessionId: string;
  workerSessionId: string;
  specification: WorkerLaunchSpecification;
}): Promise<WorkerLineage> {
  return withLineageLock(options.projectRoot, options.launch.lineageId, async () => {
    const existing = await readWorkerLineageOptional(options.projectRoot, options.launch.lineageId);
    if (existing && existing.currentGeneration > options.launch.generation) return existing;
    const now = new Date().toISOString();
    const lineage: WorkerLineage = {
      ...(existing ?? {}),
      schemaVersion: 1,
      lineageId: options.launch.lineageId,
      projectRoot: resolve(options.projectRoot),
      // A committed successor may have rebound this lineage already; reloads of the worker still
      // carry the previous parent session id, so the on-disk leader always wins.
      leaderSessionId: existing?.leaderSessionId ?? options.leaderSessionId,
      workerSessionId: options.workerSessionId,
      originalObjective: existing?.originalObjective ?? "",
      taskProfile: options.launch.policy.taskProfile,
      policy: options.launch.policy,
      launch: options.specification,
      currentGeneration: options.launch.generation,
      replacementCount: options.launch.replacementCount,
      state: existing?.currentGeneration === options.launch.generation ? existing.state : "working",
      currentHandoffPath: options.launch.handoffPath ?? existing?.currentHandoffPath,
      nextAction: existing?.nextAction,
      updatedAt: now,
    };
    const paths = workerLineagePaths(options.projectRoot, options.launch.lineageId, options.launch.generation);
    await ensureStorageRoot(paths);
    await mkdir(paths.artifactsDirectory, { recursive: true, mode: 0o700 });
    await atomicJson(paths.lineagePath, lineage);
    return lineage;
  });
}

export async function readWorkerLineage(projectRoot: string, lineageId: string): Promise<WorkerLineage> {
  const paths = workerLineagePaths(projectRoot, lineageId, 1);
  const value = JSON.parse(await readFile(paths.lineagePath, "utf8")) as unknown;
  return validateWorkerLineage(value, projectRoot, lineageId);
}

export async function updateWorkerLineage(
  projectRoot: string,
  lineageId: string,
  patch: Record<string, unknown>,
  expected: { generation?: number; state?: WorkerLineageState } = {},
): Promise<WorkerLineage> {
  return withLineageLock(
    projectRoot,
    lineageId,
    async () => {
      const existing = await readWorkerLineage(projectRoot, lineageId);
      assertExpectedLineage(existing, expected, "worker lineage");
      const updated = validateWorkerLineage(
        { ...existing, ...patch, lineageId, projectRoot: resolve(projectRoot), updatedAt: new Date().toISOString() },
        projectRoot,
        lineageId,
      );
      await atomicJson(workerLineagePaths(projectRoot, lineageId, existing.currentGeneration).lineagePath, updated);
      return updated;
    },
    workerLineagePaths(projectRoot, lineageId, 1),
    { createDir: false },
  );
}

export async function publishWorkerHandoff(options: {
  projectRoot: string;
  lineageId: string;
  generation: number;
  leaderSessionId: string;
  policy: ContextRecyclingPolicy;
  launch: WorkerLaunchSpecification;
  content: WorkerHandoffContent;
  nextAction: string;
}): Promise<{ handoffPath: string; leaderSessionId: string }> {
  return withLineageLock(options.projectRoot, options.lineageId, async () => {
    validateHandoff(options.content);
    const root = resolve(options.projectRoot);
    assertHandoffArtifactPaths(options.content.artifacts, root, "handoff");
    if (options.content.structuredHeader) {
      const validHeader = validateStructuredHandoffHeader(options.content.structuredHeader);
      await verifyHandoffEvidence(root, validHeader.evidence, options.launch.readableDirs ?? []);
    }
    const paths = workerLineagePaths(options.projectRoot, options.lineageId, options.generation);
    const existing = await readWorkerLineageOptional(options.projectRoot, options.lineageId);
    if (
      existing &&
      (existing.currentGeneration > options.generation ||
        existing.state === "replacing" ||
        existing.state === "completed" ||
        existing.state === "retired" ||
        existing.state === "failed" ||
        (existing.state === "working" && existing.currentHandoffPath !== paths.handoffPath))
    ) {
      throw new Error("Pi Agent Swarm handoff was superseded by a newer generation");
    }
    await ensureStorageRoot(paths);
    await mkdir(dirname(paths.handoffPath), { recursive: true, mode: 0o700 });
    await mkdir(paths.artifactsDirectory, { recursive: true, mode: 0o700 });
    await atomicText(paths.handoffPath, renderWorkerHandoff(options.content));
    const lineage = validateWorkerLineage(
      {
        ...(existing ?? {}),
        schemaVersion: 1,
        lineageId: options.lineageId,
        projectRoot: root,
        // The lineage file is the authority for the current leader: a concurrent rebind must win
        // over the id this worker still holds in memory.
        leaderSessionId: existing?.leaderSessionId ?? options.leaderSessionId,
        originalObjective: options.content.originalObjective,
        taskProfile: options.policy.taskProfile,
        policy: options.policy,
        launch: options.launch,
        currentGeneration: options.generation,
        replacementCount: existing?.replacementCount ?? Math.max(0, options.generation - 1),
        state: "handoff_ready",
        currentHandoffPath: paths.handoffPath,
        nextAction: options.nextAction,
        remainingWork: options.content.remainingWork,
        updatedAt: new Date().toISOString(),
      },
      options.projectRoot,
      options.lineageId,
    );
    await atomicJson(paths.lineagePath, lineage);
    return { handoffPath: paths.handoffPath, leaderSessionId: lineage.leaderSessionId };
  });
}

export function renderWorkerHandoff(content: WorkerHandoffContent): string {
  return renderHandoffDocument("Worker handoff", content, "worker");
}

/** Shared renderer keeps worker and leader handoff contracts byte-for-byte aligned apart from the title. */
export function renderHandoffDocument(
  title: string,
  content: WorkerHandoffContent,
  owner: "worker" | "leader",
): string {
  validateHandoff(content, owner);
  const headerBlock = content.structuredHeader
    ? `${HANDOFF_HEADER_OPEN}${JSON.stringify(validateStructuredHandoffHeader(content.structuredHeader), null, 2)}${HANDOFF_HEADER_CLOSE}\n\n`
    : "";
  const sections = HANDOFF_SECTIONS.map(([section, key]) => {
    const value = content[key];
    const body = Array.isArray(value) ? value.join("\n") : value;
    return `## ${section}\n\n${body.trim() || "None"}`;
  });
  return `${headerBlock}# ${title}\n\n${sections.join("\n\n")}\n`;
}

export function hasRequiredHandoffSections(markdown: string): boolean {
  return HANDOFF_SECTION_TITLES.every((section) => markdown.includes(`## ${section}`));
}

export function validateHandoff(content: WorkerHandoffContent, owner: "worker" | "leader" = "worker"): void {
  const value = record(content, `${owner} handoff`);
  for (const key of [
    "originalObjective",
    "currentState",
    "completedWork",
    "remainingWork",
    "modifiedFiles",
    "verification",
    "decisions",
    "blocker",
    "nextAction",
  ]) {
    if (typeof value[key] !== "string" || Buffer.byteLength(value[key], "utf8") > 8192) {
      throw new Error(`Pi Agent Swarm ${owner} handoff ${key} is invalid`);
    }
  }
  if (
    !Array.isArray(value.artifacts) ||
    value.artifacts.length > 32 ||
    value.artifacts.some((item) => typeof item !== "string")
  ) {
    throw new Error(`Pi Agent Swarm ${owner} handoff artifacts are invalid`);
  }
  const serialized = JSON.stringify(value);
  if (Buffer.byteLength(serialized, "utf8") > 40 * 1024)
    throw new Error(`Pi Agent Swarm ${owner} handoff is too large`);
  if (SECRET_PATTERNS.some((pattern) => pattern.test(serialized))) {
    throw new Error(`Pi Agent Swarm ${owner} handoff must not contain secret material`);
  }
}

async function readWorkerLineageOptional(projectRoot: string, lineageId: string): Promise<WorkerLineage | undefined> {
  try {
    return await readWorkerLineage(projectRoot, lineageId);
  } catch (error) {
    if (isMissingError(error)) return undefined;
    throw error;
  }
}

export function assertExpectedLineage(
  lineage: { currentGeneration: number; state: string },
  expected: { generation?: number; state?: string },
  label: string,
): void {
  if (expected.generation !== undefined && lineage.currentGeneration !== expected.generation) {
    throw new Error(`Pi Agent Swarm ${label} generation was superseded`);
  }
  if (expected.state !== undefined && lineage.state !== expected.state) {
    throw new Error(`Pi Agent Swarm ${label} state changed before its update`);
  }
}

export function assertHandoffArtifactPaths(artifacts: readonly string[], projectRoot: string, label: string): void {
  const root = resolve(projectRoot);
  for (const artifact of artifacts) {
    if (!isWithin(root, resolve(root, artifact))) {
      throw new Error(`Pi Agent Swarm ${label} artifact is outside the project root`);
    }
  }
}

export function assertLineageHandoffPath(lineageDirectory: string, candidate: unknown, label: string): void {
  if (typeof candidate !== "string") throw new Error(`Pi Agent Swarm ${label} handoff path is invalid`);
  const handoffPath = resolve(candidate);
  const generations = join(lineageDirectory, "generations");
  if (!isWithin(generations, handoffPath) || !/^\d{4}-handoff\.md$/u.test(handoffPath.slice(generations.length + 1))) {
    throw new Error(`Pi Agent Swarm ${label} handoff path is invalid`);
  }
}

export function isWithin(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${sep}`);
}

export async function ensureStorageRoot(paths: { root: string }): Promise<void> {
  await mkdir(paths.root, { recursive: true, mode: 0o700 });
  try {
    await writeFile(join(paths.root, ".gitignore"), "*\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

export async function withLineageLock<T>(
  projectRoot: string,
  lineageId: string,
  callback: () => Promise<T>,
  paths: Pick<WorkerLineagePaths, "lineagePath"> = workerLineagePaths(projectRoot, lineageId, 1),
  options: { createDir?: boolean } = {},
): Promise<T> {
  // The caller supplies leader paths explicitly; the worker default preserves the existing isolated lock location.
  const lockPath = `${paths.lineagePath}.lock`;
  if (options.createDir !== false) {
    await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
  }
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  for (let attempt = 0; attempt < 200 && !handle; attempt += 1) {
    try {
      handle = await open(lockPath, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const lockStat = await stat(lockPath).catch(() => undefined);
      if (lockStat && Date.now() - lockStat.mtimeMs > 30_000) await rm(lockPath, { force: true });
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 5));
    }
  }
  if (!handle) throw new Error("Pi Agent Swarm lineage is busy with another update");
  try {
    return await callback();
  } finally {
    await handle.close();
    await rm(lockPath, { force: true });
  }
}

function validateWorkerLineage(value: unknown, projectRoot: string, lineageId: string): WorkerLineage {
  const lineage = record(value, "worker lineage");
  if (lineage.schemaVersion !== 1 || lineage.lineageId !== lineageId || lineage.projectRoot !== resolve(projectRoot)) {
    throw new Error("Pi Agent Swarm worker lineage identity is invalid");
  }
  if (typeof lineage.leaderSessionId !== "string" || typeof lineage.originalObjective !== "string") {
    throw new Error("Pi Agent Swarm worker lineage ownership is invalid");
  }
  if (!Number.isInteger(lineage.currentGeneration) || (lineage.currentGeneration as number) < 1) {
    throw new Error("Pi Agent Swarm worker lineage generation is invalid");
  }
  if (!Number.isInteger(lineage.replacementCount) || (lineage.replacementCount as number) < 0) {
    throw new Error("Pi Agent Swarm worker lineage replacement count is invalid");
  }
  if (typeof lineage.state !== "string" || !LINEAGE_STATES.has(lineage.state)) {
    throw new Error("Pi Agent Swarm worker lineage state is invalid");
  }
  const policy = normalizeContextRecyclingPolicy(lineage.policy);
  if (
    (lineage.replacementCount as number) !== (lineage.currentGeneration as number) - 1 ||
    (lineage.replacementCount as number) > policy.maxReplacements
  ) {
    throw new Error("Pi Agent Swarm worker lineage replacement budget is invalid");
  }
  const launch = record(lineage.launch, "worker lineage launch");
  assertKeys(
    launch,
    ["cwd", "name", "color", "model", "allowRequests", "role", "profile", "readableDirs"],
    "worker lineage launch",
  );
  if (
    typeof launch.cwd !== "string" ||
    resolve(launch.cwd) !== resolve(projectRoot) ||
    typeof launch.allowRequests !== "boolean"
  ) {
    throw new Error("Pi Agent Swarm worker lineage launch is invalid");
  }
  for (const key of ["name", "color", "model", "profile"] as const) {
    if (
      launch[key] !== undefined &&
      (typeof launch[key] !== "string" || Buffer.byteLength(launch[key], "utf8") > 4_096)
    ) {
      throw new Error(`Pi Agent Swarm worker lineage launch ${key} is invalid`);
    }
  }
  if (
    launch.role !== undefined &&
    launch.role !== "implementer" &&
    launch.role !== "researcher" &&
    launch.role !== "reviewer"
  ) {
    throw new Error("Pi Agent Swarm worker lineage launch role is invalid");
  }
  if (
    launch.readableDirs !== undefined &&
    (!Array.isArray(launch.readableDirs) ||
      launch.readableDirs.length > 32 ||
      launch.readableDirs.some((item) => typeof item !== "string" || item.length === 0 || item.includes("\0")))
  ) {
    throw new Error("Pi Agent Swarm worker lineage launch readableDirs is invalid");
  }
  if (lineage.currentHandoffPath !== undefined) {
    assertLineageHandoffPath(
      workerLineagePaths(projectRoot, lineageId, 1).lineageDirectory,
      String(lineage.currentHandoffPath),
      "worker lineage",
    );
  }
  for (const key of ["workerSessionId", "successorSessionId", "leaderSessionId"] as const) {
    if (typeof lineage[key] !== "string" || Buffer.byteLength(lineage[key], "utf8") > 256) {
      if (key !== "leaderSessionId" && lineage[key] === undefined) continue;
      throw new Error(`Pi Agent Swarm worker lineage ${key} is invalid`);
    }
  }
  if (typeof lineage.updatedAt !== "string") throw new Error("Pi Agent Swarm worker lineage update time is invalid");
  return { ...lineage, policy, launch } as unknown as WorkerLineage;
}

export async function atomicJson(path: string, value: unknown, label = "worker lineage"): Promise<void> {
  const serialized = JSON.stringify(value, null, 2);
  if (SECRET_PATTERNS.some((pattern) => pattern.test(serialized))) {
    throw new Error(`Pi Agent Swarm ${label} must not contain secret material`);
  }
  await atomicText(path, `${serialized}\n`);
}

export async function atomicText(path: string, content: string): Promise<void> {
  await writeFileAtomic(path, content, { mkdir: true });
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

export function record(value: unknown, label: string): Record<string, unknown> {
  const result = asRecord(value);
  if (!result) throw new Error(`Pi Agent Swarm ${label} must be an object`);
  return result;
}

function assertKeys(value: Record<string, unknown>, allowed: string[], label: string): void {
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown) throw new Error(`Pi Agent Swarm ${label} has unknown field ${unknown}`);
}
