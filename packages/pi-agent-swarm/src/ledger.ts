import { randomBytes } from "node:crypto";
import {
  appendFile,
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { ensureStorageRoot, SECRET_PATTERNS, WORKER_RECYCLING_DIRECTORY } from "./context-recycling.js";

const gzipAsync = promisify(gzip);

/**
 * Hard privacy & audit invariants (S0):
 * - NEVER write invite tokens, full prompts, message bodies, or raw user inputs.
 * - Only record lengths (`chars`), summaries/codes, timings, and structured usage metrics.
 * - Files older than `retentionDays` are archived as `.jsonl.gz` on startup, never deleted.
 */
export const FORBIDDEN_LEDGER_KEYS = new Set([
  "invite",
  "prompt",
  "body",
  "userInput",
  "user_input",
  "content",
  "message",
  "text",
  "secret",
  "kickoffCapability",
  "kickoff_capability",
]);

export const DEFAULT_ORG_VERSION = "v0-star";
const LEDGER_DATE_FILE_RE = /^(\d{4})(\d{2})(\d{2})\.jsonl$/u;

export type SwarmEngineKind = "pi" | "agy";
export type SwarmLedgerRole = "lead" | "implementer" | "researcher" | "reviewer";

export interface SwarmLedgerUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
  costUsd?: number;
}

export interface SwarmLedgerSettings {
  enabled: boolean;
  retentionDays: number;
}

export const DEFAULT_LEDGER_SETTINGS: Readonly<SwarmLedgerSettings> = Object.freeze({
  enabled: true,
  retentionDays: 30,
});

export type SwarmLedgerEventName =
  | "spawn_requested"
  | "spawn_ready"
  | "task_sent"
  | "reply"
  | "handoff_published"
  | "handoff_accepted"
  | "verdict"
  | "join"
  | "approval_requested"
  | "approval_received"
  | "run_completed"
  | "run_failed"
  | "run_escalated"
  | "mission_started"
  | "mission_timeout"
  | "mission_completed"
  | "leader_budget_expanded";

export interface SwarmLedgerBaseEvent {
  ts?: string;
  event: SwarmLedgerEventName;
  task_id: string;
  org_version?: string;
  role: SwarmLedgerRole;
  profile?: string;
  engine?: SwarmEngineKind;
  model: string;
  usage?: SwarmLedgerUsage;
}

export type SwarmLedgerEventInput =
  | (SwarmLedgerBaseEvent & {
      event: "spawn_requested";
      direction: string;
      allowRequests: boolean;
      contextRecycling: boolean;
      parent_task_id?: string;
    })
  | (SwarmLedgerBaseEvent & {
      event: "spawn_ready";
      session_id: string;
      ready_ms: number;
    })
  | (SwarmLedgerBaseEvent & {
      event: "task_sent";
      chars: number;
      mode: "kickoff" | "notify" | "request" | "reply";
    })
  | (SwarmLedgerBaseEvent & {
      event: "reply";
      chars: number;
      mode: "reply";
      sawQuota?: boolean;
    })
  | (SwarmLedgerBaseEvent & {
      event: "handoff_published";
      generation: number;
      lineage_id: string;
    })
  | (SwarmLedgerBaseEvent & {
      event: "handoff_accepted";
      accepted: boolean;
      reason?: string;
    })
  | (SwarmLedgerBaseEvent & {
      event: "verdict";
      verdict: "pass" | "fail" | "uncertain";
      source: string;
      score?: number;
    })
  | (SwarmLedgerBaseEvent & {
      event: "join";
      expected: number;
      received: number;
      timed_out: number;
    })
  | (SwarmLedgerBaseEvent & {
      event: "approval_requested";
      action: string;
      irreversible: boolean;
    })
  | (SwarmLedgerBaseEvent & {
      event: "approval_received";
      approved: boolean;
      by: string;
    })
  | (SwarmLedgerBaseEvent & {
      event: "run_completed";
      tokens: number | null;
      wallclock_ms: number;
      cost_usd: number | null;
      stop_reason: string;
      idle_ms?: number;
    })
  | (SwarmLedgerBaseEvent & {
      event: "run_failed";
      error_class: string;
      retryable: boolean;
    })
  | (SwarmLedgerBaseEvent & {
      event: "run_escalated";
      reason: string;
      budget_left: Record<string, number | null>;
    })
  | (SwarmLedgerBaseEvent & {
      event: "mission_started";
      estimated_minutes: number;
      requested_minutes: number;
      clamped: boolean;
      goal_chars: number;
    })
  | (SwarmLedgerBaseEvent & {
      event: "mission_timeout";
      stage: "converging" | "final_wrap_up";
      elapsed_ms: number;
      in_flight_workers: number;
    })
  | (SwarmLedgerBaseEvent & {
      event: "mission_completed";
      outcome: "achieved" | "with_residuals" | "handoff";
      final_state: "completed" | "auto_completed" | "closed_by_handoff";
      elapsed_ms: number;
      residual_count: number;
    })
  | (SwarmLedgerBaseEvent & {
      event: "leader_budget_expanded";
      generation: number;
      source: "model" | "user_command";
      previous_max_replacements: number | null;
      new_max_replacements: number | null;
      unlimited: boolean;
      reason_chars: number;
    });

export function ledgerDirectoryForProject(projectRoot: string): string {
  const root = resolve(projectRoot);
  return join(root, WORKER_RECYCLING_DIRECTORY, "ledger");
}

export function formatLedgerDate(date: Date): string {
  const year = String(date.getFullYear());
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}${month}${day}`;
}

export function ledgerFilePathForDate(projectRoot: string, date = new Date()): string {
  return join(ledgerDirectoryForProject(projectRoot), `${formatLedgerDate(date)}.jsonl`);
}

export function sanitizeLedgerRecord(input: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (FORBIDDEN_LEDGER_KEYS.has(key)) {
      throw new Error(`Pi Agent Swarm ledger forbids sensitive key "${key}"`);
    }
    if (value === undefined) continue;
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      clean[key] = sanitizeLedgerRecord(value as Record<string, unknown>);
      continue;
    }
    if (Array.isArray(value)) {
      clean[key] = value.map((item) =>
        item !== null && typeof item === "object" && !Array.isArray(item)
          ? sanitizeLedgerRecord(item as Record<string, unknown>)
          : item,
      );
      continue;
    }
    clean[key] = value;
  }
  const serialized = JSON.stringify(clean);
  if (SECRET_PATTERNS.some((pattern) => pattern.test(serialized))) {
    throw new Error("Pi Agent Swarm ledger entry contains secret material");
  }
  return clean;
}

export class SwarmLedger {
  private queue: Promise<void> = Promise.resolve();
  private readonly archivedRoots = new Set<string>();
  private lastError: string | undefined;

  constructor(private readonly now: () => number = Date.now) {}

  getLastError(): string | undefined {
    return this.lastError;
  }

  record(projectRoot: string, settings: SwarmLedgerSettings, event: SwarmLedgerEventInput): void {
    if (!settings.enabled) return;
    const timestampMs = this.now();
    const date = new Date(timestampMs);
    const fullRecord: Record<string, unknown> = {
      ...event,
      ts: event.ts ?? date.toISOString(),
      org_version: event.org_version ?? DEFAULT_ORG_VERSION,
      profile: event.profile ?? "default",
      engine: event.engine ?? "pi",
    };
    const sanitized = sanitizeLedgerRecord(fullRecord);
    const line = `${JSON.stringify(sanitized)}\n`;
    const resolvedRoot = resolve(projectRoot);
    const shouldArchive = !this.archivedRoots.has(resolvedRoot);
    if (shouldArchive) this.archivedRoots.add(resolvedRoot);

    this.enqueue(async () => {
      try {
        const ledgerDir = await ensurePrivateLedgerDirectory(resolvedRoot);
        if (shouldArchive) {
          await archiveExpiredLedgerFiles(ledgerDir, settings.retentionDays, timestampMs).catch(() => undefined);
        }
        const filePath = join(ledgerDir, `${formatLedgerDate(date)}.jsonl`);
        assertOwnedLedgerFile(ledgerDir, filePath);
        await appendFile(filePath, line, { encoding: "utf8", mode: 0o600 });
        await chmod(filePath, 0o600).catch(() => undefined);
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error);
      }
    });
  }

  archiveNow(projectRoot: string, settings: SwarmLedgerSettings): Promise<number> {
    if (!settings.enabled) return Promise.resolve(0);
    const timestampMs = this.now();
    const resolvedRoot = resolve(projectRoot);
    let archived = 0;
    const task = this.enqueue(async () => {
      const ledgerDir = ledgerDirectoryForProject(resolvedRoot);
      const exists = await lstat(ledgerDir)
        .then((s) => s.isDirectory() && !s.isSymbolicLink())
        .catch(() => false);
      if (!exists) return;
      archived = await archiveExpiredLedgerFiles(ledgerDir, settings.retentionDays, timestampMs);
    });
    return task.then(() => archived);
  }

  async flush(): Promise<void> {
    await this.queue;
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const next = this.queue.then(operation, operation);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}

async function ensurePrivateLedgerDirectory(projectRoot: string): Promise<string> {
  const storageRoot = resolve(projectRoot, WORKER_RECYCLING_DIRECTORY);
  await ensureStorageRoot({ root: storageRoot });
  const ledgerDir = join(storageRoot, "ledger");
  try {
    const info = await lstat(ledgerDir);
    if (info.isSymbolicLink()) throw new Error("Pi Agent Swarm ledger directory is a symbolic link");
    if (!info.isDirectory()) throw new Error("Pi Agent Swarm ledger path is not a directory");
    assertCurrentUser(info.uid);
    if ((info.mode & 0o777) !== 0o700) await chmod(ledgerDir, 0o700);
  } catch (error) {
    if (!isMissing(error)) throw error;
    await mkdir(ledgerDir, { recursive: true, mode: 0o700 });
    await chmod(ledgerDir, 0o700);
  }
  const realDir = await realpath(ledgerDir);
  const resolvedInfo = await stat(realDir);
  assertCurrentUser(resolvedInfo.uid);
  return ledgerDir;
}

async function archiveExpiredLedgerFiles(ledgerDir: string, retentionDays: number, nowMs: number): Promise<number> {
  if (!Number.isInteger(retentionDays) || retentionDays < 1) return 0;
  const entries = await readdir(ledgerDir, { withFileTypes: true }).catch(() => []);
  const cutoffMs = nowMs - retentionDays * 24 * 60 * 60 * 1000;
  let archivedCount = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = LEDGER_DATE_FILE_RE.exec(entry.name);
    if (!match) continue;
    const fileDateMs = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 23, 59, 59, 999).getTime();
    if (fileDateMs >= cutoffMs) continue;
    const sourcePath = join(ledgerDir, entry.name);
    const gzPath = `${sourcePath}.gz`;
    assertOwnedLedgerFile(ledgerDir, sourcePath);
    assertOwnedLedgerFile(ledgerDir, gzPath);
    const raw = await readFile(sourcePath);
    const compressed = await gzipAsync(raw);
    const tempPath = join(ledgerDir, `.${basename(gzPath)}.${randomBytes(6).toString("hex")}.tmp`);
    await writeFile(tempPath, compressed, { mode: 0o600, flag: "wx" });
    try {
      await rename(tempPath, gzPath);
      await chmod(gzPath, 0o600).catch(() => undefined);
      await rm(sourcePath, { force: true });
      archivedCount += 1;
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }
  return archivedCount;
}

function assertOwnedLedgerFile(ledgerDir: string, candidate: string): void {
  const rel = relative(resolve(ledgerDir), resolve(candidate));
  if (!rel || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\")) {
    throw new Error("Pi Agent Swarm ledger file escapes its directory");
  }
}

function assertCurrentUser(uid: number): void {
  if (typeof process.getuid !== "function") return;
  if (uid !== process.getuid()) throw new Error("Pi Agent Swarm ledger directory is owned by another user");
}

function isMissing(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}
