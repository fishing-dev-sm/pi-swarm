import { createHash } from "node:crypto";
import { chmod, mkdir, open, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ProfileResourceSpec } from "./profiles.js";
import { defaultRuntimeBaseDirectory } from "./runtime-directory.js";

export interface ResourceLeaseRecord {
  resourceId: string;
  slot: number;
  ownerPid: number;
  leaseId: string;
  lineageId?: string;
  sessionId?: string;
  acquiredAt: string;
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
        const lease: AcquiredResourceLease = {
          resourceId: spec.id,
          slot,
          leaseId: owner.leaseId,
          lockPath,
          ...(owner.lineageId ? { lineageId: owner.lineageId } : {}),
        };
        this.heldByLeaseId.set(`${owner.leaseId}:${spec.id}:${slot}`, lease);
        return lease;
      }

      // Inspect existing lock: allow smooth handover for same lineageId OR reclaim dead PIDs.
      const existing = await this.readLock(lockPath);
      if (!existing) {
        // Corrupt or vanished between check and read — reclaim and retry once.
        await rm(lockPath, { force: true }).catch(() => undefined);
        if (await this.tryCreateExclusive(lockPath, record)) {
          const lease: AcquiredResourceLease = {
            resourceId: spec.id,
            slot,
            leaseId: owner.leaseId,
            lockPath,
            ...(owner.lineageId ? { lineageId: owner.lineageId } : {}),
          };
          this.heldByLeaseId.set(`${owner.leaseId}:${spec.id}:${slot}`, lease);
          return lease;
        }
        continue;
      }

      if (owner.lineageId && existing.lineageId === owner.lineageId) {
        await writeFile(lockPath, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
        const lease: AcquiredResourceLease = {
          resourceId: spec.id,
          slot,
          leaseId: owner.leaseId,
          lockPath,
          lineageId: owner.lineageId,
          transferredFrom: existing.leaseId,
        };
        this.heldByLeaseId.set(`${owner.leaseId}:${spec.id}:${slot}`, lease);
        return lease;
      }

      if (!this.isProcessAlive(existing.ownerPid)) {
        await rm(lockPath, { force: true }).catch(() => undefined);
        if (await this.tryCreateExclusive(lockPath, record)) {
          const lease: AcquiredResourceLease = {
            resourceId: spec.id,
            slot,
            leaseId: owner.leaseId,
            lockPath,
            ...(owner.lineageId ? { lineageId: owner.lineageId } : {}),
          };
          this.heldByLeaseId.set(`${owner.leaseId}:${spec.id}:${slot}`, lease);
          return lease;
        }
      }

      lastHolderDesc = `pid=${existing.ownerPid}, lease=${existing.leaseId}${existing.lineageId ? `, lineage=${existing.lineageId}` : ""}`;
    }

    throw new ResourceLeaseConflictError(
      spec.id,
      `Resource "${spec.id}" (concurrency=${spec.concurrency}) is currently leased by ${lastHolderDesc}. Finish or retire the active writable worker before spawning another writable worker for this resource (read-only reviewers do not require this lease).`,
    );
  }

  private async releaseSingle(lease: AcquiredResourceLease): Promise<void> {
    this.heldByLeaseId.delete(`${lease.leaseId}:${lease.resourceId}:${lease.slot}`);
    const existing = await this.readLock(lease.lockPath);
    // Only remove the lock file if it still belongs to this exact leaseId (do not clobber a G2 successor!).
    if (existing && existing.leaseId !== lease.leaseId) {
      return;
    }
    await rm(lease.lockPath, { force: true }).catch(() => undefined);
  }

  private async tryCreateExclusive(lockPath: string, record: ResourceLeaseRecord): Promise<boolean> {
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(lockPath, "wx", 0o600);
      await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`, "utf8");
      await handle.sync();
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "EEXIST") {
        return false;
      }
      throw error;
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  private async readLock(lockPath: string): Promise<ResourceLeaseRecord | undefined> {
    try {
      const parsed = JSON.parse(await readFile(lockPath, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
      const rec = parsed as Record<string, unknown>;
      if (
        typeof rec.resourceId !== "string" ||
        typeof rec.slot !== "number" ||
        typeof rec.ownerPid !== "number" ||
        typeof rec.leaseId !== "string"
      ) {
        return undefined;
      }
      return {
        resourceId: rec.resourceId,
        slot: rec.slot,
        ownerPid: rec.ownerPid,
        leaseId: rec.leaseId,
        ...(typeof rec.lineageId === "string" ? { lineageId: rec.lineageId } : {}),
        ...(typeof rec.sessionId === "string" ? { sessionId: rec.sessionId } : {}),
        acquiredAt: typeof rec.acquiredAt === "string" ? rec.acquiredAt : "",
      };
    } catch {
      return undefined;
    }
  }
}
