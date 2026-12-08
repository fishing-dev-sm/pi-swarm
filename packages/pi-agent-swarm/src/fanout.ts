import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { ResolvedWorkerProfile, WorkerRole } from "./profiles.js";
import type { SwarmIsolationMode } from "./worktree.js";

export interface FanoutBranchSpec {
  id: string;
  role: WorkerRole;
  profile: ResolvedWorkerProfile;
  cwd: string;
  model?: string;
  task: string;
  name?: string;
  color?: string;
  contextFiles?: string[];
  readableDirs?: string[];
  allowRequests?: boolean;
}

export interface FanoutPrecheckOptions {
  maxChildren: number;
  isolation: SwarmIsolationMode;
}

export class FanoutConcurrencyError extends Error {
  constructor(
    public readonly code:
      | "empty_branches"
      | "max_children_exceeded"
      | "macro_opaque_forbidden"
      | "resource_lock_conflict"
      | "shared_workspace_write_conflict",
    message: string,
  ) {
    super(message);
    this.name = "FanoutConcurrencyError";
  }
}

/**
 * Deterministic pre-flight concurrency law for `session_fanout`:
 * 1. Total branches <= maxChildren;
 * 2. No branch with `orchestration === "macro-opaque"` (e.g. `game`) may be fanned out;
 * 3. Total demand for any profile resource cannot exceed its `concurrency` (e.g. two `pcb` writers wanting `gui:lceda`);
 * 4. Multiple writable branches (`role === "implementer"`) cannot target the same cwd unless `isolation === "worktree"`.
 *
 * Every violation rejects the entire batch BEFORE opening any terminal window or spending any tokens.
 */
export function precheckFanoutBatch(branches: readonly FanoutBranchSpec[], options: FanoutPrecheckOptions): void {
  if (branches.length === 0) {
    throw new FanoutConcurrencyError("empty_branches", "session_fanout requires at least one branch");
  }
  if (branches.length > options.maxChildren) {
    throw new FanoutConcurrencyError(
      "max_children_exceeded",
      `session_fanout requested ${branches.length} branches, exceeding maxChildren=${options.maxChildren}`,
    );
  }

  const resourceDemand = new Map<string, { concurrency: number; claimants: string[] }>();
  const writableByCwd = new Map<string, string[]>();

  for (const branch of branches) {
    if (branch.profile.orchestration === "macro-opaque") {
      throw new FanoutConcurrencyError(
        "macro_opaque_forbidden",
        `session_fanout refuses branch "${branch.id}" with macro-opaque profile "${branch.profile.id}" (nested multi-agent replication is prohibited).`,
      );
    }

    for (const res of branch.profile.resources) {
      const existing = resourceDemand.get(res.id);
      if (existing) {
        existing.concurrency = Math.min(existing.concurrency, res.concurrency);
        existing.claimants.push(branch.id);
      } else {
        resourceDemand.set(res.id, { concurrency: res.concurrency, claimants: [branch.id] });
      }
    }

    if (branch.profile.writable) {
      const normalizedCwd = canonicalWritePath(branch.cwd);
      const list = writableByCwd.get(normalizedCwd) ?? [];
      list.push(branch.id);
      writableByCwd.set(normalizedCwd, list);
    }
  }

  for (const [resourceId, demand] of resourceDemand) {
    if (demand.claimants.length > demand.concurrency) {
      throw new FanoutConcurrencyError(
        "resource_lock_conflict",
        `session_fanout rejected before launch: branches [${demand.claimants.join(", ")}] contend for singleton/bounded resource "${resourceId}" (concurrency=${demand.concurrency}). Run them sequentially or use read-only reviewer branches.`,
      );
    }
  }

  if (options.isolation !== "worktree") {
    for (const [cwd, claimants] of writableByCwd) {
      if (claimants.length > 1) {
        throw new FanoutConcurrencyError(
          "shared_workspace_write_conflict",
          `session_fanout rejected before launch: writable branches [${claimants.join(", ")}] share cwd "${cwd}" without worktree isolation. Enable isolation="worktree", give distinct cwds, or use read-only researcher/reviewer roles.`,
        );
      }
    }
  }
}

export interface FanoutBranchResult<T = unknown> {
  branchId: string;
  status: "completed" | "failed" | "timed_out";
  sessionId?: string;
  value?: T;
  error?: string;
}

export interface FanoutJoinSummary<T = unknown> {
  expected: number;
  received: number;
  timedOut: number;
  failed: number;
  allowPartial: boolean;
  results: FanoutBranchResult<T>[];
}

/**
 * Join helper for parallel fan-out executions with bounded deadline and optional partial acceptance.
 */
export async function joinFanoutBranches<T>(
  branches: readonly { branchId: string; run: (signal: AbortSignal) => Promise<{ sessionId?: string; value: T }> }[],
  options: { deadlineMs?: number; allowPartial?: boolean; signal?: AbortSignal } = {},
): Promise<FanoutJoinSummary<T>> {
  const allowPartial = options.allowPartial ?? true;
  const deadlineMs = options.deadlineMs ?? 120_000;
  const deadlineController = new AbortController();

  const onOuterAbort = () => deadlineController.abort(options.signal?.reason);
  if (options.signal) {
    if (options.signal.aborted) {
      deadlineController.abort(options.signal.reason);
    } else {
      options.signal.addEventListener("abort", onOuterAbort, { once: true });
    }
  }

  let timedOutFlag = false;
  const timer =
    deadlineMs > 0
      ? setTimeout(() => {
          timedOutFlag = true;
          deadlineController.abort(new Error(`Fan-out join deadline (${deadlineMs}ms) reached`));
        }, deadlineMs)
      : undefined;
  if (deadlineMs <= 0) {
    // A non-positive deadline must time out immediately rather than disabling the timer forever.
    timedOutFlag = true;
    deadlineController.abort(new Error("Fan-out join deadline must be positive; timing out immediately"));
  }

  try {
    const settled = await Promise.all(
      branches.map(async (branch): Promise<FanoutBranchResult<T>> => {
        try {
          const outcome = await raceWithAbort(branch.run(deadlineController.signal), deadlineController.signal);
          return {
            branchId: branch.branchId,
            status: "completed",
            ...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}),
            value: outcome.value,
          };
        } catch (error) {
          const isTimeout = timedOutFlag && deadlineController.signal.aborted;
          return {
            branchId: branch.branchId,
            status: isTimeout ? "timed_out" : "failed",
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }),
    );

    const received = settled.filter((r) => r.status === "completed").length;
    const timedOut = settled.filter((r) => r.status === "timed_out").length;
    const failed = settled.filter((r) => r.status === "failed").length;

    if (!allowPartial && received < branches.length) {
      throw new Error(
        `Fan-out join failed with allowPartial=false: ${received}/${branches.length} completed (${timedOut} timed out, ${failed} failed)`,
      );
    }

    return {
      expected: branches.length,
      received,
      timedOut,
      failed,
      allowPartial,
      results: settled,
    };
  } finally {
    if (timer) clearTimeout(timer);
    options.signal?.removeEventListener("abort", onOuterAbort);
  }
}

function canonicalWritePath(target: string): string {
  const absolute = resolve(target);
  try {
    return realpathSync(absolute);
  } catch {
    // Target does not exist yet: resolve the nearest existing real ancestor so two symlinked
    // paths pointing at the same not-yet-created directory collapse to one canonical key.
    let current = absolute;
    const pending: string[] = [];
    for (;;) {
      try {
        let canonical = realpathSync(current);
        for (const part of pending) canonical = join(canonical, part);
        return canonical;
      } catch {
        const parent = dirname(current);
        if (parent === current) return absolute;
        pending.unshift(basename(current));
        current = parent;
      }
    }
  }
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new Error("Aborted"));
  }
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = () => rejectPromise(signal.reason ?? new Error("Aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolvePromise(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        rejectPromise(error);
      },
    );
  });
}
