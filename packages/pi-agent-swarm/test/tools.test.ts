import assert from "node:assert/strict";
import { test } from "vitest";
import { createMockContext, createMockPi } from "../../../test/support.js";
import type { SpawnSessionResult, SwarmSnapshot } from "../src/swarm-controller.js";
import { registerSwarmTools, type SwarmToolController } from "../src/tools.js";

function stubController(overrides: Partial<SwarmToolController> = {}) {
  const calls: unknown[] = [];
  const snapshot: SwarmSnapshot = {
    connected: true,
    acceptsRequests: false,
    peers: [
      {
        protocolVersion: 2,
        sessionId: "peer-1",
        endpointId: "b".repeat(24),
        name: "Peer One",
        cwd: "/tmp/peer",
        pid: 123,
        acceptsRequests: true,
      },
    ],
  };
  const spawnResult: SpawnSessionResult = {
    sessionId: "child",
    name: "Child",
    cwd: "/tmp/child",
    terminalId: "win-42",
    terminalVersion: "alacritty",
    kickoffAccepted: true,
  };
  const controller: SwarmToolController = {
    spawn: async (_ctx, input) => {
      calls.push({ kind: "spawn", input });
      return spawnResult;
    },
    snapshot: async () => snapshot,
    send: async (_ctx, input) => {
      calls.push({ kind: "send", input });
      const issuedAt = Date.now();
      return {
        message: {
          id: "msg_1234567890",
          fromSessionId: "self",
          toSessionId: input.targetSessionId,
          mode: input.mode,
          text: input.text,
          issuedAt,
          expiresAt: issuedAt + 120_000,
          ...(input.replyTo ? { replyTo: input.replyTo } : {}),
        },
        acknowledgement: { accepted: true, duplicate: false },
      };
    },
    publishHandoff: async () => {
      throw new Error("No handoff was requested");
    },
    publishLeaderHandoff: async () => {
      throw new Error("leader_handoff is available only in the lead session.");
    },
    shutdownPeer: async (_ctx, targetSessionId) => {
      calls.push({ kind: "shutdown", targetSessionId });
      const issuedAt = Date.now();
      return {
        message: {
          id: "msg_1234567890",
          fromSessionId: "self",
          toSessionId: targetSessionId,
          mode: "notify",
          text: "shutdown request",
          issuedAt,
          expiresAt: issuedAt + 120_000,
        },
        acknowledgement: { accepted: true, duplicate: false },
      };
    },
    ...overrides,
  };
  return { controller, calls, snapshot, spawnResult };
}

test("registers separate spawn and bus tools with focused schemas", () => {
  const mock = createMockPi();
  const { controller } = stubController();
  registerSwarmTools(mock.pi, controller);
  assert.deepEqual(
    mock.tools.map((tool) => tool.name),
    ["swarm_activate", "session_spawn", "session_bus", "leader_handoff"],
  );
  const spawn = mock.tools[1] as {
    parameters: { properties?: Record<string, { enum?: string[] }> };
  };
  const bus = mock.tools[2] as { parameters: { properties?: Record<string, unknown> } };
  assert.deepEqual(Object.keys(spawn.parameters.properties ?? {}).sort(), [
    "allowRequests",
    "color",
    "contextFiles",
    "contextRecycling",
    "cwd",
    "direction",
    "model",
    "name",
    "profile",
    "readableDirs",
    "role",
    "task",
  ]);
  assert.deepEqual(Object.keys(bus.parameters.properties ?? {}).sort(), [
    "acceptanceCriteria",
    "action",
    "addGenerations",
    "allowPartial",
    "branches",
    "budgetAction",
    "constraints",
    "deadlineMs",
    "estimatedMinutes",
    "firstPrinciples",
    "handoff",
    "maxGenerations",
    "maxReplacements",
    "message",
    "missionAction",
    "mode",
    "outcome",
    "reason",
    "replyTo",
    "residuals",
    "summary",
    "targetSessionId",
    "taskStatus",
    "unlimited",
    "userAuthorization",
    "userAuthorizedUnlimited",
  ]);
});

test("leader_handoff delegates the ten sections and terminates only after staging", async () => {
  const mock = createMockPi();
  const content = {
    originalObjective: "Continue the objective",
    currentState: "Stable boundary",
    completedWork: "Completed work",
    remainingWork: "Remaining work",
    modifiedFiles: "Modified files",
    verification: "Verification",
    decisions: "Decisions",
    blocker: "None",
    nextAction: "Next action",
    artifacts: [],
  };
  const { controller, calls } = stubController({
    publishLeaderHandoff: async (_ctx, input) => {
      calls.push({ kind: "leader-handoff", input });
      return {
        lineageId: "leader_1",
        generation: 1,
        handoffPath: "/project/.pi/agent-swarm/leader-lineages/leader_1/generations/0001-handoff.md",
        pendingKickoffIds: ["worker-1"],
      };
    },
  });
  registerSwarmTools(mock.pi, controller);
  const tool = mock.tools.find(({ name }) => name === "leader_handoff") as {
    execute(...args: unknown[]): Promise<{ content: Array<{ text: string }>; details: unknown; terminate: boolean }>;
  };
  const result = await tool.execute("call-leader", content, undefined, createMockContext().ctx);
  assert.equal(result.terminate, true);
  assert.deepEqual(calls, [{ kind: "leader-handoff", input: content }]);
  assert.deepEqual(result.details, {
    lineageId: "leader_1",
    generation: 1,
    handoffPath: "/project/.pi/agent-swarm/leader-lineages/leader_1/generations/0001-handoff.md",
    pendingKickoffIds: ["worker-1"],
  });
  assert.doesNotMatch(result.content[0]?.text ?? "", /Continue the objective/u);
});

test("session_spawn delegates launch input and returns readiness without secrets", async () => {
  const mock = createMockPi();
  const { controller, calls } = stubController();
  registerSwarmTools(mock.pi, controller);
  const tool = mock.tools.find(({ name }) => name === "session_spawn") as {
    execute(...args: unknown[]): Promise<{ content: Array<{ text: string }>; details: unknown }>;
  };
  const context = createMockContext({ mode: "tui", hasUI: true });
  const result = await tool.execute(
    "call-1",
    {
      direction: "down",
      task: "check tests",
      name: "Child",
      cwd: "/tmp/child",
      allowRequests: true,
      contextRecycling: { taskProfile: "long", maxContextPercent: 50, maxReplacements: 2 },
    },
    undefined,
    undefined,
    context.ctx,
  );
  assert.deepEqual(calls, [
    {
      kind: "spawn",
      input: {
        direction: "down",
        task: "check tests",
        name: "Child",
        cwd: "/tmp/child",
        allowRequests: true,
        contextRecycling: { taskProfile: "long", maxContextPercent: 50, maxReplacements: 2 },
      },
    },
  ]);
  assert.match(result.content[0]?.text ?? "", /child.*ready.*external/iu);
  assert.equal(JSON.stringify(result).includes("piagentswarm:v1"), false);
});

test("session_bus lists peers, sends requests, and correlates replies", async () => {
  const mock = createMockPi();
  const { controller, calls } = stubController();
  registerSwarmTools(mock.pi, controller);
  const tool = mock.tools.find(({ name }) => name === "session_bus") as {
    execute(...args: unknown[]): Promise<{ content: Array<{ text: string }>; details: unknown }>;
  };
  const context = createMockContext({ mode: "tui", hasUI: true });
  const listed = await tool.execute("call-list", { action: "list" }, undefined, undefined, context.ctx);
  assert.match(listed.content[0]?.text ?? "", /Peer One/u);
  await tool.execute(
    "call-send",
    { action: "send", targetSessionId: "peer-1", mode: "request", message: "review" },
    undefined,
    undefined,
    context.ctx,
  );
  await tool.execute(
    "call-reply",
    {
      action: "reply",
      targetSessionId: "peer-1",
      replyTo: "msg_original_1234",
      message: "done",
    },
    undefined,
    undefined,
    context.ctx,
  );
  assert.deepEqual(calls.slice(0), [
    {
      kind: "send",
      input: { targetSessionId: "peer-1", text: "review", mode: "request" },
    },
    {
      kind: "send",
      input: {
        targetSessionId: "peer-1",
        text: "done",
        mode: "reply",
        replyTo: "msg_original_1234",
      },
    },
  ]);
});

test("session_bus publishes a structured handoff without a target session", async () => {
  const mock = createMockPi();
  const { controller, calls } = stubController({
    publishHandoff: async (_ctx, input) => {
      calls.push({ kind: "handoff", input });
      return { handoffPath: "/project/.pi/agent-swarm/lineages/lineage_1/generations/0001-handoff.md" };
    },
  });
  registerSwarmTools(mock.pi, controller);
  const tool = mock.tools.find(({ name }) => name === "session_bus") as {
    execute(...args: unknown[]): Promise<{ content: Array<{ text: string }> }>;
  };
  const context = createMockContext({ mode: "tui", hasUI: true });
  const content = {
    originalObjective: "Fix the parser",
    currentState: "Fixture added",
    completedWork: "Isolated the bug",
    remainingWork: "Repair the parser",
    modifiedFiles: "/project/src/parser.ts",
    verification: "Fixture fails",
    decisions: "Preserve the API",
    blocker: "None",
    nextAction: "Edit the parser",
    artifacts: [],
  };
  const result = await tool.execute(
    "call-handoff",
    { action: "handoff", handoff: content },
    undefined,
    undefined,
    context.ctx,
  );
  assert.match(result.content[0]?.text ?? "", /handoff.*ready/iu);
  assert.deepEqual(calls, [{ kind: "handoff", input: content }]);
});

test("session_bus bounds aggregate peer text and details by UTF-8 bytes", async () => {
  const mock = createMockPi();
  const peers: SwarmSnapshot["peers"] = Array.from({ length: 64 }, (_, index) => ({
    protocolVersion: 2,
    sessionId: `peer-${index}`,
    endpointId: index.toString(16).padStart(24, "0"),
    name: `Peer ${index} ${"名".repeat(60)}`,
    cwd: `/${"界".repeat(1_365)}`,
    pid: index + 1,
    acceptsRequests: false,
  }));
  const { controller } = stubController({
    snapshot: async () => ({ connected: true, acceptsRequests: false, peers }),
  });
  registerSwarmTools(mock.pi, controller);
  const tool = mock.tools.find(({ name }) => name === "session_bus") as {
    execute(...args: unknown[]): Promise<{
      content: Array<{ text: string }>;
      details: { peers: SwarmSnapshot["peers"]; truncated: boolean };
    }>;
  };
  const context = createMockContext({ mode: "tui", hasUI: true });
  const result = await tool.execute("call-list-bounded", { action: "list" }, undefined, undefined, context.ctx);
  assert.equal(Buffer.byteLength(JSON.stringify(result), "utf8") <= 40 * 1024, true);
  assert.equal(result.details.peers.length < peers.length, true);
  assert.equal(result.details.truncated, true);
  assert.equal(
    result.details.peers.every((peer) => result.content[0]?.text.includes(peer.sessionId)),
    true,
  );
});

test("session_bus exposes bounded discovery diagnostics without transport secrets", async () => {
  const mock = createMockPi();
  const { controller } = stubController({
    snapshot: async () => ({
      connected: true,
      acceptsRequests: false,
      peers: [],
      discoveryIssues: [{ code: "peer_unreachable", sessionId: "peer-1", endpointId: "b".repeat(24) }],
    }),
  });
  registerSwarmTools(mock.pi, controller);
  const tool = mock.tools.find(({ name }) => name === "session_bus") as {
    execute(...args: unknown[]): Promise<{ content: Array<{ text: string }>; details: unknown }>;
  };
  const context = createMockContext({ mode: "tui", hasUI: true });
  const result = await tool.execute("call-list-diagnostics", { action: "list" }, undefined, undefined, context.ctx);
  assert.match(result.content[0]?.text ?? "", /transport issue/u);
  assert.equal(JSON.stringify(result.details).includes("peer_unreachable"), true);
  assert.equal(JSON.stringify(result).includes("piagentswarm:v1"), false);
});

test("session_bus throws on invalid action fields and rejected acknowledgement", async () => {
  const mock = createMockPi();
  const rawAckError = "Target session\u001b]0;owned\u0007 does not allow agent requests\r";
  const { controller } = stubController({
    send: async () => ({
      message: {
        id: "msg_1234567890",
        fromSessionId: "self",
        toSessionId: "peer-1",
        mode: "request",
        text: "review",
        issuedAt: Date.now(),
        expiresAt: Date.now() + 120_000,
      },
      acknowledgement: {
        accepted: false,
        duplicate: false,
        error: rawAckError,
      },
    }),
  });
  registerSwarmTools(mock.pi, controller);
  const tool = mock.tools.find(({ name }) => name === "session_bus") as {
    execute(...args: unknown[]): Promise<unknown>;
  };
  const context = createMockContext({ mode: "tui", hasUI: true });
  await assert.rejects(
    tool.execute(
      "call-send",
      { action: "send", targetSessionId: "peer-1", mode: "request", message: "review" },
      undefined,
      undefined,
      context.ctx,
    ),
    (error: unknown) =>
      error instanceof Error &&
      /does not allow agent requests/u.test(error.message) &&
      !error.message.includes("\u001b") &&
      !error.message.includes("\u0007") &&
      !error.message.includes("\r"),
  );
  assert.equal(rawAckError.includes("\u001b"), true);
  await assert.rejects(
    tool.execute("call-reply", { action: "reply", message: "missing ids" }, undefined, undefined, context.ctx),
    /targetSessionId/u,
  );
});
