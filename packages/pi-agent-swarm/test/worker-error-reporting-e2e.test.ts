import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionContext, MessageEndEvent } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EXTERNAL_RUNTIME_EVENT, type ExternalRuntimeEventPayload } from "../src/external-runtime.js";
import { launchEnvelopeEnvironment } from "../src/launch-envelope.js";
import { createPiSwarmExtension } from "../src/pi-agent-swarm.js";
import { ResourceLeaseManager } from "../src/resource-lease.js";
import { resolveCrossFamilyReviewerModels, suggestCrossFamilyReviewerModels } from "../src/reviewer.js";
import { createInMemorySwarmSettingsRuntime } from "../src/settings.js";
import { SwarmController, type SwarmControllerDependencies } from "../src/swarm-controller.js";
import { SwarmTransport } from "../src/transport.js";

const execFileAsync = promisify(execFile);
const SANDBOX_RUNNER_PATH = "/home/sim/code/WORK/workstaion/bin/sandbox-worker-runner.py";

const tempDirs: string[] = [];
const shutdownHooks: Array<() => Promise<void>> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (shutdownHooks.length > 0) {
    const fn = shutdownHooks.pop();
    if (fn) await fn().catch(() => undefined);
  }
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

interface RealNodeOptions {
  cwd: string;
  runtimeBaseDirectory: string;
  sessionId: string;
  sessionName?: string;
  model?: { provider: string; id: string; contextWindow?: number };
  registryModels?: Array<{ provider: string; id: string; contextWindow?: number }>;
  environment?: NodeJS.ProcessEnv;
  childHealthCheckIntervalMs?: number;
  childCrashGraceMs?: number;
  clock?: () => number;
}

function createRealSwarmNode(options: RealNodeOptions) {
  const bus = createEventBus();
  const lifecycleHandlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  const sentFollowUps: Array<{
    message: { customType: string; content: string; details?: unknown };
    opts: { deliverAs?: string; triggerTurn?: boolean };
  }> = [];
  const emittedExternal: ExternalRuntimeEventPayload[] = [];
  bus.on(EXTERNAL_RUNTIME_EVENT, (payload) => {
    emittedExternal.push(payload as ExternalRuntimeEventPayload);
  });

  let sessionName = options.sessionName ?? options.sessionId;
  let activeTools = ["read", "edit", "write", "bash", "swarm_activate", "session_spawn", "session_bus"];
  let idle = true;
  let shutdownCalled = false;
  let abortCalled = false;

  const pi = {
    events: bus,
    on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => {
      const list = lifecycleHandlers.get(name) ?? [];
      list.push(handler);
      lifecycleHandlers.set(name, list);
    },
    registerCommand: vi.fn(),
    registerTool: vi.fn(),
    registerMessageRenderer: vi.fn(),
    appendEntry: vi.fn(),
    sendMessage: vi.fn((message, opts) => {
      sentFollowUps.push({ message, opts });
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

  const currentModel = options.model ?? { provider: "kimi-coding", id: "k3.1-pro", contextWindow: 256_000 };
  const registryModels = options.registryModels ?? [currentModel];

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
    model: currentModel,
    modelRegistry: {
      getAvailable: () => registryModels,
      getAll: () => registryModels,
      find: (provider: string, id: string) => registryModels.find((m) => m.provider === provider && m.id === id),
    },
    sessionManager,
    getContextUsage: () => ({ tokens: 2_048, contextWindow: currentModel.contextWindow ?? 256_000, percent: 0.8 }),
    isIdle: () => idle,
    shutdown: () => {
      shutdownCalled = true;
    },
    abort: () => {
      abortCalled = true;
    },
    ui: {
      notify: vi.fn(),
      setStatus: vi.fn(),
      getEditorText: () => "",
      setEditorText: vi.fn(),
    },
  } as unknown as ExtensionContext;

  let idSeq = 0;
  const nowFn = options.clock ?? Date.now;
  const spawnMock = vi.fn();
  const deps: SwarmControllerDependencies = {
    createTransport: (transportOptions) => new SwarmTransport(transportOptions),
    createExternal: (() => ({
      assertAvailable: async () => "alacritty",
      spawnSplit: spawnMock,
    })) as unknown as SwarmControllerDependencies["createExternal"],
    resolveInvocation: vi.fn() as unknown as SwarmControllerDependencies["resolveInvocation"],
    createLauncher: vi.fn() as unknown as SwarmControllerDependencies["createLauncher"],
    realpath: async (v) => v,
    isDirectory: async () => true,
    isFile: async () => true,
    now: nowFn,
    randomId: (prefix) => `${prefix}_${options.sessionId}_${++idSeq}`,
    sleep: (ms, signal) =>
      new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error("aborted"));
          return;
        }
        const timer = setTimeout(resolve, ms);
        signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(new Error("aborted"));
          },
          { once: true },
        );
      }),
    launchTimeoutMs: 5_000,
    ...(options.childHealthCheckIntervalMs !== undefined
      ? { childHealthCheckIntervalMs: options.childHealthCheckIntervalMs }
      : {}),
    ...(options.childCrashGraceMs !== undefined ? { childCrashGraceMs: options.childCrashGraceMs } : {}),
    environment: options.environment ?? {},
    runtimeBaseDirectory: options.runtimeBaseDirectory,
  };

  const settings = createInMemorySwarmSettingsRuntime();
  const controller = new SwarmController(pi, deps, settings);

  async function emitLifecycle(name: string, event: unknown = {}): Promise<void> {
    for (const handler of lifecycleHandlers.get(name) ?? []) {
      await handler(event, ctx);
    }
  }

  return {
    bus,
    pi,
    ctx,
    controller,
    deps,
    settings,
    sentFollowUps,
    emittedExternal,
    spawnMock,
    lifecycleHandlers,
    emitLifecycle,
    setIdle: (v: boolean) => {
      idle = v;
    },
    wasShutdownCalled: () => shutdownCalled,
    wasAbortCalled: () => abortCalled,
  };
}

/**
 * Creates a node whose `pi.on(...)` hooks and `controller` point to the exact same SwarmController instance
 * by wiring the real extension hooks directly to a single controller.
 */
function createWiredSwarmNode(options: RealNodeOptions) {
  const node = createRealSwarmNode(options);
  // Re-wire lifecycle hooks to the exposed single controller instance so both extension events
  // (message_end, agent_start, agent_settled, session_start, session_shutdown) and direct controller
  // methods (startNewGroup, send, catalog, shutdownPeer) drive the exact same live SwarmController.
  node.lifecycleHandlers.clear();
  const c = node.controller;
  node.lifecycleHandlers.set("session_start", [(event, ctx) => c.sessionStart(event as { reason: "startup" }, ctx)]);
  node.lifecycleHandlers.set("session_shutdown", [(event, ctx) => c.sessionShutdown(event as { reason: "quit" }, ctx)]);
  node.lifecycleHandlers.set("message_end", [
    (event, ctx) => {
      c.leaderRuntime.observeMessageEnd(event as MessageEndEvent, ctx);
      c.observeWorkerMessageEnd(event as MessageEndEvent, ctx);
    },
  ]);
  node.lifecycleHandlers.set("agent_start", [(_event, ctx) => c.agentStarted(ctx)]);
  node.lifecycleHandlers.set("agent_settled", [
    (event, ctx) => c.agentSettled(ctx, Boolean((event as { aborted?: boolean })?.aborted)),
  ]);
  shutdownHooks.push(async () => {
    await c.sessionShutdown({ reason: "quit" }, node.ctx);
  });
  return node;
}

/**
 * Creates a real extension-wired worker directly via `createPiSwarmExtension` (no manual hook mirroring)
 * so the real `pi-agent-swarm.ts` hook registration (`message_end` -> `observeWorkerMessageEnd`, `agent_start`,
 * `agent_settled`) is verified end-to-end.
 */
function createExtensionWiredWorker(options: RealNodeOptions) {
  const node = createRealSwarmNode(options);
  node.lifecycleHandlers.clear();
  createPiSwarmExtension({
    controllerDependencies: node.deps,
    settingsRuntime: node.settings,
  })(node.pi);
  shutdownHooks.push(async () => {
    await node.emitLifecycle("session_shutdown", { reason: "quit" });
  });
  return node;
}

function makeAssistantMessageEndEvent(params: {
  stopReason: string;
  errorMessage?: string;
  provider?: string;
  model?: string;
  timestamp?: number;
}): MessageEndEvent {
  return {
    type: "message_end",
    message: {
      role: "assistant",
      content: [],
      api: "openai-responses",
      provider: params.provider ?? "kimi-coding",
      model: params.model ?? "k3.1-pro",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: params.stopReason,
      ...(params.errorMessage ? { errorMessage: params.errorMessage } : {}),
      timestamp: params.timestamp ?? Date.now(),
    },
  } as unknown as MessageEndEvent;
}

describe("Pi native worker error reporting, crash watchdog, tiered circuit breaker & uncompromising reviewer governance E2E", () => {
  it("reports all 7 terminal Pi worker error categories with redaction, dedup, zero false positives on retry/reply/shutdown, and force-wakes Lead despite concurrent pending kickoffs", async () => {
    const cwd = await makeTempDir("pi-swarm-err-cwd-");
    const runtimeBase = await makeTempDir("ps-rt-");
    const fixedClock = Date.UTC(2026, 11, 16, 10, 0, 0);

    const lead = createWiredSwarmNode({
      cwd,
      runtimeBaseDirectory: runtimeBase,
      sessionId: "lead-1",
      sessionName: "lead",
      model: { provider: "openai", id: "gpt-5.4", contextWindow: 400_000 },
      clock: () => fixedClock,
    });
    await lead.emitLifecycle("session_start", { reason: "startup" });
    await lead.controller.startNewGroup(lead.ctx, false);
    const snap = await lead.controller.snapshot();
    expect(snap.invite).toBeTruthy();
    const invite = snap.invite as string;

    const worker1Env = launchEnvelopeEnvironment({
      launchId: "launch_w1",
      kickoffCapability: "cap_w1",
      invite,
      parentSessionId: "lead-1",
      role: "implementer",
      profile: "default",
      childName: "pi-worker-1",
      acceptsRequests: true,
    });
    const worker1 = createWiredSwarmNode({
      cwd,
      runtimeBaseDirectory: runtimeBase,
      sessionId: "worker-1",
      sessionName: "pi-worker-1",
      model: { provider: "kimi-coding", id: "k3.1-pro", contextWindow: 256_000 },
      environment: worker1Env,
      clock: () => fixedClock,
    });
    await worker1.emitLifecycle("session_start", { reason: "startup" });

    const worker2Env = launchEnvelopeEnvironment({
      launchId: "launch_w2",
      kickoffCapability: "cap_w2",
      invite,
      parentSessionId: "lead-1",
      role: "implementer",
      profile: "default",
      childName: "pi-worker-2",
      acceptsRequests: true,
    });
    const worker2 = createWiredSwarmNode({
      cwd,
      runtimeBaseDirectory: runtimeBase,
      sessionId: "worker-2",
      sessionName: "pi-worker-2",
      model: { provider: "deepseek", id: "deepseek-v4-pro", contextWindow: 128_000 },
      environment: worker2Env,
      clock: () => fixedClock,
    });
    await worker2.emitLifecycle("session_start", { reason: "startup" });

    // Register two concurrent pending kickoffs on Lead (worker-1 and worker-2) and deliver real kickoff to worker-1.
    const leadPriv = lead.controller as unknown as {
      pendingKickoffIds: Set<string>;
      pendingKickoffOwners: Map<string, string>;
      childRecords: Map<string, Record<string, unknown>>;
    };
    leadPriv.childRecords.set("worker-1", {
      taskId: "task_w1",
      launchId: "launch_w1",
      name: "pi-worker-1",
      role: "implementer",
      profile: "default",
      engine: "pi",
      model: "pi:kimi-coding/k3.1-pro",
      startedAt: fixedClock - 10_000,
      cwd,
    });
    leadPriv.childRecords.set("worker-2", {
      taskId: "task_w2",
      launchId: "launch_w2",
      name: "pi-worker-2",
      role: "implementer",
      profile: "default",
      engine: "pi",
      model: "pi:deepseek/deepseek-v4-pro",
      startedAt: fixedClock - 10_000,
      cwd,
    });
    const sentReq = await lead.controller.send(lead.ctx, {
      targetSessionId: "worker-1",
      mode: "request",
      text: "Implement feature A",
    });
    expect(sentReq.acknowledgement.accepted).toBe(true);
    // Simulate concurrent pending kickoffs including worker-1's message id and worker-2's still-in-flight kickoff.
    leadPriv.pendingKickoffIds.add(sentReq.message.id);
    leadPriv.pendingKickoffOwners.set(sentReq.message.id, "worker-1");
    leadPriv.pendingKickoffIds.add("kickoff_w2_inflight");
    leadPriv.pendingKickoffOwners.set("kickoff_w2_inflight", "worker-2");

    // 1. Transient error followed by Pi auto-retry succeeding -> ZERO false alarm!
    await worker1.emitLifecycle("agent_start");
    await worker1.emitLifecycle(
      "message_end",
      makeAssistantMessageEndEvent({
        stopReason: "error",
        errorMessage: "HTTP 529 overloaded — temporary spike",
        timestamp: 1001,
      }),
    );
    await worker1.emitLifecycle(
      "message_end",
      makeAssistantMessageEndEvent({
        stopReason: "stop",
        timestamp: 1002,
      }),
    );
    await worker1.emitLifecycle("agent_settled", { aborted: false });
    expect(lead.sentFollowUps).toHaveLength(0);

    // 2. Worker already replied normally in the turn, then settled with aborted=true -> ZERO false alarm!
    await worker1.emitLifecycle("agent_start");
    await worker1.controller.send(worker1.ctx, {
      targetSessionId: "lead-1",
      mode: "reply",
      replyTo: "msg_checkpoint_0",
      text: "Progress checkpoint delivered",
    });
    const followUpsAfterNormalReply = lead.sentFollowUps.length;
    expect(followUpsAfterNormalReply).toBe(1);
    await worker1.emitLifecycle("agent_settled", { aborted: true });
    expect(lead.sentFollowUps).toHaveLength(followUpsAfterNormalReply);

    // 3. Terminal quota_exhausted with secret token (Bearer + api_key + bare token=/token:) -> redacted,
    //    natural-language "token limit" preserved, structured, deduplicated, AND force-wakes Lead
    //    even though worker-2's kickoff is still pending!
    await worker1.emitLifecycle("agent_start");
    await worker1.emitLifecycle(
      "message_end",
      makeAssistantMessageEndEvent({
        stopReason: "error",
        errorMessage:
          'HTTP 402 Insufficient balance (token limit unaffected, max_tokens: 4096, token="") Authorization: Bearer sk-secretkey1234567890abcd api_key=abc token=xxx token: yyy "token":"zzz" token=secret-raw-999 token: "secret-raw-888"',
        provider: "kimi-coding",
        model: "k3.1-pro",
        timestamp: 2001,
      }),
    );
    await worker1.emitLifecycle("agent_settled", { aborted: false });
    // Duplicate agent_settled for the exact same message must be deduplicated!
    await worker1.emitLifecycle("agent_settled", { aborted: false });

    await vi.waitFor(() => {
      expect(lead.sentFollowUps.length).toBe(followUpsAfterNormalReply + 1);
    });
    const quotaNotice = lead.sentFollowUps.at(-1);
    expect(quotaNotice?.opts.triggerTurn).toBe(true);
    expect(quotaNotice?.message.content).toContain("[SWARM_SIGNAL:QUOTA_EXHAUSTED]");
    expect(quotaNotice?.message.content).toContain(
      "[SWARM_ERROR category=quota_exhausted stopReason=error model=pi:kimi-coding/k3.1-pro provider=kimi-coding scope=provider]",
    );
    expect(quotaNotice?.message.content).toContain("Bearer [REDACTED]");
    expect(quotaNotice?.message.content).toContain("api_key=[REDACTED]");
    expect(quotaNotice?.message.content).toContain("token=[REDACTED]");
    expect(quotaNotice?.message.content).toContain("token: [REDACTED]");
    expect(quotaNotice?.message.content).toContain('"token":"[REDACTED]"');
    expect(quotaNotice?.message.content).toContain('token: "[REDACTED]"');
    expect(quotaNotice?.message.content).toContain('token=""');
    expect(quotaNotice?.message.content).toContain("token limit unaffected");
    expect(quotaNotice?.message.content).toContain("max_tokens: 4096");
    expect(quotaNotice?.message.content).not.toContain("sk-secretkey1234567890abcd");
    expect(quotaNotice?.message.content).not.toContain("api_key=abc");
    expect(quotaNotice?.message.content).not.toContain("token=xxx");
    expect(quotaNotice?.message.content).not.toContain("token: yyy");
    expect(quotaNotice?.message.content).not.toContain('"token":"zzz"');
    expect(quotaNotice?.message.content).not.toContain("secret-raw-999");
    expect(quotaNotice?.message.content).not.toContain("secret-raw-888");
    // worker-1's pending kickoff was cleared while worker-2's remained intact.
    expect(leadPriv.pendingKickoffIds.has(sentReq.message.id)).toBe(false);
    expect(leadPriv.pendingKickoffIds.has("kickoff_w2_inflight")).toBe(true);
    // An interrupted implementer must NOT get a "Review Required" prompt.
    expect(quotaNotice?.message.content).not.toContain("[Swarm Governance — Review");

    // 4. Verify the remaining 6 terminal error categories end-to-end over real SwarmTransport.
    const remainingCases: Array<{
      expectedCategory: string;
      expectedScope: string;
      stopReason: string;
      errorMessage?: string;
      aborted: boolean;
      ts: number;
    }> = [
      {
        expectedCategory: "auth_error",
        expectedScope: "provider",
        stopReason: "error",
        errorMessage: "401 Unauthorized: invalid api key",
        aborted: false,
        ts: 3001,
      },
      {
        expectedCategory: "rate_limited",
        expectedScope: "turn",
        stopReason: "error",
        errorMessage: "429 Too Many Requests: RPM rate limit exceeded",
        aborted: false,
        ts: 3002,
      },
      {
        expectedCategory: "context_overflow",
        expectedScope: "turn",
        stopReason: "error",
        errorMessage: "token limit exceeded: maximum context length exceeded (max_tokens=8192)",
        aborted: false,
        ts: 3003,
      },
      {
        expectedCategory: "provider_error",
        expectedScope: "turn",
        stopReason: "error",
        errorMessage: "502 Bad Gateway: upstream ECONNRESET",
        aborted: false,
        ts: 3004,
      },
      {
        expectedCategory: "aborted",
        expectedScope: "turn",
        stopReason: "aborted",
        aborted: true,
        ts: 3005,
      },
      {
        expectedCategory: "runtime_error",
        expectedScope: "turn",
        stopReason: "error",
        errorMessage: "Unexpected JSON stream framing fault",
        aborted: false,
        ts: 3006,
      },
    ];

    for (const item of remainingCases) {
      const beforeCount = lead.sentFollowUps.length;
      await worker1.emitLifecycle("agent_start");
      await worker1.emitLifecycle(
        "message_end",
        makeAssistantMessageEndEvent({
          stopReason: item.stopReason,
          ...(item.errorMessage ? { errorMessage: item.errorMessage } : {}),
          provider: "kimi-coding",
          model: "k3.1-pro",
          timestamp: item.ts,
        }),
      );
      await worker1.emitLifecycle("agent_settled", { aborted: item.aborted });
      await vi.waitFor(() => {
        expect(lead.sentFollowUps.length).toBe(beforeCount + 1);
      });
      const delivered = lead.sentFollowUps.at(-1);
      expect(delivered?.opts.triggerTurn).toBe(true);
      expect(delivered?.message.content).toContain(
        `[SWARM_SIGNAL:WORKER_TURN_INTERRUPTED category=${item.expectedCategory} stopReason=${item.stopReason}]`,
      );
      expect(delivered?.message.content).toContain(
        `[SWARM_ERROR category=${item.expectedCategory} stopReason=${item.stopReason} model=pi:kimi-coding/k3.1-pro provider=kimi-coding scope=${item.expectedScope}]`,
      );
      if (item.expectedCategory === "context_overflow") {
        // Natural language "token limit exceeded" and "max_tokens=8192" must remain intact.
        expect(delivered?.message.content).toContain("token limit exceeded");
        expect(delivered?.message.content).toContain("max_tokens=8192");
      }
    }

    // 4b. Transient send failure MUST NOT permanently suppress the alert: retrying agent_settled delivers it,
    //     and a third settled after successful delivery is deduplicated.
    const beforeRetryCount = lead.sentFollowUps.length;
    await worker1.emitLifecycle("agent_start");
    await worker1.emitLifecycle(
      "message_end",
      makeAssistantMessageEndEvent({
        stopReason: "error",
        errorMessage: "HTTP 503 service unavailable during transient bus glitch",
        provider: "kimi-coding",
        model: "k3.1-pro",
        timestamp: 4001,
      }),
    );
    const sendSpy = vi.spyOn(worker1.controller, "send").mockRejectedValueOnce(new Error("transient transport error"));
    await worker1.emitLifecycle("agent_settled", { aborted: false });
    expect(lead.sentFollowUps.length).toBe(beforeRetryCount);
    sendSpy.mockRestore();
    await worker1.emitLifecycle("agent_settled", { aborted: false });
    await vi.waitFor(() => {
      expect(lead.sentFollowUps.length).toBe(beforeRetryCount + 1);
    });
    // Now that delivery succeeded, a subsequent settled for the same message is deduplicated.
    await worker1.emitLifecycle("agent_settled", { aborted: false });
    expect(lead.sentFollowUps.length).toBe(beforeRetryCount + 1);

    // 5. Graceful shutdownPeer on an idle Pi native worker MUST NOT trigger a false `aborted` report.
    const beforeShutdownCount = lead.sentFollowUps.length;
    worker2.setIdle(true);
    await lead.controller.shutdownPeer(lead.ctx, "worker-2");
    expect(worker2.wasShutdownCalled()).toBe(true);
    await worker2.emitLifecycle("agent_settled", { aborted: true });
    expect(lead.sentFollowUps.length).toBe(beforeShutdownCount);

    // 5b. Verify real `createPiSwarmExtension` hook wiring end-to-end (no manual hook mirroring).
    const extWorker = createExtensionWiredWorker({
      cwd,
      runtimeBaseDirectory: runtimeBase,
      sessionId: "worker-ext-hook",
      sessionName: "ext-hook-worker",
      model: { provider: "kimi-coding", id: "k3.1-pro", contextWindow: 256_000 },
      environment: launchEnvelopeEnvironment({
        launchId: "launch_ext",
        kickoffCapability: "cap_ext",
        invite,
        parentSessionId: "lead-1",
        role: "implementer",
        profile: "default",
        childName: "ext-hook-worker",
        acceptsRequests: false,
      }),
      clock: () => fixedClock,
    });
    await extWorker.emitLifecycle("session_start", { reason: "startup" });
    const beforeExtCount = lead.sentFollowUps.length;
    await extWorker.emitLifecycle("agent_start");
    await extWorker.emitLifecycle(
      "message_end",
      makeAssistantMessageEndEvent({
        stopReason: "error",
        errorMessage: "HTTP 403 Forbidden: token revoked",
        provider: "kimi-coding",
        model: "k3.1-pro",
        timestamp: 9001,
      }),
    );
    await extWorker.emitLifecycle("agent_settled", { aborted: false });
    await vi.waitFor(() => {
      expect(lead.sentFollowUps.length).toBe(beforeExtCount + 1);
    });
    expect(lead.sentFollowUps.at(-1)?.message.content).toContain(
      "[SWARM_SIGNAL:WORKER_TURN_INTERRUPTED category=auth_error stopReason=error]",
    );

    // 6. Verify ledger recorded run_failed events for all 7 categories.
    await worker1.controller.flushLedger();
    const ledgerPath = join(cwd, ".pi", "agent-swarm", "ledger", "20261216.jsonl");
    const ledgerEntries = (await readFile(ledgerPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const recordedFailedClasses = new Set(
      ledgerEntries.filter((e) => e.event === "run_failed").map((e) => String(e.error_class)),
    );
    for (const expected of [
      "quota_exhausted",
      "auth_error",
      "rate_limited",
      "context_overflow",
      "provider_error",
      "aborted",
      "runtime_error",
    ]) {
      expect(recordedFailedClasses.has(expected)).toBe(true);
    }
  });

  it("enforces tiered circuit breaking: provider-scoped for native Pi quota/auth, modelRef-scoped for agy, and never blacklists on rate_limited/provider_error/context_overflow/aborted/runtime_error", async () => {
    const cwd = await makeTempDir("pi-swarm-cb-cwd-");
    const runtimeBase = await makeTempDir("ps-cb-");
    const fixedClock = Date.UTC(2026, 11, 16, 11, 0, 0);

    const lead = createWiredSwarmNode({
      cwd,
      runtimeBaseDirectory: runtimeBase,
      sessionId: "lead-cb",
      model: { provider: "openai", id: "gpt-5.4", contextWindow: 400_000 },
      registryModels: [
        { provider: "kimi-coding", id: "k3.1-pro", contextWindow: 256_000 },
        { provider: "kimi-coding", id: "k3.1-pro-highspeed", contextWindow: 256_000 },
        { provider: "deepseek", id: "deepseek-v4-pro", contextWindow: 128_000 },
        { provider: "deepseek", id: "deepseek-v4-reasoner", contextWindow: 128_000 },
        { provider: "openai", id: "gpt-5.4", contextWindow: 400_000 },
      ],
      clock: () => fixedClock,
    });
    await lead.emitLifecycle("session_start", { reason: "startup" });
    await lead.controller.startNewGroup(lead.ctx, false);
    lead.controller.setExternalRuntimeSnapshot({
      runtimeId: "agy",
      available: true,
      updatedAt: fixedClock,
      models: [
        { modelId: "claude-opus-5-5-high", contextWindow: 1_000_000 },
        { modelId: "gemini-4-neon-high", contextWindow: 1_000_000 },
      ],
    });
    const invite = (await lead.controller.snapshot()).invite as string;

    // Spin up a real worker to deliver signals over real SwarmTransport.
    const worker = createWiredSwarmNode({
      cwd,
      runtimeBaseDirectory: runtimeBase,
      sessionId: "worker-cb",
      model: { provider: "kimi-coding", id: "k3.1-pro" },
      environment: launchEnvelopeEnvironment({
        launchId: "launch_cb",
        kickoffCapability: "cap_cb",
        invite,
        parentSessionId: "lead-cb",
        role: "implementer",
        profile: "default",
        childName: "cb-worker",
        acceptsRequests: false,
      }),
      clock: () => fixedClock,
    });
    await worker.emitLifecycle("session_start", { reason: "startup" });

    // 1. Native Pi quota_exhausted on kimi-coding/k3.1-pro -> blocks ALL kimi-coding/* models.
    await worker.controller.send(worker.ctx, {
      targetSessionId: "lead-cb",
      mode: "reply",
      replyTo: "cb_msg_1",
      text: [
        "[SWARM_SIGNAL:QUOTA_EXHAUSTED]",
        "[SWARM_ERROR category=quota_exhausted stopReason=error model=pi:kimi-coding/k3.1-pro provider=kimi-coding scope=provider]",
        "Error: 402 insufficient balance",
      ].join("\n"),
    });

    // 2. Native Pi auth_error on deepseek/deepseek-v4-pro -> blocks ALL deepseek/* models with authError.
    await worker.controller.send(worker.ctx, {
      targetSessionId: "lead-cb",
      mode: "reply",
      replyTo: "cb_msg_2",
      text: [
        "[SWARM_SIGNAL:WORKER_TURN_INTERRUPTED category=auth_error stopReason=error]",
        "[SWARM_ERROR category=auth_error stopReason=error model=pi:deepseek/deepseek-v4-pro provider=deepseek scope=provider]",
        "Error: 401 invalid api key",
      ].join("\n"),
    });

    // 3. Aggregate agy quota_exhausted on claude-opus-5-5-high -> ONLY claude-opus-5-5-high marked; gemini-4-neon-high stays healthy!
    await worker.controller.send(worker.ctx, {
      targetSessionId: "lead-cb",
      mode: "reply",
      replyTo: "cb_msg_3",
      text: [
        "[SWARM_SIGNAL:QUOTA_EXHAUSTED]",
        "[SWARM_ERROR category=quota_exhausted stopReason=error model=agy:claude-opus-5-5-high provider=none scope=model]",
        "Error: agy model quota exhausted",
      ].join("\n"),
    });

    // 4. rate_limited on pi:openai/gpt-5.4 -> transient warning only, NEVER marked unavailable.
    await worker.controller.send(worker.ctx, {
      targetSessionId: "lead-cb",
      mode: "reply",
      replyTo: "cb_msg_4",
      text: [
        "[SWARM_SIGNAL:WORKER_TURN_INTERRUPTED category=rate_limited stopReason=error]",
        "[SWARM_ERROR category=rate_limited stopReason=error model=pi:openai/gpt-5.4 provider=openai scope=turn]",
        "Error: 429 RPM limit",
      ].join("\n"),
    });

    // 5. context_overflow on agy:gemini-4-neon-high -> NEVER pollutes catalog availability.
    await worker.controller.send(worker.ctx, {
      targetSessionId: "lead-cb",
      mode: "reply",
      replyTo: "cb_msg_5",
      text: [
        "[SWARM_SIGNAL:WORKER_TURN_INTERRUPTED category=context_overflow stopReason=error]",
        "[SWARM_ERROR category=context_overflow stopReason=error model=agy:gemini-4-neon-high provider=none scope=turn]",
        "Error: context length exceeded",
      ].join("\n"),
    });

    await vi.waitFor(() => {
      expect(lead.sentFollowUps.length).toBeGreaterThanOrEqual(5);
    });

    const cat = lead.controller.catalog(lead.ctx);
    const byRef = new Map(cat.models.entries.map((e) => [e.modelRef, e]));

    expect(byRef.get("pi:kimi-coding/k3.1-pro")?.sawQuota).toBe(true);
    expect(byRef.get("pi:kimi-coding/k3.1-pro-highspeed")?.sawQuota).toBe(true);
    expect(byRef.get("pi:kimi-coding/k3.1-pro-highspeed")?.unavailableReason).toBe("quota_exhausted");

    expect(byRef.get("pi:deepseek/deepseek-v4-pro")?.sawAuthError).toBe(true);
    expect(byRef.get("pi:deepseek/deepseek-v4-pro")?.unavailableReason).toBe("auth_error");
    expect(byRef.get("pi:deepseek/deepseek-v4-reasoner")?.sawAuthError).toBe(true);
    expect(byRef.get("pi:deepseek/deepseek-v4-reasoner")?.unavailableReason).toBe("auth_error");
    expect(cat.summary).toContain("pi:deepseek/deepseek-v4-reasoner (ctx=128000, authError)");

    expect(byRef.get("agy:claude-opus-5-5-high")?.sawQuota).toBe(true);
    expect(byRef.get("agy:gemini-4-neon-high")?.sawQuota).toBeUndefined();
    expect(byRef.get("agy:gemini-4-neon-high")?.sawAuthError).toBeUndefined();
    expect(byRef.get("agy:gemini-4-neon-high")?.unavailableReason).toBeUndefined();

    expect(byRef.get("pi:openai/gpt-5.4")?.sawQuota).toBeUndefined();
    expect(byRef.get("pi:openai/gpt-5.4")?.sawAuthError).toBeUndefined();
    expect(byRef.get("pi:openai/gpt-5.4")?.unavailableReason).toBeUndefined();
    expect(byRef.get("pi:openai/gpt-5.4")?.transientWarning).toBe("rate_limited");
  });

  it("proactively detects crashed/disconnected workers, immediately releases resource leases & dead pending kickoffs, merges .exit.json diagnostics, updates circuit breaker, and never auto-redispatches", async () => {
    const cwd = await makeTempDir("pi-swarm-crash-cwd-");
    const runtimeBase = await makeTempDir("ps-cr-");
    const workerLogDir = await makeTempDir("ps-logs-");
    let nowMs = Date.UTC(2026, 11, 16, 12, 0, 0);

    const lead = createWiredSwarmNode({
      cwd,
      runtimeBaseDirectory: runtimeBase,
      sessionId: "lead-crash",
      model: { provider: "openai", id: "gpt-5.4", contextWindow: 400_000 },
      registryModels: [
        { provider: "kimi-coding", id: "k3.1-pro", contextWindow: 256_000 },
        { provider: "kimi-coding", id: "k3.1-pro-highspeed", contextWindow: 256_000 },
        { provider: "openai", id: "gpt-5.4", contextWindow: 400_000 },
      ],
      environment: { IWB_WORKER_LOG_DIR: workerLogDir },
      childHealthCheckIntervalMs: 40,
      childCrashGraceMs: 25,
      clock: () => nowMs,
    });
    await lead.emitLifecycle("session_start", { reason: "startup" });
    await lead.controller.startNewGroup(lead.ctx, false);
    const invite = (await lead.controller.snapshot()).invite as string;

    // Acquire a real exclusive resource lease bound to the crashing worker.
    const leadPriv = lead.controller as unknown as {
      resourceLeases: ResourceLeaseManager;
      pendingKickoffIds: Set<string>;
      pendingKickoffOwners: Map<string, string>;
      childRecords: Map<string, Record<string, unknown>>;
    };
    const leases = await leadPriv.resourceLeases.acquireAll([{ id: "gui:lceda", concurrency: 1 }], {
      leaseId: "launch_crash_1",
      lineageId: "lin_crash_1",
    });
    await leadPriv.resourceLeases.bindWorker(leases, {
      workerPid: process.pid,
      sessionId: "worker-crash-1",
      workerName: "pcb-router",
      workerCwd: cwd,
    });

    // Connect two workers over real SwarmTransport: one will crash with .exit.json, one will disconnect silently.
    const crashWorker = createWiredSwarmNode({
      cwd,
      runtimeBaseDirectory: runtimeBase,
      sessionId: "worker-crash-1",
      sessionName: "pcb-router",
      environment: launchEnvelopeEnvironment({
        launchId: "launch_crash_1",
        kickoffCapability: "cap_crash_1",
        invite,
        parentSessionId: "lead-crash",
        role: "implementer",
        profile: "default",
        childName: "pcb-router",
        acceptsRequests: false,
      }),
      clock: () => nowMs,
    });
    await crashWorker.emitLifecycle("session_start", { reason: "startup" });

    const disconnectWorker = createWiredSwarmNode({
      cwd,
      runtimeBaseDirectory: runtimeBase,
      sessionId: "worker-disc-2",
      sessionName: "quiet-worker",
      environment: launchEnvelopeEnvironment({
        launchId: "launch_disc_2",
        kickoffCapability: "cap_disc_2",
        invite,
        parentSessionId: "lead-crash",
        role: "implementer",
        profile: "default",
        childName: "quiet-worker",
        acceptsRequests: false,
      }),
      clock: () => nowMs,
    });
    await disconnectWorker.emitLifecycle("session_start", { reason: "startup" });

    // Also connect a healthy worker that finishes normally and exits — must NOT trigger crash alert.
    const healthyWorker = createWiredSwarmNode({
      cwd,
      runtimeBaseDirectory: runtimeBase,
      sessionId: "worker-ok-3",
      sessionName: "healthy-worker",
      environment: launchEnvelopeEnvironment({
        launchId: "launch_ok_3",
        kickoffCapability: "cap_ok_3",
        invite,
        parentSessionId: "lead-crash",
        role: "implementer",
        profile: "default",
        childName: "healthy-worker",
        acceptsRequests: false,
      }),
      clock: () => nowMs,
    });
    await healthyWorker.emitLifecycle("session_start", { reason: "startup" });

    leadPriv.childRecords.set("worker-crash-1", {
      taskId: "task_crash_1",
      launchId: "launch_crash_1",
      name: "pcb-router",
      role: "implementer",
      profile: "pcb",
      engine: "pi",
      model: "pi:kimi-coding/k3.1-pro",
      startedAt: nowMs,
      cwd,
      leases,
    });
    leadPriv.childRecords.set("worker-disc-2", {
      taskId: "task_disc_2",
      launchId: "launch_disc_2",
      name: "quiet-worker",
      role: "implementer",
      profile: "default",
      engine: "pi",
      model: "pi:openai/gpt-5.4",
      startedAt: nowMs,
      cwd,
    });
    // Healthy worker holds a resource lease, replies with explicit taskStatus="completed", then leaves bus:
    // MUST release its lease quietly WITHOUT emitting a false crash alert!
    const okLeases = await leadPriv.resourceLeases.acquireAll([{ id: "gui:completed-lock", concurrency: 1 }], {
      leaseId: "launch_ok_3",
    });
    await leadPriv.resourceLeases.bindWorker(okLeases, {
      workerPid: process.pid,
      sessionId: "worker-ok-3",
      workerName: "healthy-worker",
      workerCwd: cwd,
    });
    leadPriv.childRecords.set("worker-ok-3", {
      taskId: "task_ok_3",
      launchId: "launch_ok_3",
      name: "healthy-worker",
      role: "implementer",
      profile: "default",
      engine: "pi",
      model: "pi:openai/gpt-5.4",
      startedAt: nowMs,
      cwd,
      leases: okLeases,
    });

    // Working-progress worker sends a taskStatus="working" checkpoint FIRST, then crashes later:
    // MUST STILL emit a crash/disconnect alert, release its lease, and wake Lead!
    const workingWorker = createWiredSwarmNode({
      cwd,
      runtimeBaseDirectory: runtimeBase,
      sessionId: "worker-prog-4",
      sessionName: "progress-worker",
      environment: launchEnvelopeEnvironment({
        launchId: "launch_prog_4",
        kickoffCapability: "cap_prog_4",
        invite,
        parentSessionId: "lead-crash",
        role: "implementer",
        profile: "default",
        childName: "progress-worker",
        acceptsRequests: false,
      }),
      clock: () => nowMs,
    });
    await workingWorker.emitLifecycle("session_start", { reason: "startup" });
    const progLeases = await leadPriv.resourceLeases.acquireAll([{ id: "gui:progress-lock", concurrency: 1 }], {
      leaseId: "launch_prog_4",
    });
    await leadPriv.resourceLeases.bindWorker(progLeases, {
      workerPid: process.pid,
      sessionId: "worker-prog-4",
      workerName: "progress-worker",
      workerCwd: cwd,
    });
    leadPriv.childRecords.set("worker-prog-4", {
      taskId: "task_prog_4",
      launchId: "launch_prog_4",
      name: "progress-worker",
      role: "implementer",
      profile: "default",
      engine: "pi",
      model: "pi:openai/gpt-5.4",
      startedAt: nowMs,
      cwd,
      leases: progLeases,
    });

    leadPriv.pendingKickoffIds.add("kickoff_crash_1");
    leadPriv.pendingKickoffOwners.set("kickoff_crash_1", "worker-crash-1");
    leadPriv.pendingKickoffIds.add("kickoff_still_running");
    leadPriv.pendingKickoffOwners.set("kickoff_still_running", "worker-other-running");

    // Healthy worker replies with explicit taskStatus="completed", then leaves bus.
    await healthyWorker.controller.send(healthyWorker.ctx, {
      targetSessionId: "lead-crash",
      mode: "reply",
      replyTo: "kickoff_ok_3",
      taskStatus: "completed",
      text: "Completed task_ok_3 cleanly.",
    });
    // Progress worker replies with taskStatus="working" checkpoint (NOT completed!).
    await workingWorker.controller.send(workingWorker.ctx, {
      targetSessionId: "lead-crash",
      mode: "reply",
      replyTo: "kickoff_prog_4",
      taskStatus: "working",
      text: "50% done on task_prog_4, still running...",
    });
    await vi.waitFor(() => {
      expect(lead.sentFollowUps.length).toBeGreaterThanOrEqual(2);
    });
    await healthyWorker.emitLifecycle("session_shutdown", { reason: "quit" });

    // Write structured 1:1 sandbox-worker-runner.py exit diagnostic for worker-crash-1 (older mtime),
    // PLUS a NEWER unrelated diagnostic with the SAME workerName ("pcb-router") but a DIFFERENT launchId,
    // PLUS an invalid schemaVersion=99 diagnostic AND a missing-schemaVersion diagnostic —
    // verify strict schemaVersion === 1 enforcement & identity-conflict veto pick launch_crash_1!
    const targetDiagPath = join(workerLogDir, "worker-20261216-120000-pcb-router.exit.json");
    const decoyNewerDiagPath = join(workerLogDir, "worker-20261216-120500-pcb-router.exit.json");
    const badSchemaDiagPath = join(workerLogDir, "launch_crash_1.exit.json");
    const missingSchemaDiagPath = join(workerLogDir, "worker-20261216-120700-launch_crash_1.exit.json");
    await writeFile(
      targetDiagPath,
      JSON.stringify({
        schemaVersion: 1,
        fileName: "worker-20261216-120000-pcb-router.log",
        workerName: "pcb-router",
        launchId: "launch_crash_1",
        sessionId: "worker-crash-1",
        exitCode: 78,
        signal: "SIGTERM",
        category: "auth_error",
        reason: "fatal_auth_stall",
        tailExcerpt: "Authorization: Bearer sk-crashleak1234567890\ntoken=raw-leak-777\nHTTP 401 Invalid API key",
        endedAt: "2026-12-16T12:00:05Z",
      }),
      "utf8",
    );
    await writeFile(
      decoyNewerDiagPath,
      JSON.stringify({
        schemaVersion: 1,
        fileName: "worker-20261216-120500-pcb-router.log",
        workerName: "pcb-router",
        launchId: "launch_unrelated_999",
        sessionId: "worker-other-999",
        exitCode: 137,
        signal: "SIGKILL",
        category: "worker_crashed",
        reason: "DECOY_WRONG_LAUNCH_MUST_NOT_MATCH",
        tailExcerpt: "DECOY_TAIL",
        endedAt: "2026-12-16T12:05:00Z",
      }),
      "utf8",
    );
    await writeFile(
      badSchemaDiagPath,
      JSON.stringify({
        schemaVersion: 99,
        fileName: "bad-schema.log",
        workerName: "pcb-router",
        launchId: "launch_crash_1",
        sessionId: "worker-crash-1",
        exitCode: 99,
        signal: null,
        category: "runtime_error",
        reason: "BAD_SCHEMA_MUST_BE_REJECTED",
        tailExcerpt: "BAD_SCHEMA_TAIL",
        endedAt: "2026-12-16T12:06:00Z",
      }),
      "utf8",
    );
    await writeFile(
      missingSchemaDiagPath,
      JSON.stringify({
        fileName: "missing-schema.log",
        workerName: "pcb-router",
        launchId: "launch_crash_1",
        sessionId: "worker-crash-1",
        exitCode: 88,
        signal: null,
        category: "runtime_error",
        reason: "MISSING_SCHEMA_MUST_BE_REJECTED",
        tailExcerpt: "MISSING_SCHEMA_TAIL",
        endedAt: "2026-12-16T12:07:00Z",
      }),
      "utf8",
    );
    const olderDate = new Date("2026-12-16T12:00:05Z");
    const newerDate = new Date("2026-12-16T12:05:00Z");
    const newestDate = new Date("2026-12-16T12:07:00Z");
    await utimes(targetDiagPath, olderDate, olderDate);
    await utimes(decoyNewerDiagPath, newerDate, newerDate);
    await utimes(missingSchemaDiagPath, newestDate, newestDate);

    // Advance virtual clock beyond the crash grace period, then abruptly tear down worker transports!
    nowMs += 5_000;
    await crashWorker.emitLifecycle("session_shutdown", { reason: "quit" });
    await disconnectWorker.emitLifecycle("session_shutdown", { reason: "quit" });
    await workingWorker.emitLifecycle("session_shutdown", { reason: "quit" });

    await vi.waitFor(
      () => {
        const contents = lead.sentFollowUps.map((f) => f.message.content);
        expect(
          contents.some((c) => c.includes("[SWARM_SIGNAL:WORKER_CRASHED category=worker_crashed exitCode=78]")),
        ).toBe(true);
        expect(
          contents.some(
            (c) =>
              c.includes("[SWARM_SIGNAL:WORKER_DISCONNECTED category=worker_disconnected]") &&
              c.includes("quiet-worker"),
          ),
        ).toBe(true);
        expect(
          contents.some(
            (c) =>
              c.includes("[SWARM_SIGNAL:WORKER_DISCONNECTED category=worker_disconnected]") &&
              c.includes("progress-worker"),
          ),
        ).toBe(true);
      },
      { timeout: 2_500 },
    );

    const crashAlert = lead.sentFollowUps.find((f) => f.message.content.includes("WORKER_CRASHED"));
    expect(crashAlert?.opts.triggerTurn).toBe(true);
    expect(crashAlert?.message.content).toContain("pcb-router");
    expect(crashAlert?.message.content).toContain("worker-crash-1");
    expect(crashAlert?.message.content).toContain("pi:kimi-coding/k3.1-pro");
    expect(crashAlert?.message.content).toContain("Released resource leases: gui:lceda");
    expect(crashAlert?.message.content).toContain("signal=SIGTERM");
    expect(crashAlert?.message.content).toContain("file=worker-20261216-120000-pcb-router.log");
    expect(crashAlert?.message.content).toContain("endedAt=2026-12-16T12:00:05Z");
    expect(crashAlert?.message.content).toContain("Bearer [REDACTED]");
    expect(crashAlert?.message.content).toContain("token=[REDACTED]");
    expect(crashAlert?.message.content).not.toContain("sk-crashleak1234567890");
    expect(crashAlert?.message.content).not.toContain("raw-leak-777");
    expect(crashAlert?.message.content).not.toContain("DECOY_WRONG_LAUNCH_MUST_NOT_MATCH");
    expect(crashAlert?.message.content).not.toContain("BAD_SCHEMA_MUST_BE_REJECTED");
    expect(crashAlert?.message.content).not.toContain("MISSING_SCHEMA_MUST_BE_REJECTED");

    const progDisconnectAlert = lead.sentFollowUps.find(
      (f) => f.message.content.includes("WORKER_DISCONNECTED") && f.message.content.includes("progress-worker"),
    );
    expect(progDisconnectAlert?.opts.triggerTurn).toBe(true);
    expect(progDisconnectAlert?.message.content).toContain("Released resource leases: gui:progress-lock");

    // Healthy worker that explicitly reported taskStatus="completed" MUST NOT produce any crash/disconnect alert,
    // yet its resource lease `gui:completed-lock` MUST still be released!
    expect(
      lead.sentFollowUps.some(
        (f) =>
          f.message.content.includes("healthy-worker") &&
          (f.message.content.includes("WORKER_CRASHED") || f.message.content.includes("WORKER_DISCONNECTED")),
      ),
    ).toBe(false);

    // Dead kickoff for crashed worker was cleared; unrelated pending kickoff stayed.
    expect(leadPriv.pendingKickoffIds.has("kickoff_crash_1")).toBe(false);
    expect(leadPriv.pendingKickoffIds.has("kickoff_still_running")).toBe(true);

    // Real filesystem resource leases for crashed, working-progress-crashed, AND completed-exited workers are ALL free!
    const verifierLeaseMgr = new ResourceLeaseManager({ baseDirectory: runtimeBase, pid: process.pid });
    const reacquired = await verifierLeaseMgr.acquireAll(
      [
        { id: "gui:lceda", concurrency: 1 },
        { id: "gui:progress-lock", concurrency: 1 },
        { id: "gui:completed-lock", concurrency: 1 },
      ],
      { leaseId: "verify_free" },
    );
    expect(reacquired).toHaveLength(3);
    await verifierLeaseMgr.releaseMany(reacquired);

    // Fatal auth rc=78 in .exit.json synced to provider-scoped circuit breaker in Lead's catalog.
    const cat = lead.controller.catalog(lead.ctx);
    const byRef = new Map(cat.models.entries.map((e) => [e.modelRef, e]));
    expect(byRef.get("pi:kimi-coding/k3.1-pro")?.sawAuthError).toBe(true);
    expect(byRef.get("pi:kimi-coding/k3.1-pro-highspeed")?.sawAuthError).toBe(true);

    // Never auto-redispatched any replacement worker.
    expect(lead.spawnMock).not.toHaveBeenCalled();

    // Ledger recorded run_failed for both worker_crashed and worker_disconnected.
    await lead.controller.flushLedger();
    const ledgerPath = join(cwd, ".pi", "agent-swarm", "ledger", "20261216.jsonl");
    const ledgerEntries = (await readFile(ledgerPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(ledgerEntries.some((e) => e.event === "run_failed" && e.error_class === "worker_crashed")).toBe(true);
    expect(ledgerEntries.some((e) => e.event === "run_failed" && e.error_class === "worker_disconnected")).toBe(true);
  });

  it("enforces uncompromising reviewer governance: prefers strong cross-family models, excludes weak/mini/flash/local models, and falls back to leader's strong model when all cross-family strong models are exhausted", async () => {
    const cwd = await makeTempDir("pi-swarm-rev-gov-cwd-");
    const runtimeBase = await makeTempDir("ps-rg-");
    const fixedClock = Date.UTC(2026, 11, 16, 13, 0, 0);

    const lead = createWiredSwarmNode({
      cwd,
      runtimeBaseDirectory: runtimeBase,
      sessionId: "lead-rev",
      model: { provider: "openai", id: "gpt-5.4", contextWindow: 400_000 },
      registryModels: [
        { provider: "openai", id: "gpt-5.4", contextWindow: 400_000 },
        { provider: "openai", id: "gpt-5-mini", contextWindow: 200_000 },
        { provider: "openai", id: "gpt-5-nano", contextWindow: 128_000 },
        { provider: "google", id: "gemini-3-flash", contextWindow: 1_000_000 },
        { provider: "google", id: "gemini-3-flash-lite", contextWindow: 1_000_000 },
        { provider: "qwen-local", id: "qwen3.8-flash", contextWindow: 131_072 },
        { provider: "kimi-coding", id: "k3.1-pro", contextWindow: 256_000 },
      ],
      clock: () => fixedClock,
    });
    await lead.emitLifecycle("session_start", { reason: "startup" });
    await lead.controller.startNewGroup(lead.ctx, false);
    lead.controller.setExternalRuntimeSnapshot({
      runtimeId: "agy",
      available: true,
      updatedAt: fixedClock,
      models: [
        { modelId: "claude-opus-5-5-high", contextWindow: 1_000_000 },
        { modelId: "claude-haiku-4-5", contextWindow: 200_000 },
        { modelId: "gemini-4-neon-high", contextWindow: 1_000_000 },
        { modelId: "gemini-4-neon-low", contextWindow: 1_000_000 },
      ],
    });
    // Enable external direct agy Lead on strong model claude-opus-5-5-high so we test same-family leader fallback too.
    lead.bus.emit(EXTERNAL_RUNTIME_EVENT, {
      type: "direct_state",
      runtimeId: "agy",
      sessionId: "lead-rev",
      active: true,
      model: "claude-opus-5-5-high",
      mode: "accept-edits",
    });

    const invite = (await lead.controller.snapshot()).invite as string;
    const implWorker = createWiredSwarmNode({
      cwd,
      runtimeBaseDirectory: runtimeBase,
      sessionId: "impl-1",
      sessionName: "opus-impl",
      environment: launchEnvelopeEnvironment({
        launchId: "launch_impl_1",
        kickoffCapability: "cap_impl_1",
        invite,
        parentSessionId: "lead-rev",
        role: "implementer",
        profile: "default",
        childName: "opus-impl",
        acceptsRequests: false,
      }),
      clock: () => fixedClock,
    });
    await implWorker.emitLifecycle("session_start", { reason: "startup" });

    const leadPriv = lead.controller as unknown as {
      childRecords: Map<string, Record<string, unknown>>;
    };
    leadPriv.childRecords.set("impl-1", {
      taskId: "task_rev_1",
      launchId: "launch_impl_1",
      name: "opus-impl",
      role: "implementer",
      profile: "default",
      engine: "agy",
      model: "agy:claude-opus-5-5-high",
      startedAt: fixedClock,
      cwd,
    });

    // Phase A: Cross-family strong models are available -> recommend strong cross-family models only (NO mini/flash/low/haiku/localFree).
    await implWorker.controller.send(implWorker.ctx, {
      targetSessionId: "lead-rev",
      mode: "reply",
      replyTo: "kickoff_rev_1",
      text: "Implemented patch v1 for task_rev_1.",
    });
    await vi.waitFor(() => {
      expect(lead.emittedExternal.some((e) => e.type === "direct_deliver")).toBe(true);
    });
    const firstDeliver = lead.emittedExternal.find(
      (e): e is Extract<ExternalRuntimeEventPayload, { type: "direct_deliver" }> => e.type === "direct_deliver",
    );
    expect(firstDeliver?.prompt).toContain("Recommended cross-family strong reviewer model(s):");
    expect(firstDeliver?.prompt).toContain("pi:openai/gpt-5.4");
    expect(firstDeliver?.prompt).toContain("pi:kimi-coding/k3.1-pro");
    expect(firstDeliver?.prompt).not.toContain("gpt-5-mini");
    expect(firstDeliver?.prompt).not.toContain("gpt-5-nano");
    expect(firstDeliver?.prompt).not.toContain("gemini-3-flash");
    expect(firstDeliver?.prompt).not.toContain("gemini-4-neon-low");
    expect(firstDeliver?.prompt).not.toContain("claude-haiku-4-5");
    expect(firstDeliver?.prompt).not.toContain("qwen3.8-flash");

    // Phase B: Exhaust ALL cross-family strong models (openai/gpt-5.4, kimi-coding/k3.1-pro, agy:gemini-4-neon-high)
    // while leaving mini/nano/flash/lite/low/haiku/localFree available.
    lead.controller.noteModelQuota("pi:openai/gpt-5.4");
    lead.controller.noteModelQuota("pi:kimi-coding/k3.1-pro");
    lead.controller.noteModelQuota("agy:gemini-4-neon-high");

    const beforeSecondDeliver = lead.emittedExternal.filter((e) => e.type === "direct_deliver").length;
    await implWorker.controller.send(implWorker.ctx, {
      targetSessionId: "lead-rev",
      mode: "reply",
      replyTo: "kickoff_rev_2",
      text: "Implemented patch v2 for task_rev_1.",
    });
    await vi.waitFor(() => {
      expect(lead.emittedExternal.filter((e) => e.type === "direct_deliver").length).toBeGreaterThan(
        beforeSecondDeliver,
      );
    });
    const secondDeliver = lead.emittedExternal
      .filter((e): e is Extract<ExternalRuntimeEventPayload, { type: "direct_deliver" }> => e.type === "direct_deliver")
      .at(-1);
    expect(secondDeliver?.prompt).toContain("All cross-family strong reviewer models are exhausted/unavailable");
    expect(secondDeliver?.prompt).toContain("do NOT downgrade to weak/mini/flash/local models");
    expect(secondDeliver?.prompt).toContain("agy:claude-opus-5-5-high");
    expect(secondDeliver?.prompt).not.toContain("gpt-5-mini");
    expect(secondDeliver?.prompt).not.toContain("gemini-3-flash");
    expect(secondDeliver?.prompt).not.toContain("gemini-4-neon-low");
    expect(secondDeliver?.prompt).not.toContain("claude-haiku-4-5");
    expect(secondDeliver?.prompt).not.toContain("qwen3.8-flash");

    // Verify backward-compatible signature of suggestCrossFamilyReviewerModels & resolveCrossFamilyReviewerModels directly.
    const weakOnlyCandidates = [
      { ref: "pi:openai/gpt-5-mini" },
      { ref: "pi:google/gemini-3-flash-lite" },
      { ref: "agy:gemini-4-neon-low" },
      { ref: "pi:qwen-local/qwen3.8-flash", localFree: true },
      { ref: "agy:claude-opus-5-5-high" },
    ];
    expect(suggestCrossFamilyReviewerModels("agy:claude-opus-5-5-high", weakOnlyCandidates)).toEqual([]);
    expect(
      resolveCrossFamilyReviewerModels("agy:claude-opus-5-5-high", weakOnlyCandidates, {
        leaderModelRef: "agy:claude-opus-5-5-high",
      }),
    ).toEqual({
      models: ["agy:claude-opus-5-5-high"],
      fallbackToLeaderModel: true,
    });
    // Ensure mkdir import is used cleanly via workspace artifacts check.
    await mkdir(join(cwd, ".pi"), { recursive: true });
  });

  it("consumes real sandbox-worker-runner.py rc=78 quota_exhausted .exit.json end-to-end via childHealthWatcher and triggers quota_exhausted (NOT auth_error) circuit breaker", async () => {
    const cwd = await makeTempDir("pi-swarm-sbx-cwd-");
    const runtimeBase = await makeTempDir("ps-sbx-");
    const workerLogDir = await makeTempDir("ps-sbx-logs-");
    let nowMs = Date.UTC(2026, 11, 16, 14, 0, 0);

    const logFile = join(workerLogDir, "worker-20261216-140000-quota-worker.log");
    const launcherFile = join(workerLogDir, "launch-quota.sh");
    await writeFile(
      launcherFile,
      [
        "#!/usr/bin/env bash",
        'export PI_SWARM_CHILD_NAME="quota-worker"',
        'export PI_SWARM_LAUNCH_ID="launch_sbx_quota_78"',
        'export PI_SWARM_SESSION_ID="worker-sbx-78"',
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      logFile,
      "HTTP 402 insufficient balance: quota exhausted for account (token=sbx-raw-secret-1234)\n",
      "utf8",
    );

    if (existsSync(SANDBOX_RUNNER_PATH)) {
      // Execute the real sandbox-worker-runner.py module to emit the genuine 1:1 .exit.json artifact!
      const pyScript = [
        "import importlib.util, sys",
        "spec = importlib.util.spec_from_file_location('sandbox_runner', sys.argv[1])",
        "mod = importlib.util.module_from_spec(spec)",
        "spec.loader.exec_module(mod)",
        "meta = mod.inspect_launcher(sys.argv[2])",
        "mod.write_exit_diagnostics(sys.argv[3], sys.argv[2], meta, exit_code=78, fatal_auth_snippet='402 insufficient balance: quota exhausted')",
      ].join("\n");
      await execFileAsync("python3", ["-c", pyScript, SANDBOX_RUNNER_PATH, launcherFile, logFile]);
    } else {
      // Fallback for environments where the external workstation repo is absent: emit exact 1:1 protocol file.
      await writeFile(
        join(workerLogDir, "worker-20261216-140000-quota-worker.exit.json"),
        JSON.stringify({
          schemaVersion: 1,
          fileName: "worker-20261216-140000-quota-worker.log",
          workerName: "quota-worker",
          launchId: "launch_sbx_quota_78",
          sessionId: "worker-sbx-78",
          exitCode: 78,
          signal: null,
          category: "quota_exhausted",
          reason: "fatal_auth_stall",
          tailExcerpt: "HTTP 402 insufficient balance: quota exhausted for account (token=[REDACTED])",
          endedAt: "2026-12-16T14:00:02Z",
        }),
        "utf8",
      );
    }

    // Verify the emitted .exit.json indeed has rc=78 + category="quota_exhausted" + reason="fatal_auth_stall".
    const emittedDiag = JSON.parse(
      await readFile(join(workerLogDir, "worker-20261216-140000-quota-worker.exit.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(emittedDiag.schemaVersion).toBe(1);
    expect(emittedDiag.exitCode).toBe(78);
    expect(emittedDiag.category).toBe("quota_exhausted");
    expect(emittedDiag.reason).toBe("fatal_auth_stall");

    const lead = createWiredSwarmNode({
      cwd,
      runtimeBaseDirectory: runtimeBase,
      sessionId: "lead-sbx",
      model: { provider: "openai", id: "gpt-5.4", contextWindow: 400_000 },
      registryModels: [
        { provider: "kimi-coding", id: "k3.1-pro", contextWindow: 256_000 },
        { provider: "kimi-coding", id: "k3.1-pro-highspeed", contextWindow: 256_000 },
        { provider: "openai", id: "gpt-5.4", contextWindow: 400_000 },
      ],
      environment: { IWB_WORKER_LOG_DIR: workerLogDir },
      childHealthCheckIntervalMs: 40,
      childCrashGraceMs: 20,
      clock: () => nowMs,
    });
    await lead.emitLifecycle("session_start", { reason: "startup" });
    await lead.controller.startNewGroup(lead.ctx, false);
    const invite = (await lead.controller.snapshot()).invite as string;

    const worker = createWiredSwarmNode({
      cwd,
      runtimeBaseDirectory: runtimeBase,
      sessionId: "worker-sbx-78",
      sessionName: "quota-worker",
      environment: launchEnvelopeEnvironment({
        launchId: "launch_sbx_quota_78",
        kickoffCapability: "cap_sbx_78",
        invite,
        parentSessionId: "lead-sbx",
        role: "implementer",
        profile: "default",
        childName: "quota-worker",
        acceptsRequests: false,
      }),
      clock: () => nowMs,
    });
    await worker.emitLifecycle("session_start", { reason: "startup" });

    const leadPriv = lead.controller as unknown as {
      childRecords: Map<string, Record<string, unknown>>;
    };
    leadPriv.childRecords.set("worker-sbx-78", {
      taskId: "task_sbx_78",
      launchId: "launch_sbx_quota_78",
      name: "quota-worker",
      role: "implementer",
      profile: "default",
      engine: "pi",
      model: "pi:kimi-coding/k3.1-pro",
      startedAt: nowMs,
      cwd,
    });

    nowMs += 5_000;
    await worker.emitLifecycle("session_shutdown", { reason: "quit" });

    await vi.waitFor(
      () => {
        expect(
          lead.sentFollowUps.some((f) =>
            f.message.content.includes("[SWARM_SIGNAL:WORKER_CRASHED category=worker_crashed exitCode=78]"),
          ),
        ).toBe(true);
      },
      { timeout: 2_500 },
    );

    const alert = lead.sentFollowUps.find((f) => f.message.content.includes("WORKER_CRASHED"));
    expect(alert?.message.content).toContain("category=quota_exhausted");
    expect(alert?.message.content).toContain("reason=fatal_auth_stall");
    expect(alert?.message.content).not.toContain("sbx-raw-secret-1234");

    // Critical assertion: rc=78 with category="quota_exhausted" MUST trigger quota_exhausted (NOT auth_error)!
    const cat = lead.controller.catalog(lead.ctx);
    const byRef = new Map(cat.models.entries.map((e) => [e.modelRef, e]));
    expect(byRef.get("pi:kimi-coding/k3.1-pro")?.sawQuota).toBe(true);
    expect(byRef.get("pi:kimi-coding/k3.1-pro")?.unavailableReason).toBe("quota_exhausted");
    expect(byRef.get("pi:kimi-coding/k3.1-pro")?.sawAuthError).toBeUndefined();
    expect(byRef.get("pi:kimi-coding/k3.1-pro-highspeed")?.sawQuota).toBe(true);
    expect(byRef.get("pi:kimi-coding/k3.1-pro-highspeed")?.unavailableReason).toBe("quota_exhausted");
    expect(byRef.get("pi:kimi-coding/k3.1-pro-highspeed")?.sawAuthError).toBeUndefined();
  });
});
