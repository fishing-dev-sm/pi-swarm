import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EXTERNAL_RUNTIME_EVENT, type ExternalRuntimeEventPayload } from "../src/external-runtime.js";
import { launchEnvelopeEnvironment } from "../src/launch-envelope.js";
import { createGroup, formatInvite, type SwarmMessage, type SwarmPeerDescription } from "../src/protocol.js";
import { formatReviewerTaskEnvelope } from "../src/reviewer.js";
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

function createEventBus() {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  return {
    on(channel: string, handler: (payload: unknown) => void) {
      const set = listeners.get(channel) ?? new Set();
      set.add(handler);
      listeners.set(channel, set);
      return () => set.delete(handler);
    },
    emit(channel: string, payload: unknown) {
      for (const handler of [...(listeners.get(channel) ?? [])]) {
        handler(payload);
      }
    },
  };
}

function createHarness(options: {
  cwd: string;
  sessionId: string;
  environment?: NodeJS.ProcessEnv;
  livePeers?: SwarmPeerDescription[];
}) {
  const bus = createEventBus();
  const sentMessages: Array<{ message: { customType: string; content: string }; opts: { triggerTurn?: boolean } }> = [];
  const emittedExternal: ExternalRuntimeEventPayload[] = [];
  const outboundSwarmMessages: Array<{ targetSessionId: string; message: SwarmMessage }> = [];

  bus.on(EXTERNAL_RUNTIME_EVENT, (raw) => {
    emittedExternal.push(raw as ExternalRuntimeEventPayload);
  });

  const currentClock = Date.UTC(2026, 11, 7, 15, 0, 0);
  let sessionName = options.sessionId;
  let activeTools = ["session_spawn", "session_bus"];
  let incomingMessageHandler: ((msg: SwarmMessage, signal: AbortSignal) => void | Promise<void>) | undefined;
  const peers: SwarmPeerDescription[] = options.livePeers ?? [];

  const pi = {
    events: bus,
    sendMessage: vi.fn((message, opts) => {
      sentMessages.push({ message, opts });
    }),
    sendUserMessage: vi.fn(),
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
    getSessionId: () => options.sessionId,
    getSessionFile: () => join(options.cwd, `${options.sessionId}.jsonl`),
    getSessionName: () => sessionName,
    getBranch: () => [],
    appendCustomMessageEntry: vi.fn(),
  };

  const ctx = {
    cwd: options.cwd,
    mode: "tui",
    hasUI: true,
    model: {
      provider: "qwen-local",
      id: "qwen3.8-flash",
    },
    modelRegistry: {
      getAll: () => [{ provider: "qwen-local", id: "qwen3.8-flash", contextWindow: 131_072 }],
      find: () => ({ provider: "qwen-local", id: "qwen3.8-flash", contextWindow: 131_072 }),
    },
    sessionManager,
    getContextUsage: () => ({ tokens: 1_319, contextWindow: 1_048_576, percent: 0.13 }),
    ui: {
      notify: vi.fn(),
      setStatus: vi.fn(),
      getEditorText: () => "",
      setEditorText: vi.fn(),
    },
  } as unknown as ExtensionContext;

  const runtimeGroupDir = join(options.cwd, ".runtime-group");
  const peerDesc: SwarmPeerDescription = {
    protocolVersion: 3,
    endpointId: `ep-${options.sessionId}`,
    sessionId: options.sessionId,
    name: sessionName,
    cwd: options.cwd,
    acceptsRequests: false,
    pid: process.pid,
  };

  const transport: SwarmTransportPort = {
    start: vi.fn(async () => {
      await mkdir(runtimeGroupDir, { recursive: true });
    }),
    stop: vi.fn(async () => undefined),
    listPeers: vi.fn(async () => [peerDesc, ...peers]),
    send: vi.fn(async (targetSessionId: string, message: SwarmMessage) => {
      outboundSwarmMessages.push({ targetSessionId, message });
      return { accepted: true, duplicate: false, sessionId: targetSessionId, messageId: message.id };
    }),
    setAcceptsRequests: vi.fn(),
    setColor: vi.fn(),
    setName: vi.fn(),
    peerDescription: peerDesc,
    endpointManifest: {
      directory: runtimeGroupDir,
      socketPath: join(runtimeGroupDir, `${options.sessionId}.sock`),
      manifestPath: join(runtimeGroupDir, `${options.sessionId}.json`),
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
    environment: options.environment ?? {},
    runtimeBaseDirectory: join(options.cwd, ".runtime-base"),
  };

  const settings = createInMemorySwarmSettingsRuntime();
  const controller = new SwarmController(pi, deps, settings);

  return {
    bus,
    pi,
    ctx,
    controller,
    runtimeGroupDir,
    sentMessages,
    emittedExternal,
    outboundSwarmMessages,
    async deliverInbound(msg: SwarmMessage) {
      if (!incomingMessageHandler) throw new Error("Transport not started");
      await incomingMessageHandler(msg, new AbortController().signal);
    },
  };
}

describe("agy reviewer permission-denied interruption and missing-verdict anti-deadlock E2E", () => {
  it("surfaces WORKER_TURN_INTERRUPTED, real agy model ref, and ledger run_failed when reviewer turn is cut short by permission_denied", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-swarm-rev-interrupt-"));
    tempDirs.push(cwd);

    const group = createGroup();
    const invite = formatInvite(group.secret);
    const launchEnv = launchEnvelopeEnvironment({
      launchId: "launch_rev_1",
      kickoffCapability: "cap_rev_1",
      invite,
      parentSessionId: "lead-session-1",
      role: "reviewer",
      profile: "default",
      runtime: "agy",
      runtimeModel: "claude-opus-5-5-high",
      childName: "opus-rev3-reviewer",
      acceptsRequests: false,
      contextRecycling: {
        lineageId: "lineage_rev_1",
        generation: 1,
        replacementCount: 0,
        policy: {
          taskProfile: "short",
          maxContextPercent: 50,
          maxReplacements: 3,
        },
      },
    });

    const harness = createHarness({
      cwd,
      sessionId: "reviewer-session-1",
      environment: launchEnv,
    });

    // Mock pi-agy-acp: responds ready on configure, and simulates permission_denied interruption on run_turn.
    harness.bus.on(EXTERNAL_RUNTIME_EVENT, (raw) => {
      const payload = raw as ExternalRuntimeEventPayload;
      if (payload.type === "configure") {
        harness.bus.emit(EXTERNAL_RUNTIME_EVENT, {
          type: "ready",
          requestId: payload.requestId,
          runtimeId: "agy",
          sessionId: payload.sessionId,
          ok: true,
          actualModel: "claude-opus-5-5-high",
        });
      } else if (payload.type === "run_turn") {
        harness.bus.emit(EXTERNAL_RUNTIME_EVENT, {
          type: "turn_completed",
          requestId: payload.requestId,
          runtimeId: "agy",
          sessionId: payload.sessionId,
          ok: false,
          text: "我会以只读方式开展独立终审，先读取必读文件。",
          stopReason: "permission_denied",
          error: "Turn interrupted by read-only permission gate (denied: 运行命令：python3 -c '1').",
          usage: { inputTokens: 12_717, outputTokens: 503, totalTokens: 21_908 },
        });
      }
    });

    await harness.controller.sessionStart({ reason: "startup" }, harness.ctx);
    await writeFile(
      join(harness.runtimeGroupDir, "lead.json"),
      JSON.stringify({ sessionId: "lead-session-1", name: "lead", at: Date.now() }),
      "utf8",
    );

    const now = Date.now();
    await harness.deliverInbound({
      id: "kickoff_1",
      fromSessionId: "lead-session-1",
      fromName: "lead",
      fromCwd: cwd,
      toSessionId: "reviewer-session-1",
      mode: "kickoff",
      launchId: "launch_rev_1",
      text: formatReviewerTaskEnvelope("Review Rev 3.0 deliverables"),
      issuedAt: now,
      expiresAt: now + 60_000,
    });

    await vi.waitFor(() => {
      expect(harness.outboundSwarmMessages.length).toBeGreaterThanOrEqual(1);
    });
    await harness.controller.flushLedger();

    const reply = harness.outboundSwarmMessages[0]?.message;
    expect(reply).toBeDefined();
    expect(reply?.mode).toBe("reply");
    expect(reply?.toSessionId).toBe("lead-session-1");
    expect(reply?.text).toContain("[SWARM_SIGNAL:WORKER_TURN_INTERRUPTED stopReason=permission_denied]");
    expect(reply?.text).toContain("model agy:claude-opus-5-5-high");
    expect(reply?.text).not.toContain("model qwen-local/qwen3.8-flash");
    expect(reply?.text).toContain("Turn interrupted by read-only permission gate");

    const ledgerFile = join(cwd, ".pi", "agent-swarm", "ledger", "20261207.jsonl");
    const ledgerLines = (await readFile(ledgerFile, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(ledgerLines.some((e) => e.event === "run_failed" && e.error_class === "permission_denied")).toBe(true);
    expect(ledgerLines.some((e) => e.event === "run_completed" && e.stop_reason === "permission_denied")).toBe(true);

    await harness.controller.sessionShutdown({ reason: "quit" }, harness.ctx);
  });

  it("alerts Lead with anti-deadlock notice when a reviewer replies without a valid JSON verdict, and omits the alert once a valid verdict arrives", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-swarm-lead-verdict-guard-"));
    tempDirs.push(cwd);

    const harness = createHarness({
      cwd,
      sessionId: "lead-session-1",
    });

    await harness.controller.sessionStart({ reason: "startup" }, harness.ctx);
    await harness.controller.startNewGroup(harness.ctx, false);

    // Enable external direct agy Lead mode
    harness.bus.emit(EXTERNAL_RUNTIME_EVENT, {
      type: "direct_state",
      runtimeId: "agy",
      sessionId: "lead-session-1",
      active: true,
      model: "gemini-4-neon-high",
      mode: "accept-edits",
    });

    // Register spawned child reviewer in Lead's active child map
    const childRecords = (
      harness.controller as unknown as {
        childRecords: Map<
          string,
          {
            sessionId: string;
            name: string;
            role: "reviewer";
            profile: string;
            engine: "agy";
            model: string;
            taskId: string;
            startedAt: number;
          }
        >;
      }
    ).childRecords;
    childRecords.set("reviewer-session-1", {
      sessionId: "reviewer-session-1",
      name: "opus-rev3-reviewer",
      role: "reviewer",
      profile: "default",
      engine: "agy",
      model: "agy:claude-opus-5-5-high",
      taskId: "lineage_rev_1",
      startedAt: Date.UTC(2026, 11, 7, 14, 59, 0),
    });

    const now = Date.now();
    // 1. Reviewer sends truncated/partial reply with no valid verdict
    await harness.deliverInbound({
      id: "msg_partial_1",
      fromSessionId: "reviewer-session-1",
      fromName: "opus-rev3-reviewer",
      fromCwd: cwd,
      toSessionId: "lead-session-1",
      mode: "reply",
      text: "我会以只读方式开展独立终审，先读取必读文件。",
      issuedAt: now,
      expiresAt: now + 60_000,
    });

    const directDeliveries1 = harness.emittedExternal.filter(
      (e): e is Extract<ExternalRuntimeEventPayload, { type: "direct_deliver" }> =>
        e.type === "direct_deliver" && e.messageId === "msg_partial_1",
    );
    expect(directDeliveries1).toHaveLength(1);
    expect(directDeliveries1[0]?.prompt).toContain("[Swarm Governance — Reviewer Turn Ended Without Valid Verdict]");
    expect(directDeliveries1[0]?.prompt).toContain("now idle");

    // 2. Reviewer follows up with a valid JSON verdict -> recorded cleanly without missing-verdict warning
    await harness.deliverInbound({
      id: "msg_valid_2",
      fromSessionId: "reviewer-session-1",
      fromName: "opus-rev3-reviewer",
      fromCwd: cwd,
      toSessionId: "lead-session-1",
      mode: "reply",
      text: '```json\n{"verdict":"pass","score":0.94,"blocking_issues":[],"non_blocking_issues":["minor note"],"evidence_checked":["metrics.json"],"recommended_next_step":"accept"}\n```',
      issuedAt: now + 1000,
      expiresAt: now + 61_000,
    });

    const directDeliveries2 = harness.emittedExternal.filter(
      (e): e is Extract<ExternalRuntimeEventPayload, { type: "direct_deliver" }> =>
        e.type === "direct_deliver" && e.messageId === "msg_valid_2",
    );
    expect(directDeliveries2).toHaveLength(1);
    expect(directDeliveries2[0]?.prompt).not.toContain(
      "[Swarm Governance — Reviewer Turn Ended Without Valid Verdict]",
    );

    const verdictStore = (
      harness.controller as unknown as {
        verdictStore: { hasPassingVerdict: (taskId: string) => boolean };
      }
    ).verdictStore;
    expect(verdictStore.hasPassingVerdict("lineage_rev_1")).toBe(true);

    // 3. Reviewer task envelope explicitly reminds the reviewer about read-only tool boundaries
    const envelope = formatReviewerTaskEnvelope("Check BOM");
    expect(envelope).toContain("read-only");

    await harness.controller.sessionShutdown({ reason: "quit" }, harness.ctx);
  });
});
