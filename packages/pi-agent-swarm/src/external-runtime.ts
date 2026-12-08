import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SwarmLedgerUsage } from "./ledger.js";
import type { ExternalRuntimeModelEntry, ExternalRuntimeSnapshot } from "./model-catalog.js";
import type { WorkerRole } from "./profiles.js";

/**
 * Extension-neutral, versioned event bus contract between `pi-agent-swarm` and any
 * external ACP/CLI runtime extension (such as `pi-agy-acp`).
 *
 * Neither extension imports the other; both speak only this versioned event protocol.
 */
export const EXTERNAL_RUNTIME_EVENT = "pi-agent-swarm:external-runtime:v1";

export type DirectOrchestrationMode = "solo" | "leader_orchestrator";

export type ExternalRuntimeEventPayload =
  | {
      type: "discover";
      requesterId: string;
    }
  | {
      type: "register" | "models_snapshot";
      runtimeId: string;
      available: boolean;
      models: ExternalRuntimeModelEntry[];
    }
  | {
      type: "configure";
      requestId: string;
      runtimeId: string;
      sessionId: string;
      cwd: string;
      role: WorkerRole;
      profile: string;
      modelId: string;
      readableDirs: string[];
    }
  | {
      type: "ready";
      requestId: string;
      runtimeId: string;
      sessionId: string;
      ok: boolean;
      actualModel?: string;
      error?: string;
    }
  | {
      type: "run_turn";
      requestId: string;
      runtimeId: string;
      sessionId: string;
      prompt: string;
      messageId: string;
      fromSessionId: string;
    }
  | {
      type: "turn_completed";
      requestId: string;
      runtimeId: string;
      sessionId: string;
      ok: boolean;
      text: string;
      stopReason: string;
      error?: string;
      sawQuota?: boolean;
      usage?: SwarmLedgerUsage & {
        cachedReadTokens?: number;
        cachedWriteTokens?: number;
        thoughtTokens?: number;
      };
      toolCalls?: Array<{ id?: string; label: string; status: string }>;
    }
  | {
      type: "worker_input_completed";
      runtimeId: string;
      sessionId: string;
      ok: boolean;
      text: string;
      stopReason: string;
      error?: string;
      sawQuota?: boolean;
      usage?: SwarmLedgerUsage & {
        cachedReadTokens?: number;
        cachedWriteTokens?: number;
        thoughtTokens?: number;
      };
    }
  | {
      type: "cancel";
      runtimeId: string;
      sessionId: string;
      requestId?: string;
    }
  | {
      type: "shutdown";
      runtimeId: string;
      sessionId: string;
    }
  | {
      type: "direct_state";
      runtimeId: string;
      sessionId?: string;
      active: boolean;
      model?: string;
      thoughtLevel?: string;
      mode?: string;
      busy?: boolean;
      pendingCount?: number;
    }
  | {
      type: "direct_deliver";
      runtimeId: string;
      sessionId: string;
      prompt: string;
      source: "swarm_message" | "leader_advisory" | "leader_kickoff";
      messageId?: string;
      fromSessionId?: string;
      replaceTag?: string;
    }
  | {
      type: "direct_clear_queue";
      runtimeId: string;
      sessionId: string;
      replaceTag?: string;
    }
  | {
      type: "direct_policy";
      runtimeId?: string;
      sessionId: string;
      orchestrationMode: DirectOrchestrationMode;
      missionActive: boolean;
      requireMissionStart?: boolean;
    }
  | {
      type: "direct_restore";
      requestId: string;
      runtimeId: string;
      sessionId: string;
      model?: string;
      thoughtLevel?: string;
      mode?: string;
      orchestrationMode?: DirectOrchestrationMode;
      missionActive?: boolean;
      requireMissionStart?: boolean;
      handoffPrompt: string;
    }
  | {
      type: "context_usage";
      runtimeId: string;
      sessionId?: string;
      tokens: number | null;
      contextWindow: number;
      completedTurns: number;
      compactionCount?: number;
      idleMs?: number;
      model?: string;
      usage?: SwarmLedgerUsage & {
        cachedReadTokens?: number;
        cachedWriteTokens?: number;
        thoughtTokens?: number;
      };
      settled?: boolean;
      aborted?: boolean;
      pendingCount?: number;
    };

export interface ExternalDirectState {
  runtimeId: string;
  sessionId?: string;
  active: boolean;
  model?: string;
  thoughtLevel?: string;
  mode?: string;
  busy?: boolean;
  pendingCount?: number;
  updatedAt: number;
}

export interface ExternalContextUsageReport {
  runtimeId: string;
  sessionId?: string;
  tokens: number | null;
  contextWindow: number;
  completedTurns: number;
  compactionCount: number;
  idleMs?: number;
  model?: string;
  usage?: SwarmLedgerUsage & {
    cachedReadTokens?: number;
    cachedWriteTokens?: number;
    thoughtTokens?: number;
  };
  settled: boolean;
  aborted: boolean;
  pendingCount?: number;
  updatedAt: number;
}

export interface ExternalTurnResult {
  ok: boolean;
  text: string;
  stopReason: string;
  error?: string;
  sawQuota: boolean;
  usage?: SwarmLedgerUsage;
  toolCalls: Array<{ id?: string; label: string; status: string }>;
}

export interface ExternalWorkerInputResult {
  runtimeId: string;
  sessionId: string;
  ok: boolean;
  text: string;
  stopReason: string;
  error?: string;
  sawQuota: boolean;
  usage?: SwarmLedgerUsage;
}

interface PendingWaiter<T> {
  resolve: (value: T) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
}

export class ExternalRuntimeHost {
  private unsubscribe: (() => void) | undefined;
  private readonly readyWaiters = new Map<string, PendingWaiter<{ actualModel?: string }>>();
  private readonly turnWaiters = new Map<string, PendingWaiter<ExternalTurnResult>>();

  constructor(
    private readonly pi: ExtensionAPI,
    private readonly handlers: {
      onSnapshot: (snapshot: ExternalRuntimeSnapshot) => void;
      onDirectState?: (state: ExternalDirectState) => void;
      onContextUsage?: (report: ExternalContextUsageReport) => void;
      onWorkerInputCompleted?: (result: ExternalWorkerInputResult) => void;
      now: () => number;
      randomId: (prefix: string) => string;
    },
  ) {}

  start(requesterId: string): void {
    this.stop();
    const events = this.pi.events;
    if (!events || typeof events.on !== "function") return;
    const unsub = events.on(EXTERNAL_RUNTIME_EVENT, (raw: unknown) => {
      this.handleEvent(raw);
    });
    this.unsubscribe = typeof unsub === "function" ? unsub : undefined;
    this.emit({ type: "discover", requesterId });
  }

  stop(): void {
    try {
      this.unsubscribe?.();
    } catch {
      // Best-effort unsubscribe.
    }
    this.unsubscribe = undefined;
    for (const [id, waiter] of this.readyWaiters) {
      this.clearWaiter(waiter);
      waiter.reject(new Error(`External runtime configure request ${id} cancelled during stop`));
    }
    this.readyWaiters.clear();
    for (const [id, waiter] of this.turnWaiters) {
      this.clearWaiter(waiter);
      waiter.reject(new Error(`External runtime turn ${id} cancelled during stop`));
    }
    this.turnWaiters.clear();
  }

  discover(requesterId: string): void {
    this.emit({ type: "discover", requesterId });
  }

  configure(
    params: {
      runtimeId: string;
      sessionId: string;
      cwd: string;
      role: WorkerRole;
      profile: string;
      modelId: string;
      readableDirs: string[];
      timeoutMs?: number;
    },
    signal?: AbortSignal,
  ): Promise<{ actualModel?: string }> {
    const requestId = this.handlers.randomId("extcfg");
    const timeoutMs = params.timeoutMs ?? 60_000;
    return new Promise((resolvePromise, rejectPromise) => {
      if (signal?.aborted) {
        rejectPromise(new Error("External runtime configure aborted"));
        return;
      }
      const waiter: PendingWaiter<{ actualModel?: string }> = {
        resolve: resolvePromise,
        reject: rejectPromise,
      };
      waiter.timer = setTimeout(() => {
        if (!this.readyWaiters.delete(requestId)) return;
        this.clearWaiter(waiter);
        rejectPromise(
          new Error(
            `External runtime "${params.runtimeId}" did not become ready within ${timeoutMs}ms (is pi-agy-acp loaded?)`,
          ),
        );
      }, timeoutMs);
      if (signal) {
        const onAbort = () => {
          if (!this.readyWaiters.delete(requestId)) return;
          this.clearWaiter(waiter);
          rejectPromise(new Error("External runtime configure aborted"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanupAbort = () => signal.removeEventListener("abort", onAbort);
      }
      this.readyWaiters.set(requestId, waiter);
      this.emit({
        type: "configure",
        requestId,
        runtimeId: params.runtimeId,
        sessionId: params.sessionId,
        cwd: params.cwd,
        role: params.role,
        profile: params.profile,
        modelId: params.modelId,
        readableDirs: params.readableDirs,
      });
    });
  }

  runTurn(
    params: {
      runtimeId: string;
      sessionId: string;
      prompt: string;
      messageId: string;
      fromSessionId: string;
      timeoutMs?: number;
    },
    signal?: AbortSignal,
  ): Promise<ExternalTurnResult> {
    const requestId = this.handlers.randomId("extturn");
    return new Promise((resolvePromise, rejectPromise) => {
      if (signal?.aborted) {
        rejectPromise(new Error("External runtime turn aborted"));
        return;
      }
      const waiter: PendingWaiter<ExternalTurnResult> = {
        resolve: resolvePromise,
        reject: rejectPromise,
      };
      if (params.timeoutMs && params.timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          if (!this.turnWaiters.delete(requestId)) return;
          this.clearWaiter(waiter);
          this.cancel(params.runtimeId, params.sessionId, requestId);
          rejectPromise(new Error(`External runtime turn timed out after ${params.timeoutMs}ms`));
        }, params.timeoutMs);
      }
      if (signal) {
        const onAbort = () => {
          if (!this.turnWaiters.delete(requestId)) return;
          this.clearWaiter(waiter);
          this.cancel(params.runtimeId, params.sessionId, requestId);
          rejectPromise(new Error("External runtime turn aborted"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanupAbort = () => signal.removeEventListener("abort", onAbort);
      }
      this.turnWaiters.set(requestId, waiter);
      this.emit({
        type: "run_turn",
        requestId,
        runtimeId: params.runtimeId,
        sessionId: params.sessionId,
        prompt: params.prompt,
        messageId: params.messageId,
        fromSessionId: params.fromSessionId,
      });
    });
  }

  cancel(runtimeId: string, sessionId: string, requestId?: string): void {
    this.emit({
      type: "cancel",
      runtimeId,
      sessionId,
      ...(requestId ? { requestId } : {}),
    });
  }

  shutdown(runtimeId: string, sessionId: string): void {
    this.emit({
      type: "shutdown",
      runtimeId,
      sessionId,
    });
  }

  deliverToDirect(params: {
    runtimeId: string;
    sessionId: string;
    prompt: string;
    source: "swarm_message" | "leader_advisory" | "leader_kickoff";
    messageId?: string;
    fromSessionId?: string;
    replaceTag?: string;
  }): void {
    this.emit({
      type: "direct_deliver",
      runtimeId: params.runtimeId,
      sessionId: params.sessionId,
      prompt: params.prompt,
      source: params.source,
      ...(params.messageId ? { messageId: params.messageId } : {}),
      ...(params.fromSessionId ? { fromSessionId: params.fromSessionId } : {}),
      ...(params.replaceTag ? { replaceTag: params.replaceTag } : {}),
    });
  }

  clearDirectQueue(params: { runtimeId: string; sessionId: string; replaceTag?: string }): void {
    this.emit({
      type: "direct_clear_queue",
      runtimeId: params.runtimeId,
      sessionId: params.sessionId,
      ...(params.replaceTag ? { replaceTag: params.replaceTag } : {}),
    });
  }

  publishDirectPolicy(params: {
    runtimeId?: string;
    sessionId: string;
    orchestrationMode: DirectOrchestrationMode;
    missionActive: boolean;
    requireMissionStart?: boolean;
  }): void {
    this.emit({
      type: "direct_policy",
      ...(params.runtimeId ? { runtimeId: params.runtimeId } : {}),
      sessionId: params.sessionId,
      orchestrationMode: params.orchestrationMode,
      missionActive: params.missionActive,
      ...(params.requireMissionStart !== undefined ? { requireMissionStart: params.requireMissionStart } : {}),
    });
  }

  restoreDirect(
    params: {
      runtimeId: string;
      sessionId: string;
      model?: string;
      thoughtLevel?: string;
      mode?: string;
      orchestrationMode?: DirectOrchestrationMode;
      missionActive?: boolean;
      requireMissionStart?: boolean;
      handoffPrompt: string;
      timeoutMs?: number;
    },
    signal?: AbortSignal,
  ): Promise<{ actualModel?: string }> {
    const requestId = this.handlers.randomId("extrestore");
    const timeoutMs = params.timeoutMs ?? 60_000;
    return new Promise((resolvePromise, rejectPromise) => {
      if (signal?.aborted) {
        rejectPromise(new Error("External runtime direct restore aborted"));
        return;
      }
      const waiter: PendingWaiter<{ actualModel?: string }> = {
        resolve: resolvePromise,
        reject: rejectPromise,
      };
      waiter.timer = setTimeout(() => {
        if (!this.readyWaiters.delete(requestId)) return;
        this.clearWaiter(waiter);
        rejectPromise(new Error(`External runtime "${params.runtimeId}" did not restore within ${timeoutMs}ms`));
      }, timeoutMs);
      if (signal) {
        const onAbort = () => {
          if (!this.readyWaiters.delete(requestId)) return;
          this.clearWaiter(waiter);
          rejectPromise(new Error("External runtime direct restore aborted"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanupAbort = () => signal.removeEventListener("abort", onAbort);
      }
      this.readyWaiters.set(requestId, waiter);
      this.emit({
        type: "direct_restore",
        requestId,
        runtimeId: params.runtimeId,
        sessionId: params.sessionId,
        ...(params.model ? { model: params.model } : {}),
        ...(params.thoughtLevel ? { thoughtLevel: params.thoughtLevel } : {}),
        ...(params.mode ? { mode: params.mode } : {}),
        ...(params.orchestrationMode ? { orchestrationMode: params.orchestrationMode } : {}),
        ...(params.missionActive !== undefined ? { missionActive: params.missionActive } : {}),
        ...(params.requireMissionStart !== undefined ? { requireMissionStart: params.requireMissionStart } : {}),
        handoffPrompt: params.handoffPrompt,
      });
    });
  }

  private emit(payload: ExternalRuntimeEventPayload): void {
    if (typeof this.pi.events?.emit === "function") {
      this.pi.events.emit(EXTERNAL_RUNTIME_EVENT, payload);
    }
  }

  private handleEvent(raw: unknown): void {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const msg = raw as Record<string, unknown>;
    const type = msg.type;
    if ((type === "register" || type === "models_snapshot") && typeof msg.runtimeId === "string") {
      const models: ExternalRuntimeModelEntry[] = Array.isArray(msg.models)
        ? msg.models
            .filter(
              (item): item is ExternalRuntimeModelEntry =>
                Boolean(item) &&
                typeof item === "object" &&
                typeof (item as Record<string, unknown>).modelId === "string",
            )
            .map((item) => ({
              modelId: item.modelId,
              ...(typeof item.label === "string" ? { label: item.label } : {}),
              ...(typeof item.contextWindow === "number" ? { contextWindow: item.contextWindow } : {}),
              ...(typeof item.costHint === "string" ? { costHint: item.costHint } : {}),
              ...(item.sawQuota === true ? { sawQuota: true } : {}),
              ...(typeof item.quotaSeenAt === "number" ? { quotaSeenAt: item.quotaSeenAt } : {}),
            }))
        : [];
      this.handlers.onSnapshot({
        runtimeId: msg.runtimeId,
        available: msg.available !== false,
        models,
        updatedAt: this.handlers.now(),
      });
      return;
    }

    if (type === "direct_state" && typeof msg.runtimeId === "string" && typeof msg.active === "boolean") {
      this.handlers.onDirectState?.({
        runtimeId: msg.runtimeId,
        ...(typeof msg.sessionId === "string" ? { sessionId: msg.sessionId } : {}),
        active: msg.active,
        ...(typeof msg.model === "string" && msg.model.length > 0 ? { model: msg.model } : {}),
        ...(typeof msg.thoughtLevel === "string" && msg.thoughtLevel.length > 0
          ? { thoughtLevel: msg.thoughtLevel }
          : {}),
        ...(typeof msg.mode === "string" && msg.mode.length > 0 ? { mode: msg.mode } : {}),
        ...(typeof msg.busy === "boolean" ? { busy: msg.busy } : {}),
        ...(typeof msg.pendingCount === "number" && Number.isInteger(msg.pendingCount) && msg.pendingCount >= 0
          ? { pendingCount: msg.pendingCount }
          : {}),
        updatedAt: this.handlers.now(),
      });
      return;
    }

    if (type === "context_usage" && typeof msg.runtimeId === "string") {
      const contextWindow =
        typeof msg.contextWindow === "number" && Number.isFinite(msg.contextWindow) && msg.contextWindow > 0
          ? msg.contextWindow
          : 1_048_576;
      const tokens =
        typeof msg.tokens === "number" && Number.isFinite(msg.tokens) && msg.tokens >= 0 ? msg.tokens : null;
      const completedTurns =
        typeof msg.completedTurns === "number" && Number.isInteger(msg.completedTurns) && msg.completedTurns >= 0
          ? msg.completedTurns
          : 0;
      const compactionCount =
        typeof msg.compactionCount === "number" && Number.isInteger(msg.compactionCount) && msg.compactionCount >= 0
          ? msg.compactionCount
          : 0;
      const rawUsage =
        msg.usage && typeof msg.usage === "object" && !Array.isArray(msg.usage)
          ? (msg.usage as Record<string, unknown>)
          : undefined;
      const usage = rawUsage
        ? {
            ...(typeof rawUsage.inputTokens === "number" ? { inputTokens: rawUsage.inputTokens } : {}),
            ...(typeof rawUsage.outputTokens === "number" ? { outputTokens: rawUsage.outputTokens } : {}),
            ...(typeof rawUsage.totalTokens === "number" ? { totalTokens: rawUsage.totalTokens } : {}),
            ...(typeof rawUsage.costUsd === "number" ? { costUsd: rawUsage.costUsd } : {}),
            ...(typeof rawUsage.cachedReadTokens === "number" ? { cachedReadTokens: rawUsage.cachedReadTokens } : {}),
            ...(typeof rawUsage.cachedWriteTokens === "number"
              ? { cachedWriteTokens: rawUsage.cachedWriteTokens }
              : {}),
            ...(typeof rawUsage.thoughtTokens === "number" ? { thoughtTokens: rawUsage.thoughtTokens } : {}),
          }
        : undefined;
      this.handlers.onContextUsage?.({
        runtimeId: msg.runtimeId,
        ...(typeof msg.sessionId === "string" ? { sessionId: msg.sessionId } : {}),
        tokens,
        contextWindow,
        completedTurns,
        compactionCount,
        ...(typeof msg.idleMs === "number" && Number.isFinite(msg.idleMs) && msg.idleMs >= 0
          ? { idleMs: msg.idleMs }
          : {}),
        ...(typeof msg.model === "string" && msg.model.length > 0 ? { model: msg.model } : {}),
        ...(usage ? { usage } : {}),
        settled: msg.settled === true,
        aborted: msg.aborted === true,
        ...(typeof msg.pendingCount === "number" && Number.isInteger(msg.pendingCount) && msg.pendingCount >= 0
          ? { pendingCount: msg.pendingCount }
          : {}),
        updatedAt: this.handlers.now(),
      });
      return;
    }

    if (type === "ready" && typeof msg.requestId === "string") {
      const waiter = this.readyWaiters.get(msg.requestId);
      if (!waiter) return;
      this.readyWaiters.delete(msg.requestId);
      this.clearWaiter(waiter);
      if (msg.ok === true) {
        waiter.resolve({
          ...(typeof msg.actualModel === "string" ? { actualModel: msg.actualModel } : {}),
        });
      } else {
        waiter.reject(new Error(typeof msg.error === "string" ? msg.error : "External runtime failed to configure"));
      }
      return;
    }

    if (type === "turn_completed" && typeof msg.requestId === "string") {
      const waiter = this.turnWaiters.get(msg.requestId);
      if (!waiter) return;
      this.turnWaiters.delete(msg.requestId);
      this.clearWaiter(waiter);
      const rawUsage =
        msg.usage && typeof msg.usage === "object" && !Array.isArray(msg.usage)
          ? (msg.usage as Record<string, unknown>)
          : undefined;
      const usage: SwarmLedgerUsage | undefined = rawUsage
        ? {
            ...(typeof rawUsage.inputTokens === "number" ? { inputTokens: rawUsage.inputTokens } : {}),
            ...(typeof rawUsage.outputTokens === "number" ? { outputTokens: rawUsage.outputTokens } : {}),
            ...(typeof rawUsage.totalTokens === "number" ? { totalTokens: rawUsage.totalTokens } : {}),
            ...(typeof rawUsage.costUsd === "number" ? { costUsd: rawUsage.costUsd } : {}),
          }
        : undefined;
      const toolCalls = Array.isArray(msg.toolCalls)
        ? msg.toolCalls
            .filter((item): item is { id?: string; label: string; status: string } =>
              Boolean(item && typeof item === "object" && typeof (item as Record<string, unknown>).label === "string"),
            )
            .map((item) => ({
              ...(typeof item.id === "string" ? { id: item.id } : {}),
              label: item.label,
              status: typeof item.status === "string" ? item.status : "done",
            }))
        : [];
      waiter.resolve({
        ok: msg.ok === true,
        text: typeof msg.text === "string" ? msg.text : "",
        stopReason: typeof msg.stopReason === "string" ? msg.stopReason : "end_turn",
        ...(typeof msg.error === "string" ? { error: msg.error } : {}),
        sawQuota: msg.sawQuota === true,
        ...(usage ? { usage } : {}),
        toolCalls,
      });
      return;
    }

    if (type === "worker_input_completed" && typeof msg.runtimeId === "string" && typeof msg.sessionId === "string") {
      const rawUsage =
        msg.usage && typeof msg.usage === "object" && !Array.isArray(msg.usage)
          ? (msg.usage as Record<string, unknown>)
          : undefined;
      const usage: SwarmLedgerUsage | undefined = rawUsage
        ? {
            ...(typeof rawUsage.inputTokens === "number" ? { inputTokens: rawUsage.inputTokens } : {}),
            ...(typeof rawUsage.outputTokens === "number" ? { outputTokens: rawUsage.outputTokens } : {}),
            ...(typeof rawUsage.totalTokens === "number" ? { totalTokens: rawUsage.totalTokens } : {}),
            ...(typeof rawUsage.costUsd === "number" ? { costUsd: rawUsage.costUsd } : {}),
          }
        : undefined;
      this.handlers.onWorkerInputCompleted?.({
        runtimeId: msg.runtimeId,
        sessionId: msg.sessionId,
        ok: msg.ok === true,
        text: typeof msg.text === "string" ? msg.text : "",
        stopReason: typeof msg.stopReason === "string" ? msg.stopReason : "end_turn",
        ...(typeof msg.error === "string" ? { error: msg.error } : {}),
        sawQuota: msg.sawQuota === true,
        ...(usage ? { usage } : {}),
      });
    }
  }

  private clearWaiter<T>(waiter: PendingWaiter<T>): void {
    if (waiter.timer) {
      clearTimeout(waiter.timer);
      waiter.timer = undefined;
    }
    waiter.cleanupAbort?.();
    waiter.cleanupAbort = undefined;
  }
}
