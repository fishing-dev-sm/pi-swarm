import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EXTERNAL_RUNTIME_EVENT, type ExternalRuntimeEventPayload } from "../src/external-runtime.js";
import { evaluateLeaderRecyclingGate, type LeaderRecyclingSnapshot } from "../src/leader-recycling.js";
import { ledgerFilePathForDate } from "../src/ledger.js";
import type { SwarmMessage, SwarmPeerDescription } from "../src/protocol.js";
import { createInMemorySwarmSettingsRuntime } from "../src/settings.js";
import { SwarmController, type SwarmControllerDependencies, type SwarmTransportPort } from "../src/swarm-controller.js";
import type { SwarmTransportOptions } from "../src/transport.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

interface MockEventBus {
  on(channel: string, handler: (payload: unknown) => void): () => void;
  emit(channel: string, payload: unknown): void;
}

function createEventBus(): MockEventBus {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  return {
    on(channel, handler) {
      const set = listeners.get(channel) ?? new Set();
      set.add(handler);
      listeners.set(channel, set);
      return () => set.delete(handler);
    },
    emit(channel, payload) {
      for (const handler of [...(listeners.get(channel) ?? [])]) {
        handler(payload);
      }
    },
  };
}

function createHarness(options: {
  cwd: string;
  sessionId?: string;
  sessionFile?: string;
  settingsPatch?: Parameters<typeof createInMemorySwarmSettingsRuntime>[0];
  model?: { provider: string; id: string; baseUrl?: string; promptCache?: { short?: number; long?: number } };
  allModels?: Array<{ provider: string; id: string; contextWindow?: number }>;
}) {
  const bus = createEventBus();
  const sentMessages: Array<{ message: { customType: string; content: string }; opts: { triggerTurn?: boolean } }> = [];
  const sentUserMessages: string[] = [];
  const notifications: Array<{ message: string; level: string }> = [];
  const emittedExternal: ExternalRuntimeEventPayload[] = [];
  bus.on(EXTERNAL_RUNTIME_EVENT, (raw) => {
    emittedExternal.push(raw as ExternalRuntimeEventPayload);
  });

  let currentClock = Date.UTC(2026, 11, 4, 14, 0, 0);
  let sessionName = "LEAD-TEST";
  let activeTools = ["session_spawn", "session_bus"];
  let incomingMessageHandler: ((msg: SwarmMessage, signal: AbortSignal) => void | Promise<void>) | undefined;

  const sessionId = options.sessionId ?? "lead-session-001";
  const sessionFile = options.sessionFile ?? join(options.cwd, "lead-session-001.jsonl");

  const pi = {
    events: bus,
    sendMessage: vi.fn((message, opts) => {
      sentMessages.push({ message, opts });
    }),
    sendUserMessage: vi.fn((text: string) => {
      sentUserMessages.push(text);
    }),
    getSessionName: () => sessionName,
    setSessionName: (name: string) => {
      sessionName = name;
    },
    getActiveTools: () => [...activeTools],
    setActiveTools: (tools: string[]) => {
      activeTools = [...tools];
    },
    getThinkingLevel: () => "medium",
    setThinkingLevel: vi.fn(),
    setModel: vi.fn(async () => true),
  } as unknown as ExtensionAPI;

  const sessionManager = {
    getSessionId: () => sessionId,
    getSessionFile: () => sessionFile,
    getSessionName: () => sessionName,
    getBranch: () => [],
    appendCustomMessageEntry: vi.fn(),
  };

  const ctx = {
    cwd: options.cwd,
    mode: "tui",
    hasUI: true,
    model: options.model ?? {
      provider: "kimi-coding-2nd",
      id: "k3",
      baseUrl: "https://api.kimi.com/coding",
      promptCache: { short: 300 },
    },
    modelRegistry: {
      getAll: () =>
        options.allModels ?? [
          { provider: "kimi-coding", id: "k3.1-pro", contextWindow: 1_048_576 },
          { provider: "deepseek", id: "deepseek-v4-pro", contextWindow: 131_072 },
        ],
      find: (provider: string, id: string) =>
        (options.allModels ?? []).find((m) => m.provider === provider && m.id === id),
    },
    sessionManager,
    getContextUsage: () => ({ tokens: 20_000, contextWindow: 1_048_576, percent: 1.9 }),
    ui: {
      notify: (message: string, level: string) => notifications.push({ message, level }),
      setStatus: vi.fn(),
      getEditorText: () => "",
      setEditorText: vi.fn(),
    },
  } as unknown as ExtensionContext;

  const peerDesc: SwarmPeerDescription = {
    protocolVersion: 3,
    endpointId: "ep-lead-001",
    sessionId,
    name: sessionName,
    cwd: options.cwd,
    acceptsRequests: true,
    pid: process.pid,
  };

  const runtimeGroupDir = join(options.cwd, ".runtime-group");
  const transport: SwarmTransportPort = {
    start: vi.fn(async () => {
      await mkdir(runtimeGroupDir, { recursive: true });
    }),
    stop: vi.fn(async () => undefined),
    listPeers: vi.fn(async () => [peerDesc]),
    send: vi.fn(async () => ({ accepted: true, duplicate: false, sessionId: "worker-1", messageId: "ack-1" })),
    setAcceptsRequests: vi.fn(),
    setColor: vi.fn(),
    setName: vi.fn(),
    peerDescription: peerDesc,
    endpointManifest: {
      directory: runtimeGroupDir,
      socketPath: join(runtimeGroupDir, "lead.sock"),
      manifestPath: join(runtimeGroupDir, "lead.json"),
    },
  };

  let idSeq = 0;
  const deps: SwarmControllerDependencies = {
    createTransport: (transportOptions: SwarmTransportOptions) => {
      incomingMessageHandler = transportOptions.onMessage;
      return transport;
    },
    createExternal: vi.fn() as unknown as SwarmControllerDependencies["createExternal"],
    resolveInvocation: vi.fn() as unknown as SwarmControllerDependencies["resolveInvocation"],
    createLauncher: vi.fn() as unknown as SwarmControllerDependencies["createLauncher"],
    realpath: async (v) => v,
    isDirectory: async () => true,
    isFile: async () => true,
    now: () => currentClock,
    randomId: (prefix) => `${prefix}_${++idSeq}`,
    sleep: async () => undefined,
    launchTimeoutMs: 5_000,
    environment: {},
    runtimeBaseDirectory: join(options.cwd, ".runtime-base"),
  };

  const settings = createInMemorySwarmSettingsRuntime(options.settingsPatch);
  const controller = new SwarmController(pi, deps, settings);

  return {
    bus,
    pi,
    ctx,
    controller,
    sentMessages,
    sentUserMessages,
    notifications,
    emittedExternal,
    advanceClock(ms: number) {
      currentClock += ms;
    },
    async deliverInbound(msg: SwarmMessage) {
      if (!incomingMessageHandler) throw new Error("Transport not started");
      await incomingMessageHandler(msg, new AbortController().signal);
    },
    registerChild(
      childSessionId: string,
      meta: { taskId: string; role: "implementer" | "researcher" | "reviewer"; model: string; profile?: string },
    ) {
      const records = (
        controller as unknown as {
          childRecords: Map<
            string,
            {
              taskId: string;
              role: "implementer" | "researcher" | "reviewer";
              profile: string;
              engine: "pi" | "agy";
              model: string;
              startedAt: number;
              cwd: string;
            }
          >;
        }
      ).childRecords;
      records.set(childSessionId, {
        taskId: meta.taskId,
        role: meta.role,
        profile: meta.profile ?? "default",
        engine: meta.model.startsWith("agy:") ? "agy" : "pi",
        model: meta.model,
        startedAt: currentClock - 1_000,
        cwd: options.cwd,
      });
    },
    addPendingKickoff(messageId: string) {
      (controller as unknown as { pendingKickoffIds: Set<string> }).pendingKickoffIds.add(messageId);
    },
  };
}

describe("M0–M3 E2E: Single-Brain Routing, Dual-Engine Leader Auto-Handoff, Cache Warming, and Reviewer Governance", () => {
  it("M0: routes worker replies strictly to active /agy on direct queue without waking native Pi model, and restores native routing after /agy off", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-swarm-m0-"));
    tempDirs.push(dir);
    const h = createHarness({ cwd: dir });
    await h.controller.sessionStart({ reason: "startup" }, h.ctx);
    await h.controller.startNewGroup(h.ctx, true);

    // 1. Activate /agy on direct mode via extension-neutral event.
    h.bus.emit(EXTERNAL_RUNTIME_EVENT, {
      type: "direct_state",
      runtimeId: "agy",
      sessionId: "lead-session-001",
      active: true,
      model: "gemini-4-neon-high",
      thoughtLevel: "high",
      mode: "accept-edits",
      busy: false,
    });

    h.addPendingKickoff("kick-1");
    h.registerChild("worker-impl-1", {
      taskId: "task-m0",
      role: "implementer",
      model: "pi:kimi-coding/k3.1-pro",
    });

    await h.deliverInbound({
      id: "reply-1",
      fromSessionId: "worker-impl-1",
      fromName: "worker-impl-1",
      fromCwd: dir,
      toSessionId: "lead-session-001",
      mode: "reply",
      replyTo: "kick-1",
      text: "Implemented bridge cleanly.",
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });

    // Native model MUST NOT be triggered.
    expect(h.sentMessages).toHaveLength(1);
    expect(h.sentMessages[0]?.opts.triggerTurn).toBe(false);

    // External direct runtime MUST receive direct_deliver.
    const delivered = h.emittedExternal.filter((e) => e.type === "direct_deliver");
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({
      type: "direct_deliver",
      runtimeId: "agy",
      sessionId: "lead-session-001",
      source: "swarm_message",
      messageId: "reply-1",
    });

    // 2. Disable /agy off -> next worker reply wakes native model normally.
    h.bus.emit(EXTERNAL_RUNTIME_EVENT, {
      type: "direct_state",
      runtimeId: "agy",
      sessionId: "lead-session-001",
      active: false,
    });
    h.addPendingKickoff("kick-2");
    await h.deliverInbound({
      id: "reply-2",
      fromSessionId: "worker-impl-1",
      fromName: "worker-impl-1",
      fromCwd: dir,
      toSessionId: "lead-session-001",
      mode: "reply",
      replyTo: "kick-2",
      text: "Second update after /agy off.",
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });

    expect(h.sentMessages).toHaveLength(2);
    expect(h.sentMessages[1]?.opts.triggerTurn).toBe(true);
    expect(h.emittedExternal.filter((e) => e.type === "direct_deliver")).toHaveLength(1);
  });

  it("M1 + M2(agy telemetry): highWaterTokens triggers on 1M window, agy usage_update drives auto leader handoff, logs cache telemetry to ledger, and restores agy on successor", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-swarm-m1-"));
    tempDirs.push(dir);
    await writeFile(join(dir, "lead-session-001.jsonl"), '{"type":"session"}\n', "utf8");

    // Verify 1M window highWaterTokens bypasses cooldown even at 20% context window.
    const snapshot1M: LeaderRecyclingSnapshot = {
      status: "known",
      completedTurns: 2,
      contextTokens: 210_000,
      contextWindow: 1_048_576,
      percent: (210_000 / 1_048_576) * 100,
      oldToolOutputTokens: 0,
      toolResultCountOver2KB: 0,
      compactionCount: 0,
      replacementCount: 1,
    };
    const gate = evaluateLeaderRecyclingGate(
      snapshot1M,
      {
        softContextPercent: 50,
        softContextTokens: 120_000,
        highWaterPercent: 75,
        highWaterTokens: 200_000,
        maxReplacements: 5,
      },
      { turnsSinceReplacement: 1, tokensSinceReplacement: 5_000 },
    );
    expect(gate.armed).toBe(true);
    expect(gate.priority).toBe("high");
    expect(gate.reason).toContain("high_water_context");

    // End-to-end agy leader auto handoff + ledger cache telemetry + successor direct_restore.
    const h = createHarness({
      cwd: dir,
      settingsPatch: {
        leaderRecycling: {
          enabled: true,
          mode: "auto",
          softContextPercent: 50,
          softContextTokens: 120_000,
          highWaterPercent: 75,
          highWaterTokens: 200_000,
          maxReplacements: 5,
        },
        ledger: { enabled: true, retentionDays: 30 },
      },
    });
    await h.controller.sessionStart({ reason: "startup" }, h.ctx);
    await h.controller.activateLeaderForUser(h.ctx, "Test M1 agy leader recycling");
    h.bus.emit(EXTERNAL_RUNTIME_EVENT, {
      type: "direct_state",
      runtimeId: "agy",
      sessionId: "lead-session-001",
      active: true,
      model: "gemini-4-neon-high",
      thoughtLevel: "high",
      mode: "accept-edits",
      busy: false,
    });

    // Simulate agy turn settling above 120k softContextTokens with cache telemetry.
    h.bus.emit(EXTERNAL_RUNTIME_EVENT, {
      type: "context_usage",
      runtimeId: "agy",
      sessionId: "lead-session-001",
      tokens: 135_000,
      contextWindow: 1_048_576,
      completedTurns: 9,
      compactionCount: 0,
      idleMs: 42_000,
      model: "gemini-4-neon-high",
      usage: {
        inputTokens: 135_000,
        outputTokens: 900,
        cachedReadTokens: 112_000,
        cachedWriteTokens: 4_500,
        totalTokens: 135_900,
      },
      settled: true,
      aborted: false,
    });

    // Wait for async advisory dispatch timer (0ms).
    await new Promise((r) => setTimeout(r, 40));
    await h.controller.flushLedger();

    // Verify M2 agy cache telemetry landed in project ledger.
    const ledgerPath = ledgerFilePathForDate(dir, new Date(Date.UTC(2026, 11, 4, 14, 0, 0)));
    const ledgerLines = (await readFile(ledgerPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const agyTelemetry = ledgerLines.find((e) => e.event === "run_completed" && e.engine === "agy");
    expect(agyTelemetry).toBeDefined();
    expect(agyTelemetry.idle_ms).toBe(42_000);
    expect(agyTelemetry.usage?.cachedReadTokens).toBe(112_000);
    expect(agyTelemetry.usage?.cachedWriteTokens).toBe(4_500);

    // Verify auto advisory was delivered to agy (asking for swarm_leader_handoff), NOT native Pi.
    const advisoryDeliveries = h.emittedExternal.filter(
      (e) => e.type === "direct_deliver" && e.source === "leader_advisory",
    );
    expect(advisoryDeliveries).toHaveLength(1);
    expect((advisoryDeliveries[0] as { prompt: string }).prompt).toContain("swarm_leader_handoff");
    expect(h.sentMessages.some((m) => m.opts.triggerTurn === true)).toBe(false);

    // Simulate agy calling swarm_leader_handoff -> publish -> settled -> apply -> direct_restore.
    const published = await h.controller.publishLeaderHandoff(h.ctx, {
      originalObjective: "Complete CVS2 bridge integration",
      currentState: "Static blueprint verified",
      completedWork: "Analyzed PVR registers",
      remainingWork: "Implement bridge and verify PNG",
      modifiedFiles: "src/bridge.c",
      verification: "build ok",
      decisions: "Use isolated harness",
      blocker: "None",
      nextAction: "Compile cvs2_pvr_bridge.c and capture frame 1",
      artifacts: [],
    });
    expect(published.generation).toBe(1);

    // Trigger settled from agy -> dispatches `/swarm handoff --apply <token>`.
    h.bus.emit(EXTERNAL_RUNTIME_EVENT, {
      type: "context_usage",
      runtimeId: "agy",
      sessionId: "lead-session-001",
      tokens: 136_000,
      contextWindow: 1_048_576,
      completedTurns: 10,
      settled: true,
      aborted: false,
    });
    await new Promise((r) => setTimeout(r, 40));

    const applyCmd = h.sentUserMessages.find((cmd) => cmd.startsWith("/swarm handoff --apply "));
    expect(applyCmd).toBeDefined();
    if (!applyCmd) throw new Error("Expected apply command");
    const applyArgs = applyCmd.slice("/swarm handoff".length);

    // Auto-reply ready to direct_restore on the bus.
    const restoreRequests: Record<string, unknown>[] = [];
    h.bus.on(EXTERNAL_RUNTIME_EVENT, (raw) => {
      const msg = raw as Record<string, unknown>;
      if (msg.type === "direct_restore") {
        restoreRequests.push(msg);
        h.bus.emit(EXTERNAL_RUNTIME_EVENT, {
          type: "ready",
          requestId: msg.requestId,
          runtimeId: "agy",
          sessionId: msg.sessionId,
          ok: true,
          actualModel: "gemini-4-neon-high",
        });
      }
    });

    // Execute --apply with a realistic successor SwarmController instance sharing pi.events
    // (mirrors Pi rebuilding extensions on ctx.newSession after shutting down the predecessor).
    const successor = createHarness({
      cwd: dir,
      sessionId: "lead-session-002",
      sessionFile: join(dir, "lead-session-002.jsonl"),
      settingsPatch: {
        leaderRecycling: {
          enabled: true,
          mode: "auto",
          softContextPercent: 50,
          softContextTokens: 120_000,
          highWaterPercent: 75,
          highWaterTokens: 200_000,
          maxReplacements: 5,
        },
      },
    });
    // Share the same event bus between predecessor, successor, and simulated pi-agy-acp.
    (successor.pi as unknown as { events: MockEventBus }).events = h.bus;
    const successorCtx = {
      ...successor.ctx,
      sendUserMessage: vi.fn(async () => undefined),
    } as unknown as ExtensionContext;

    const cmdCtx = {
      ...h.ctx,
      waitForIdle: async () => undefined,
      newSession: async (opts: {
        parentSession?: string;
        setup?: (sm: unknown) => Promise<void>;
        withSession?: (replacedCtx: ExtensionContext) => Promise<void>;
      }) => {
        await opts.setup?.(successor.ctx.sessionManager);
        await h.controller.sessionShutdown({ reason: "new" }, h.ctx);
        await successor.controller.sessionStart(
          { reason: "new", previousSessionFile: join(dir, "lead-session-001.jsonl") },
          successorCtx,
        );
        await opts.withSession?.(successorCtx);
        return { cancelled: false };
      },
    } as unknown as ExtensionCommandContext;

    await h.controller.leaderRuntime.handoffCommand(applyArgs, cmdCtx);

    expect(restoreRequests).toHaveLength(1);
    expect(restoreRequests[0]).toMatchObject({
      type: "direct_restore",
      runtimeId: "agy",
      sessionId: "lead-session-002",
      model: "gemini-4-neon-high",
      thoughtLevel: "high",
      mode: "accept-edits",
    });
    expect(String(restoreRequests[0]?.handoffPrompt)).toContain("Compile cvs2_pvr_bridge.c and capture frame 1");
  });

  it("M2: tiered native cache warming extends Kimi/Claude while waiting for workers, caps at 30min/maxRefreshes, and skips local/DeepSeek/agy-direct", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-swarm-m2-"));
    tempDirs.push(dir);
    const h = createHarness({
      cwd: dir,
      settingsPatch: {
        cacheWarming: {
          enabled: true,
          maxWaitDurationMs: 30 * 60_000,
          maxRefreshesPerWait: 3,
        },
      },
    });
    await h.controller.sessionStart({ reason: "startup" }, h.ctx);
    await h.controller.activateLeaderForUser(h.ctx, "Test M2 cache warming");

    const decisionEvent = {
      type: "cache_warming_decision" as const,
      warmCost: 0.01,
      missCost: 0.2,
      continuationProbability: 0.15,
      action: "stop" as const,
    };

    // 1. No in-flight workers -> preserves Pi default ("stop").
    expect(h.controller.decideCacheWarming(decisionEvent, h.ctx)).toEqual({ action: "stop" });

    // 2. Active in-flight worker on Kimi 5-min short cache -> overrides to "warm".
    h.addPendingKickoff("kick-w1");
    expect(h.controller.decideCacheWarming(decisionEvent, h.ctx)).toEqual({ action: "warm" });
    h.advanceClock(4 * 60_000);
    expect(h.controller.decideCacheWarming(decisionEvent, h.ctx)).toEqual({ action: "warm" });
    h.advanceClock(4 * 60_000);
    expect(h.controller.decideCacheWarming(decisionEvent, h.ctx)).toEqual({ action: "warm" });
    // 4th refresh exceeds maxRefreshesPerWait=3 -> hard "stop".
    h.advanceClock(4 * 60_000);
    expect(h.controller.decideCacheWarming(decisionEvent, h.ctx)).toEqual({ action: "stop" });

    // Reset via new turn, then test 30-minute duration cap.
    await h.controller.agentStarted(h.ctx);
    expect(h.controller.decideCacheWarming(decisionEvent, h.ctx)).toEqual({ action: "warm" });
    h.advanceClock(31 * 60_000);
    expect(h.controller.decideCacheWarming(decisionEvent, h.ctx)).toEqual({ action: "stop" });

    // 3. Local model (qwen-local on RFC1918 LAN) -> always "stop" (infinite KV cache).
    await h.controller.agentStarted(h.ctx);
    const localCtx = {
      ...h.ctx,
      model: { provider: "qwen-local", id: "qwen3.8-flash-next-iq3_s", baseUrl: "http://192.168.2.161:8080/v1" },
    } as unknown as ExtensionContext;
    expect(h.controller.decideCacheWarming({ ...decisionEvent, action: "warm" }, localCtx)).toEqual({ action: "stop" });

    // 4. DeepSeek cloud model -> always "stop" (12h+ retention).
    const dsCtx = {
      ...h.ctx,
      model: { provider: "deepseek", id: "deepseek-v4-pro", baseUrl: "https://api.deepseek.com" },
    } as unknown as ExtensionContext;
    expect(h.controller.decideCacheWarming({ ...decisionEvent, action: "warm" }, dsCtx)).toEqual({ action: "stop" });

    // 5. /agy on active -> always "stop" (don't warm idle underlying native model).
    h.bus.emit(EXTERNAL_RUNTIME_EVENT, {
      type: "direct_state",
      runtimeId: "agy",
      sessionId: "lead-session-001",
      active: true,
      model: "gemini-4-neon-high",
    });
    expect(h.controller.decideCacheWarming({ ...decisionEvent, action: "warm" }, h.ctx)).toEqual({ action: "stop" });
  });

  it("M3: suggests cross-family reviewer on implementer reply, ignores researcher, never blocks leader_handoff under required policy, and opens circuit on 2 consecutive reviewer fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-swarm-m3-"));
    tempDirs.push(dir);
    await writeFile(join(dir, "lead-session-001.jsonl"), '{"type":"session"}\n', "utf8");
    await mkdir(join(dir, ".pi", "agent-swarm"), { recursive: true });
    await writeFile(
      join(dir, ".pi", "agent-swarm", "org.json"),
      JSON.stringify({
        schemaVersion: 1,
        version: "v1-cvs2",
        strictTaskId: false,
        reviewPolicy: "required",
        roles: {
          lead: { role: "lead", profile: "default" },
          implementer: { role: "implementer", profile: "default" },
          researcher: { role: "researcher", profile: "default" },
          reviewer: { role: "reviewer", profile: "default" },
        },
        edges: [],
      }),
      "utf8",
    );

    const h = createHarness({
      cwd: dir,
      settingsPatch: {
        leaderRecycling: {
          enabled: true,
          mode: "ask",
          softContextPercent: 50,
          softContextTokens: 120_000,
          highWaterPercent: 75,
          maxReplacements: 5,
        },
        reviewPolicy: "suggest",
        ledger: { enabled: true, retentionDays: 30 },
      },
      allModels: [
        { provider: "kimi-coding", id: "k3.1-pro", contextWindow: 1_048_576 },
        { provider: "deepseek", id: "deepseek-v4-pro", contextWindow: 131_072 },
      ],
    });
    await h.controller.sessionStart({ reason: "startup" }, h.ctx);
    await h.controller.startNewGroup(h.ctx, true);

    // Expose agy models to catalog too.
    h.controller.setExternalRuntimeSnapshot({
      runtimeId: "agy",
      available: true,
      models: [{ modelId: "gemini-4-neon-high", label: "Gemini 4 Neon" }],
      updatedAt: Date.now(),
    });

    // 1. Researcher reply MUST NOT trigger review reminder.
    h.registerChild("worker-res-1", {
      taskId: "task-research",
      role: "researcher",
      model: "pi:deepseek/deepseek-v4-pro",
    });
    h.addPendingKickoff("kick-res");
    await h.deliverInbound({
      id: "reply-res",
      fromSessionId: "worker-res-1",
      fromName: "researcher-1",
      fromCwd: dir,
      toSessionId: "lead-session-001",
      mode: "reply",
      replyTo: "kick-res",
      text: "Found all register offsets.",
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });
    expect(h.sentMessages[0]?.message.content).not.toContain("[Swarm Governance");

    // 2. Implementer (kimi) reply triggers review-required reminder recommending non-kimi cross-family models.
    h.registerChild("worker-impl-1", {
      taskId: "task-pvr",
      role: "implementer",
      model: "pi:kimi-coding/k3.1-pro",
    });
    h.addPendingKickoff("kick-impl");
    await h.deliverInbound({
      id: "reply-impl",
      fromSessionId: "worker-impl-1",
      fromName: "impl-pvr",
      fromCwd: dir,
      toSessionId: "lead-session-001",
      mode: "reply",
      replyTo: "kick-impl",
      text: "Implemented PVR bridge.",
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });
    const implMsg = h.sentMessages[1]?.message.content ?? "";
    expect(implMsg).toContain("[Swarm Governance — Review Required]");
    expect(implMsg).toContain("pi:deepseek/deepseek-v4-pro");
    expect(implMsg).toContain("agy:gemini-4-neon-high");
    expect(implMsg).not.toContain("Recommended cross-family reviewer model(s): pi:kimi");

    // 3. leader_handoff MUST NEVER be blocked by required reviewPolicy, and must carry [Pending Independent Review].
    const handoff = await h.controller.publishLeaderHandoff(h.ctx, {
      originalObjective: "PVR bridge",
      currentState: "Impl done",
      completedWork: "Bridge code written",
      remainingWork: "Run final frame comparison",
      modifiedFiles: "src/pvr.c",
      verification: "build green",
      decisions: "keep isolated",
      blocker: "none",
      nextAction: "Spawn reviewer",
      artifacts: [],
    });
    const handoffMarkdown = await readFile(handoff.handoffPath, "utf8");
    expect(handoffMarkdown).toContain("[Pending Independent Review]");
    expect(handoffMarkdown).toContain('task "task-pvr"');

    // Reset staged handoff for continuing reviewer circuit test on fresh session.
    h.controller.leaderRuntime.reset(h.ctx);

    // 4. Reviewer returns 2 consecutive fail verdicts -> 2nd triggers circuit escalation & ledger run_escalated.
    h.registerChild("worker-rev-1", {
      taskId: "task-pvr",
      role: "reviewer",
      model: "agy:gemini-4-neon-high",
    });
    const failJson = (reason: string) =>
      JSON.stringify({
        verdict: "fail",
        score: 0.3,
        blocking_issues: [reason],
        non_blocking_issues: [],
        evidence_checked: ["src/pvr.c"],
        recommended_next_step: "revise",
      });

    h.addPendingKickoff("kick-rev-1");
    await h.deliverInbound({
      id: "reply-rev-1",
      fromSessionId: "worker-rev-1",
      fromName: "reviewer-1",
      fromCwd: dir,
      toSessionId: "lead-session-001",
      mode: "reply",
      replyTo: "kick-rev-1",
      text: failJson("Missing palette endianness swap"),
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });
    expect(h.sentMessages.at(-1)?.message.content).not.toContain("[Swarm Escalation");

    h.addPendingKickoff("kick-rev-2");
    await h.deliverInbound({
      id: "reply-rev-2",
      fromSessionId: "worker-rev-1",
      fromName: "reviewer-1",
      fromCwd: dir,
      toSessionId: "lead-session-001",
      mode: "reply",
      replyTo: "kick-rev-2",
      text: failJson("Still wrong palette offset"),
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });
    expect(h.sentMessages.at(-1)?.message.content).toContain("[Swarm Escalation — Reviewer Circuit Open]");
    expect(h.sentMessages.at(-1)?.message.content).toContain("Still wrong palette offset");

    await h.controller.flushLedger();
    const ledgerPath = ledgerFilePathForDate(dir, new Date(Date.UTC(2026, 11, 4, 14, 0, 0)));
    const entries = (await readFile(ledgerPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(entries.some((e) => e.event === "run_escalated" && e.reason === "reviewer_consecutive_failures")).toBe(true);
  });
});
