import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, test, vi } from "vitest";
import { createMockContext as createBaseMockContext, createMockPi } from "../../../test/support.js";
import {
  initializeWorkerLineage,
  readWorkerLineage,
  updateWorkerLineage,
  type WorkerHandoffContent,
} from "../src/context-recycling.js";
import { type LeaderHandoffBridgeEntry, registerLeaderHandoffSuccessor } from "../src/leader-handoff-bridge.js";
import { type LeaderHandoffContent, readLeaderLineage } from "../src/leader-recycling.js";
import { createGroup, formatInvite, type SwarmMessage, type SwarmPeerDescription } from "../src/protocol.js";
import { createInMemorySwarmSettingsRuntime, DEFAULT_LEADER_RECYCLING_SETTINGS } from "../src/settings.js";
import { SwarmController, type SwarmControllerDependencies } from "../src/swarm-controller.js";
import type { SwarmDeliveryAck, SwarmTransportOptions } from "../src/transport.js";

let defaultTestCwd: string | undefined;

beforeEach(async () => {
  defaultTestCwd = await mkdtemp(join(tmpdir(), "pi-swarm-controller-test-"));
});

afterEach(async () => {
  const dir = defaultTestCwd;
  defaultTestCwd = undefined;
  if (dir) await rm(dir, { recursive: true, force: true });
});

function createMockContext(overrides: Record<string, unknown> = {}) {
  return createBaseMockContext({ cwd: defaultTestCwd, ...overrides });
}

class FakeTransport {
  started = false;
  stopped = 0;
  messages: SwarmMessage[] = [];
  peers: SwarmPeerDescription[] = [];
  startHook?: () => Promise<void>;
  listPeersHook?: () => Promise<SwarmPeerDescription[]>;
  sendHook?: (message: SwarmMessage) => Promise<SwarmDeliveryAck | undefined> | SwarmDeliveryAck | undefined;
  get endpointManifest() {
    return {
      directory: this.directory,
      endpointId: "endpoint1234",
      socketPath: join(this.directory, "endpoint1234.sock"),
      manifestPath: join(this.directory, "endpoint1234.json"),
      peer: this.options.peer,
    };
  }

  constructor(
    readonly options: SwarmTransportOptions,
    private readonly directory = "/tmp/pi-swarm-test",
  ) {}
  async start() {
    await this.startHook?.();
    this.started = true;
  }
  async stop() {
    this.stopped += 1;
  }
  async listPeers() {
    return this.listPeersHook ? this.listPeersHook() : [...this.peers];
  }
  async send(_target: string, message: SwarmMessage): Promise<SwarmDeliveryAck> {
    this.messages.push(message);
    return (await this.sendHook?.(message)) ?? { accepted: true, duplicate: false };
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
}

function dependencies(
  overrides: Partial<SwarmControllerDependencies> = {},
): SwarmControllerDependencies & { transports: FakeTransport[] } {
  const transports: FakeTransport[] = [];
  return {
    transports,
    createTransport: (options) => {
      const transport = new FakeTransport(options);
      transports.push(transport);
      return transport;
    },
    createExternal: () => ({
      assertAvailable: async () => "alacritty",
      spawnSplit: async () => ({ terminalId: "external-child", version: "alacritty" }),
    }),
    resolveInvocation: () => ({ command: "/bin/pi", args: [] }),
    createLauncher: async () => ({
      path: "/tmp/pi-swarm-test/launch.sh",
      command: "/tmp/pi-swarm-test/launch.sh",
      cleanup: async () => undefined,
    }),
    realpath: async (value) => value,
    isDirectory: async () => true,
    now: () => 1_800_000_000_000,
    randomId: (prefix) => `${prefix}_1234567890abcdef`,
    sleep: async () => undefined,
    launchTimeoutMs: 100,
    environment: {},
    ...overrides,
  };
}

test("factory and ordinary session start create no resources or warning", async () => {
  const mock = createMockPi();
  const deps = dependencies();
  const controller = new SwarmController(mock.pi, deps);
  assert.equal(deps.transports.length, 0);
  const context = createMockContext({ mode: "tui", hasUI: true });
  await controller.sessionStart({ reason: "startup" }, context.ctx);
  assert.equal(deps.transports.length, 0);
  assert.deepEqual(context.notifications, []);
  await controller.sessionShutdown({ reason: "quit" }, context.ctx);
  assert.equal(context.statuses.get("swarm"), undefined);
});

test("joining another group clears the standalone default-lead privilege", async () => {
  const mock = createMockPi();
  const controller = new SwarmController(
    mock.pi,
    dependencies(),
    createInMemorySwarmSettingsRuntime({
      leaderRecycling: {
        enabled: true,
        mode: "ask",
        softContextPercent: 50,
        softContextTokens: 100_000,
        highWaterPercent: 75,
        maxReplacements: 3,
      },
    }),
  );
  const context = createMockContext({ mode: "tui", hasUI: true });
  await controller.sessionStart({ reason: "startup" }, context.ctx);
  await controller.activateLeaderForUser(context.ctx, "standalone lead before joining");
  await assert.rejects(controller.joinInvite(context.ctx, "not-an-invite", false));
  assert.equal(
    (controller as unknown as { leaderSnapshot(ctx: typeof context.ctx): { isLead: boolean } }).leaderSnapshot(
      context.ctx,
    ).isLead,
    true,
  );
  await controller.joinInvite(context.ctx, formatInvite(createGroup(Buffer.alloc(32, 10)).secret), false);
  await assert.rejects(controller.publishLeaderHandoff(context.ctx, testHandoff), /only.*lead/iu);
  await controller.sessionShutdown({ reason: "quit" }, context.ctx);
});

test("a staged leader defers follow-up turns and retains the message for its successor", async () => {
  const mock = createMockPi();
  const controller = new SwarmController(mock.pi, dependencies());
  const context = createMockContext({ mode: "tui", hasUI: true });
  await controller.sessionStart({ reason: "startup" }, context.ctx);
  const entry = { deferredFollowUps: [] } as unknown as LeaderHandoffBridgeEntry;
  (controller.leaderRuntime as unknown as { staged: unknown }).staged = { entry, applySent: false };
  const message: SwarmMessage = {
    id: "msg_deferred",
    fromSessionId: "worker",
    toSessionId: "test-session",
    mode: "request",
    text: "Wait for the successor",
    issuedAt: 1,
    expiresAt: 100_000,
  };
  (controller as unknown as { receiveMessage(message: SwarmMessage, allowTrigger?: boolean): void }).receiveMessage(
    message,
  );
  assert.deepEqual(entry.deferredFollowUps, [message]);
  assert.equal(mock.sentMessages.length, 0);
  await controller.sessionShutdown({ reason: "quit" }, context.ctx);
});

test("child launch envelope is consumed, redacted, named, and joined quietly", async () => {
  const mock = createMockPi();
  const environment: NodeJS.ProcessEnv = {
    PI_SWARM_INVITE: formatInvite(createGroup(Buffer.alloc(32, 9)).secret),
    PI_SWARM_PARENT_SESSION_ID: "parent",
    PI_SWARM_LAUNCH_ID: "launch_1234567890",
    PI_SWARM_KICKOFF_CAPABILITY: "kickoff_1234567890abcdef",
    PI_SWARM_CHILD_NAME: "Child",
    PI_SWARM_ACCEPT_REQUESTS: "0",
    PI_SWARM_MODEL_PROVIDER: "provider",
    PI_SWARM_MODEL_ID: "model",
    PI_SWARM_THINKING: "high",
  };
  const deps = dependencies({ environment });
  const controller = new SwarmController(mock.pi, deps);
  const inheritedModel = { provider: "provider", id: "model" };
  const context = createMockContext({
    mode: "tui",
    hasUI: true,
    modelRegistry: { find: () => inheritedModel },
    sessionManager: {
      getSessionId: () => "test-session",
      getSessionName: () => undefined,
      getEntries: () => [],
      getBranch: () => [
        {
          type: "custom_message",
          customType: "pi-agent-swarm-message",
          details: {
            message: {
              id: "msg_previous_1234",
              mode: "kickoff",
              launchId: "launch_1234567890",
            },
          },
        },
      ],
    },
  });
  await controller.sessionStart({ reason: "startup" }, context.ctx);
  assert.equal(Object.keys(environment).length, 0);
  assert.equal(deps.transports.length, 1);
  assert.equal(deps.transports[0]?.started, true);
  assert.deepEqual(deps.transports[0]?.options.seenMessageIds, ["msg_previous_1234"]);
  assert.equal(deps.transports[0]?.options.kickoffCapability, "kickoff_1234567890abcdef");
  assert.equal(deps.transports[0]?.options.kickoffConsumed, true);
  assert.deepEqual(context.notifications, []);
  assert.equal(mock.sessionName, "Child");
  assert.deepEqual(mock.setModels, [inheritedModel]);
  assert.deepEqual(mock.thinkingLevels, ["high"]);
  assert.equal(JSON.stringify(context.notifications).includes("piagentswarm:v1"), false);
  await controller.sessionShutdown({ reason: "quit" }, context.ctx);
  await controller.sessionShutdown({ reason: "quit" }, context.ctx);
  assert.equal(deps.transports[0]?.stopped, 1);
  await assert.rejects(controller.snapshot(), /stale/u);
});

test("reload hands membership only to the same session manager", async () => {
  const mock = createMockPi();
  const firstDeps = dependencies();
  const first = new SwarmController(mock.pi, firstDeps);
  const sessionManager = {
    getSessionId: () => "same-session",
    getSessionName: () => undefined,
    getBranch: () => [],
    getEntries: () => [],
  };
  const context = createMockContext({ mode: "tui", hasUI: true, sessionManager });
  await first.sessionStart({ reason: "startup" }, context.ctx);
  await first.startNewGroup(context.ctx, false);
  const groupId = firstDeps.transports[0]?.options.group.id;
  await first.sessionShutdown({ reason: "reload" }, context.ctx);

  const secondDeps = dependencies();
  const second = new SwarmController(mock.pi, secondDeps);
  await second.sessionStart({ reason: "reload" }, context.ctx);
  assert.equal(secondDeps.transports[0]?.options.group.id, groupId);
  assert.equal(context.notifications.length, 0);

  const otherDeps = dependencies();
  const other = new SwarmController(mock.pi, otherDeps);
  const otherContext = createMockContext({
    mode: "tui",
    hasUI: true,
    sessionManager: { ...sessionManager, getSessionId: () => "other-session" },
  });
  await other.sessionStart({ reason: "new" }, otherContext.ctx);
  assert.equal(otherDeps.transports.length, 0);
  await second.sessionShutdown({ reason: "quit" }, context.ctx);
  await other.sessionShutdown({ reason: "quit" }, otherContext.ctx);
});

test("partial group startup stops its transport and leaves disconnected state", async () => {
  const mock = createMockPi();
  let transport: FakeTransport | undefined;
  const deps = dependencies({
    createTransport: (options) => {
      transport = new FakeTransport(options);
      transport.startHook = async () => {
        throw new Error("partial startup failed");
      };
      return transport;
    },
  });
  const controller = new SwarmController(mock.pi, deps);
  const context = createMockContext({ mode: "tui", hasUI: true });
  await controller.sessionStart({ reason: "startup" }, context.ctx);
  await assert.rejects(controller.startNewGroup(context.ctx, false), /partial startup/u);
  assert.equal(transport?.stopped, 1);
  assert.deepEqual(await controller.snapshot(), {
    connected: false,
    acceptsRequests: false,
    peers: [],
  });
  assert.equal(context.statuses.get("swarm"), undefined);
  await controller.sessionShutdown({ reason: "quit" }, context.ctx);
});

test("concurrent group starts publish one transport without leaking the loser", async () => {
  const mock = createMockPi();
  const transports: FakeTransport[] = [];
  let releaseStart!: () => void;
  let signalStartEntered!: () => void;
  const startEntered = new Promise<void>((resolve) => {
    signalStartEntered = resolve;
  });
  const startReleased = new Promise<void>((resolve) => {
    releaseStart = resolve;
  });
  const deps = dependencies({
    createTransport: (options) => {
      const transport = new FakeTransport(options);
      transport.startHook = async () => {
        signalStartEntered();
        await startReleased;
      };
      transports.push(transport);
      return transport;
    },
  });
  const controller = new SwarmController(mock.pi, deps);
  const context = createMockContext({ mode: "tui", hasUI: true });
  await controller.sessionStart({ reason: "startup" }, context.ctx);
  const first = controller.startNewGroup(context.ctx, false);
  await startEntered;
  const second = controller.startNewGroup(context.ctx, false);
  assert.equal(transports.length, 1);
  releaseStart();
  const [firstSnapshot, secondSnapshot] = await Promise.all([first, second]);
  assert.equal(transports.length, 1);
  assert.equal(secondSnapshot.groupId, firstSnapshot.groupId);
  await controller.sessionShutdown({ reason: "quit" }, context.ctx);
  assert.equal(transports[0]?.stopped, 1);
});

test("snapshot rejects a result that completes after session shutdown", async () => {
  const mock = createMockPi();
  const deps = dependencies();
  const controller = new SwarmController(mock.pi, deps);
  const context = createMockContext({ mode: "tui", hasUI: true });
  await controller.sessionStart({ reason: "startup" }, context.ctx);
  await controller.startNewGroup(context.ctx, false);
  let resolveList!: (peers: SwarmPeerDescription[]) => void;
  const transport = deps.transports[0];
  assert.ok(transport);
  transport.listPeersHook = () =>
    new Promise((resolve) => {
      resolveList = resolve;
    });
  const snapshot = controller.snapshot();
  await controller.sessionShutdown({ reason: "quit" }, context.ctx);
  resolveList([]);
  await assert.rejects(snapshot, /stale/u);
});

test("incoming messages use follow-up delivery and replies wake the peer", async () => {
  const mock = createMockPi();
  const deps = dependencies();
  const controller = new SwarmController(mock.pi, deps);
  const context = createMockContext({ mode: "tui", hasUI: true });
  await controller.sessionStart({ reason: "startup" }, context.ctx);
  await controller.startNewGroup(context.ctx, true);
  const receive = deps.transports[0]?.options.onMessage;
  assert.ok(receive);
  const issuedAt = Date.now();
  const expiry = { issuedAt, expiresAt: issuedAt + 120_000 };
  const deliverySignal = new AbortController().signal;
  await receive(
    {
      id: "msg_notify_123456",
      fromSessionId: "peer",
      fromName: "Peer",
      fromCwd: "/tmp/peer",
      toSessionId: "test-session",
      mode: "notify",
      text: "hello",
      ...expiry,
    },
    deliverySignal,
  );
  await receive(
    {
      id: "msg_request_12345",
      fromSessionId: "peer",
      toSessionId: "test-session",
      mode: "request",
      text: "check tests",
      ...expiry,
    },
    deliverySignal,
  );
  await receive(
    {
      id: "msg_reply_1234567",
      fromSessionId: "peer",
      toSessionId: "test-session",
      mode: "reply",
      text: "done",
      replyTo: "msg_request_12345",
      ...expiry,
    },
    deliverySignal,
  );
  await receive(
    {
      id: "msg_kickoff_12345",
      fromSessionId: "peer",
      toSessionId: "test-session",
      mode: "kickoff",
      text: "begin",
      launchId: "launch_12345678",
      ...expiry,
    },
    deliverySignal,
  );
  assert.deepEqual(
    mock.sentMessages.map(({ options }) => options),
    [
      { deliverAs: "followUp", triggerTurn: false },
      { deliverAs: "followUp", triggerTurn: true },
      { deliverAs: "followUp", triggerTurn: true },
      { deliverAs: "followUp", triggerTurn: true },
    ],
  );
  assert.equal(JSON.stringify(mock.sentMessages).includes("/tmp/peer"), true);
  (controller as unknown as { generation: number }).generation += 1;
  await assert.rejects(
    async () =>
      receive(
        {
          id: "msg_stale_1234567",
          fromSessionId: "peer",
          toSessionId: "test-session",
          mode: "notify",
          text: "must not be acknowledged",
          ...expiry,
        },
        deliverySignal,
      ),
    /stale|unavailable|changed/iu,
  );
  await controller.sessionShutdown({ reason: "quit" }, context.ctx);
});

type LeadTestContext = ReturnType<typeof createMockContext>;

async function leadTestSetup(directory: string, sessionId: string) {
  const mock = createMockPi();
  const transports: FakeTransport[] = [];
  const deps = {
    ...dependencies({
      createTransport: (options) => {
        const transport = new FakeTransport(options, directory);
        transports.push(transport);
        return transport;
      },
    }),
    runtimeBaseDirectory: directory,
  };
  const sessionManager = {
    getSessionId: () => sessionId,
    getSessionFile: () => join(directory, `${sessionId}.jsonl`),
    getSessionName: () => undefined,
    getBranch: () => [],
    getEntries: () => [],
  };
  const context = createMockContext({ cwd: directory, mode: "tui", hasUI: true, sessionManager });
  return { mock, transports, deps, sessionManager, context };
}

async function waitForRosterStatus(context: LeadTestContext): Promise<string | undefined> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const value = context.statuses.get("swarm-roster");
    if (value !== undefined) return value;
    await new Promise((resolve) => setImmediate(resolve));
  }
  return context.statuses.get("swarm-roster");
}

async function readLeadRecord(directory: string): Promise<{ sessionId?: string } | undefined> {
  try {
    return JSON.parse(await readFile(join(directory, "lead.json"), "utf8")) as { sessionId?: string };
  } catch {
    return undefined;
  }
}

const restoreHandoff: LeaderHandoffContent = {
  originalObjective: "Restore the group without a partial leader.",
  currentState: "The predecessor owns the group.",
  completedWork: "Published a complete handoff.",
  remainingWork: "Continue after restoration.",
  modifiedFiles: "None.",
  verification: "Controller-level post-commit degradation fixture.",
  decisions: "Degrade committed recovery steps without rolling back.",
  blocker: "None.",
  nextAction: "Continue the task.",
  artifacts: [],
};

async function prepareLeaderRestore(directory: string, suffix: string) {
  const predecessor = await leadTestSetup(directory, `old-${suffix}`);
  const predecessorController = new SwarmController(
    predecessor.mock.pi,
    predecessor.deps,
    createInMemorySwarmSettingsRuntime({
      leaderRecycling: { ...DEFAULT_LEADER_RECYCLING_SETTINGS, enabled: true, mode: "ask" },
    }),
  );
  await predecessorController.sessionStart({ reason: "startup" }, predecessor.context.ctx);
  await predecessorController.startNewGroup(predecessor.context.ctx, false);
  await (
    predecessorController as unknown as {
      leaderRuntime: { publish(content: LeaderHandoffContent, ctx: unknown): Promise<unknown> };
    }
  ).leaderRuntime.publish(restoreHandoff, predecessor.context.ctx);
  const entry = (predecessorController as unknown as { leaderRuntime: { staged: { entry: LeaderHandoffBridgeEntry } } })
    .leaderRuntime.staged.entry;
  const successor = await leadTestSetup(directory, `new-${suffix}`);
  const controller = new SwarmController(
    successor.mock.pi,
    successor.deps,
    createInMemorySwarmSettingsRuntime({
      leaderRecycling: { ...DEFAULT_LEADER_RECYCLING_SETTINGS, enabled: true, mode: "ask" },
    }),
  );
  await controller.sessionStart({ reason: "startup" }, successor.context.ctx);
  registerLeaderHandoffSuccessor(
    (successor.context.ctx as unknown as ExtensionContext).sessionManager,
    entry.token,
    entry.previousSessionFile,
    entry.lineageId,
    entry.generation,
  );
  return { predecessor, predecessorController, successor, controller, entry };
}

test("a registered failed leader restore does not fall through to standalone manager defaults", async () => {
  const mock = createMockPi();
  const deps = dependencies();
  const controller = new SwarmController(mock.pi, deps);
  const context = createMockContext({ mode: "tui", hasUI: true });
  registerLeaderHandoffSuccessor(
    (context.ctx as unknown as ExtensionContext).sessionManager,
    "failed-restore-token",
    "/tmp/failed-restore-predecessor.jsonl",
    "leader_failed_restore",
    2,
  );
  await controller.sessionStart({ reason: "new" }, context.ctx);
  assert.equal((controller as unknown as { defaultLead: boolean }).defaultLead, false);
  assert.equal(deps.transports.length, 0);
  assert.ok(defaultTestCwd);
  await assert.rejects(
    stat(join(defaultTestCwd, ".pi/agent-swarm/leader-lineages/leader_failed_restore")),
    (error: NodeJS.ErrnoException) => error.code === "ENOENT",
  );
  await controller.sessionShutdown({ reason: "quit" }, context.ctx);
});

test("leader restore verification failure before joining removes the dead predecessor lead record", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-restore-before-join-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const { predecessor, predecessorController, successor, controller, entry } = await prepareLeaderRestore(
    directory,
    "before",
  );
  assert.equal((await readLeadRecord(directory))?.sessionId, "old-before");
  await rm(entry.handoffPath);
  const runtime = (
    controller as unknown as { leaderRuntime: { restore(ctx: unknown, previous: string): Promise<string> } }
  ).leaderRuntime;
  assert.equal(await runtime.restore(successor.context.ctx, entry.previousSessionFile), "failed");
  assert.equal(await readLeadRecord(directory), undefined, JSON.stringify(successor.context.notifications));
  assert.equal((controller as unknown as { membership: unknown }).membership, undefined);
  assert.equal((controller as unknown as { defaultLead: boolean }).defaultLead, false);
  assert.equal((await readLeaderLineage(directory, entry.lineageId)).state, "failed");
  await controller.sessionShutdown({ reason: "quit" }, successor.context.ctx);
  await predecessorController.sessionShutdown({ reason: "quit" }, predecessor.context.ctx);
});

test("leader restore keeps the committed successor online when worker rebinding fails", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-restore-after-join-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const { predecessor, predecessorController, successor, controller, entry } = await prepareLeaderRestore(
    directory,
    "after",
  );
  (
    controller as unknown as { rebindWorkerLineages(ctx: unknown, previousSessionId: string): Promise<void> }
  ).rebindWorkerLineages = async () => {
    assert.equal((await readLeadRecord(directory))?.sessionId, "new-after");
    throw new Error("injected post-join restore failure");
  };
  const runtime = (
    controller as unknown as { leaderRuntime: { restore(ctx: unknown, previous: string): Promise<string> } }
  ).leaderRuntime;
  assert.equal(await runtime.restore(successor.context.ctx, entry.previousSessionFile), "restored");
  assert.equal((await readLeadRecord(directory))?.sessionId, "new-after");
  assert.notEqual((controller as unknown as { membership: unknown }).membership, undefined);
  assert.equal((controller as unknown as { leadSessionId: string }).leadSessionId, "new-after");
  assert.equal(successor.transports[0]?.stopped, 0);
  assert.equal((await readLeaderLineage(directory, entry.lineageId)).state, "active");
  assert.ok(successor.context.notifications.some((notice) => /rebind worker lineages/i.test(notice.message)));
  await controller.sessionShutdown({ reason: "quit" }, successor.context.ctx);
  await predecessorController.sessionShutdown({ reason: "quit" }, predecessor.context.ctx);
});

test("a post-commit recovery failure keeps worker ownership and retained follow-up text on the successor", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-restore-recoverable-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const { predecessor, predecessorController, successor, controller, entry } = await prepareLeaderRestore(
    directory,
    "recoverable",
  );
  await initializeWorkerLineage({
    projectRoot: directory,
    launch: {
      lineageId: "worker-restore-rollback",
      generation: 1,
      replacementCount: 0,
      policy: { taskProfile: "long", maxContextPercent: 50, maxReplacements: 3 },
    },
    leaderSessionId: entry.previousSessionId,
    workerSessionId: "worker-restore-rollback",
    specification: { cwd: directory, name: "Worker", allowRequests: false },
  });
  const deferred: SwarmMessage = {
    id: "deferred-recoverable",
    fromSessionId: "worker-restore-rollback",
    toSessionId: "new-recoverable",
    mode: "reply",
    text: "Deliver or retain this across failed post-commit recovery",
    issuedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
  };
  entry.deferredFollowUps = [deferred];
  const delivered: SwarmMessage[] = [];
  (controller as unknown as { receiveMessage(message: SwarmMessage): void }).receiveMessage = () => {
    throw new Error("injected deferred delivery failure");
  };
  (controller as unknown as { recoverProjectHandoffs(ctx: unknown): Promise<void> }).recoverProjectHandoffs =
    async () => {
      throw new Error("injected recoverProjectHandoffs failure");
    };
  const runtime = (
    controller as unknown as { leaderRuntime: { restore(ctx: unknown, previous: string): Promise<string> } }
  ).leaderRuntime;
  assert.equal(await runtime.restore(successor.context.ctx, entry.previousSessionFile), "restored");
  assert.deepEqual(delivered, []);
  assert.equal(
    (await readWorkerLineage(directory, "worker-restore-rollback")).leaderSessionId,
    (successor.context.ctx as unknown as ExtensionContext).sessionManager.getSessionId(),
  );
  const recovery = (
    controller as unknown as {
      leaderRestoreRecovery: { invite?: string; previousSessionId: string; deferredFollowUps: SwarmMessage[] };
    }
  ).leaderRestoreRecovery;
  assert.equal(recovery.invite, entry.invite);
  assert.equal(recovery.previousSessionId, entry.previousSessionId);
  assert.equal(recovery.deferredFollowUps[0]?.text, deferred.text);
  assert.ok(
    successor.context.notifications.some(
      (notice) => notice.message.includes("retained for recovery") && notice.message.includes(deferred.text),
    ),
    JSON.stringify(successor.context.notifications),
  );
  assert.equal((await readLeaderLineage(directory, entry.lineageId)).state, "active");
  await controller.sessionShutdown({ reason: "quit" }, successor.context.ctx);
  await predecessorController.sessionShutdown({ reason: "quit" }, predecessor.context.ctx);
});

test("manual new during waitForIdle is not misclassified as replacement shutdown", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-wait-idle-manual-new-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const { predecessor, predecessorController, successor, controller, entry } = await prepareLeaderRestore(
    directory,
    "manual-new",
  );
  const runtime = (
    predecessorController as unknown as {
      leaderRuntime: {
        staged: { entry: LeaderHandoffBridgeEntry } | undefined;
        applying: boolean;
        isLeaderReplacementShutdown(): boolean;
        handoffCommand(args: string, ctx: unknown): Promise<void>;
      };
    }
  ).leaderRuntime;
  let releaseIdle!: () => void;
  const applying = runtime
    .handoffCommand(`--apply ${entry.token}`, {
      ...(predecessor.context.ctx as unknown as Record<string, unknown>),
      waitForIdle: () =>
        new Promise<void>((resolve) => {
          releaseIdle = resolve;
        }),
      newSession: async () => {
        throw new Error("manual /new must cancel apply before successor creation");
      },
    } as never)
    .catch((error) => error);
  await vi.waitFor(() => assert.equal(runtime.applying, true));
  assert.equal(runtime.isLeaderReplacementShutdown(), false);
  await predecessorController.sessionShutdown({ reason: "new" }, predecessor.context.ctx);
  assert.equal(await readLeadRecord(directory), undefined);
  assert.equal(runtime.staged, undefined);
  assert.equal(runtime.isLeaderReplacementShutdown(), false);
  releaseIdle();
  assert.ok(await applying);
  await controller.sessionShutdown({ reason: "quit" }, successor.context.ctx);
});

test("lead record survives reload and the rejoined session restores the leader role", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-lead-"));
  t.onTestFinished(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  const first = await leadTestSetup(directory, "same-session");
  const controller = new SwarmController(first.mock.pi, first.deps);
  await controller.sessionStart({ reason: "startup" }, first.context.ctx);
  await controller.startNewGroup(first.context.ctx, false);
  assert.equal((await readLeadRecord(directory))?.sessionId, "same-session");

  await controller.sessionShutdown({ reason: "reload" }, first.context.ctx);
  // A reload comes right back through the reload handoff, so the lead record must
  // survive; deleting it would demote the whole group (and the lead itself) to WORKER.
  assert.equal((await readLeadRecord(directory))?.sessionId, "same-session");

  const reloaded = await leadTestSetup(directory, "same-session");
  const second = new SwarmController(
    reloaded.mock.pi,
    reloaded.deps,
    createInMemorySwarmSettingsRuntime({
      leaderRecycling: {
        enabled: true,
        mode: "ask",
        softContextPercent: 50,
        softContextTokens: 100_000,
        highWaterPercent: 75,
        maxReplacements: 3,
      },
    }),
  );
  await second.sessionStart({ reason: "reload" }, first.context.ctx);
  assert.equal(reloaded.transports[0]?.options.group.id, first.transports[0]?.options.group.id);
  const roster = await waitForRosterStatus(first.context);
  assert.equal(roster?.includes("LEADER"), true);
  assert.equal(reloaded.mock.rawPi.getActiveTools().includes("leader_handoff"), true);
  await second.sessionShutdown({ reason: "quit" }, first.context.ctx);
});

test("lead record is removed when the lead quits or leaves", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-lead-"));
  t.onTestFinished(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  const quitter = await leadTestSetup(directory, "quitting-lead");
  const first = new SwarmController(quitter.mock.pi, quitter.deps);
  await first.sessionStart({ reason: "startup" }, quitter.context.ctx);
  await first.startNewGroup(quitter.context.ctx, false);
  assert.equal((await readLeadRecord(directory))?.sessionId, "quitting-lead");
  await first.sessionShutdown({ reason: "quit" }, quitter.context.ctx);
  assert.equal(await readLeadRecord(directory), undefined);

  const leaver = await leadTestSetup(directory, "leaving-lead");
  const second = new SwarmController(leaver.mock.pi, leaver.deps);
  await second.sessionStart({ reason: "startup" }, leaver.context.ctx);
  await second.startNewGroup(leaver.context.ctx, false);
  assert.equal((await readLeadRecord(directory))?.sessionId, "leaving-lead");
  await second.leave(leaver.context.ctx);
  assert.equal(await readLeadRecord(directory), undefined);
  await second.sessionShutdown({ reason: "quit" }, leaver.context.ctx);
});

test("session replacement removes the replaced session's lead record", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-lead-"));
  t.onTestFinished(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  const replaced = await leadTestSetup(directory, "replaced-session");
  const controller = new SwarmController(replaced.mock.pi, replaced.deps);
  await controller.sessionStart({ reason: "startup" }, replaced.context.ctx);
  await controller.startNewGroup(replaced.context.ctx, false);
  assert.equal((await readLeadRecord(directory))?.sessionId, "replaced-session");

  const replacementContext = createMockContext({
    mode: "tui",
    hasUI: true,
    sessionManager: {
      getSessionId: () => "replacement-session",
      getSessionName: () => undefined,
      getBranch: () => [],
      getEntries: () => [],
    },
  });
  await controller.sessionStart({ reason: "startup" }, replacementContext.ctx);
  assert.equal(await readLeadRecord(directory), undefined);
  await controller.sessionShutdown({ reason: "quit" }, replacementContext.ctx);
});

test("member reload preserves another session's lead record", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-lead-"));
  t.onTestFinished(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  const member = await leadTestSetup(directory, "member-session");
  const controller = new SwarmController(member.mock.pi, member.deps);
  await controller.sessionStart({ reason: "startup" }, member.context.ctx);
  await controller.startNewGroup(member.context.ctx, false);
  await controller.setLead(member.context.ctx, {
    protocolVersion: 1,
    sessionId: "other-lead",
    endpointId: "b".repeat(24),
    cwd: directory,
    pid: 0,
    acceptsRequests: false,
  });
  assert.equal((await readLeadRecord(directory))?.sessionId, "other-lead");

  await controller.sessionShutdown({ reason: "reload" }, member.context.ctx);
  assert.equal((await readLeadRecord(directory))?.sessionId, "other-lead");

  const reloaded = await leadTestSetup(directory, "member-session");
  const second = new SwarmController(reloaded.mock.pi, reloaded.deps);
  await second.sessionStart({ reason: "reload" }, member.context.ctx);
  const roster = await waitForRosterStatus(member.context);
  assert.equal(roster?.includes("WORKER"), true);
  assert.equal((await readLeadRecord(directory))?.sessionId, "other-lead");
  await second.sessionShutdown({ reason: "quit" }, member.context.ctx);
});

test("a successor consumes deferred worker replies while ordinary peer replies keep their target", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-lead-reply-routing-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const member = await leadTestSetup(directory, "member-session");
  const controller = new SwarmController(member.mock.pi, member.deps);
  await controller.sessionStart({ reason: "startup" }, member.context.ctx);
  await controller.startNewGroup(member.context.ctx, false);
  const deferredMessage = {
    id: "msg_deferred_kickoff",
    kind: "handoff" as const,
    fromSessionId: "worker-a",
    fromName: "Worker A",
    toSessionId: "member-session",
    mode: "reply" as const,
    replyTo: "kickoff-a",
    text: "Deferred worker kickoff",
    timestamp: Date.now(),
  };
  (controller as unknown as { pendingKickoffIds: Set<string> }).pendingKickoffIds.add("kickoff-a");
  (
    controller as unknown as { receiveMessage(message: typeof deferredMessage, allowTrigger: boolean): void }
  ).receiveMessage(deferredMessage, false);
  const deferredPrompt = member.mock.sentMessages.at(-1);
  assert.equal((deferredPrompt?.options as { triggerTurn?: boolean } | undefined)?.triggerTurn, false);
  assert.equal((controller as unknown as { pendingKickoffIds: Set<string> }).pendingKickoffIds.size, 0);

  await controller.setLead(member.context.ctx, {
    protocolVersion: 1,
    sessionId: "other-lead",
    endpointId: "b".repeat(24),
    cwd: directory,
    pid: 0,
    acceptsRequests: false,
  });
  const transport = member.transports[0];
  if (!transport) throw new Error("transport missing");
  (controller as unknown as { recycling: object }).recycling = {
    state: "active",
    launch: { lineageId: "peer-lineage", generation: 1, policy: { taskProfile: "short" } },
  };
  await controller.send(member.context.ctx, {
    targetSessionId: "peer-session",
    mode: "reply",
    text: "Do not hijack an ordinary peer reply",
  });
  assert.equal(transport.messages.at(-1)?.toSessionId, "peer-session");

  // Simulate a watcher that has not refreshed lead.json yet: the original target is not
  // currently eligible, so the failed delivery must refresh and recompute the fallback.
  (controller as unknown as { leadSessionId: string }).leadSessionId = "member-session";
  (controller as unknown as { retiredLeadSessionIds: Set<string> }).retiredLeadSessionIds.clear();
  const fallbackTargets: string[] = [];
  transport.sendHook = (message) => {
    fallbackTargets.push(message.toSessionId);
    return { accepted: message.toSessionId === "other-lead", duplicate: false };
  };
  await controller.send(member.context.ctx, {
    targetSessionId: "member-session",
    mode: "reply",
    text: "Fallback only after the retired predecessor rejects delivery",
  });
  assert.deepEqual(fallbackTargets, ["member-session", "other-lead"]);
  await controller.sessionShutdown({ reason: "quit" }, member.context.ctx);
});

test("reply fallback refreshes through G1 and G2 before G3 accepts", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-three-generation-fallback-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const member = await leadTestSetup(directory, "fallback-worker");
  const controller = new SwarmController(member.mock.pi, member.deps);
  await controller.sessionStart({ reason: "startup" }, member.context.ctx);
  await controller.startNewGroup(member.context.ctx, false);
  const targets: string[] = [];
  const refreshes: string[] = [];
  const generations = ["g1", "g2", "g3"];
  const retired = (controller as unknown as { retiredLeadSessionIds: Set<string> }).retiredLeadSessionIds;
  retired.add("dead-g0");
  (controller as unknown as { leadSessionId: string }).leadSessionId = "dead-g0";
  (controller as unknown as { refreshLead(): Promise<void> }).refreshLead = async () => {
    const next = generations[refreshes.length];
    if (!next) throw new Error("unexpected extra refresh");
    const previous = refreshes.length === 0 ? "dead-g0" : generations[refreshes.length - 1];
    if (previous) retired.add(previous);
    refreshes.push(next);
    (controller as unknown as { leadSessionId: string }).leadSessionId = next;
  };
  const transport = member.transports[0];
  if (!transport) throw new Error("transport missing");
  transport.sendHook = (message) => {
    targets.push(message.toSessionId);
    return { accepted: message.toSessionId === "g3", duplicate: false };
  };
  await controller.send(member.context.ctx, {
    targetSessionId: "dead-g0",
    mode: "reply",
    text: "Follow every rejected generation",
  });
  assert.deepEqual(targets, ["dead-g0", "g1", "g2", "g3"]);
  assert.deepEqual(refreshes, ["g1", "g2", "g3"]);
  await controller.sessionShutdown({ reason: "quit" }, member.context.ctx);
});

test("restoring and empty active contexts reject handoff replies instead of ghost acknowledging them", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-restore-reject-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const member = await leadTestSetup(directory, "restore-recipient");
  const controller = new SwarmController(member.mock.pi, member.deps);
  await controller.sessionStart({ reason: "startup" }, member.context.ctx);
  await controller.startNewGroup(member.context.ctx, false);
  const onMessage = member.transports[0]?.options.onMessage;
  assert.ok(onMessage);
  const handoffReply = {
    id: "msg_restore_handoff",
    kind: "handoff" as const,
    fromSessionId: "worker-restore",
    toSessionId: "restore-recipient",
    mode: "reply" as const,
    replyTo: "kickoff-restore",
    text: "reject while restoration is not ready",
    issuedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
  };
  (controller as unknown as { leaderRuntime: { restoring: object } }).leaderRuntime.restoring = {};
  await assert.rejects(
    async () => onMessage(handoffReply, new AbortController().signal),
    /restor|unavailable|try again/i,
  );
  (controller as unknown as { leaderRuntime: { restoring?: object } }).leaderRuntime.restoring = undefined;
  (controller as unknown as { leaderRuntime: { staged?: object } }).leaderRuntime.staged = { entry: {} };
  await assert.rejects(async () => onMessage(handoffReply, new AbortController().signal), /handing off|successor/i);
  (controller as unknown as { leaderRuntime: { staged?: object } }).leaderRuntime.staged = undefined;
  (controller as unknown as { activeContext?: unknown }).activeContext = undefined;
  await assert.rejects(
    async () => onMessage(handoffReply, new AbortController().signal),
    /stale|unavailable|changed|restor|active context|not accepted/i,
  );
  assert.equal(member.mock.sentMessages.length, 0);
  assert.equal((controller as unknown as { pendingKickoffIds: Set<string> }).pendingKickoffIds.size, 0);
  await controller.sessionShutdown({ reason: "quit" }, member.context.ctx);
});

test("a live retired lead still receives the direct reply to its request", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-live-retired-lead-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const worker = await leadTestSetup(directory, "worker-c");
  const controller = new SwarmController(worker.mock.pi, worker.deps);
  await controller.sessionStart({ reason: "startup" }, worker.context.ctx);
  await controller.startNewGroup(worker.context.ctx, false);
  await controller.send(worker.context.ctx, {
    targetSessionId: "worker-c-peer",
    mode: "request",
    text: "Request sent while this session was LeadA",
  });
  await controller.setLead(worker.context.ctx, {
    protocolVersion: 1,
    sessionId: "worker-b",
    endpointId: "b".repeat(24),
    cwd: directory,
    pid: 0,
    acceptsRequests: false,
  });
  const transport = worker.transports[0];
  if (!transport) throw new Error("transport missing");
  const messagesBeforeReply = transport.messages.length;
  await controller.send(worker.context.ctx, {
    targetSessionId: "worker-c",
    mode: "reply",
    text: "Reply must reach the still-live LeadA",
  });
  assert.equal(transport.messages.at(-1)?.toSessionId, "worker-c");
  assert.equal(
    transport.messages.slice(messagesBeforeReply).some((message) => message.toSessionId === "worker-b"),
    false,
  );
  await controller.setLead(worker.context.ctx, {
    protocolVersion: 1,
    sessionId: "worker-c",
    endpointId: "c".repeat(24),
    cwd: directory,
    pid: 0,
    acceptsRequests: false,
  });
  assert.equal(
    (controller as unknown as { retiredLeadSessionIds: Set<string> }).retiredLeadSessionIds.has("worker-c"),
    false,
  );
  await controller.sessionShutdown({ reason: "quit" }, worker.context.ctx);
});

test("reload without a lead record stays worker without recreating one", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-lead-"));
  t.onTestFinished(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  const first = await leadTestSetup(directory, "same-session");
  const controller = new SwarmController(first.mock.pi, first.deps);
  await controller.sessionStart({ reason: "startup" }, first.context.ctx);
  await controller.startNewGroup(first.context.ctx, false);
  await rm(join(directory, "lead.json"), { force: true });

  await controller.sessionShutdown({ reason: "reload" }, first.context.ctx);
  assert.equal(await readLeadRecord(directory), undefined);

  const reloaded = await leadTestSetup(directory, "same-session");
  const second = new SwarmController(reloaded.mock.pi, reloaded.deps);
  await second.sessionStart({ reason: "reload" }, first.context.ctx);
  const roster = await waitForRosterStatus(first.context);
  assert.equal(roster?.includes("WORKER"), true);
  assert.equal(await readLeadRecord(directory), undefined);
  await second.sessionShutdown({ reason: "quit" }, first.context.ctx);
});

test("setColorPalette persists the palette and remaps this session's hue slot", async () => {
  const mock = createMockPi();
  const deps = dependencies();
  const settings = createInMemorySwarmSettingsRuntime();
  const controller = new SwarmController(mock.pi, deps, settings);
  const context = createMockContext({ mode: "tui", hasUI: true });
  await controller.sessionStart({ reason: "startup" }, context.ctx);
  await controller.startNewGroup(context.ctx, false);
  await controller.setOwnColor(context.ctx, "#c22d40");
  assert.equal(deps.transports[0]?.options.peer.color, "#c22d40");

  await controller.setColorPalette(context.ctx, "bright");
  assert.equal(settings.get().settings.colorPalette, "bright");
  // Muted red maps onto bright red: the session keeps its hue slot.
  assert.equal(deps.transports[0]?.options.peer.color, "#db5855");

  // A custom hex outside both palettes is left untouched by palette switches.
  await controller.setOwnColor(context.ctx, "#123456");
  await controller.setColorPalette(context.ctx, "muted");
  assert.equal(settings.get().settings.colorPalette, "muted");
  assert.equal(deps.transports[0]?.options.peer.color, "#123456");
  await controller.sessionShutdown({ reason: "quit" }, context.ctx);
});

test("human session is auto-named from the first turns after the third turn", async () => {
  const mock = createMockPi();
  const completions: Array<{ model: unknown; prompt: string }> = [];
  const currentModel = { provider: "test-provider", id: "test-model" };
  const deps = dependencies({
    completeSessionTitle: async (_ctx, model, prompt) => {
      completions.push({ model, prompt });
      return "修复登录页样式";
    },
  });
  const controller = new SwarmController(mock.pi, deps);
  const context = createMockContext({
    mode: "tui",
    hasUI: true,
    model: currentModel,
    sessionManager: {
      getSessionId: () => "0a1b2c3d-rest",
      getSessionName: () => undefined,
      getEntries: () => [],
      getBranch: () => [
        { type: "message", message: { role: "user", content: "帮我修复登录页的样式问题", timestamp: 1 } },
        { type: "message", message: { role: "user", content: "按钮还是歪的", timestamp: 2 } },
      ],
    },
  });
  await controller.sessionStart({ reason: "startup" }, context.ctx);
  assert.equal(mock.sessionName, "SOLO-0a1b2c3d");

  await controller.noteTurnEnd(context.ctx);
  await controller.noteTurnEnd(context.ctx);
  assert.equal(completions.length, 0);
  await controller.noteTurnEnd(context.ctx);
  assert.equal(completions.length, 1);
  assert.equal(completions[0]?.model, currentModel);
  assert.match(completions[0]?.prompt ?? "", /帮我修复登录页的样式问题/u);
  assert.equal(mock.sessionName, "修复登录页样式");
  assert.match(context.statuses.get("swarm-roster") ?? "", /修复登录页样式/u);

  // After the rename the default name is gone, so later turns never complete again.
  await controller.noteTurnEnd(context.ctx);
  assert.equal(completions.length, 1);
  await controller.sessionShutdown({ reason: "quit" }, context.ctx);
});

test("auto-naming skips spawned children, disabled settings, and user-named sessions", async () => {
  // A spawned child (launch envelope) is never eligible.
  const childMock = createMockPi();
  let childCompletions = 0;
  const childDeps = dependencies({
    environment: {
      PI_SWARM_INVITE: formatInvite(createGroup(Buffer.alloc(32, 9)).secret),
      PI_SWARM_PARENT_SESSION_ID: "parent",
      PI_SWARM_LAUNCH_ID: "launch_1234567890",
      PI_SWARM_KICKOFF_CAPABILITY: "kickoff_1234567890abcdef",
    },
    completeSessionTitle: async () => {
      childCompletions += 1;
      return "不应出现";
    },
  });
  const child = new SwarmController(childMock.pi, childDeps);
  const childContext = createMockContext({ mode: "tui", hasUI: true, model: { provider: "p", id: "m" } });
  await child.sessionStart({ reason: "startup" }, childContext.ctx);
  for (let turn = 0; turn < 4; turn++) await child.noteTurnEnd(childContext.ctx);
  assert.equal(childCompletions, 0);
  await child.sessionShutdown({ reason: "quit" }, childContext.ctx);

  // autoName=false blocks the completion entirely.
  const disabledMock = createMockPi();
  let disabledCompletions = 0;
  const disabledSettings = createInMemorySwarmSettingsRuntime();
  await disabledSettings.update({ autoName: false });
  const disabled = new SwarmController(
    disabledMock.pi,
    dependencies({
      completeSessionTitle: async () => {
        disabledCompletions += 1;
        return "不应出现";
      },
    }),
    disabledSettings,
  );
  const disabledContext = createMockContext({ mode: "tui", hasUI: true, model: { provider: "p", id: "m" } });
  await disabled.sessionStart({ reason: "startup" }, disabledContext.ctx);
  for (let turn = 0; turn < 3; turn++) await disabled.noteTurnEnd(disabledContext.ctx);
  assert.equal(disabledCompletions, 0);
  await disabled.sessionShutdown({ reason: "quit" }, disabledContext.ctx);

  // A name set outside the extension before the threshold turns auto-naming off.
  const renamedMock = createMockPi();
  let renamedCompletions = 0;
  const renamed = new SwarmController(
    renamedMock.pi,
    dependencies({
      completeSessionTitle: async () => {
        renamedCompletions += 1;
        return "不应出现";
      },
    }),
  );
  const renamedContext = createMockContext({ mode: "tui", hasUI: true, model: { provider: "p", id: "m" } });
  await renamed.sessionStart({ reason: "startup" }, renamedContext.ctx);
  await renamed.noteSessionInfoChanged("我的窗口", renamedContext.ctx);
  for (let turn = 0; turn < 3; turn++) await renamed.noteTurnEnd(renamedContext.ctx);
  assert.equal(renamedCompletions, 0);
  await renamed.sessionShutdown({ reason: "quit" }, renamedContext.ctx);
});

test("a user rename during the title completion wins over the auto-name", async () => {
  const mock = createMockPi();
  const deps = dependencies({
    completeSessionTitle: async () => {
      // The user renames the session while the completion is in flight.
      mock.rawPi.setSessionName("手动命名");
      return "自动标题";
    },
  });
  const controller = new SwarmController(mock.pi, deps);
  const context = createMockContext({
    mode: "tui",
    hasUI: true,
    model: { provider: "p", id: "m" },
    sessionManager: {
      getSessionId: () => "test-session",
      getSessionName: () => undefined,
      getEntries: () => [],
      getBranch: () => [{ type: "message", message: { role: "user", content: "帮我修登录页", timestamp: 1 } }],
    },
  });
  await controller.sessionStart({ reason: "startup" }, context.ctx);
  for (let turn = 0; turn < 3; turn++) await controller.noteTurnEnd(context.ctx);
  assert.equal(mock.sessionName, "手动命名");
  await controller.sessionShutdown({ reason: "quit" }, context.ctx);
});

test("auto-name failures stay silent, keep the default name, and are recorded", async () => {
  const mock = createMockPi();
  const deps = dependencies({
    completeSessionTitle: async () => {
      throw new Error("provider exploded");
    },
  });
  const controller = new SwarmController(mock.pi, deps);
  const context = createMockContext({
    mode: "tui",
    hasUI: true,
    model: { provider: "p", id: "m" },
    sessionManager: {
      getSessionId: () => "test-session",
      getSessionName: () => undefined,
      getEntries: () => [],
      getBranch: () => [{ type: "message", message: { role: "user", content: "调试构建", timestamp: 1 } }],
    },
  });
  await controller.sessionStart({ reason: "startup" }, context.ctx);
  for (let turn = 0; turn < 3; turn++) await controller.noteTurnEnd(context.ctx);
  assert.equal(mock.sessionName, "SOLO-test-ses");
  assert.deepEqual(context.notifications, []);
  const failure = mock.entries.find((entry) => entry.customType === "pi-swarm-auto-name");
  assert.match(String((failure?.data as { error?: string } | undefined)?.error ?? ""), /provider exploded/u);
  await controller.sessionShutdown({ reason: "quit" }, context.ctx);
});

test("a failed auto-name attempt is retried on a later turn", async () => {
  const mock = createMockPi();
  let completions = 0;
  const deps = dependencies({
    completeSessionTitle: async () => {
      completions += 1;
      if (completions === 1) throw new Error("provider exploded");
      return "重试后的标题";
    },
  });
  const controller = new SwarmController(mock.pi, deps);
  const context = createMockContext({
    mode: "tui",
    hasUI: true,
    model: { provider: "p", id: "m" },
    sessionManager: {
      getSessionId: () => "test-session",
      getSessionName: () => undefined,
      getEntries: () => [],
      getBranch: () => [{ type: "message", message: { role: "user", content: "调试构建", timestamp: 1 } }],
    },
  });
  await controller.sessionStart({ reason: "startup" }, context.ctx);
  for (let turn = 0; turn < 3; turn++) await controller.noteTurnEnd(context.ctx);
  assert.equal(completions, 1);
  assert.equal(mock.sessionName, "SOLO-test-ses");
  await controller.noteTurnEnd(context.ctx);
  assert.equal(completions, 2);
  assert.equal(mock.sessionName, "重试后的标题");
  // After a successful naming the session no longer carries the default name.
  await controller.noteTurnEnd(context.ctx);
  assert.equal(completions, 2);
  await controller.sessionShutdown({ reason: "quit" }, context.ctx);
});

test("an unresolvable autoNameModel warns once and keeps the default name", async () => {
  const mock = createMockPi();
  let completions = 0;
  const settings = createInMemorySwarmSettingsRuntime();
  await settings.update({ autoNameModel: "missing/model" });
  const deps = dependencies({
    completeSessionTitle: async () => {
      completions += 1;
      return "不应出现";
    },
  });
  const controller = new SwarmController(mock.pi, deps, settings);
  const context = createMockContext({
    mode: "tui",
    hasUI: true,
    model: { provider: "p", id: "m" },
    modelRegistry: { find: () => undefined },
  });
  await controller.sessionStart({ reason: "startup" }, context.ctx);
  for (let turn = 0; turn < 3; turn++) await controller.noteTurnEnd(context.ctx);
  assert.equal(completions, 0);
  assert.equal(mock.sessionName, "SOLO-test-ses");
  assert.ok(context.notifications.some((n) => n.level === "warning" && n.message.includes("autoNameModel")));
  await controller.sessionShutdown({ reason: "quit" }, context.ctx);
});

test("proxy-injected ACP status noise is rejected and retried on the next turn", async () => {
  const mock = createMockPi();
  let attempts = 0;
  const controller = new SwarmController(
    mock.pi,
    dependencies({
      completeSessionTitle: async () => {
        attempts += 1;
        if (attempts === 1) {
          return "\n📊 [ACP] acp_status result:\n<acp_status_report>\nContext: 10%\n</acp_status_report>\n";
        }
        return "\n📊 [ACP] acp_status result:\n<acp_status_report>\nContext: 10%\n</acp_status_report>\n<title>风扇控制PCB设计</title>";
      },
    }),
  );
  const context = createMockContext({
    mode: "tui",
    hasUI: true,
    model: { provider: "p", id: "m" },
    sessionManager: {
      getSessionId: () => "01a22fd0-rest",
      getSessionName: () => undefined,
      getEntries: () => [],
      getBranch: () => [
        { type: "message", message: { role: "user", content: "设计一个散热风扇控制PCB", timestamp: 1 } },
      ],
    },
  });
  await controller.sessionStart({ reason: "startup" }, context.ctx);
  for (let turn = 0; turn < 3; turn++) await controller.noteTurnEnd(context.ctx);
  assert.equal(attempts, 1);
  assert.equal(mock.sessionName, "SOLO-01a22fd0");
  await controller.noteTurnEnd(context.ctx);
  assert.equal(attempts, 2);
  assert.equal(mock.sessionName, "风扇控制PCB设计");
  await controller.sessionShutdown({ reason: "quit" }, context.ctx);
});

test("external-turn events auto-name sessions that bypass Pi turns and respect thresholds and lifecycle", async () => {
  const mock = createMockPi();
  const prompts: string[] = [];
  const controller = new SwarmController(
    mock.pi,
    dependencies({
      completeSessionTitle: async (_ctx, _model, prompt) => {
        prompts.push(prompt);
        return "<title>鞋柜风扇PCB</title>";
      },
    }),
  );
  const context = createMockContext({
    mode: "tui",
    hasUI: true,
    model: { provider: "p", id: "m" },
    sessionManager: {
      getSessionId: () => "01a23c37-rest",
      getSessionName: () => undefined,
      getEntries: () => [],
      getBranch: () => [],
    },
  });
  await controller.sessionStart({ reason: "startup" }, context.ctx);
  assert.equal(mock.sessionName, "SOLO-01a23c37");

  // A very short first external turn waits for more context instead of firing prematurely.
  await controller.noteExternalTurn({ userText: "你好", completedRun: true });
  assert.equal(prompts.length, 0);
  assert.equal(mock.sessionName, "SOLO-01a23c37");

  // Once accumulated external text reaches the minimum semantic threshold on a completed run, naming fires immediately.
  await controller.noteExternalTurn({
    userText: "请帮我为家用木板鞋柜机柜设计一套六路温控散热风扇PCB方案",
    completedRun: true,
  });
  assert.equal(prompts.length, 1);
  assert.match(prompts[0] ?? "", /六路温控散热风扇PCB方案/u);
  assert.equal(mock.sessionName, "鞋柜风扇PCB");
  assert.match(context.statuses.get("swarm-roster") ?? "", /鞋柜风扇PCB/u);

  let secondCompletionDone!: () => void;
  const secondCompletionPromise = new Promise<void>((resolve) => {
    secondCompletionDone = resolve;
  });
  const secondMock = createMockPi();
  const secondPrompts: string[] = [];
  const secondController = new SwarmController(
    secondMock.pi,
    dependencies({
      completeSessionTitle: async (_ctx, _model, prompt) => {
        secondPrompts.push(prompt);
        queueMicrotask(secondCompletionDone);
        return "<title>调度模块超时重试重构</title>";
      },
    }),
  );
  const second = createMockContext({
    mode: "tui",
    hasUI: true,
    model: { provider: "p", id: "m" },
    sessionManager: {
      getSessionId: () => "01a23c38-rest",
      getSessionName: () => undefined,
      getEntries: () => [],
      getBranch: () => [],
    },
  });
  await secondController.sessionStart({ reason: "new" }, second.ctx);
  assert.equal(secondMock.sessionName, "SOLO-01a23c38");
  await secondController.activateLeaderForUser(second.ctx, "Promote before auto-name");
  assert.equal(secondMock.sessionName, "MANAGER-01a23c38");
  secondMock.eventBus.emit("pi-agent-swarm:external-turn:v1", {
    userText: "重构分布式任务调度模块的超时重试机制与状态机测试",
    completedRun: true,
  });
  await secondCompletionPromise;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(secondPrompts.length, 1);
  assert.doesNotMatch(secondPrompts[0] ?? "", /鞋柜/u);
  assert.equal(secondMock.sessionName, "MAN-调度模块超时重试重构");
  await secondController.sessionShutdown({ reason: "quit" }, second.ctx);

  // After shutdown, stray external-turn events are ignored cleanly.
  secondMock.eventBus.emit("pi-agent-swarm:external-turn:v1", {
    userText: "这条关闭后的外部事件不应该被处理也不应该报错",
    completedRun: true,
  });
  assert.equal(secondPrompts.length, 1);
});

const testHandoff: WorkerHandoffContent = {
  originalObjective: "Fix the parser",
  currentState: "The regression is isolated",
  completedWork: "Added a fixture",
  remainingWork: "Repair the implementation",
  modifiedFiles: "/project/src/parser.ts",
  verification: "The fixture fails",
  decisions: "Preserve the public API",
  blocker: "None",
  nextAction: "Edit the parser",
  artifacts: [],
};

async function recyclingWorker(percent: number | null, withRecycling = true) {
  const projectRoot = await mkdtemp(join(tmpdir(), "pi-swarm-worker-recycling-"));
  const mock = createMockPi();
  const deps = dependencies({
    environment: {
      PI_SWARM_INVITE: formatInvite(createGroup(Buffer.alloc(32, 23)).secret),
      PI_SWARM_PARENT_SESSION_ID: "leader-session",
      PI_SWARM_LAUNCH_ID: "launch_1234567890",
      PI_SWARM_KICKOFF_CAPABILITY: "kickoff_1234567890abcdef",
      PI_SWARM_CHILD_NAME: "Worker",
      PI_SWARM_ACCEPT_REQUESTS: "1",
      ...(withRecycling
        ? {
            PI_SWARM_CONTEXT_RECYCLING: JSON.stringify({
              lineageId: "lineage_12345678",
              generation: 1,
              replacementCount: 0,
              policy: { taskProfile: "long", maxContextPercent: 50, maxReplacements: 2 },
            }),
          }
        : {}),
    },
  });
  let aborts = 0;
  const context = createMockContext({
    cwd: projectRoot,
    mode: "tui",
    hasUI: true,
    model: { provider: "p", id: "m" },
    modelRegistry: { find: () => ({ provider: "p", id: "m" }) },
    getContextUsage: () => ({ tokens: percent === null ? null : percent * 10, contextWindow: 1000, percent }),
    abort: () => {
      aborts += 1;
    },
    sessionManager: {
      getSessionId: () => "worker-session",
      getSessionName: () => "Worker",
      getEntries: () => [],
      getBranch: () => [],
    },
  });
  const controller = new SwarmController(mock.pi, deps);
  await controller.sessionStart({ reason: "startup" }, context.ctx);
  const transport = deps.transports[0];
  await transport?.options.onMessage(
    {
      id: "msg_kickoff",
      fromSessionId: "leader-session",
      toSessionId: "worker-session",
      mode: "kickoff",
      text: testHandoff.originalObjective,
      issuedAt: 1_800_000_000_000,
      expiresAt: 1_800_000_100_000,
      launchId: "launch_1234567890",
    },
    new AbortController().signal,
  );
  return {
    projectRoot,
    mock,
    deps,
    context,
    controller,
    transport,
    get aborts() {
      return aborts;
    },
  };
}

test("an unfinished worker crossing 50 percent freezes ordinary requests and requests a handoff without aborting", async () => {
  const worker = await recyclingWorker(52);
  await worker.controller.agentSettled(worker.context.ctx);
  assert.equal(worker.aborts, 0);
  assert.equal(worker.transport?.options.peer.acceptsRequests, false);
  const prompt = worker.mock.sentMessages.at(-1);
  assert.equal((prompt?.options as { triggerTurn?: boolean } | undefined)?.triggerTurn, true);
  assert.match(JSON.stringify(prompt?.message), /handoff/iu);
  assert.match(JSON.stringify(prompt?.message), /0001-handoff.md/u);
  const lineage = await readWorkerLineage(worker.projectRoot, "lineage_12345678");
  assert.equal(lineage.state, "handoff_pending");
  assert.equal(lineage.contextUsage?.percent, 52);
  await worker.controller.sessionShutdown({ reason: "quit" }, worker.context.ctx);
});

test("a completed task at 52 percent reports completion without requesting a successor", async () => {
  const worker = await recyclingWorker(52);
  await worker.controller.send(worker.context.ctx, {
    targetSessionId: "leader-session",
    text: "Done",
    mode: "reply",
    replyTo: "msg_kickoff",
    taskStatus: "completed",
  });
  const sentBefore = worker.mock.sentMessages.length;
  await worker.controller.agentSettled(worker.context.ctx);
  assert.equal(worker.mock.sentMessages.length, sentBefore);
  const lineage = await readWorkerLineage(worker.projectRoot, "lineage_12345678");
  assert.equal(lineage.state, "completed");
  await worker.controller.sessionShutdown({ reason: "quit" }, worker.context.ctx);
});

test("a non-recycling peer reply preserves its explicit target", async () => {
  const mock = createMockPi();
  const deps = dependencies();
  const controller = new SwarmController(mock.pi, deps);
  const context = createMockContext({ mode: "tui", hasUI: true });
  await controller.sessionStart({ reason: "startup" }, context.ctx);
  await controller.startNewGroup(context.ctx, true);
  await controller.send(context.ctx, {
    targetSessionId: "peer",
    text: "Reply only to the requesting peer",
    mode: "reply",
    replyTo: "msg_request_12345",
  });
  assert.equal(deps.transports[0]?.messages.at(-1)?.toSessionId, "peer");
  await controller.sessionShutdown({ reason: "quit" }, context.ctx);
});

test("a non-recycling worker reply falls back to the replacement lead after the original parent rejects it", async () => {
  const worker = await recyclingWorker(10, false);
  (worker.controller as unknown as { leadSessionId: string }).leadSessionId = "successor-leader";
  (worker.controller as unknown as { retiredLeadSessionIds: Set<string> }).retiredLeadSessionIds.add("leader-session");
  if (!worker.transport) throw new Error("transport missing");
  worker.transport.sendHook = (message) => ({
    accepted: message.toSessionId === "successor-leader",
    duplicate: false,
  });
  await worker.controller.send(worker.context.ctx, {
    targetSessionId: "leader-session",
    text: "Done after leader replacement without worker recycling",
    mode: "reply",
    replyTo: "msg_kickoff",
  });
  assert.equal(worker.transport?.messages.at(-1)?.toSessionId, "successor-leader");
  await worker.controller.sessionShutdown({ reason: "quit" }, worker.context.ctx);
});

test("a worker reply falls back to the replacement lead after the original parent rejects it", async () => {
  const worker = await recyclingWorker(52);
  (worker.controller as unknown as { leadSessionId: string }).leadSessionId = "successor-leader";
  (worker.controller as unknown as { retiredLeadSessionIds: Set<string> }).retiredLeadSessionIds.add("leader-session");
  if (!worker.transport) throw new Error("transport missing");
  worker.transport.sendHook = (message) => ({
    accepted: message.toSessionId === "successor-leader",
    duplicate: false,
  });
  await worker.controller.send(worker.context.ctx, {
    targetSessionId: "leader-session",
    text: "Done after leader replacement",
    mode: "reply",
    replyTo: "msg_kickoff",
    taskStatus: "completed",
  });
  assert.equal(worker.transport?.messages.at(-1)?.toSessionId, "successor-leader");
  await worker.controller.sessionShutdown({ reason: "quit" }, worker.context.ctx);
});

test("a structured handoff is published before its control message and keeps the old worker frozen", async () => {
  const worker = await recyclingWorker(52);
  await worker.controller.agentSettled(worker.context.ctx);
  const result = await worker.controller.publishHandoff(worker.context.ctx, testHandoff);
  assert.match(result.handoffPath, /0001-handoff.md$/u);
  const control = worker.transport?.messages.at(-1);
  assert.equal(control?.kind, "handoff");
  assert.equal(control?.mode, "notify");
  assert.equal(control?.toSessionId, "leader-session");
  assert.equal(control?.text, result.handoffPath);
  const lineage = await readWorkerLineage(worker.projectRoot, "lineage_12345678");
  assert.equal(lineage.state, "handoff_ready");
  assert.equal(worker.transport?.options.peer.acceptsRequests, false);
  await worker.controller.sessionShutdown({ reason: "quit" }, worker.context.ctx);
});

test("repeated missing handoffs stop recycling with a durable failure", async () => {
  const worker = await recyclingWorker(52);
  await worker.controller.agentSettled(worker.context.ctx);
  await worker.controller.agentSettled(worker.context.ctx);
  await worker.controller.agentSettled(worker.context.ctx);
  const lineage = await readWorkerLineage(worker.projectRoot, "lineage_12345678");
  assert.equal(lineage.state, "failed");
  const notifications = worker.transport?.messages.filter((message) => message.mode === "notify") ?? [];
  assert.ok(notifications.some((message) => /no structured handoff/u.test(message.text)));
  await worker.controller.sessionShutdown({ reason: "quit" }, worker.context.ctx);
});

test("a rejected handoff delivery keeps the durable handoff ready for the successor", async () => {
  const worker = await recyclingWorker(52);
  await worker.controller.agentSettled(worker.context.ctx);
  if (worker.transport) {
    worker.transport.sendHook = (message) =>
      message.kind === "handoff" ? { accepted: false, duplicate: false, code: "context_handoff" } : undefined;
  }
  await assert.rejects(worker.controller.publishHandoff(worker.context.ctx, testHandoff), /rejected the handoff/iu);
  // The published document stays adoptable; recovery only scans handoff_ready, so demoting it
  // would orphan the handoff until the worker retries.
  assert.equal((await readWorkerLineage(worker.projectRoot, "lineage_12345678")).state, "handoff_ready");
  // A delivery failure must not freeze the worker: the same handoff can be re-delivered once the
  // transport accepts it again.
  if (worker.transport) worker.transport.sendHook = undefined;
  const retried = await worker.controller.publishHandoff(worker.context.ctx, testHandoff);
  assert.match(retried.handoffPath, /0001-handoff.md$/u);
  assert.equal((await readWorkerLineage(worker.projectRoot, "lineage_12345678")).state, "handoff_ready");
  await worker.controller.agentSettled(worker.context.ctx);
  const prompt = worker.mock.sentMessages.at(-1);
  assert.equal((prompt?.options as { triggerTurn?: boolean } | undefined)?.triggerTurn, true);
  assert.match(JSON.stringify(prompt?.message), /handoff/iu);
  await worker.controller.sessionShutdown({ reason: "quit" }, worker.context.ctx);
});

test("a lost handoff acknowledgement cannot roll back an already launched successor", async () => {
  const worker = await recyclingWorker(52);
  await worker.controller.agentSettled(worker.context.ctx);
  if (worker.transport) {
    worker.transport.sendHook = async (message) => {
      if (message.kind !== "handoff") return undefined;
      await updateWorkerLineage(worker.projectRoot, "lineage_12345678", {
        currentGeneration: 2,
        replacementCount: 1,
        state: "working",
      });
      return { accepted: false, duplicate: false, code: "delivery_failed" };
    };
  }
  const result = await worker.controller.publishHandoff(worker.context.ctx, testHandoff);
  assert.match(result.handoffPath, /0001-handoff.md$/u);
  const lineage = await readWorkerLineage(worker.projectRoot, "lineage_12345678");
  assert.equal(lineage.currentGeneration, 2);
  assert.equal(lineage.state, "working");
  await worker.controller.sessionShutdown({ reason: "quit" }, worker.context.ctx);
});

test("a name change outside the extension refreshes the transport name and footer badge", async () => {
  const mock = createMockPi();
  const deps = dependencies();
  const controller = new SwarmController(mock.pi, deps);
  const context = createMockContext({ mode: "tui", hasUI: true });
  await controller.sessionStart({ reason: "startup" }, context.ctx);
  await controller.startNewGroup(context.ctx, false);
  assert.match(context.statuses.get("swarm-roster") ?? "", /MANAGER-test-ses/u);

  // Pi's /name updates the session metadata and fires session_info_changed.
  mock.rawPi.setSessionName("支付网关联调");
  await controller.noteSessionInfoChanged("支付网关联调", context.ctx);
  assert.equal(deps.transports[0]?.options.peer.name, "支付网关联调");
  assert.match(context.statuses.get("swarm-roster") ?? "", /支付网关联调/u);
  await controller.sessionShutdown({ reason: "quit" }, context.ctx);
});

test("restored deferred replies bypass the defer gate that still rejects ordinary replies", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-deferred-replay-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const member = await leadTestSetup(directory, "member-session");
  const controller = new SwarmController(member.mock.pi, member.deps);
  await controller.sessionStart({ reason: "startup" }, member.context.ctx);
  await controller.startNewGroup(member.context.ctx, false);
  const runtime = (controller as unknown as { leaderRuntime: { staged?: object; restoring?: object } }).leaderRuntime;
  // A successor that is still running its recovery steps has no staged handoff to defer into, so an
  // ordinary inbound reply must fail loudly instead of being acknowledged and dropped.
  runtime.restoring = {};
  const receive = (
    controller as unknown as { receiveMessage(message: unknown, allowTrigger: boolean, bypass?: boolean): boolean }
  ).receiveMessage.bind(controller);
  const restored = {
    id: "msg_restored_reply",
    kind: "notify" as const,
    fromSessionId: "worker-a",
    toSessionId: "member-session",
    mode: "notify" as const,
    text: "Reply ACKed by the previous leader",
    timestamp: Date.now(),
  };
  assert.throws(() => receive(restored, false), /no longer accepting deferred follow-ups/iu);
  assert.equal(receive(restored, false, true), false);
  await controller.sessionShutdown({ reason: "quit" }, member.context.ctx);
});

test("an explicit lead change wins over the committed successor protection", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-swarm-committed-lead-"));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const member = await leadTestSetup(directory, "committed-lead-session");
  const controller = new SwarmController(member.mock.pi, member.deps);
  await controller.sessionStart({ reason: "startup" }, member.context.ctx);
  await controller.startNewGroup(member.context.ctx, false);
  const internals = controller as unknown as {
    committedLeadSessionId?: string;
    committedPredecessorSessionId?: string;
    leadSessionId?: string;
  };
  // Simulate a finished leader handoff: this session is the committed successor and the replaced
  // predecessor is dead. A missing or stale lead.json must not demote the successor, but an
  // explicit operator choice must still win.
  internals.committedLeadSessionId = "committed-lead-session";
  internals.committedPredecessorSessionId = "replaced-session";
  internals.leadSessionId = "committed-lead-session";
  const chosen = {
    protocolVersion: 1 as const,
    sessionId: "chosen-worker",
    endpointId: "c".repeat(24),
    cwd: directory,
    pid: 1,
    name: "chosen-worker",
    acceptsRequests: false,
  };
  await controller.setLead(member.context.ctx, chosen);
  assert.equal(internals.leadSessionId, "chosen-worker");
  assert.equal(internals.committedLeadSessionId, undefined);
  const leadPath = (controller as unknown as { leadPath: () => string | undefined }).leadPath();
  assert.ok(leadPath, "lead record path must be available inside a group");
  assert.equal(JSON.parse(await readFile(leadPath, "utf8")).sessionId, "chosen-worker");
  await controller.sessionShutdown({ reason: "quit" }, member.context.ctx);
});

test("a handoff retry keeps the successor's rebound lineage leader", async (t) => {
  const worker = await recyclingWorker(50);
  t.onTestFinished(() => rm(worker.projectRoot, { recursive: true, force: true }));
  const current = await readWorkerLineage(worker.projectRoot, "lineage_12345678");
  // A committed successor already rebound this lineage while the worker still held the old leader.
  await updateWorkerLineage(
    worker.projectRoot,
    "lineage_12345678",
    { leaderSessionId: "successor-leader" },
    { generation: current.currentGeneration, state: current.state },
  );
  const internals = worker.controller as unknown as { recycling?: { leaderSessionId: string; state: string } };
  assert.equal(internals.recycling?.leaderSessionId, "leader-session");
  if (internals.recycling) internals.recycling.state = "handoff_pending";
  await worker.controller.publishHandoff(worker.context.ctx, testHandoff).catch(() => undefined);
  const after = await readWorkerLineage(worker.projectRoot, "lineage_12345678");
  assert.equal(after.leaderSessionId, "successor-leader");
  assert.equal(internals.recycling?.leaderSessionId, "successor-leader");
});

test("a reload preserves turn-deferred worker messages instead of replaying them", async () => {
  const mock = createMockPi();
  const deps = dependencies();
  const settings = createInMemorySwarmSettingsRuntime({
    leaderRecycling: { ...DEFAULT_LEADER_RECYCLING_SETTINGS, enabled: true, mode: "ask" },
  });
  const controller = new SwarmController(mock.pi, deps, settings);
  const context = createMockContext({ mode: "tui", hasUI: true });
  await controller.sessionStart({ reason: "startup" }, context.ctx);
  await controller.startNewGroup(context.ctx, true);
  const receive = deps.transports[0]?.options.onMessage;
  assert.ok(receive);
  const sessionId = (
    context.ctx as unknown as { sessionManager: { getSessionId(): string } }
  ).sessionManager.getSessionId();
  // The test runtime directory is virtual, so record the lead observation directly.
  (controller as unknown as { leadSessionId?: string }).leadSessionId = sessionId;
  await controller.agentStarted(context.ctx);
  const issuedAt = Date.now();
  await receive(
    {
      id: "msg_deferred_reload",
      fromSessionId: "worker",
      fromName: "Worker",
      fromCwd: "/tmp/worker",
      toSessionId: sessionId,
      mode: "reply",
      replyTo: "msg_kickoff_reload",
      text: "worker status during a reload",
      issuedAt,
      expiresAt: issuedAt + 120_000,
    },
    new AbortController().signal,
  );
  const sentBefore = mock.sentMessages.length;
  await controller.sessionShutdown({ reason: "reload" }, context.ctx);
  // The acknowledged message must not be replayed into the session that is being torn down.
  const replayed = mock.sentMessages
    .slice(sentBefore)
    .filter(({ options }) => (options as { deliverAs?: string } | undefined)?.deliverAs === "followUp");
  assert.deepEqual(replayed, []);
  const recovery = (controller as unknown as { leaderRestoreRecovery?: { deferredFollowUps?: Array<{ id: string }> } })
    .leaderRestoreRecovery;
  assert.deepEqual(
    recovery?.deferredFollowUps?.map((message) => message.id),
    ["msg_deferred_reload"],
  );
});

test("a settled turn wakes the leader once even when a notify arrives last", async () => {
  const mock = createMockPi();
  const deps = dependencies();
  const settings = createInMemorySwarmSettingsRuntime({
    leaderRecycling: { ...DEFAULT_LEADER_RECYCLING_SETTINGS, enabled: true, mode: "ask" },
  });
  const controller = new SwarmController(mock.pi, deps, settings);
  const context = createMockContext({ mode: "tui", hasUI: true });
  await controller.sessionStart({ reason: "startup" }, context.ctx);
  await controller.startNewGroup(context.ctx, true);
  const receive = deps.transports[0]?.options.onMessage;
  assert.ok(receive);
  const sessionId = (
    context.ctx as unknown as { sessionManager: { getSessionId(): string } }
  ).sessionManager.getSessionId();
  (controller as unknown as { leadSessionId?: string }).leadSessionId = sessionId;
  await controller.agentStarted(context.ctx);
  const issuedAt = Date.now();
  const delivery = new AbortController().signal;
  await receive(
    {
      id: "msg_request_first",
      fromSessionId: "worker-a",
      fromName: "Worker A",
      fromCwd: "/tmp/worker-a",
      toSessionId: sessionId,
      mode: "request",
      text: "please review the parser",
      issuedAt,
      expiresAt: issuedAt + 120_000,
    },
    delivery,
  );
  await receive(
    {
      id: "msg_notify_last",
      fromSessionId: "worker-b",
      fromName: "Worker B",
      fromCwd: "/tmp/worker-b",
      toSessionId: sessionId,
      mode: "notify",
      text: "tests are green",
      issuedAt,
      expiresAt: issuedAt + 120_000,
    },
    delivery,
  );
  await controller.agentSettled(context.ctx);
  const replays = mock.sentMessages.filter(
    ({ options }) => (options as { deliverAs?: string } | undefined)?.deliverAs === "followUp",
  );
  const wakes = replays.filter(({ options }) => (options as { triggerTurn?: boolean }).triggerTurn === true);
  assert.equal(replays.length, 2);
  assert.equal(wakes.length, 1);
  // The single wake must belong to the request, not to the trailing notify.
  const [firstReplay, secondReplay] = replays;
  assert.ok(firstReplay && secondReplay);
  assert.match(String((firstReplay.message as { content?: string }).content), /please review the parser/u);
  assert.equal((firstReplay.options as { triggerTurn?: boolean }).triggerTurn, true);
  assert.equal((secondReplay.options as { triggerTurn?: boolean }).triggerTurn, false);
});

test("a settled turn with only notifications never wakes the leader", async () => {
  const mock = createMockPi();
  const deps = dependencies();
  const settings = createInMemorySwarmSettingsRuntime({
    leaderRecycling: { ...DEFAULT_LEADER_RECYCLING_SETTINGS, enabled: true, mode: "ask" },
  });
  const controller = new SwarmController(mock.pi, deps, settings);
  const context = createMockContext({ mode: "tui", hasUI: true });
  await controller.sessionStart({ reason: "startup" }, context.ctx);
  await controller.startNewGroup(context.ctx, true);
  const receive = deps.transports[0]?.options.onMessage;
  assert.ok(receive);
  const sessionId = (
    context.ctx as unknown as { sessionManager: { getSessionId(): string } }
  ).sessionManager.getSessionId();
  (controller as unknown as { leadSessionId?: string }).leadSessionId = sessionId;
  await controller.agentStarted(context.ctx);
  const issuedAt = Date.now();
  const delivery = new AbortController().signal;
  for (const [index, from] of ["worker-a", "worker-b"].entries()) {
    await receive(
      {
        id: `msg_notify_${index}`,
        fromSessionId: from,
        fromCwd: `/tmp/${from}`,
        toSessionId: sessionId,
        mode: "notify",
        text: `status ${index}`,
        issuedAt,
        expiresAt: issuedAt + 120_000,
      },
      delivery,
    );
  }
  await controller.agentSettled(context.ctx);
  const replays = mock.sentMessages.filter(
    ({ options }) => (options as { deliverAs?: string } | undefined)?.deliverAs === "followUp",
  );
  assert.equal(replays.length, 2);
  assert.ok(replays.every(({ options }) => (options as { triggerTurn?: boolean }).triggerTurn === false));
});
