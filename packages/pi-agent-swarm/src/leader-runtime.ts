import { readFile } from "node:fs/promises";
import type {
  BeforeAgentStartEvent,
  BeforeAgentStartEventResult,
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  MessageEndEvent,
  ToolCallEvent,
  ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import { hasRequiredHandoffSections } from "./context-recycling.js";
import { errorMessage, truncateUtf8Bytes } from "./internal-utils.js";
import {
  LEADER_HANDOFF_BRIDGE_APPLY_TTL_MS,
  type LeaderHandoffBridgeEntry,
  leaderHandoffBridge,
  registerLeaderHandoffSuccessor,
  takeLeaderHandoffSuccessor,
} from "./leader-handoff-bridge.js";
import {
  analyzeSessionBranch,
  buildLeaderBudgetExhaustedAdvisory,
  buildLeaderHandoffAdvisory,
  evaluateLeaderRecyclingGate,
  findHistoricalLeaderLineage,
  findLeaderLineage,
  forkLeaderLineage,
  initializeLeaderLineage,
  isReplacementBudgetExhausted,
  isSafeLeaderLineageId,
  type LeaderBudgetOverrideInput,
  type LeaderBudgetOverrideRecord,
  type LeaderBudgetOverrideSource,
  type LeaderHandoffContent,
  type LeaderLineage,
  type LeaderMaxReplacements,
  type LeaderRecyclingPolicy,
  type LeaderSessionAnalysis,
  MAX_LEADER_REPLACEMENTS,
  mergeLeaderMaxReplacements,
  overrideLeaderLineageBudget,
  publishLeaderHandoff,
  readLeaderLineage,
  shouldAnalyzeLeaderBranch,
  transitionLeaderLineage,
  updateLeaderLineage,
  validateLeaderHandoffContent,
  verifyLeaderHandoffReadable,
} from "./leader-recycling.js";
import {
  getLeaderExternalRestorer,
  getLeaderRestoreGate,
  getLeaderSessionActions,
  getLeaderSessionRestoreError,
  isLeaderSessionReady,
  type LeaderSessionActions,
  markLeaderSessionRestore,
} from "./leader-session-runtime.js";
import type { SwarmMessage } from "./protocol.js";
import type { LeaderRecyclingSettings, SwarmSettingsRuntime } from "./settings.js";

export interface ExternalLeaderContextSnapshot {
  runtimeId: string;
  tokens: number | null;
  contextWindow: number;
  completedTurns: number;
  compactionCount: number;
  model?: string;
  thoughtLevel?: string;
  mode?: string;
}

function externalLeaderAnalysis(externalCtx: ExternalLeaderContextSnapshot): LeaderSessionAnalysis {
  const percent =
    externalCtx.tokens !== null && externalCtx.contextWindow > 0
      ? (externalCtx.tokens / externalCtx.contextWindow) * 100
      : null;
  return {
    status: externalCtx.tokens !== null && externalCtx.contextWindow > 0 ? "known" : "unknown",
    completedTurns: externalCtx.completedTurns,
    contextTokens: externalCtx.tokens,
    contextWindow: externalCtx.contextWindow,
    percent,
    oldToolOutputTokens: 0,
    toolResultCountOver2KB: 0,
    compactionCount: externalCtx.compactionCount,
  };
}

function budgetStatusDerived(maxReplacements: LeaderMaxReplacements, replacementCount: number) {
  return {
    maxGenerations: maxReplacements === null ? null : maxReplacements + 1,
    remainingReplacements: maxReplacements === null ? null : Math.max(0, maxReplacements - replacementCount),
  };
}

export interface LeaderControlSnapshot {
  isLead: boolean;
  pendingKickoffIds: string[];
  pendingKickoffOwners?: Record<string, string>;
  invite?: string;
  groupDirectory?: string;
  acceptsRequests: boolean;
  color?: string;
  externalRuntime?: {
    runtimeId: string;
    model?: string;
    thoughtLevel?: string;
    mode?: string;
  };
}

export interface LeaderRuntimeHost {
  isCurrent(ctx: ExtensionContext): boolean;
  leaderSnapshot(ctx: ExtensionContext): LeaderControlSnapshot;
  externalLeaderContext?(ctx: ExtensionContext): ExternalLeaderContextSnapshot | undefined;
  externalPendingCount?(ctx: ExtensionContext): number;
  isPostTimeoutHandoffPending?(ctx: ExtensionContext): boolean;
  clearExternalLeaderQueue?(ctx: ExtensionContext, replaceTag?: string): void;
  deliverExternalLeaderPrompt?(
    ctx: ExtensionContext,
    prompt: string,
    source: "leader_advisory" | "leader_kickoff",
    replaceTag?: string,
  ): boolean;
  restoreExternalLeader?(
    ctx: ExtensionContext,
    externalRuntime: NonNullable<LeaderHandoffBridgeEntry["externalRuntime"]>,
    handoffPrompt: string,
  ): Promise<void>;
  restoreLeaderControl(ctx: ExtensionContext, entry: LeaderHandoffBridgeEntry): Promise<void>;
  commitLeaderControl(ctx: ExtensionContext, entry: LeaderHandoffBridgeEntry): Promise<void>;
  announceCommittedLeader?(ctx: ExtensionContext): Promise<void>;
  completeLeaderRestore?(ctx: ExtensionContext): void;
  rollbackLeaderControl?(ctx: ExtensionContext, entry: LeaderRestoreRecovery): Promise<void>;
  replayDeferredFollowUps?(ctx: ExtensionContext, messages: SwarmMessage[], options: { allowWake: boolean }): void;
  preserveDeferredFollowUps(ctx: ExtensionContext, recovery: LeaderRestoreRecovery): void;
  onLeaderBudgetChanged?(
    ctx: ExtensionContext,
    update: {
      lineageId: string;
      generation: number;
      maxReplacements: LeaderMaxReplacements;
      record: LeaderBudgetOverrideRecord;
    },
  ): void;
}

export interface LeaderBudgetStatus {
  enabled: boolean;
  mode: "ask" | "auto";
  lineageId?: string;
  currentGeneration: number;
  replacementCount: number;
  maxReplacements: LeaderMaxReplacements;
  maxGenerations: number | null;
  remainingReplacements: number | null;
  overridesCount: number;
}

export interface ResolvedSessionLeaderLineage {
  /** Active or ancestor lineage record on disk, if still present and readable. */
  lineage?: LeaderLineage;
  /** Lineage identifier from active/historical lineage or session handoff origin. */
  lineageId?: string;
  /** 1-based generation of this session (not the superseded tip of an ancestor lineage). */
  generation: number;
  /** Completed replacements leading up to this session (`generation - 1`). */
  replacementCount: number;
  /** Effective replacement cap for this session under current settings and ancestor policy. */
  effectiveMaxReplacements: LeaderMaxReplacements;
  /** True when this session is a rolled-back or forked ancestor rather than the active tip of `lineage`. */
  isHistoricalBranch: boolean;
}

export interface ExpandLeaderBudgetResult extends LeaderBudgetStatus {
  lineageId: string;
  previousMaxReplacements: LeaderMaxReplacements;
  record: LeaderBudgetOverrideRecord;
}

export type LeaderRestoreRecovery = Pick<LeaderHandoffBridgeEntry, "previousSessionId"> &
  Partial<Pick<LeaderHandoffBridgeEntry, "invite" | "groupDirectory" | "deferredFollowUps">>;

export interface PublishedLeaderHandoff {
  lineageId: string;
  generation: number;
  handoffPath: string;
  pendingKickoffIds: string[];
}

type StagedLeaderHandoff = {
  entry: LeaderHandoffBridgeEntry;
  applySent: boolean;
  applyAttempts: number;
  automatic: boolean;
  applyDispatch?: ReturnType<typeof setTimeout>;
  applyWatchdog?: ReturnType<typeof setTimeout>;
};

type AdvisoryMilestones = {
  soft: boolean;
  highWater: boolean;
  compactionCount: number;
};

type AdvisoryPrompt = {
  content: string;
  priority: "normal" | "high";
};

type BudgetExhaustedEscalation = {
  key: string;
  currentGeneration: number;
  maxGenerations: number;
  trigger: "context_pressure" | "post_timeout";
  signals: string[];
  inFlightWorkerCount: number;
};

type AdvisoryDecision =
  | { kind: "handoff"; advisory: AdvisoryPrompt }
  | { kind: "budget_exhausted"; escalation: BudgetExhaustedEscalation };

type NotifyContext = {
  ui: { notify(message: string, level: "info" | "warning" | "error"): void };
};

const LEADER_HANDOFF_CUSTOM_TYPE = "pi-agent-swarm:leader-handoff";
const LEADER_ADVISORY_CUSTOM_TYPE = "pi-agent-swarm:leader-advisory";
const LEADER_APPLY_WATCHDOG_MS = 12_000;
const LEADER_APPLY_DELIVERY_ATTEMPTS = 2;
const LEADER_MODEL_RESTORE_TIMEOUT_MS = 10_000;

/** Owns only leader replacement state; worker recycling remains in SwarmController. */
export class LeaderRuntime {
  private staged?: StagedLeaderHandoff;
  /** A turn is running: inbound worker messages must survive it instead of landing in a dying session. */
  private turnActive = false;
  /** Only a lead with leader recycling enabled holds inbound messages for a possible handoff. */
  private turnDeferEligible = false;
  private turnDeferred: SwarmMessage[] = [];
  private readonly advisoryMilestones = new Map<string, AdvisoryMilestones>();
  /** One-shot deduplication for budget-exhausted escalation notices per lineage generation + cap. */
  private readonly budgetExhaustedNotified = new Set<string>();
  private handoffBatch?: { handoffCallId?: string; mixed: boolean };
  private applying = false;
  /** The replacement already started its successor: the predecessor guard no longer applies. */
  private successorStarted = false;
  private restoring: object | undefined;
  private restored: object | undefined;
  private replacingSession = false;
  private autoDispatch?: ReturnType<typeof setTimeout>;
  private autoResponsePending = false;
  private postTimeoutAdvisoryDispatched = false;
  /** Set once the user was told that automatic handoffs are circuit-broken. */
  private autoCircuitWarningShown = false;

  constructor(
    private readonly pi: ExtensionAPI,
    private readonly settings: SwarmSettingsRuntime,
    private readonly host: LeaderRuntimeHost,
  ) {}

  reset(ctx?: ExtensionContext): void {
    const staged = this.staged;
    if (staged) {
      this.clearStagedTimers(staged);
      if ((staged.entry.deferredFollowUps?.length ?? 0) > 0) {
        if (!ctx) throw new Error("Cannot reset a leader handoff with deferred follow-ups without a recovery context.");
        this.host.preserveDeferredFollowUps(ctx, staged.entry);
      }
      leaderHandoffBridge.take(staged.entry.token, staged.entry.previousSessionFile);
    }
    if (this.turnDeferred.length > 0) {
      if (!ctx) throw new Error("Cannot reset a leader turn with deferred follow-ups without a recovery context.");
      // The session is going away, so retain the accepted messages for recovery instead of
      // replaying them into a session that is already being torn down.
      this.host.preserveDeferredFollowUps(ctx, {
        previousSessionId: ctx.sessionManager.getSessionId(),
        deferredFollowUps: this.takeTurnDeferredMessages(),
      });
    }
    if (this.autoDispatch) clearTimeout(this.autoDispatch);
    this.staged = undefined;
    this.turnActive = false;
    this.turnDeferEligible = false;
    this.turnDeferred = [];
    this.autoDispatch = undefined;
    this.autoResponsePending = false;
    this.postTimeoutAdvisoryDispatched = false;
    this.autoCircuitWarningShown = false;
    this.advisoryMilestones.clear();
    this.budgetExhaustedNotified.clear();
    this.handoffBatch = undefined;
    this.applying = false;
    this.successorStarted = false;
    this.restoring = undefined;
    this.restored = undefined;
    this.replacingSession = false;
  }

  async beforeAgentStart(
    _event: BeforeAgentStartEvent,
    ctx: ExtensionContext,
  ): Promise<BeforeAgentStartEventResult | undefined> {
    const config = this.settings.get().settings.leaderRecycling;
    // Automatic handoff is requested only at agent_settled, after the triggering user turn is durable.
    if (config.mode === "auto") return undefined;
    const decision = await this.createAdvisoryDecision(ctx);
    if (!decision) return undefined;
    if (decision.kind === "budget_exhausted") {
      const content = this.prepareBudgetExhaustedEscalation(ctx, decision.escalation);
      if (!content) return undefined;
      return {
        message: {
          customType: LEADER_ADVISORY_CUSTOM_TYPE,
          content,
          display: false,
        },
      };
    }
    return {
      message: {
        customType: LEADER_ADVISORY_CUSTOM_TYPE,
        content: decision.advisory.content,
        display: false,
      },
    };
  }

  /** Activate batch guards only for a lead leader-tool turn; ordinary assistant turns remain untouched. */
  observeMessageEnd(event: MessageEndEvent, ctx: ExtensionContext): void {
    // Sequential tool execution emits message_end for every toolResult; only a new
    // assistant message may replace the batch captured for its original tool calls.
    if (event.message.role !== "assistant") return;
    this.handoffBatch = undefined;
    if (
      !this.settings.get().settings.leaderRecycling.enabled ||
      !this.host.leaderSnapshot(ctx).isLead ||
      event.message.stopReason !== "toolUse" ||
      !Array.isArray(event.message.content)
    )
      return;
    const toolCalls = event.message.content.filter((item) => item.type === "toolCall");
    const handoffCalls = toolCalls.filter((item) => item.name === "leader_handoff");
    if (handoffCalls.length === 0) return;
    this.handoffBatch = {
      handoffCallId: handoffCalls.length === 1 ? handoffCalls[0]?.id : undefined,
      mixed: toolCalls.length !== 1 || handoffCalls.length !== 1,
    };
  }

  beforeToolCall(event: ToolCallEvent): ToolCallEventResult | undefined {
    if ((this.staged || this.applying) && !this.successorStarted) {
      return {
        block: true,
        terminate: true,
        reason: "The leader handoff is already finalized; no more tools may change the predecessor workspace.",
      };
    }
    const batch = this.handoffBatch;
    if (!batch) return undefined;
    if (batch.mixed) {
      return {
        block: true,
        reason: "Do not mix leader_handoff with other tools or duplicate it; retry leader_handoff alone.",
      };
    }
    if (event.toolName === "leader_handoff" && event.toolCallId === batch.handoffCallId) return undefined;
    return undefined;
  }

  noteTurnEnd(): void {
    this.handoffBatch = undefined;
  }

  noteAgentEnd(_ctx: ExtensionContext): void {
    if (this.autoDispatch) clearTimeout(this.autoDispatch);
    this.autoDispatch = undefined;
    this.handoffBatch = undefined;
  }

  isRestoring(): boolean {
    return this.restoring !== undefined;
  }

  /** True while a leader handoff owns the session: worker handoffs must not start a competing one. */
  isHandoffInProgress(): boolean {
    return this.restoring !== undefined || this.staged !== undefined || this.applying;
  }

  shouldDeferFollowUp(): boolean {
    return this.isHandoffInProgress() || (this.turnActive && this.turnDeferEligible);
  }

  deferFollowUp(message: SwarmMessage): void {
    if (!this.staged) {
      // A message that arrives while a recycling lead runs a turn may belong to a handoff that turn
      // publishes, so it is held for the successor; the settled boundary replays it otherwise.
      if (!this.turnActive || !this.turnDeferEligible) {
        throw new Error("The leader handoff is no longer accepting deferred follow-ups.");
      }
      this.turnDeferred.push({ ...message });
      return;
    }
    const pending = this.staged.entry.deferredFollowUps ?? [];
    pending.push({ ...message });
    this.staged.entry.deferredFollowUps = pending;
  }

  /**
   * Opens the defer gate as soon as the successor's kickoff run starts: Pi has already set
   * `_isAgentRunActive` and locked the restored model at `agent_start`, so inbound worker
   * messages queue as follow-ups instead of being rejected for the whole kickoff run.
   */
  async agentStarted(ctx: ExtensionContext): Promise<void> {
    this.turnActive = true;
    this.turnDeferEligible =
      this.settings.get().settings.leaderRecycling.enabled && this.host.leaderSnapshot(ctx).isLead;
    if (!this.restoring) return;
    await this.completeRestoreGate(ctx);
  }

  async agentSettled(ctx: ExtensionContext, aborted = false): Promise<void> {
    // Fallback for a kickoff that never started a run (for example an input handler consumed it).
    if (this.restoring) await this.completeRestoreGate(ctx);
    this.turnActive = false;
    const staged = this.staged;
    if (staged && this.turnDeferred.length > 0) {
      staged.entry.deferredFollowUps = [...(staged.entry.deferredFollowUps ?? []), ...this.turnDeferred];
      this.turnDeferred = [];
    }
    if (!staged && !this.applying && this.turnDeferred.length > 0) {
      // The turn ended without a handoff: deliver what the worker sent while it was running.
      this.releaseTurnDeferred(ctx, aborted);
    }
    if (staged && !staged.applySent && !this.applying) {
      if (!this.isCurrent(ctx, staged.entry.previousSessionId)) return;
      // The short TTL covers only the settled-to-command boundary; apply renews it before newSession.
      leaderHandoffBridge.arm(staged.entry.token, staged.entry.previousSessionFile);
      this.scheduleApplyDispatch(staged, ctx);
      return;
    }
    const externalPending = this.host.externalPendingCount?.(ctx) ?? 0;
    if (externalPending > 0) {
      // Wait until the external runtime drains its queued messages before evaluating auto-handoff
      // or judging whether a previous automatic advisory went unanswered.
      return;
    }
    if (this.autoResponsePending && !this.staged && !this.applying) {
      this.autoResponsePending = false;
      if (!aborted) {
        await this.noteAutoFailure(ctx, "The model did not publish a leader handoff before the automatic turn ended.");
        // A failed automatic response is a new attempt, not a duplicate milestone advisory.
        this.advisoryMilestones.clear();
        this.postTimeoutAdvisoryDispatched = false;
      }
    }
    if (aborted || this.staged || this.applying) return;
    const config = this.settings.get().settings.leaderRecycling;
    if (!config.enabled || config.mode !== "auto") return;
    const sessionId = ctx.sessionManager.getSessionId();
    const activeExternal = this.host.leaderSnapshot(ctx).externalRuntime;
    const handoffToolName = activeExternal ? "swarm_leader_handoff" : "leader_handoff";
    const decision = await this.createAdvisoryDecision(ctx);
    let advisory = decision?.kind === "handoff" ? decision.advisory : undefined;
    let budgetEscalation = decision?.kind === "budget_exhausted" ? decision.escalation : undefined;
    if (!advisory && this.host.isPostTimeoutHandoffPending?.(ctx) && !this.postTimeoutAdvisoryDispatched) {
      const canRecycle = await this.canRecycleLeader(ctx);
      if (canRecycle && this.isCurrent(ctx, sessionId) && !this.staged && !this.applying) {
        this.postTimeoutAdvisoryDispatched = true;
        advisory = {
          priority: "high",
          content: [
            "[Pi Agent Swarm post-timeout leader handoff]",
            "The previous mission countdown expired and closed in convergence mode.",
            "End this leader generation cleanly and hand off to a fresh successor session before starting a new mission countdown.",
          ].join("\n"),
        };
      } else if (!budgetEscalation && this.isCurrent(ctx, sessionId) && !this.staged && !this.applying) {
        budgetEscalation = await this.evaluatePostTimeoutBudgetExhausted(ctx, sessionId);
      }
    }
    if (!this.isCurrent(ctx, sessionId) || this.staged || this.applying) return;
    if (!advisory) {
      if (!budgetEscalation) return;
      const escalationContent = this.prepareBudgetExhaustedEscalation(ctx, budgetEscalation);
      if (!escalationContent) return;
      // Do NOT set autoResponsePending here: asking the user for budget authorization is not a failed handoff.
      const dispatch = setTimeout(() => {
        if (this.autoDispatch === dispatch) this.autoDispatch = undefined;
        if (!this.isCurrent(ctx, sessionId) || this.staged || this.applying) return;
        try {
          this.deliverAdvisoryPrompt(ctx, escalationContent);
        } catch (error) {
          this.notify(ctx, `Could not deliver leader budget-exhausted escalation: ${errorMessage(error)}`, "warning");
        }
      }, 0);
      if (this.autoDispatch) clearTimeout(this.autoDispatch);
      this.autoDispatch = dispatch;
      return;
    }
    const automatic = `${advisory.content}\n\nAutomatic leader recycling is enabled. Call ${handoffToolName} now with all ten sections; do not answer the user first.`;
    const dispatch = setTimeout(() => {
      if (this.autoDispatch === dispatch) this.autoDispatch = undefined;
      if (!this.isCurrent(ctx, sessionId) || this.staged || this.applying) return;
      try {
        this.autoResponsePending = true;
        this.deliverAdvisoryPrompt(ctx, automatic);
      } catch (error) {
        this.autoResponsePending = false;
        this.notify(ctx, `Could not request automatic leader handoff: ${errorMessage(error)}`, "error");
        void this.noteAutoFailure(ctx, `Automatic leader handoff dispatch failed: ${errorMessage(error)}`);
      }
    }, 0);
    if (this.autoDispatch) clearTimeout(this.autoDispatch);
    this.autoDispatch = dispatch;
  }

  /**
   * Resolves the lineage and real generation of the current session across:
   * 1. Active tip ownership (`lineage.leaderSessionId === sessionId`),
   * 2. Recorded historical ownership (`lineage.generationSessions`), and
   * 3. Legacy/forked session branch handoff markers (`pi-agent-swarm:leader-handoff`).
   */
  async resolveSessionLineage(ctx: ExtensionContext): Promise<ResolvedSessionLeaderLineage | undefined> {
    const sessionId = ctx.sessionManager.getSessionId();
    const configuredMax = this.settings.get().settings.leaderRecycling.maxReplacements;
    const active = await this.findCurrentLineage(ctx, sessionId);
    if (!this.isCurrent(ctx, sessionId)) return undefined;
    if (active) {
      return {
        lineage: active,
        lineageId: active.lineageId,
        generation: active.currentGeneration,
        replacementCount: active.replacementCount,
        effectiveMaxReplacements: mergeLeaderMaxReplacements(configuredMax, active.policy.maxReplacements),
        isHistoricalBranch: false,
      };
    }
    const historical = await findHistoricalLeaderLineage(ctx.cwd, sessionId, (message) =>
      this.notify(ctx, message, "warning"),
    );
    if (!this.isCurrent(ctx, sessionId)) return undefined;
    if (historical) {
      return {
        lineage: historical.lineage,
        lineageId: historical.lineage.lineageId,
        generation: historical.generation,
        replacementCount: historical.generation - 1,
        effectiveMaxReplacements: mergeLeaderMaxReplacements(configuredMax, historical.lineage.policy.maxReplacements),
        isHistoricalBranch: true,
      };
    }
    const origin = readSessionHandoffOrigin(ctx);
    if (!origin) return undefined;
    let ancestor: LeaderLineage | undefined;
    try {
      ancestor = await readLeaderLineage(ctx.cwd, origin.lineageId);
    } catch {
      ancestor = undefined;
    }
    if (!this.isCurrent(ctx, sessionId)) return undefined;
    const replacementCount = origin.generation - 1;
    let effectiveMax = mergeLeaderMaxReplacements(configuredMax, ancestor?.policy.maxReplacements);
    if (effectiveMax !== null && effectiveMax < replacementCount) {
      effectiveMax = replacementCount > MAX_LEADER_REPLACEMENTS ? null : replacementCount;
    }
    return {
      ...(ancestor ? { lineage: ancestor } : {}),
      lineageId: ancestor?.lineageId ?? origin.lineageId,
      generation: origin.generation,
      replacementCount,
      effectiveMaxReplacements: effectiveMax,
      isHistoricalBranch: true,
    };
  }

  /** True when leader recycling is enabled, persisted, within replacement budget, and not circuit-broken. */
  async canRecycleLeader(ctx: ExtensionContext): Promise<boolean> {
    const config = this.settings.get().settings.leaderRecycling;
    if (!config.enabled || !this.host.leaderSnapshot(ctx).isLead || !ctx.sessionManager.getSessionFile()) return false;
    const sessionId = ctx.sessionManager.getSessionId();
    const resolved = await this.resolveSessionLineage(ctx);
    if (!this.isCurrent(ctx, sessionId)) return false;
    if (resolved) {
      if (isReplacementBudgetExhausted(resolved.replacementCount, resolved.effectiveMaxReplacements)) return false;
      if (
        !resolved.isHistoricalBranch &&
        resolved.lineage &&
        config.mode === "auto" &&
        (resolved.lineage.autoCircuitOpen || (resolved.lineage.autoFailures ?? 0) >= 3)
      ) {
        return false;
      }
    }
    return true;
  }

  async getBudgetStatus(ctx: ExtensionContext): Promise<LeaderBudgetStatus> {
    const config = this.settings.get().settings.leaderRecycling;
    const resolved = ctx.sessionManager.getSessionFile() ? await this.resolveSessionLineage(ctx) : undefined;
    const currentGeneration = resolved?.generation ?? 1;
    const replacementCount = resolved?.replacementCount ?? 0;
    const maxReplacements = config.enabled
      ? resolved
        ? resolved.effectiveMaxReplacements
        : config.maxReplacements
      : null;
    return {
      enabled: config.enabled,
      mode: config.mode,
      ...(resolved?.lineageId ? { lineageId: resolved.lineageId } : {}),
      currentGeneration,
      replacementCount,
      maxReplacements,
      ...budgetStatusDerived(maxReplacements, replacementCount),
      overridesCount: resolved?.lineage?.budgetOverrides?.length ?? 0,
    };
  }

  async expandBudget(
    ctx: ExtensionContext,
    input: LeaderBudgetOverrideInput,
    source: LeaderBudgetOverrideSource,
  ): Promise<ExpandLeaderBudgetResult> {
    const config = this.settings.get().settings.leaderRecycling;
    if (!config.enabled) throw new Error("Leader recycling is disabled. Enable leaderRecycling.enabled first.");
    if (!this.host.leaderSnapshot(ctx).isLead) {
      throw new Error("Leader budget expansion is available only in the lead session.");
    }
    if (!ctx.sessionManager.getSessionFile()) {
      throw new Error("Leader budget expansion requires a persisted session file.");
    }
    const sessionId = ctx.sessionManager.getSessionId();
    const lineage = await this.ensureLineage(
      ctx,
      sessionId,
      "Continue the active leader objective with an expanded generation budget.",
      leaderPolicy(config),
    );
    const { lineage: updated, record } = await overrideLeaderLineageBudget({
      projectRoot: ctx.cwd,
      lineageId: lineage.lineageId,
      input,
      source,
      configuredMaxReplacements: config.maxReplacements,
      expectedGeneration: lineage.currentGeneration,
    });
    this.assertCurrent(ctx, sessionId);
    this.advisoryMilestones.clear();
    this.budgetExhaustedNotified.clear();
    this.notifyBudgetChanged(ctx, updated, record);
    const maxReplacements = updated.policy.maxReplacements;
    return {
      enabled: config.enabled,
      mode: config.mode,
      lineageId: updated.lineageId,
      currentGeneration: updated.currentGeneration,
      replacementCount: updated.replacementCount,
      previousMaxReplacements: record.previousMaxReplacements,
      maxReplacements,
      ...budgetStatusDerived(maxReplacements, updated.replacementCount),
      overridesCount: updated.budgetOverrides?.length ?? 0,
      record,
    };
  }

  isLeaderReplacementShutdown(): boolean {
    return this.replacingSession;
  }

  async publish(
    content: LeaderHandoffContent,
    ctx: ExtensionContext,
    budgetOverride?: LeaderBudgetOverrideInput,
  ): Promise<PublishedLeaderHandoff> {
    // publishInternal clears the marker before it can fail, so capture it first.
    const automatic = this.autoResponsePending;
    // Pi reports an assistant tool call only after the model finished streaming its arguments, so
    // worker messages accepted earlier in that turn would land in the doomed session's queues.
    // Opening the gate here keeps them for the successor instead.
    try {
      return await this.publishInternal(content, ctx, automatic, budgetOverride);
    } catch (error) {
      // The turn is still running: keep the buffered messages for a same-turn retry, and let the
      // settled boundary replay them with the right triggerTurn if the turn ends without a handoff.
      if (automatic) {
        // The settle boundary counts exactly one failure per automatic turn; counting here would
        // double count a same-turn retry that the model can still recover from.
        this.autoResponsePending = true;
      }
      throw error;
    }
  }

  /** Hands messages held during a failed publication back to the controller for delivery. */
  /**
   * Removes and returns the inbound messages buffered for the running turn so a shutdown path can
   * preserve their full text instead of replaying them into a session that is already gone.
   */
  takeTurnDeferredMessages(): SwarmMessage[] {
    const pending = this.turnDeferred;
    this.turnDeferred = [];
    return pending;
  }

  private releaseTurnDeferred(ctx: ExtensionContext, aborted = false): void {
    const pending = this.turnDeferred;
    this.turnDeferred = [];
    // An interrupt must never wake the model again: Pi runs each trigger as a separate deferred
    // settled action, so a run started here would outlive the user's Esc, Ctrl+C, or /new.
    if (pending.length > 0) this.replayDeferredFollowUps(ctx, pending, !aborted);
  }

  private async publishInternal(
    content: LeaderHandoffContent,
    ctx: ExtensionContext,
    automatic: boolean,
    budgetOverride?: LeaderBudgetOverrideInput,
  ): Promise<PublishedLeaderHandoff> {
    const config = this.settings.get().settings.leaderRecycling;
    if (!config.enabled) throw new Error("Leader recycling is disabled. Enable leaderRecycling.enabled first.");
    const control = this.host.leaderSnapshot(ctx);
    if (!control.isLead) throw new Error("leader_handoff is available only in the lead session.");
    if (this.staged || this.applying) throw new Error("A leader handoff is already staged or being applied.");
    const previousSessionFile = ctx.sessionManager.getSessionFile();
    if (!previousSessionFile) throw new Error("Leader handoff requires a persisted session file.");
    const previousSessionId = ctx.sessionManager.getSessionId();
    const policy = leaderPolicy(config);
    const pendingText =
      control.pendingKickoffIds.length > 0
        ? `\n\nIn-flight worker replies at replacement: ${control.pendingKickoffIds.join(", ")}. The successor restores these expected replies and the new lead route; replies arriving during the process-local switch gap may need to be resent by the worker.`
        : "\n\nIn-flight worker replies at replacement: none.";
    const handedContent = { ...content, currentState: appendInFlightEvidence(content.currentState, pendingText) };
    // Validate before creating or transitioning durable state; invalid model content must leave the lineage active.
    validateLeaderHandoffContent(handedContent, ctx.cwd);

    if (!budgetOverride) {
      const precheck = await this.resolveSessionLineage(ctx);
      this.assertCurrent(ctx, previousSessionId);
      if (
        precheck?.isHistoricalBranch &&
        isReplacementBudgetExhausted(precheck.replacementCount, precheck.effectiveMaxReplacements)
      ) {
        throw new Error(
          "Leader replacement budget is exhausted. After explicit user authorization, expand via leader_budget / budgetOverride (choosing a justified finite cap, or unlimited only if the user explicitly authorized unlimited iterations) or ask the user to run /swarm handoff --override.",
        );
      }
    }

    let lineage = await this.ensureLineage(ctx, previousSessionId, content.originalObjective, policy);
    // A reload/reset can abandon the in-memory bridge after durable publication started.
    // Fail that orphaned attempt and reuse its lineage so replacementCount cannot be reset.
    if (lineage.state === "handoff_ready" || lineage.state === "replacing") {
      lineage = await transitionLeaderLineage(ctx.cwd, lineage.lineageId, "failed", {
        expectedGeneration: lineage.currentGeneration,
        patch: { failure: "The predecessor reset before applying its staged leader handoff." },
      });
      this.assertCurrent(ctx, previousSessionId);
    }
    if (lineage.state === "failed") {
      lineage = await transitionLeaderLineage(ctx.cwd, lineage.lineageId, "active", {
        expectedGeneration: lineage.currentGeneration,
      });
      this.assertCurrent(ctx, previousSessionId);
    }
    if (lineage.state !== "active" && lineage.state !== "handoff_pending") {
      throw new Error(`Leader lineage cannot publish a handoff (${lineage.state}).`);
    }
    if (budgetOverride) {
      const { lineage: expanded, record } = await overrideLeaderLineageBudget({
        projectRoot: ctx.cwd,
        lineageId: lineage.lineageId,
        input: budgetOverride,
        source: "model",
        configuredMaxReplacements: policy.maxReplacements,
        expectedGeneration: lineage.currentGeneration,
      });
      this.assertCurrent(ctx, previousSessionId);
      lineage = expanded;
      this.advisoryMilestones.clear();
      this.budgetExhaustedNotified.clear();
      this.notifyBudgetChanged(ctx, expanded, record);
    }
    const effectivePolicy: LeaderRecyclingPolicy = {
      ...policy,
      maxReplacements: mergeLeaderMaxReplacements(policy.maxReplacements, lineage.policy.maxReplacements),
    };
    if (isReplacementBudgetExhausted(lineage.replacementCount, effectivePolicy.maxReplacements)) {
      throw new Error(
        "Leader replacement budget is exhausted. After explicit user authorization, expand via leader_budget / budgetOverride (choosing a justified finite cap, or unlimited only if the user explicitly authorized unlimited iterations) or ask the user to run /swarm handoff --override.",
      );
    }
    if (lineage.state === "active") {
      lineage = await transitionLeaderLineage(ctx.cwd, lineage.lineageId, "handoff_pending", {
        expectedGeneration: lineage.currentGeneration,
        patch: { leaderSessionId: previousSessionId },
      });
      this.assertCurrent(ctx, previousSessionId);
    }

    let published: Awaited<ReturnType<typeof publishLeaderHandoff>>;
    try {
      published = await publishLeaderHandoff({
        projectRoot: ctx.cwd,
        lineageId: lineage.lineageId,
        generation: lineage.currentGeneration,
        content: handedContent,
      });
      this.assertCurrent(ctx, previousSessionId);
    } catch (error) {
      await transitionLeaderLineage(ctx.cwd, lineage.lineageId, "active", {
        expectedGeneration: lineage.currentGeneration,
        patch: { failure: errorMessage(error) },
      }).catch(() => undefined);
      throw error;
    }
    const externalCtx = this.host.externalLeaderContext?.(ctx);
    const analysis = externalCtx
      ? externalLeaderAnalysis(externalCtx)
      : (() => {
          const usage = ctx.getContextUsage();
          return usage ? analyzeSessionBranch(ctx.sessionManager.getBranch(), usage) : undefined;
        })();
    await transitionLeaderLineage(ctx.cwd, lineage.lineageId, "replacing", {
      expectedGeneration: lineage.currentGeneration,
      patch: {
        policy: effectivePolicy,
        pendingKickoffIds: control.pendingKickoffIds,
        contextUsage: analysis,
      },
    });
    this.assertCurrent(ctx, previousSessionId);
    const entry = leaderHandoffBridge.put({
      lineageId: lineage.lineageId,
      generation: lineage.currentGeneration,
      replacementCount: lineage.replacementCount,
      policy: effectivePolicy,
      handoffPath: published.handoffPath,
      previousSessionFile,
      previousSessionId,
      ...(control.pendingKickoffOwners && Object.keys(control.pendingKickoffOwners).length > 0
        ? { pendingKickoffOwners: control.pendingKickoffOwners }
        : {}),
      name: ctx.sessionManager.getSessionName(),
      color: control.color,
      model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
      thinkingLevel: this.pi.getThinkingLevel(),
      ...(control.externalRuntime ? { externalRuntime: control.externalRuntime } : {}),
      invite: control.invite,
      groupDirectory: control.groupDirectory,
      acceptsRequests: control.acceptsRequests,
      nextAction: content.nextAction,
      automatic,
      editorDraft: ctx.hasUI ? ctx.ui.getEditorText() : undefined,
    });
    this.staged = { entry, applySent: false, applyAttempts: 0, automatic };
    // Clear any stale queued prompts (e.g. duplicate advisories or expired mission notices)
    // in the external runtime before the doomed predecessor session is replaced.
    this.host.clearExternalLeaderQueue?.(ctx);
    // Adopt every message this turn already accepted: it belongs to the successor, not the predecessor.
    if (this.turnDeferred.length > 0) {
      entry.deferredFollowUps = [...(entry.deferredFollowUps ?? []), ...this.turnDeferred];
      this.turnDeferred = [];
    }
    this.autoResponsePending = false;
    return {
      lineageId: lineage.lineageId,
      generation: lineage.currentGeneration,
      handoffPath: published.handoffPath,
      pendingKickoffIds: control.pendingKickoffIds,
    };
  }

  async handoffCommand(args: string, ctx: ExtensionCommandContext): Promise<void> {
    this.autoResponsePending = false;
    const trimmed = args.trim();
    if (trimmed.startsWith("--apply")) {
      const match = /^--apply\s+(\S+)$/.exec(trimmed);
      if (!match) throw new Error("Usage: /swarm handoff --apply <token>");
      await this.apply(match[1] as string, ctx);
      return;
    }
    if (this.staged || this.applying) throw new Error("A leader handoff is already staged or being applied.");
    if (!this.settings.get().settings.leaderRecycling.enabled) throw new Error("Leader recycling is disabled.");
    if (!this.host.leaderSnapshot(ctx).isLead) throw new Error("Only the lead session can hand off.");
    if (trimmed.length > 0) {
      const overrideInput = parseHandoffOverrideArgs(trimmed);
      if (!overrideInput) {
        throw new Error("Usage: /swarm handoff [--override [+N | N | unlimited]] [--apply <token>]");
      }
      await this.expandBudget(ctx, overrideInput, "user_command");
    }
    const activeExternal = this.host.leaderSnapshot(ctx).externalRuntime;
    const handoffTool = activeExternal ? "swarm_leader_handoff" : "leader_handoff";
    const handoffPrompt = `The user requested a leader context handoff. Call ${handoffTool} now with all ten required sections, then stop. Do not answer the user first.`;
    await this.deliverAdvisoryPrompt(ctx, handoffPrompt);
  }

  async restore(ctx: ExtensionContext, previousSessionFile?: string): Promise<"none" | "restored" | "failed"> {
    const registration = takeLeaderHandoffSuccessor(ctx.sessionManager, previousSessionFile);
    if (!registration) return "none";
    const restoreSession = ctx.sessionManager;
    if (this.restored !== restoreSession) this.restored = undefined;
    this.restoring = restoreSession;
    let entry: LeaderHandoffBridgeEntry | undefined;
    let committed = false;
    try {
      entry = leaderHandoffBridge.take(registration.token, registration.previousSessionFile);
      const restoreError = getLeaderSessionRestoreError(ctx.sessionManager);
      if (restoreError) throw new Error(`The successor handoff message could not be injected: ${restoreError}`);
      if (!entry) throw new Error("The staged leader handoff is unknown or expired.");
      const lineage = await readLeaderLineage(ctx.cwd, entry.lineageId);
      this.assertCurrent(ctx, ctx.sessionManager.getSessionId());
      if (lineage.state !== "replacing" || lineage.currentGeneration !== entry.generation) {
        throw new Error("The staged leader lineage is no longer waiting for this successor.");
      }
      // Verify before joining or broadcasting leadership so a bad artifact has no group side effects.
      await verifyLeaderHandoffReadable(ctx.cwd, entry.lineageId, entry.generation + 1, entry.handoffPath);
      this.assertCurrent(ctx, ctx.sessionManager.getSessionId());
      await this.host.restoreLeaderControl(ctx, entry);
      this.assertCurrent(ctx, ctx.sessionManager.getSessionId());
      await transitionLeaderLineage(ctx.cwd, entry.lineageId, "active", {
        expectedGeneration: entry.generation,
        patch: {
          leaderSessionId: ctx.sessionManager.getSessionId(),
          successorSessionId: ctx.sessionManager.getSessionId(),
          autoFailures: 0,
          autoCircuitOpen: false,
        },
      });
      committed = true;
      this.autoResponsePending = false;
      this.autoCircuitWarningShown = false;
      // Once active(G+1) commits, the predecessor is permanently replaced. Recovery can only
      // degrade individual steps; it must never roll leadership back to the dead session.
      try {
        await this.host.commitLeaderControl(ctx, entry);
      } catch (error) {
        this.notify(
          ctx,
          `Leader generation ${entry.generation + 1} is committed; a recovery step needs retry: ${errorMessage(error)}`,
          "warning",
        );
      }
      if (!this.host.isCurrent(ctx)) return "failed";
      this.restored = restoreSession;
      markLeaderSessionRestore(ctx.sessionManager, true);
      this.host.completeLeaderRestore?.(ctx);
      return "restored";
    } catch (error) {
      markLeaderSessionRestore(ctx.sessionManager, false);
      const recovery: LeaderRestoreRecovery | undefined = entry
        ? entry
        : registration.previousSessionId
          ? {
              previousSessionId: registration.previousSessionId,
              groupDirectory: registration.groupDirectory,
            }
          : undefined;
      if (recovery && this.host.isCurrent(ctx)) {
        if (!committed) {
          await this.host.rollbackLeaderControl?.(ctx, recovery).catch((rollbackError) => {
            this.notify(ctx, `Could not roll back failed leader restoration: ${errorMessage(rollbackError)}`, "error");
          });
        }
      }
      this.notify(ctx, `Could not restore the successor leader: ${errorMessage(error)}`, "error");
      if (entry?.automatic ?? registration.automatic) {
        this.autoResponsePending = false;
        await this.recordAutoFailureSafely(
          ctx,
          `Leader handoff restore failed: ${errorMessage(error)}`,
          registration.lineageId,
        );
      }
      if (!committed && this.host.isCurrent(ctx)) {
        await transitionLeaderLineage(ctx.cwd, registration.lineageId, "failed", {
          expectedGeneration: registration.generation,
          patch: { failure: errorMessage(error) },
        }).catch(() => undefined);
      }
      return "failed";
    } finally {
      // A committed restore keeps the gate closed: session_start runs before Pi executes
      // withSession, so opening it here would let an early worker reply start a turn on the
      // successor's default model, before setModel/setThinkingLevel run. The successor's
      // agent_start opens it, agentSettled is only the fallback.
      if (this.restoring === restoreSession && !committed) this.restoring = undefined;
    }
  }

  private async apply(token: string, ctx: ExtensionCommandContext): Promise<void> {
    const previousSessionFile = ctx.sessionManager.getSessionFile();
    let entry: LeaderHandoffBridgeEntry | undefined;
    // Capture the staged entry before the first fallible step: an expired bridge must still
    // count as an automatic failure and still release the defer gate in the catch block.
    const staged: StagedLeaderHandoff | undefined = this.staged;
    if (this.applying) throw new Error("Leader handoff apply is already in progress.");
    this.applying = true;
    let reachedSuccessor = false;
    let ownsStaged = false;
    try {
      if (!previousSessionFile) throw new Error("Leader handoff apply requires a session file.");
      entry = leaderHandoffBridge.peek(token, previousSessionFile);
      if (!entry) throw new Error("The leader handoff token is unknown or expired.");
      if (!staged || staged.entry.token !== token)
        throw new Error("This session does not own the leader handoff token.");
      ownsStaged = true;
      this.clearStagedTimers(staged);
      // Renew before idle waits and file I/O; either may outlast the settled-delivery TTL.
      leaderHandoffBridge.arm(token, previousSessionFile, Date.now(), LEADER_HANDOFF_BRIDGE_APPLY_TTL_MS);
      let handoff: string;
      try {
        // Never perform fallible file I/O inside newSession.setup: interactive Pi exits on its rejection.
        handoff = await readFile(entry.handoffPath, "utf8");
        if (!hasRequiredHandoffSections(handoff)) throw new Error("required sections are missing");
      } catch (error) {
        throw new Error(`Cannot apply leader handoff: ${errorMessage(error)}`);
      }
      staged.applySent = true;
      await ctx.waitForIdle();
      this.assertCurrent(ctx, entry.previousSessionId);
      if (this.staged !== staged) throw new Error("The staged leader handoff changed while waiting for idle.");
      if (!leaderHandoffBridge.peek(token, previousSessionFile))
        throw new Error("The leader handoff expired while waiting for idle.");
      const {
        lineageId,
        generation,
        model,
        thinkingLevel,
        externalRuntime,
        editorDraft,
        nextAction,
        previousSessionId: previousLeaderSessionId,
        groupDirectory,
      } = entry;
      // Only the actual session replacement preserves leadership during session_shutdown.
      this.replacingSession = true;
      const result = await ctx.newSession({
        parentSession: previousSessionFile,
        setup: async (sessionManager) => {
          try {
            registerLeaderHandoffSuccessor(
              sessionManager,
              token,
              previousSessionFile,
              lineageId,
              generation,
              previousLeaderSessionId,
              groupDirectory,
              staged?.automatic ?? false,
            );
            // Purely in-memory: session_start owns all fallible restoration and lineage transitions.
            sessionManager.appendCustomMessageEntry(LEADER_HANDOFF_CUSTOM_TYPE, handoff, false, {
              lineageId,
              generation,
            });
          } catch (error) {
            markLeaderSessionRestore(sessionManager, false, errorMessage(error));
          }
        },
        withSession: async (replacedCtx) => {
          reachedSuccessor = true;
          // The successor owns the workspace from here: the predecessor guard must stop
          // blocking its tools even though this closure still holds the staged entry.
          this.successorStarted = true;
          let kickoffQueued = false;
          try {
            const restoreReady = isLeaderSessionReady(replacedCtx.sessionManager);
            if (!restoreReady) {
              this.notify(
                replacedCtx,
                "The successor leader was not restored; automatic kickoff was skipped, but model and editor recovery will continue.",
                "error",
              );
            }
            let actions: LeaderSessionActions | undefined;
            try {
              actions = getLeaderSessionActions(replacedCtx.sessionManager);
            } catch (error) {
              this.notify(replacedCtx, `Could not access successor session actions: ${errorMessage(error)}`, "error");
            }
            if (model && actions) {
              let modelTimer: ReturnType<typeof setTimeout> | undefined;
              const outcome = await Promise.race([
                (async () => {
                  const separator = model.indexOf("/");
                  const provider = model.slice(0, separator);
                  const id = model.slice(separator + 1);
                  const restoredModel = replacedCtx.modelRegistry.find(provider, id);
                  if (!restoredModel) throw new Error("the model is unavailable");
                  const restored = await actions.setModel(restoredModel);
                  if (!restored) throw new Error("the provider rejected the model");
                })().then(
                  () => ({ status: "restored" as const }),
                  (error) => ({ status: "failed" as const, error }),
                ),
                new Promise<{ status: "timeout" }>((resolve) => {
                  modelTimer = setTimeout(() => resolve({ status: "timeout" }), LEADER_MODEL_RESTORE_TIMEOUT_MS);
                }),
              ]);
              if (modelTimer) clearTimeout(modelTimer);
              if (outcome.status !== "restored") {
                const detail = outcome.status === "timeout" ? "timed out" : errorMessage(outcome.error);
                this.notify(
                  replacedCtx,
                  `Could not restore leader model ${model}; continuing with the current model: ${detail}`,
                  "error",
                );
              }
            }
            if (thinkingLevel && actions) {
              try {
                actions.setThinkingLevel(thinkingLevel as Parameters<ExtensionAPI["setThinkingLevel"]>[0]);
              } catch (error) {
                this.notify(replacedCtx, `Could not restore leader thinking level: ${errorMessage(error)}`, "error");
              }
            }
            if (editorDraft !== undefined && replacedCtx.hasUI) {
              try {
                if (replacedCtx.ui.getEditorText().length === 0) replacedCtx.ui.setEditorText(editorDraft);
              } catch (error) {
                this.notify(replacedCtx, `Could not restore the leader editor draft: ${errorMessage(error)}`, "error");
              }
            }
            if (!restoreReady) {
              await this.openSuccessorGate(replacedCtx);
              return;
            }
            if (externalRuntime) {
              const successorRestorer = getLeaderExternalRestorer(replacedCtx.sessionManager);
              const hostRestorer = this.host.restoreExternalLeader;
              const restoreFn = successorRestorer
                ? (ext: NonNullable<LeaderHandoffBridgeEntry["externalRuntime"]>, prompt: string) =>
                    successorRestorer(ext, prompt)
                : hostRestorer
                  ? (ext: NonNullable<LeaderHandoffBridgeEntry["externalRuntime"]>, prompt: string) =>
                      hostRestorer(replacedCtx, ext, prompt)
                  : undefined;
              if (restoreFn) {
                try {
                  const externalKickoff = [
                    "You are the successor Swarm LEADER in a fresh session (already activated — stay in SWARM LEADER mode for this entire lineage).",
                    'Orchestrate only: NEVER edit/write code or run long-running build/train/debug/polling tasks directly. Whenever taking on any new work instruction (even after an idle standby handoff), you MUST first call swarm_bus(action="mission", missionAction="start", ...) to start the countdown, delegate implementation to spawned implementer worker(s) via swarm_spawn, and verify via an independent read-only reviewer before signing off.',
                    "Read the leader handoff below and continue immediately.",
                    "",
                    handoff,
                    "",
                    `Continue with this exact next action: ${nextAction}`,
                  ].join("\n");
                  kickoffQueued = true;
                  await restoreFn(externalRuntime, externalKickoff);
                  await this.openSuccessorGate(replacedCtx);
                } catch (error) {
                  this.notify(
                    replacedCtx,
                    `Could not restore external leader runtime (${externalRuntime.runtimeId}): ${errorMessage(error)}`,
                    "error",
                  );
                  await this.openSuccessorGate(replacedCtx);
                }
                return;
              }
            }
            try {
              const kickoff = replacedCtx.sendUserMessage(
                `You are the successor Swarm LEADER (already activated — stay in SWARM LEADER mode; orchestrate only, never edit/write code or run long tasks directly, and start a mission countdown + spawn implementer & independent reviewer for any new work instruction even after idle standby). Read the injected leader handoff. Continue with this exact next action: ${nextAction}`,
                // The handoff is model-authored data, never a command or prompt template.
                { expandPromptTemplates: false, deliverAs: "followUp" },
              );
              // Submission is the handoff boundary. The successor run may take arbitrarily long,
              // so the gate stays closed until that run settles (see agentSettled).
              kickoffQueued = true;
              void kickoff
                .catch((error) => {
                  this.notify(replacedCtx, `The successor leader kickoff failed: ${errorMessage(error)}`, "error");
                })
                // An input handler can consume the kickoff, so prompt() resolves without ever starting
                // a run: no agent_start and no agent_settled would open the gate for that case.
                .finally(() => void this.openSuccessorGate(replacedCtx).catch(() => undefined));
            } catch (error) {
              this.notify(replacedCtx, `The successor leader kickoff failed: ${errorMessage(error)}`, "error");
            }
          } catch (error) {
            // ReplacedSessionContext turns callback rejections into fatal Pi errors; never leak one.
            this.notify(replacedCtx, `The successor leader setup failed: ${errorMessage(error)}`, "error");
          } finally {
            // Never leave the committed successor deaf: any path without a running kickoff run
            // opens its gate here, using the successor's own registered controller.
            if (!kickoffQueued) await this.openSuccessorGate(replacedCtx).catch(() => undefined);
          }
        },
      });
      if (!reachedSuccessor)
        throw new Error(
          result.cancelled
            ? "Leader handoff was cancelled before the successor started."
            : "Leader handoff returned without initializing the successor session.",
        );
    } catch (error) {
      // Close the defer gate synchronously, before any await can acknowledge a new message.
      this.applying = false;
      this.replacingSession = false;
      this.restoring = undefined;
      // Detach the staged entry and buffer synchronously so a failing failure-counter write can
      // never leave the defer gate closed or drop already-acknowledged messages.
      let deferredFollowUps: SwarmMessage[] = [];
      let failedEntry: LeaderHandoffBridgeEntry | undefined;
      // Only a token this session actually owns may clear the staged entry or mark its lineage
      // failed; a bogus/foreign token is a pure rejection with no side effects on the real staged token.
      if (!reachedSuccessor && ownsStaged) {
        if (previousSessionFile) leaderHandoffBridge.take(token, previousSessionFile);
        const currentStaged = this.staged;
        if (currentStaged) this.clearStagedTimers(currentStaged);
        if (currentStaged && currentStaged.entry.token !== token) {
          leaderHandoffBridge.take(currentStaged.entry.token, currentStaged.entry.previousSessionFile);
        }
        deferredFollowUps = currentStaged?.entry.deferredFollowUps ?? staged?.entry.deferredFollowUps ?? [];
        failedEntry = entry ?? staged?.entry ?? currentStaged?.entry;
        this.staged = undefined;
      }
      // Only the token this session staged automatically may count as an automatic failure:
      // a bogus manual token must not consume the automatic budget.
      if (!reachedSuccessor && staged !== undefined && staged.automatic && staged.entry.token === token) {
        await this.recordAutoFailureSafely(ctx, `Leader handoff apply failed: ${errorMessage(error)}`);
      }
      if (!reachedSuccessor && ownsStaged) {
        // These messages were already acknowledged and buffered; bypass the old leader's handoff
        // defer gate now that replacement failed instead of silently dropping them.
        this.replayDeferredFollowUps(ctx, deferredFollowUps, true);
        if (failedEntry) {
          await transitionLeaderLineage(ctx.cwd, failedEntry.lineageId, "failed", {
            expectedGeneration: failedEntry.generation,
            patch: { failure: errorMessage(error) },
          }).catch(() => undefined);
        }
      }
      throw error;
    } finally {
      const abandoned = this.staged;
      if (abandoned && ownsStaged && (reachedSuccessor || abandoned === staged)) {
        this.clearStagedTimers(abandoned);
        leaderHandoffBridge.take(abandoned.entry.token, abandoned.entry.previousSessionFile);
        this.staged = undefined;
      }
      this.applying = false;
      this.replacingSession = false;
      this.restoring = undefined;
      this.handoffBatch = undefined;
    }
  }

  private async createAdvisoryDecision(ctx: ExtensionContext): Promise<AdvisoryDecision | undefined> {
    const config = this.settings.get().settings.leaderRecycling;
    if (!config.enabled || !this.host.leaderSnapshot(ctx).isLead || this.staged || this.applying) return undefined;
    if (!ctx.sessionManager.getSessionFile()) return undefined;
    const sessionId = ctx.sessionManager.getSessionId();
    const policy = leaderPolicy(config);
    const externalCtx = this.host.externalLeaderContext?.(ctx);
    let analysis: ReturnType<typeof analyzeSessionBranch>;
    if (externalCtx) {
      analysis = externalLeaderAnalysis(externalCtx);
      const extUsage = {
        tokens: analysis.contextTokens,
        contextWindow: externalCtx.contextWindow,
        percent: analysis.percent,
      };
      const hasPressure =
        shouldAnalyzeLeaderBranch([], extUsage, policy) ||
        externalCtx.compactionCount >= 1 ||
        (externalCtx.tokens !== null && externalCtx.completedTurns >= 25 && externalCtx.tokens >= 35_000);
      if (!hasPressure) return undefined;
    } else {
      const usage = ctx.getContextUsage();
      if (!usage) return undefined;
      const branch = ctx.sessionManager.getBranch();
      if (!shouldAnalyzeLeaderBranch(branch, usage, policy)) return undefined;
      analysis = analyzeSessionBranch(branch, usage);
    }
    const resolved = await this.resolveSessionLineage(ctx);
    if (!this.isCurrent(ctx, sessionId)) return undefined;
    if (
      !resolved?.isHistoricalBranch &&
      config.mode === "auto" &&
      (resolved?.lineage?.autoCircuitOpen || (resolved?.lineage?.autoFailures ?? 0) >= 3)
    ) {
      return undefined;
    }
    const effectivePolicy: LeaderRecyclingPolicy = {
      ...policy,
      maxReplacements: resolved ? resolved.effectiveMaxReplacements : policy.maxReplacements,
    };
    const snapshot = { ...analysis, replacementCount: resolved?.replacementCount ?? 0 };
    const hasReplaced = (resolved?.replacementCount ?? 0) > 0;
    // A draft/failed lineage never replaced this branch and must not impose a successor-only cooldown.
    const gate = evaluateLeaderRecyclingGate(snapshot, effectivePolicy, {
      turnsSinceReplacement: hasReplaced ? analysis.completedTurns : Number.MAX_SAFE_INTEGER,
      tokensSinceReplacement: hasReplaced ? analysis.contextTokens : Number.MAX_SAFE_INTEGER,
    });
    const generationKey = hasReplaced ? `${resolved?.lineageId ?? "detached"}:${resolved?.generation ?? 1}` : "new:1";
    const pending = this.host.leaderSnapshot(ctx).pendingKickoffIds.length;
    if (!gate.armed) {
      if (
        resolved &&
        effectivePolicy.maxReplacements !== null &&
        gate.reason.includes("replacement_budget_exhausted") &&
        !gate.reason.some((item) => ["context_tokens_unknown", "cooldown_turns", "cooldown_tokens"].includes(item))
      ) {
        const pressureSignals = gate.reason.filter(
          (item) => item !== "replacement_budget_exhausted" && item !== "below_handoff_thresholds",
        );
        if (pressureSignals.length > 0) {
          return {
            kind: "budget_exhausted",
            escalation: {
              key: `${resolved.lineageId ?? "detached"}:${resolved.generation}:${effectivePolicy.maxReplacements}`,
              currentGeneration: resolved.generation,
              maxGenerations: effectivePolicy.maxReplacements + 1,
              trigger: "context_pressure",
              signals: pressureSignals,
              inFlightWorkerCount: pending,
            },
          };
        }
      }
      return undefined;
    }
    const previous = this.advisoryMilestones.get(generationKey) ?? {
      soft: false,
      highWater: false,
      compactionCount: 0,
    };
    const isCompaction = analysis.compactionCount > previous.compactionCount;
    const isHighWater = gate.priority === "high" && !previous.highWater;
    if (!isCompaction && !isHighWater && previous.soft) return undefined;
    this.advisoryMilestones.set(generationKey, {
      soft: true,
      highWater: previous.highWater || gate.priority === "high",
      compactionCount: analysis.compactionCount,
    });
    return {
      kind: "handoff",
      advisory: {
        content: buildLeaderHandoffAdvisory({
          gate,
          snapshot,
          maxReplacements: effectivePolicy.maxReplacements,
          inFlightWorkerCount: pending,
        }),
        priority: gate.priority,
      },
    };
  }

  private async evaluatePostTimeoutBudgetExhausted(
    ctx: ExtensionContext,
    sessionId: string,
  ): Promise<BudgetExhaustedEscalation | undefined> {
    const config = this.settings.get().settings.leaderRecycling;
    if (!config.enabled || !this.host.leaderSnapshot(ctx).isLead || !ctx.sessionManager.getSessionFile()) {
      return undefined;
    }
    const resolved = await this.resolveSessionLineage(ctx);
    if (!this.isCurrent(ctx, sessionId) || !resolved) return undefined;
    if (
      !resolved.isHistoricalBranch &&
      config.mode === "auto" &&
      (resolved.lineage?.autoCircuitOpen || (resolved.lineage?.autoFailures ?? 0) >= 3)
    ) {
      return undefined;
    }
    const effectiveMax = resolved.effectiveMaxReplacements;
    if (effectiveMax === null || !isReplacementBudgetExhausted(resolved.replacementCount, effectiveMax)) {
      return undefined;
    }
    return {
      key: `${resolved.lineageId ?? "detached"}:${resolved.generation}:${effectiveMax}`,
      currentGeneration: resolved.generation,
      maxGenerations: effectiveMax + 1,
      trigger: "post_timeout",
      signals: ["mission_timeout"],
      inFlightWorkerCount: this.host.leaderSnapshot(ctx).pendingKickoffIds.length,
    };
  }

  private prepareBudgetExhaustedEscalation(
    ctx: ExtensionContext,
    escalation: BudgetExhaustedEscalation,
  ): string | undefined {
    if (this.budgetExhaustedNotified.has(escalation.key)) return undefined;
    this.budgetExhaustedNotified.add(escalation.key);
    const activeExternal = this.host.leaderSnapshot(ctx).externalRuntime;
    const busToolName = activeExternal ? "swarm_bus" : "session_bus";
    const handoffToolName = activeExternal ? "swarm_leader_handoff" : "leader_handoff";
    this.notify(
      ctx,
      `Leader generation budget reached G${escalation.currentGeneration}/${escalation.maxGenerations}. Reply to authorize more generations or run /swarm handoff --override (+N | unlimited).`,
      "warning",
    );
    return buildLeaderBudgetExhaustedAdvisory({
      currentGeneration: escalation.currentGeneration,
      maxGenerations: escalation.maxGenerations,
      trigger: escalation.trigger,
      signals: escalation.signals,
      inFlightWorkerCount: escalation.inFlightWorkerCount,
      busToolName,
      handoffToolName,
    });
  }

  private async noteAutoFailure(ctx: ExtensionContext, reason: string, knownLineageId?: string): Promise<void> {
    if (this.settings.get().settings.leaderRecycling.mode !== "auto") return;
    const sessionId = ctx.sessionManager.getSessionId();
    let lineage: LeaderLineage | undefined;
    if (knownLineageId) {
      lineage = await readLeaderLineage(ctx.cwd, knownLineageId);
      if (!this.isCurrent(ctx, sessionId)) return;
    } else {
      const resolved = await this.resolveSessionLineage(ctx);
      if (!this.isCurrent(ctx, sessionId)) return;
      const policy = leaderPolicy(this.settings.get().settings.leaderRecycling);
      if (resolved?.lineage && !resolved.isHistoricalBranch) {
        lineage = resolved.lineage;
      } else if (resolved?.isHistoricalBranch) {
        lineage = await forkLeaderLineage({
          projectRoot: ctx.cwd,
          lineageId: randomLineageId(),
          leaderSessionId: sessionId,
          generation: resolved.generation,
          originalObjective:
            resolved.lineage?.originalObjective ??
            "Continue the active leader objective; the next handoff records its details.",
          policy,
          ...(resolved.lineage ? { sourceLineage: resolved.lineage } : {}),
          ...(resolved.lineageId ? { parentLineageId: resolved.lineageId } : {}),
        });
        if (!this.isCurrent(ctx, sessionId)) return;
      } else {
        lineage = await initializeLeaderLineage({
          projectRoot: ctx.cwd,
          lineageId: randomLineageId(),
          leaderSessionId: sessionId,
          originalObjective: "Continue the active leader objective; the next handoff records its details.",
          policy,
        });
        if (!this.isCurrent(ctx, sessionId)) return;
      }
    }
    const autoFailures = (lineage.autoFailures ?? 0) + 1;
    const autoCircuitOpen = autoFailures >= 3;
    await updateLeaderLineage(ctx.cwd, lineage.lineageId, { autoFailures, autoCircuitOpen });
    if (!this.isCurrent(ctx, sessionId)) return;
    if (!autoCircuitOpen || lineage.autoCircuitOpen || this.autoCircuitWarningShown) return;
    this.autoCircuitWarningShown = true;
    this.notify(
      ctx,
      `Automatic leader recycling was disabled after three consecutive failures (${reason}). Use /swarm handoff manually; only a completed replacement resets this circuit.`,
      "error",
    );
  }

  private replayDeferredFollowUps(ctx: ExtensionContext, messages: SwarmMessage[], allowWake: boolean): void {
    // The host resolves which messages would wake the model, so at most one Pi deferred settled
    // action starts a run while every message still lands in the transcript in arrival order.
    try {
      this.host.replayDeferredFollowUps?.(ctx, messages, { allowWake });
    } catch (error) {
      this.notify(ctx, `Could not replay ${messages.length} deferred follow-ups: ${errorMessage(error)}`, "warning");
    }
  }

  private scheduleApplyDispatch(staged: StagedLeaderHandoff, ctx: ExtensionContext): void {
    if (staged.applyDispatch) clearTimeout(staged.applyDispatch);
    // Pi defers trigger messages emitted inside agent_settled. Dispatch outside that queue so a
    // same-window newSession cannot leave later deferred actions pointing at the destroyed session.
    staged.applyDispatch = setTimeout(() => {
      staged.applyDispatch = undefined;
      if (this.staged !== staged || this.applying || !this.isCurrent(ctx, staged.entry.previousSessionId)) {
        if (this.staged === staged && !this.applying) staged.applySent = false;
        return;
      }
      staged.applySent = true;
      staged.applyAttempts += 1;
      staged.applyWatchdog = setTimeout(() => {
        staged.applyWatchdog = undefined;
        this.retryOrFailApplyDelivery(staged, ctx, "The apply command was not consumed before its watchdog expired.");
      }, LEADER_APPLY_WATCHDOG_MS);
      try {
        this.pi.sendUserMessage(`/swarm handoff --apply ${staged.entry.token}`, {
          expandPromptTemplates: true,
        });
      } catch (error) {
        if (staged.applyWatchdog) clearTimeout(staged.applyWatchdog);
        staged.applyWatchdog = undefined;
        this.retryOrFailApplyDelivery(staged, ctx, `Could not deliver the apply command: ${errorMessage(error)}`);
      }
    }, 0);
  }

  private retryOrFailApplyDelivery(staged: StagedLeaderHandoff, ctx: ExtensionContext, reason: string): void {
    if (this.staged !== staged || this.applying) return;
    if (staged.applyAttempts < LEADER_APPLY_DELIVERY_ATTEMPTS) {
      staged.applySent = false;
      this.notify(
        ctx,
        `${reason} Retrying leader handoff delivery (${staged.applyAttempts + 1}/${LEADER_APPLY_DELIVERY_ATTEMPTS}).`,
        "warning",
      );
      this.scheduleApplyDispatch(staged, ctx);
      return;
    }
    void this.failStagedHandoff(
      staged,
      ctx,
      `${reason} Leader handoff delivery exhausted ${LEADER_APPLY_DELIVERY_ATTEMPTS} attempts; the predecessor was released.`,
    );
  }

  private async failStagedHandoff(staged: StagedLeaderHandoff, ctx: ExtensionContext, reason: string): Promise<void> {
    if (this.staged !== staged || this.applying) return;
    // Release the gate and buffer before the fallible failure bookkeeping: a rejected lineage
    // write must not leave the predecessor blocking tools or swallowing deferred messages.
    this.clearStagedTimers(staged);
    leaderHandoffBridge.take(staged.entry.token, staged.entry.previousSessionFile);
    const deferredFollowUps = staged.entry.deferredFollowUps ?? [];
    this.staged = undefined;
    if (staged.automatic) {
      await this.recordAutoFailureSafely(ctx, reason);
    }
    this.replayDeferredFollowUps(ctx, deferredFollowUps, true);
    await transitionLeaderLineage(ctx.cwd, staged.entry.lineageId, "failed", {
      expectedGeneration: staged.entry.generation,
      patch: { failure: reason },
    }).catch((error) => {
      this.notify(ctx, `Could not mark the undeliverable leader handoff failed: ${errorMessage(error)}`, "error");
    });
    this.notify(ctx, reason, "error");
  }

  private clearStagedTimers(staged: StagedLeaderHandoff): void {
    if (staged.applyDispatch) clearTimeout(staged.applyDispatch);
    if (staged.applyWatchdog) clearTimeout(staged.applyWatchdog);
    staged.applyDispatch = undefined;
    staged.applyWatchdog = undefined;
  }

  private isCurrent(ctx: ExtensionContext, sessionId: string): boolean {
    return this.host.isCurrent(ctx) && ctx.sessionManager.getSessionId() === sessionId;
  }

  private assertCurrent(ctx: ExtensionContext, sessionId: string): void {
    if (!this.isCurrent(ctx, sessionId)) throw new Error("Leader session ownership changed during handoff.");
  }

  /**
   * Opens this session's defer gate. Pi rebuilds the extension for the successor session, so this
   * must run on the successor's own runtime: the predecessor closure is torn down by then.
   */
  async completeRestoreGate(ctx: ExtensionContext): Promise<void> {
    if (!this.restoring) return;
    this.restoring = undefined;
    // The broadcast is finalization, not a precondition for serving worker messages: it races a
    // transport timeout and would otherwise hold the newly committed successor's agent_start.
    const announce = this.host.announceCommittedLeader?.(ctx);
    if (announce) void announce.catch(() => undefined);
  }

  /** Calls the successor session's own gate release, registered by its controller. */
  private async openSuccessorGate(replacedCtx: { sessionManager: object }): Promise<void> {
    const release = getLeaderRestoreGate(replacedCtx.sessionManager);
    if (!release) return;
    await release();
  }

  private findCurrentLineage(ctx: ExtensionContext, sessionId: string) {
    return findLeaderLineage(ctx.cwd, sessionId, (message) => this.notify(ctx, message, "warning"));
  }

  private async ensureLineage(
    ctx: ExtensionContext,
    sessionId: string,
    originalObjective: string,
    policy: LeaderRecyclingPolicy,
  ) {
    const resolved = await this.resolveSessionLineage(ctx);
    this.assertCurrent(ctx, sessionId);
    if (resolved?.lineage && !resolved.isHistoricalBranch) {
      return resolved.lineage;
    }
    if (resolved?.isHistoricalBranch) {
      const forked = await forkLeaderLineage({
        projectRoot: ctx.cwd,
        lineageId: randomLineageId(),
        leaderSessionId: sessionId,
        generation: resolved.generation,
        originalObjective: resolved.lineage?.originalObjective ?? originalObjective,
        policy,
        ...(resolved.lineage ? { sourceLineage: resolved.lineage } : {}),
        ...(resolved.lineageId ? { parentLineageId: resolved.lineageId } : {}),
      });
      this.assertCurrent(ctx, sessionId);
      const ancestorSuffix = resolved.lineageId ? ` (${resolved.lineageId})` : "";
      this.notify(
        ctx,
        `Branched leader lineage from G${resolved.generation}${ancestorSuffix} -> ${forked.lineageId}`,
        "info",
      );
      return forked;
    }
    const lineage = await initializeLeaderLineage({
      projectRoot: ctx.cwd,
      lineageId: randomLineageId(),
      leaderSessionId: sessionId,
      originalObjective,
      policy,
    });
    this.assertCurrent(ctx, sessionId);
    return lineage;
  }

  private notifyBudgetChanged(
    ctx: ExtensionContext,
    lineage: { lineageId: string; currentGeneration: number; policy: { maxReplacements: LeaderMaxReplacements } },
    record: LeaderBudgetOverrideRecord,
  ): void {
    this.host.onLeaderBudgetChanged?.(ctx, {
      lineageId: lineage.lineageId,
      generation: lineage.currentGeneration,
      maxReplacements: lineage.policy.maxReplacements,
      record,
    });
  }

  private deliverAdvisoryPrompt(ctx: ExtensionContext, content: string): void {
    if (this.host.deliverExternalLeaderPrompt?.(ctx, content, "leader_advisory", "leader-advisory")) return;
    this.pi.sendMessage(
      { customType: LEADER_ADVISORY_CUSTOM_TYPE, content, display: false },
      { deliverAs: "followUp", triggerTurn: true },
    );
  }

  private recordAutoFailureSafely(ctx: ExtensionContext, reason: string, knownLineageId?: string): Promise<void> {
    return this.noteAutoFailure(ctx, reason, knownLineageId).catch((failureError) => {
      this.notify(
        ctx,
        `Could not record the automatic leader handoff failure: ${errorMessage(failureError)}`,
        "warning",
      );
    });
  }

  private notify(ctx: NotifyContext, message: string, level: "info" | "warning" | "error"): void {
    try {
      ctx.ui.notify(message, level);
    } catch {
      // Notification failure must not become a fatal replacement callback error.
    }
  }
}

function readSessionHandoffOrigin(ctx: ExtensionContext): { lineageId: string; generation: number } | undefined {
  const branch = ctx.sessionManager.getBranch?.();
  if (!Array.isArray(branch)) return undefined;
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index] as unknown as Record<string, unknown> | undefined;
    if (entry?.type !== "custom_message" || entry.customType !== LEADER_HANDOFF_CUSTOM_TYPE) continue;
    const details = entry.details;
    if (!details || typeof details !== "object" || Array.isArray(details)) continue;
    const record = details as Record<string, unknown>;
    const lineageId = record.lineageId;
    const predecessorGeneration = record.generation;
    if (
      typeof lineageId === "string" &&
      isSafeLeaderLineageId(lineageId) &&
      typeof predecessorGeneration === "number" &&
      Number.isInteger(predecessorGeneration) &&
      predecessorGeneration >= 1
    ) {
      // The injected handoff records the predecessor's generation; this session is its successor (+1).
      return { lineageId, generation: predecessorGeneration + 1 };
    }
  }
  return undefined;
}

function appendInFlightEvidence(currentState: string, evidence: string): string {
  const complete = `${currentState}${evidence}`;
  if (Buffer.byteLength(complete, "utf8") <= 8192) return complete;
  const marker = "\n\n[Current state truncated to preserve in-flight worker evidence.]";
  const budget = 8192 - Buffer.byteLength(marker, "utf8") - Buffer.byteLength(evidence, "utf8");
  if (budget < 0) throw new Error("In-flight worker evidence exceeds the leader handoff Current state limit.");
  return `${truncateUtf8Bytes(currentState, budget)}${marker}${evidence}`;
}

function randomLineageId(): string {
  return `leader-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function leaderPolicy(config: LeaderRecyclingSettings): LeaderRecyclingPolicy {
  return {
    softContextPercent: config.softContextPercent,
    softContextTokens: config.softContextTokens,
    highWaterPercent: config.highWaterPercent,
    ...(config.highWaterTokens !== undefined ? { highWaterTokens: config.highWaterTokens } : {}),
    maxReplacements: config.maxReplacements,
  };
}

function parseHandoffOverrideArgs(trimmed: string): LeaderBudgetOverrideInput | undefined {
  const match = /^--override(?:\s+(\S+))?$/u.exec(trimmed);
  if (!match) return undefined;
  const spec = match[1];
  if (!spec) {
    return {
      addGenerations: 1,
      reason: "User invoked /swarm handoff --override (+1 generation).",
    };
  }
  const lowered = spec.toLowerCase();
  if (lowered === "unlimited" || lowered === "inf" || lowered === "infinity" || spec === "∞") {
    return {
      unlimited: true,
      userAuthorizedUnlimited: true,
      userAuthorization: `User command: /swarm handoff ${trimmed}`,
      reason: "User invoked /swarm handoff --override unlimited.",
    };
  }
  const plusMatch = /^\+(\d+)$/u.exec(spec);
  if (plusMatch) {
    const delta = Number.parseInt(plusMatch[1] as string, 10);
    return {
      addGenerations: delta,
      reason: `User invoked /swarm handoff --override +${delta}.`,
    };
  }
  const absMatch = /^(\d+)$/u.exec(spec);
  if (absMatch) {
    const target = Number.parseInt(absMatch[1] as string, 10);
    return {
      maxGenerations: target,
      reason: `User invoked /swarm handoff --override ${target}.`,
    };
  }
  return undefined;
}
