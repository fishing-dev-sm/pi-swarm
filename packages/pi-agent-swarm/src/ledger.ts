import { randomBytes } from "node:crypto";
import { appendFile, chmod, lstat, mkdir, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { ensureStorageRoot, SECRET_PATTERNS, WORKER_RECYCLING_DIRECTORY } from "./context-recycling.js";
import { errorMessage, isMissingError, writeFileAtomic } from "./internal-utils.js";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

/**
 * Hard privacy & audit invariants (S0):
 * - NEVER write invite tokens, full prompts, message bodies, or raw user inputs.
 * - Only record lengths (`chars`), summaries/codes, timings, and structured usage metrics.
 * - Files older than `retentionDays` are archived as `.jsonl.gz` on startup/day-rollover, never deleted.
 */
export const FORBIDDEN_LEDGER_KEYS = new Set(
  "invite prompt body userInput user_input content message text secret kickoffCapability kickoff_capability".split(" "),
);
const FORBIDDEN_LEDGER_KEYS_LOWER = new Set([...FORBIDDEN_LEDGER_KEYS].map((k) => k.toLowerCase()));
const EXTRA_SECRET_PATTERN = /PI_SWARM_MCP_TOKEN/iu;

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
      /** Bounded structured error code (e.g. ENOENT, ECONNRESET, delivery_failed); never raw message text. */
      error_code?: string;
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
  return join(resolve(projectRoot), WORKER_RECYCLING_DIRECTORY, "ledger");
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

function sanitizeLedgerValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    // INV-30: Deeply recurse through arbitrary nested arrays so nested objects never bypass FORBIDDEN_LEDGER_KEYS.
    return value.map((item) => sanitizeLedgerValue(item));
  }
  if (value !== null && typeof value === "object") {
    const clean: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_LEDGER_KEYS.has(key) || FORBIDDEN_LEDGER_KEYS_LOWER.has(key.toLowerCase())) {
        throw new Error(`Pi Agent Swarm ledger forbids sensitive key "${key}"`);
      }
      if (entry === undefined) continue;
      clean[key] = sanitizeLedgerValue(entry);
    }
    return clean;
  }
  return value;
}

function sanitizeAndSerializeLedgerRecord(input: Record<string, unknown>): {
  clean: Record<string, unknown>;
  serialized: string;
} {
  const clean = sanitizeLedgerValue(input) as Record<string, unknown>;
  const serialized = JSON.stringify(clean);
  if (EXTRA_SECRET_PATTERN.test(serialized) || SECRET_PATTERNS.some((pattern) => pattern.test(serialized))) {
    throw new Error("Pi Agent Swarm ledger entry contains secret material");
  }
  return { clean, serialized };
}

export function sanitizeLedgerRecord(input: Record<string, unknown>): Record<string, unknown> {
  return sanitizeAndSerializeLedgerRecord(input).clean;
}

interface PendingLedgerBatch {
  resolvedRoot: string;
  dateKey: string;
  lines: string[];
  retentionDays: number;
  timestampMs: number;
  shouldArchive: boolean;
}

export class SwarmLedger {
  private queue: Promise<void> = Promise.resolve();
  // INV-39: Track last archived day per root so long-lived processes archive after day rollover.
  private readonly archivedRootDates = new Map<string, string>();
  private readonly verifiedDirs = new Map<string, string>();
  private readonly chmoddedFiles = new Set<string>();
  private readonly pendingBatches = new Map<string, PendingLedgerBatch>();
  private drainScheduled = false;
  private lastError: string | undefined;

  constructor(private readonly now: () => number = Date.now) {}

  getLastError(): string | undefined {
    return this.lastError;
  }

  record(projectRoot: string, settings: SwarmLedgerSettings, event: SwarmLedgerEventInput): void {
    if (!settings.enabled) return;
    const timestampMs = this.now();
    const clockDate = new Date(timestampMs);
    const ts = event.ts ?? clockDate.toISOString();
    // INV-39: Route explicit event.ts to its corresponding date file rather than the current clock date.
    const parsedTs = event.ts !== undefined ? Date.parse(event.ts) : Number.NaN;
    const recordDate = Number.isFinite(parsedTs) ? new Date(parsedTs) : clockDate;
    const fullRecord: Record<string, unknown> = {
      ...event,
      ts,
      org_version: event.org_version ?? DEFAULT_ORG_VERSION,
      profile: event.profile ?? "default",
      engine: event.engine ?? "pi",
    };
    const { serialized } = sanitizeAndSerializeLedgerRecord(fullRecord);
    const line = `${serialized}\n`;
    const resolvedRoot = resolve(projectRoot);
    const todayKey = formatLedgerDate(clockDate);
    const recordDateKey = formatLedgerDate(recordDate);
    const shouldArchive = this.archivedRootDates.get(resolvedRoot) !== todayKey;
    if (shouldArchive) this.archivedRootDates.set(resolvedRoot, todayKey);

    const batchKey = `${resolvedRoot}\0${recordDateKey}`;
    const existing = this.pendingBatches.get(batchKey);
    if (existing) {
      existing.lines.push(line);
      if (shouldArchive) {
        existing.shouldArchive = true;
        existing.retentionDays = settings.retentionDays;
        existing.timestampMs = timestampMs;
      }
    } else {
      this.pendingBatches.set(batchKey, {
        resolvedRoot,
        dateKey: recordDateKey,
        lines: [line],
        retentionDays: settings.retentionDays,
        timestampMs,
        shouldArchive,
      });
    }

    if (!this.drainScheduled) {
      this.drainScheduled = true;
      queueMicrotask(() => this.drainPending());
    }
  }

  archiveNow(projectRoot: string, settings: SwarmLedgerSettings): Promise<number> {
    if (!settings.enabled) return Promise.resolve(0);
    this.drainPending();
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
      this.archivedRootDates.set(resolvedRoot, formatLedgerDate(new Date(timestampMs)));
    });
    return task.then(() => archived);
  }

  async flush(): Promise<void> {
    this.drainPending();
    await this.queue;
  }

  private drainPending(): void {
    this.drainScheduled = false;
    if (this.pendingBatches.size === 0) return;
    const batches = [...this.pendingBatches.values()];
    this.pendingBatches.clear();

    this.enqueue(async () => {
      for (const batch of batches) {
        try {
          const payload = batch.lines.join("");
          let ledgerDir = this.verifiedDirs.get(batch.resolvedRoot);
          if (!ledgerDir) {
            ledgerDir = await ensurePrivateLedgerDirectory(batch.resolvedRoot);
            this.verifiedDirs.set(batch.resolvedRoot, ledgerDir);
          }
          if (batch.shouldArchive) {
            await archiveExpiredLedgerFiles(ledgerDir, batch.retentionDays, batch.timestampMs).catch(() => undefined);
          }
          const filePath = join(ledgerDir, `${batch.dateKey}.jsonl`);
          assertOwnedLedgerFile(ledgerDir, filePath);
          try {
            await appendFile(filePath, payload, { encoding: "utf8", mode: 0o600 });
          } catch (appendErr) {
            if (!isMissingError(appendErr)) throw appendErr;
            // Directory was removed externally; revalidate and recreate once.
            this.verifiedDirs.delete(batch.resolvedRoot);
            this.chmoddedFiles.delete(filePath);
            ledgerDir = await ensurePrivateLedgerDirectory(batch.resolvedRoot);
            this.verifiedDirs.set(batch.resolvedRoot, ledgerDir);
            await appendFile(filePath, payload, { encoding: "utf8", mode: 0o600 });
          }
          if (!this.chmoddedFiles.has(filePath)) {
            await chmod(filePath, 0o600).catch(() => undefined);
            this.chmoddedFiles.add(filePath);
          }
        } catch (error) {
          this.verifiedDirs.delete(batch.resolvedRoot);
          this.lastError = errorMessage(error);
        }
      }
    });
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
    if (!isMissingError(error)) throw error;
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
    let gzPath = `${sourcePath}.gz`;
    assertOwnedLedgerFile(ledgerDir, sourcePath);
    assertOwnedLedgerFile(ledgerDir, gzPath);
    let payloadToCompress = await readFile(sourcePath);

    // INV-39: Never silently overwrite an existing .jsonl.gz archive; merge prior entries or allocate a unique name.
    const existingGz = await readFile(gzPath).catch((error) => {
      if (isMissingError(error)) return undefined;
      throw error;
    });
    if (existingGz !== undefined) {
      try {
        const previous = await gunzipAsync(existingGz);
        const needsNewline = previous.length > 0 && previous[previous.length - 1] !== 0x0a;
        payloadToCompress = needsNewline
          ? Buffer.concat([previous, Buffer.from("\n"), payloadToCompress])
          : Buffer.concat([previous, payloadToCompress]);
      } catch {
        // Existing archive is unreadable/corrupt; preserve it untouched and pick a unique suffix.
        gzPath = await allocateUniqueArchivePath(ledgerDir, entry.name);
        assertOwnedLedgerFile(ledgerDir, gzPath);
      }
    }

    const compressed = await gzipAsync(payloadToCompress);
    const tempPath = join(ledgerDir, `.${basename(gzPath)}.${randomBytes(6).toString("hex")}.tmp`);
    await writeFileAtomic(gzPath, compressed, { mode: 0o600, tempPath });
    await chmod(gzPath, 0o600).catch(() => undefined);
    await rm(sourcePath, { force: true });
    archivedCount += 1;
  }
  return archivedCount;
}

async function allocateUniqueArchivePath(ledgerDir: string, sourceName: string): Promise<string> {
  const stem = sourceName.slice(0, -".jsonl".length);
  for (let seq = 2; seq <= 1000; seq += 1) {
    const candidate = join(ledgerDir, `${stem}.${seq}.jsonl.gz`);
    const exists = await lstat(candidate)
      .then(() => true)
      .catch(() => false);
    if (!exists) return candidate;
  }
  return join(ledgerDir, `${stem}.${randomBytes(4).toString("hex")}.jsonl.gz`);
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
