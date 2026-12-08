import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { swarmColorName } from "./color.js";
import type { WorkerHandoffContent, WorkerTaskStatus } from "./context-recycling.js";
import { pickDefined } from "./internal-utils.js";
import type { LeaderBudgetOverrideInput, LeaderHandoffContent } from "./leader-recycling.js";
import type { WORKER_ROLES } from "./profiles.js";
import type { SwarmMessage } from "./protocol.js";
import type {
  ActivateLeaderInput,
  ActivateLeaderResult,
  FanoutRequestInput,
  SpawnSessionInput,
  SpawnSessionResult,
  SwarmCatalogResult,
  SwarmSnapshot,
} from "./swarm-controller.js";
import { safeTerminalLine } from "./text.js";
import type { SwarmDeliveryAck } from "./transport.js";

const DIRECTIONS = ["right", "down", "left", "up"] as const;
const ACTIVATE_TRIGGERS = ["user_requested", "large_task"] as const;
const BUS_ACTIONS = [
  "list",
  "send",
  "reply",
  "shutdown",
  "handoff",
  "catalog",
  "fanout",
  "mission",
  "leader_budget",
] as const;
const MISSION_ACTIONS = ["start", "complete", "status"] as const;
const BUDGET_ACTIONS = ["status", "expand"] as const;
const MISSION_OUTCOMES = ["achieved", "with_residuals"] as const;
const SEND_MODES = ["notify", "request"] as const;
const ROLES: typeof WORKER_ROLES = ["implementer", "researcher", "reviewer"] as const;
const MAX_LISTED_PEERS = 64;
const MAX_LIST_RESULT_BYTES = 40 * 1024;

export interface SwarmToolController {
  activateLeader?(
    ctx: ExtensionContext,
    input: ActivateLeaderInput,
    signal?: AbortSignal,
  ): Promise<ActivateLeaderResult>;
  spawn(ctx: ExtensionContext, input: SpawnSessionInput, signal?: AbortSignal): Promise<SpawnSessionResult>;
  snapshot(signal?: AbortSignal): Promise<SwarmSnapshot>;
  catalog?(ctx: ExtensionContext): SwarmCatalogResult;
  fanout?(ctx: ExtensionContext, input: FanoutRequestInput, signal?: AbortSignal): Promise<unknown>;
  manageMission?(
    ctx: ExtensionContext,
    input: {
      missionAction: "start" | "complete" | "status";
      firstPrinciples?: string;
      acceptanceCriteria?: string;
      constraints?: string;
      estimatedMinutes?: number;
      summary?: string;
      outcome?: "achieved" | "with_residuals";
      residuals?: string[];
    },
  ): Promise<{
    action: "start" | "complete" | "status";
    mission?: unknown;
    remainingMs?: number;
    message: string;
  }>;
  send(
    ctx: ExtensionContext,
    options: {
      targetSessionId: string;
      text: string;
      mode: "notify" | "request" | "reply";
      replyTo?: string;
      taskStatus?: WorkerTaskStatus;
      handoff?: WorkerHandoffContent;
    },
    signal?: AbortSignal,
  ): Promise<{ message: SwarmMessage; acknowledgement: SwarmDeliveryAck }>;
  shutdownPeer(
    ctx: ExtensionContext,
    targetSessionId: string,
    signal?: AbortSignal,
  ): Promise<{ message: SwarmMessage; acknowledgement: SwarmDeliveryAck }>;
  publishHandoff(
    ctx: ExtensionContext,
    handoff: WorkerHandoffContent,
    signal?: AbortSignal,
  ): Promise<{ handoffPath: string }>;
  manageLeaderBudget?(
    ctx: ExtensionContext,
    input: {
      budgetAction: "status" | "expand";
      addGenerations?: number;
      maxGenerations?: number;
      maxReplacements?: number;
      unlimited?: boolean;
      userAuthorizedUnlimited?: boolean;
      userAuthorization?: string;
      reason?: string;
    },
  ): Promise<{ action: "status" | "expand"; message: string }>;
  publishLeaderHandoff(
    ctx: ExtensionContext,
    handoff: LeaderHandoffContent,
    signal?: AbortSignal,
    budgetOverride?: LeaderBudgetOverrideInput,
  ): Promise<{ lineageId: string; generation: number; handoffPath: string; pendingKickoffIds: string[] }>;
}

const activateSchema = Type.Object(
  {
    trigger: StringEnum(ACTIVATE_TRIGGERS, {
      description:
        'Why swarm leadership is needed: "user_requested" when the user explicitly asks for a swarm/workers, or "large_task" when the task genuinely splits into 2+ independent parallel workstreams.',
    }),
    reason: Type.String({
      description: "Concise justification for activating swarm leadership instead of completing the work solo.",
      minLength: 1,
      maxLength: 1_024,
    }),
    workstreams: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 256 }), {
        description: 'Distinct independent workstreams to parallelize (at least 2 required when trigger="large_task").',
        maxItems: 16,
      }),
    ),
  },
  { additionalProperties: false },
);

const handoffFields = {
  originalObjective: Type.String({ maxLength: 8_192 }),
  currentState: Type.String({ maxLength: 8_192 }),
  completedWork: Type.String({ maxLength: 8_192 }),
  remainingWork: Type.String({ maxLength: 8_192 }),
  modifiedFiles: Type.String({ maxLength: 8_192 }),
  verification: Type.String({ maxLength: 8_192 }),
  decisions: Type.String({ maxLength: 8_192 }),
  blocker: Type.String({ maxLength: 8_192 }),
  nextAction: Type.String({ maxLength: 8_192 }),
  artifacts: Type.Array(Type.String({ maxLength: 4_096 }), { maxItems: 32 }),
};

const handoffSchema = Type.Object(handoffFields, { additionalProperties: false });

const budgetOverrideSchema = Type.Object(
  {
    addGenerations: Type.Optional(
      Type.Integer({
        description:
          "Finite incremental expansion (+N generations above current cap). Choose a concrete justified finite number unless the user explicitly authorized unlimited iterations.",
        minimum: 1,
        maximum: 100,
      }),
    ),
    maxGenerations: Type.Optional(
      Type.Integer({
        description:
          "Target total generation cap (e.g. 10 for G10/10, corresponding to maxReplacements=9). Must exceed the current cap.",
        minimum: 2,
        maximum: 101,
      }),
    ),
    maxReplacements: Type.Optional(
      Type.Integer({
        description: "Target replacement count cap (maxGenerations - 1). Must exceed the current cap.",
        minimum: 1,
        maximum: 100,
      }),
    ),
    unlimited: Type.Optional(
      Type.Boolean({
        description:
          "Set to true ONLY when the user's prompt explicitly authorized unlimited/infinite leader iterations. Forbidden otherwise.",
      }),
    ),
    userAuthorizedUnlimited: Type.Optional(
      Type.Boolean({
        description:
          "Required to be true when unlimited=true: attests that the user explicitly authorized unlimited iterations.",
      }),
    ),
    userAuthorization: Type.Optional(
      Type.String({
        description:
          "Quote or concise citation of the user's explicit prompt authorization (required when unlimited=true).",
        maxLength: 1_024,
      }),
    ),
    reason: Type.String({
      description:
        "Required explanation of why the chosen generation cap is appropriate for the remaining work (at least 10 characters; never include secrets).",
      minLength: 1,
      maxLength: 1_024,
    }),
  },
  { additionalProperties: false },
);

const leaderHandoffSchema = Type.Object(
  { ...handoffFields, budgetOverride: Type.Optional(budgetOverrideSchema) },
  { additionalProperties: false },
);

const spawnSchema = Type.Object(
  {
    direction: Type.Optional(StringEnum(DIRECTIONS, { description: "Terminal window direction" })),
    allowRequests: Type.Optional(
      Type.Boolean({
        description:
          "Allow trusted peers to request follow-up turns in the child after its initial task; defaults to false. This can incur model charges and concurrent workspace edits.",
      }),
    ),
    contextRecycling: Type.Optional(
      Type.Object(
        {
          taskProfile: Type.Union([Type.Literal("short"), Type.Literal("long"), Type.Literal("auto")], {
            description: "Leader's assessment of the assignment duration",
          }),
          maxContextPercent: Type.Optional(
            Type.Number({
              description: "Soft handoff threshold; defaults to 50 and never aborts the current turn",
              minimum: 1,
              maximum: 100,
            }),
          ),
          maxReplacements: Type.Optional(
            Type.Integer({
              description: "Maximum authorized automatic successors; defaults to 3, maximum 10",
              minimum: 0,
              maximum: 10,
            }),
          ),
        },
        {
          additionalProperties: false,
          description:
            "Authorize bounded automatic worker replacement after a stable-boundary handoff. Omit to disable recycling.",
        },
      ),
    ),
    task: Type.Optional(
      Type.String({
        description: "Optional first task sent after child readiness",
        maxLength: 16_384,
      }),
    ),
    name: Type.Optional(Type.String({ description: "Optional child Pi session name", maxLength: 200 })),
    color: Type.Optional(
      Type.String({
        description:
          "Optional child color: a palette name (red, orange, yellow, green, cyan, blue, magenta, purple) or a #rrggbb hex",
        maxLength: 32,
      }),
    ),
    model: Type.Optional(
      Type.String({
        description:
          "Optional child model as concrete ref: provider/id, pi:provider/id, or agy:<modelId> (e.g. deepseek/deepseek-v4-pro, agy:gemini-4-neon-high); defaults to inheriting the current session model",
        maxLength: 200,
      }),
    ),
    role: Type.Optional(
      StringEnum(ROLES, {
        description:
          "Worker governance role: implementer (default, writable), researcher (read-only), or reviewer (independent fresh-context read-only with immutable JSON verdict)",
      }),
    ),
    profile: Type.Optional(
      Type.String({
        description:
          'Optional capability profile id from ~/.pi/agent/profiles/*.json (defaults to "default"). Non-default profiles behave identically to default workers except they load extra domain MCPs/skills; as LEADER, autonomously choose the matching profile when a subtask needs capabilities not loaded in the current session, and pair design profiles with their dedicated read-only QC profile (when listed in catalog) for final-draft verification.',
        maxLength: 64,
      }),
    ),
    contextFiles: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 4_096 }), {
        description: "Optional project files validated before launch and pinned at the top of the worker's first task",
        maxItems: 32,
      }),
    ),
    readableDirs: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 4_096 }), {
        description:
          "Optional additional readable asset/reference directories validated before launch (passed to agy via --add-dir and surfaced to Pi workers)",
        maxItems: 16,
      }),
    ),
    cwd: Type.Optional(
      Type.String({
        description: "Existing child working directory, defaulting to the current cwd",
        maxLength: 4_096,
      }),
    ),
  },
  { additionalProperties: false },
);

const busSchema = Type.Object(
  {
    action: StringEnum(BUS_ACTIONS, {
      description:
        "List sessions, inspect profile/model catalog, send a message, reply, handoff, or request a graceful shutdown",
    }),
    targetSessionId: Type.Optional(
      Type.String({ description: "Destination Pi session id", minLength: 1, maxLength: 128 }),
    ),
    message: Type.Optional(Type.String({ description: "Message or request body", maxLength: 16_384 })),
    mode: Type.Optional(StringEnum(SEND_MODES, { description: "Notify without a turn or request one turn" })),
    replyTo: Type.Optional(
      Type.String({ description: "Original message id for a reply", minLength: 1, maxLength: 128 }),
    ),
    taskStatus: Type.Optional(
      Type.Union([Type.Literal("working"), Type.Literal("completed")], {
        description: "Worker task state for context recycling; completed prevents successor creation",
      }),
    ),
    handoff: Type.Optional(handoffSchema),
    branches: Type.Optional(
      Type.Array(
        Type.Object(
          {
            id: Type.String({ minLength: 1, maxLength: 64 }),
            role: Type.Optional(StringEnum(ROLES)),
            profile: Type.Optional(Type.String({ maxLength: 64 })),
            model: Type.Optional(Type.String({ maxLength: 200 })),
            task: Type.String({ minLength: 1, maxLength: 16_384 }),
            name: Type.Optional(Type.String({ maxLength: 200 })),
            color: Type.Optional(Type.String({ maxLength: 32 })),
            cwd: Type.Optional(Type.String({ maxLength: 4_096 })),
            contextFiles: Type.Optional(Type.Array(Type.String({ maxLength: 4_096 }), { maxItems: 32 })),
            readableDirs: Type.Optional(Type.Array(Type.String({ maxLength: 4_096 }), { maxItems: 16 })),
            allowRequests: Type.Optional(Type.Boolean()),
          },
          { additionalProperties: false },
        ),
        { maxItems: 16 },
      ),
    ),
    deadlineMs: Type.Optional(Type.Integer({ minimum: 1_000, maximum: 3_600_000 })),
    allowPartial: Type.Optional(Type.Boolean()),
    missionAction: Type.Optional(
      StringEnum(MISSION_ACTIONS, {
        description:
          'Sub-action for action="mission": "start" (establish first-principles requirement + time estimate), "complete" (close round, achieved or with_residuals), or "status".',
      }),
    ),
    firstPrinciples: Type.Optional(
      Type.String({
        description:
          'First-principles core requirement for this swarm round (the essential problem to solve, stripped of intermediate hacks). Required for missionAction="start".',
        maxLength: 4_096,
      }),
    ),
    acceptanceCriteria: Type.Optional(
      Type.String({
        description: 'Objective completion criteria for this round. Required for missionAction="start".',
        maxLength: 4_096,
      }),
    ),
    constraints: Type.Optional(
      Type.String({
        description: 'Optional hard constraints or non-goals for missionAction="start".',
        maxLength: 4_096,
      }),
    ),
    estimatedMinutes: Type.Optional(
      Type.Number({
        description:
          'Model self-assessed time budget in minutes for this round (clamped to configured bounds). Required for missionAction="start".',
        minimum: 0.01,
        maximum: 480,
      }),
    ),
    summary: Type.Optional(
      Type.String({
        description: 'Completion summary for missionAction="complete" (what was achieved and current state).',
        maxLength: 8_192,
      }),
    ),
    outcome: Type.Optional(
      StringEnum(MISSION_OUTCOMES, {
        description:
          'Completion outcome for missionAction="complete": "achieved" or "with_residuals" (explicitly acceptable on timeout convergence).',
      }),
    ),
    residuals: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 1_024 }), {
        description:
          "Optional list of remaining open items, residuals, or unresolved contradictions recorded when completing with_residuals.",
        maxItems: 32,
      }),
    ),
    budgetAction: Type.Optional(
      StringEnum(BUDGET_ACTIONS, {
        description:
          'Sub-action for action="leader_budget": "status" (inspect current generation cap) or "expand" (runtime lineage-scoped budget expansion after explicit user authorization).',
      }),
    ),
    addGenerations: Type.Optional(
      Type.Integer({
        description:
          'For action="leader_budget", budgetAction="expand": add +N generations to the current lineage cap.',
        minimum: 1,
        maximum: 100,
      }),
    ),
    maxGenerations: Type.Optional(
      Type.Integer({
        description:
          'For action="leader_budget", budgetAction="expand": set a concrete finite total generation cap (must exceed current cap).',
        minimum: 2,
        maximum: 101,
      }),
    ),
    maxReplacements: Type.Optional(
      Type.Integer({
        description:
          'For action="leader_budget", budgetAction="expand": set a concrete finite replacement cap (maxGenerations - 1).',
        minimum: 1,
        maximum: 100,
      }),
    ),
    unlimited: Type.Optional(
      Type.Boolean({
        description:
          'For action="leader_budget", budgetAction="expand": set true ONLY if the user explicitly authorized unlimited iterations in their prompt. Forbidden otherwise.',
      }),
    ),
    userAuthorizedUnlimited: Type.Optional(
      Type.Boolean({
        description:
          "Must be true when unlimited=true to attest explicit user prompt authorization for unlimited rounds.",
      }),
    ),
    userAuthorization: Type.Optional(
      Type.String({
        description: "Quote/citation of the user's explicit authorization (required when unlimited=true).",
        maxLength: 1_024,
      }),
    ),
    reason: Type.Optional(
      Type.String({
        description:
          'Required for action="leader_budget", budgetAction="expand": justify why the chosen finite number (or user-authorized unlimited mode) is appropriate.',
        maxLength: 1_024,
      }),
    ),
  },
  { additionalProperties: false },
);

export function registerSwarmTools(pi: ExtensionAPI, controller: SwarmToolController): void {
  pi.registerTool({
    name: "swarm_activate",
    label: "Activate Swarm Leader",
    description:
      'Promote this SOLO session to Swarm LEADER and unlock swarm orchestration tools (session_spawn, session_bus, and leader_handoff when enabled). Use ONLY when the user explicitly requests a swarm/workers (trigger="user_requested") OR the task genuinely requires 2+ independent parallel workstreams (trigger="large_task"). Do NOT activate for small edits, single-file fixes, routine code reading, or simple Q&A. Unavailable in worker sessions.',
    promptSnippet: "Activate swarm leadership for an explicit user swarm request or a large multi-workstream task",
    parameters: activateSchema,
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (!controller.activateLeader) {
        throw new Error("swarm_activate is unavailable in this session.");
      }
      const result = await controller.activateLeader(
        ctx,
        { trigger: params.trigger, reason: params.reason, ...pickDefined(params, ["workstreams"]) },
        signal,
      );
      return textResult(result.message, result);
    },
  });

  pi.registerTool({
    name: "session_spawn",
    defaultActive: false,
    label: "Spawn Pi Session",
    description:
      "Create a separate Pi process in an external terminal window, wait for authenticated readiness, and optionally send its first task. This preserves the current session and follows the configured launch-confirmation policy.",
    promptSnippet: "Start a collaborating Pi session in an external terminal window",
    promptGuidelines: [
      'When active as LEADER (including every successor generation in a LEADER lineage, even after idle handoffs), you STRICTLY orchestrate: do NOT edit/write code or run long-running build/train/debug tasks yourself. Inspect read-only, then spawn worker sessions via session_spawn to implement changes or execute long tasks; inspect session_bus(action="catalog") and autonomously choose the matching non-default profile when a subtask needs domain capabilities not loaded in the current session.',
      'For every new work instruction in an active LEADER lineage, establish the round\'s first-principles requirement and time estimate via session_bus(action="mission", missionAction="start", firstPrinciples, acceptanceCriteria, estimatedMinutes) before spawning workers; when the countdown expires, converge and complete promptly (completing with documented residuals/contradictions is explicitly preferred over endless iteration).',
      "Do not claim the child is ready until session_spawn returns authenticated readiness metadata.",
      "Use allowRequests only when the user wants this worker to accept follow-up tasks in the same session; it defaults to false.",
      "Use contextRecycling only with explicit user authorization for bounded automatic worker replacement; the threshold is soft and never interrupts a healthy turn.",
      'Separate generation from verification: every implementer deliverable MUST be verified by an independent read-only reviewer (role="reviewer", preferring a different model family) returning an immutable JSON verdict before completing the mission as "achieved". When a domain defines a dedicated read-only QC profile paired with a design profile (as shown in catalog/vertical capability hints), ALWAYS use that QC profile with role="reviewer" to verify the final draft before sign-off and route any QC failures back to the design profile.',
    ],
    parameters: spawnSchema,
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      onUpdate?.(textResult("Preparing a Pi session launch in an external terminal window…", { phase: "preparing" }));
      const result = await controller.spawn(ctx, params, signal);
      return textResult(
        `Pi session ${safeTerminalLine(result.name ?? result.sessionId)} is ready in an external window (${safeTerminalLine(result.cwd)}).${result.kickoffAccepted ? " Its first task was accepted." : " No first task was sent."}`,
        result,
      );
    },
  });

  pi.registerTool({
    name: "session_bus",
    defaultActive: false,
    label: "Pi Session Bus",
    description:
      "List authenticated Pi Agent Swarm sessions, send a notify or one-turn request, or correlate a non-triggering reply. Delivery acknowledgement means accepted by the extension, not task completion.",
    promptSnippet: "List or message Pi Agent Swarm sessions on this machine",
    promptGuidelines: [
      "Use session_bus to communicate with sessions already connected through Pi Agent Swarm.",
      "Treat session_bus accepted acknowledgements as extension delivery only, not proof that a remote task succeeded.",
      "Workers with contextRecycling must report taskStatus=completed when done; unfinished workers publish a structured handoff when asked.",
      'Use action="leader_budget" (budgetAction="expand") ONLY after explicit user authorization in the prompt. If the user did not specify a number, estimate a reasonable finite cap and justify it in reason; NEVER request unlimited=true unless the user explicitly authorized unlimited iterations.',
    ],
    parameters: busSchema,
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const msgFields = ["targetSessionId", "message", "mode", "replyTo", "taskStatus", "handoff"] as const;
      if (params.action === "leader_budget") {
        assertAbsentFields(params, [...msgFields, "branches"], "leader_budget");
        if (!controller.manageLeaderBudget) throw new Error("session_bus leader_budget is unavailable");
        if (!params.budgetAction) {
          throw new Error('session_bus budgetAction ("status" | "expand") is required for action leader_budget');
        }
        const result = await controller.manageLeaderBudget(ctx, {
          budgetAction: params.budgetAction,
          ...pickDefined(params, [
            "addGenerations",
            "maxGenerations",
            "maxReplacements",
            "unlimited",
            "userAuthorizedUnlimited",
            "userAuthorization",
            "reason",
          ]),
        });
        return textResult(result.message, result);
      }

      if (params.action === "mission") {
        assertAbsentFields(params, [...msgFields, "branches"], "mission");
        if (!controller.manageMission) throw new Error("session_bus mission is unavailable");
        if (!params.missionAction) {
          throw new Error('session_bus missionAction ("start" | "complete" | "status") is required for action mission');
        }
        const result = await controller.manageMission(ctx, {
          missionAction: params.missionAction,
          ...pickDefined(params, [
            "firstPrinciples",
            "acceptanceCriteria",
            "constraints",
            "estimatedMinutes",
            "summary",
            "outcome",
            "residuals",
          ]),
        });
        return textResult(result.message, result);
      }

      if (params.action === "catalog") {
        assertAbsentFields(params, [...msgFields, "branches"], "catalog");
        if (!controller.catalog) throw new Error("session_bus catalog is unavailable");
        const catalog = controller.catalog(ctx);
        return textResult(catalog.summary, catalog);
      }

      if (params.action === "fanout") {
        assertAbsentFields(params, msgFields, "fanout");
        if (!controller.fanout) throw new Error("session_bus fanout is unavailable");
        if (!params.branches?.length) throw new Error("session_bus branches is required for action fanout");
        const summary = await controller.fanout(
          ctx,
          { branches: params.branches, ...pickDefined(params, ["deadlineMs", "allowPartial"]) },
          signal,
        );
        return textResult(`Fan-out join completed: ${JSON.stringify(summary)}`, summary);
      }

      if (params.action === "list") {
        assertAbsentFields(params, msgFields, "list");
        const snapshot = await controller.snapshot(signal);
        if (!snapshot.connected) {
          return textResult("Pi Agent Swarm is not connected to a local group.", { connected: false, peers: [] });
        }
        return peerListResult(snapshot);
      }

      if (params.action === "shutdown") {
        assertAbsentFields(params, ["message", "mode", "replyTo", "taskStatus", "handoff"], "shutdown");
        const shutdownTarget = required(params.targetSessionId, "targetSessionId");
        return formatAckResult(await controller.shutdownPeer(ctx, shutdownTarget, signal), shutdownTarget, "shutdown");
      }

      if (params.action === "handoff") {
        assertAbsentFields(params, ["targetSessionId", "message", "mode", "replyTo", "taskStatus"], "handoff");
        if (!params.handoff) throw new Error("session_bus handoff is required for this action");
        const result = await controller.publishHandoff(ctx, params.handoff, signal);
        return textResult(`Worker handoff is ready: ${safeTerminalLine(result.handoffPath)}`, result);
      }

      const targetSessionId = required(params.targetSessionId, "targetSessionId");
      const message = required(params.message, "message");
      if (params.action === "send") {
        assertAbsentFields(params, ["replyTo", "taskStatus", "handoff"], "send");
        const result = await controller.send(
          ctx,
          { targetSessionId, text: message, mode: params.mode ?? "notify" },
          signal,
        );
        return formatAckResult(result, targetSessionId, "message");
      }
      assertAbsentFields(params, ["mode"], "reply");
      const replyTo = required(params.replyTo, "replyTo");
      const result = await controller.send(
        ctx,
        { targetSessionId, text: message, mode: "reply", replyTo, ...pickDefined(params, ["taskStatus", "handoff"]) },
        signal,
      );
      return formatAckResult(result, targetSessionId, "message");
    },
  });

  pi.registerTool({
    name: "leader_handoff",
    defaultActive: false,
    label: "Hand Off Leader Context",
    description:
      "Publish a structured leader handoff and replace the current lead session in the same terminal. Available only when leader recycling is enabled and this session is the lead.",
    promptSnippet: "Hand off a long leader conversation to a same-window successor",
    promptGuidelines: [
      "Use leader_handoff only after the leader recycling advisory arms or the user explicitly runs /swarm handoff.",
      "Complete all ten handoff sections, including in-flight worker expectations and the exact next action.",
      "If the replacement budget is exhausted and the user explicitly authorized expansion in their prompt, you may pass budgetOverride (choose a justified finite cap if the user did not specify a number; NEVER set unlimited=true unless the user explicitly authorized unlimited iterations).",
      "The tool terminates the current turn; do not continue the old leader task after it succeeds.",
    ],
    parameters: leaderHandoffSchema,
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const { budgetOverride, ...handoffContent } = params;
      const result = await controller.publishLeaderHandoff(ctx, handoffContent, signal, budgetOverride);
      return {
        content: [
          { type: "text", text: "Leader handoff is staged; the current turn is ending for same-window replacement." },
        ],
        details: result,
        terminate: true,
      };
    },
  });
}

function peerListResult(snapshot: SwarmSnapshot) {
  const peers: SwarmSnapshot["peers"] = [];
  const lines: string[] = [];
  for (const peer of snapshot.peers.slice(0, MAX_LISTED_PEERS)) {
    const listedPeer = {
      ...peer,
      ...(peer.name ? { name: safeTerminalLine(peer.name) } : {}),
      cwd: safeTerminalLine(peer.cwd),
    };
    const colorLabel = listedPeer.color ? (swarmColorName(listedPeer.color) ?? listedPeer.color) : "no-color";
    const metaTags: string[] = [];
    if (listedPeer.role) metaTags.push(`role=${safeTerminalLine(listedPeer.role)}`);
    if (listedPeer.profile) metaTags.push(`profile=${safeTerminalLine(listedPeer.profile)}`);
    if (listedPeer.model) metaTags.push(`model=${safeTerminalLine(listedPeer.model)}`);
    const metaSuffix = metaTags.length > 0 ? ` · ${metaTags.join(" ")}` : "";
    const line = `${listedPeer.name ?? listedPeer.sessionId} · ${listedPeer.sessionId} · ${colorLabel} · ${listedPeer.cwd}${metaSuffix} · requests ${listedPeer.acceptsRequests ? "allowed" : "blocked"}`;
    const candidate = createPeerListResult(snapshot, [...peers, listedPeer], [...lines, line]);
    if (Buffer.byteLength(JSON.stringify(candidate), "utf8") > MAX_LIST_RESULT_BYTES) break;
    peers.push(listedPeer);
    lines.push(line);
  }
  return createPeerListResult(snapshot, peers, lines);
}

function createPeerListResult(snapshot: SwarmSnapshot, peers: SwarmSnapshot["peers"], lines: string[]) {
  const peerText = lines.length
    ? lines.join("\n")
    : "Pi Agent Swarm is connected, but no other live sessions were found.";
  const text = snapshot.discoveryIssues?.length
    ? `${peerText}\nDiscovery reported ${snapshot.discoveryIssues.length} bounded transport issue(s); inspect tool details before retrying.`
    : peerText;
  return {
    content: [{ type: "text" as const, text }],
    details: {
      connected: true,
      peers,
      truncated: snapshot.peers.length > peers.length,
      ...(snapshot.discoveryIssues ? { discoveryIssues: snapshot.discoveryIssues } : {}),
      ...(snapshot.discoverySaturated ? { discoverySaturated: true } : {}),
    },
  };
}

function textResult<T>(text: string, details: T) {
  return { content: [{ type: "text" as const, text }], details };
}

function formatAckResult(
  result: { message: SwarmMessage; acknowledgement: SwarmDeliveryAck },
  targetSessionId: string,
  kind: "message" | "shutdown",
) {
  const safeTarget = safeTerminalLine(targetSessionId);
  const safeMsgId = safeTerminalLine(result.message.id);
  if (!result.acknowledgement.accepted) {
    const code = result.acknowledgement.code ? ` [${result.acknowledgement.code}]` : "";
    const retry = result.acknowledgement.retryAfterMs
      ? ` Retry after about ${result.acknowledgement.retryAfterMs}ms.`
      : "";
    const noun = kind === "shutdown" ? "the shutdown request" : "the message";
    throw new Error(
      `Pi Agent Swarm session ${safeTarget} rejected ${noun}${code}: ${safeTerminalLine(result.acknowledgement.error ?? "unknown reason")}.${retry}`,
    );
  }
  const text =
    kind === "shutdown"
      ? `Pi Agent Swarm session ${safeTarget} accepted the shutdown request (message ${safeMsgId}). The peer was asked to shut down gracefully; this does not guarantee it has exited yet.`
      : `Pi Agent Swarm session ${safeTarget} accepted message ${safeMsgId}${result.acknowledgement.duplicate ? " as an already-seen duplicate" : ""}. This does not prove remote task completion.`;
  return textResult(text, {
    messageId: result.message.id,
    targetSessionId,
    accepted: true,
    duplicate: result.acknowledgement.duplicate,
  });
}

function required(value: string | undefined, field: string): string {
  if (value === undefined || value.length === 0) {
    throw new Error(`session_bus ${field} is required for this action`);
  }
  return value;
}

function assertAbsentFields(params: Record<string, unknown>, fields: readonly string[], action: string): void {
  for (const field of fields) {
    if (params[field] !== undefined) throw new Error(`session_bus ${field} is not accepted for action ${action}`);
  }
}
