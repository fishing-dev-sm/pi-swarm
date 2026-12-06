import type { SwarmEngineKind, SwarmLedgerUsage } from "./ledger.js";
import type { ProfileBudgetTier } from "./profiles.js";

export interface BudgetTierLimits {
  maxIterations: number;
  maxDurationMs: number;
  maxTokens: number;
  maxCostUsd: number;
  maxRepeatedFailures: number;
}

export interface SwarmBudgetSettings {
  maxChildren: number;
  standard: BudgetTierLimits;
  heavy: BudgetTierLimits;
}

export const DEFAULT_STANDARD_BUDGET: Readonly<BudgetTierLimits> = Object.freeze({
  maxIterations: 12,
  maxDurationMs: 15 * 60 * 1000,
  maxTokens: 400_000,
  maxCostUsd: 5,
  maxRepeatedFailures: 2,
});

export const DEFAULT_HEAVY_BUDGET: Readonly<BudgetTierLimits> = Object.freeze({
  maxIterations: 30,
  maxDurationMs: 60 * 60 * 1000,
  maxTokens: 1_500_000,
  maxCostUsd: 20,
  maxRepeatedFailures: 2,
});

export const DEFAULT_SWARM_BUDGET_SETTINGS: Readonly<SwarmBudgetSettings> = Object.freeze({
  maxChildren: 4,
  standard: DEFAULT_STANDARD_BUDGET,
  heavy: DEFAULT_HEAVY_BUDGET,
});

export interface TaskBudgetSnapshot {
  taskId: string;
  tier: ProfileBudgetTier;
  iterations: number;
  elapsedMs: number;
  totalTokens: number;
  costUsd: number;
  byEngine: Record<SwarmEngineKind, { tokens: number; costUsd: number; turns: number }>;
  repeatedFailureClass?: string;
  repeatedFailureCount: number;
  sawQuotaModels: string[];
  budgetLeft: {
    iterations: number;
    durationMs: number;
    tokens: number;
    costUsd: number;
  };
}

export type BudgetCheckOutcome =
  | { status: "ok"; snapshot: TaskBudgetSnapshot }
  | {
      status: "escalate";
      reason:
        | "max_iterations_exceeded"
        | "max_duration_exceeded"
        | "max_tokens_exceeded"
        | "max_cost_exceeded"
        | "repeated_failure_stop";
      detail: string;
      snapshot: TaskBudgetSnapshot;
    };

export interface CrossModelHandoffRecommendation {
  taskId: string;
  failedModel: string;
  reason: "quota_exhausted" | "repeated_failure" | "stalled";
  avoidModels: string[];
  candidateModels: string[];
  handoffRequired: true;
  note: string;
}

interface InternalTaskBudget {
  taskId: string;
  tier: ProfileBudgetTier;
  startedAt: number;
  iterations: number;
  totalTokens: number;
  costUsd: number;
  byEngine: Record<SwarmEngineKind, { tokens: number; costUsd: number; turns: number }>;
  lastFailureClass?: string;
  repeatedFailureCount: number;
  sawQuotaModels: Set<string>;
}

/**
 * Dual-layer unified budget tracker (Pi native + agy ACP PromptResult.usage).
 *
 * Hard discipline (inherited from contextRecycling):
 * - NEVER aborts a healthy in-flight turn mid-stream; callers check `evaluate()` at turn boundaries
 *   and escalate to a human gate when any limit or repeated-failure stop rule is hit.
 */
export class SwarmBudgetTracker {
  private readonly tasks = new Map<string, InternalTaskBudget>();

  constructor(private readonly now: () => number = Date.now) {}

  startTask(taskId: string, tier: ProfileBudgetTier = "standard"): void {
    if (this.tasks.has(taskId)) return;
    this.tasks.set(taskId, {
      taskId,
      tier,
      startedAt: this.now(),
      iterations: 0,
      totalTokens: 0,
      costUsd: 0,
      byEngine: {
        pi: { tokens: 0, costUsd: 0, turns: 0 },
        agy: { tokens: 0, costUsd: 0, turns: 0 },
      },
      repeatedFailureCount: 0,
      sawQuotaModels: new Set(),
    });
  }

  recordTurn(params: {
    taskId: string;
    tier?: ProfileBudgetTier;
    engine: SwarmEngineKind;
    model: string;
    usage?: SwarmLedgerUsage;
    failureClass?: string;
    sawQuota?: boolean;
  }): void {
    let entry = this.tasks.get(params.taskId);
    if (!entry) {
      this.startTask(params.taskId, params.tier ?? "standard");
      entry = this.tasks.get(params.taskId);
    }
    if (!entry) return;
    entry.iterations += 1;
    const tokens =
      params.usage?.totalTokens ??
      (params.usage?.inputTokens !== undefined || params.usage?.outputTokens !== undefined
        ? (params.usage.inputTokens ?? 0) + (params.usage.outputTokens ?? 0)
        : 0);
    const costUsd = params.usage?.costUsd ?? 0;

    entry.totalTokens += Math.max(0, tokens);
    entry.costUsd += Math.max(0, costUsd);
    entry.byEngine[params.engine].tokens += Math.max(0, tokens);
    entry.byEngine[params.engine].costUsd += Math.max(0, costUsd);
    entry.byEngine[params.engine].turns += 1;

    if (params.sawQuota) {
      entry.sawQuotaModels.add(params.model);
    }

    if (params.failureClass) {
      if (entry.lastFailureClass === params.failureClass) {
        entry.repeatedFailureCount += 1;
      } else {
        entry.lastFailureClass = params.failureClass;
        entry.repeatedFailureCount = 1;
      }
    } else {
      entry.lastFailureClass = undefined;
      entry.repeatedFailureCount = 0;
    }
  }

  evaluate(taskId: string, settings: SwarmBudgetSettings): BudgetCheckOutcome {
    const entry = this.tasks.get(taskId);
    if (!entry) {
      this.startTask(taskId, "standard");
      return this.evaluate(taskId, settings);
    }
    const limits = entry.tier === "heavy" ? settings.heavy : settings.standard;
    const elapsedMs = Math.max(0, this.now() - entry.startedAt);
    const snapshot: TaskBudgetSnapshot = {
      taskId: entry.taskId,
      tier: entry.tier,
      iterations: entry.iterations,
      elapsedMs,
      totalTokens: entry.totalTokens,
      costUsd: Number(entry.costUsd.toFixed(6)),
      byEngine: {
        pi: { ...entry.byEngine.pi },
        agy: { ...entry.byEngine.agy },
      },
      ...(entry.lastFailureClass ? { repeatedFailureClass: entry.lastFailureClass } : {}),
      repeatedFailureCount: entry.repeatedFailureCount,
      sawQuotaModels: [...entry.sawQuotaModels],
      budgetLeft: {
        iterations: Math.max(0, limits.maxIterations - entry.iterations),
        durationMs: Math.max(0, limits.maxDurationMs - elapsedMs),
        tokens: Math.max(0, limits.maxTokens - entry.totalTokens),
        costUsd: Math.max(0, Number((limits.maxCostUsd - entry.costUsd).toFixed(6))),
      },
    };

    if (entry.repeatedFailureCount >= limits.maxRepeatedFailures) {
      return {
        status: "escalate",
        reason: "repeated_failure_stop",
        detail: `Task ${taskId} hit repeated failure "${entry.lastFailureClass}" ${entry.repeatedFailureCount} times (limit ${limits.maxRepeatedFailures}).`,
        snapshot,
      };
    }
    if (entry.iterations >= limits.maxIterations) {
      return {
        status: "escalate",
        reason: "max_iterations_exceeded",
        detail: `Task ${taskId} reached ${entry.iterations}/${limits.maxIterations} iterations (${entry.tier} tier).`,
        snapshot,
      };
    }
    if (elapsedMs >= limits.maxDurationMs) {
      return {
        status: "escalate",
        reason: "max_duration_exceeded",
        detail: `Task ${taskId} exceeded max duration (${elapsedMs}ms >= ${limits.maxDurationMs}ms, ${entry.tier} tier).`,
        snapshot,
      };
    }
    if (entry.totalTokens >= limits.maxTokens) {
      return {
        status: "escalate",
        reason: "max_tokens_exceeded",
        detail: `Task ${taskId} exceeded token budget (${entry.totalTokens}/${limits.maxTokens}, ${entry.tier} tier).`,
        snapshot,
      };
    }
    if (entry.costUsd >= limits.maxCostUsd) {
      return {
        status: "escalate",
        reason: "max_cost_exceeded",
        detail: `Task ${taskId} exceeded cost budget ($${entry.costUsd.toFixed(4)}/$${limits.maxCostUsd}, ${entry.tier} tier).`,
        snapshot,
      };
    }
    return { status: "ok", snapshot };
  }

  recommendCrossModelHandoff(params: {
    taskId: string;
    failedModel: string;
    reason: "quota_exhausted" | "repeated_failure" | "stalled";
    availableConcreteModels: readonly string[];
  }): CrossModelHandoffRecommendation {
    const entry = this.tasks.get(params.taskId);
    const avoid = new Set<string>([params.failedModel, ...(entry?.sawQuotaModels ?? [])]);
    const candidates = params.availableConcreteModels.filter((ref) => !avoid.has(ref));
    return {
      taskId: params.taskId,
      failedModel: params.failedModel,
      reason: params.reason,
      avoidModels: [...avoid],
      candidateModels: candidates,
      handoffRequired: true,
      note: "Single worker engine binding prohibits mid-window engine toggles. Request a structured handoff from the worker, then spawn a fresh successor with a Lead-selected concrete model from candidateModels.",
    };
  }

  clear(): void {
    this.tasks.clear();
  }
}
