import { createHash, randomBytes } from "node:crypto";
import { chmod, link, lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isMissingError, isRecord, writeFileAtomic } from "./internal-utils.js";
import type { ProfileResourceSpec } from "./profiles.js";
import { defaultRuntimeBaseDirectory } from "./runtime-directory.js";

export interface ResourceLeaseRecord {
  resourceId: string;
  slot: number;
  ownerPid: number;
  leaseId: string;
  lineageId?: string;
  sessionId?: string;
  workerPid?: number;
  workerName?: string;
  workerCwd?: string;
  acquiredAt: string;
}

export interface BoundWorkerMetadata {
  workerPid: number;
  sessionId?: string;
  workerName?: string;
  workerCwd?: string;
}

export interface AcquiredResourceLease {
  resourceId: string;
  slot: number;
  leaseId: string;
  lockPath: string;
  lineageId?: string;
  transferredFrom?: string;
}

export interface ResourceLeaseManagerOptions {
  baseDirectory?: string;
  isProcessAlive?: (pid: number) => boolean;
  pid?: number;
  now?: () => number;
}

const STALE_CORRUPT_LOCK_AGE_MS = 5_000;

type LockReadState =
  | { status: "missing" }
  | { status: "corrupt"; mtimeMs: number }
  | { status: "valid"; record: ResourceLeaseRecord };

function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    // EPERM means process exists (owned by another user); ESRCH means dead.
    return code === "EPERM";
  }
}

export class ResourceLeaseConflictError extends Error {
  constructor(
    public readonly resourceId: string,
    message: string,
  ) {
    super(message);
    this.name = "ResourceLeaseConflictError";
  }
}

export class ResourceLeaseManager {
  private readonly baseDirectory: string;
  private readonly isProcessAlive: (pid: number) => boolean;
  private readonly pid: number;
  private readonly now: () => number;
  private readonly heldByLeaseId = new Map<string, AcquiredResourceLease>();

  constructor(options: ResourceLeaseManagerOptions = {}) {
    this.baseDirectory = join(options.baseDirectory ?? defaultRuntimeBaseDirectory(), "resource-leases");
    this.isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive;
    this.pid = options.pid ?? process.pid;
    this.now = options.now ?? Date.now;
  }

  async acquireAll(
    resources: readonly ProfileResourceSpec[],
    owner: { leaseId: string; lineageId?: string; sessionId?: string },
  ): Promise<AcquiredResourceLease[]> {
    if (resources.length === 0) return [];
    await mkdir(this.baseDirectory, { recursive: true, mode: 0o700 });
    await chmod(this.baseDirectory, 0o700).catch(() => undefined);

    // Acquire in deterministic resourceId order to eliminate deadlock across multi-resource profiles.
    const sorted = [...resources].sort((a, b) => a.id.localeCompare(b.id));
    const acquired: AcquiredResourceLease[] = [];
    try {
      for (const spec of sorted) {
        const lease = await this.acquireSingle(spec, owner);
        acquired.push(lease);
      }
      return acquired;
    } catch (error) {
      await this.releaseMany(acquired).catch(() => undefined);
      throw error;
    }
  }

  async releaseMany(leases: readonly AcquiredResourceLease[]): Promise<void> {
    for (const lease of leases) {
      await this.releaseSingle(lease).catch(() => undefined);
    }
  }

  async releaseByLeaseId(leaseId: string): Promise<void> {
    const matches = [...this.heldByLeaseId.values()].filter((item) => item.leaseId === leaseId);
    await this.releaseMany(matches);
  }

  async releaseAllOwned(): Promise<void> {
    const all = [...this.heldByLeaseId.values()];
    await this.releaseMany(all);
  }

  async bindWorker(leases: readonly AcquiredResourceLease[], worker: BoundWorkerMetadata): Promise<void> {
    if (!Number.isInteger(worker.workerPid) || worker.workerPid <= 0) return;
    for (const lease of leases) {
      const lockState = await this.readLockState(lease.lockPath);
      if (lockState.status !== "valid" || lockState.record.leaseId !== lease.leaseId) {
        continue;
      }
      const updated: ResourceLeaseRecord = {
        ...lockState.record,
        workerPid: worker.workerPid,
        ...(worker.sessionId ? { sessionId: worker.sessionId } : {}),
        ...(worker.workerName ? { workerName: worker.workerName } : {}),
        ...(worker.workerCwd ? { workerCwd: worker.workerCwd } : {}),
      };
      await this.writeLockAtomically(lease.lockPath, updated);
    }
  }

  async releaseBySessionId(sessionId: string): Promise<number> {
    if (!sessionId) return 0;
    let entries: string[];
    try {
      entries = await readdir(this.baseDirectory);
    } catch (error) {
      if (isMissingError(error)) return 0;
      throw error;
    }
    let released = 0;
    for (const name of entries) {
      if (!name.startsWith("res-") || !name.endsWith(".lock")) continue;
      const lockPath = join(this.baseDirectory, name);
      const lockState = await this.readLockState(lockPath);
      if (lockState.status !== "valid" || lockState.record.sessionId !== sessionId) continue;
      const rec = lockState.record;
      this.heldByLeaseId.delete(`${rec.leaseId}:${rec.resourceId}:${rec.slot}`);
      await rm(lockPath, { force: true }).catch(() => undefined);
      released += 1;
    }
    return released;
  }

  private async acquireSingle(
    spec: ProfileResourceSpec,
    owner: { leaseId: string; lineageId?: string; sessionId?: string },
  ): Promise<AcquiredResourceLease> {
    const keyHash = createHash("sha256").update(spec.id).digest("hex").slice(0, 24);
    let lastHolderDesc = "another active worker";

    for (let slot = 0; slot < spec.concurrency; slot += 1) {
      const lockPath = join(this.baseDirectory, `res-${keyHash}-s${slot}.lock`);
      const record: ResourceLeaseRecord = {
        resourceId: spec.id,
        slot,
        ownerPid: this.pid,
        leaseId: owner.leaseId,
        ...(owner.lineageId ? { lineageId: owner.lineageId } : {}),
        ...(owner.sessionId ? { sessionId: owner.sessionId } : {}),
        acquiredAt: new Date(this.now()).toISOString(),
      };

      const created = await this.tryCreateExclusive(lockPath, record);
      if (created) {
        return this.registerHeldLease(owner, spec.id, slot, lockPath);
      }

      // Inspect existing lock: allow smooth handover for same lineageId OR reclaim dead PIDs.
      const lockState = await this.readLockState(lockPath);
      if (lockState.status === "missing") {
        // Vanished between check and read — retry exclusive creation without deleting anything.
        if (await this.tryCreateExclusive(lockPath, record)) {
          return this.registerHeldLease(owner, spec.id, slot, lockPath);
        }
        continue;
      }
      if (lockState.status === "corrupt") {
        // A freshly created or partially-written lock file may belong to a concurrent contender;
        // only reclaim corrupt lock files after the grace window elapses.
        if (this.now() - lockState.mtimeMs >= STALE_CORRUPT_LOCK_AGE_MS) {
          await rm(lockPath, { force: true }).catch(() => undefined);
          if (await this.tryCreateExclusive(lockPath, record)) {
            return this.registerHeldLease(owner, spec.id, slot, lockPath);
          }
        }
        lastHolderDesc = "an active or initializing lock file";
        continue;
      }
      const existing = lockState.record;

      if (owner.lineageId && existing.lineageId === owner.lineageId) {
        await this.writeLockAtomically(lockPath, record);
        return this.registerHeldLease(owner, spec.id, slot, lockPath, existing.leaseId);
      }

      if (!this.isLeaseRecordAlive(existing)) {
        await rm(lockPath, { force: true }).catch(() => undefined);
        if (await this.tryCreateExclusive(lockPath, record)) {
          return this.registerHeldLease(owner, spec.id, slot, lockPath);
        }
      }

      lastHolderDesc = this.formatHolderDescription(existing);
    }

    throw new ResourceLeaseConflictError(
      spec.id,
      `Resource "${spec.id}" (concurrency=${spec.concurrency}) is currently leased by ${lastHolderDesc}. Finish or retire the active writable worker before spawning another writable worker for this resource (read-only reviewers do not require this lease).`,
    );
  }

  private isLeaseRecordAlive(record: ResourceLeaseRecord): boolean {
    if (typeof record.workerPid === "number" && Number.isInteger(record.workerPid) && record.workerPid > 0) {
      return this.isProcessAlive(record.workerPid);
    }
    return this.isProcessAlive(record.ownerPid);
  }

  private formatHolderDescription(existing: ResourceLeaseRecord): string {
    const parts: string[] = [];
    if (existing.workerName) parts.push(`worker="${existing.workerName}"`);
    if (typeof existing.workerPid === "number") parts.push(`workerPid=${existing.workerPid}`);
    if (existing.workerCwd) parts.push(`cwd=${existing.workerCwd}`);
    parts.push(`${typeof existing.workerPid === "number" ? "leadPid" : "pid"}=${existing.ownerPid}`);
    parts.push(`lease=${existing.leaseId}`);
    if (existing.lineageId) parts.push(`lineage=${existing.lineageId}`);
    return parts.join(", ");
  }

  private registerHeldLease(
    owner: { leaseId: string; lineageId?: string },
    resourceId: string,
    slot: number,
    lockPath: string,
    transferredFrom?: string,
  ): AcquiredResourceLease {
    const lease: AcquiredResourceLease = {
      resourceId,
      slot,
      leaseId: owner.leaseId,
      lockPath,
      ...(owner.lineageId ? { lineageId: owner.lineageId } : {}),
      ...(transferredFrom ? { transferredFrom } : {}),
    };
    this.heldByLeaseId.set(`${owner.leaseId}:${resourceId}:${slot}`, lease);
    return lease;
  }

  private async releaseSingle(lease: AcquiredResourceLease): Promise<void> {
    this.heldByLeaseId.delete(`${lease.leaseId}:${lease.resourceId}:${lease.slot}`);
    const lockState = await this.readLockState(lease.lockPath);
    // Only remove the lock file when it demonstrably still belongs to this exact leaseId;
    // a missing/unreadable/partially-written record must never clobber another holder's lock.
    if (lockState.status !== "valid" || lockState.record.leaseId !== lease.leaseId) {
      return;
    }
    await rm(lease.lockPath, { force: true }).catch(() => undefined);
  }

  private async writeLockAtomically(lockPath: string, record: ResourceLeaseRecord): Promise<void> {
    await writeFileAtomic(lockPath, `${JSON.stringify(record, null, 2)}\n`, {
      tempPath: `${lockPath}.tmp-${this.pid}-${randomBytes(8).toString("hex")}`,
    });
  }

  private async tryCreateExclusive(lockPath: string, record: ResourceLeaseRecord): Promise<boolean> {
    const temporary = `${lockPath}.tmp-${this.pid}-${randomBytes(8).toString("hex")}`;
    try {
      await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
      try {
        // link() publishes a fully-written inode atomically; EEXIST means the slot is taken.
        await link(temporary, lockPath);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException | undefined)?.code === "EEXIST") {
          return false;
        }
        throw error;
      }
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  private async readLockState(lockPath: string): Promise<LockReadState> {
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(lockPath);
    } catch (error) {
      return isMissingError(error) ? { status: "missing" } : { status: "corrupt", mtimeMs: this.now() };
    }
    try {
      const parsed = JSON.parse(await readFile(lockPath, "utf8")) as unknown;
      if (!isRecord(parsed)) return { status: "corrupt", mtimeMs: info.mtimeMs };
      const rec = parsed;
      if (
        typeof rec.resourceId !== "string" ||
        typeof rec.slot !== "number" ||
        typeof rec.ownerPid !== "number" ||
        typeof rec.leaseId !== "string"
      ) {
        return { status: "corrupt", mtimeMs: info.mtimeMs };
      }
      return {
        status: "valid",
        record: {
          resourceId: rec.resourceId,
          slot: rec.slot,
          ownerPid: rec.ownerPid,
          leaseId: rec.leaseId,
          ...(typeof rec.lineageId === "string" ? { lineageId: rec.lineageId } : {}),
          ...(typeof rec.sessionId === "string" ? { sessionId: rec.sessionId } : {}),
          ...(typeof rec.workerPid === "number" && Number.isInteger(rec.workerPid) && rec.workerPid > 0
            ? { workerPid: rec.workerPid }
            : {}),
          ...(typeof rec.workerName === "string" ? { workerName: rec.workerName } : {}),
          ...(typeof rec.workerCwd === "string" ? { workerCwd: rec.workerCwd } : {}),
          acquiredAt: typeof rec.acquiredAt === "string" ? rec.acquiredAt : "",
        },
      };
    } catch (error) {
      return isMissingError(error) ? { status: "missing" } : { status: "corrupt", mtimeMs: info.mtimeMs };
    }
  }
}
