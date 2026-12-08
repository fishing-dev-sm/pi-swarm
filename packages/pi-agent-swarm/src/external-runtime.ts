import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isRecord } from "./internal-utils.js";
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

type ExtendedUsage = SwarmLedgerUsage & {
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
};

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
      usage?: ExtendedUsage;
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
      usage?: ExtendedUsage;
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
      usage?: ExtendedUsage;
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
  usage?: ExtendedUsage;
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
    this.rejectAllWaiters(this.readyWaiters, "configure request");
    this.rejectAllWaiters(this.turnWaiters, "turn");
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
    const { timeoutMs: _timeout, ...rest } = params;
    return this.awaitEventRequest(
      this.readyWaiters,
      requestId,
      {
        signal,
        timeoutMs,
        abortMessage: "External runtime configure aborted",
        timeoutMessage: `External runtime "${params.runtimeId}" did not become ready within ${timeoutMs}ms (is pi-agy-acp loaded?)`,
      },
      { type: "configure", requestId, ...rest },
    );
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
    const { timeoutMs, ...rest } = params;
    return this.awaitEventRequest(
      this.turnWaiters,
      requestId,
      {
        signal,
        timeoutMs,
        abortMessage: "External runtime turn aborted",
        timeoutMessage: `External runtime turn timed out after ${timeoutMs}ms`,
        onCancel: () => this.cancel(params.runtimeId, params.sessionId, requestId),
      },
      { type: "run_turn", requestId, ...rest },
    );
  }

  cancel(runtimeId: string, sessionId: string, requestId?: string): void {
    this.emit({ type: "cancel", runtimeId, sessionId, ...(requestId ? { requestId } : {}) });
  }

  shutdown(runtimeId: string, sessionId: string): void {
    this.emit({ type: "shutdown", runtimeId, sessionId });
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
    return this.awaitEventRequest(
      this.readyWaiters,
      requestId,
      {
        signal,
        timeoutMs,
        abortMessage: "External runtime direct restore aborted",
        timeoutMessage: `External runtime "${params.runtimeId}" did not restore within ${timeoutMs}ms`,
      },
      {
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
      },
    );
  }

  private awaitEventRequest<T>(
    waiters: Map<string, PendingWaiter<T>>,
    requestId: string,
    options: {
      signal?: AbortSignal;
      timeoutMs?: number;
      abortMessage: string;
      timeoutMessage: string;
      onCancel?: () => void;
    },
    payload: ExternalRuntimeEventPayload,
  ): Promise<T> {
    return new Promise((resolvePromise, rejectPromise) => {
      if (options.signal?.aborted) {
        rejectPromise(new Error(options.abortMessage));
        return;
      }
      const waiter: PendingWaiter<T> = { resolve: resolvePromise, reject: rejectPromise };
      const fail = (message: string) => {
        if (!waiters.delete(requestId)) return;
        this.clearWaiter(waiter);
        options.onCancel?.();
        rejectPromise(new Error(message));
      };
      if (options.timeoutMs && options.timeoutMs > 0) {
        waiter.timer = setTimeout(() => fail(options.timeoutMessage), options.timeoutMs);
      }
      if (options.signal) {
        const onAbort = () => fail(options.abortMessage);
        options.signal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanupAbort = () => options.signal?.removeEventListener("abort", onAbort);
      }
      waiters.set(requestId, waiter);
      this.emit(payload);
    });
  }

  private rejectAllWaiters<T>(waiters: Map<string, PendingWaiter<T>>, label: string): void {
    for (const [id, waiter] of waiters) {
      this.clearWaiter(waiter);
      waiter.reject(new Error(`External runtime ${label} ${id} cancelled during stop`));
    }
    waiters.clear();
  }

  private emit(payload: ExternalRuntimeEventPayload): void {
    if (typeof this.pi.events?.emit === "function") {
      this.pi.events.emit(EXTERNAL_RUNTIME_EVENT, payload);
    }
  }

  private handleEvent(raw: unknown): void {
    if (!isRecord(raw)) return;
    const msg = raw;
    const type = msg.type;
    if ((type === "register" || type === "models_snapshot") && typeof msg.runtimeId === "string") {
      const models: ExternalRuntimeModelEntry[] = Array.isArray(msg.models)
        ? msg.models
            .filter((item): item is ExternalRuntimeModelEntry => isRecord(item) && typeof item.modelId === "string")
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
      const pendingCount = nonNegInt(msg.pendingCount);
      this.handlers.onDirectState?.({
        runtimeId: msg.runtimeId,
        ...(typeof msg.sessionId === "string" ? { sessionId: msg.sessionId } : {}),
        active: msg.active,
        ...(nonEmptyStr(msg.model) ? { model: msg.model } : {}),
        ...(nonEmptyStr(msg.thoughtLevel) ? { thoughtLevel: msg.thoughtLevel } : {}),
        ...(nonEmptyStr(msg.mode) ? { mode: msg.mode } : {}),
        ...(typeof msg.busy === "boolean" ? { busy: msg.busy } : {}),
        ...(pendingCount !== undefined ? { pendingCount } : {}),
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
      const usage = parseUsage(msg.usage, true);
      const pendingCount = nonNegInt(msg.pendingCount);
      this.handlers.onContextUsage?.({
        runtimeId: msg.runtimeId,
        ...(typeof msg.sessionId === "string" ? { sessionId: msg.sessionId } : {}),
        tokens,
        contextWindow,
        completedTurns: nonNegInt(msg.completedTurns) ?? 0,
        compactionCount: nonNegInt(msg.compactionCount) ?? 0,
        ...(typeof msg.idleMs === "number" && Number.isFinite(msg.idleMs) && msg.idleMs >= 0
          ? { idleMs: msg.idleMs }
          : {}),
        ...(nonEmptyStr(msg.model) ? { model: msg.model } : {}),
        ...(usage ? { usage } : {}),
        settled: msg.settled === true,
        aborted: msg.aborted === true,
        ...(pendingCount !== undefined ? { pendingCount } : {}),
        updatedAt: this.handlers.now(),
      });
      return;
    }

    if (type === "ready" && typeof msg.requestId === "string") {
      const waiter = this.takeWaiter(this.readyWaiters, msg.requestId);
      if (!waiter) return;
      if (msg.ok === true) {
        waiter.resolve({ ...(typeof msg.actualModel === "string" ? { actualModel: msg.actualModel } : {}) });
      } else {
        waiter.reject(new Error(typeof msg.error === "string" ? msg.error : "External runtime failed to configure"));
      }
      return;
    }

    if (type === "turn_completed" && typeof msg.requestId === "string") {
      const waiter = this.takeWaiter(this.turnWaiters, msg.requestId);
      if (!waiter) return;
      const toolCalls = Array.isArray(msg.toolCalls)
        ? msg.toolCalls
            .filter(
              (item): item is { id?: string; label: string; status: string } =>
                isRecord(item) && typeof item.label === "string",
            )
            .map((item) => ({
              ...(typeof item.id === "string" ? { id: item.id } : {}),
              label: item.label,
              status: typeof item.status === "string" ? item.status : "done",
            }))
        : [];
      waiter.resolve({ ...parseTurnBase(msg), toolCalls });
      return;
    }

    if (type === "worker_input_completed" && typeof msg.runtimeId === "string" && typeof msg.sessionId === "string") {
      this.handlers.onWorkerInputCompleted?.({
        runtimeId: msg.runtimeId,
        sessionId: msg.sessionId,
        ...parseTurnBase(msg),
      });
    }
  }

  private takeWaiter<T>(waiters: Map<string, PendingWaiter<T>>, requestId: string): PendingWaiter<T> | undefined {
    const waiter = waiters.get(requestId);
    if (!waiter) return undefined;
    waiters.delete(requestId);
    this.clearWaiter(waiter);
    return waiter;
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

function nonEmptyStr(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function nonNegInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function parseUsage(raw: unknown, extended: true): ExtendedUsage | undefined;
function parseUsage(raw: unknown, extended?: false): SwarmLedgerUsage | undefined;
function parseUsage(raw: unknown, extended = false): ExtendedUsage | undefined {
  if (!isRecord(raw)) return undefined;
  const out: ExtendedUsage = {};
  for (const key of ["inputTokens", "outputTokens", "totalTokens", "costUsd"] as const) {
    if (typeof raw[key] === "number") out[key] = raw[key];
  }
  if (extended) {
    for (const key of ["cachedReadTokens", "cachedWriteTokens", "thoughtTokens"] as const) {
      if (typeof raw[key] === "number") out[key] = raw[key];
    }
  }
  return out;
}

function parseTurnBase(msg: Record<string, unknown>): Omit<ExternalTurnResult, "toolCalls"> {
  const usage = parseUsage(msg.usage);
  return {
    ok: msg.ok === true,
    text: typeof msg.text === "string" ? msg.text : "",
    stopReason: typeof msg.stopReason === "string" ? msg.stopReason : "end_turn",
    ...(typeof msg.error === "string" ? { error: msg.error } : {}),
    sawQuota: msg.sawQuota === true,
    ...(usage ? { usage } : {}),
  };
}
