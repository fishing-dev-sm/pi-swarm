import { describe, expect, it } from "vitest";
import { DEFAULT_SWARM_BUDGET_SETTINGS, SwarmBudgetTracker } from "../src/budget.js";
import {
  type FanoutBranchSpec,
  FanoutConcurrencyError,
  joinFanoutBranches,
  precheckFanoutBatch,
} from "../src/fanout.js";
import type { ResolvedWorkerProfile } from "../src/profiles.js";

function makeProfile(overrides: Partial<ResolvedWorkerProfile>): ResolvedWorkerProfile {
  return {
    id: "default",
    role: "implementer",
    summary: "test",
    budgetTier: "standard",
    orchestration: "standard",
    writable: true,
    allowVerificationCli: false,
    excludedTools: [],
    reviewerProfile: null,
    noDefaultSkills: false,
    mcpProfiles: [],
    mcpExtensionPaths: [],
    extraExtensions: [],
    skillPaths: [],
    appendSystemPrompt: null,
    resources: [],
    piArgs: [],
    ...overrides,
  };
}

describe("Phase 5 (S5/S6) Concurrency Law + Dual-Layer Budget + Quota Handoff E2E", () => {
  it("blocks conflicting GUI write fan-outs, macro-opaque fan-outs, and shared-cwd parallel writes; allows worktree/read fan-outs", async () => {
    const pcbWrite = makeProfile({
      id: "pcb",
      role: "implementer",
      writable: true,
      resources: [{ id: "gui:lceda", concurrency: 1 }],
    });
    const pcbReview = makeProfile({
      id: "pcb",
      role: "reviewer",
      writable: false,
      resources: [],
    });
    const writeImpl = makeProfile({ id: "write", role: "implementer", writable: true, resources: [] });
    const writeResearch = makeProfile({ id: "write", role: "researcher", writable: false, resources: [] });
    const gameOpaque = makeProfile({ id: "game", role: "implementer", orchestration: "macro-opaque", writable: true });

    // 1. Two writable pcb branches contend for gui:lceda -> rejected BEFORE launch
    const twoPcb: FanoutBranchSpec[] = [
      { id: "b1", role: "implementer", profile: pcbWrite, cwd: "/proj", task: "route power" },
      { id: "b2", role: "implementer", profile: pcbWrite, cwd: "/proj", task: "route usb" },
    ];
    expect(() => precheckFanoutBatch(twoPcb, { maxChildren: 4, isolation: "worktree" })).toThrow(
      FanoutConcurrencyError,
    );

    // 2. Writable pcb + readonly pcb reviewer -> ALLOWED
    const pcbPlusReviewer: FanoutBranchSpec[] = [
      { id: "b1", role: "implementer", profile: pcbWrite, cwd: "/proj", task: "route power" },
      { id: "b2", role: "reviewer", profile: pcbReview, cwd: "/proj", task: "review schematic" },
    ];
    expect(() => precheckFanoutBatch(pcbPlusReviewer, { maxChildren: 4, isolation: "none" })).not.toThrow();

    // 3. macro-opaque (game) fan-out -> FORBIDDEN
    expect(() =>
      precheckFanoutBatch([{ id: "g1", role: "implementer", profile: gameOpaque, cwd: "/game", task: "build level" }], {
        maxChildren: 4,
        isolation: "worktree",
      }),
    ).toThrow(/macro-opaque/u);

    // 4. Shared workspace parallel writes without worktree -> FORBIDDEN; with worktree -> ALLOWED
    const threeWriteImpl: FanoutBranchSpec[] = [
      { id: "ch1", role: "implementer", profile: writeImpl, cwd: "/novel", task: "draft ch1" },
      { id: "ch2", role: "implementer", profile: writeImpl, cwd: "/novel", task: "draft ch2" },
      { id: "ch3", role: "implementer", profile: writeImpl, cwd: "/novel", task: "draft ch3" },
    ];
    expect(() => precheckFanoutBatch(threeWriteImpl, { maxChildren: 4, isolation: "none" })).toThrow(/worktree/u);
    expect(() => precheckFanoutBatch(threeWriteImpl, { maxChildren: 4, isolation: "worktree" })).not.toThrow();

    // 5. Three parallel read-only branches -> ALLOWED + partial join tolerates one slow/timed-out branch
    const threeRead: FanoutBranchSpec[] = [
      { id: "r1", role: "researcher", profile: writeResearch, cwd: "/novel", task: "check arc 1" },
      { id: "r2", role: "researcher", profile: writeResearch, cwd: "/novel", task: "check arc 2" },
      { id: "r3", role: "researcher", profile: writeResearch, cwd: "/novel", task: "check arc 3" },
    ];
    expect(() => precheckFanoutBatch(threeRead, { maxChildren: 4, isolation: "none" })).not.toThrow();

    const joined = await joinFanoutBranches<string>(
      [
        { branchId: "r1", run: async () => ({ sessionId: "s1", value: "ok-1" }) },
        { branchId: "r2", run: async () => ({ sessionId: "s2", value: "ok-2" }) },
        {
          branchId: "r3",
          run: async (sig) =>
            new Promise((_res, rej) => {
              sig.addEventListener("abort", () => rej(new Error("timed out")), { once: true });
            }),
        },
      ],
      { deadlineMs: 80, allowPartial: true },
    );
    expect(joined.expected).toBe(3);
    expect(joined.received).toBe(2);
    expect(joined.timedOut).toBe(1);
  });

  it("accumulates Pi + agy unified budgets by tier, stops on 2 repeated failures, and recommends cross-model handoff on sawQuota", () => {
    const clock = 1_000_000;
    const tracker = new SwarmBudgetTracker(() => clock);
    const settings = {
      ...DEFAULT_SWARM_BUDGET_SETTINGS,
      standard: {
        maxIterations: 10,
        maxDurationMs: 60_000,
        maxTokens: 1_000,
        maxCostUsd: 2,
        maxRepeatedFailures: 2,
      },
      heavy: {
        maxIterations: 30,
        maxDurationMs: 3_600_000,
        maxTokens: 5_000,
        maxCostUsd: 20,
        maxRepeatedFailures: 2,
      },
    };

    // Standard task combines Pi + agy usage and escalates when combined tokens hit 1,000
    tracker.startTask("t_std", "standard");
    tracker.recordTurn({
      taskId: "t_std",
      engine: "pi",
      model: "pi:kimi-coding-2nd/k3",
      usage: { inputTokens: 300, outputTokens: 200, totalTokens: 500, costUsd: 0.1 },
    });
    expect(tracker.evaluate("t_std", settings).status).toBe("ok");

    tracker.recordTurn({
      taskId: "t_std",
      engine: "agy",
      model: "agy:gemini-4-neon-high",
      usage: { inputTokens: 400, outputTokens: 200, totalTokens: 600, costUsd: 0.2 },
    });
    const stdEval = tracker.evaluate("t_std", settings);
    expect(stdEval.status).toBe("escalate");
    if (stdEval.status === "escalate") {
      expect(stdEval.reason).toBe("max_tokens_exceeded");
      expect(stdEval.snapshot.byEngine.pi.tokens).toBe(500);
      expect(stdEval.snapshot.byEngine.agy.tokens).toBe(600);
    }

    // Heavy tier (e.g. re) tolerates 1,100 tokens
    tracker.startTask("t_heavy", "heavy");
    tracker.recordTurn({
      taskId: "t_heavy",
      engine: "agy",
      model: "agy:claude-opus-4-6-high",
      usage: { totalTokens: 1_100, costUsd: 0.4 },
    });
    expect(tracker.evaluate("t_heavy", settings).status).toBe("ok");

    // Repeated failure stop rule (2 identical errors -> 100% escalate) + sawQuota cross-model handoff recommendation
    tracker.startTask("t_quota", "standard");
    tracker.recordTurn({
      taskId: "t_quota",
      engine: "agy",
      model: "agy:claude-opus-4-6-high",
      failureClass: "quota_exhausted",
      sawQuota: true,
    });
    tracker.recordTurn({
      taskId: "t_quota",
      engine: "agy",
      model: "agy:claude-opus-4-6-high",
      failureClass: "quota_exhausted",
      sawQuota: true,
    });
    const quotaEval = tracker.evaluate("t_quota", settings);
    expect(quotaEval.status).toBe("escalate");
    if (quotaEval.status === "escalate") {
      expect(quotaEval.reason).toBe("repeated_failure_stop");
    }

    const handoffRec = tracker.recommendCrossModelHandoff({
      taskId: "t_quota",
      failedModel: "agy:claude-opus-4-6-high",
      reason: "quota_exhausted",
      availableConcreteModels: ["agy:claude-opus-4-6-high", "agy:gemini-4-neon-high", "pi:kimi-coding-2nd/k3"],
    });
    expect(handoffRec.handoffRequired).toBe(true);
    expect(handoffRec.avoidModels).toContain("agy:claude-opus-4-6-high");
    expect(handoffRec.candidateModels).toEqual(["agy:gemini-4-neon-high", "pi:kimi-coding-2nd/k3"]);
  });
});
