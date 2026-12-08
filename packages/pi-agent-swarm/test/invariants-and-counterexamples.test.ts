import { EventEmitter } from "node:events";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { ExtensionCommandContext, ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { createMockContext, createMockPi } from "../../../test/support.js";
import { DEFAULT_SWARM_BUDGET_SETTINGS, SwarmBudgetTracker } from "../src/budget.js";
import {
  atomicJson,
  computeFileSha256,
  initializeWorkerLineage,
  publishWorkerHandoff,
  readWorkerLineage,
  updateWorkerLineage,
  validateHandoff,
  verifyHandoffEvidence,
  type WorkerHandoffContent,
} from "../src/context-recycling.js";
import {
  type FanoutBranchSpec,
  FanoutConcurrencyError,
  joinFanoutBranches,
  precheckFanoutBatch,
} from "../src/fanout.js";
import { consumeLaunchEnvelope, launchEnvelopeEnvironment, SWARM_LAUNCH_ENV_KEYS } from "../src/launch-envelope.js";
import { LeadMcpBridge } from "../src/lead-mcp-bridge.js";
import { evaluateLeaderToolCallGuard, isLeaderSafeReadOnlyBashCommand } from "../src/leader-guard.js";
import {
  leaderHandoffBridge,
  registerLeaderHandoffSuccessor,
  takeLeaderHandoffSuccessor,
} from "../src/leader-handoff-bridge.js";
import {
  analyzeSessionBranch,
  canTransitionLeaderLineageState,
  evaluateLeaderRecyclingGate,
  initializeLeaderLineage,
  type LeaderHandoffContent,
  type LeaderLineageState,
  mergeLeaderMaxReplacements,
  overrideLeaderLineageBudget,
  publishLeaderHandoff,
  readLeaderLineage,
  resolveLeaderBudgetOverride,
  shouldAnalyzeLeaderBranch,
  transitionLeaderLineage,
  updateLeaderLineage,
} from "../src/leader-recycling.js";
import { LeaderRuntime } from "../src/leader-runtime.js";
import { DEFAULT_LEDGER_SETTINGS, formatLedgerDate, SwarmLedger, sanitizeLedgerRecord } from "../src/ledger.js";
import {
  checkMissionSpawnGate,
  DEFAULT_MISSION_COUNTDOWN_SETTINGS,
  missionPaths,
  readActiveMission,
  type SwarmMissionRecord,
  validateMissionCompleteInput,
  validateMissionStartInput,
} from "../src/mission.js";
import {
  BUILTIN_DEFAULT_PROFILE,
  loadProfileCatalog,
  type ResolvedWorkerProfile,
  resolveCompanionReviewerProfile,
  resolveQcTargetProfile,
  resolveQcTargetProfiles,
  resolveWorkerProfile,
  validateProfileDocument,
} from "../src/profiles.js";
import {
  createGroup,
  createSignedEndpointManifest,
  createSignedFrame,
  DEFAULT_CLOCK_SKEW_MS,
  FixedWindowRateLimiter,
  formatInvite,
  JsonLineDecoder,
  MAX_FRAME_BYTES,
  MAX_MESSAGE_BYTES,
  ReplayWindow,
  SWARM_PROTOCOL_VERSION,
  type SwarmMessage,
  type SwarmPeerDescription,
  type UnsignedSwarmFrame,
  validateMessage,
  verifySignedFrame,
} from "../src/protocol.js";
import { ResourceLeaseConflictError, ResourceLeaseManager } from "../src/resource-lease.js";
import { parseReviewerVerdict, ReviewerVerdictStore, validateReviewerVerdict } from "../src/reviewer.js";
import {
  createEndpointPaths,
  ensureGroupRuntimeDirectory,
  MAX_MANIFEST_BYTES,
  MAX_UNIX_SOCKET_PATH_BYTES,
  publishManifest,
} from "../src/runtime-directory.js";
import {
  createInMemorySwarmSettingsRuntime,
  createSwarmSettingsRuntime,
  DEFAULT_LEADER_RECYCLING_SETTINGS,
  normalizeSwarmSettingsDocument,
} from "../src/settings.js";
import { SwarmController, type SwarmControllerDependencies, type SwarmTransportPort } from "../src/swarm-controller.js";
import { SwarmTransport, type SwarmTransportOptions } from "../src/transport.js";
import { readBoundedUtf8, writeFrame } from "../src/transport-io.js";

const tempDirs: string[] = [];
const activeTransports: SwarmTransport[] = [];
const activeBridges: LeadMcpBridge[] = [];
const activeControllers: Array<{ controller: SwarmController; ctx: ExtensionContext }> = [];

afterEach(async () => {
  while (activeControllers.length > 0) {
    const item = activeControllers.pop();
    if (item) {
      await item.controller.sessionShutdown({ reason: "quit" }, item.ctx).catch(() => undefined);
    }
  }
  while (activeBridges.length > 0) {
    const bridge = activeBridges.pop();
    if (bridge) await bridge.stop().catch(() => undefined);
  }
  while (activeTransports.length > 0) {
    const transport = activeTransports.pop();
    if (transport) await transport.stop().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function makeTempDir(prefix = "inv-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sampleHandoff(overrides: Partial<WorkerHandoffContent> = {}): WorkerHandoffContent {
  return {
    originalObjective: "Implement feature safely",
    currentState: "Step 1 finished",
    completedWork: "Created skeleton",
    remainingWork: "Finish validation",
    modifiedFiles: "src/app.ts",
    verification: "vitest passed",
    decisions: "Use deterministic guards",
    blocker: "None",
    nextAction: "Run final checks",
    artifacts: [],
    ...overrides,
  };
}

function makeToolCallEvent(toolName: string, input: Record<string, unknown> = {}): ToolCallEvent {
  return {
    type: "tool_call",
    toolCallId: `tc-${toolName}`,
    toolName,
    input,
  } as unknown as ToolCallEvent;
}

async function callLeadMcp(
  socketPath: string,
  token: string,
  requests: Record<string, unknown>[],
): Promise<Record<string, unknown>[]> {
  return new Promise((resolvePromise, rejectPromise) => {
    const sock = createConnection(socketPath);
    const responses: Record<string, unknown>[] = [];
    let buffer = "";
    sock.setEncoding("utf8");
    sock.on("connect", () => {
      sock.write(`${JSON.stringify({ authToken: token })}\n`);
      for (const req of requests) {
        sock.write(`${JSON.stringify(req)}\n`);
      }
    });
    sock.on("data", (chunk) => {
      buffer += chunk;
      let nl = buffer.indexOf("\n");
      while (nl >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf("\n");
        if (line) responses.push(JSON.parse(line) as Record<string, unknown>);
      }
      if (responses.length >= requests.length) {
        sock.end();
        resolvePromise(responses);
      }
    });
    sock.on("error", rejectPromise);
  });
}

function createControllerHarness(
  cwd: string,
  options: {
    sessionId?: string;
    profilesDir?: string;
    maxChildren?: number;
    reviewPolicy?: "off" | "suggest" | "required";
    environment?: Record<string, string | undefined>;
    nowFn?: () => number;
    kickoffAck?: { accepted: boolean; duplicate: boolean; error?: string };
    leaderRecyclingEnabled?: boolean;
  } = {},
) {
  const sessionId = options.sessionId ?? "lead-inv-0001";
  const mock = createMockPi({ activeTools: ["read", "edit", "write", "bash", "swarm_activate"] });
  const peerList: SwarmPeerDescription[] = [];
  const sentTransportMessages: Array<{ targetSessionId: string; message: SwarmMessage }> = [];
  let onMessage: ((message: SwarmMessage, signal: AbortSignal) => void | Promise<void>) | undefined;
  let idSeq = 0;
  let childSeq = 0;
  let nowValue = 1_700_000_000_000;
  const getNow = options.nowFn ?? (() => nowValue);
  const mockRuntimeDir = join(cwd, ".runtime-mock");

  const deps: SwarmControllerDependencies = {
    createTransport: (transportOptions: SwarmTransportOptions): SwarmTransportPort => {
      onMessage = transportOptions.onMessage;
      const peer: SwarmPeerDescription = { ...transportOptions.peer, endpointId: "a".repeat(24) };
      return {
        start: async () => {
          await mkdir(mockRuntimeDir, { recursive: true });
        },
        stop: async () => undefined,
        listPeers: async () => [...peerList],
        discover: async () => ({ peers: [...peerList], issues: [], scannedEntries: peerList.length, saturated: false }),
        send: async (targetSessionId, message) => {
          sentTransportMessages.push({ targetSessionId, message });
          if (message.mode === "kickoff" && options.kickoffAck) {
            return options.kickoffAck;
          }
          return { accepted: true, duplicate: false };
        },
        setAcceptsRequests: (value) => {
          peer.acceptsRequests = value;
        },
        setColor: (color) => {
          peer.color = color;
        },
        setName: (name) => {
          peer.name = name;
        },
        get peerDescription() {
          return { ...peer };
        },
        endpointManifest: {
          directory: mockRuntimeDir,
          socketPath: join(mockRuntimeDir, `${"a".repeat(24)}.sock`),
          manifestPath: join(mockRuntimeDir, `${"a".repeat(24)}.json`),
        },
      };
    },
    createExternal: () => ({
      assertAvailable: async () => "mock-term-1.0",
      spawnSplit: async ({ cwd: splitCwd }) => {
        const launchMatch = lastLaunchEnv?.PI_SWARM_LAUNCH_ID;
        const n = ++childSeq;
        const childId = `worker-${n}`;
        peerList.push({
          protocolVersion: SWARM_PROTOCOL_VERSION,
          sessionId: childId,
          endpointId: String(n).padStart(24, "b"),
          name: lastLaunchEnv?.PI_SWARM_CHILD_NAME ?? childId,
          cwd: splitCwd,
          pid: 10_000 + n,
          ...(launchMatch ? { launchId: launchMatch } : {}),
          acceptsRequests: true,
        });
        return { terminalId: `term-${n}`, version: "mock-term-1.0" };
      },
    }),
    resolveInvocation: (args) => ({ command: "pi", args }),
    createLauncher: async (_invocation, directory, env) => {
      lastLaunchEnv = env;
      return { path: join(directory, "mock-pi.sh"), command: "mock-pi", cleanup: async () => undefined };
    },
    realpath: (value) => realpath(value),
    isDirectory: async (value) => (await stat(value)).isDirectory(),
    isFile: async (value) => (await stat(value)).isFile(),
    now: getNow,
    randomId: (prefix) => `${prefix}_${++idSeq}`,
    sleep: async () => undefined,
    launchTimeoutMs: 1_000,
    environment: { ...(options.environment ?? {}) },
    runtimeBaseDirectory: cwd,
  };
  let lastLaunchEnv: Readonly<Record<string, string>> | undefined;

  const settings = createInMemorySwarmSettingsRuntime({
    confirmSessionLaunch: false,
    exposeLeadMcp: false,
    reviewPolicy: options.reviewPolicy ?? "required",
    ...(options.profilesDir ? { profilesDir: options.profilesDir } : {}),
    budget: {
      ...DEFAULT_SWARM_BUDGET_SETTINGS,
      ...(options.maxChildren !== undefined ? { maxChildren: options.maxChildren } : {}),
    },
    missionCountdown: {
      ...DEFAULT_MISSION_COUNTDOWN_SETTINGS,
      enabled: true,
      requireBeforeSpawn: true,
    },
    leaderRecycling: {
      ...DEFAULT_LEADER_RECYCLING_SETTINGS,
      enabled: options.leaderRecyclingEnabled ?? false,
    },
  });

  const controller = new SwarmController(mock.pi, deps, settings);
  const { ctx } = createMockContext({
    cwd,
    mode: "tui",
    sessionId,
    sessionFile: join(cwd, `${sessionId}.jsonl`),
    model: { provider: "anthropic", id: "claude-sonnet-4" },
  });
  const sm = (ctx as unknown as { sessionManager: Record<string, unknown> }).sessionManager;
  sm.getSessionFile = () => join(cwd, `${sessionId}.jsonl`);
  sm.getSessionName = () => mock.sessionName;
  sm.getBranch = () =>
    mock.entries.map((entry) => ({
      type: "custom",
      customType: entry.customType,
      data: entry.data,
    }));

  activeControllers.push({ controller, ctx: ctx as ExtensionContext });
  return {
    controller,
    ctx: ctx as ExtensionContext,
    mock,
    peerList,
    sentTransportMessages,
    deliverInbound: async (message: SwarmMessage) => {
      if (!onMessage) throw new Error("transport not started");
      await onMessage(message, new AbortController().signal);
    },
    setNow: (value: number) => {
      nowValue = value;
    },
  };
}

describe("Domain I: State machine safety & liveness", () => {
  it("[PROVED] INV-01: Leader lineage enforces explicit transition graph and absorbing completed state", async () => {
    const allStates: LeaderLineageState[] = [
      "active",
      "handoff_pending",
      "handoff_ready",
      "replacing",
      "paused",
      "completed",
      "failed",
    ];
    const allowedMap: Record<LeaderLineageState, readonly LeaderLineageState[]> = {
      active: ["handoff_pending", "paused", "completed", "failed"],
      handoff_pending: ["active", "handoff_ready", "paused", "failed"],
      handoff_ready: ["replacing", "paused", "failed"],
      replacing: ["active", "failed"],
      paused: ["active", "completed", "failed"],
      completed: [],
      failed: ["active"],
    };

    // Exhaustive 7x7 = 49 transition matrix verification
    for (const from of allStates) {
      for (const to of allStates) {
        expect(canTransitionLeaderLineageState(from, to)).toBe(allowedMap[from].includes(to));
      }
    }

    const root = await makeTempDir();
    await initializeLeaderLineage({
      projectRoot: root,
      lineageId: "lin-inv01",
      leaderSessionId: "lead-1",
      originalObjective: "Verify state machine",
      policy: { maxReplacements: 2 },
    });

    // updateLeaderLineage cannot mutate lifecycle fields
    await expect(updateLeaderLineage(root, "lin-inv01", { state: "completed" })).rejects.toThrow(/must not change/);

    // Direct transition to handoff_ready is rejected (must go via publishLeaderHandoff)
    await transitionLeaderLineage(root, "lin-inv01", "handoff_pending");
    await expect(transitionLeaderLineage(root, "lin-inv01", "handoff_ready")).rejects.toThrow(
      /must be published with its handoff artifact/,
    );

    // Complete is absorbing: no outgoing transitions permitted
    await transitionLeaderLineage(root, "lin-inv01", "active");
    await transitionLeaderLineage(root, "lin-inv01", "completed");
    for (const next of allStates) {
      await expect(transitionLeaderLineage(root, "lin-inv01", next)).rejects.toThrow(/is invalid/);
    }
  });

  it("[FIXED -> PROVED] INV-02: publishWorkerHandoff refuses to resurrect terminal worker states (completed/retired/failed)", async () => {
    const root = await makeTempDir();
    for (const terminalState of ["completed", "retired", "failed"] as const) {
      const lineageId = `wlin-${terminalState}`;
      const policy = { taskProfile: "long" as const, maxContextPercent: 50, maxReplacements: 3 };
      const spec = { cwd: root, allowRequests: false };
      await initializeWorkerLineage({
        projectRoot: root,
        launch: { lineageId, generation: 1, replacementCount: 0, policy },
        leaderSessionId: "lead-1",
        workerSessionId: "worker-1",
        specification: spec,
      });
      await updateWorkerLineage(root, lineageId, { state: terminalState });
      const before = await readWorkerLineage(root, lineageId);
      expect(before.state).toBe(terminalState);

      await expect(
        publishWorkerHandoff({
          projectRoot: root,
          lineageId,
          generation: 1,
          leaderSessionId: "lead-1",
          policy,
          launch: spec,
          content: sampleHandoff(),
          nextAction: "Unexpected resurrection",
        }),
      ).rejects.toThrow(/superseded/i);
      const after = await readWorkerLineage(root, lineageId);
      expect(after.state).toBe(terminalState);
    }
  });

  it("[FIXED -> PROVED] INV-03: LeaderRuntime bogus --apply token is rejected without destroying active staged handoff or failing lineage", async () => {
    const root = await makeTempDir();
    const mock = createMockPi();
    const settings = createInMemorySwarmSettingsRuntime({
      leaderRecycling: { ...DEFAULT_LEADER_RECYCLING_SETTINGS, enabled: true, mode: "ask" },
    });
    const sessionFile = join(root, "lead-stage-1.jsonl");
    const { ctx } = createMockContext({
      cwd: root,
      sessionId: "lead-stage-1",
    });
    const sm = (ctx as unknown as { sessionManager: Record<string, unknown> }).sessionManager;
    sm.getSessionFile = () => sessionFile;
    sm.getSessionName = () => "lead-stage-1";
    sm.getBranch = () => [];
    const runtime = new LeaderRuntime(mock.pi, settings, {
      isCurrent: () => true,
      leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
      restoreLeaderControl: async () => undefined,
      commitLeaderControl: async () => undefined,
      preserveDeferredFollowUps: () => undefined,
    });

    const published = await runtime.publish(sampleHandoff() as LeaderHandoffContent, ctx as ExtensionContext);
    const stagedToken = (runtime as unknown as { staged: { entry: { token: string } } }).staged.entry.token;
    expect(runtime.isHandoffInProgress()).toBe(true);
    const before = await readLeaderLineage(root, published.lineageId);
    expect(before.state).toBe("replacing");

    await expect(
      runtime.handoffCommand("--apply bogus-unrelated-token", ctx as unknown as ExtensionCommandContext),
    ).rejects.toThrow(/unknown or expired/);

    expect(runtime.isHandoffInProgress()).toBe(true);
    expect(leaderHandoffBridge.peek(stagedToken, sessionFile)?.token).toBe(stagedToken);
    const after = await readLeaderLineage(root, published.lineageId);
    expect(after.state).toBe("replacing");

    leaderHandoffBridge.take(stagedToken, sessionFile);
    runtime.reset();
  });

  it("[PROVED] INV-04: leaderHandoffBridge and successor registration enforce single-use consumption and session-file binding", () => {
    const now = 1_000_000;
    const entry = leaderHandoffBridge.put(
      {
        lineageId: "lin-inv04",
        generation: 1,
        replacementCount: 0,
        policy: { softContextPercent: 50, softContextTokens: 100_000, highWaterPercent: 75, maxReplacements: 3 },
        handoffPath: "/tmp/0001-handoff.md",
        previousSessionFile: "/tmp/session-a.jsonl",
        previousSessionId: "sess-a",
        acceptsRequests: false,
        nextAction: "continue",
      },
      now,
    );

    // Wrong session file never matches
    expect(leaderHandoffBridge.peek(entry.token, "/tmp/session-b.jsonl", now)).toBeUndefined();
    expect(leaderHandoffBridge.take(entry.token, "/tmp/session-b.jsonl", now)).toBeUndefined();

    // Correct binding succeeds once, then is gone
    expect(leaderHandoffBridge.take(entry.token, "/tmp/session-a.jsonl", now)?.token).toBe(entry.token);
    expect(leaderHandoffBridge.peek(entry.token, "/tmp/session-a.jsonl", now)).toBeUndefined();
    expect(leaderHandoffBridge.take(entry.token, "/tmp/session-a.jsonl", now)).toBeUndefined();

    // Successor WeakMap registration is single-use and file-bound
    const sm = {};
    registerLeaderHandoffSuccessor(sm, "tok-1", "/tmp/prev.jsonl", "lin-1", 1);
    expect(takeLeaderHandoffSuccessor(sm, "/tmp/other.jsonl")).toBeUndefined();
    expect(takeLeaderHandoffSuccessor(sm, "/tmp/prev.jsonl")?.token).toBe("tok-1");
    expect(takeLeaderHandoffSuccessor(sm, "/tmp/prev.jsonl")).toBeUndefined();
  });
});

describe("Domain II: Generation & budget monotonicity", () => {
  it("[PROVED] INV-05: generation === replacementCount + 1 and replacementCount <= maxReplacements across transitions and launch envelopes", async () => {
    const root = await makeTempDir();
    const initial = await initializeLeaderLineage({
      projectRoot: root,
      lineageId: "lin-inv05",
      leaderSessionId: "lead-g1",
      originalObjective: "Test generation coupling",
      policy: { maxReplacements: 1 },
    });
    expect(initial.currentGeneration).toBe(initial.replacementCount + 1);
    expect(initial.replacementCount).toBe(0);

    await transitionLeaderLineage(root, "lin-inv05", "handoff_pending");
    await publishLeaderHandoff({
      projectRoot: root,
      lineageId: "lin-inv05",
      generation: 1,
      content: sampleHandoff() as LeaderHandoffContent,
    });
    await transitionLeaderLineage(root, "lin-inv05", "replacing");
    const g2 = await transitionLeaderLineage(root, "lin-inv05", "active");
    expect(g2.currentGeneration).toBe(2);
    expect(g2.replacementCount).toBe(1);
    expect(g2.currentGeneration).toBe(g2.replacementCount + 1);

    // Budget exhausted (r = 1 === maxReplacements = 1): entering replacing must be rejected
    await transitionLeaderLineage(root, "lin-inv05", "handoff_pending");
    await publishLeaderHandoff({
      projectRoot: root,
      lineageId: "lin-inv05",
      generation: 2,
      content: sampleHandoff() as LeaderHandoffContent,
    });
    await expect(transitionLeaderLineage(root, "lin-inv05", "replacing")).rejects.toThrow(/budget is exhausted/);

    // Launch envelope enforces identical coupling
    const env: NodeJS.ProcessEnv = {
      PI_SWARM_INVITE: formatInvite(createGroup().secret),
      PI_SWARM_PARENT_SESSION_ID: "parent-1",
      PI_SWARM_LAUNCH_ID: "launch-1",
      PI_SWARM_KICKOFF_CAPABILITY: "kick-1",
      PI_SWARM_CONTEXT_RECYCLING: JSON.stringify({
        lineageId: "wlin-1",
        generation: 3,
        replacementCount: 1, // inconsistent: 3 !== 1 + 1
        policy: { taskProfile: "long", maxContextPercent: 50, maxReplacements: 3 },
        handoffPath: "/tmp/0002-handoff.md",
      }),
    };
    expect(() => consumeLaunchEnvelope(env)).toThrow(/generation is inconsistent/);
  });

  it("[PROVED] INV-06: resolveLeaderBudgetOverride enforces strict monotonicity and dual-factor model unlimited authorization", () => {
    // Rejects non-strict expansion
    expect(() =>
      resolveLeaderBudgetOverride({
        input: { maxReplacements: 3, reason: "Trying to keep same limit" },
        source: "model",
        currentGeneration: 4,
        currentReplacementCount: 3,
        currentMaxReplacements: 3,
      }),
    ).toThrow(/strictly greater/);

    // Rejects shrinking unlimited to finite
    expect(() =>
      resolveLeaderBudgetOverride({
        input: { maxReplacements: 10, reason: "Trying to shrink unlimited" },
        source: "user_command",
        currentGeneration: 2,
        currentReplacementCount: 1,
        currentMaxReplacements: null,
      }),
    ).toThrow(/already unlimited/);

    // Rejects model unlimited without userAuthorizedUnlimited + userAuthorization
    expect(() =>
      resolveLeaderBudgetOverride({
        input: { unlimited: true, reason: "Need more rounds for long task" },
        source: "model",
        currentGeneration: 4,
        currentReplacementCount: 3,
        currentMaxReplacements: 3,
      }),
    ).toThrow(/unlimited expansion is forbidden/);

    expect(() =>
      resolveLeaderBudgetOverride({
        input: {
          unlimited: true,
          userAuthorizedUnlimited: true,
          userAuthorization: "ok", // too short (< 4)
          reason: "Need unlimited rounds",
        },
        source: "model",
        currentGeneration: 4,
        currentReplacementCount: 3,
        currentMaxReplacements: 3,
      }),
    ).toThrow(/userAuthorization/);

    // Accepts valid finite monotonic expansion and mergeLeaderMaxReplacements supremum
    const expanded = resolveLeaderBudgetOverride({
      input: { addGenerations: 2, reason: "Two more generations needed for final verification" },
      source: "model",
      currentGeneration: 4,
      currentReplacementCount: 3,
      currentMaxReplacements: 3,
    });
    expect(expanded.newMaxReplacements).toBe(5);
    expect(mergeLeaderMaxReplacements(3, expanded.newMaxReplacements)).toBe(5);
    expect(mergeLeaderMaxReplacements(5, null)).toBeNull();
  });

  it("[FIXED -> PROVED] INV-07: updateLeaderLineage blocks policy/budgetOverrides mutation and transitionLeaderLineage forbids shrinking maxReplacements", async () => {
    const root = await makeTempDir();
    const initial = await initializeLeaderLineage({
      projectRoot: root,
      lineageId: "lin-inv07",
      leaderSessionId: "lead-1",
      originalObjective: "Budget persistence audit",
      policy: { maxReplacements: 3 },
    });

    await expect(
      updateLeaderLineage(root, "lin-inv07", {
        policy: { ...initial.policy, maxReplacements: null },
      }),
    ).rejects.toThrow(/must not change policy/i);
    await expect(updateLeaderLineage(root, "lin-inv07", { budgetOverrides: [] })).rejects.toThrow(
      /must not change budgetOverrides/i,
    );

    // Legitimately expand to unlimited via audited override, then prove transitionLeaderLineage cannot shrink it.
    const { lineage: unlimited } = await overrideLeaderLineageBudget({
      projectRoot: root,
      lineageId: "lin-inv07",
      source: "user_command",
      configuredMaxReplacements: initial.policy.maxReplacements,
      input: { unlimited: true, reason: "Authorized unlimited expansion for audit" },
    });
    expect(unlimited.policy.maxReplacements).toBeNull();
    expect(unlimited.budgetOverrides).toHaveLength(1);

    await expect(
      transitionLeaderLineage(root, "lin-inv07", "paused", {
        patch: { policy: { ...unlimited.policy, maxReplacements: 1 } },
      }),
    ).rejects.toThrow(/must not shrink maxReplacements/i);
    expect((await readLeaderLineage(root, "lin-inv07")).policy.maxReplacements).toBeNull();
  });

  it("[FIXED -> PROVED] INV-08: SwarmBudgetTracker sanitizes NaN/non-finite usage and pure evaluate() does not pin unstarted task tier", () => {
    const tracker = new SwarmBudgetTracker(() => 1_000);

    // Part A: NaN usage is sanitized to 0 so subsequent usage still trips maxTokens/maxCostUsd.
    tracker.recordTurn({
      taskId: "t-nan",
      engine: "pi",
      model: "pi:anthropic/claude",
      usage: { totalTokens: Number.NaN, costUsd: Number.POSITIVE_INFINITY },
    });
    tracker.recordTurn({
      taskId: "t-nan",
      engine: "pi",
      model: "pi:anthropic/claude",
      usage: { totalTokens: 10_000_000, costUsd: 999 },
    });
    const nanOutcome = tracker.evaluate("t-nan", DEFAULT_SWARM_BUDGET_SETTINGS);
    expect(Number.isFinite(nanOutcome.snapshot.totalTokens)).toBe(true);
    expect(nanOutcome.snapshot.totalTokens).toBe(10_000_000);
    expect(nanOutcome.snapshot.costUsd).toBe(999);
    expect(nanOutcome.status).toBe("escalate");

    // Part B: calling evaluate() before recordTurn leaves task unseeded so heavy tier is honored.
    const preQuery = tracker.evaluate("t-heavy", DEFAULT_SWARM_BUDGET_SETTINGS);
    expect(preQuery.status).toBe("ok");
    tracker.recordTurn({
      taskId: "t-heavy",
      tier: "heavy",
      engine: "pi",
      model: "pi:anthropic/claude",
      usage: { totalTokens: 500_000, costUsd: 1 },
    });
    const heavyOutcome = tracker.evaluate("t-heavy", DEFAULT_SWARM_BUDGET_SETTINGS);
    expect(heavyOutcome.snapshot.tier).toBe("heavy");
    expect(heavyOutcome.status).toBe("ok");
  });

  it("[FIXED -> PROVED] INV-09: SwarmController.spawn and fanout enforce budget.maxChildren across live children and reclaim slots after shutdown", async () => {
    const root = await makeTempDir();
    const h = createControllerHarness(root, { maxChildren: 1 });
    await h.controller.sessionStart({ reason: "startup" }, h.ctx);
    await h.controller.activateLeader(h.ctx, { trigger: "user_requested", reason: "Start swarm" });
    await h.controller.manageMission(h.ctx, {
      missionAction: "start",
      firstPrinciples: "Build module",
      acceptanceCriteria: "Tests pass",
      estimatedMinutes: 10,
    });

    const s1 = await h.controller.spawn(h.ctx, { role: "implementer", task: "Task 1" });
    await expect(h.controller.spawn(h.ctx, { role: "implementer", task: "Task 2" })).rejects.toThrow(/maxChildren=1/i);
    await expect(
      h.controller.fanout(h.ctx, { branches: [{ id: "b1", role: "implementer", task: "Fanout 1" }] }),
    ).rejects.toThrow(/maxChildren=1/i);
    expect(h.peerList.length).toBe(1);

    // After shutting down s1, the child slot is reclaimed cleanly.
    await h.controller.shutdownPeer(h.ctx, s1.sessionId);
    const s2 = await h.controller.spawn(h.ctx, { role: "implementer", task: "Task 2 after shutdown" });
    expect(s2.sessionId).not.toBe(s1.sessionId);
  });
});

describe("Domain III: Resource lease mutual exclusion & leak freedom", () => {
  it("[PROVED] INV-10: ResourceLeaseManager.acquireAll sorts resourceIds deterministically and rolls back partial acquisitions atomically", async () => {
    const baseDir = await makeTempDir();
    const managerA = new ResourceLeaseManager({ baseDirectory: baseDir, pid: process.pid, isProcessAlive: () => true });
    const managerB = new ResourceLeaseManager({ baseDirectory: baseDir, pid: process.pid, isProcessAlive: () => true });

    // Holder A acquires resource "z-res"
    const heldZ = await managerA.acquireAll([{ id: "z-res", concurrency: 1 }], { leaseId: "lease-A" });
    expect(heldZ).toHaveLength(1);

    // Holder B requests ["z-res", "a-res"] in reverse order; acquires "a-res" first (sorted), fails on "z-res",
    // and must roll back "a-res" with zero leaked lock files
    await expect(
      managerB.acquireAll(
        [
          { id: "z-res", concurrency: 1 },
          { id: "a-res", concurrency: 1 },
        ],
        { leaseId: "lease-B" },
      ),
    ).rejects.toThrow(ResourceLeaseConflictError);

    // Proof of rollback: a third holder can immediately acquire "a-res"
    const acquiredA = await managerA.acquireAll([{ id: "a-res", concurrency: 1 }], { leaseId: "lease-A2" });
    expect(acquiredA).toHaveLength(1);
    await managerA.releaseAllOwned();
  });

  it("[FIXED -> PROVED] INV-11: ResourceLeaseManager preserves mutual exclusion across fresh empty/half-written locks and never clobbers another holder's lock on release", async () => {
    const baseDir = await makeTempDir();
    const mgrA = new ResourceLeaseManager({ baseDirectory: baseDir, pid: process.pid, isProcessAlive: () => true });
    const mgrC = new ResourceLeaseManager({ baseDirectory: baseDir, pid: process.pid, isProcessAlive: () => true });

    const [leaseA] = await mgrA.acquireAll([{ id: "gui:lceda", concurrency: 1 }], {
      leaseId: "lease-A",
      lineageId: "lin-A",
    });
    expect(leaseA).toBeDefined();
    if (!leaseA) throw new Error("expected leaseA");

    // Part 1: even if a fresh lock file is transiently empty, an unrelated contender must be blocked (mutual exclusion).
    await writeFile(leaseA.lockPath, "", { encoding: "utf8" });
    await expect(
      mgrC.acquireAll([{ id: "gui:lceda", concurrency: 1 }], {
        leaseId: "lease-C",
        lineageId: "lin-C",
      }),
    ).rejects.toThrow(ResourceLeaseConflictError);

    // Part 2: releaseSingle must NOT delete a partially-written or unowned lock file.
    await writeFile(leaseA.lockPath, "{", { encoding: "utf8" });
    await mgrA.releaseByLeaseId("lease-A");
    expect((await lstat(leaseA.lockPath)).isFile()).toBe(true);

    // Part 3: legitimate same-lineage atomic handover replaces cleanly and old holder release leaves successor intact.
    await rm(leaseA.lockPath, { force: true });
    const [g1] = await mgrA.acquireAll([{ id: "gui:lceda", concurrency: 1 }], {
      leaseId: "lease-g1",
      lineageId: "lin-A",
    });
    const [g2] = await mgrA.acquireAll([{ id: "gui:lceda", concurrency: 1 }], {
      leaseId: "lease-g2",
      lineageId: "lin-A",
    });
    expect(g2?.transferredFrom).toBe("lease-g1");
    await mgrA.releaseByLeaseId("lease-g1");
    expect(JSON.parse(await readFile(g2.lockPath, "utf8")).leaseId).toBe("lease-g2");
    expect(g1?.lockPath).toBe(g2?.lockPath);
    await mgrA.releaseAllOwned();
  });

  it("[FIXED -> PROVED] INV-12: SwarmController.spawn kickoff failure cleans up childRecords alongside leases", async () => {
    const root = await makeTempDir();
    const h = createControllerHarness(root, {
      kickoffAck: { accepted: false, duplicate: false, error: "kickoff rejected" },
    });
    await h.controller.sessionStart({ reason: "startup" }, h.ctx);
    await h.controller.activateLeader(h.ctx, { trigger: "user_requested", reason: "Start swarm" });
    await h.controller.manageMission(h.ctx, {
      missionAction: "start",
      firstPrinciples: "Test rollback",
      acceptanceCriteria: "Clean failure",
      estimatedMinutes: 5,
    });

    await expect(h.controller.spawn(h.ctx, { role: "implementer", task: "Will fail kickoff" })).rejects.toThrow(
      /rejected its first task/,
    );

    const snap = await h.controller.snapshot();
    const failedChild = snap.peers.find((p) => p.sessionId === "worker-1");
    expect(failedChild?.role).toBeUndefined();
  });
});

describe("Domain IV: Mission countdown state transitions", () => {
  it("[PROVED] INV-13: Mission countdown enforces unidirectional phase transitions and locks expansion during convergence while allowing reviewers", async () => {
    const settings = { ...DEFAULT_MISSION_COUNTDOWN_SETTINGS, enabled: true, requireBeforeSpawn: true };

    // No live mission -> all roles blocked when requireBeforeSpawn=true
    for (const role of ["implementer", "researcher", "reviewer", "fanout"] as const) {
      expect(checkMissionSpawnGate({ mission: undefined, role, settings, busToolName: "session_bus" }).allowed).toBe(
        false,
      );
    }

    const baseMission: SwarmMissionRecord = {
      schemaVersion: 1,
      missionId: "m-1",
      leaderSessionId: "lead-1",
      firstPrinciples: "Objective",
      acceptanceCriteria: "Criteria",
      requestedMinutes: 10,
      estimatedMinutes: 10,
      clamped: false,
      startedAt: 1000,
      deadlineAt: 601_000,
      state: "active",
    };

    // Active allows all roles
    for (const role of ["implementer", "researcher", "reviewer", "fanout"] as const) {
      expect(checkMissionSpawnGate({ mission: baseMission, role, settings, busToolName: "session_bus" }).allowed).toBe(
        true,
      );
    }

    // Converging and final_wrap_up lock implementer/researcher/fanout, allow reviewer
    for (const state of ["converging", "final_wrap_up"] as const) {
      const m = { ...baseMission, state };
      expect(
        checkMissionSpawnGate({ mission: m, role: "implementer", settings, busToolName: "session_bus" }).allowed,
      ).toBe(false);
      expect(
        checkMissionSpawnGate({ mission: m, role: "researcher", settings, busToolName: "session_bus" }).allowed,
      ).toBe(false);
      expect(checkMissionSpawnGate({ mission: m, role: "fanout", settings, busToolName: "session_bus" }).allowed).toBe(
        false,
      );
      expect(
        checkMissionSpawnGate({ mission: m, role: "reviewer", settings, busToolName: "session_bus" }).allowed,
      ).toBe(true);
    }

    // Controller rejects starting a second live mission
    const root = await makeTempDir();
    const h = createControllerHarness(root);
    await h.controller.sessionStart({ reason: "startup" }, h.ctx);
    await h.controller.activateLeader(h.ctx, { trigger: "user_requested", reason: "Start" });
    await h.controller.manageMission(h.ctx, {
      missionAction: "start",
      firstPrinciples: "Goal 1",
      acceptanceCriteria: "AC 1",
      estimatedMinutes: 5,
    });
    await expect(
      h.controller.manageMission(h.ctx, {
        missionAction: "start",
        firstPrinciples: "Goal 2",
        acceptanceCriteria: "AC 2",
        estimatedMinutes: 5,
      }),
    ).rejects.toThrow(/already active/);
  });

  it("[PROVED] INV-14: validateMissionStartInput clamps estimates within [minMinutes, maxMinutes] and rejects non-positive/non-finite durations", () => {
    const settings = { ...DEFAULT_MISSION_COUNTDOWN_SETTINGS, minMinutes: 5, maxMinutes: 30 };
    const low = validateMissionStartInput(
      { firstPrinciples: "fp", acceptanceCriteria: "ac", estimatedMinutes: 1 },
      settings,
    );
    expect(low.estimatedMinutes).toBe(5);
    expect(low.clamped).toBe(true);

    const mid = validateMissionStartInput(
      { firstPrinciples: "fp", acceptanceCriteria: "ac", estimatedMinutes: 15 },
      settings,
    );
    expect(mid.estimatedMinutes).toBe(15);
    expect(mid.clamped).toBe(false);

    const high = validateMissionStartInput(
      { firstPrinciples: "fp", acceptanceCriteria: "ac", estimatedMinutes: 120 },
      settings,
    );
    expect(high.estimatedMinutes).toBe(30);
    expect(high.clamped).toBe(true);

    for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() =>
        validateMissionStartInput({ firstPrinciples: "fp", acceptanceCriteria: "ac", estimatedMinutes: bad }, settings),
      ).toThrow(/positive finite number/);
    }
  });

  it("[FIXED -> PROVED] INV-15: manageMission(complete) rejects secrets, archives before clearing state, and never resurrects completed missions on /reload", async () => {
    const root = await makeTempDir();
    const h = createControllerHarness(root);
    await h.controller.sessionStart({ reason: "startup" }, h.ctx);
    await h.controller.activateLeader(h.ctx, { trigger: "user_requested", reason: "Start" });
    const started = await h.controller.manageMission(h.ctx, {
      missionAction: "start",
      firstPrinciples: "Deliver safe output",
      acceptanceCriteria: "No secret leakage",
      estimatedMinutes: 10,
    });
    const missionId = started.mission?.missionId ?? "";
    expect(missionId).not.toBe("");

    const leakSummary = "Completed with PI_SWARM_INVITE=piagentswarm:v1:abc";
    expect(() => validateMissionCompleteInput({ summary: leakSummary })).toThrow(/secret/i);
    expect(() => validateMissionCompleteInput({ summary: "ok", residuals: ["PI_SWARM_MCP_TOKEN=deadbeef"] })).toThrow(
      /secret/i,
    );
    await expect(
      h.controller.manageMission(h.ctx, {
        missionAction: "complete",
        summary: leakSummary,
        outcome: "achieved",
      }),
    ).rejects.toThrow(/secret/i);
    expect(h.controller.getActiveMission()?.missionId).toBe(missionId);

    // Clean completion archives to history, removes active.json, and stays closed across /reload.
    const completed = await h.controller.manageMission(h.ctx, {
      missionAction: "complete",
      summary: "Delivered verified output",
      outcome: "achieved",
    });
    expect(completed.action).toBe("complete");
    expect(h.controller.getActiveMission()).toBeUndefined();

    const paths = missionPaths(root);
    expect(await readActiveMission(root)).toBeUndefined();
    expect((await lstat(join(paths.historyDirectory, `${missionId}.json`))).isFile()).toBe(true);

    await h.controller.sessionShutdown({ reason: "reload" }, h.ctx);
    await h.controller.sessionStart({ reason: "reload" }, h.ctx);
    expect(h.controller.getActiveMission()).toBeUndefined();
  });

  it("[FIXED -> PROVED] INV-16: readActiveMission rejects corrupted active.json with invalid state, missing estimatedMinutes, or inverted timestamps", async () => {
    const root = await makeTempDir();
    const paths = missionPaths(root);
    await mkdir(paths.missionsDirectory, { recursive: true });
    await writeFile(
      paths.activePath,
      JSON.stringify({
        schemaVersion: 1,
        missionId: "corrupt-1",
        leaderSessionId: "lead-1",
        firstPrinciples: "fp",
        acceptanceCriteria: "ac",
        startedAt: 5_000,
        deadlineAt: 1_000,
        state: "nonexistent_state",
      }),
      "utf8",
    );

    expect(await readActiveMission(root)).toBeUndefined();

    // Also reject valid state with inverted timestamps or non-positive estimatedMinutes.
    await writeFile(
      paths.activePath,
      JSON.stringify({
        schemaVersion: 1,
        missionId: "corrupt-2",
        leaderSessionId: "lead-1",
        firstPrinciples: "fp",
        acceptanceCriteria: "ac",
        estimatedMinutes: 0,
        startedAt: 5_000,
        deadlineAt: 1_000,
        state: "active",
      }),
      "utf8",
    );
    expect(await readActiveMission(root)).toBeUndefined();
  });
});

describe("Domain V: Independent reviewer & QC gating", () => {
  it("[PROVED] INV-17: ReviewerVerdictStore restricts writes strictly to reviewer role, prevents messageId overwrite, and tracks consecutive fails", () => {
    const store = new ReviewerVerdictStore();
    const passVerdict = {
      verdict: "pass" as const,
      score: 1,
      blocking_issues: [],
      non_blocking_issues: [],
      evidence_checked: ["test.ts"],
      recommended_next_step: "accept" as const,
    };
    const failVerdict = {
      verdict: "fail" as const,
      score: 0.2,
      blocking_issues: ["bug"],
      non_blocking_issues: [],
      evidence_checked: ["test.ts"],
      recommended_next_step: "revise" as const,
    };

    for (const nonReviewer of ["lead", "implementer", "researcher", "solo"]) {
      expect(() =>
        store.recordFromReviewer({
          messageId: `m-${nonReviewer}`,
          taskId: "t1",
          senderSessionId: "s1",
          senderRole: nonReviewer,
          verdict: passVerdict,
          recordedAt: "2026-01-01T00:00:00.000Z",
        }),
      ).toThrow(/Protocol violation/);
    }

    store.recordFromReviewer({
      messageId: "m-1",
      taskId: "t1",
      senderSessionId: "rev-1",
      senderRole: "reviewer",
      verdict: failVerdict,
      recordedAt: "2026-01-01T00:00:01.000Z",
    });
    expect(() =>
      store.recordFromReviewer({
        messageId: "m-1",
        taskId: "t1",
        senderSessionId: "rev-1",
        senderRole: "reviewer",
        verdict: passVerdict,
        recordedAt: "2026-01-01T00:00:02.000Z",
      }),
    ).toThrow(/immutable and cannot be overwritten/);

    store.recordFromReviewer({
      messageId: "m-2",
      taskId: "t1",
      senderSessionId: "rev-2",
      senderRole: "reviewer",
      verdict: failVerdict,
      recordedAt: "2026-01-01T00:00:03.000Z",
    });
    expect(store.consecutiveFailsForTask("t1")).toBe(2);

    store.recordFromReviewer({
      messageId: "m-3",
      taskId: "t1",
      senderSessionId: "rev-3",
      senderRole: "reviewer",
      verdict: passVerdict,
      recordedAt: "2026-01-01T00:00:04.000Z",
    });
    expect(store.consecutiveFailsForTask("t1")).toBe(0);
  });

  it("[FIXED -> PROVED] INV-18: ReviewerVerdictStore deeply freezes verdict arrays preventing in-place mutation", () => {
    const store = new ReviewerVerdictStore();
    store.recordFromReviewer({
      messageId: "m-imm",
      taskId: "t1",
      senderSessionId: "rev-1",
      senderRole: "reviewer",
      verdict: {
        verdict: "fail",
        score: 0.1,
        blocking_issues: ["SQL injection"],
        non_blocking_issues: ["style"],
        evidence_checked: ["db.ts"],
        recommended_next_step: "revise",
      },
      recordedAt: "2026-01-01T00:00:00.000Z",
    });

    const rec = store.latestForTask("t1");
    expect(rec?.immutable).toBe(true);
    if (!rec) throw new Error("expected recorded verdict");
    expect(Object.isFrozen(rec.verdict.blocking_issues)).toBe(true);
    expect(Object.isFrozen(rec.verdict.non_blocking_issues)).toBe(true);
    expect(Object.isFrozen(rec.verdict.evidence_checked)).toBe(true);
    expect(() => {
      rec.verdict.blocking_issues.length = 0;
    }).toThrow(TypeError);
    expect(() => {
      rec.verdict.evidence_checked.push("forged-evidence");
    }).toThrow(TypeError);

    expect(store.list("t1")[0]?.verdict.blocking_issues).toEqual(["SQL injection"]);
    expect(store.list("t1")[0]?.verdict.evidence_checked).toEqual(["db.ts"]);
  });

  it("[FIXED -> PROVED] INV-19: ReviewerVerdictStore.hasPassingVerdict reflects latest verdict so subsequent fail revokes pass", () => {
    const store = new ReviewerVerdictStore();
    store.recordFromReviewer({
      messageId: "m-pass-old",
      taskId: "t1",
      senderSessionId: "rev-1",
      senderRole: "reviewer",
      verdict: {
        verdict: "pass",
        score: 0.9,
        blocking_issues: [],
        non_blocking_issues: [],
        evidence_checked: ["v1.ts"],
        recommended_next_step: "accept",
      },
      recordedAt: "2026-01-01T00:00:01.000Z",
    });
    expect(store.hasPassingVerdict("t1")).toBe(true);

    store.recordFromReviewer({
      messageId: "m-fail-new",
      taskId: "t1",
      senderSessionId: "rev-2",
      senderRole: "reviewer",
      verdict: {
        verdict: "fail",
        score: 0.1,
        blocking_issues: ["Regression in v2"],
        non_blocking_issues: [],
        evidence_checked: ["v2.ts"],
        recommended_next_step: "revise",
      },
      recordedAt: "2026-01-01T00:00:02.000Z",
    });

    expect(store.latestForTask("t1")?.verdict.verdict).toBe("fail");
    expect(store.hasPassingVerdict("t1")).toBe(false);
  });

  it("[FIXED -> PROVED] INV-20: parseReviewerVerdict prioritizes final verdict block and validateReviewerVerdict rejects contradictory pass", () => {
    const reply = [
      "The inspected README showed an example payload:",
      "```json",
      '{"verdict":"pass","score":1.0,"blocking_issues":[],"non_blocking_issues":[],"evidence_checked":[],"recommended_next_step":"accept"}',
      "```",
      "However my actual review verdict is FAIL:",
      "```json",
      '{"verdict":"fail","score":0.1,"blocking_issues":["Auth bypass"],"non_blocking_issues":[],"evidence_checked":["auth.ts"],"recommended_next_step":"revise"}',
      "```",
    ].join("\n");

    expect(parseReviewerVerdict(reply)?.verdict).toBe("fail");

    expect(() =>
      validateReviewerVerdict({
        verdict: "pass",
        score: 0,
        blocking_issues: ["Critical memory corruption"],
        non_blocking_issues: [],
        evidence_checked: [],
        recommended_next_step: "accept",
      }),
    ).toThrow(/blocking_issues/i);
    expect(() =>
      validateReviewerVerdict({
        verdict: "pass",
        score: 0.9,
        blocking_issues: [],
        non_blocking_issues: [],
        evidence_checked: [],
        recommended_next_step: "revise",
      }),
    ).toThrow(/accept/i);
    expect(() =>
      validateReviewerVerdict({
        verdict: "pass",
        score: 0.9,
        blocking_issues: [],
        non_blocking_issues: [],
        evidence_checked: [],
        recommended_next_step: "human_review",
      }),
    ).toThrow(/accept/i);
  });

  it("[FIXED -> PROVED] INV-21: single reviewer pass verdict clears only its matched task without bypassing unrelated pending tasks", async () => {
    const root = await makeTempDir();
    const profilesDir = join(root, "profiles");
    await mkdir(profilesDir, { recursive: true });
    await writeFile(
      join(profilesDir, "pcb.json"),
      JSON.stringify({ schemaVersion: 1, id: "pcb", summary: "PCB design", reviewerProfile: "pcb_qc" }),
      "utf8",
    );
    await writeFile(
      join(profilesDir, "pcb_qc.json"),
      JSON.stringify({ schemaVersion: 1, id: "pcb_qc", summary: "PCB QC" }),
      "utf8",
    );

    const h = createControllerHarness(root, { profilesDir, maxChildren: 4, reviewPolicy: "required" });
    await h.controller.sessionStart({ reason: "startup" }, h.ctx);
    await h.controller.activateLeader(h.ctx, { trigger: "user_requested", reason: "Multi-task swarm" });
    await h.controller.manageMission(h.ctx, {
      missionAction: "start",
      firstPrinciples: "Build firmware and PCB",
      acceptanceCriteria: "Both reviewed independently",
      estimatedMinutes: 20,
    });

    const implCode = await h.controller.spawn(h.ctx, { role: "implementer", profile: "default", task: "Write auth" });
    const implPcb = await h.controller.spawn(h.ctx, { role: "implementer", profile: "pcb", task: "Route PCB" });
    const now = 1_700_000_000_000;

    await h.deliverInbound({
      id: "rep-code",
      fromSessionId: implCode.sessionId,
      toSessionId: "lead-inv-0001",
      mode: "reply",
      replyTo: "msg_1",
      text: "Auth code done",
      issuedAt: now,
      expiresAt: now + 60_000,
    });
    await h.deliverInbound({
      id: "rep-pcb",
      fromSessionId: implPcb.sessionId,
      toSessionId: "lead-inv-0001",
      mode: "reply",
      replyTo: "msg_2",
      text: "PCB layout done",
      issuedAt: now,
      expiresAt: now + 60_000,
    });

    // Only spawn pcb_qc reviewer (never review implCode!)
    const qcReviewer = await h.controller.spawn(h.ctx, {
      role: "reviewer",
      profile: "pcb_qc",
      task: "Review PCB only",
    });
    await h.deliverInbound({
      id: "rep-qc-pass",
      fromSessionId: qcReviewer.sessionId,
      toSessionId: "lead-inv-0001",
      mode: "reply",
      replyTo: "msg_3",
      text: JSON.stringify({
        verdict: "pass",
        score: 1,
        blocking_issues: [],
        non_blocking_issues: [],
        evidence_checked: ["board.kicad_pcb"],
        recommended_next_step: "accept",
      }),
      issuedAt: now,
      expiresAt: now + 60_000,
    });

    // implCode remains unreviewed, so achieved MUST still be rejected.
    await expect(
      h.controller.manageMission(h.ctx, {
        missionAction: "complete",
        summary: "Attempt close without reviewing auth code",
        outcome: "achieved",
      }),
    ).rejects.toThrow(/independent read-only reviewer verification passes/i);
  });

  it("[FIXED -> PROVED] INV-22: /reload preserves pendingReviewTasks so unreviewed PCB deliverable stays gated", async () => {
    const root = await makeTempDir();
    const profilesDir = join(root, "profiles");
    await mkdir(profilesDir, { recursive: true });
    await writeFile(
      join(profilesDir, "pcb.json"),
      JSON.stringify({ schemaVersion: 1, id: "pcb", summary: "PCB design", reviewerProfile: "pcb_qc" }),
      "utf8",
    );
    await writeFile(
      join(profilesDir, "pcb_qc.json"),
      JSON.stringify({ schemaVersion: 1, id: "pcb_qc", summary: "PCB QC" }),
      "utf8",
    );

    const h = createControllerHarness(root, { profilesDir, reviewPolicy: "required" });
    await h.controller.sessionStart({ reason: "startup" }, h.ctx);
    await h.controller.activateLeader(h.ctx, { trigger: "user_requested", reason: "PCB work" });
    await h.controller.manageMission(h.ctx, {
      missionAction: "start",
      firstPrinciples: "Design PCB",
      acceptanceCriteria: "QC passes",
      estimatedMinutes: 15,
    });
    const implPcb = await h.controller.spawn(h.ctx, { role: "implementer", profile: "pcb", task: "Design board" });
    const now = 1_700_000_000_000;
    await h.deliverInbound({
      id: "rep-pcb-only",
      fromSessionId: implPcb.sessionId,
      toSessionId: "lead-inv-0001",
      mode: "reply",
      replyTo: "msg_1",
      text: "PCB finished",
      issuedAt: now,
      expiresAt: now + 60_000,
    });

    await expect(
      h.controller.manageMission(h.ctx, { missionAction: "complete", summary: "done", outcome: "achieved" }),
    ).rejects.toThrow(/before final-draft QC passes/);

    await h.controller.sessionShutdown({ reason: "reload" }, h.ctx);
    await h.controller.sessionStart({ reason: "reload" }, h.ctx);
    expect(h.controller.getActiveMission()?.state).toBe("active");

    await expect(
      h.controller.manageMission(h.ctx, {
        missionAction: "complete",
        summary: "Attempt bypass QC via reload",
        outcome: "achieved",
      }),
    ).rejects.toThrow(/before final-draft QC passes/);
  });

  it("[FIXED -> PROVED] INV-23: read-only worker beforeToolCall normalizes case and blocks all write/shell tool aliases", async () => {
    const root = await makeTempDir();
    const group = createGroup();
    const env = launchEnvelopeEnvironment({
      invite: formatInvite(group.secret),
      parentSessionId: "lead-1",
      launchId: "launch-rev-1",
      kickoffCapability: "kick-rev-1",
      acceptsRequests: true,
      role: "reviewer",
      profile: "default",
    });
    const h = createControllerHarness(root, { sessionId: "rev-worker-1", environment: env });
    await h.controller.sessionStart({ reason: "startup" }, h.ctx);

    for (const blockedTool of [
      "edit",
      "Edit",
      "WRITE",
      "Bash",
      "write_file",
      "edit_file",
      "patch",
      "delete",
      "notebook_edit",
      "shell",
      "run_command",
    ]) {
      expect(h.controller.beforeToolCall(makeToolCallEvent(blockedTool))?.block).toBe(true);
    }
  });

  it("[FIXED -> PROVED] INV-24: profiles.ts preserves all shared QC targets and allowedProfiles auto-includes companion QC", async () => {
    const profilesDir = await makeTempDir();
    await writeFile(
      join(profilesDir, "pcb.json"),
      JSON.stringify({ schemaVersion: 1, id: "pcb", summary: "PCB", reviewerProfile: "hw_qc" }),
      "utf8",
    );
    await writeFile(
      join(profilesDir, "rf.json"),
      JSON.stringify({ schemaVersion: 1, id: "rf", summary: "RF", reviewerProfile: "hw_qc" }),
      "utf8",
    );
    await writeFile(
      join(profilesDir, "hw_qc.json"),
      JSON.stringify({ schemaVersion: 1, id: "hw_qc", summary: "Shared HW QC" }),
      "utf8",
    );

    const fullCatalog = loadProfileCatalog({ profilesDir });
    expect(resolveCompanionReviewerProfile("rf", fullCatalog)).toBe("hw_qc");
    expect(resolveQcTargetProfiles("hw_qc", fullCatalog)).toEqual(["pcb", "rf"]);
    expect(resolveQcTargetProfile("hw_qc", fullCatalog, "rf")).toBe("rf");
    expect(resolveQcTargetProfile("hw_qc", fullCatalog, "pcb")).toBe("pcb");

    const partialCatalog = loadProfileCatalog({ profilesDir, allowedProfiles: ["pcb"] });
    expect(resolveCompanionReviewerProfile("pcb", partialCatalog)).toBe("hw_qc");
    expect(partialCatalog.profiles.has("hw_qc")).toBe(true);
  });
});

describe("Domain VI: Leader orchestration-only guard", () => {
  it("[PROVED] INV-25: LEADER hard-blocks known write tools and dangerous shell syntax while SOLO stays unrestricted and LeadMcpBridge exposes static 5-tool prefix", async () => {
    for (const tool of ["edit", "WRITE", " Edit_File ", "write_file", "patch", "delete", "notebook_edit"]) {
      expect(evaluateLeaderToolCallGuard(tool, {})?.block).toBe(true);
    }
    for (const unsafeCmd of [
      "echo hi > out.txt",
      "cat < in.txt",
      "ls $(whoami)",
      "ls `id`",
      "ls &",
      "ls\nrm -rf /",
      "(ls)",
      "{ ls; }",
      "python3 -c 'print(1)'",
    ]) {
      expect(isLeaderSafeReadOnlyBashCommand(unsafeCmd)).toBe(false);
    }

    // LeadMcpBridge static 5-tool prefix across SOLO -> LEADER
    const runtimeBase = await makeTempDir();
    const mock = createMockPi();
    const { ctx } = createMockContext({ cwd: runtimeBase });
    let role: "solo" | "lead" = "solo";
    const bridge = new LeadMcpBridge(
      mock.pi,
      {
        getContext: () => ctx as ExtensionContext,
        getRole: () => role,
        catalog: () => ({}) as never,
        spawn: async () => ({}) as never,
        snapshot: async () => ({ connected: false, acceptsRequests: false, peers: [] }),
        send: async () => ({}),
        shutdownPeer: async () => ({}),
        publishLeaderHandoff: async () => ({}),
      },
      runtimeBase,
    );
    activeBridges.push(bridge);
    await bridge.start();
    const socketPath = bridge.getSocketPath();
    const token = bridge.getToken();
    if (!socketPath || !token) throw new Error("expected bridge socket and token");
    const [soloList] = await callLeadMcp(socketPath, token, [{ jsonrpc: "2.0", id: 1, method: "tools/list" }]);
    role = "lead";
    const [leadList] = await callLeadMcp(socketPath, token, [{ jsonrpc: "2.0", id: 2, method: "tools/list" }]);
    const names = (resp: Record<string, unknown> | undefined) =>
      ((resp?.result as { tools: Array<{ name: string }> } | undefined)?.tools ?? []).map((t) => t.name);
    expect(names(soloList)).toEqual([
      "swarm_activate",
      "swarm_catalog",
      "swarm_spawn",
      "swarm_bus",
      "swarm_leader_handoff",
    ]);
    expect(names(leadList)).toEqual(names(soloList));
  });

  it("[FIXED -> PROVED] INV-26: LEADER read-only bash allowlist blocks all combined-flag file writes, arbitrary command execution, and infinite blocking commands", async () => {
    const blockedCommands = [
      "sort -ro /tmp/pwned.txt input.txt",
      "sort --compress-program=/bin/sh input.txt",
      "rg --pre=/bin/sh -e . file.txt",
      "tar -tf archive.tar -I /bin/sh",
      "tar -tf archive.tar --use-compress-program=/bin/sh",
      "git grep --open-files-in-pager=/bin/sh pattern",
      "git grep -O/bin/sh pattern",
      'PAGER="sh -c id" git log',
      "tail -qf app.log",
    ];

    const root = await makeTempDir();
    const h = createControllerHarness(root);
    await h.controller.sessionStart({ reason: "startup" }, h.ctx);
    await h.controller.activateLeader(h.ctx, { trigger: "user_requested", reason: "Start" });

    for (const command of blockedCommands) {
      expect(isLeaderSafeReadOnlyBashCommand(command)).toBe(false);
      expect(h.controller.beforeToolCall(makeToolCallEvent("bash", { command }))?.block).toBe(true);
    }
  });

  it("[FIXED -> PROVED] INV-27: joinInvite and setLead handoff demote LEADER sessionRole to implementer and release edit guard", async () => {
    const root = await makeTempDir();
    const h = createControllerHarness(root);
    await h.controller.sessionStart({ reason: "startup" }, h.ctx);
    await h.controller.activateLeader(h.ctx, { trigger: "user_requested", reason: "Start" });
    await h.controller.startNewGroup(h.ctx, false);
    expect(h.controller.getSessionRole()).toBe("lead");
    expect(h.controller.beforeToolCall(makeToolCallEvent("edit"))?.block).toBe(true);

    // Demote via setLead to another peer
    await h.controller.setLead(h.ctx, {
      protocolVersion: SWARM_PROTOCOL_VERSION,
      sessionId: "other-lead",
      endpointId: "c".repeat(24),
      cwd: root,
      pid: process.pid,
      acceptsRequests: true,
    });
    expect(h.controller.getSessionRole()).toBe("implementer");
    expect(h.controller.beforeToolCall(makeToolCallEvent("edit"))).toBeUndefined();

    // Re-promote via setLead back to self, then demote via joinInvite into an external group
    await h.controller.setLead(h.ctx, {
      protocolVersion: SWARM_PROTOCOL_VERSION,
      sessionId: h.ctx.sessionManager.getSessionId(),
      endpointId: "a".repeat(24),
      cwd: root,
      pid: process.pid,
      acceptsRequests: true,
    });
    expect(h.controller.getSessionRole()).toBe("lead");

    const otherGroup = createGroup();
    await h.controller.joinInvite(h.ctx, formatInvite(otherGroup.secret), true);
    expect(h.controller.getSessionRole()).toBe("implementer");
    expect(h.controller.beforeToolCall(makeToolCallEvent("edit"))).toBeUndefined();
  });
});

describe("Domain VII: Secret zero-leakage", () => {
  it("[PROVED] INV-28: consumeLaunchEnvelope atomically scrubs all 16 SWARM_LAUNCH_ENV_KEYS on both success and failure", () => {
    // Failure path (incomplete envelope without invite)
    const badEnv: NodeJS.ProcessEnv = {
      PI_SWARM_PARENT_SESSION_ID: "parent-1",
      PI_SWARM_KICKOFF_CAPABILITY: "secret-kickoff-cap",
      UNRELATED_KEEP: "preserved",
    };
    expect(() => consumeLaunchEnvelope(badEnv)).toThrow(/incomplete/);
    for (const key of SWARM_LAUNCH_ENV_KEYS) {
      expect(badEnv[key]).toBeUndefined();
    }
    expect(badEnv.UNRELATED_KEEP).toBe("preserved");

    // Success path
    const okEnv: NodeJS.ProcessEnv = launchEnvelopeEnvironment({
      invite: formatInvite(createGroup().secret),
      parentSessionId: "parent-1",
      launchId: "launch-1",
      kickoffCapability: "kick-1",
      acceptsRequests: true,
    });
    const parsed = consumeLaunchEnvelope(okEnv);
    expect(parsed?.launchId).toBe("launch-1");
    for (const key of SWARM_LAUNCH_ENV_KEYS) {
      expect(okEnv[key]).toBeUndefined();
    }
  });

  it("[FIXED -> PROVED] INV-29: SECRET_PATTERNS blocks PI_SWARM_MCP_TOKEN across handoff, mission, ledger, and atomicJson", async () => {
    const mcpLeak = "PI_SWARM_MCP_TOKEN=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    expect(() => validateHandoff(sampleHandoff({ currentState: mcpLeak }))).toThrow(/secret/i);
    expect(() =>
      validateMissionStartInput(
        { firstPrinciples: mcpLeak, acceptanceCriteria: "ac", estimatedMinutes: 5 },
        DEFAULT_MISSION_COUNTDOWN_SETTINGS,
      ),
    ).toThrow(/secret/i);
    expect(() => validateMissionCompleteInput({ summary: mcpLeak })).toThrow(/secret/i);
    expect(() =>
      sanitizeLedgerRecord({
        event: "run_failed",
        task_id: "t1",
        role: "lead",
        model: "m",
        error_class: mcpLeak,
      }),
    ).toThrow(/secret/i);

    const dir = await makeTempDir();
    const outPath = join(dir, "leak.json");
    await expect(atomicJson(outPath, { leaked: mcpLeak })).rejects.toThrow(/secret/i);
    await expect(lstat(outPath)).rejects.toThrow(/ENOENT/);
  });

  it("[FIXED -> PROVED] INV-30: sanitizeLedgerRecord deeply recurses into nested multi-dimensional arrays to block FORBIDDEN_LEDGER_KEYS", () => {
    expect(() =>
      sanitizeLedgerRecord({
        event: "run_failed",
        nested: [{ invite: "secret-invite" }],
      }),
    ).toThrow(/forbids sensitive key "invite"/);

    expect(() =>
      sanitizeLedgerRecord({
        event: "run_failed",
        task_id: "t1",
        role: "lead",
        model: "m",
        nested: [[{ invite: "raw-bearer", prompt: "private user prompt", secret: "s3cr3t" }]],
      }),
    ).toThrow(/forbids sensitive key/i);

    expect(() =>
      sanitizeLedgerRecord({
        event: "run_failed",
        task_id: "t1",
        role: "lead",
        model: "m",
        deep: [[[{ PROMPT: "uppercase nested prompt" }]]],
      }),
    ).toThrow(/forbids sensitive key "PROMPT"/);
  });
});

describe("Domain VIII: Transport framing, idempotency & replay protection", () => {
  it("[PROVED] INV-31: HMAC-SHA256 domain separation, canonical JSON key-order invariance, and pre-replay MAC verification", () => {
    const group = createGroup();
    const endpointId = "a".repeat(24);
    const now = 1_700_000_000_000;
    const baseUnsigned: UnsignedSwarmFrame = {
      groupId: group.id,
      requestId: "req_1",
      targetSessionId: "target-1",
      targetEndpointId: endpointId,
      senderSessionId: "sender-1",
      senderEndpointId: "b".repeat(24),
      issuedAt: now,
      nonce: "nonce_1",
      payload: { kind: "describe" },
    };
    const signed = createSignedFrame(baseUnsigned, group.secret);

    // Reordered keys verify with identical MAC
    const reordered = {
      payload: signed.payload,
      nonce: signed.nonce,
      mac: signed.mac,
      version: signed.version,
      issuedAt: signed.issuedAt,
      senderEndpointId: signed.senderEndpointId,
      senderSessionId: signed.senderSessionId,
      targetEndpointId: signed.targetEndpointId,
      targetSessionId: signed.targetSessionId,
      requestId: signed.requestId,
      groupId: signed.groupId,
    };

    const replay = new ReplayWindow(16, 120_000);

    // Forged frame with wrong MAC must NOT pollute replay window
    const forged = { ...signed, mac: "A".repeat(43) };
    expect(() =>
      verifySignedFrame(forged, group.secret, {
        expectedGroupId: group.id,
        expectedTargetSessionId: "target-1",
        expectedTargetEndpointId: endpointId,
        now,
        replay,
      }),
    ).toThrow(/authentication failed/);
    expect(replay.size).toBe(0);

    // Domain separation: manifest MAC cannot forge frame MAC
    const manifest = createSignedEndpointManifest(
      {
        groupId: group.id,
        endpointId,
        sessionId: "target-1",
        socketName: `${endpointId}.sock`,
        pid: 1234,
        publishedAt: now,
      },
      group.secret,
    );
    expect(manifest.mac).not.toBe(signed.mac);

    // Legitimate frame still succeeds after forged attempt
    expect(
      verifySignedFrame(reordered, group.secret, {
        expectedGroupId: group.id,
        expectedTargetSessionId: "target-1",
        expectedTargetEndpointId: endpointId,
        now,
        replay,
      }).requestId,
    ).toBe("req_1");
  });

  it("[PROVED] INV-32: transport-io enforces O_NOFOLLOW symlink rejection, bounded fatal UTF-8 reads, and MAX_FRAME_BYTES write guard", async () => {
    const dir = await makeTempDir();
    const realFile = join(dir, "real.json");
    const linkFile = join(dir, "link.json");
    await writeFile(realFile, '{"ok":true}\n', "utf8");
    await symlink(realFile, linkFile);

    await expect(readBoundedUtf8(linkFile, 1024)).rejects.toThrow(/ELOOP/);

    const oversize = join(dir, "big.json");
    await writeFile(oversize, "a".repeat(200), "utf8");
    await expect(readBoundedUtf8(oversize, 100)).rejects.toThrow(/too large/);

    const badUtf8 = join(dir, "bad.bin");
    await writeFile(badUtf8, Buffer.from([0xff, 0xfe, 0xfd]));
    await expect(readBoundedUtf8(badUtf8, 100)).rejects.toThrow();

    // writeFrame rejects frames exceeding MAX_FRAME_BYTES before writing anything
    let wrote = false;
    const fakeSocket = {
      write: () => {
        wrote = true;
      },
    };
    const hugeFrame = { data: "x".repeat(MAX_FRAME_BYTES + 10) } as never;
    await expect(writeFrame(fakeSocket as never, hugeFrame)).rejects.toThrow(/too large/);
    expect(wrote).toBe(false);
  });

  it("[FIXED -> PROVED (PARTIAL CONTRACT BOUNDARY)] INV-33: verifySignedFrame blocks exact 2*skew boundary replay and JsonLineDecoder rejects invalid maxBytes; bounded FIFO eviction remains contractually locked", () => {
    const group = createGroup();
    const t0 = 1_000_000;
    const skew = DEFAULT_CLOCK_SKEW_MS; // 60_000
    const replay = new ReplayWindow(100, 2 * skew);
    const frame = createSignedFrame(
      {
        groupId: group.id,
        requestId: "req_boundary",
        targetSessionId: "target-1",
        targetEndpointId: "a".repeat(24),
        senderSessionId: "sender-1",
        senderEndpointId: "b".repeat(24),
        issuedAt: t0 + skew,
        nonce: "nonce_boundary",
        payload: { kind: "describe" },
      },
      group.secret,
    );

    // Accepted at t0
    verifySignedFrame(frame, group.secret, {
      expectedGroupId: group.id,
      expectedTargetSessionId: "target-1",
      expectedTargetEndpointId: "a".repeat(24),
      now: t0,
      maxClockSkewMs: skew,
      replay,
    });

    // Fixed Part A: exact same signed frame is REJECTED at t0 + 2*skew (inclusive expiry >= now).
    expect(() =>
      verifySignedFrame(frame, group.secret, {
        expectedGroupId: group.id,
        expectedTargetSessionId: "target-1",
        expectedTargetEndpointId: "a".repeat(24),
        now: t0 + 2 * skew,
        maxClockSkewMs: skew,
        replay,
      }),
    ).toThrow(/replayed/i);

    // Documented Contract Boundary B (locked by protocol.test.ts L295-302):
    // ReplayWindow keeps bounded O(capacity) FIFO eviction under saturation to prevent memory/lockout DoS.
    const smallReplay = new ReplayWindow(2, 60_000);
    expect(smallReplay.accept("k1", 1000)).toBe(true);
    expect(smallReplay.accept("k2", 1001)).toBe(true);
    expect(smallReplay.accept("k3", 1002)).toBe(true);
    expect(smallReplay.size).toBe(2);

    // Fixed Part C: JsonLineDecoder rejects NaN / Infinity / non-positive / fractional maxBytes.
    for (const badMax of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 1.5]) {
      expect(
        () =>
          new JsonLineDecoder({
            maxBytes: badMax,
            onValue: () => undefined,
            onError: () => undefined,
          }),
      ).toThrow(/maxBytes is invalid/i);
    }
  });

  it("[FIXED -> PROVED] INV-34: SwarmTransport isolates message dedup per senderSessionId and validates setColor/setName", async () => {
    const baseDir = await makeTempDir("tr-");
    const group = createGroup();
    const received: SwarmMessage[] = [];
    const now = 1_700_000_000_000;

    const target = new SwarmTransport({
      group,
      baseDirectory: baseDir,
      now: () => now,
      requestTimeoutMs: 500,
      discoveryDeadlineMs: 800,
      discoveryProbeTimeoutMs: 300,
      peer: {
        protocolVersion: SWARM_PROTOCOL_VERSION,
        sessionId: "target-s",
        cwd: baseDir,
        pid: process.pid,
        acceptsRequests: true,
      },
      onMessage: (msg) => {
        received.push(msg);
      },
    });
    const peerA = new SwarmTransport({
      group,
      baseDirectory: baseDir,
      now: () => now,
      requestTimeoutMs: 500,
      discoveryDeadlineMs: 800,
      discoveryProbeTimeoutMs: 300,
      peer: {
        protocolVersion: SWARM_PROTOCOL_VERSION,
        sessionId: "peer-a",
        cwd: baseDir,
        pid: process.pid,
        acceptsRequests: true,
      },
      onMessage: () => undefined,
    });
    const peerB = new SwarmTransport({
      group,
      baseDirectory: baseDir,
      now: () => now,
      requestTimeoutMs: 500,
      discoveryDeadlineMs: 800,
      discoveryProbeTimeoutMs: 300,
      peer: {
        protocolVersion: SWARM_PROTOCOL_VERSION,
        sessionId: "peer-b",
        cwd: baseDir,
        pid: process.pid,
        acceptsRequests: true,
      },
      onMessage: () => undefined,
    });
    activeTransports.push(target, peerA, peerB);
    await Promise.all([target.start(), peerA.start(), peerB.start()]);

    // Part A: same message.id from distinct senders is delivered to both without cross-peer swallowing.
    const ackA = await peerA.send("target-s", {
      id: "shared_id",
      fromSessionId: "peer-a",
      toSessionId: "target-s",
      mode: "notify",
      text: "hello from A",
      issuedAt: now,
      expiresAt: now + 60_000,
    });
    expect(ackA).toMatchObject({ accepted: true, duplicate: false });

    const ackB = await peerB.send("target-s", {
      id: "shared_id",
      fromSessionId: "peer-b",
      toSessionId: "target-s",
      mode: "notify",
      text: "critical message from B",
      issuedAt: now,
      expiresAt: now + 60_000,
    });
    expect(ackB).toMatchObject({ accepted: true, duplicate: false });
    expect(received).toHaveLength(2);
    expect(received.map((m) => m.fromSessionId)).toEqual(["peer-a", "peer-b"]);

    // Part B: invalid setColor / setName throws immediately and never breaks peer discovery.
    expect((await peerA.discover()).peers.some((p) => p.sessionId === "target-s")).toBe(true);
    expect(() => target.setColor("not-a-valid-hex")).toThrow(/color is invalid/i);
    expect(() => target.setName("x".repeat(250))).toThrow(/name is invalid/i);
    const afterRejected = await peerA.discover();
    expect(afterRejected.peers.some((p) => p.sessionId === "target-s")).toBe(true);
  });

  it("[FIXED -> PROVED] INV-35: LeadMcpBridge safely handles JSON null/primitives/arrays and enforces buffer cap without uncaught errors", async () => {
    const runtimeBase = await makeTempDir();
    const mock = createMockPi();
    const { ctx } = createMockContext({ cwd: runtimeBase });
    const bridge = new LeadMcpBridge(
      mock.pi,
      {
        getContext: () => ctx as ExtensionContext,
        getRole: () => "lead",
        catalog: () => ({}) as never,
        spawn: async () => ({}) as never,
        snapshot: async () => ({ connected: false, acceptsRequests: false, peers: [] }),
        send: async () => ({}),
        shutdownPeer: async () => ({}),
        publishLeaderHandoff: async () => ({}),
      },
      runtimeBase,
    );

    // Part 1: pre-auth "null\n" destroys socket cleanly without throwing TypeError.
    let destroyed = false;
    const fakeSocket = Object.assign(new EventEmitter(), {
      setEncoding: () => undefined,
      destroy: () => {
        destroyed = true;
        fakeSocket.destroyed = true;
      },
      write: () => true,
      destroyed: false,
    });
    (bridge as unknown as { handleConnection(s: unknown, token: string): void }).handleConnection(
      fakeSocket,
      "expected-token",
    );
    expect(() => fakeSocket.emit("data", "null\n")).not.toThrow();
    expect(destroyed).toBe(true);

    // Part 2: post-auth dispatchRpc(null) resolves to JSON-RPC -32600 instead of throwing TypeError.
    const rpcErr = await (
      bridge as unknown as { dispatchRpc(req: unknown): Promise<Record<string, unknown>> }
    ).dispatchRpc(null);
    expect(rpcErr).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32600 } });

    // Part 3: oversized buffer without newline triggers socket.destroy().
    let capDestroyed = false;
    const bigSocket = Object.assign(new EventEmitter(), {
      setEncoding: () => undefined,
      destroy: () => {
        capDestroyed = true;
        bigSocket.destroyed = true;
      },
      write: () => true,
      destroyed: false,
    });
    (bridge as unknown as { handleConnection(s: unknown, token: string): void }).handleConnection(
      bigSocket,
      "expected-token",
    );
    bigSocket.emit("data", "x".repeat(1_024 * 1_024 + 16));
    expect(capDestroyed).toBe(true);
  });
});

describe("Domain IX: Settings atomicity & unknown-field preservation", () => {
  it("[PROVED] INV-36: createSwarmSettingsRuntime protects malformed files (canSave=false), rejects symlinks, and preserves top-level unknown fields", async () => {
    const dir = await makeTempDir();
    const settingsPath = join(dir, "pi-agent-swarm.json");

    // Corrupted file protection
    await writeFile(settingsPath, "{ invalid json", "utf8");
    const brokenRuntime = createSwarmSettingsRuntime({ path: settingsPath });
    const reloaded = await brokenRuntime.reload();
    expect(reloaded.canSave).toBe(false);
    expect(reloaded.issue?.kind).toBe("invalid");
    await expect(brokenRuntime.update({ autoName: false })).rejects.toThrow(/Cannot update malformed/);
    expect(await readFile(settingsPath, "utf8")).toBe("{ invalid json");

    // Symlink rejection
    const realTarget = join(dir, "real-settings.json");
    const symPath = join(dir, "sym-settings.json");
    await writeFile(realTarget, JSON.stringify({ autoName: true }), "utf8");
    await symlink(realTarget, symPath);
    const symRuntime = createSwarmSettingsRuntime({ path: symPath });
    expect((await symRuntime.reload()).canSave).toBe(false);

    // Top-level unknown field preservation + frozen snapshot
    const validPath = join(dir, "valid.json");
    await writeFile(validPath, JSON.stringify({ autoName: true, unknownTopLevel: { flag: 42 } }), "utf8");
    const validRuntime = createSwarmSettingsRuntime({ path: validPath });
    await validRuntime.reload();
    const updated = await validRuntime.update({ autoName: false });
    expect(Object.isFrozen(updated.settings)).toBe(true);
    const onDisk = JSON.parse(await readFile(validPath, "utf8")) as Record<string, unknown>;
    expect(onDisk.autoName).toBe(false);
    expect(onDisk.unknownTopLevel).toEqual({ flag: 42 });
  });

  it("[FIXED -> PROVED] INV-37: settings.ts preserves nested unknown budget keys, rejects invalid nested patches, and clamps softContextPercent <= highWaterPercent", async () => {
    const dir = await makeTempDir();
    const settingsPath = join(dir, "settings.json");
    await writeFile(
      settingsPath,
      JSON.stringify({
        budget: {
          maxChildren: 4,
          standard: { maxIterations: 20, futureTierField: "preserve-me" },
          heavy: { maxCostUsd: 35, futureHeavyField: "preserve-heavy" },
        },
        leaderRecycling: {
          enabled: true,
          mode: "auto",
          softContextPercent: 60,
          softContextTokens: 80_000,
          highWaterPercent: 85,
          maxReplacements: 9,
        },
      }),
      "utf8",
    );

    const runtime = createSwarmSettingsRuntime({ path: settingsPath });
    const loaded = await runtime.reload();

    // Part A: nested unknown fields in budget.standard/heavy survive updates.
    await runtime.update({
      budget: {
        ...loaded.settings.budget,
        maxChildren: 6,
      },
    });
    const afterBudget = JSON.parse(await readFile(settingsPath, "utf8")) as {
      budget: { maxChildren: number; standard: Record<string, unknown>; heavy: Record<string, unknown> };
    };
    expect(afterBudget.budget.maxChildren).toBe(6);
    expect(afterBudget.budget.standard.futureTierField).toBe("preserve-me");
    expect(afterBudget.budget.heavy.futureHeavyField).toBe("preserve-heavy");

    // Part B: invalid nested patch throws and leaves valid on-disk maxReplacements=9 untouched.
    await expect(
      runtime.update({
        leaderRecycling: {
          ...loaded.settings.leaderRecycling,
          maxReplacements: 999,
        },
      }),
    ).rejects.toThrow(/invalid/i);
    const afterInvalidNested = JSON.parse(await readFile(settingsPath, "utf8")) as {
      leaderRecycling: { maxReplacements: number };
    };
    expect(afterInvalidNested.leaderRecycling.maxReplacements).toBe(9);

    // Part C: softContextPercent > highWaterPercent is clamped with warning.
    const inverted = normalizeSwarmSettingsDocument({
      leaderRecycling: { softContextPercent: 90, highWaterPercent: 50 },
    });
    expect(inverted?.settings.leaderRecycling.softContextPercent).toBe(50);
    expect(inverted?.settings.leaderRecycling.highWaterPercent).toBe(50);
    expect(inverted?.warnings?.some((w) => w.includes("clamping"))).toBe(true);
  });
});

describe("Domain X: Time/clock monotonicity & cross-day consistency", () => {
  it("[FIXED -> PROVED] INV-38: leader-recycling highWaterTokens arms with priority='high' and shouldAnalyzeLeaderBranch catches old_tool_output", () => {
    // Part A: highWaterTokens breached -> priority="high" AND armed=true.
    const policy = {
      softContextPercent: 50,
      softContextTokens: 100_000,
      highWaterPercent: 75,
      highWaterTokens: 40_000,
      maxReplacements: 3,
    };
    const gate = evaluateLeaderRecyclingGate(
      {
        status: "known",
        completedTurns: 10,
        contextTokens: 50_000,
        contextWindow: 200_000,
        percent: 25,
        oldToolOutputTokens: 0,
        toolResultCountOver2KB: 0,
        compactionCount: 0,
        replacementCount: 0,
      },
      policy,
    );
    expect(gate.priority).toBe("high");
    expect(gate.reason).toContain("high_water_context");
    expect(gate.armed).toBe(true);

    // Part B: shouldAnalyzeLeaderBranch is sound (returns true whenever full gate arms on old_tool_output).
    const branch: unknown[] = [
      { type: "message", message: { role: "toolResult", content: "x".repeat(160_000) } },
      ...Array.from({ length: 7 }, () => ({
        type: "message",
        message: { role: "assistant", stopReason: "stop", content: [] },
      })),
    ];
    const usage = { tokens: 30_000, contextWindow: 200_000, percent: 15 };
    const defaultPolicy = {
      softContextPercent: 50,
      softContextTokens: 100_000,
      highWaterPercent: 75,
      maxReplacements: 3,
    };
    const analyzed = analyzeSessionBranch(branch, usage);
    const fullGate = evaluateLeaderRecyclingGate({ ...analyzed, replacementCount: 0 }, defaultPolicy);
    expect(fullGate.armed).toBe(true);
    expect(fullGate.reason).toContain("old_tool_output");
    expect(shouldAnalyzeLeaderBranch(branch, usage, defaultPolicy)).toBe(true);
  });

  it("[FIXED -> PROVED] INV-39: SwarmLedger merges into existing .jsonl.gz archive without loss, auto-archives across day rollover, and routes event.ts to its own date", async () => {
    const root = await makeTempDir();
    let clockMs = new Date(2025, 0, 1, 12, 0, 0).getTime();
    const ledger = new SwarmLedger(() => clockMs);
    const settings = { ...DEFAULT_LEDGER_SETTINGS, enabled: true, retentionDays: 5 };

    // Day 1 write
    ledger.record(root, settings, {
      event: "spawn_ready",
      task_id: "day1-first",
      role: "implementer",
      model: "pi:m",
      session_id: "s1",
      ready_ms: 10,
    });
    await ledger.flush();

    // Advance 40 days and record event with explicit 2025-01-01 ts:
    // Part B: Day 1 file is automatically archived on day rollover into 20250101.jsonl.gz.
    // Part C: Explicit old ts routes to its own event date file rather than 20250215.jsonl.
    clockMs = new Date(2025, 1, 15, 12, 0, 0).getTime();
    const explicitTs = new Date(2025, 0, 1, 12, 0, 0).toISOString();
    ledger.record(root, settings, {
      event: "spawn_ready",
      task_id: "day40-with-old-ts",
      ts: explicitTs,
      role: "implementer",
      model: "pi:m",
      session_id: "s2",
      ready_ms: 10,
    });
    await ledger.flush();

    const ledgerDir = join(root, ".pi", "agent-swarm", "ledger");
    const day1File = join(ledgerDir, `${formatLedgerDate(new Date(2025, 0, 1, 12, 0, 0))}.jsonl`);
    const day40File = join(ledgerDir, `${formatLedgerDate(new Date(2025, 1, 15, 12, 0, 0))}.jsonl`);
    const gzPath = `${day1File}.gz`;

    // Day 1 original record was auto-archived to .jsonl.gz; explicit-ts record routed to day1File (not day40File).
    expect(gunzipSync(await readFile(gzPath)).toString("utf8")).toContain("day1-first");
    expect(await readFile(day1File, "utf8")).toContain("day40-with-old-ts");
    await expect(lstat(day40File)).rejects.toThrow(/ENOENT/);

    // Part A: archiving day1File again MERGES into existing .jsonl.gz preserving both records.
    expect(await ledger.archiveNow(root, settings)).toBe(1);
    const afterMerge = gunzipSync(await readFile(gzPath)).toString("utf8");
    expect(afterMerge).toContain("day1-first");
    expect(afterMerge).toContain("day40-with-old-ts");
  });

  it("[FIXED -> PROVED] INV-40: small clock rollbacks preserve rate limits and budget duration escalations, and deadlineMs<=0 times out immediately", async () => {
    // Part A: FixedWindowRateLimiter does not reset quota on small clock rollback (< windowMs).
    const limiter = new FixedWindowRateLimiter(2, 60_000, 16);
    expect(limiter.accept("peer-1", 1_000)).toBe(true);
    expect(limiter.accept("peer-1", 1_001)).toBe(true);
    expect(limiter.accept("peer-1", 1_002)).toBe(false);
    expect(limiter.accept("peer-1", 999)).toBe(false);

    // Part B: SwarmBudgetTracker elapsedMs is monotonic under clock rollback.
    let clock = 0;
    const tracker = new SwarmBudgetTracker(() => clock);
    tracker.startTask("t-time", "standard");
    const tightSettings = {
      ...DEFAULT_SWARM_BUDGET_SETTINGS,
      standard: { ...DEFAULT_SWARM_BUDGET_SETTINGS.standard, maxDurationMs: 1_000 },
    };
    clock = 1_500;
    expect(tracker.evaluate("t-time", tightSettings).status).toBe("escalate");
    clock = 500;
    expect(tracker.evaluate("t-time", tightSettings).status).toBe("escalate");

    // Part C: joinFanoutBranches(deadlineMs <= 0) times out immediately instead of disabling timeout.
    const joined = await joinFanoutBranches(
      [
        {
          branchId: "slow",
          run: async () => {
            await new Promise((r) => setTimeout(r, 25));
            return { value: "should-time-out" };
          },
        },
      ],
      { deadlineMs: 0 },
    );
    expect(joined.received).toBe(0);
    expect(joined.timedOut).toBe(1);
  });
});

describe("Domain XI: Path isolation, permissions & encoding boundaries", () => {
  it("[PROVED] INV-41: runtime-directory enforces socket path limit and 0o700/0o600 permissions, and profiles forbids cwd keys & preserves builtin default", async () => {
    const baseDir = await makeTempDir("rd-");
    const groupId = "a".repeat(32);
    const endpointId = "b".repeat(24);
    const groupDir = await ensureGroupRuntimeDirectory(groupId, { baseDirectory: baseDir });
    expect((await lstat(groupDir)).mode & 0o777).toBe(0o700);

    const ep = createEndpointPaths(groupDir, endpointId);
    expect(Buffer.byteLength(ep.socketPath)).toBeLessThanOrEqual(MAX_UNIX_SOCKET_PATH_BYTES);
    await publishManifest(ep.manifestPath, { ok: true });
    expect((await lstat(ep.manifestPath)).mode & 0o777).toBe(0o600);
    await expect(publishManifest(ep.manifestPath, { huge: "x".repeat(MAX_MANIFEST_BYTES + 10) })).rejects.toThrow(
      /too large/,
    );

    // Rejects invalid groupId / overly long base directory
    await expect(ensureGroupRuntimeDirectory("../escape", { baseDirectory: baseDir })).rejects.toThrow(/invalid/);
    await expect(
      ensureGroupRuntimeDirectory(groupId, { baseDirectory: join(baseDir, "x".repeat(80)) }),
    ).rejects.toThrow(/Unix socket path limit/);

    // Profiles forbids cwd keys, self-reference, overriding default, and symlink escape
    for (const forbidden of ["cwd", "defaultCwd", "workingDirectory", "workdir"]) {
      expect(() => validateProfileDocument({ schemaVersion: 1, id: "bad", summary: "s", [forbidden]: "/tmp" })).toThrow(
        /forbids working-directory key/,
      );
    }
    expect(() =>
      validateProfileDocument({ schemaVersion: 1, id: "pcb", summary: "s", reviewerProfile: "pcb" }),
    ).toThrow(/cannot reference itself/);

    const profilesDir = await makeTempDir("prof-");
    const outsideDir = await makeTempDir("out-");
    await writeFile(
      join(profilesDir, "default.json"),
      JSON.stringify({ schemaVersion: 1, id: "default", summary: "hijacked" }),
      "utf8",
    );
    await writeFile(
      join(outsideDir, "evil.json"),
      JSON.stringify({ schemaVersion: 1, id: "evil", summary: "escaped" }),
      "utf8",
    );
    await symlink(join(outsideDir, "evil.json"), join(profilesDir, "evil.json"));
    const catalog = loadProfileCatalog({ profilesDir });
    expect(catalog.profiles.get("default")?.summary).toBe(BUILTIN_DEFAULT_PROFILE.summary);
    expect(catalog.profiles.has("evil")).toBe(false);
    expect(catalog.warnings.some((w) => w.includes("reserved"))).toBe(true);
    expect(catalog.warnings.some((w) => w.includes("escapes"))).toBe(true);
  });

  it("[PROVED] INV-42: precheckFanoutBatch enforces all 5 concurrency laws atomically on canonical paths", () => {
    const writableProfile: ResolvedWorkerProfile = resolveWorkerProfile("default", "implementer");
    const readonlyProfile: ResolvedWorkerProfile = resolveWorkerProfile("default", "reviewer");
    const makeBranch = (id: string, overrides: Partial<FanoutBranchSpec> = {}): FanoutBranchSpec => ({
      id,
      role: "implementer",
      profile: writableProfile,
      cwd: "/tmp/proj-a",
      task: "work",
      ...overrides,
    });

    // 1. Empty batch
    expect(() => precheckFanoutBatch([], { maxChildren: 4, isolation: "none" })).toThrow(FanoutConcurrencyError);
    // 2. Exceeds maxChildren
    expect(() =>
      precheckFanoutBatch([makeBranch("a", { cwd: "/tmp/a" }), makeBranch("b", { cwd: "/tmp/b" })], {
        maxChildren: 1,
        isolation: "none",
      }),
    ).toThrow(/maxChildren=1/);
    // 3. Macro-opaque forbidden
    expect(() =>
      precheckFanoutBatch(
        [makeBranch("g", { profile: { ...writableProfile, orchestration: "macro-opaque", id: "game" } })],
        { maxChildren: 4, isolation: "none" },
      ),
    ).toThrow(/macro-opaque/);
    // 4. Singleton resource conflict
    const lockedProfile: ResolvedWorkerProfile = {
      ...writableProfile,
      id: "pcb",
      resources: [{ id: "gui:lceda", concurrency: 1 }],
    };
    expect(() =>
      precheckFanoutBatch(
        [
          makeBranch("p1", { cwd: "/tmp/a", profile: lockedProfile }),
          makeBranch("p2", { cwd: "/tmp/b", profile: lockedProfile }),
        ],
        { maxChildren: 4, isolation: "none" },
      ),
    ).toThrow(/gui:lceda/);
    // 5. Shared cwd write conflict (blocked under none, allowed under worktree or read-only)
    expect(() =>
      precheckFanoutBatch([makeBranch("w1"), makeBranch("w2")], { maxChildren: 4, isolation: "none" }),
    ).toThrow(/share cwd/);
    expect(() =>
      precheckFanoutBatch([makeBranch("w1"), makeBranch("w2")], { maxChildren: 4, isolation: "worktree" }),
    ).not.toThrow();
    expect(() =>
      precheckFanoutBatch(
        [
          makeBranch("r1", { role: "reviewer", profile: readonlyProfile }),
          makeBranch("r2", { role: "reviewer", profile: readonlyProfile }),
        ],
        { maxChildren: 4, isolation: "none" },
      ),
    ).not.toThrow();
  });

  it("[FIXED -> PROVED] INV-43: verifyHandoffEvidence blocks symlinks escaping projectRoot and precheckFanoutBatch detects symlinked shared-cwd write conflicts", async () => {
    const projectRoot = await makeTempDir("proj-");
    const outsideDir = await makeTempDir("outside-");

    // Part A: symlink inside projectRoot pointing to outside file is rejected.
    const outsideSecret = join(outsideDir, "secret.txt");
    await writeFile(outsideSecret, "outside-secret-data", "utf8");
    const hash = await computeFileSha256(outsideSecret);
    await symlink(outsideSecret, join(projectRoot, "escape-link.txt"));

    await expect(verifyHandoffEvidence(projectRoot, [{ type: "file", ref: "escape-link.txt", hash }])).rejects.toThrow(
      /escapes allowed project roots/i,
    );

    // Part B: symlinked directory collapses to the same canonical write path and triggers shared_workspace_write_conflict.
    const cwdLink = join(outsideDir, "proj-symlink");
    await symlink(projectRoot, cwdLink);
    const writableProfile = resolveWorkerProfile("default", "implementer");
    expect(() =>
      precheckFanoutBatch(
        [
          { id: "w1", role: "implementer", profile: writableProfile, cwd: projectRoot, task: "Edit 1" },
          { id: "w2", role: "implementer", profile: writableProfile, cwd: cwdLink, task: "Edit 2" },
        ],
        { maxChildren: 4, isolation: "none" },
      ),
    ).toThrow(FanoutConcurrencyError);
  });

  it("[FIXED -> PROVED] INV-44: relaySteerInput truncates multibyte UTF-8 within MAX_MESSAGE_BYTES and /reload preserves worker profile", async () => {
    const root = await makeTempDir();
    const profilesDir = join(root, "profiles");
    await mkdir(profilesDir, { recursive: true });
    await writeFile(
      join(profilesDir, "pcb.json"),
      JSON.stringify({ schemaVersion: 1, id: "pcb", summary: "PCB", reviewerProfile: "pcb_qc" }),
      "utf8",
    );
    await writeFile(
      join(profilesDir, "pcb_qc.json"),
      JSON.stringify({ schemaVersion: 1, id: "pcb_qc", summary: "PCB QC" }),
      "utf8",
    );

    const group = createGroup();
    const env = launchEnvelopeEnvironment({
      invite: formatInvite(group.secret),
      parentSessionId: "lead-parent",
      launchId: "launch-qc-1",
      kickoffCapability: "kick-qc-1",
      acceptsRequests: true,
      role: "reviewer",
      profile: "pcb_qc",
    });

    const h = createControllerHarness(root, {
      sessionId: "qc-worker-1",
      profilesDir,
      environment: env,
    });
    await h.controller.sessionStart({ reason: "startup" }, h.ctx);

    // Part A: 3-byte CJK chars truncate cleanly on code-point boundary (16383 <= 16384), no U+FFFD inflation.
    h.controller.relaySteerInput("中".repeat(6_000), h.ctx);
    await new Promise((r) => setTimeout(r, 10));
    const steerMsg = h.sentTransportMessages.find((item) => item.message.kind === "steer")?.message;
    expect(steerMsg).toBeDefined();
    if (!steerMsg) throw new Error("expected steer message");
    expect(Buffer.byteLength(steerMsg.text, "utf8")).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
    expect(steerMsg.text.includes("\uFFFD")).toBe(false);
    expect(() => validateMessage(steerMsg)).not.toThrow();

    // Part B: pcb_qc dedicated QC reviewer keeps its profile and verification CLI allowance across /reload.
    expect(h.controller.beforeToolCall(makeToolCallEvent("bash"))).toBeUndefined();
    expect(h.controller.beforeToolCall(makeToolCallEvent("edit"))?.block).toBe(true);

    await h.controller.sessionShutdown({ reason: "reload" }, h.ctx);
    await h.controller.sessionStart({ reason: "reload" }, h.ctx);
    expect(h.controller.beforeToolCall(makeToolCallEvent("bash"))).toBeUndefined();
    expect(h.controller.beforeToolCall(makeToolCallEvent("edit"))?.block).toBe(true);
  });
});
