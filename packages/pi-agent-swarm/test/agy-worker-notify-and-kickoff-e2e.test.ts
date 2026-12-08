import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EXTERNAL_RUNTIME_EVENT, type ExternalRuntimeEventPayload } from "../src/external-runtime.js";
import { launchEnvelopeEnvironment } from "../src/launch-envelope.js";
import { createGroup, formatInvite, type SwarmMessage, type SwarmPeerDescription } from "../src/protocol.js";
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

  const currentClock = Date.UTC(2026, 11, 7, 6, 0, 0);
  let sessionName = options.sessionId;
  let activeTools = ["session_spawn", "session_bus"];
  let incomingMessageHandler: ((msg: SwarmMessage, signal: AbortSignal) => void | Promise<void>) | undefined;
  let peers: SwarmPeerDescription[] = options.livePeers ?? [];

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
    getContextUsage: () => ({ tokens: 10_000, contextWindow: 1_048_576, percent: 1 }),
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
    setLivePeers(nextPeers: SwarmPeerDescription[]) {
      peers = nextPeers;
    },
    async deliverInbound(msg: SwarmMessage) {
      if (!incomingMessageHandler) throw new Error("Transport not started");
      await incomingMessageHandler(msg, new AbortController().signal);
    },
    pendingKickoffIds(): Set<string> {
      return (controller as unknown as { pendingKickoffIds: Set<string> }).pendingKickoffIds;
    },
  };
}

describe("E2E: agy worker leader notify wakeup, pendingKickoffIds cleanup, and worker_input_completed relay", () => {
  it("Bug 1: wakes an idle agy worker on leader notify after leader rotation, ignores non-leader notify, and serializes concurrent turns", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-swarm-agy-notify-"));
    tempDirs.push(dir);

    const invite = formatInvite(createGroup().secret);
    const env = launchEnvelopeEnvironment({
      invite,
      parentSessionId: "lead-g21",
      launchId: "launch_rev_1",
      kickoffCapability: "cap_1",
      childName: "r35-unified-reviewer-claude",
      acceptsRequests: false,
      role: "reviewer",
      runtime: "agy",
      runtimeModel: "claude-opus-5-5-high",
    });

    const h = createHarness({
      cwd: dir,
      sessionId: "worker-agy-001",
      environment: env,
    });

    const runTurnOrder: string[] = [];
    let inflightCount = 0;
    let maxConcurrency = 0;
    let releaseFirstTurn: (() => void) | undefined;

    h.bus.on(EXTERNAL_RUNTIME_EVENT, (raw) => {
      const msg = raw as Record<string, unknown>;
      if (msg.type === "discover") {
        h.bus.emit(EXTERNAL_RUNTIME_EVENT, {
          type: "register",
          runtimeId: "agy",
          available: true,
          models: [{ modelId: "claude-opus-5-5-high", contextWindow: 200_000 }],
        });
      } else if (msg.type === "configure" && msg.runtimeId === "agy") {
        h.bus.emit(EXTERNAL_RUNTIME_EVENT, {
          type: "ready",
          requestId: msg.requestId,
          runtimeId: "agy",
          sessionId: msg.sessionId,
          ok: true,
          actualModel: "claude-opus-5-5-high",
        });
      } else if (msg.type === "run_turn" && msg.runtimeId === "agy") {
        const prompt = String(msg.prompt ?? "");
        const requestId = String(msg.requestId ?? "");
        const sessionId = String(msg.sessionId ?? "");
        runTurnOrder.push(prompt);
        inflightCount += 1;
        maxConcurrency = Math.max(maxConcurrency, inflightCount);

        const finish = (text: string) => {
          inflightCount -= 1;
          h.bus.emit(EXTERNAL_RUNTIME_EVENT, {
            type: "turn_completed",
            requestId,
            runtimeId: "agy",
            sessionId,
            ok: true,
            text,
            stopReason: "end_turn",
            sawQuota: false,
          });
        };

        if (prompt.includes("SLOW_FIRST_TURN")) {
          releaseFirstTurn = () => finish("First turn done.");
        } else {
          queueMicrotask(() => finish(`ACK:${prompt}`));
        }
      }
    });

    await h.controller.sessionStart({ reason: "startup" }, h.ctx);

    // 1. Leader rotates to G22 (writes new lead.json before watcher ticks).
    await writeFile(
      join(h.runtimeGroupDir, "lead.json"),
      JSON.stringify({ sessionId: "lead-g22", name: "G22", at: Date.now() }),
      "utf8",
    );

    // 2. Random non-leader peer sends notify -> MUST NOT invoke agy run_turn.
    await h.deliverInbound({
      id: "msg_peer_notify_1",
      fromSessionId: "random-peer-999",
      fromName: "Other Worker",
      fromCwd: dir,
      toSessionId: "worker-agy-001",
      mode: "notify",
      text: "Chatter from unrelated peer",
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(runTurnOrder).toEqual([]);

    // 3. New leader G22 sends notify -> MUST refresh lead, wake agy worker, and reply back to G22.
    await h.deliverInbound({
      id: "msg_g22_notify_1",
      fromSessionId: "lead-g22",
      fromName: "MAN-R10",
      fromCwd: dir,
      toSessionId: "worker-agy-001",
      mode: "notify",
      text: "SLOW_FIRST_TURN: Leader rotated to G22, send verdict",
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });

    // 4. While first agy turn is still running, G22 sends a second notify -> MUST queue serially, never overlap!
    await h.deliverInbound({
      id: "msg_g22_notify_2",
      fromSessionId: "lead-g22",
      fromName: "MAN-R10",
      fromCwd: dir,
      toSessionId: "worker-agy-001",
      mode: "notify",
      text: "SECOND_FOLLOWUP_NOTIFY",
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(runTurnOrder).toEqual(["SLOW_FIRST_TURN: Leader rotated to G22, send verdict"]);
    expect(maxConcurrency).toBe(1);

    // Release first turn; second queued turn must execute right after.
    releaseFirstTurn?.();
    await new Promise((r) => setTimeout(r, 40));

    expect(runTurnOrder).toEqual(["SLOW_FIRST_TURN: Leader rotated to G22, send verdict", "SECOND_FOLLOWUP_NOTIFY"]);
    expect(maxConcurrency).toBe(1);

    // Both replies went back to new leader G22 without triggering native Pi model.
    expect(h.sentMessages.every((m) => m.opts.triggerTurn === false)).toBe(true);
    const repliesToG22 = h.outboundSwarmMessages.filter(
      (item) => item.targetSessionId === "lead-g22" && item.message.mode === "reply",
    );
    expect(repliesToG22).toHaveLength(2);
    expect(repliesToG22[0]?.message.replyTo).toBe("msg_g22_notify_1");
    expect(repliesToG22[0]?.message.text).toContain("First turn done.");
    expect(repliesToG22[1]?.message.replyTo).toBe("msg_g22_notify_2");
    expect(repliesToG22[1]?.message.text).toContain("ACK:SECOND_FOLLOWUP_NOTIFY");

    // 5. Bug 3 bridge: manual human input inside agy worker window finishes -> emits worker_input_completed -> auto-relays reply to current lead G22!
    h.bus.emit(EXTERNAL_RUNTIME_EVENT, {
      type: "worker_input_completed",
      runtimeId: "agy",
      sessionId: "worker-agy-001",
      ok: true,
      text: '{"verdict":"PASS","score":0.95}',
      stopReason: "end_turn",
      sawQuota: false,
    });
    await new Promise((r) => setTimeout(r, 30));

    const manualReplies = h.outboundSwarmMessages.filter(
      (item) => item.targetSessionId === "lead-g22" && item.message.text.includes('"verdict":"PASS"'),
    );
    expect(manualReplies).toHaveLength(1);
    expect(manualReplies[0]?.message.mode).toBe("reply");
    expect(manualReplies[0]?.message.replyTo).toBe("msg_g22_notify_2");

    await h.controller.sessionShutdown({ reason: "quit" }, h.ctx);
  });

  it("Bug 2: clears pendingKickoffIds on shutdownPeer & dead-peer pruning, and never swallows early replies on active /agy direct leader", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-swarm-kickoff-leak-"));
    tempDirs.push(dir);

    const worker1Peer: SwarmPeerDescription = {
      protocolVersion: 3,
      endpointId: "ep-w1",
      sessionId: "worker-dead-1",
      name: "r35-deepseek",
      cwd: dir,
      acceptsRequests: false,
      pid: 11111,
    };
    const worker2Peer: SwarmPeerDescription = {
      protocolVersion: 3,
      endpointId: "ep-w2",
      sessionId: "worker-claude-2",
      name: "r35-claude",
      cwd: dir,
      acceptsRequests: false,
      pid: 22222,
    };

    const h = createHarness({
      cwd: dir,
      sessionId: "lead-g21",
      livePeers: [worker1Peer, worker2Peer],
    });
    await h.controller.sessionStart({ reason: "startup" }, h.ctx);
    await h.controller.startNewGroup(h.ctx, false);

    // Activate /agy on direct leader mode.
    h.bus.emit(EXTERNAL_RUNTIME_EVENT, {
      type: "direct_state",
      runtimeId: "agy",
      sessionId: "lead-g21",
      active: true,
      model: "gemini-4-neon-high",
      busy: false,
    });

    // Register two pending kickoffs with owners (simulating two spawned workers).
    h.pendingKickoffIds().add("kick_w1");
    h.pendingKickoffIds().add("kick_w2");
    (h.controller as unknown as { pendingKickoffOwners?: Map<string, string> }).pendingKickoffOwners?.set(
      "kick_w1",
      "worker-dead-1",
    );
    (h.controller as unknown as { pendingKickoffOwners?: Map<string, string> }).pendingKickoffOwners?.set(
      "kick_w2",
      "worker-claude-2",
    );

    // Case 2a: Worker 2 sends an early 18-char reply while Worker 1 is still pending ->
    // external direct /agy leader MUST still receive direct_deliver immediately (not swallowed forever!).
    await h.deliverInbound({
      id: "reply_early_w2",
      fromSessionId: "worker-claude-2",
      fromName: "r35-claude",
      fromCwd: dir,
      toSessionId: "lead-g21",
      mode: "reply",
      replyTo: "kick_w2",
      text: "我先并行读取必读文件，开始只读审查。",
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });

    const directDeliveries1 = h.emittedExternal.filter((e) => e.type === "direct_deliver");
    expect(directDeliveries1).toHaveLength(1);
    expect(directDeliveries1[0]).toMatchObject({
      type: "direct_deliver",
      messageId: "reply_early_w2",
      fromSessionId: "worker-claude-2",
    });
    expect(h.pendingKickoffIds().has("kick_w2")).toBe(false);
    expect(h.pendingKickoffIds().has("kick_w1")).toBe(true);

    // Case 2b: Leader shuts down timed-out Worker 1 -> shutdownPeer MUST clear kick_w1 from pendingKickoffIds!
    await h.controller.shutdownPeer(h.ctx, "worker-dead-1");
    expect(h.pendingKickoffIds().size).toBe(0);

    // Case 2c: Zombie orphan kickoffs inherited from a predecessor lineage when no peers are alive ->
    // snapshot() (swarm_bus list) MUST prune them so inFlightWorkerCount returns to 0.
    h.pendingKickoffIds().add("zombie_legacy_1");
    h.pendingKickoffIds().add("zombie_legacy_2");
    h.setLivePeers([]);
    await h.controller.snapshot();
    expect(h.pendingKickoffIds().size).toBe(0);

    await h.controller.sessionShutdown({ reason: "quit" }, h.ctx);
  });

  it("Bug 1 (Pi native worker parity): wakes an idle Pi native worker on new leader notify with replyTo guidance, while keeping non-leader notify silent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-swarm-pi-worker-notify-"));
    tempDirs.push(dir);

    const invite = formatInvite(createGroup().secret);
    const env = launchEnvelopeEnvironment({
      invite,
      parentSessionId: "lead-g22",
      launchId: "launch_kimi_1",
      kickoffCapability: "cap_kimi_1",
      childName: "r36-unified-reviewer-kimi",
      acceptsRequests: false,
      role: "reviewer",
    });

    const h = createHarness({
      cwd: dir,
      sessionId: "worker-pi-kimi-001",
      environment: env,
    });

    await h.controller.sessionStart({ reason: "startup" }, h.ctx);

    // 1. Leader rotates from G22 -> G23 (new lead.json published before watcher ticks).
    await writeFile(
      join(h.runtimeGroupDir, "lead.json"),
      JSON.stringify({ sessionId: "lead-g23", name: "MAN-R10", at: Date.now() }),
      "utf8",
    );

    // 2. Non-leader peer notify -> MUST NOT trigger a turn or add replyGuidance.
    await h.deliverInbound({
      id: "msg_peer_chatter",
      fromSessionId: "unrelated-peer-777",
      fromName: "Other Peer",
      fromCwd: dir,
      toSessionId: "worker-pi-kimi-001",
      mode: "notify",
      text: "FYI from another worker",
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });
    expect(h.sentMessages).toHaveLength(1);
    expect(h.sentMessages[0]?.opts.triggerTurn).toBe(false);
    expect(h.sentMessages[0]?.message.content).not.toContain("Reply through session_bus action reply");

    // 3. New leader G23 sends notify asking the idle Pi reviewer to resend its verdict ->
    // MUST refresh lead, wake the Pi worker (triggerTurn: true), and provide replyTo guidance.
    await h.deliverInbound({
      id: "msg_g23_notify_resend",
      fromSessionId: "lead-g23",
      fromName: "MAN-R10 收官复盘与交接",
      fromCwd: dir,
      toSessionId: "worker-pi-kimi-001",
      mode: "notify",
      text: "【Leader 换代路由更新】请立即原样重发 JSON 终审裁决。",
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });
    expect(h.sentMessages).toHaveLength(2);
    expect(h.sentMessages[1]?.opts.triggerTurn).toBe(true);
    expect(h.sentMessages[1]?.message.content).toContain(
      "Reply through session_bus action reply to session lead-g23 with replyTo msg_g23_notify_resend.",
    );

    // 4. Control/steer notify from leader MUST still not trigger a turn.
    await h.deliverInbound({
      id: "msg_g23_steer_noop",
      fromSessionId: "lead-g23",
      fromName: "MAN-R10",
      fromCwd: dir,
      toSessionId: "worker-pi-kimi-001",
      mode: "notify",
      kind: "steer",
      text: "steer mirror",
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });
    expect(h.sentMessages).toHaveLength(3);
    expect(h.sentMessages[2]?.opts.triggerTurn).toBe(false);

    await h.controller.sessionShutdown({ reason: "quit" }, h.ctx);
  });
});
