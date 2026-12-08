import { mkdtemp, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BeforeAgentStartEventResult, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { createMockContext, createMockPi } from "../../../test/support.js";
import { EXTERNAL_RUNTIME_EVENT, type ExternalRuntimeEventPayload } from "../src/external-runtime.js";
import { createPiSwarmExtension } from "../src/pi-agent-swarm.js";
import type { SwarmMessage, SwarmPeerDescription } from "../src/protocol.js";
import { createInMemorySwarmSettingsRuntime, DEFAULT_LEADER_RECYCLING_SETTINGS } from "../src/settings.js";
import { SwarmController, type SwarmControllerDependencies, type SwarmTransportPort } from "../src/swarm-controller.js";
import type { SwarmTransportOptions } from "../src/transport.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function emitAll(
  mock: ReturnType<typeof createMockPi>,
  name: string,
  event: unknown,
  ctx: unknown,
): Promise<unknown[]> {
  const results: unknown[] = [];
  for (const handler of mock.events.get(name) ?? []) {
    results.push(await handler(event, ctx));
  }
  return results;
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

function createHarness(
  cwd: string,
  options: {
    sessionId?: string;
    reviewPolicy?: "off" | "suggest" | "required";
    persistedLeaderActivation?: boolean;
    environment?: Record<string, string | undefined>;
  } = {},
) {
  const sessionId = options.sessionId ?? "lead-orch-0001";
  const emittedExternalEvents: ExternalRuntimeEventPayload[] = [];
  let peerList: SwarmPeerDescription[] = [];
  let onMessage: ((message: SwarmMessage, signal: AbortSignal) => void | Promise<void>) | undefined;

  const mock = createMockPi({ activeTools: ["read", "edit", "write", "bash", "swarm_activate"] });
  const rawEvents = mock.rawPi.events as unknown as {
    emit?: (event: string, payload: unknown) => void;
    on?: (event: string, handler: (payload: unknown) => void) => () => void;
  };
  const busListeners = new Map<string, Set<(payload: unknown) => void>>();
  rawEvents.on = (event: string, handler: (payload: unknown) => void) => {
    let set = busListeners.get(event);
    if (!set) {
      set = new Set();
      busListeners.set(event, set);
    }
    set.add(handler);
    return () => set?.delete(handler);
  };
  rawEvents.emit = (event: string, payload: unknown) => {
    if (event === EXTERNAL_RUNTIME_EVENT && payload && typeof payload === "object") {
      emittedExternalEvents.push(payload as ExternalRuntimeEventPayload);
    }
    for (const listener of busListeners.get(event) ?? []) {
      listener(payload);
    }
  };

  let idSeq = 0;
  const deps: SwarmControllerDependencies = {
    createTransport: (transportOptions: SwarmTransportOptions): SwarmTransportPort => {
      onMessage = transportOptions.onMessage;
      return {
        start: async () => undefined,
        stop: async () => undefined,
        listPeers: async () => peerList,
        send: async () => ({ accepted: true, duplicate: false }),
        setAcceptsRequests: (value) => {
          transportOptions.peer.acceptsRequests = value;
        },
        setColor: (color) => {
          transportOptions.peer.color = color;
        },
        setName: (name) => {
          transportOptions.peer.name = name;
        },
        get peerDescription() {
          return { ...transportOptions.peer, endpointId: "a".repeat(24) };
        },
        endpointManifest: {
          directory: cwd,
          socketPath: join(cwd, "endpoint.sock"),
          manifestPath: join(cwd, "endpoint.json"),
        },
      };
    },
    createExternal: () => ({
      assertAvailable: async () => "alacritty",
      spawnSplit: async () => ({ terminalId: `win-${++idSeq}`, version: "alacritty" }),
    }),
    resolveInvocation: () => ({ command: "/bin/pi", args: [] }),
    createLauncher: async () => ({
      path: join(cwd, "launch.sh"),
      command: join(cwd, "launch.sh"),
      cleanup: async () => undefined,
    }),
    realpath: async (value) => value,
    isDirectory: async () => true,
    now: Date.now,
    randomId: (prefix) => `${prefix}_${String(++idSeq).padStart(8, "0")}`,
    sleep: async () => undefined,
    launchTimeoutMs: 50,
    runtimeBaseDirectory: cwd,
    environment: options.environment ?? {},
  };

  const settings = createInMemorySwarmSettingsRuntime({
    confirmSessionLaunch: false,
    reviewPolicy: options.reviewPolicy ?? "suggest",
    missionCountdown: {
      enabled: true,
      requireBeforeSpawn: true,
      minMinutes: 2,
      maxMinutes: 90,
      wrapUpGraceMs: 300_000,
    },
    leaderRecycling: {
      ...DEFAULT_LEADER_RECYCLING_SETTINGS,
      enabled: true,
      mode: "auto",
      maxReplacements: 5,
    },
  });

  const controller = new SwarmController(mock.pi, deps, settings);
  const entries = options.persistedLeaderActivation
    ? [
        {
          type: "custom",
          customType: "pi-agent-swarm:leader-activation",
          data: { version: 1, activated: true, trigger: "leader_handoff", reason: "Continued leadership from G24" },
        },
      ]
    : [];

  const context = createMockContext({
    mode: "tui",
    hasUI: true,
    cwd,
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => join(cwd, `${sessionId}.jsonl`),
      getSessionName: () => undefined,
      getEntries: () => entries,
      getBranch: () => entries,
    },
  });

  return {
    mock,
    controller,
    ctx: context.ctx as ExtensionContext,
    context,
    emittedExternalEvents,
    deliverMessage: async (msg: SwarmMessage) => {
      await onMessage?.(msg, new AbortController().signal);
    },
    setPeers: (peers: SwarmPeerDescription[]) => {
      peerList = peers;
    },
    emitExternal: (payload: ExternalRuntimeEventPayload) => rawEvents.emit?.(EXTERNAL_RUNTIME_EVENT, payload),
  };
}

describe("LEADER orchestration-only guard, lineage mission anchor, and reviewer sign-off E2E", () => {
  it("allows direct edit/write/bash in SOLO mode, then hard-blocks code edits and mutating/long bash once promoted to LEADER", async () => {
    const cwd = await makeTempDir("pi-swarm-lead-guard-");
    const h = createHarness(cwd);
    await h.controller.sessionStart({ reason: "startup" }, h.ctx);

    // 1. In SOLO mode, edit/write/bash are completely unrestricted.
    expect(h.controller.beforeToolCall({ toolName: "edit", input: { path: "a.ts" } } as never)).toBeUndefined();
    expect(h.controller.beforeToolCall({ toolName: "write", input: { path: "a.ts" } } as never)).toBeUndefined();
    expect(
      h.controller.beforeToolCall({
        toolName: "bash",
        input: { command: "python3 train.py && git commit -m x" },
      } as never),
    ).toBeUndefined();

    // SOLO mode does not emit leader_orchestrator policy or inject no-mission governance anchor.
    expect(await h.controller.beforeAgentStart({} as never, h.ctx)).toBeUndefined();

    // 2. Promote SOLO -> LEADER.
    await h.controller.activateLeader(h.ctx, {
      trigger: "user_requested",
      reason: "Coordinate implementation and review",
    });

    // Must publish leader_orchestrator + missionActive=false over extension-neutral bus.
    const policyEvents = h.emittedExternalEvents.filter((e) => e.type === "direct_policy");
    expect(policyEvents.at(-1)).toMatchObject({
      type: "direct_policy",
      orchestrationMode: "leader_orchestrator",
      missionActive: false,
    });

    // 3. Once active as LEADER, edit/write and mutating/long-running bash are hard-blocked.
    const editBlocked = h.controller.beforeToolCall({ toolName: "edit", input: { path: "src/app.ts" } } as never);
    expect(editBlocked?.block).toBe(true);
    expect(editBlocked?.reason).toMatch(/LEADER/i);
    expect(editBlocked?.reason).toMatch(/mission/i);

    const writeBlocked = h.controller.beforeToolCall({ toolName: "write", input: { path: "src/app.ts" } } as never);
    expect(writeBlocked?.block).toBe(true);

    const blockedCommands = [
      "python3 scripts/train.py",
      "node -e 'console.log(1)'",
      "ssh sim@archduo 'python3 train.py'",
      "rsync -av a/ b/",
      "npm test",
      "pytest tests/",
      "ls > /tmp/out.txt",
      "ls $(touch /tmp/pwn)",
      "git commit -m 'hack'",
      "find . -delete",
      "ls &",
      "tail -f train.log",
    ];
    for (const command of blockedCommands) {
      const res = h.controller.beforeToolCall({ toolName: "bash", input: { command } } as never);
      expect(res?.block, `Expected LEADER guard to block bash command: ${command}`).toBe(true);
    }

    // 4. Read-only inspection and orchestration tools remain allowed for LEADER.
    expect(h.controller.beforeToolCall({ toolName: "read", input: { path: "src/app.ts" } } as never)).toBeUndefined();
    expect(h.controller.beforeToolCall({ toolName: "session_spawn", input: {} } as never)).toBeUndefined();
    expect(
      h.controller.beforeToolCall({ toolName: "session_bus", input: { action: "list" } } as never),
    ).toBeUndefined();

    const allowedCommands = [
      "ls -la src/",
      "git status --short",
      "git --no-pager diff --stat",
      "rg -n 'TODO' packages/",
      "find packages -maxdepth 2 -name '*.ts' 2>/dev/null",
      "cat package.json | head -n 20",
    ];
    for (const command of allowedCommands) {
      const res = h.controller.beforeToolCall({ toolName: "bash", input: { command } } as never);
      expect(res, `Expected LEADER guard to allow safe read-only command: ${command}`).toBeUndefined();
    }

    await h.controller.sessionShutdown({ reason: "quit" }, h.ctx);
  });

  it("injects tail mission-first governance anchor on idle LEADER lineage turns and clears it once a mission starts", async () => {
    const cwd = await makeTempDir("pi-swarm-lead-lineage-anchor-");
    // Simulate a successor leader restored from G24 (persisted leader activation, idle, no active mission).
    const h = createHarness(cwd, { persistedLeaderActivation: true, sessionId: "lead-g25-0001" });
    await h.controller.sessionStart({ reason: "startup" }, h.ctx);

    // Restored LEADER immediately guards edit/write/long bash and publishes leader_orchestrator policy.
    expect(h.controller.beforeToolCall({ toolName: "edit", input: {} } as never)?.block).toBe(true);
    expect(h.emittedExternalEvents.filter((e) => e.type === "direct_policy").at(-1)).toMatchObject({
      type: "direct_policy",
      orchestrationMode: "leader_orchestrator",
      missionActive: false,
    });

    // When a new user instruction arrives without an active mission, beforeAgentStart appends tail governance reminder.
    const idleTurn = (await h.controller.beforeAgentStart({} as never, h.ctx)) as
      | BeforeAgentStartEventResult
      | undefined;
    expect(idleTurn?.message).toBeDefined();
    expect(String(idleTurn?.message?.content ?? "")).toContain("No Active Mission");
    expect(String(idleTurn?.message?.content ?? "")).toMatch(/missionAction="start"/);
    expect(String(idleTurn?.message?.content ?? "")).toMatch(/reviewer/i);

    // Starting a mission flips missionActive=true and suppresses the no-mission reminder on subsequent turns.
    await h.controller.manageMission(h.ctx, {
      missionAction: "start",
      firstPrinciples: "Retrain dance_crab via worker and verify with reviewer",
      acceptanceCriteria: "0 self collisions and independent reviewer pass",
      estimatedMinutes: 30,
    });
    expect(h.emittedExternalEvents.filter((e) => e.type === "direct_policy").at(-1)).toMatchObject({
      type: "direct_policy",
      orchestrationMode: "leader_orchestrator",
      missionActive: true,
    });

    const activeTurn = (await h.controller.beforeAgentStart({} as never, h.ctx)) as
      | BeforeAgentStartEventResult
      | undefined;
    expect(String(activeTurn?.message?.content ?? "")).not.toContain("No Active Mission");

    // Completing the mission returns to idle boundary -> next user turn re-anchors mission-first SWARM execution.
    await h.controller.manageMission(h.ctx, {
      missionAction: "complete",
      summary: "Done",
      outcome: "achieved",
    });
    expect(h.emittedExternalEvents.filter((e) => e.type === "direct_policy").at(-1)).toMatchObject({
      type: "direct_policy",
      orchestrationMode: "leader_orchestrator",
      missionActive: false,
    });
    const postCompleteTurn = (await h.controller.beforeAgentStart({} as never, h.ctx)) as
      | BeforeAgentStartEventResult
      | undefined;
    expect(String(postCompleteTurn?.message?.content ?? "")).toContain("No Active Mission");

    await h.controller.sessionShutdown({ reason: "quit" }, h.ctx);
  });

  it("blocks mission complete(achieved) for unreviewed ordinary implementers until an independent reviewer passes, without deadlocking with_residuals", async () => {
    const cwd = await makeTempDir("pi-swarm-lead-review-gate-");
    const h = createHarness(cwd, { reviewPolicy: "suggest" });
    await h.controller.sessionStart({ reason: "startup" }, h.ctx);
    await h.controller.activateLeader(h.ctx, {
      trigger: "user_requested",
      reason: "Implement feature and verify with reviewer",
    });
    await h.controller.startNewGroup(h.ctx, false);

    await h.controller.manageMission(h.ctx, {
      missionAction: "start",
      firstPrinciples: "Fix dance policy residual action",
      acceptanceCriteria: "Independent reviewer pass verdict",
      estimatedMinutes: 20,
    });

    // Simulate a default-profile implementer completing work and reporting back to LEADER.
    const implSessionId = "impl-session-001";
    const implTaskId = "launch_impl_001";
    (h.controller as unknown as { childRecords: Map<string, unknown> }).childRecords.set(implSessionId, {
      sessionId: implSessionId,
      name: "dance-impl",
      role: "implementer",
      profile: "default",
      engine: "pi",
      model: "openai/gpt-5",
      taskId: implTaskId,
      startedAt: Date.now(),
      leases: [],
    });

    await h.deliverMessage({
      id: "msg-impl-reply-1",
      fromSessionId: implSessionId,
      fromName: "dance-impl",
      fromCwd: cwd,
      toSessionId: h.ctx.sessionManager.getSessionId(),
      mode: "reply",
      replyTo: "kick-1",
      text: "Implemented MotionResidualJointPositionActionCfg and ran 5-seed audit.",
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });

    // 1. Attempting outcome="achieved" before independent reviewer pass MUST be blocked.
    await expect(
      h.controller.manageMission(h.ctx, {
        missionAction: "complete",
        summary: "Implemented and self-tested",
        outcome: "achieved",
      }),
    ).rejects.toThrow(/independent.*reviewer/i);

    // 2. Spawned independent reviewer (with its own taskId) returns FAIL -> still blocked.
    const revSessionId = "rev-session-001";
    const revTaskId = "launch_rev_001";
    (h.controller as unknown as { childRecords: Map<string, unknown> }).childRecords.set(revSessionId, {
      sessionId: revSessionId,
      name: "dance-reviewer",
      role: "reviewer",
      profile: "default",
      engine: "agy",
      model: "agy:claude-opus-5-5-high",
      taskId: revTaskId,
      startedAt: Date.now(),
      leases: [],
    });

    await h.deliverMessage({
      id: "msg-rev-fail-1",
      fromSessionId: revSessionId,
      fromName: "dance-reviewer",
      fromCwd: cwd,
      toSessionId: h.ctx.sessionManager.getSessionId(),
      mode: "reply",
      replyTo: "kick-rev-1",
      text: JSON.stringify({
        verdict: "fail",
        score: 0.4,
        blocking_issues: ["Missing thermal stress check"],
        non_blocking_issues: [],
        evidence_checked: ["env_cfg.py"],
        recommended_next_step: "revise",
      }),
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });

    await expect(
      h.controller.manageMission(h.ctx, {
        missionAction: "complete",
        summary: "Trying achieved after fail",
        outcome: "achieved",
      }),
    ).rejects.toThrow(/independent.*reviewer/i);

    // 3. Second independent reviewer returns PASS -> clears pending ordinary implementer task -> achieved succeeds!
    const rev2SessionId = "rev-session-002";
    const rev2TaskId = "launch_rev_002";
    (h.controller as unknown as { childRecords: Map<string, unknown> }).childRecords.set(rev2SessionId, {
      sessionId: rev2SessionId,
      name: "dance-reviewer-2",
      role: "reviewer",
      profile: "default",
      engine: "agy",
      model: "agy:claude-opus-5-5-high",
      taskId: rev2TaskId,
      startedAt: Date.now(),
      leases: [],
    });

    await h.deliverMessage({
      id: "msg-rev-pass-1",
      fromSessionId: rev2SessionId,
      fromName: "dance-reviewer-2",
      fromCwd: cwd,
      toSessionId: h.ctx.sessionManager.getSessionId(),
      mode: "reply",
      replyTo: "kick-rev-2",
      text: JSON.stringify({
        verdict: "pass",
        score: 0.96,
        blocking_issues: [],
        non_blocking_issues: [],
        evidence_checked: ["env_cfg.py", "dance.py", "audit.json"],
        recommended_next_step: "accept",
      }),
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });

    const completed = await h.controller.manageMission(h.ctx, {
      missionAction: "complete",
      summary: "Implemented by worker and verified by independent reviewer.",
      outcome: "achieved",
    });
    expect(completed.mission?.outcome).toBe("achieved");
    expect(completed.mission?.residuals ?? []).toEqual([]);

    // 4. Explicit with_residuals never deadlocks even with an unreviewed implementer.
    await h.controller.manageMission(h.ctx, {
      missionAction: "start",
      firstPrinciples: "Second round",
      acceptanceCriteria: "Checkpoint",
      estimatedMinutes: 15,
    });
    await h.deliverMessage({
      id: "msg-impl-reply-2",
      fromSessionId: implSessionId,
      fromName: "dance-impl",
      fromCwd: cwd,
      toSessionId: h.ctx.sessionManager.getSessionId(),
      mode: "reply",
      replyTo: "kick-2",
      text: "Checkpoint saved.",
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });
    const partial = await h.controller.manageMission(h.ctx, {
      missionAction: "complete",
      summary: "Stopped at user checkpoint.",
      outcome: "with_residuals",
      residuals: ["Deferred independent review to next round"],
    });
    expect(partial.mission?.outcome).toBe("with_residuals");
    expect(partial.mission?.residuals?.some((r) => r.includes(implTaskId))).toBe(true);

    await h.controller.sessionShutdown({ reason: "quit" }, h.ctx);
  });

  it("keeps LeadMcpBridge tools/list static across SOLO and LEADER (no dynamic tool hiding)", async () => {
    const cwd = await makeTempDir("pi-swarm-lead-mcp-static-");
    const mock = createMockPi({ activeTools: ["read", "bash", "swarm_activate"] });
    const mcpServers = new Map<string, unknown>();
    (mock.rawPi as unknown as { registerMcpServer?: (name: string, cfg: unknown) => void }).registerMcpServer = (
      name,
      cfg,
    ) => mcpServers.set(name, cfg);

    createPiSwarmExtension({
      controllerDependencies: {
        createTransport: (opts) => ({
          start: async () => undefined,
          stop: async () => undefined,
          listPeers: async () => [],
          send: async () => ({ accepted: true, duplicate: false }),
          setAcceptsRequests: () => undefined,
          setColor: () => undefined,
          setName: () => undefined,
          get peerDescription() {
            return { ...opts.peer, endpointId: "a".repeat(24) };
          },
          endpointManifest: {
            directory: join(cwd, "g"),
            socketPath: join(cwd, "g", "endpoint.sock"),
            manifestPath: join(cwd, "g", "endpoint.json"),
          },
        }),
        createExternal: () => ({
          assertAvailable: async () => "alacritty",
          spawnSplit: async () => ({ terminalId: "w1", version: "alacritty" }),
        }),
        resolveInvocation: () => ({ command: "/bin/pi", args: [] }),
        createLauncher: async () => ({ path: "/tmp/l.sh", command: "/tmp/l.sh", cleanup: async () => undefined }),
        realpath: async (v) => v,
        isDirectory: async () => true,
        now: Date.now,
        randomId: (p) => `${p}_static1`,
        sleep: async () => undefined,
        launchTimeoutMs: 50,
        runtimeBaseDirectory: cwd,
        environment: {},
      },
      settingsRuntime: createInMemorySwarmSettingsRuntime({ exposeLeadMcp: true }),
    })(mock.pi);

    const ctx = createMockContext({
      mode: "tui",
      hasUI: true,
      cwd,
      sessionManager: {
        getSessionId: () => "mcp-static-0001",
        getSessionFile: () => join(cwd, "mcp-static-0001.jsonl"),
        getSessionName: () => undefined,
        getEntries: () => [],
        getBranch: () => [],
      },
    }).ctx;

    await emitAll(mock, "session_start", { reason: "startup" }, ctx);
    const mcpConfig = mcpServers.get("swarm-lead") as { args: string[]; env: { PI_SWARM_MCP_TOKEN: string } };
    const socketPath = mcpConfig.args[2];
    const token = mcpConfig.env.PI_SWARM_MCP_TOKEN;

    const soloList = await callLeadMcp(socketPath, token, [{ jsonrpc: "2.0", id: 1, method: "tools/list" }]);
    const soloNames = ((soloList[0].result as { tools: Array<{ name: string }> }).tools ?? []).map((t) => t.name);

    const activateTool = mock.tools.find((t) => t.name === "swarm_activate") as {
      execute(...args: unknown[]): Promise<unknown>;
    };
    await activateTool.execute(
      "call-act",
      { trigger: "user_requested", reason: "Start swarm" },
      undefined,
      undefined,
      ctx,
    );

    const leadList = await callLeadMcp(socketPath, token, [{ jsonrpc: "2.0", id: 2, method: "tools/list" }]);
    const leadNames = ((leadList[0].result as { tools: Array<{ name: string }> }).tools ?? []).map((t) => t.name);

    expect(leadNames).toEqual(soloNames);
    expect(leadNames).toContain("swarm_activate");

    await emitAll(mock, "session_shutdown", { reason: "quit" }, ctx);
  });
});
