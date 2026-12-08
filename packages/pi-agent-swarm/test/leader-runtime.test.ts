import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, test, vi } from "vitest";
import { createMockContext as createBaseMockContext, createMockPi } from "../../../test/support.js";
import { initializeWorkerLineage, readWorkerLineage, withLineageLock } from "../src/context-recycling.js";
import { leaderHandoffBridge, registerLeaderHandoffSuccessor } from "../src/leader-handoff-bridge.js";
import {
  initializeLeaderLineage,
  LEADER_LINEAGES_DIRECTORY,
  type LeaderHandoffContent,
  leaderLineagePaths,
  publishLeaderHandoff,
  readLeaderLineage,
  transitionLeaderLineage,
} from "../src/leader-recycling.js";
import { LeaderRuntime } from "../src/leader-runtime.js";
import {
  getLeaderRestoreGate,
  markLeaderSessionRestore,
  registerLeaderRestoreGate,
  registerLeaderSessionActions,
} from "../src/leader-session-runtime.js";
import { createPiSwarmExtension } from "../src/pi-agent-swarm.js";
import type { SwarmMessage, SwarmPeerDescription } from "../src/protocol.js";
import { createInMemorySwarmSettingsRuntime } from "../src/settings.js";
import type { SwarmControllerDependencies } from "../src/swarm-controller.js";
import type { SwarmDeliveryAck, SwarmTransportOptions } from "../src/transport.js";

let defaultTestCwd: string | undefined;

beforeEach(async () => {
  defaultTestCwd = await mkdtemp(join(tmpdir(), "pi-swarm-leader-runtime-test-"));
});

afterEach(async () => {
  const dir = defaultTestCwd;
  defaultTestCwd = undefined;
  if (dir) await rm(dir, { recursive: true, force: true });
});

function createMockContext(overrides: Record<string, unknown> = {}) {
  return createBaseMockContext({ cwd: defaultTestCwd, ...overrides });
}

// Failure inventory: a lost staged token, duplicate settled delivery, ordinary-new cleanup,
// old-pi model restoration, missing parentSession, stale bridge consumption, lead.json deletion,
// failure to rejoin the group, and an unbounded successor kickoff must all fail visibly.
class FakeTransport {
  stopped = 0;
  started = false;
  readonly messages: SwarmMessage[] = [];
  constructor(
    readonly options: SwarmTransportOptions,
    private readonly directory: string,
  ) {}
  async start() {
    this.started = true;
  }
  async stop() {
    this.stopped += 1;
  }
  async listPeers(): Promise<SwarmPeerDescription[]> {
    return [];
  }
  async send(): Promise<SwarmDeliveryAck> {
    return { accepted: true, duplicate: false };
  }
  setAcceptsRequests(value: boolean) {
    this.options.peer.acceptsRequests = value;
  }
  setColor(color: string) {
    this.options.peer.color = color;
  }
  setName(name: string) {
    this.options.peer.name = name;
  }
  get peerDescription() {
    return { ...this.options.peer, endpointId: "a".repeat(24) };
  }
  get endpointManifest() {
    return {
      directory: this.directory,
      socketPath: join(this.directory, "endpoint.sock"),
      manifestPath: join(this.directory, "endpoint.json"),
    };
  }
}

function dependencies(directory: string, transports: FakeTransport[]): SwarmControllerDependencies {
  return {
    createTransport: (options) => {
      const transport = new FakeTransport(options, directory);
      transports.push(transport);
      return transport;
    },
    createExternal: () => ({
      assertAvailable: async () => "alacritty",
      spawnSplit: async () => ({ terminalId: "unused", version: "alacritty" }),
    }),
    resolveInvocation: () => ({ command: "/bin/pi", args: [] }),
    createLauncher: async () => ({ path: "/unused", command: "/unused", cleanup: async () => undefined }),
    realpath: async (value) => value,
    isDirectory: async () => true,
    now: () => 1_800_000_000_000,
    randomId: (prefix) => `${prefix}_1234567890abcdef`,
    sleep: async () => undefined,
    launchTimeoutMs: 100,
    environment: {},
  };
}

const handoff: LeaderHandoffContent = {
  originalObjective: "Keep the leader task running without repeating completed work.",
  currentState: "The current leader owns the task and control plane.",
  completedWork: "Completed the first implementation phase.",
  remainingWork: "Continue the remaining implementation.",
  modifiedFiles: "No files modified in this fixture.",
  verification: "Deterministic lifecycle fixture only.",
  decisions: "Use a same-window successor with an explicit parent session.",
  blocker: "None.",
  nextAction: "Read this handoff and continue the remaining implementation.",
  artifacts: [],
};

async function emit(
  mock: ReturnType<typeof createMockPi>,
  name: string,
  event: unknown,
  ctx: unknown,
): Promise<unknown[]> {
  const results: unknown[] = [];
  for (const handler of mock.events.get(name) ?? []) results.push(await handler(event, ctx));
  return results;
}

async function flushDeferredDispatch(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function recordingRestoreHost(calls: string[] = []) {
  return {
    preserveDeferredFollowUps: () => undefined,
    restoreLeaderControl: async () => {
      calls.push("restoreLeaderControl");
    },
    commitLeaderControl: async () => {
      calls.push("commitLeaderControl");
    },
  };
}

async function stageRuntimeRestore(
  directory: string,
  previousSessionId: string,
  successor: ExtensionContext,
  automatic = false,
) {
  const policy = {
    softContextPercent: 50,
    softContextTokens: 100_000,
    highWaterPercent: 75,
    maxReplacements: 3,
  };
  const lineageId = `leader-${previousSessionId}`;
  let lineage: Awaited<ReturnType<typeof readLeaderLineage>>;
  try {
    lineage = await readLeaderLineage(directory, lineageId);
  } catch {
    lineage = await initializeLeaderLineage({
      projectRoot: directory,
      lineageId,
      leaderSessionId: previousSessionId,
      originalObjective: handoff.originalObjective,
      policy,
    });
  }
  if (lineage.state === "failed") {
    lineage = await transitionLeaderLineage(directory, lineage.lineageId, "active", {
      expectedGeneration: lineage.currentGeneration,
    });
  }
  await transitionLeaderLineage(directory, lineage.lineageId, "handoff_pending", {
    expectedGeneration: lineage.currentGeneration,
  });
  const published = await publishLeaderHandoff({
    projectRoot: directory,
    lineageId: lineage.lineageId,
    generation: lineage.currentGeneration,
    content: handoff,
  });
  await transitionLeaderLineage(directory, lineage.lineageId, "replacing", {
    expectedGeneration: lineage.currentGeneration,
    patch: { policy },
  });
  const previousSessionFile = join(directory, `${previousSessionId}.jsonl`);
  const entry = leaderHandoffBridge.put({
    lineageId: lineage.lineageId,
    generation: lineage.currentGeneration,
    replacementCount: lineage.replacementCount,
    policy,
    handoffPath: published.handoffPath,
    previousSessionFile,
    previousSessionId,
    name: undefined,
    color: undefined,
    acceptsRequests: false,
    nextAction: handoff.nextAction,
    automatic,
  });
  registerLeaderHandoffSuccessor(
    successor.sessionManager,
    entry.token,
    previousSessionFile,
    entry.lineageId,
    entry.generation,
    previousSessionId,
  );
  return entry;
}

function enabledSettings(mode: "ask" | "auto" = "ask") {
  return createInMemorySwarmSettingsRuntime({
    leaderRecycling: {
      enabled: true,
      mode,
      softContextPercent: 50,
      softContextTokens: 100_000,
      highWaterPercent: 75,
      maxReplacements: 3,
    },
  });
}

test("leader advisory is a tail message with high-water deduplication and disabled settings are inert", async () => {
  const mock = createMockPi();
  const extension = createPiSwarmExtension({ settingsRuntime: enabledSettings() });
  extension(mock.pi);
  const context = createMockContext({
    mode: "tui",
    hasUI: true,
    model: { provider: "provider", id: "model" },
    sessionManager: {
      getSessionId: () => "leader-advisory",
      getSessionFile: () => "/tmp/leader-advisory.jsonl",
      getSessionName: () => undefined,
      getEntries: () => [],
      getBranch: () => [],
    },
    getContextUsage: () => ({ tokens: 100_000, contextWindow: 128_000, percent: 78.125 }),
  });
  await emit(mock, "session_start", { reason: "startup" }, context.ctx);
  const activate = mock.tools.find(({ name }) => name === "swarm_activate") as {
    execute(...args: unknown[]): Promise<unknown>;
  };
  await activate.execute(
    "act-1",
    { trigger: "user_requested", reason: "Test leader advisory" },
    undefined,
    undefined,
    context.ctx,
  );
  const event = { systemPrompt: "BASE-PROMPT", systemPromptOptions: {} };
  const [first] = (await emit(mock, "before_agent_start", event, context.ctx)) as [
    { systemPrompt?: string; message?: { customType?: string; content?: string; display?: boolean } }?,
  ];
  assert.equal(first?.systemPrompt, undefined);
  assert.equal(first?.message?.customType, "pi-agent-swarm:leader-advisory");
  assert.equal(first?.message?.display, false);
  assert.match(first?.message?.content ?? "", /Signals: .*high_water_context/u);
  assert.match(first?.message?.content ?? "", /priority=high/u);
  assert.equal(first?.message?.content?.includes("78.125"), false);
  const second = await emit(mock, "before_agent_start", event, context.ctx);
  assert.deepEqual(second, [undefined]);

  const disabledMock = createMockPi();
  createPiSwarmExtension()(disabledMock.pi);
  const disabled = await emit(disabledMock, "before_agent_start", event, context.ctx);
  assert.deepEqual(disabled, [undefined]);
});

test("low-pressure turns do not serialize large tool results", async () => {
  const mock = createMockPi();
  createPiSwarmExtension({ settingsRuntime: enabledSettings() })(mock.pi);
  const context = createMockContext({
    mode: "tui",
    hasUI: true,
    sessionManager: {
      getSessionId: () => "leader-low-pressure",
      getSessionFile: () => "/tmp/leader-low-pressure.jsonl",
      getSessionName: () => undefined,
      getEntries: () => [],
      getBranch: () => [
        {
          type: "message",
          message: {
            role: "toolResult",
            get content(): never {
              throw new Error("tool payload must not be read by the low-pressure prefilter");
            },
          },
        },
      ],
    },
    getContextUsage: () => ({ tokens: 1_000, contextWindow: 128_000, percent: 1 }),
  });
  await emit(mock, "session_start", { reason: "startup" }, context.ctx);
  const activate = mock.tools.find(({ name }) => name === "swarm_activate") as {
    execute(...args: unknown[]): Promise<unknown>;
  };
  await activate.execute(
    "act-2",
    { trigger: "user_requested", reason: "Test low-pressure leader prefilter" },
    undefined,
    undefined,
    context.ctx,
  );
  const result = await emit(
    mock,
    "before_agent_start",
    { systemPrompt: "BASE-PROMPT", systemPromptOptions: {} },
    context.ctx,
  );
  assert.deepEqual(result, [undefined]);
});

test("terminating handoff crosses real extension instances and restores model and lead control", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-leader-runtime-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const oldTransports: FakeTransport[] = [];
  const newTransports: FakeTransport[] = [];
  const oldMock = createMockPi({ thinkingLevel: "high" });
  const oldSessionManager = {
    getSessionId: () => "old-leader",
    getSessionFile: () => join(directory, "old.jsonl"),
    getSessionName: () => "Leader",
    getEntries: () => [],
    getBranch: () => [],
  };
  const oldContext = createMockContext({
    cwd: directory,
    mode: "tui",
    hasUI: true,
    model: { provider: "provider", id: "model" },
    thinkingLevel: "high",
    editorText: "unfinished draft",
    sessionFile: join(directory, "old.jsonl"),
    sessionManager: oldSessionManager,
  });
  createPiSwarmExtension({
    settingsRuntime: enabledSettings(),
    controllerDependencies: dependencies(directory, oldTransports),
  })(oldMock.pi);
  await emit(oldMock, "session_start", { reason: "startup" }, oldContext.ctx);
  const oldCommand = oldMock.commands.get("swarm") as {
    handler(args: string, ctx: unknown): Promise<void>;
  };
  await oldCommand.handler("start", oldContext.ctx);
  oldMock.rawPi.setSessionName("Leader");
  const tool = oldMock.tools.find(({ name }) => name === "leader_handoff") as {
    execute(
      id: string,
      args: LeaderHandoffContent,
      signal: AbortSignal,
      onUpdate: undefined,
      ctx: unknown,
    ): Promise<{
      terminate?: boolean;
      details?: { lineageId?: string; generation?: number };
    }>;
  };
  await initializeWorkerLineage({
    projectRoot: directory,
    launch: {
      lineageId: "lineage-worker",
      generation: 1,
      replacementCount: 0,
      policy: { taskProfile: "long", maxContextPercent: 50, maxReplacements: 3 },
    },
    leaderSessionId: "old-leader",
    workerSessionId: "worker-1",
    specification: { cwd: directory, name: "Worker", allowRequests: false },
  });
  const published = await tool.execute("call", handoff, new AbortController().signal, undefined, oldContext.ctx);
  assert.equal(published.terminate, true);
  assert.equal(published.details?.generation, 1);
  await emit(oldMock, "agent_settled", {}, oldContext.ctx);
  await flushDeferredDispatch();
  const applyMessages = oldMock.sentUserMessages.filter(({ text }) =>
    String(text).startsWith("/swarm handoff --apply "),
  );
  assert.equal(applyMessages.length, 1);
  const token = String(applyMessages[0]?.text).split(" ").at(-1);
  assert.ok(token);

  const newMock = createMockPi();
  createPiSwarmExtension({
    settingsRuntime: enabledSettings(),
    controllerDependencies: dependencies(directory, newTransports),
  })(newMock.pi);
  const setupMessages: string[] = [];
  const newSessionManager = {
    getSessionId: () => "new-leader",
    getSessionFile: () => join(directory, "new.jsonl"),
    getSessionName: () => undefined,
    getEntries: () => [],
    getBranch: () => [],
    appendCustomMessageEntry: (_type: string, content: string) => {
      setupMessages.push(content);
      return "setup-entry";
    },
  };
  const newContext = createMockContext({
    cwd: directory,
    mode: "tui",
    hasUI: true,
    model: { provider: "default", id: "default" },
    thinkingLevel: "medium",
    sessionFile: join(directory, "new.jsonl"),
    sessionManager: newSessionManager,
    modelRegistry: { find: (provider: string, id: string) => ({ provider, id }) },
  });
  const kickoffs: Array<{
    content: string;
    options?: { expandPromptTemplates?: boolean; deliverAs?: "steer" | "followUp" };
  }> = [];
  let waited = false;
  let parentSession: string | undefined;
  const commandContext = {
    ...(oldContext.ctx as unknown as Record<string, unknown>),
    waitForIdle: async () => {
      waited = true;
    },
    newSession: async (options: {
      parentSession?: string;
      setup(sm: unknown): Promise<void>;
      withSession(ctx: unknown): Promise<void>;
    }) => {
      parentSession = options.parentSession;
      assert.equal(waited, true);
      await emit(
        oldMock,
        "session_shutdown",
        { reason: "new", targetSessionFile: join(directory, "new.jsonl") },
        oldContext.ctx,
      );
      await options.setup(newSessionManager);
      await emit(
        newMock,
        "session_start",
        { reason: "new", previousSessionFile: join(directory, "old.jsonl") },
        newContext.ctx,
      );
      await options.withSession({
        ...(newContext.ctx as unknown as Record<string, unknown>),
        sendUserMessage: async (
          content: string,
          options?: { expandPromptTemplates?: boolean; deliverAs?: "steer" | "followUp" },
        ) => {
          // The successor may already be streaming (restored deferred replies); the kickoff must
          // therefore queue as a follow-up instead of throwing "Agent is already processing".
          kickoffs.push({ content, options });
        },
      });
      return { cancelled: false };
    },
  };
  await oldCommand.handler(`handoff --apply ${token}`, commandContext);

  assert.equal(parentSession, join(directory, "old.jsonl"));
  assert.equal((await readWorkerLineage(directory, "lineage-worker")).leaderSessionId, "new-leader");
  assert.equal(oldTransports[0]?.stopped, 1);
  assert.equal(newTransports[0]?.started, true);
  assert.equal(newTransports[0]?.options.group.id, oldTransports[0]?.options.group.id);
  assert.deepEqual(newMock.setModels[0], { provider: "provider", id: "model" });
  assert.deepEqual(newMock.thinkingLevels, ["high"]);
  assert.equal(newMock.sessionName, "Leader");
  assert.equal(newContext.editorText, "unfinished draft");
  assert.equal(setupMessages.length, 1);
  assert.match(setupMessages[0] ?? "", /Original objective and constraints/u);
  assert.equal(kickoffs.length, 1);
  assert.match(kickoffs[0]?.content ?? "", /exact next action/iu);
  assert.equal(kickoffs[0]?.options?.expandPromptTemplates, false);
  assert.equal(kickoffs[0]?.options?.deliverAs, "followUp");
  const lineage = await readLeaderLineage(directory, published.details?.lineageId ?? "");
  assert.equal(lineage.state, "active");
  assert.equal(lineage.currentGeneration, 2);
  assert.equal(lineage.replacementCount, 1);
  assert.equal(lineage.leaderSessionId, "new-leader");
  await assert.rejects(oldCommand.handler(`handoff --apply ${token}`, commandContext), /unknown|expired/iu);
  assert.equal((await readLeaderLineage(directory, published.details?.lineageId ?? "")).state, "active");
  const lead = JSON.parse(await readFile(join(directory, "lead.json"), "utf8")) as { sessionId: string };
  assert.equal(lead.sessionId, "new-leader");
});

test("an expired restore bridge entry still fails the registered lineage", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-leader-expired-restore-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const lineage = await initializeLeaderLineage({
    projectRoot: directory,
    lineageId: "leader_expired_restore",
    leaderSessionId: "old-leader",
    originalObjective: handoff.originalObjective,
    policy: {},
  });
  const mock = createMockPi();
  const calls: string[] = [];
  const runtime = new LeaderRuntime(mock.pi, enabledSettings(), {
    isCurrent: () => true,
    leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
    ...recordingRestoreHost(calls),
  });
  const context = createMockContext({ cwd: directory, hasUI: true });
  const sessionManager = (context.ctx as unknown as ExtensionContext).sessionManager;
  registerLeaderHandoffSuccessor(sessionManager, "expired-token", "/tmp/old-leader.jsonl", lineage.lineageId, 1);
  assert.equal(await runtime.restore(context.ctx, "/tmp/old-leader.jsonl"), "failed");
  // An expired entry fails before any host recovery step runs.
  assert.deepEqual(calls, []);
  assert.equal((await readLeaderLineage(directory, lineage.lineageId)).state, "failed");
  assert.ok(context.notifications.some((entry) => /unknown or expired/iu.test(entry.message)));
});

test("a successor handoff verification failure commits failed at the predecessor generation", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-leader-restore-verify-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const mock = createMockPi();
  const calls: string[] = [];
  const runtime = new LeaderRuntime(mock.pi, enabledSettings(), {
    isCurrent: () => true,
    leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
    ...recordingRestoreHost(calls),
  });
  const previousSessionFile = join(directory, "old-leader.jsonl");
  const previous = createMockContext({
    cwd: directory,
    hasUI: true,
    sessionFile: previousSessionFile,
    sessionManager: {
      getSessionId: () => "restore-verify-old-leader",
      getSessionFile: () => previousSessionFile,
      getSessionName: () => "Leader",
      getEntries: () => [],
      getBranch: () => [],
    },
  });
  const published = await runtime.publish(handoff, previous.ctx);
  const staged = (runtime as unknown as { staged: { entry: { token: string; handoffPath: string } } }).staged.entry;
  await writeFile(staged.handoffPath, "incomplete handoff", "utf8");
  const successor = createMockContext({ cwd: directory, hasUI: true });
  registerLeaderHandoffSuccessor(
    (successor.ctx as unknown as ExtensionContext).sessionManager,
    staged.token,
    previousSessionFile,
    published.lineageId,
    published.generation,
  );
  assert.equal(await runtime.restore(successor.ctx, previousSessionFile), "failed");
  // Handoff verification fails before any host recovery step touches the control plane.
  assert.deepEqual(calls, []);
  const lineage = await readLeaderLineage(directory, published.lineageId);
  assert.equal(lineage.state, "failed");
  assert.equal(lineage.currentGeneration, 1);
  assert.equal(lineage.replacementCount, 0);
});

test("reset consumes the bridge and the next publish reuses one replacing lineage with its budget", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-leader-reset-bridge-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const mock = createMockPi();
  const runtime = new LeaderRuntime(mock.pi, enabledSettings(), {
    isCurrent: () => true,
    leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
    ...recordingRestoreHost(),
  });
  const sessionFile = join(directory, "leader.jsonl");
  const context = createMockContext({
    cwd: directory,
    hasUI: true,
    sessionFile,
    sessionManager: {
      getSessionId: () => "leader-reset-bridge",
      getSessionFile: () => sessionFile,
      getSessionName: () => "Leader",
      getEntries: () => [],
      getBranch: () => [],
    },
  });
  const initialized = await initializeLeaderLineage({
    projectRoot: directory,
    lineageId: "leader-reset-bridge",
    leaderSessionId: "leader-reset-bridge",
    originalObjective: handoff.originalObjective,
    policy: {},
  });
  await writeFile(
    leaderLineagePaths(directory, initialized.lineageId, 1).lineagePath,
    JSON.stringify({ ...initialized, currentGeneration: 3, replacementCount: 2 }),
    "utf8",
  );
  const first = await runtime.publish(handoff, context.ctx);
  await runtime.agentSettled(context.ctx);
  await flushDeferredDispatch();
  const token = String(mock.sentUserMessages.at(-1)?.text).split(" ").at(-1) ?? "";
  assert.ok(leaderHandoffBridge.peek(token, sessionFile));
  runtime.reset();
  assert.equal(leaderHandoffBridge.peek(token, sessionFile), undefined);
  const second = await runtime.publish(handoff, context.ctx);
  assert.equal(second.lineageId, first.lineageId);
  assert.equal(second.generation, 3);
  const reused = await readLeaderLineage(directory, first.lineageId);
  assert.equal(reused.state, "replacing");
  assert.equal(reused.currentGeneration, 3);
  assert.equal(reused.replacementCount, 2);
  assert.deepEqual(await readdir(join(directory, LEADER_LINEAGES_DIRECTORY)), [first.lineageId]);
  const secondToken = (runtime as unknown as { staged: { entry: { token: string } } }).staged.entry.token;
  leaderHandoffBridge.take(secondToken, sessionFile);
  runtime.reset();
});

test("apply delivery watchdog retries once then releases a frozen predecessor", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-apply-watchdog-retry-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  vi.useFakeTimers();
  t.onTestFinished(() => {
    vi.useRealTimers();
  });
  const mock = createMockPi();
  const runtime = new LeaderRuntime(mock.pi, enabledSettings(), {
    isCurrent: () => true,
    leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
    ...recordingRestoreHost(),
  });
  const sessionFile = join(directory, "leader.jsonl");
  const context = createMockContext({
    cwd: directory,
    hasUI: true,
    sessionFile,
    sessionManager: {
      getSessionId: () => "apply-watchdog-leader",
      getSessionFile: () => sessionFile,
      getSessionName: () => "Leader",
      getEntries: () => [],
      getBranch: () => [],
    },
  });
  const published = await runtime.publish(handoff, context.ctx);
  await runtime.agentSettled(context.ctx);
  await vi.advanceTimersByTimeAsync(0);
  assert.equal(mock.sentUserMessages.length, 1);
  await vi.advanceTimersByTimeAsync(12_000);
  await vi.advanceTimersByTimeAsync(1);
  assert.equal(
    mock.sentUserMessages.length,
    2,
    JSON.stringify({
      staged: (runtime as unknown as { staged: unknown }).staged,
      notifications: context.notifications,
    }),
  );
  const stagedAfterRetry = (runtime as unknown as { staged: { entry: { token: string; previousSessionFile: string } } })
    .staged;
  // The bridge token must outlive both watchdog windows, otherwise the retry cannot be consumed.
  assert.ok(leaderHandoffBridge.peek(stagedAfterRetry.entry.token, stagedAfterRetry.entry.previousSessionFile));
  await vi.advanceTimersByTimeAsync(12_000);
  assert.equal(mock.sentUserMessages.length, 2);
  assert.equal((runtime as unknown as { staged: unknown }).staged, undefined);
  assert.equal(runtime.beforeToolCall({ toolName: "edit", toolCallId: "released-edit" } as never), undefined);
  vi.useRealTimers();
  await vi.waitFor(async () => {
    assert.equal((await readLeaderLineage(directory, published.lineageId)).state, "failed");
  });
  const lineage = await readLeaderLineage(directory, published.lineageId);
  assert.equal(lineage.state, "failed");
  assert.equal(lineage.replacementCount, 0);
  assert.ok(context.notifications.some((entry) => /exhausted 2 attempts/iu.test(entry.message)));
});

test("leader_handoff rejects a non-lead session before touching storage", async () => {
  const mock = createMockPi();
  const runtime = new LeaderRuntime(mock.pi, enabledSettings(), {
    isCurrent: () => true,
    leaderSnapshot: () => ({
      isLead: false,
      pendingKickoffIds: [],
      acceptsRequests: false,
    }),
    ...recordingRestoreHost(),
  });
  const context = createMockContext({ cwd: "/tmp/non-leader" });
  await assert.rejects(runtime.publish(handoff, context.ctx), /only in the lead session/iu);
});

test("leader handoff preserves in-flight evidence within the UTF-8 field limit", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-leader-evidence-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const mock = createMockPi();
  const runtime = new LeaderRuntime(mock.pi, enabledSettings(), {
    isCurrent: () => true,
    leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: ["worker-in-flight"], acceptsRequests: false }),
    ...recordingRestoreHost(),
  });
  const sessionFile = join(directory, "leader.jsonl");
  const context = createMockContext({
    cwd: directory,
    sessionFile,
    sessionManager: {
      getSessionId: () => "leader-large-state",
      getSessionFile: () => sessionFile,
      getSessionName: () => "Leader",
      getEntries: () => [],
      getBranch: () => [],
    },
  });
  const published = await runtime.publish({ ...handoff, currentState: "界".repeat(3_000) }, context.ctx);
  const lineage = await readLeaderLineage(directory, published.lineageId);
  const document = await readFile(lineage.currentHandoffPath ?? "", "utf8");
  assert.match(document, /Current state truncated to preserve in-flight worker evidence/u);
  assert.match(document, /worker-in-flight/u);
  await runtime.agentSettled(context.ctx);
  await flushDeferredDispatch();
  const token = String(mock.sentUserMessages.at(-1)?.text).split(" ").at(-1) ?? "";
  leaderHandoffBridge.take(token, sessionFile);
});

test("apply failure consumes the staged token, marks the lineage failed, and permits a fresh handoff", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-leader-failed-apply-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const mock = createMockPi();
  const runtime = new LeaderRuntime(mock.pi, enabledSettings(), {
    isCurrent: () => true,
    leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
    ...recordingRestoreHost(),
  });
  const sessionFile = join(directory, "leader.jsonl");
  const context = createMockContext({
    cwd: directory,
    sessionFile,
    sessionManager: {
      getSessionId: () => "leader-failed-apply",
      getSessionFile: () => sessionFile,
      getSessionName: () => "Leader",
      getEntries: () => [],
      getBranch: () => [],
    },
  });
  const first = await runtime.publish(handoff, context.ctx);
  await runtime.agentSettled(context.ctx);
  await flushDeferredDispatch();
  const token = String(mock.sentUserMessages.at(-1)?.text).split(" ").at(-1) ?? "";
  await assert.rejects(
    runtime.handoffCommand(`--apply ${token}`, {
      ...(context.ctx as unknown as Record<string, unknown>),
      waitForIdle: async () => {
        throw new Error("idle failed");
      },
    } as unknown as ExtensionCommandContext),
    /idle failed/u,
  );
  assert.equal((await readLeaderLineage(directory, first.lineageId)).state, "failed");
  assert.equal(leaderHandoffBridge.peek(token, sessionFile), undefined);
  const second = await runtime.publish(handoff, context.ctx);
  assert.equal(second.lineageId, first.lineageId);
  await runtime.agentSettled(context.ctx);
  await flushDeferredDispatch();
  const secondToken = String(mock.sentUserMessages.at(-1)?.text).split(" ").at(-1) ?? "";
  leaderHandoffBridge.take(secondToken, sessionFile);
});

test("concurrent apply is rejected before a second session replacement", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-leader-apply-reentry-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const mock = createMockPi();
  const runtime = new LeaderRuntime(mock.pi, enabledSettings(), {
    isCurrent: () => true,
    leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
    ...recordingRestoreHost(),
  });
  const sessionFile = join(directory, "old-leader.jsonl");
  const context = createMockContext({
    cwd: directory,
    hasUI: true,
    sessionFile,
    sessionManager: {
      getSessionId: () => "apply-reentry-leader",
      getSessionFile: () => sessionFile,
      getSessionName: () => "Leader",
      getEntries: () => [],
      getBranch: () => [],
    },
  });
  const staged = await runtime.publish(handoff, context.ctx);
  const token = (runtime as unknown as { staged: { entry: { token: string } } }).staged.entry.token;
  let newSessionCalls = 0;
  const applyContext = {
    ...(context.ctx as unknown as Record<string, unknown>),
    waitForIdle: async () => undefined,
    newSession: async (options: { withSession(ctx: unknown): Promise<void> }) => {
      newSessionCalls += 1;
      const newSessionManager = { appendCustomMessageEntry: () => "entry" };
      registerLeaderSessionActions(newSessionManager, createMockPi().pi);
      markLeaderSessionRestore(newSessionManager, true);
      await options.withSession({
        ...(context.ctx as unknown as Record<string, unknown>),
        sessionManager: newSessionManager,
        sendUserMessage: () => Promise.resolve(),
      });
      return { cancelled: false };
    },
  } as unknown as ExtensionCommandContext;
  const first = runtime.handoffCommand(`--apply ${token}`, applyContext).then(
    () => undefined,
    (error) => error as Error,
  );
  await assert.rejects(runtime.handoffCommand(`--apply ${token}`, applyContext), /already in progress/iu);
  assert.equal(await first, undefined);
  assert.equal(newSessionCalls, 1);
  assert.equal((await readLeaderLineage(directory, staged.lineageId)).state, "replacing");
});

test("a 35 second idle wait does not expire the staged successor bridge", async (t) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  t.onTestFinished(() => {
    vi.useRealTimers();
  });
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-leader-apply-ttl-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const mock = createMockPi();
  const runtime = new LeaderRuntime(mock.pi, enabledSettings(), {
    isCurrent: () => true,
    leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
    ...recordingRestoreHost(),
  });
  const sessionFile = join(directory, "old-leader.jsonl");
  const context = createMockContext({
    cwd: directory,
    hasUI: true,
    sessionFile,
    sessionManager: {
      getSessionId: () => "apply-ttl-leader",
      getSessionFile: () => sessionFile,
      getSessionName: () => "Leader",
      getEntries: () => [],
      getBranch: () => [],
    },
  });
  const staged = await runtime.publish(handoff, context.ctx);
  const token = (runtime as unknown as { staged: { entry: { token: string } } }).staged.entry.token;
  let newSessionCalls = 0;
  const applyContext = {
    ...(context.ctx as unknown as Record<string, unknown>),
    newSession: async (options: { withSession(ctx: unknown): Promise<void> }) => {
      newSessionCalls += 1;
      const newSessionManager = { appendCustomMessageEntry: () => "entry" };
      registerLeaderSessionActions(newSessionManager, createMockPi().pi);
      markLeaderSessionRestore(newSessionManager, true);
      await options.withSession({
        ...(context.ctx as unknown as Record<string, unknown>),
        sessionManager: newSessionManager,
        sendUserMessage: () => Promise.resolve(),
      });
      return { cancelled: false };
    },
  } as unknown as ExtensionCommandContext;
  const applying = runtime.handoffCommand(`--apply ${token}`, applyContext);
  await vi.advanceTimersByTimeAsync(35_000);
  await applying;
  assert.equal(newSessionCalls, 1);
  assert.equal((await readLeaderLineage(directory, staged.lineageId)).state, "replacing");
});

test("a missing handoff file fails before newSession and releases the predecessor for retry", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-leader-missing-handoff-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const mock = createMockPi();
  const replayed: SwarmMessage[] = [];
  const runtime = new LeaderRuntime(mock.pi, enabledSettings(), {
    isCurrent: () => true,
    leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
    ...recordingRestoreHost(),
    replayDeferredFollowUps: (_ctx, messages) => replayed.push(...messages),
  });
  const sessionFile = join(directory, "leader.jsonl");
  const context = createMockContext({
    cwd: directory,
    hasUI: true,
    sessionFile,
    sessionManager: {
      getSessionId: () => "leader-missing-handoff",
      getSessionFile: () => sessionFile,
      getSessionName: () => "Leader",
      getEntries: () => [],
      getBranch: () => [],
    },
  });
  const published = await runtime.publish(handoff, context.ctx);
  const deferred: SwarmMessage = {
    id: "already-acked",
    fromSessionId: "worker-a",
    toSessionId: "leader-missing-handoff",
    mode: "reply",
    text: "Replay me after the failed apply",
    issuedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
  };
  (runtime as unknown as { staged: { entry: { deferredFollowUps: SwarmMessage[] } } }).staged.entry.deferredFollowUps =
    [deferred];
  await assert.rejects(runtime.handoffCommand("", context.ctx), /already staged|being applied/iu);
  assert.deepEqual(runtime.beforeToolCall({ toolName: "edit", toolCallId: "late-edit" } as never), {
    block: true,
    terminate: true,
    reason: "The leader handoff is already finalized; no more tools may change the predecessor workspace.",
  });
  await runtime.agentSettled(context.ctx);
  await flushDeferredDispatch();
  const token = String(mock.sentUserMessages.at(-1)?.text).split(" ").at(-1) ?? "";
  const lineage = await readLeaderLineage(directory, published.lineageId);
  await rm(lineage.currentHandoffPath ?? "");
  let newSessionCalls = 0;
  await assert.rejects(
    runtime.handoffCommand(`--apply ${token}`, {
      ...(context.ctx as unknown as Record<string, unknown>),
      waitForIdle: async () => undefined,
      newSession: async () => {
        newSessionCalls += 1;
        throw new Error("newSession must not be reached");
      },
    } as unknown as ExtensionCommandContext),
    /Cannot apply leader handoff/iu,
  );
  assert.equal(newSessionCalls, 0);
  assert.equal((await readLeaderLineage(directory, published.lineageId)).state, "failed");
  assert.equal(leaderHandoffBridge.peek(token, sessionFile), undefined);
  assert.deepEqual(replayed, [deferred]);
  assert.equal(runtime.beforeToolCall({ toolName: "edit", toolCallId: "recovered-edit" } as never), undefined);
  const retry = await runtime.publish(handoff, context.ctx);
  assert.equal(retry.lineageId, published.lineageId);
  assert.equal(retry.generation, published.generation);
  const retryToken = (runtime as unknown as { staged: { entry: { token: string } } }).staged.entry.token;
  leaderHandoffBridge.take(retryToken, sessionFile);
  runtime.reset();
});

test("apply failure closes the defer gate before the lineage transition awaits its lock", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-apply-ack-window-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const runtime = new LeaderRuntime(createMockPi().pi, enabledSettings(), {
    isCurrent: () => true,
    leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
    ...recordingRestoreHost(),
  });
  const sessionFile = join(directory, "leader.jsonl");
  const context = createMockContext({
    cwd: directory,
    sessionFile,
    sessionManager: {
      getSessionId: () => "ack-window-leader",
      getSessionFile: () => sessionFile,
      getSessionName: () => "Leader",
      getEntries: () => [],
      getBranch: () => [],
    },
  });
  const staged = await runtime.publish(handoff, context.ctx);
  const token = (runtime as unknown as { staged: { entry: { token: string } } }).staged.entry.token;
  await rm(staged.handoffPath);
  let applying!: Promise<unknown>;
  await withLineageLock(directory, staged.lineageId, async () => {
    applying = runtime.handoffCommand(`--apply ${token}`, context.ctx).catch((error) => error);
    await vi.waitFor(() => assert.equal(runtime.shouldDeferFollowUp(), false));
    assert.throws(
      () =>
        runtime.deferFollowUp({
          id: "not-acked-during-transition",
          fromSessionId: "worker-a",
          toSessionId: "ack-window-leader",
          mode: "reply",
          text: "Reject instead of acknowledging into a cleared staged entry",
          issuedAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        }),
      /no longer accepting deferred follow-ups/iu,
    );
  });
  assert.match(String(await applying), /Cannot apply leader handoff/iu);
  assert.equal((await readLeaderLineage(directory, staged.lineageId)).state, "failed");
  runtime.reset();
});

test("a successor that never reaches withSession releases the predecessor tools", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-successor-not-initialized-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const runtime = new LeaderRuntime(createMockPi().pi, enabledSettings(), {
    isCurrent: () => true,
    leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
    ...recordingRestoreHost(),
  });
  const sessionFile = join(directory, "leader.jsonl");
  const context = createMockContext({
    cwd: directory,
    sessionFile,
    sessionManager: {
      getSessionId: () => "uninitialized-successor-leader",
      getSessionFile: () => sessionFile,
      getSessionName: () => "Leader",
      getEntries: () => [],
      getBranch: () => [],
    },
  });
  const staged = await runtime.publish(handoff, context.ctx);
  const token = (runtime as unknown as { staged: { entry: { token: string } } }).staged.entry.token;
  await assert.rejects(
    runtime.handoffCommand(`--apply ${token}`, {
      ...(context.ctx as unknown as Record<string, unknown>),
      waitForIdle: async () => undefined,
      newSession: async () => ({ cancelled: false }),
    } as unknown as ExtensionCommandContext),
    /without initializing the successor/iu,
  );
  assert.equal(runtime.beforeToolCall({ toolName: "edit", toolCallId: "released-edit" } as never), undefined);
  assert.equal(runtime.shouldDeferFollowUp(), false);
  assert.equal((await readLeaderLineage(directory, staged.lineageId)).state, "failed");
  assert.equal(leaderHandoffBridge.peek(token, sessionFile), undefined);
  runtime.reset();
});

test("an unknown apply token is rejected without disturbing staged ownership or failing the replacing lineage", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-leader-unknown-staged-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const mock = createMockPi();
  const runtime = new LeaderRuntime(mock.pi, enabledSettings(), {
    isCurrent: () => true,
    leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
    ...recordingRestoreHost(),
  });
  const sessionFile = join(directory, "leader.jsonl");
  const context = createMockContext({
    cwd: directory,
    sessionManager: {
      getSessionId: () => "unknown-staged-leader",
      getSessionFile: () => sessionFile,
      getSessionName: () => "Leader",
      getEntries: () => [],
      getBranch: () => [],
    },
  });
  const first = await runtime.publish(handoff, context.ctx);
  const stagedToken = (runtime as unknown as { staged: { entry: { token: string } } }).staged.entry.token;
  await assert.rejects(runtime.handoffCommand("--apply not-the-staged-token", context.ctx), /unknown|expired/iu);
  assert.equal(runtime.isHandoffInProgress(), true);
  assert.equal((await readLeaderLineage(directory, first.lineageId)).state, "replacing");
  assert.equal(leaderHandoffBridge.peek(stagedToken, sessionFile)?.token, stagedToken);
  leaderHandoffBridge.take(stagedToken, sessionFile);
  runtime.reset();
});

test("withSession model and kickoff failures notify without rejecting or awaiting the successor run", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-leader-model-failure-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const mock = createMockPi();
  const runtime = new LeaderRuntime(mock.pi, enabledSettings(), {
    isCurrent: () => true,
    leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
    ...recordingRestoreHost(),
  });
  const sessionFile = join(directory, "leader.jsonl");
  const context = createMockContext({
    cwd: directory,
    hasUI: true,
    editorText: "unfinished draft",
    model: { provider: "missing-provider", id: "missing-model" },
    sessionFile,
    sessionManager: {
      getSessionId: () => "leader-model-failure",
      getSessionFile: () => sessionFile,
      getSessionName: () => "Leader",
      getEntries: () => [],
      getBranch: () => [],
    },
  });
  await runtime.publish(handoff, context.ctx);
  await runtime.agentSettled(context.ctx);
  await flushDeferredDispatch();
  const token = String(mock.sentUserMessages.at(-1)?.text).split(" ").at(-1) ?? "";
  const newMock = createMockPi();
  const newSessionManager = {
    appendCustomMessageEntry: () => "entry",
  };
  registerLeaderSessionActions(newSessionManager, newMock.pi);
  newMock.rawPi.setThinkingLevel = () => {
    throw new Error("thinking failed");
  };
  markLeaderSessionRestore(newSessionManager, true);
  let rejectKickoff: ((error: Error) => void) | undefined;
  await runtime.handoffCommand(`--apply ${token}`, {
    ...(context.ctx as unknown as Record<string, unknown>),
    waitForIdle: async () => undefined,
    newSession: async (options: {
      setup(sessionManager: unknown): Promise<void>;
      withSession(ctx: unknown): Promise<void>;
    }) => {
      await options.setup(newSessionManager);
      await options.withSession({
        ...(context.ctx as unknown as Record<string, unknown>),
        hasUI: true,
        sessionManager: newSessionManager,
        modelRegistry: { find: () => undefined },
        ui: {
          ...(Reflect.get(context.ctx, "ui") as Record<string, unknown>),
          getEditorText: () => {
            throw new Error("draft failed");
          },
        },
        sendUserMessage: () =>
          new Promise<void>((_resolve, reject) => {
            rejectKickoff = reject;
          }),
      });
      return { cancelled: false };
    },
  } as unknown as ExtensionCommandContext);
  assert.equal(newMock.setModels.length, 0);
  assert.ok(context.notifications.some((entry) => /Could not restore leader model.*unavailable/iu.test(entry.message)));
  assert.ok(context.notifications.some((entry) => /thinking level.*thinking failed/iu.test(entry.message)));
  assert.ok(context.notifications.some((entry) => /editor draft.*draft failed/iu.test(entry.message)));
  assert.equal(typeof rejectKickoff, "function");
  rejectKickoff?.(new Error("successor provider failed"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(context.notifications.some((entry) => /kickoff failed.*successor provider failed/iu.test(entry.message)));
  leaderHandoffBridge.take(token, sessionFile);
});

test("a hanging model restore times out and still completes successor kickoff", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-leader-model-timeout-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const mock = createMockPi();
  const runtime = new LeaderRuntime(mock.pi, enabledSettings(), {
    isCurrent: () => true,
    leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
    ...recordingRestoreHost(),
  });
  const sessionFile = join(directory, "leader.jsonl");
  const context = createMockContext({
    cwd: directory,
    hasUI: true,
    model: { provider: "provider", id: "model" },
    sessionFile,
    sessionManager: {
      getSessionId: () => "leader-model-timeout",
      getSessionFile: () => sessionFile,
      getSessionName: () => "Leader",
      getEntries: () => [],
      getBranch: () => [],
    },
  });
  await runtime.publish(handoff, context.ctx);
  await runtime.agentSettled(context.ctx);
  await flushDeferredDispatch();
  const token = String(mock.sentUserMessages.at(-1)?.text).split(" ").at(-1) ?? "";
  const newMock = createMockPi();
  const newSessionManager = { appendCustomMessageEntry: () => "entry" };
  registerLeaderSessionActions(newSessionManager, newMock.pi);
  let announceModelStart: (() => void) | undefined;
  const modelStarted = new Promise<void>((resolve) => {
    announceModelStart = resolve;
  });
  newMock.rawPi.setModel = () => {
    announceModelStart?.();
    return new Promise<boolean>(() => undefined);
  };
  let kickoffs = 0;
  const nativeSetTimeout = globalThis.setTimeout;
  let fireModelTimeout: (() => void) | undefined;
  const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
    callback: () => void,
    delay?: number,
  ) => {
    if (delay === 10_000) {
      fireModelTimeout = callback;
      return nativeSetTimeout(() => undefined, 60_000);
    }
    return nativeSetTimeout(callback, delay);
  }) as typeof setTimeout);
  t.onTestFinished(() => {
    setTimeoutSpy.mockRestore();
  });
  const applying = runtime.handoffCommand(`--apply ${token}`, {
    ...(context.ctx as unknown as Record<string, unknown>),
    waitForIdle: async () => undefined,
    newSession: async (options: {
      setup(sessionManager: unknown): Promise<void>;
      withSession(ctx: unknown): Promise<void>;
    }) => {
      await options.setup(newSessionManager);
      // The real session_start restore marks readiness; this focused newSession double emulates that boundary.
      markLeaderSessionRestore(newSessionManager, true);
      await options.withSession({
        ...(context.ctx as unknown as Record<string, unknown>),
        sessionManager: newSessionManager,
        modelRegistry: { find: (provider: string, id: string) => ({ provider, id }) },
        sendUserMessage: () => {
          kickoffs += 1;
          return Promise.resolve();
        },
      });
      return { cancelled: false };
    },
  } as unknown as ExtensionCommandContext);
  await modelStarted;
  assert.equal(typeof fireModelTimeout, "function");
  fireModelTimeout?.();
  await applying;
  assert.equal(kickoffs, 1, JSON.stringify(context.notifications));
  assert.ok(context.notifications.some((entry) => /Could not restore leader model.*timed out/iu.test(entry.message)));
  leaderHandoffBridge.take(token, sessionFile);
});

test("a first-generation lineage without replacements does not inherit cooldown or change milestone identity", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-leader-first-generation-cooldown-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const lineage = await initializeLeaderLineage({
    projectRoot: directory,
    lineageId: "leader_first_generation_cooldown",
    leaderSessionId: "first-generation-leader",
    originalObjective: handoff.originalObjective,
    policy: {},
  });
  const mock = createMockPi();
  const runtime = new LeaderRuntime(mock.pi, enabledSettings(), {
    isCurrent: () => true,
    leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
    ...recordingRestoreHost(),
  });
  const context = createMockContext({
    cwd: directory,
    sessionManager: {
      getSessionId: () => "first-generation-leader",
      getSessionFile: () => join(directory, "leader.jsonl"),
      getSessionName: () => "Leader",
      getEntries: () => [],
      getBranch: () => [],
    },
    getContextUsage: () => ({ tokens: 16_000, contextWindow: 32_000, percent: 50 }),
  });
  const advisory = await runtime.beforeAgentStart({} as never, context.ctx);
  assert.match(String(advisory?.message?.content ?? ""), /soft_context_percent/u);
  assert.equal(
    (runtime as unknown as { advisoryMilestones: Map<string, unknown> }).advisoryMilestones.has("new:1"),
    true,
  );
  assert.equal(lineage.replacementCount, 0);
});

test("G2 and G3 use fresh-branch absolute cooldown counts after G1 peaks at 30 turns and 100k", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-leader-fresh-cooldown-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const lineage = await initializeLeaderLineage({
    projectRoot: directory,
    lineageId: "leader_fresh_cooldown",
    leaderSessionId: "g1",
    originalObjective: handoff.originalObjective,
    policy: {},
  });
  const previousUsage = {
    status: "known" as const,
    completedTurns: 30,
    contextTokens: 100_000,
    contextWindow: 128_000,
    percent: (100_000 / 128_000) * 100,
    oldToolOutputTokens: 0,
    toolResultCountOver2KB: 0,
    compactionCount: 0,
  };
  await transitionLeaderLineage(directory, lineage.lineageId, "handoff_pending", { expectedGeneration: 1 });
  await publishLeaderHandoff({ projectRoot: directory, lineageId: lineage.lineageId, generation: 1, content: handoff });
  await transitionLeaderLineage(directory, lineage.lineageId, "replacing", { expectedGeneration: 1 });
  await transitionLeaderLineage(directory, lineage.lineageId, "active", {
    expectedGeneration: 1,
    patch: { leaderSessionId: "g2", contextUsage: previousUsage },
  });
  const branch = Array.from({ length: 20 }, (_, index) => ({
    type: "message",
    message: { role: "assistant", content: [], stopReason: "stop", timestamp: index },
  }));
  const contextFor = (sessionId: string) =>
    createMockContext({
      cwd: directory,
      sessionManager: {
        getSessionId: () => sessionId,
        getSessionFile: () => join(directory, `${sessionId}.jsonl`),
        getSessionName: () => "Leader",
        getEntries: () => [],
        getBranch: () => branch,
      },
      getContextUsage: () => ({ tokens: 90_000, contextWindow: 128_000, percent: (90_000 / 128_000) * 100 }),
    });
  const runtime = new LeaderRuntime(createMockPi().pi, enabledSettings(), {
    isCurrent: () => true,
    leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
    ...recordingRestoreHost(),
  });
  const g2 = await runtime.beforeAgentStart({ systemPrompt: "BASE" } as never, contextFor("g2").ctx);
  assert.match(String(g2?.message?.content), /priority=normal/u);
  await transitionLeaderLineage(directory, lineage.lineageId, "handoff_pending", { expectedGeneration: 2 });
  await publishLeaderHandoff({ projectRoot: directory, lineageId: lineage.lineageId, generation: 2, content: handoff });
  await transitionLeaderLineage(directory, lineage.lineageId, "replacing", { expectedGeneration: 2 });
  await transitionLeaderLineage(directory, lineage.lineageId, "active", {
    expectedGeneration: 2,
    patch: { leaderSessionId: "g3", contextUsage: { ...previousUsage, completedTurns: 20, contextTokens: 90_000 } },
  });
  runtime.reset();
  const g3 = await runtime.beforeAgentStart({ systemPrompt: "BASE" } as never, contextFor("g3").ctx);
  assert.match(String(g3?.message?.content), /priority=normal/u);
});

test("advisory escalates soft to high water and reminds after every new compaction", async () => {
  const mock = createMockPi();
  const runtime = new LeaderRuntime(mock.pi, enabledSettings(), {
    isCurrent: () => true,
    leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
    ...recordingRestoreHost(),
  });
  let tokens = 70_000;
  let compactions = 0;
  const context = createMockContext({
    sessionManager: {
      getSessionId: () => "milestone-leader",
      getSessionFile: () => "/tmp/milestone-leader.jsonl",
      getSessionName: () => "Leader",
      getEntries: () => [],
      getBranch: () => Array.from({ length: compactions }, () => ({ type: "compaction", summary: "compact" })),
    },
    getContextUsage: () => ({ tokens, contextWindow: 128_000, percent: (tokens / 128_000) * 100 }),
  });
  const event = { systemPrompt: "BASE" } as never;
  const soft = await runtime.beforeAgentStart(event, context.ctx);
  assert.match(String(soft?.message?.content), /priority=normal/u);
  assert.equal(await runtime.beforeAgentStart(event, context.ctx), undefined);
  tokens = 100_000;
  const high = await runtime.beforeAgentStart(event, context.ctx);
  assert.match(String(high?.message?.content), /priority=high/u);
  assert.equal(await runtime.beforeAgentStart(event, context.ctx), undefined);
  tokens = 40_000;
  compactions = 1;
  const firstCompaction = await runtime.beforeAgentStart(event, context.ctx);
  assert.match(String(firstCompaction?.message?.content), /compaction_detected/u);
  assert.equal(await runtime.beforeAgentStart(event, context.ctx), undefined);
  compactions = 2;
  assert.match(String((await runtime.beforeAgentStart(event, context.ctx))?.message?.content), /compaction_detected/u);
});

test("auto mode requests handoff at the settled boundary instead of terminating the triggering user turn", async () => {
  const mock = createMockPi();
  const runtime = new LeaderRuntime(mock.pi, enabledSettings("auto"), {
    isCurrent: () => true,
    leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
    ...recordingRestoreHost(),
  });
  const context = createMockContext({
    sessionManager: {
      getSessionId: () => "auto-leader",
      getSessionFile: () => "/tmp/auto-leader.jsonl",
      getSessionName: () => "Leader",
      getEntries: () => [],
      getBranch: () => [],
    },
    getContextUsage: () => ({ tokens: 100_000, contextWindow: 128_000, percent: 78.125 }),
  });
  assert.equal(await runtime.beforeAgentStart({ systemPrompt: "BASE" } as never, context.ctx), undefined);
  assert.equal(mock.sentMessages.length, 0);
  await runtime.agentSettled(context.ctx, true);
  await flushDeferredDispatch();
  assert.equal(mock.sentMessages.length, 0);
  await runtime.agentSettled(context.ctx);
  await flushDeferredDispatch();
  assert.equal(mock.sentMessages.length, 1);
  assert.deepEqual(mock.sentMessages[0]?.options, { deliverAs: "followUp", triggerTurn: true });
  const automatic = mock.sentMessages[0]?.message as { content?: string } | undefined;
  assert.match(String(automatic?.content), /Automatic leader recycling/u);
});

test("auto mode without a persisted session file never dispatches across repeated milestones", async () => {
  const mock = createMockPi();
  const runtime = new LeaderRuntime(mock.pi, enabledSettings("auto"), {
    isCurrent: () => true,
    leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
    ...recordingRestoreHost(),
  });
  let compactions = 0;
  const context = createMockContext({
    sessionManager: {
      getSessionId: () => "ephemeral-auto-leader",
      getSessionFile: () => undefined,
      getSessionName: () => "Leader",
      getEntries: () => [],
      getBranch: () => Array.from({ length: compactions }, () => ({ type: "compaction", summary: "compact" })),
    },
    getContextUsage: () => ({ tokens: 100_000, contextWindow: 128_000, percent: 78.125 }),
  });
  for (compactions = 0; compactions < 4; compactions += 1) {
    await runtime.agentSettled(context.ctx);
    await flushDeferredDispatch();
  }
  assert.equal(mock.sentMessages.length, 0);
  assert.equal(mock.sentUserMessages.length, 0);
  runtime.reset();
});

test("a busy manual handoff triggers a follow-up so AgentSession consumes it", async () => {
  const mock = createMockPi();
  const runtime = new LeaderRuntime(mock.pi, enabledSettings(), {
    isCurrent: () => true,
    leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
    ...recordingRestoreHost(),
  });
  const context = createMockContext({ isIdle: () => false });
  await runtime.handoffCommand("", context.ctx);
  assert.equal(mock.sentMessages.length, 1);
  assert.deepEqual(mock.sentMessages[0]?.options, { deliverAs: "followUp", triggerTurn: true });
});

test("invalid publication leaves an existing lineage active and retryable", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-leader-invalid-publish-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  await initializeLeaderLineage({
    projectRoot: directory,
    lineageId: "leader_invalid_publish",
    leaderSessionId: "invalid-publish-leader",
    originalObjective: handoff.originalObjective,
    policy: {},
  });
  const context = createMockContext({
    cwd: directory,
    sessionManager: {
      getSessionId: () => "invalid-publish-leader",
      getSessionFile: () => join(directory, "leader.jsonl"),
      getSessionName: () => "Leader",
      getEntries: () => [],
      getBranch: () => [],
    },
  });
  const runtime = new LeaderRuntime(createMockPi().pi, enabledSettings(), {
    isCurrent: () => true,
    leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
    ...recordingRestoreHost(),
  });
  await assert.rejects(
    runtime.publish({ ...handoff, artifacts: ["/outside/secret"] }, context.ctx),
    /artifact.*outside/iu,
  );
  assert.equal((await readLeaderLineage(directory, "leader_invalid_publish")).state, "active");
});

test("mixed sequential batches reject every tool across real toolResult message_end events without publishing", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-mixed-sequential-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const runtime = new LeaderRuntime(createMockPi().pi, enabledSettings(), {
    isCurrent: () => true,
    leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
    ...recordingRestoreHost(),
  });
  const context = createMockContext({ cwd: directory });
  let publications = 0;
  const publish = runtime.publish.bind(runtime);
  runtime.publish = async (...args) => {
    publications += 1;
    return publish(...args);
  };
  const expected = {
    block: true,
    reason: "Do not mix leader_handoff with other tools or duplicate it; retry leader_handoff alone.",
  };
  const toolResultEnd = (toolCallId: string) =>
    runtime.observeMessageEnd(
      { message: { role: "toolResult", toolCallId, content: [{ type: "text", text: "blocked" }] } } as never,
      context.ctx,
    );
  const execute = async (toolName: string, toolCallId: string) => {
    const result = runtime.beforeToolCall({ toolName, toolCallId } as never);
    if (!result?.block) await runtime.publish(handoff, context.ctx);
    toolResultEnd(toolCallId);
    return result;
  };

  runtime.observeMessageEnd(
    {
      message: {
        role: "assistant",
        stopReason: "toolUse",
        content: [
          { type: "toolCall", id: "edit-call", name: "edit", arguments: {} },
          { type: "toolCall", id: "handoff-call", name: "leader_handoff", arguments: {} },
        ],
      },
    } as never,
    context.ctx,
  );
  assert.deepEqual(await execute("edit", "edit-call"), expected);
  assert.deepEqual(await execute("leader_handoff", "handoff-call"), expected);

  runtime.noteTurnEnd();
  runtime.observeMessageEnd(
    {
      message: {
        role: "assistant",
        stopReason: "toolUse",
        content: [
          { type: "toolCall", id: "handoff-1", name: "leader_handoff", arguments: {} },
          { type: "toolCall", id: "handoff-2", name: "leader_handoff", arguments: {} },
        ],
      },
    } as never,
    context.ctx,
  );
  assert.deepEqual(await execute("leader_handoff", "handoff-1"), expected);
  assert.deepEqual(await execute("leader_handoff", "handoff-2"), expected);
  assert.equal(publications, 0);
  assert.deepEqual(await readdir(directory), []);
});

test("handoff apply rejects an unknown token without replacing the session", async () => {
  const mock = createMockPi();
  createPiSwarmExtension({ settingsRuntime: enabledSettings() })(mock.pi);
  const context = createMockContext({
    mode: "tui",
    hasUI: true,
    sessionManager: {
      getSessionFile: () => "/tmp/invalid-token.jsonl",
      getSessionId: () => "invalid-token-session",
    },
  });
  await emit(mock, "session_start", { reason: "startup" }, context.ctx);
  const command = mock.commands.get("swarm") as { handler(args: string, ctx: unknown): Promise<void> };
  await assert.rejects(command.handler("handoff --apply invalid", context.ctx), /unknown|expired|token/iu);
});

test("leader restore orders pre-commit, active lineage commit, and post-commit degradation", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-restore-order-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const context = createMockContext({
    cwd: directory,
    sessionManager: { getSessionId: () => "successor-order", getSessionFile: () => join(directory, "order.jsonl") },
  });
  const entry = await stageRuntimeRestore(directory, "predecessor-order", context.ctx);
  const calls: string[] = [];
  let runtime: LeaderRuntime;
  runtime = new LeaderRuntime(createMockPi().pi, enabledSettings(), {
    isCurrent: () => true,
    leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
    preserveDeferredFollowUps: () => undefined,
    restoreLeaderControl: async () => {
      calls.push("restoreLeaderControl");
    },
    commitLeaderControl: async () => {
      const committed = await readLeaderLineage(directory, entry.lineageId);
      calls.push(`commitLeaderControl:${committed.state}:${committed.currentGeneration}`);
      throw new Error("injected post-commit failure");
    },
    // The broadcast must observe an open restore gate, otherwise window replies are rejected.
    announceCommittedLeader: async () => {
      calls.push(`announceCommittedLeader:restoring=${runtime.isRestoring()}`);
    },
    rollbackLeaderControl: async () => {
      calls.push("rollbackLeaderControl");
    },
  });
  assert.equal(await runtime.restore(context.ctx, entry.previousSessionFile), "restored");
  // session_start runs before Pi executes withSession, so the gate stays closed until the
  // successor session is fully configured.
  assert.equal(runtime.isRestoring(), true);
  assert.deepEqual(calls, ["restoreLeaderControl", `commitLeaderControl:active:${entry.generation + 1}`]);
  await runtime.completeRestoreGate(context.ctx);
  assert.deepEqual(calls, [
    "restoreLeaderControl",
    `commitLeaderControl:active:${entry.generation + 1}`,
    "announceCommittedLeader:restoring=false",
  ]);
  const lineage = await readLeaderLineage(directory, entry.lineageId);
  assert.equal(lineage.leaderSessionId, "successor-order");
  assert.equal(lineage.autoFailures, 0);
  assert.equal(lineage.autoCircuitOpen, false);
});

test("leader restore pre-commit failure short-circuits commit and rolls back only uncommitted control", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-restore-short-circuit-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const context = createMockContext({
    cwd: directory,
    sessionManager: { getSessionId: () => "successor-short", getSessionFile: () => join(directory, "short.jsonl") },
  });
  const entry = await stageRuntimeRestore(directory, "predecessor-short", context.ctx);
  const calls: string[] = [];
  const runtime = new LeaderRuntime(createMockPi().pi, enabledSettings(), {
    isCurrent: () => true,
    leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
    preserveDeferredFollowUps: () => undefined,
    restoreLeaderControl: async () => {
      calls.push("restoreLeaderControl");
      throw new Error("injected pre-commit failure");
    },
    commitLeaderControl: async () => {
      calls.push("commitLeaderControl");
    },
    rollbackLeaderControl: async () => {
      calls.push("rollbackLeaderControl");
    },
  });
  assert.equal(await runtime.restore(context.ctx, entry.previousSessionFile), "failed");
  assert.deepEqual(calls, ["restoreLeaderControl", "rollbackLeaderControl"]);
  assert.equal((await readLeaderLineage(directory, entry.lineageId)).state, "failed");
});

test("a stalled stale restore cannot roll back or clear a newer S3 successor", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-restore-s3-race-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const makeContext = (sessionId: string) =>
    createMockContext({
      cwd: directory,
      sessionManager: { getSessionId: () => sessionId, getSessionFile: () => join(directory, `${sessionId}.jsonl`) },
    });
  const s2 = makeContext("s2");
  const s3 = makeContext("s3");
  const first = await stageRuntimeRestore(directory, "s1", s2.ctx);
  let current = s2.ctx;
  let releaseS2!: () => void;
  let announceS2!: () => void;
  const s2Entered = new Promise<void>((resolve) => {
    announceS2 = resolve;
  });
  const s2Gate = new Promise<void>((resolve) => {
    releaseS2 = resolve;
  });
  const calls: string[] = [];
  const runtime = new LeaderRuntime(createMockPi().pi, enabledSettings(), {
    isCurrent: (ctx) => ctx === current,
    leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
    preserveDeferredFollowUps: () => undefined,
    restoreLeaderControl: async (ctx) => {
      calls.push(`restore:${ctx.sessionManager.getSessionId()}`);
      if (ctx === s2.ctx) {
        announceS2();
        await s2Gate;
      }
    },
    commitLeaderControl: async (ctx, entry) => {
      const lineage = await readLeaderLineage(directory, entry.lineageId);
      calls.push(`commit:${ctx.sessionManager.getSessionId()}:${lineage.state}`);
    },
    rollbackLeaderControl: async (ctx) => {
      calls.push(`rollback:${ctx.sessionManager.getSessionId()}`);
    },
  });
  const stalled = runtime.restore(s2.ctx, first.previousSessionFile);
  await s2Entered;
  current = s3.ctx;
  const second = await stageRuntimeRestore(directory, "s2-predecessor", s3.ctx);
  assert.equal(await runtime.restore(s3.ctx, second.previousSessionFile), "restored");
  releaseS2();
  assert.equal(await stalled, "failed");
  assert.deepEqual(calls, ["restore:s2", "restore:s3", "commit:s3:active"]);
  assert.equal((await readLeaderLineage(directory, second.lineageId)).leaderSessionId, "s3");
  assert.equal(
    (runtime as unknown as { restored: object | undefined }).restored,
    (s3.ctx as unknown as ExtensionContext).sessionManager,
  );
  // The successor gate stays closed until withSession finishes configuring it.
  assert.equal(runtime.isRestoring(), true);
  await runtime.completeRestoreGate(s3.ctx as unknown as ExtensionContext);
  assert.equal(runtime.isRestoring(), false);
});

test("automatic publish success plus three apply failures opens the durable circuit", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-auto-apply-circuit-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const mock = createMockPi();
  const context = createMockContext({
    cwd: directory,
    sessionFile: join(directory, "auto-apply.jsonl"),
    sessionManager: {
      getSessionId: () => "auto-apply-leader",
      getSessionFile: () => join(directory, "auto-apply.jsonl"),
      getSessionName: () => undefined,
      getEntries: () => [],
      getBranch: () => [],
    },
  });
  const commandContext = {
    ...(context.ctx as unknown as Record<string, unknown>),
    waitForIdle: async () => undefined,
    newSession: async () => {
      throw new Error("injected automatic apply failure");
    },
  } as unknown as ExtensionCommandContext;
  const runtime = new LeaderRuntime(mock.pi, enabledSettings("auto"), {
    isCurrent: () => true,
    leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
    ...recordingRestoreHost(),
  });
  let lineageId = "";
  for (let failure = 1; failure <= 3; failure += 1) {
    (runtime as unknown as { autoResponsePending: boolean }).autoResponsePending = true;
    const published = await runtime.publish(handoff, context.ctx);
    lineageId = published.lineageId;
    const token = (runtime as unknown as { staged: { entry: { token: string } } }).staged.entry.token;
    await assert.rejects(
      runtime.handoffCommand(`--apply ${token}`, commandContext),
      /injected automatic apply failure/,
    );
    const lineage = await readLeaderLineage(directory, lineageId);
    assert.equal(lineage.autoFailures, failure);
    assert.equal(lineage.autoCircuitOpen, failure === 3);
  }
  // Reload the same leader session in a fresh runtime: the open circuit must survive in the durable
  // lineage, otherwise a reload silently re-enables automatic recycling.
  const reloaded = new LeaderRuntime(mock.pi, enabledSettings("auto"), {
    isCurrent: () => true,
    leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
    ...recordingRestoreHost(),
  });
  const successor = createMockContext({
    cwd: directory,
    // getContextUsage must live on the context: the advisory gate reads ctx.getContextUsage() and
    // bails out before the lineage is even loaded when it is undefined.
    getContextUsage: () => ({ tokens: 100_000, contextWindow: 100_000, percent: 100 }),
    sessionManager: {
      getSessionId: () => "auto-apply-leader",
      getSessionFile: () => join(directory, "auto-apply.jsonl"),
      getBranch: () => [],
      getEntries: () => [],
    },
  });
  await reloaded.agentSettled(successor.ctx);
  // The dispatch happens in a zero-delay timer; without flushing it this assertion is vacuous.
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(mock.sentMessages.length, 0);
  assert.equal((reloaded as unknown as { autoResponsePending: boolean }).autoResponsePending, false);
  await assert.rejects(runtime.publish({ ...handoff, artifacts: ["/absolute"] }, context.ctx));
  assert.equal((await readLeaderLineage(directory, lineageId)).autoFailures, 3);
  await runtime.publish(handoff, context.ctx);
  const afterManual = await readLeaderLineage(directory, lineageId);
  assert.equal(afterManual.autoFailures, 3);
  assert.equal(afterManual.autoCircuitOpen, true);
  // Manual command failures must never feed the automatic failure counter, even after an automatic
  // handoff was published in this process.
  await assert.rejects(runtime.handoffCommand("--apply bogus-token", commandContext));
  await assert.rejects(runtime.handoffCommand("--apply bogus-token", commandContext));
  assert.equal((await readLeaderLineage(directory, lineageId)).autoFailures, 3);
  runtime.reset(context.ctx);
});

test("automatic settled turns without publication open the circuit without a response watchdog", async (t) => {
  vi.useFakeTimers();
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-auto-settled-circuit-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  try {
    const mock = createMockPi();
    const context = createMockContext({
      cwd: directory,
      sessionFile: join(directory, "auto-settled.jsonl"),
      sessionManager: {
        getSessionId: () => "auto-settled-leader",
        getSessionFile: () => join(directory, "auto-settled.jsonl"),
        getSessionName: () => undefined,
        getEntries: () => [],
        getBranch: () => [],
      },
      getContextUsage: () => ({ tokens: 100_000, contextWindow: 100_000, percent: 100 }),
    });
    const runtime = new LeaderRuntime(mock.pi, enabledSettings("auto"), {
      isCurrent: () => true,
      leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
      ...recordingRestoreHost(),
    });
    let lineageId = "";
    for (let failure = 1; failure <= 3; failure += 1) {
      await runtime.agentSettled(context.ctx);
      assert.equal(vi.getTimerCount(), 1);
      await vi.advanceTimersByTimeAsync(0);
      assert.equal(mock.sentMessages.length, failure);
      await runtime.agentSettled(context.ctx);
      const ids = await readdir(join(directory, LEADER_LINEAGES_DIRECTORY));
      lineageId = ids[0] ?? "";
      const lineage = await readLeaderLineage(directory, lineageId);
      assert.equal(lineage.autoFailures, failure);
      assert.equal(lineage.autoCircuitOpen, failure === 3);
    }
    assert.equal(vi.getTimerCount(), 0);
    await runtime.agentSettled(context.ctx);
    assert.equal(mock.sentMessages.length, 3);
    runtime.noteAgentEnd(context.ctx);
    assert.equal(vi.getTimerCount(), 0);
  } finally {
    vi.useRealTimers();
  }
});

test("automatic restore failures accumulate in lineage across successor sessions", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-auto-restore-lineage-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const makeContext = (sessionId: string) =>
    createMockContext({
      cwd: directory,
      sessionManager: { getSessionId: () => sessionId, getSessionFile: () => join(directory, `${sessionId}.jsonl`) },
    });
  const calls: string[] = [];
  const runtime = new LeaderRuntime(createMockPi().pi, enabledSettings("auto"), {
    isCurrent: () => true,
    leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
    preserveDeferredFollowUps: () => undefined,
    restoreLeaderControl: async () => {
      calls.push("restore");
      throw new Error("injected automatic restore failure");
    },
    commitLeaderControl: async () => {
      calls.push("commit");
    },
  });
  let lineageId = "";
  for (let failure = 1; failure <= 3; failure += 1) {
    const successor = makeContext(`automatic-successor-${failure}`);
    const entry = await stageRuntimeRestore(directory, "automatic-restore-origin", successor.ctx, true);
    lineageId = entry.lineageId;
    assert.equal(await runtime.restore(successor.ctx, entry.previousSessionFile), "failed");
    const lineage = await readLeaderLineage(directory, lineageId);
    assert.equal(lineage.autoFailures, failure);
    assert.equal(lineage.autoCircuitOpen, failure === 3);
  }
  assert.deepEqual(calls, ["restore", "restore", "restore"]);
});

test("leader runtime reset clears automatic and apply timers without dropping follow-up text", async (t) => {
  vi.useFakeTimers();
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-auto-timers-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  try {
    const preserved: SwarmMessage[][] = [];
    const runtime = new LeaderRuntime(createMockPi().pi, enabledSettings("auto"), {
      isCurrent: () => true,
      leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
      ...recordingRestoreHost(),
      preserveDeferredFollowUps: (_ctx, recovery) => {
        preserved.push(recovery.deferredFollowUps ?? []);
      },
    });
    const context = createMockContext({
      cwd: directory,
      sessionFile: join(directory, "timer.jsonl"),
      sessionManager: {
        getSessionId: () => "timer-leader",
        getSessionFile: () => join(directory, "timer.jsonl"),
        getSessionName: () => undefined,
        getEntries: () => [],
        getBranch: () => [],
      },
      getContextUsage: () => ({ tokens: 100_000, contextWindow: 100_000, percent: 100 }),
    });
    await runtime.agentSettled(context.ctx);
    assert.equal(vi.getTimerCount(), 1);
    await runtime.noteAgentEnd(context.ctx);
    assert.equal(vi.getTimerCount(), 0);
    await runtime.publish(handoff, context.ctx);
    const deferred: SwarmMessage = {
      id: "timer-deferred",
      fromSessionId: "worker",
      toSessionId: "timer-leader",
      mode: "reply",
      text: "retain this exact body",
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    };
    runtime.deferFollowUp(deferred);
    await runtime.agentSettled(context.ctx);
    assert.ok(vi.getTimerCount() > 0);
    runtime.reset(context.ctx);
    assert.equal(vi.getTimerCount(), 0);
    assert.equal(preserved[0]?.[0]?.text, deferred.text);
  } finally {
    vi.useRealTimers();
  }
});

test("the successor's own gate releases its runtime, not the torn-down predecessor closure", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-restore-gate-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const context = createMockContext({
    cwd: directory,
    sessionManager: { getSessionId: () => "successor-gate", getSessionFile: () => join(directory, "gate.jsonl") },
  });
  const entry = await stageRuntimeRestore(directory, "predecessor-gate", context.ctx);
  let announced = 0;
  const runtime = new LeaderRuntime(createMockPi().pi, enabledSettings(), {
    isCurrent: () => true,
    leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
    preserveDeferredFollowUps: () => undefined,
    restoreLeaderControl: async () => undefined,
    commitLeaderControl: async () => undefined,
    announceCommittedLeader: async () => {
      announced += 1;
    },
  });
  // Pi rebuilds the extension for the successor session: only this registration can reach it.
  const sessionManager = (context.ctx as unknown as ExtensionContext).sessionManager;
  registerLeaderRestoreGate(sessionManager, () => runtime.completeRestoreGate(context.ctx));
  assert.equal(await runtime.restore(context.ctx, entry.previousSessionFile), "restored");
  assert.equal(runtime.isRestoring(), true);
  assert.equal(announced, 0);
  const release = getLeaderRestoreGate(sessionManager);
  assert.ok(release);
  await release();
  assert.equal(runtime.isRestoring(), false);
  assert.equal(announced, 1);
});

test("a session without leader recycling never holds inbound messages", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-leader-no-recycling-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const mock = createMockPi();
  const runtime = new LeaderRuntime(mock.pi, createInMemorySwarmSettingsRuntime({}), {
    isCurrent: () => true,
    leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
    ...recordingRestoreHost(),
  });
  const context = createMockContext({ cwd: directory, hasUI: true });
  await runtime.agentStarted(context.ctx as unknown as ExtensionContext);
  // Recycling is off, so a running turn must not swallow worker messages: there is no handoff to
  // carry them, and deferring them would delay every steer and notify to the end of the run.
  assert.equal(runtime.shouldDeferFollowUp(), false);
  assert.equal(runtime.isHandoffInProgress(), false);
  assert.throws(
    () =>
      runtime.deferFollowUp({
        id: "message-1",
        mode: "notify",
        fromSessionId: "worker",
        toSessionId: "leader",
        fromCwd: directory,
        issuedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        text: "status",
      }),
    /no longer accepting deferred follow-ups/iu,
  );
});

test("a worker handoff is not rejected while a recycling leader runs a plain turn", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-leader-plain-turn-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const mock = createMockPi();
  const runtime = new LeaderRuntime(mock.pi, enabledSettings(), {
    isCurrent: () => true,
    leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
    ...recordingRestoreHost(),
  });
  const context = createMockContext({ cwd: directory, hasUI: true });
  await runtime.agentStarted(context.ctx as unknown as ExtensionContext);
  // The turn-level gate only changes delivery timing; it must never look like a handoff in progress.
  assert.equal(runtime.shouldDeferFollowUp(), true);
  assert.equal(runtime.isHandoffInProgress(), false);
});

test("a failed publication keeps turn-deferred messages for a same-turn retry", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-leader-retry-deferred-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const mock = createMockPi();
  const runtime = new LeaderRuntime(mock.pi, enabledSettings(), {
    isCurrent: () => true,
    leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
    ...recordingRestoreHost(),
  });
  const sessionFile = join(directory, "leader-retry.jsonl");
  const context = createMockContext({
    cwd: directory,
    hasUI: true,
    sessionFile,
    sessionManager: {
      getSessionId: () => "leader-retry",
      getSessionFile: () => sessionFile,
      getSessionName: () => "Leader",
      getEntries: () => [],
      getBranch: () => [],
      appendCustomMessageEntry: () => "entry",
    },
  });
  const ctx = context.ctx as unknown as ExtensionContext;
  await runtime.agentStarted(ctx);
  const message: SwarmMessage = {
    id: "message-retry",
    mode: "notify",
    fromSessionId: "worker",
    toSessionId: "leader",
    fromCwd: directory,
    issuedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
    text: "worker status while the leader writes its handoff",
  };
  runtime.deferFollowUp(message);
  // An invalid artifact rejects the publication but leaves the accepted message buffered.
  await assert.rejects(runtime.publish({ ...handoff, artifacts: ["../outside.txt"] }, ctx));
  await runtime.publish(handoff, ctx);
  const entry = (runtime as unknown as { staged: { entry: { deferredFollowUps?: SwarmMessage[] } } }).staged.entry;
  assert.deepEqual(
    entry.deferredFollowUps?.map((deferred) => deferred.id),
    ["message-retry"],
  );
  assert.ok(context.notifications.every((notification) => notification.level !== "error"));
});

test("an ordinary turn releases many deferred messages with a single wake-up", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-leader-multi-release-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const mock = createMockPi();
  const triggers: boolean[] = [];
  const runtime = new LeaderRuntime(mock.pi, enabledSettings(), {
    isCurrent: () => true,
    leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
    ...recordingRestoreHost(),
    replayDeferredFollowUps: (_ctx, _messages, options) => {
      triggers.push(options.allowWake);
    },
  });
  const context = createMockContext({ cwd: directory, hasUI: true });
  const ctx = context.ctx as unknown as ExtensionContext;
  await runtime.agentStarted(ctx);
  runtime.deferFollowUp(swarmMessage("message-first", "first worker status", directory));
  runtime.deferFollowUp(swarmMessage("message-second", "second worker status", directory));
  await runtime.agentSettled(ctx);
  // The batch decides the single wake-up itself, so the runtime asks for one replay only.
  assert.deepEqual(triggers, [true]);
});

test("an aborted turn never wakes the model with a deferred reply", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-leader-aborted-release-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const mock = createMockPi();
  const triggers: boolean[] = [];
  const runtime = new LeaderRuntime(mock.pi, enabledSettings(), {
    isCurrent: () => true,
    leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
    ...recordingRestoreHost(),
    replayDeferredFollowUps: (_ctx, _messages, options) => {
      triggers.push(options.allowWake);
    },
  });
  const context = createMockContext({ cwd: directory, hasUI: true });
  const ctx = context.ctx as unknown as ExtensionContext;
  await runtime.agentStarted(ctx);
  runtime.deferFollowUp(swarmMessage("message-aborted", "worker status during an interrupt", directory));
  await runtime.agentSettled(ctx, true);
  // An interrupt must never start another model run with the deferred worker message.
  assert.deepEqual(triggers, [false]);
});

test("a reset without a recovery context refuses to drop turn-deferred messages", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-leader-reset-deferred-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const mock = createMockPi();
  const runtime = new LeaderRuntime(mock.pi, enabledSettings(), {
    isCurrent: () => true,
    leaderSnapshot: () => ({ isLead: true, pendingKickoffIds: [], acceptsRequests: false }),
    ...recordingRestoreHost(),
  });
  const context = createMockContext({ cwd: directory, hasUI: true });
  const ctx = context.ctx as unknown as ExtensionContext;
  await runtime.agentStarted(ctx);
  runtime.deferFollowUp(swarmMessage("message-reset", "worker status before a reload", directory));
  assert.throws(() => runtime.reset(), /deferred follow-ups without a recovery context/i);
});

function swarmMessage(id: string, text: string, directory: string): SwarmMessage {
  return {
    id,
    mode: "notify",
    fromSessionId: "worker",
    toSessionId: "leader",
    fromCwd: directory,
    issuedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
    text,
  };
}
