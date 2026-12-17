import { extractJsonCandidates, isRecord } from "./internal-utils.js";

export type VerdictValue = "pass" | "fail" | "uncertain";
export type VerdictNextStep = "accept" | "revise" | "human_review";

export interface ReviewerVerdict {
  verdict: VerdictValue;
  score: number;
  blocking_issues: string[];
  non_blocking_issues: string[];
  evidence_checked: string[];
  recommended_next_step: VerdictNextStep;
}

export interface RecordedReviewerVerdict {
  id: string;
  taskId: string;
  reviewerSessionId: string;
  recordedAt: string;
  verdict: ReviewerVerdict;
  immutable: true;
}

const VALID_VERDICTS = new Set<VerdictValue>(["pass", "fail", "uncertain"]);
const VALID_NEXT_STEPS = new Set<VerdictNextStep>(["accept", "revise", "human_review"]);

export function validateReviewerVerdict(raw: unknown): ReviewerVerdict {
  if (!isRecord(raw)) {
    throw new Error("Reviewer verdict must be a JSON object");
  }
  const obj = raw;
  if (typeof obj.verdict !== "string" || !VALID_VERDICTS.has(obj.verdict as VerdictValue)) {
    throw new Error(`Invalid reviewer verdict "${String(obj.verdict)}"`);
  }
  if (typeof obj.score !== "number" || !Number.isFinite(obj.score) || obj.score < 0 || obj.score > 1) {
    throw new Error(`Invalid reviewer verdict score "${String(obj.score)}" (expected 0.0 to 1.0)`);
  }
  const blocking_issues = stringList(obj.blocking_issues, "blocking_issues");
  const non_blocking_issues = stringList(obj.non_blocking_issues, "non_blocking_issues");
  const evidence_checked = stringList(obj.evidence_checked, "evidence_checked");
  if (
    typeof obj.recommended_next_step !== "string" ||
    !VALID_NEXT_STEPS.has(obj.recommended_next_step as VerdictNextStep)
  ) {
    throw new Error(`Invalid recommended_next_step "${String(obj.recommended_next_step)}"`);
  }
  const verdict = obj.verdict as VerdictValue;
  const recommendedNextStep = obj.recommended_next_step as VerdictNextStep;
  if (verdict === "pass" && (blocking_issues.length > 0 || recommendedNextStep !== "accept")) {
    throw new Error('Reviewer verdict "pass" must have no blocking_issues and recommended_next_step "accept"');
  }
  return {
    verdict,
    score: obj.score,
    blocking_issues,
    non_blocking_issues,
    evidence_checked,
    recommended_next_step: recommendedNextStep,
  };
}

export function parseReviewerVerdict(text: string): ReviewerVerdict | undefined {
  const candidates = extractJsonCandidates(text);
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const candidate = candidates[i];
    if (!candidate) continue;
    try {
      const parsed = JSON.parse(candidate) as unknown;
      return validateReviewerVerdict(parsed);
    } catch {
      // Try the previous candidate block.
    }
  }
  return undefined;
}

export function formatReviewerTaskEnvelope(
  task: string,
  options: {
    contextFiles?: readonly string[];
    readableDirs?: readonly string[];
    allowVerificationCli?: boolean;
    profileId?: string;
  } = {},
): string {
  const toolBoundaryLine = options.allowVerificationCli
    ? `Use read-only file inspection tools and this profile's read-only verification CLIs/analyzers${options.profileId ? ` (${options.profileId})` : ""} without modifying or overwriting original project files. Do NOT edit design or source files.`
    : "Use only read-only file inspection tools and side-effect-free read-only shell commands (e.g. ls, rg, find without -exec/-delete, git status/diff/log/show, unzip -l). Do NOT run write tools or script interpreters.";
  const headerLines = [
    "[Independent Read-Only Reviewer Contract]",
    "You are an independent read-only reviewer in a fresh context.",
    "Evaluate every acceptance criterion against real workspace files, diffs, and concrete evidence.",
    "Do NOT trust unverified claims of completion and do NOT modify workspace files.",
    toolBoundaryLine,
    "Return a single strict JSON object with keys:",
    '  {"verdict": "pass|fail|uncertain", "score": 0.0..1.0, "blocking_issues": [], "non_blocking_issues": [], "evidence_checked": [], "recommended_next_step": "accept|revise|human_review"}',
  ];
  if (options.contextFiles?.length) {
    headerLines.push("", "Required project files to read first:");
    for (const file of options.contextFiles) headerLines.push(`- ${file}`);
  }
  if (options.readableDirs?.length) {
    headerLines.push("", "Additional readable directories:");
    for (const dir of options.readableDirs) headerLines.push(`- ${dir}`);
  }
  headerLines.push("", "Review assignment:", task);
  return headerLines.join("\n");
}

export function formatContextPrefix(options: {
  contextFiles?: readonly string[];
  readableDirs?: readonly string[];
}): string {
  const lines: string[] = [];
  if (options.contextFiles?.length) {
    lines.push("[Required Project Context Files — read these before acting]");
    for (const file of options.contextFiles) lines.push(`- ${file}`);
  }
  if (options.readableDirs?.length) {
    lines.push("[Additional Readable Asset / Reference Directories]");
    for (const dir of options.readableDirs) lines.push(`- ${dir}`);
  }
  return lines.length > 0 ? `${lines.join("\n")}\n\n` : "";
}

/**
 * Protocol-level immutable verdict registry held by the Lead controller.
 * Only messages arriving from an authenticated `reviewer` session may append verdicts;
 * neither the Lead nor any implementer can overwrite or forge a recorded verdict.
 */
export class ReviewerVerdictStore {
  private readonly records: RecordedReviewerVerdict[] = [];
  private readonly byMessageId = new Map<string, RecordedReviewerVerdict>();

  recordFromReviewer(params: {
    messageId: string;
    taskId: string;
    senderSessionId: string;
    senderRole: string;
    verdict: ReviewerVerdict;
    recordedAt: string;
  }): RecordedReviewerVerdict {
    if (params.senderRole !== "reviewer") {
      throw new Error(
        `Protocol violation: only a reviewer session may emit an authoritative verdict (got role="${params.senderRole}")`,
      );
    }
    const existing = this.byMessageId.get(params.messageId);
    if (existing) {
      throw new Error(
        `Protocol violation: verdict for message "${params.messageId}" is immutable and cannot be overwritten`,
      );
    }
    const frozen = Object.freeze({
      id: params.messageId,
      taskId: params.taskId,
      reviewerSessionId: params.senderSessionId,
      recordedAt: params.recordedAt,
      verdict: Object.freeze({
        ...params.verdict,
        blocking_issues: Object.freeze([...params.verdict.blocking_issues]),
        non_blocking_issues: Object.freeze([...params.verdict.non_blocking_issues]),
        evidence_checked: Object.freeze([...params.verdict.evidence_checked]),
      }),
      immutable: true,
    }) as unknown as RecordedReviewerVerdict;
    this.records.push(frozen);
    this.byMessageId.set(params.messageId, frozen);
    return frozen;
  }

  list(taskId?: string): readonly RecordedReviewerVerdict[] {
    return taskId ? this.records.filter((r) => r.taskId === taskId) : [...this.records];
  }

  latestForTask(taskId: string): RecordedReviewerVerdict | undefined {
    for (let i = this.records.length - 1; i >= 0; i -= 1) {
      const rec = this.records[i];
      if (rec?.taskId === taskId) return rec;
    }
    return undefined;
  }

  hasPassingVerdict(taskId: string): boolean {
    return this.latestForTask(taskId)?.verdict.verdict === "pass";
  }

  consecutiveFailsForTask(taskId: string): number {
    let count = 0;
    for (let i = this.records.length - 1; i >= 0; i -= 1) {
      const rec = this.records[i];
      if (rec?.taskId !== taskId) continue;
      if (rec.verdict.verdict === "fail") {
        count += 1;
      } else {
        break;
      }
    }
    return count;
  }

  clear(): void {
    this.records.length = 0;
    this.byMessageId.clear();
  }
}

export const MAX_CONSECUTIVE_REVIEWER_FAILS = 2;

export function inferModelFamily(modelRef: string): string {
  const lower = modelRef.toLowerCase();
  if (lower.includes("claude")) return "claude";
  if (lower.includes("gemini")) return "gemini";
  if (lower.includes("deepseek")) return "deepseek";
  if (lower.includes("kimi") || lower.includes("moonshot") || /\/k3(\b|[-_.])/u.test(lower)) return "kimi";
  if (lower.includes("qwen")) return "qwen";
  if (lower.includes("glm")) return "glm";
  if (lower.includes("gpt") || lower.includes("o1") || lower.includes("o3") || lower.includes("o4")) return "openai";
  const stripped = lower.replace(/^(?:pi|agy):/u, "");
  return stripped.split(/[/:]/u)[0] || "unknown";
}

export interface ReviewerModelCandidate {
  ref: string;
  sawQuota?: boolean;
  unavailableReason?: string;
  localFree?: boolean;
  engine?: "pi" | "agy";
  provider?: string;
}

export interface SuggestReviewerModelsOptions {
  leaderModelRef?: string;
}

export interface ReviewerModelSuggestion {
  models: string[];
  fallbackToLeaderModel: boolean;
}

const WEAK_REVIEWER_MODEL_TOKEN_RE =
  /(?:^|[-_/.:])(?:mini|nano|lite|low|flash|haiku|tiny|small|micro|instant|fast)(?:$|[-_/.:])/iu;

export function isReviewerCandidateUnavailable(
  candidate: Pick<ReviewerModelCandidate, "sawQuota" | "unavailableReason">,
): boolean {
  return Boolean(candidate.sawQuota) || Boolean(candidate.unavailableReason);
}

export function isWeakOrDowngradedReviewerModel(
  candidate: Pick<ReviewerModelCandidate, "ref" | "localFree" | "provider">,
): boolean {
  if (candidate.localFree === true) return true;
  const provider = (candidate.provider ?? extractProviderFromModelRef(candidate.ref) ?? "").toLowerCase();
  if (provider && (provider.includes("local") || provider.includes("ollama") || provider.includes("llama"))) {
    return true;
  }
  const modelId = extractModelIdFromRef(candidate.ref);
  return WEAK_REVIEWER_MODEL_TOKEN_RE.test(modelId);
}

/**
 * Uncompromising reviewer model selection:
 * 1. Pick up to 2 concrete strong models from different model families than the implementer,
 *    excluding unavailable (quota/auth) and weak/lightweight/localFree models.
 * 2. If all cross-family strong models are exhausted/unavailable, NEVER downgrade to weak/local
 *    models; instead fall back to the leader's own strong model (if supplied and available).
 */
export function resolveCrossFamilyReviewerModels(
  implementerModelRef: string | undefined,
  candidates: readonly ReviewerModelCandidate[],
  options: SuggestReviewerModelsOptions = {},
): ReviewerModelSuggestion {
  const implFamily = implementerModelRef ? inferModelFamily(implementerModelRef) : "";
  const seenFamilies = new Set<string>();
  const picked: string[] = [];
  for (const candidate of candidates) {
    if (isReviewerCandidateUnavailable(candidate)) continue;
    if (isWeakOrDowngradedReviewerModel(candidate)) continue;
    const family = inferModelFamily(candidate.ref);
    if (implFamily && family === implFamily) continue;
    if (seenFamilies.has(family)) continue;
    seenFamilies.add(family);
    picked.push(candidate.ref);
    if (picked.length >= 2) break;
  }
  if (picked.length > 0) {
    return { models: picked, fallbackToLeaderModel: false };
  }

  const rawLeaderRef = options.leaderModelRef?.trim();
  if (!rawLeaderRef || rawLeaderRef === "unknown") {
    return { models: [], fallbackToLeaderModel: false };
  }
  const matchedLeader = candidates.find((candidate) => modelRefsMatch(candidate.ref, rawLeaderRef));
  if (matchedLeader) {
    if (isReviewerCandidateUnavailable(matchedLeader) || isWeakOrDowngradedReviewerModel(matchedLeader)) {
      return { models: [], fallbackToLeaderModel: false };
    }
    return { models: [matchedLeader.ref], fallbackToLeaderModel: true };
  }
  if (isWeakOrDowngradedReviewerModel({ ref: rawLeaderRef })) {
    return { models: [], fallbackToLeaderModel: false };
  }
  return { models: [rawLeaderRef], fallbackToLeaderModel: true };
}

/**
 * Picks up to 2 real concrete strong models from a different model family than the implementer,
 * excluding recently quota-exhausted, auth-failed, and weak/downgraded models. When all cross-family
 * strong models are exhausted and `options.leaderModelRef` is provided and available, falls back to
 * `[leaderModelRef]` instead of downgrading to a weak model.
 */
export function suggestCrossFamilyReviewerModels(
  implementerModelRef: string | undefined,
  candidates: readonly ReviewerModelCandidate[],
  options?: SuggestReviewerModelsOptions,
): string[] {
  return resolveCrossFamilyReviewerModels(implementerModelRef, candidates, options).models;
}

export function formatReviewGovernanceReminder(params: {
  policy: "suggest" | "required";
  taskId: string;
  implementerName: string;
  implementerModel?: string;
  implementerProfile?: string;
  recommendedReviewerProfile?: string;
  suggestedReviewerModels: readonly string[];
  fallbackToLeaderModel?: boolean;
}): string {
  const modelHint = formatReviewerModelHint(params.suggestedReviewerModels, params.fallbackToLeaderModel);
  if (params.recommendedReviewerProfile) {
    const profileTag = params.implementerProfile ? ` (profile="${params.implementerProfile}")` : "";
    const avoidDesignNote = params.implementerProfile
      ? ` (do not use writable profile="${params.implementerProfile}" for QC)`
      : "";
    return `\n\n[Swarm Governance — Final-Draft QC Required] Implementer ${params.implementerName}${profileTag} reported results for task "${params.taskId}", and no independent QC reviewer "pass" verdict is recorded yet. Before accepting or delivering the final draft, spawn an independent read-only QC reviewer with role="reviewer" and profile="${params.recommendedReviewerProfile}"${avoidDesignNote} to run full read-only verification and emit an immutable JSON verdict.${modelHint}`;
  }
  if (params.policy === "required") {
    return `\n\n[Swarm Governance — Review Required] Implementer ${params.implementerName} reported results for task "${params.taskId}", and no independent reviewer "pass" verdict is recorded yet. Before closing out this task, spawn an independent read-only reviewer (role="reviewer") to verify real files/diffs.${modelHint}`;
  }
  return `\n\n[Swarm Governance — Review Suggested] Implementer ${params.implementerName} reported results for task "${params.taskId}" with no independent reviewer verdict yet. For substantive code/doc/hardware changes, consider spawning role="reviewer" in a fresh read-only context.${modelHint}`;
}

export function formatQcProfileMismatchNotice(params: {
  taskId: string;
  reviewerProfile: string;
  requiredQcProfile: string;
}): string {
  return `\n\n[Swarm Governance — Dedicated QC Profile Required] Task "${params.taskId}" requires final-draft QC via profile="${params.requiredQcProfile}", but this review ran with profile="${params.reviewerProfile}". Spawn an independent read-only reviewer with role="reviewer" and profile="${params.requiredQcProfile}" before accepting the final deliverable.`;
}

export function formatQcRevisionGuidance(params: {
  taskId: string;
  qcProfile: string;
  designProfile: string;
  blockingIssues: readonly string[];
}): string {
  const issueText =
    params.blockingIssues.length > 0 ? ` Blocking issues: ${params.blockingIssues.slice(0, 5).join("; ")}.` : "";
  return `\n\n[Swarm Governance — Route QC Fixes Back To Design] QC reviewer (profile="${params.qcProfile}") failed task "${params.taskId}".${issueText} Route design/layout fixes back to role="implementer" with profile="${params.designProfile}", then re-verify the revised final draft with role="reviewer" and profile="${params.qcProfile}".`;
}

export function formatReviewerEscalationNotice(params: {
  taskId: string;
  consecutiveFails: number;
  blockingIssues: readonly string[];
}): string {
  const issueText =
    params.blockingIssues.length > 0 ? ` Blocking issues: ${params.blockingIssues.slice(0, 5).join("; ")}.` : "";
  return `\n\n[Swarm Escalation — Reviewer Circuit Open] Task "${params.taskId}" has received ${params.consecutiveFails} consecutive reviewer "fail" verdicts.${issueText} Stop the implementer/reviewer retry loop and escalate to the human user for a decision.`;
}

export function formatReviewerMissingVerdictNotice(params: {
  reviewerName: string;
  taskId: string;
  interruptedSignal?: string;
  suggestedReviewerModels?: readonly string[];
  fallbackToLeaderModel?: boolean;
}): string {
  const interruptText = params.interruptedSignal ? ` Interruption signal detected: ${params.interruptedSignal}.` : "";
  const modelHint = formatReviewerModelHint(params.suggestedReviewerModels ?? [], params.fallbackToLeaderModel);
  return `\n\n[Swarm Governance — Reviewer Turn Ended Without Valid Verdict] Reviewer ${params.reviewerName} (task "${params.taskId}") finished its turn without emitting a valid protocol JSON verdict and is now idle (it will NOT produce further output on its own).${interruptText} Do not wait passively: inspect the reply/error above, then send a follow-up via swarm_bus/session_bus to resume it or spawn a replacement reviewer.${modelHint}`;
}

function formatReviewerModelHint(suggestedReviewerModels: readonly string[], fallbackToLeaderModel?: boolean): string {
  if (suggestedReviewerModels.length === 0) return "";
  if (fallbackToLeaderModel) {
    return ` All cross-family strong reviewer models are exhausted/unavailable; do NOT downgrade to weak/mini/flash/local models — fall back to the leader's own strong model (${suggestedReviewerModels.join(" or ")}) for independent read-only review.`;
  }
  return ` Recommended cross-family strong reviewer model(s): ${suggestedReviewerModels.join(" or ")}.`;
}

function extractProviderFromModelRef(ref: string): string | undefined {
  const trimmed = ref.trim();
  if (trimmed.startsWith("agy:")) return undefined;
  const withoutPi = trimmed.startsWith("pi:") ? trimmed.slice("pi:".length) : trimmed;
  const slash = withoutPi.indexOf("/");
  return slash > 0 ? withoutPi.slice(0, slash) : undefined;
}

function extractModelIdFromRef(ref: string): string {
  const trimmed = ref.trim();
  if (trimmed.startsWith("agy:")) return trimmed.slice("agy:".length);
  const withoutPi = trimmed.startsWith("pi:") ? trimmed.slice("pi:".length) : trimmed;
  const slash = withoutPi.indexOf("/");
  return slash >= 0 ? withoutPi.slice(slash + 1) : withoutPi;
}

function modelRefsMatch(a: string, b: string): boolean {
  const norm = (value: string): string => {
    const trimmed = value.trim().toLowerCase();
    if (trimmed.startsWith("pi:") || trimmed.startsWith("agy:")) return trimmed;
    if (trimmed.includes("/")) return `pi:${trimmed}`;
    return trimmed;
  };
  return norm(a) === norm(b);
}

function stringList(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`Reviewer verdict ${field} must be an array of strings`);
  }
  return value as string[];
}
