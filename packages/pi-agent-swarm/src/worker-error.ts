import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { isRecord } from "./internal-utils.js";
import { parseModelRef } from "./model-catalog.js";

export type WorkerErrorCategory =
  | "quota_exhausted"
  | "auth_error"
  | "rate_limited"
  | "context_overflow"
  | "provider_error"
  | "aborted"
  | "runtime_error";

export type WorkerErrorScope = "provider" | "model" | "turn";

export interface ParsedSwarmErrorSignal {
  category: WorkerErrorCategory;
  stopReason?: string;
  model?: string;
  provider?: string;
  scope?: WorkerErrorScope;
  rawSignal: string;
}

export type ExitDiagnosticCategory = WorkerErrorCategory | "worker_crashed" | "silent_stall";

export interface WorkerExitDiagnostic {
  path: string;
  schemaVersion?: number;
  fileName?: string;
  exitCode?: number;
  signal?: string;
  category?: ExitDiagnosticCategory;
  reason?: string;
  tailExcerpt?: string;
  endedAt?: string;
  launchId?: string;
  workerName?: string;
  sessionId?: string;
}

const VALID_ERROR_CATEGORIES = new Set<WorkerErrorCategory>([
  "quota_exhausted",
  "auth_error",
  "rate_limited",
  "context_overflow",
  "provider_error",
  "aborted",
  "runtime_error",
]);

const VALID_EXIT_DIAGNOSTIC_CATEGORIES = new Set<ExitDiagnosticCategory>([
  ...VALID_ERROR_CATEGORIES,
  "worker_crashed",
  "silent_stall",
]);

const VALID_ERROR_SCOPES = new Set<WorkerErrorScope>(["provider", "model", "turn"]);

const QUOTA_PATTERNS: readonly RegExp[] = [
  /(?:(?:http|status|code|error)\s*[:=#]?\s*402\b|^\s*402\b|\b402\s+(?:payment|quota|insufficient|balance|billing|error))/iu,
  /\bpayment\s+required\b/iu,
  /\binsufficient[\s_-]*(?:balance|quota|credits?|funds)\b/iu,
  /\bquota[\s_-]*(?:exceeded|exhausted|limit|depleted)\b/iu,
  /\bout\s+of\s+quota\b/iu,
  /\bcredits?\s+(?:exhausted|depleted|insufficient|exceeded|limit)\b/iu,
  /\bbilling(?:[\s_-]+(?:error|limit|hard[\s_-]+limit|inactive|suspended|issue|disabled|required))?\b/iu,
  /额度(?:耗尽|不足|已用完)|余额不足|配额(?:耗尽|不足)|账户欠费|欠费/u,
];

const AUTH_PATTERNS: readonly RegExp[] = [
  /(?:(?:http|status|code|error)\s*[:=#]?\s*(?:401|403)\b|^\s*(?:401|403)\b|\b(?:401|403)\s+(?:unauthorized|forbidden|invalid|auth|permission|access|error))/iu,
  /\binvalid[\s_-]*api[\s_-]*key\b/iu,
  /\bincorrect[\s_-]*api[\s_-]*key\b/iu,
  /\bapi[\s_-]*key\b[\s\S]{0,40}\b(?:invalid|expired|revoked|missing|disabled|unauthorized)\b/iu,
  /\bunauthorized\b|\bunauthenticated\b/iu,
  /\bauthentication[\s_-]*(?:failed|error|required)\b/iu,
  /\bauth[\s_-]*(?:failed|error)\b/iu,
  /\btoken[\s_-]*(?:revoked|expired|invalid)\b|\binvalid[\s_-]*(?:token|credentials?|auth)\b/iu,
  /\bforbidden\b/iu,
  /鉴权失败|认证失败|未授权|秘钥无效|密钥无效|令牌无效|访问被拒绝/u,
];

const RATE_LIMIT_PATTERNS: readonly RegExp[] = [
  /(?:(?:http|status|code|error)\s*[:=#]?\s*429\b|^\s*429\b|\b429\s+(?:too\s+many|rate|limit|error))/iu,
  /\brate[\s_-]*limit(?:ed|ing|s)?\b/iu,
  /\btoo\s+many\s+requests\b/iu,
  /\b(?:rpm|tpm|qps)\b/iu,
  /\b(?:requests|tokens)\s+per\s+minute\b/iu,
  /\bthrottl(?:ed|ing)\b/iu,
  /限流|请求过于频繁|触发频率限制|速率限制/u,
];

const CONTEXT_OVERFLOW_PATTERNS: readonly RegExp[] = [
  /\bcontext[\s_-]*length[\s_-]*exceeded\b/iu,
  /\bmax(?:imum)?[\s_-]*context\b/iu,
  /\bcontext[\s_-]*window\b[\s\S]{0,30}\b(?:exceed(?:ed)?|overflow|limit|too\s+long|full)\b/iu,
  /\bcontext[\s_-]*overflow\b/iu,
  /\btoken[\s_-]*limit\b/iu,
  /\btoo\s+many\s+tokens\b/iu,
  /\b(?:prompt|input)\s+(?:is\s+)?too\s+long\b/iu,
  /\bexceeds?\s+the\s+(?:model'?s\s+)?(?:max(?:imum)?\s+)?(?:context|token)/iu,
  /上下文超限|上下文过长|超出上下文|超过最大上下文|输入过长/u,
];

const PROVIDER_ERROR_PATTERNS: readonly RegExp[] = [
  /(?:(?:http|status|code|error)\s*[:=#]?\s*(?:500|502|503|504|529)\b|^\s*(?:500|502|503|504|529)\b|\b(?:500|502|503|504|529)\s+(?:internal|bad|service|gateway|overloaded|upstream|error))/iu,
  /\boverloaded\b/iu,
  /\bbad\s+gateway\b/iu,
  /\bservice\s+unavailable\b/iu,
  /\bgateway\s+timeout\b/iu,
  /\binternal\s+server\s+error\b/iu,
  /\bupstream\b/iu,
  /\b(?:econnreset|etimedout|econnrefused|epipe|enotfound|ehostunreach)\b/iu,
  /\bsocket\s+hang\s+up\b/iu,
  /\bconnection\s+(?:reset|refused|closed|terminated)\b/iu,
  /\bfetch\s+failed\b|\bnetwork\s+error\b/iu,
  /\btimed?\s*out\b/iu,
  /服务不可用|网关超时|上游错误|连接重置/u,
];

const ABORTED_PATTERNS: readonly RegExp[] = [/\b(?:aborted|cancelled|canceled)\b/iu, /用户中断|已中止|已取消/u];

const URGENT_SIGNAL_MARKERS = [
  "[SWARM_SIGNAL:QUOTA_EXHAUSTED]",
  "[SWARM_SIGNAL:WORKER_TURN_INTERRUPTED",
  "[SWARM_SIGNAL:WORKER_CRASHED",
  "[SWARM_SIGNAL:WORKER_DISCONNECTED",
] as const;

const MAX_EXIT_FILES_TO_SCAN = 200;
const MAX_EXIT_FILE_BYTES = 65_536;

export function classifyWorkerError(params: {
  stopReason?: string;
  errorMessage?: string;
  aborted?: boolean;
}): WorkerErrorCategory {
  const message = params.errorMessage?.trim() ?? "";
  if (message) {
    if (matchesAny(message, QUOTA_PATTERNS)) return "quota_exhausted";
    if (matchesAny(message, AUTH_PATTERNS)) return "auth_error";
    if (matchesAny(message, RATE_LIMIT_PATTERNS)) return "rate_limited";
    if (matchesAny(message, CONTEXT_OVERFLOW_PATTERNS)) return "context_overflow";
    if (matchesAny(message, PROVIDER_ERROR_PATTERNS)) return "provider_error";
  }
  if (params.stopReason === "aborted" || params.aborted === true) {
    return "aborted";
  }
  if (message && matchesAny(message, ABORTED_PATTERNS)) {
    return "aborted";
  }
  return "runtime_error";
}

export function sanitizeErrorExcerpt(raw: string, maxChars = 1_200): string {
  // Strip ANSI escape sequences and non-printable control characters while preserving tabs/newlines.
  let text = raw
    // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI CSI sanitization
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, "")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control character stripping
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "");

  // Redact Bearer / Basic authorization tokens (including short non-empty values, idempotent on [REDACTED]).
  text = text.replace(/\b(Bearer)\s+(?!\[REDACTED(?:_KEY)?\])[A-Za-z0-9._~+/=-]+/giu, "$1 [REDACTED]");
  text = text.replace(/\b(Basic)\s+(?!\[REDACTED(?:_KEY)?\])[A-Za-z0-9+/=]+/giu, "$1 [REDACTED]");

  // Redact common secret key prefixes (OpenAI/Anthropic/GitHub/Slack/Google/etc.).
  text = text.replace(
    /\b(?:sk|pk|rk|ak|ghp|gho|ghu|ghs|glpat|xox[baprs]|AIza)[-_A-Za-z0-9]{12,}\b/gu,
    "[REDACTED_KEY]",
  );

  // Redact key=value / "api_key": "..." / bare token=... / "token": "..." credential snippets
  // (including short 1-3 char values) while leaving empty strings, Bearer/Basic headers,
  // and natural-language phrases like "token limit" or "max_tokens: 4096" intact.
  text = text.replace(
    /((?<![A-Za-z0-9_-])["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret[_-]?key|auth[_-]?token|authorization|x-api-key|token)["']?\s*[:=]\s*["']?)((?!\[REDACTED(?:_KEY)?\]|(?:Bearer|Basic)(?:\s|$))[^\s"',;}\])]+)(["']?)/giu,
    "$1[REDACTED]$3",
  );

  text = text.trim();
  if (text.length > maxChars) {
    return `${text.slice(0, Math.max(0, maxChars - 14))}...(truncated)`;
  }
  return text;
}

export function normalizeModelRefForSignal(rawModelRef: string | undefined, engine: "pi" | "agy" = "pi"): string {
  const trimmed = rawModelRef?.trim();
  if (!trimmed || trimmed === "unknown") return "unknown";
  if (trimmed.startsWith("pi:") || trimmed.startsWith("agy:")) return trimmed;
  if (engine === "agy") return `agy:${trimmed}`;
  if (trimmed.includes("/")) return `pi:${trimmed}`;
  return trimmed;
}

export function computeErrorScope(
  category: WorkerErrorCategory,
  modelRef: string | undefined,
  explicitProvider?: string,
): WorkerErrorScope {
  if (category !== "quota_exhausted" && category !== "auth_error") {
    return "turn";
  }
  if (modelRef && modelRef !== "unknown") {
    try {
      const parsed = parseModelRef(modelRef);
      if (parsed.engine === "agy") return "model";
      if (parsed.engine === "pi" && parsed.provider) return "provider";
    } catch {
      // Fall through to explicit provider check.
    }
  }
  if (explicitProvider?.trim()) return "provider";
  return "turn";
}

export function formatWorkerErrorSignal(params: {
  category: WorkerErrorCategory;
  stopReason: string;
  modelRef: string;
  provider?: string;
  scope: WorkerErrorScope;
  errorMessage?: string;
}): string {
  const safeStopReason = sanitizeTagToken(params.stopReason || "error");
  const safeModel = sanitizeTagToken(params.modelRef || "unknown");
  const safeProvider = sanitizeTagToken(params.provider || extractProviderFromRef(params.modelRef) || "none");
  const safeScope = sanitizeTagToken(params.scope);

  const signalLine =
    params.category === "quota_exhausted"
      ? "[SWARM_SIGNAL:QUOTA_EXHAUSTED]"
      : `[SWARM_SIGNAL:WORKER_TURN_INTERRUPTED category=${params.category} stopReason=${safeStopReason}]`;
  const metaLine = `[SWARM_ERROR category=${params.category} stopReason=${safeStopReason} model=${safeModel} provider=${safeProvider} scope=${safeScope}]`;
  const sanitizedError = params.errorMessage ? sanitizeErrorExcerpt(params.errorMessage) : "";

  return [signalLine, metaLine, sanitizedError ? `Error: ${sanitizedError}` : ""].filter(Boolean).join("\n");
}

export function isUrgentWorkerSignal(text: string): boolean {
  for (const marker of URGENT_SIGNAL_MARKERS) {
    if (text.includes(marker)) return true;
  }
  return false;
}

export function parseSwarmErrorSignal(text: string): ParsedSwarmErrorSignal | undefined {
  const signalMatch = /\[SWARM_SIGNAL:[^\]]+\]/u.exec(text);
  const errorMetaMatch = /\[SWARM_ERROR\s+([^\]]+)\]/u.exec(text);
  if (!signalMatch && !errorMetaMatch) return undefined;

  const metaFields = errorMetaMatch?.[1] ? parseKeyValueTokens(errorMetaMatch[1]) : {};
  const signalRaw = signalMatch?.[0] ?? "";
  const signalBody = signalRaw.slice("[SWARM_SIGNAL:".length, -1).trim();
  const signalFields = parseKeyValueTokens(signalBody);

  let category: WorkerErrorCategory | undefined;
  const rawCategory = metaFields.category ?? signalFields.category;
  if (rawCategory && VALID_ERROR_CATEGORIES.has(rawCategory as WorkerErrorCategory)) {
    category = rawCategory as WorkerErrorCategory;
  } else if (signalRaw.includes("QUOTA_EXHAUSTED")) {
    category = "quota_exhausted";
  } else if (signalRaw.startsWith("[SWARM_SIGNAL:WORKER_TURN_INTERRUPTED")) {
    const errorLine = extractErrorLine(text);
    category = classifyWorkerError({
      stopReason: metaFields.stopReason ?? signalFields.stopReason,
      errorMessage: errorLine,
    });
  }

  if (!category) return undefined;

  const stopReason = metaFields.stopReason ?? signalFields.stopReason;
  const model = metaFields.model && metaFields.model !== "unknown" ? metaFields.model : undefined;
  const provider = metaFields.provider && metaFields.provider !== "none" ? metaFields.provider : undefined;
  const rawScope = metaFields.scope;
  const scope =
    rawScope && VALID_ERROR_SCOPES.has(rawScope as WorkerErrorScope) ? (rawScope as WorkerErrorScope) : undefined;

  return {
    category,
    ...(stopReason ? { stopReason } : {}),
    ...(model ? { model } : {}),
    ...(provider ? { provider } : {}),
    ...(scope ? { scope } : {}),
    rawSignal: signalRaw || errorMetaMatch?.[0] || "",
  };
}

export async function readWorkerExitDiagnostic(
  logDir: string,
  target: { launchId?: string; name?: string; sessionId: string },
): Promise<WorkerExitDiagnostic | undefined> {
  const trimmedDir = logDir.trim();
  if (!trimmedDir) return undefined;
  let names: string[];
  try {
    names = await readdir(trimmedDir);
  } catch {
    return undefined;
  }

  const exitFiles = names.filter((entry) => entry.endsWith(".exit.json")).slice(0, MAX_EXIT_FILES_TO_SCAN);
  if (exitFiles.length === 0) return undefined;

  const normalizedName = target.name ? normalizeStemToken(target.name) : undefined;

  let best: { score: number; mtimeMs: number; diagnostic: WorkerExitDiagnostic } | undefined;

  for (const fileName of exitFiles) {
    const stem = fileName.slice(0, -".exit.json".length);
    const fullPath = join(trimmedDir, fileName);
    let fileStat: Awaited<ReturnType<typeof stat>>;
    try {
      fileStat = await stat(fullPath);
      if (!fileStat.isFile() || fileStat.size > MAX_EXIT_FILE_BYTES) continue;
    } catch {
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(fullPath, "utf8"));
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;

    // Strictly require schemaVersion === 1 (reject missing or unsupported schemaVersion).
    if (parsed.schemaVersion !== 1) continue;
    const schemaVersion = 1;

    const jsonLaunchId = readOptionalString(parsed.launchId ?? parsed.launch_id);
    const jsonSessionId = readOptionalString(parsed.sessionId ?? parsed.session_id);
    const jsonName = readOptionalString(parsed.workerName ?? parsed.worker_name ?? parsed.name);

    // Strict identity-conflict veto: never let a diagnostic from a different launchId or sessionId match.
    if (target.launchId && jsonLaunchId && jsonLaunchId !== target.launchId) continue;
    if (target.sessionId && jsonSessionId && jsonSessionId !== target.sessionId) continue;

    // Strict tiered scoring: launchId match > sessionId match > workerName match (only with no ID conflict).
    let score = 0;
    if (target.launchId && jsonLaunchId === target.launchId) {
      score = 105;
    } else if (target.launchId && stem === target.launchId) {
      score = 100;
    } else if (target.launchId && stem.includes(target.launchId)) {
      score = 90;
    } else if (target.sessionId && jsonSessionId === target.sessionId) {
      score = 85;
    } else if (target.sessionId && stem === target.sessionId) {
      score = 80;
    } else if (target.sessionId && stem.includes(target.sessionId)) {
      score = 70;
    } else if (target.name && jsonName === target.name) {
      score = 25;
    } else if (
      target.name &&
      (stem === target.name || (normalizedName && normalizeStemToken(stem) === normalizedName))
    ) {
      score = 20;
    } else if (
      target.name &&
      (stem.includes(target.name) || (normalizedName && normalizeStemToken(stem).includes(normalizedName)))
    ) {
      score = 10;
    }

    if (score === 0) continue;

    const exitCode =
      typeof parsed.exitCode === "number" && Number.isFinite(parsed.exitCode)
        ? parsed.exitCode
        : typeof parsed.exit_code === "number" && Number.isFinite(parsed.exit_code)
          ? parsed.exit_code
          : typeof parsed.code === "number" && Number.isFinite(parsed.code)
            ? parsed.code
            : undefined;
    const rawCategory = readOptionalString(parsed.category);
    const category =
      rawCategory && VALID_EXIT_DIAGNOSTIC_CATEGORIES.has(rawCategory as ExitDiagnosticCategory)
        ? (rawCategory as ExitDiagnosticCategory)
        : undefined;
    const rawReason = readOptionalString(parsed.reason ?? parsed.error);
    const rawTail = readOptionalString(parsed.tailExcerpt ?? parsed.tail_excerpt ?? parsed.tail ?? parsed.stderrTail);
    const diagFileName = readOptionalString(parsed.fileName ?? parsed.file_name);
    const diagSignal = readOptionalString(parsed.signal);
    const endedAt = readOptionalString(parsed.endedAt ?? parsed.ended_at);

    const diagnostic: WorkerExitDiagnostic = {
      path: fullPath,
      ...(schemaVersion !== undefined ? { schemaVersion } : {}),
      ...(diagFileName ? { fileName: diagFileName } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(diagSignal ? { signal: diagSignal } : {}),
      ...(category ? { category } : {}),
      ...(rawReason ? { reason: sanitizeErrorExcerpt(rawReason, 400) } : {}),
      ...(rawTail ? { tailExcerpt: sanitizeErrorExcerpt(rawTail, 900) } : {}),
      ...(endedAt ? { endedAt } : {}),
      ...(jsonLaunchId ? { launchId: jsonLaunchId } : {}),
      ...(jsonName ? { workerName: jsonName } : {}),
      ...(jsonSessionId ? { sessionId: jsonSessionId } : {}),
    };

    if (!best || score > best.score || (score === best.score && fileStat.mtimeMs > best.mtimeMs)) {
      best = { score, mtimeMs: fileStat.mtimeMs, diagnostic };
    }
  }

  return best?.diagnostic;
}

export function formatWorkerDisappearanceAlert(params: {
  kind: "worker_crashed" | "worker_disconnected";
  sessionId: string;
  workerName?: string;
  role: string;
  profile: string;
  model: string;
  taskId: string;
  releasedLeases: readonly string[];
  diagnostic?: WorkerExitDiagnostic;
}): string {
  const signalLine =
    params.kind === "worker_crashed"
      ? `[SWARM_SIGNAL:WORKER_CRASHED category=worker_crashed exitCode=${params.diagnostic?.exitCode ?? "unknown"}]`
      : "[SWARM_SIGNAL:WORKER_DISCONNECTED category=worker_disconnected]";

  const lines = [
    signalLine,
    `Worker ${params.workerName ?? params.sessionId} (${params.sessionId}) disappeared from the swarm bus unexpectedly.`,
    `Task: ${params.taskId} | Role: ${params.role} | Profile: ${params.profile} | Model: ${params.model}`,
    `Released resource leases: ${params.releasedLeases.length > 0 ? params.releasedLeases.join(", ") : "none"}`,
  ];

  if (params.diagnostic) {
    const diagParts: string[] = [];
    if (params.diagnostic.exitCode !== undefined) diagParts.push(`exitCode=${params.diagnostic.exitCode}`);
    if (params.diagnostic.signal) diagParts.push(`signal=${params.diagnostic.signal}`);
    if (params.diagnostic.category) diagParts.push(`category=${params.diagnostic.category}`);
    if (params.diagnostic.reason) diagParts.push(`reason=${params.diagnostic.reason}`);
    if (params.diagnostic.fileName) diagParts.push(`file=${params.diagnostic.fileName}`);
    if (params.diagnostic.endedAt) diagParts.push(`endedAt=${params.diagnostic.endedAt}`);
    if (diagParts.length > 0) {
      lines.push(`Exit diagnostic: ${diagParts.join(" | ")}`);
    }
    if (params.diagnostic.tailExcerpt) {
      lines.push(`Log tail excerpt:\n${params.diagnostic.tailExcerpt}`);
    }
  }

  lines.push(
    "Action required: inspect the failure cause above and decide next steps (do NOT blindly re-dispatch the exact same failed configuration).",
  );
  return lines.join("\n");
}

function matchesAny(text: string, patterns: readonly RegExp[]): boolean {
  for (const pattern of patterns) {
    if (pattern.test(text)) return true;
  }
  return false;
}

function sanitizeTagToken(value: string): string {
  return value.trim().replace(/[\s\]]+/gu, "_") || "unknown";
}

function extractProviderFromRef(modelRef: string): string | undefined {
  if (!modelRef || modelRef === "unknown") return undefined;
  try {
    const parsed = parseModelRef(modelRef);
    return parsed.engine === "pi" ? parsed.provider : undefined;
  } catch {
    return undefined;
  }
}

function parseKeyValueTokens(segment: string): Record<string, string> {
  const result: Record<string, string> = {};
  const tokenRe = /\b([A-Za-z_][A-Za-z0-9_]*)=([^\s\]]+)/gu;
  for (const match of segment.matchAll(tokenRe)) {
    const key = match[1];
    const value = match[2];
    if (key && value) result[key] = value;
  }
  return result;
}

function extractErrorLine(text: string): string | undefined {
  const match = /^Error:\s*(.+)$/mu.exec(text);
  return match?.[1]?.trim();
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function normalizeStemToken(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
}
