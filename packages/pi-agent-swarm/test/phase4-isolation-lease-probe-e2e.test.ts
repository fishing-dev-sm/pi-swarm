import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { ProfileProbeError, runPreFlightProbes } from "../src/profile-probe.js";
import type { ProfileResourceSpec } from "../src/profiles.js";
import { ResourceLeaseConflictError, ResourceLeaseManager } from "../src/resource-lease.js";
import { provisionTaskWorktree } from "../src/worktree.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Phase 4 (S4) Isolation + Resource Lease + Pre-flight Probe E2E", () => {
  it("blocks concurrent writable GUI leases, allows same-lineage G1->G2 handover, and self-heals dead PIDs", async () => {
    const baseDir = await makeTempDir("pi-swarm-lease-e2e-");
    const lcedaSpec: ProfileResourceSpec = { id: "gui:lceda", concurrency: 1 };

    const manager = new ResourceLeaseManager({ baseDirectory: baseDir, pid: process.pid });

    // 1. First implementer acquires gui:lceda
    const g1Leases = await manager.acquireAll([lcedaSpec], { leaseId: "launch_1", lineageId: "lin_1" });
    expect(g1Leases).toHaveLength(1);

    // 2. Second unrelated implementer MUST be blocked before spawning a window
    await expect(manager.acquireAll([lcedaSpec], { leaseId: "launch_2", lineageId: "lin_2" })).rejects.toBeInstanceOf(
      ResourceLeaseConflictError,
    );

    // 3. Same-lineage G1 -> G2 replacement smoothly takes over the lease
    const g2Leases = await manager.acquireAll([lcedaSpec], { leaseId: "launch_g2", lineageId: "lin_1" });
    expect(g2Leases[0]?.transferredFrom).toBe("launch_1");

    // Releasing G1 after handover MUST NOT clobber G2's active lease
    await manager.releaseMany(g1Leases);
    await expect(manager.acquireAll([lcedaSpec], { leaseId: "launch_3", lineageId: "lin_3" })).rejects.toBeInstanceOf(
      ResourceLeaseConflictError,
    );

    // Release G2 cleanly
    await manager.releaseMany(g2Leases);

    // 4. Dead PID self-healing
    const deadOwner = new ResourceLeaseManager({ baseDirectory: baseDir, pid: 999_999 });
    await deadOwner.acquireAll([lcedaSpec], { leaseId: "launch_dead" });

    const liveOwner = new ResourceLeaseManager({
      baseDirectory: baseDir,
      pid: process.pid,
      isProcessAlive: (pid) => pid === process.pid,
    });
    const reclaimed = await liveOwner.acquireAll([lcedaSpec], { leaseId: "launch_reclaimed" });
    expect(reclaimed).toHaveLength(1);
    await liveOwner.releaseAllOwned();
  });

  it("reclaims leases when the bound workerPid dies even if the leader ownerPid stays alive, protects live workers across leader exit/handoff, prevents stale bindWorker overwrites, and supports successor releaseBySessionId", async () => {
    const baseDir = await makeTempDir("pi-swarm-lease-lifecycle-e2e-");
    const guiSpec: ProfileResourceSpec = { id: "gui:lceda", concurrency: 1 };

    const leaderPid = 40_001;
    const workerPid = 40_002;
    const otherLeaderPid = 50_001;
    const alivePids = new Set<number>([leaderPid, workerPid, otherLeaderPid]);

    const leaderA = new ResourceLeaseManager({
      baseDirectory: baseDir,
      pid: leaderPid,
      isProcessAlive: (pid) => alivePids.has(pid),
    });
    const leaderB = new ResourceLeaseManager({
      baseDirectory: baseDir,
      pid: otherLeaderPid,
      isProcessAlive: (pid) => alivePids.has(pid),
    });

    // 1. Leader A acquires lease and binds the real worker PID + metadata.
    const leasesA = await leaderA.acquireAll([guiSpec], { leaseId: "launch_w1", lineageId: "lin_a" });
    await leaderA.bindWorker(leasesA, {
      workerPid,
      sessionId: "sess_worker_1",
      workerName: "pcb-router",
      workerCwd: "/tmp/project-alpha",
    });

    // 2. While workerPid is alive, another leader is blocked with rich holder context.
    await expect(leaderB.acquireAll([guiSpec], { leaseId: "launch_other" })).rejects.toThrow(
      /worker="pcb-router".*workerPid=40002.*cwd=\/tmp\/project-alpha/u,
    );

    // 3. Even if Leader A exits (or hands off), a STILL-ALIVE workerPid MUST remain protected.
    alivePids.delete(leaderPid);
    await expect(leaderB.acquireAll([guiSpec], { leaseId: "launch_other_2" })).rejects.toBeInstanceOf(
      ResourceLeaseConflictError,
    );

    // 4. Successor leader (without in-memory leases array) can release cleanly by sessionId.
    const successorLeader = new ResourceLeaseManager({
      baseDirectory: baseDir,
      pid: 40_099,
      isProcessAlive: (pid) => alivePids.has(pid),
    });
    const releasedCount = await successorLeader.releaseBySessionId("sess_worker_1");
    expect(releasedCount).toBe(1);

    // 5. Re-acquire + bind, then kill ONLY workerPid while Leader stays alive:
    //    Leader B must immediately self-heal and reclaim without waiting for Leader to exit.
    alivePids.add(leaderPid);
    const leasesA2 = await leaderA.acquireAll([guiSpec], { leaseId: "launch_w2", lineageId: "lin_a2" });
    await leaderA.bindWorker(leasesA2, {
      workerPid,
      sessionId: "sess_worker_2",
      workerName: "pcb-router-2",
      workerCwd: "/tmp/project-beta",
    });
    alivePids.delete(workerPid);
    const reclaimedByB = await leaderB.acquireAll([guiSpec], { leaseId: "launch_b_reclaimed" });
    expect(reclaimedByB).toHaveLength(1);

    // 6. A stale bindWorker call from an outdated leaseId MUST NOT clobber Leader B's active lease.
    await leaderA.bindWorker(leasesA2, {
      workerPid: 40_003,
      sessionId: "sess_stale",
      workerName: "stale-worker",
      workerCwd: "/tmp/stale",
    });
    const lockPath = reclaimedByB[0]?.lockPath;
    expect(lockPath).toBeTruthy();
    const lockRaw = JSON.parse(await readFile(lockPath as string, "utf8")) as {
      leaseId: string;
      sessionId?: string;
    };
    expect(lockRaw.leaseId).toBe("launch_b_reclaimed");
    expect(lockRaw.sessionId).toBeUndefined();

    await leaderB.releaseAllOwned();
  });

  it("passes live TCP/command pre-flight probes and fails fast on closed TCP port", async () => {
    const server = createServer();
    await new Promise<void>((resolvePromise) => server.listen(0, "127.0.0.1", () => resolvePromise()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    try {
      const okOutcomes = await runPreFlightProbes([
        { id: "gui:mock-tcp", concurrency: 1, probe: { kind: "tcp", host: "127.0.0.1", port, timeoutMs: 1000 } },
        {
          id: "gui:mock-cmd",
          concurrency: 1,
          probe: { kind: "command", argv: [process.execPath, "-e", "process.exit(0)"], timeoutMs: 1000 },
        },
      ]);
      expect(okOutcomes.every((o) => o.ok)).toBe(true);
    } finally {
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    }

    // Closed port must fail fast (< 3s) before opening any window
    const startedAt = Date.now();
    await expect(
      runPreFlightProbes([
        { id: "gui:closed-tcp", concurrency: 1, probe: { kind: "tcp", host: "127.0.0.1", port, timeoutMs: 1000 } },
      ]),
    ).rejects.toBeInstanceOf(ProfileProbeError);
    expect(Date.now() - startedAt).toBeLessThan(3_000);
  });

  it("isolates two concurrent git worktree workers outside the repository and cleans up idempotently", async () => {
    const repoDir = await makeTempDir("pi-swarm-wt-repo-");
    const wtBase = await makeTempDir("pi-swarm-wt-base-");

    await execFileAsync("git", ["-C", repoDir, "init"]);
    await execFileAsync("git", ["-C", repoDir, "config", "user.email", "test@example.com"]);
    await execFileAsync("git", ["-C", repoDir, "config", "user.name", "Test"]);
    await execFileAsync("git", ["-C", repoDir, "config", "commit.gpgsign", "false"]);
    await writeFile(join(repoDir, "README.md"), "# Base\n", "utf8");
    await execFileAsync("git", ["-C", repoDir, "add", "README.md"]);
    await execFileAsync("git", ["-C", repoDir, "commit", "-m", "init"]);

    const wtA = await provisionTaskWorktree({ cwd: repoDir, taskId: "task_a", baseDirectory: wtBase });
    const wtB = await provisionTaskWorktree({ cwd: repoDir, taskId: "task_b", baseDirectory: wtBase });

    // Both worktrees must live OUTSIDE the main repository root
    expect(wtA.worktreePath.startsWith(repoDir)).toBe(false);
    expect(wtB.worktreePath.startsWith(repoDir)).toBe(false);

    await writeFile(join(wtA.worktreePath, "a.txt"), "from A\n", "utf8");
    await writeFile(join(wtB.worktreePath, "b.txt"), "from B\n", "utf8");

    expect(await readFile(join(wtA.worktreePath, "a.txt"), "utf8")).toBe("from A\n");
    expect(await readFile(join(wtB.worktreePath, "b.txt"), "utf8")).toBe("from B\n");

    // Main workspace stays clean
    const { stdout: statusOut } = await execFileAsync("git", ["-C", repoDir, "status", "--short"]);
    expect(statusOut.trim()).toBe("");

    // Idempotent cleanup
    await wtA.cleanup();
    await wtA.cleanup();
    await wtB.cleanup();
    await wtB.cleanup();
  });
});
