import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockContext, createMockPi } from "../../../test/support.js";
import { createPiSwarmExtension } from "../src/pi-agent-swarm.js";
import { createGroup, formatInvite } from "../src/protocol.js";
import {
  createInMemorySwarmSettingsRuntime,
  createSwarmSettingsRuntime,
  DEFAULT_LEADER_RECYCLING_SETTINGS,
  loadSwarmSettings,
} from "../src/settings.js";
import { SwarmController, type SwarmControllerDependencies } from "../src/swarm-controller.js";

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

function createDeps(overrides: Partial<SwarmControllerDependencies> = {}): SwarmControllerDependencies {
  return {
    createTransport: (options) => ({
      start: async () => undefined,
      stop: async () => undefined,
      listPeers: async () => [],
      send: async () => ({ accepted: true, duplicate: false }),
      setAcceptsRequests: (value) => {
        options.peer.acceptsRequests = value;
      },
      setColor: (color) => {
        options.peer.color = color;
      },
      setName: (name) => {
        options.peer.name = name;
      },
      get peerDescription() {
        return { ...options.peer, endpointId: "a".repeat(24) };
      },
      endpointManifest: {
        directory: "/tmp/pi-swarm-solo-e2e",
        socketPath: "/tmp/pi-swarm-solo-e2e/endpoint.sock",
        manifestPath: "/tmp/pi-swarm-solo-e2e/endpoint.json",
      },
    }),
    createExternal: () => ({
      assertAvailable: async () => "alacritty",
      spawnSplit: async () => ({ terminalId: "win-1", version: "alacritty" }),
    }),
    resolveInvocation: () => ({ command: "/bin/pi", args: [] }),
    createLauncher: async () => ({
      path: "/tmp/launch.sh",
      command: "/tmp/launch.sh",
      cleanup: async () => undefined,
    }),
    realpath: async (value) => value,
    isDirectory: async () => true,
    now: Date.now,
    randomId: (prefix) => `${prefix}_1234567890abcdef`,
    sleep: async () => undefined,
    launchTimeoutMs: 50,
    environment: {},
    ...overrides,
  };
}

async function emit(mock: ReturnType<typeof createMockPi>, name: string, event: unknown, ctx: unknown): Promise<void> {
  for (const handler of mock.events.get(name) ?? []) {
    await handler(event, ctx);
  }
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

describe("Solo-by-default and leader activation E2E", () => {
  it("starts human sessions in SOLO mode with SOLO badge, zero tool mutation, and never triggers auto leader recycling", async () => {
    const cwd = await makeTempDir("pi-swarm-solo-start-");
    const mock = createMockPi({ activeTools: ["read", "bash", "swarm_activate"] });
    const setActiveSpy = vi.fn((names: string[]) => originalSetActive(names));
    const originalSetActive = mock.rawPi.setActiveTools;
    mock.rawPi.setActiveTools = setActiveSpy;

    createPiSwarmExtension({
      controllerDependencies: createDeps({ runtimeBaseDirectory: cwd }),
      settingsRuntime: createInMemorySwarmSettingsRuntime({
        leaderRecycling: {
          ...DEFAULT_LEADER_RECYCLING_SETTINGS,
          enabled: true,
          mode: "auto",
          softContextPercent: 10,
          softContextTokens: 1_000,
          highWaterPercent: 20,
          maxReplacements: 3,
        },
      }),
    })(mock.pi);

    // Registration contract: only swarm_activate is defaultActive; swarm tools stay dormant.
    expect(mock.tools.find((t) => t.name === "swarm_activate")?.defaultActive).not.toBe(false);
    expect(mock.tools.find((t) => t.name === "session_spawn")?.defaultActive).toBe(false);
    expect(mock.tools.find((t) => t.name === "session_bus")?.defaultActive).toBe(false);
    expect(mock.tools.find((t) => t.name === "leader_handoff")?.defaultActive).toBe(false);

    const context = createMockContext({
      mode: "tui",
      hasUI: true,
      cwd,
      sessionManager: {
        getSessionId: () => "solo1234-aaaa-bbbb",
        getSessionFile: () => join(cwd, "solo1234.jsonl"),
        getSessionName: () => undefined,
        getEntries: () => [],
        getBranch: () => [],
      },
      contextUsage: { tokens: 150_000, contextWindow: 200_000, percent: 75 },
    });
    await emit(mock, "session_start", { reason: "startup" }, context.ctx);

    // SOLO badge and SOLO-<id8> default name; zero active tool mutations on startup.
    const roster = context.statuses.get("swarm-roster") ?? "";
    expect(roster).toContain("SOLO");
    expect(roster).not.toContain("LEADER");
    expect(mock.sessionName).toBe("SOLO-solo1234");
    expect(setActiveSpy).not.toHaveBeenCalled();

    // Even under extreme context pressure with leaderRecycling.mode="auto", SOLO must NEVER recycle.
    const beforeStartHandlers = mock.events.get("before_agent_start") ?? [];
    for (const handler of beforeStartHandlers) {
      const result = await handler({}, context.ctx);
      expect(result).toBeUndefined();
    }
    await emit(mock, "agent_start", {}, context.ctx);
    await emit(mock, "agent_settled", { aborted: false }, context.ctx);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(mock.sentMessages).toHaveLength(0);

    // Direct calls to swarm-only operations are hard-blocked in SOLO mode.
    const spawnTool = mock.tools.find((t) => t.name === "session_spawn") as {
      execute(...args: unknown[]): Promise<unknown>;
    };
    await expect(
      spawnTool.execute("call-spawn", { task: "small edit" }, undefined, undefined, context.ctx),
    ).rejects.toThrow(/SOLO/i);

    const busTool = mock.tools.find((t) => t.name === "session_bus") as {
      execute(...args: unknown[]): Promise<unknown>;
    };
    await expect(
      busTool.execute(
        "call-mission",
        {
          action: "mission",
          missionAction: "start",
          firstPrinciples: "test",
          acceptanceCriteria: "pass",
          estimatedMinutes: 5,
        },
        undefined,
        undefined,
        context.ctx,
      ),
    ).rejects.toThrow(/lead/i);

    const swarmCommand = mock.commands.get("swarm");
    await expect(Promise.resolve(swarmCommand?.handler("handoff", context.ctx))).rejects.toThrow(/lead/i);

    await emit(mock, "session_shutdown", { reason: "quit" }, context.ctx);
  });

  it("enforces deterministic guardrails on swarm_activate and promotes additively via both user_requested and large_task", async () => {
    const cwd = await makeTempDir("pi-swarm-activate-");
    const mock = createMockPi({ activeTools: ["read", "bash", "swarm_activate"] });
    const branch: Record<string, unknown>[] = [];
    const origAppend = mock.rawPi.appendEntry;
    mock.rawPi.appendEntry = (customType, data) => {
      origAppend(customType, data);
      branch.push({ type: "custom", customType, data });
    };
    const setActiveCalls: string[][] = [];
    const origSetActive = mock.rawPi.setActiveTools;
    mock.rawPi.setActiveTools = (names) => {
      setActiveCalls.push([...names]);
      origSetActive(names);
    };

    createPiSwarmExtension({
      controllerDependencies: createDeps({ runtimeBaseDirectory: cwd }),
      settingsRuntime: createInMemorySwarmSettingsRuntime({
        leaderActivation: "auto",
        leaderRecycling: { ...DEFAULT_LEADER_RECYCLING_SETTINGS, enabled: true, mode: "ask" },
      }),
    })(mock.pi);

    const context = createMockContext({
      mode: "tui",
      hasUI: true,
      cwd,
      sessionManager: {
        getSessionId: () => "abcd1234-9999",
        getSessionFile: () => join(cwd, "abcd1234.jsonl"),
        getSessionName: () => undefined,
        getEntries: () => branch,
        getBranch: () => branch,
      },
    });
    await emit(mock, "session_start", { reason: "startup" }, context.ctx);

    const activateTool = mock.tools.find((t) => t.name === "swarm_activate") as {
      execute(...args: unknown[]): Promise<{ content: Array<{ text: string }>; details: Record<string, unknown> }>;
    };
    expect(activateTool).toBeDefined();

    // Guardrail 1: blank reason rejected.
    await expect(
      activateTool.execute("c1", { trigger: "user_requested", reason: "   " }, undefined, undefined, context.ctx),
    ).rejects.toThrow(/reason/i);

    // Guardrail 2: large_task with <2 distinct workstreams rejected; session stays SOLO.
    await expect(
      activateTool.execute(
        "c2",
        { trigger: "large_task", reason: "refactor", workstreams: ["only-one"] },
        undefined,
        undefined,
        context.ctx,
      ),
    ).rejects.toThrow(/2/);
    await expect(
      activateTool.execute(
        "c3",
        { trigger: "large_task", reason: "refactor", workstreams: ["same", "same"] },
        undefined,
        undefined,
        context.ctx,
      ),
    ).rejects.toThrow(/2/);
    expect(context.statuses.get("swarm-roster")).toContain("SOLO");
    expect(setActiveCalls).toHaveLength(0);

    // Valid large_task promotion succeeds additively and updates badge/name/entry.
    const activated = await activateTool.execute(
      "c4",
      {
        trigger: "large_task",
        reason: "Parallel backend and frontend modules",
        workstreams: ["backend API", "frontend dashboard"],
      },
      undefined,
      undefined,
      context.ctx,
    );
    expect(activated.details.activated).toBe(true);
    expect(activated.details.role).toBe("lead");
    expect(context.statuses.get("swarm-roster")).toContain("LEADER");
    expect(mock.sessionName).toBe("MANAGER-abcd1234");
    expect(setActiveCalls).toHaveLength(1);
    expect(setActiveCalls[0]).toEqual([
      "read",
      "bash",
      "swarm_activate",
      "session_spawn",
      "session_bus",
      "leader_handoff",
    ]);
    expect(mock.entries.some((e) => e.customType === "pi-agent-swarm:leader-activation")).toBe(true);

    // Idempotent second call does NOT mutate activeTools (preserves prompt cache prefix).
    const repeat = await activateTool.execute(
      "c5",
      { trigger: "user_requested", reason: "again" },
      undefined,
      undefined,
      context.ctx,
    );
    expect(repeat.details.alreadyLead).toBe(true);
    expect(setActiveCalls).toHaveLength(1);

    // Reload/resume/fork from the activated branch reconstructs LEADER state automatically.
    await emit(mock, "session_shutdown", { reason: "reload" }, context.ctx);
    const reloadedMock = createMockPi({ activeTools: ["read", "bash", "swarm_activate"] });
    createPiSwarmExtension({
      controllerDependencies: createDeps({ runtimeBaseDirectory: cwd }),
      settingsRuntime: createInMemorySwarmSettingsRuntime({
        leaderRecycling: { ...DEFAULT_LEADER_RECYCLING_SETTINGS, enabled: true, mode: "ask" },
      }),
    })(reloadedMock.pi);
    const reloadedCtx = createMockContext({
      mode: "tui",
      hasUI: true,
      cwd,
      sessionManager: {
        getSessionId: () => "abcd1234-9999",
        getSessionFile: () => join(cwd, "abcd1234.jsonl"),
        getSessionName: () => undefined,
        getEntries: () => branch,
        getBranch: () => branch,
      },
    });
    await emit(reloadedMock, "session_start", { reason: "reload" }, reloadedCtx.ctx);
    expect(reloadedCtx.statuses.get("swarm-roster")).toContain("LEADER");
    expect(reloadedMock.rawPi.getActiveTools()).toEqual([
      "read",
      "bash",
      "swarm_activate",
      "session_spawn",
      "session_bus",
      "leader_handoff",
    ]);
    await emit(reloadedMock, "session_shutdown", { reason: "quit" }, reloadedCtx.ctx);

    // Entry (a): user_requested succeeds without workstreams in a fresh SOLO session.
    const userReqMock = createMockPi({ activeTools: ["read", "swarm_activate"] });
    createPiSwarmExtension({
      controllerDependencies: createDeps({ runtimeBaseDirectory: cwd }),
      settingsRuntime: createInMemorySwarmSettingsRuntime({ leaderActivation: "auto" }),
    })(userReqMock.pi);
    const userReqCtx = createMockContext({ mode: "tui", hasUI: true, cwd, sessionId: "userreq1-0000" });
    await emit(userReqMock, "session_start", { reason: "startup" }, userReqCtx.ctx);
    const userReqTool = userReqMock.tools.find((t) => t.name === "swarm_activate") as {
      execute(...args: unknown[]): Promise<{ details: Record<string, unknown> }>;
    };
    const userReqRes = await userReqTool.execute(
      "c6",
      { trigger: "user_requested", reason: "User explicitly asked to spawn a researcher worker" },
      undefined,
      undefined,
      userReqCtx.ctx,
    );
    expect(userReqRes.details.activated).toBe(true);
    expect(userReqCtx.statuses.get("swarm-roster")).toContain("LEADER");
    expect(userReqMock.rawPi.getActiveTools()).toEqual(["read", "swarm_activate", "session_spawn", "session_bus"]);
    await emit(userReqMock, "session_shutdown", { reason: "quit" }, userReqCtx.ctx);
  });

  it("honors leaderActivation confirm and manual policies, stale confirmation cancellation, and /swarm start override", async () => {
    const cwd = await makeTempDir("pi-swarm-policy-");

    // 1. manual blocks model activation, but /swarm start promotes directly.
    const manualMock = createMockPi({ activeTools: ["read", "swarm_activate"] });
    createPiSwarmExtension({
      controllerDependencies: createDeps({ runtimeBaseDirectory: cwd }),
      settingsRuntime: createInMemorySwarmSettingsRuntime({ leaderActivation: "manual" }),
    })(manualMock.pi);
    const manualCtx = createMockContext({ mode: "tui", hasUI: true, cwd, sessionId: "manual01-0000" });
    await emit(manualMock, "session_start", { reason: "startup" }, manualCtx.ctx);
    const manualActivate = manualMock.tools.find((t) => t.name === "swarm_activate") as {
      execute(...args: unknown[]): Promise<unknown>;
    };
    await expect(
      manualActivate.execute(
        "m1",
        { trigger: "user_requested", reason: "start swarm" },
        undefined,
        undefined,
        manualCtx.ctx,
      ),
    ).rejects.toThrow(/manual/i);
    expect(manualCtx.statuses.get("swarm-roster")).toContain("SOLO");

    await manualMock.commands.get("swarm")?.handler("start", manualCtx.ctx);
    expect(manualCtx.statuses.get("swarm-roster")).toContain("LEADER");
    expect(manualMock.rawPi.getActiveTools()).toEqual(["read", "swarm_activate", "session_spawn", "session_bus"]);
    await emit(manualMock, "session_shutdown", { reason: "quit" }, manualCtx.ctx);

    // 2. confirm asks user; decline keeps SOLO, accept promotes.
    let confirmDecision = false;
    const confirmMock = createMockPi({ activeTools: ["read", "swarm_activate"] });
    createPiSwarmExtension({
      controllerDependencies: createDeps({ runtimeBaseDirectory: cwd }),
      settingsRuntime: createInMemorySwarmSettingsRuntime({ leaderActivation: "confirm" }),
    })(confirmMock.pi);
    const confirmCtx = createMockContext({
      mode: "tui",
      hasUI: true,
      cwd,
      sessionId: "confirm1-0000",
      confirm: async () => confirmDecision,
    });
    await emit(confirmMock, "session_start", { reason: "startup" }, confirmCtx.ctx);
    const confirmActivate = confirmMock.tools.find((t) => t.name === "swarm_activate") as {
      execute(...args: unknown[]): Promise<{ details: Record<string, unknown> }>;
    };
    await expect(
      confirmActivate.execute(
        "cf1",
        { trigger: "user_requested", reason: "need workers" },
        undefined,
        undefined,
        confirmCtx.ctx,
      ),
    ).rejects.toThrow(/declined/i);
    expect(confirmCtx.statuses.get("swarm-roster")).toContain("SOLO");

    confirmDecision = true;
    const ok = await confirmActivate.execute(
      "cf2",
      { trigger: "user_requested", reason: "need workers" },
      undefined,
      undefined,
      confirmCtx.ctx,
    );
    expect(ok.details.activated).toBe(true);
    expect(confirmCtx.statuses.get("swarm-roster")).toContain("LEADER");
    await emit(confirmMock, "session_shutdown", { reason: "quit" }, confirmCtx.ctx);
  });

  it("agy Option A: keeps LeadMcpBridge attached in SOLO, hard-blocks swarm tools until swarm_activate promotes in-place, and refuses worker bridge", async () => {
    const cwd = await makeTempDir("pi-swarm-mcp-solo-");
    let registeredMcp: string | undefined;
    let activeTools = ["read", "swarm_activate"];
    let sessionName: string | undefined;
    const branch: Record<string, unknown>[] = [];
    const statuses = new Map<string, string | undefined>();

    const pi = {
      events: { on: () => () => undefined, emit: () => undefined },
      registerMcpServer: (name: string) => {
        registeredMcp = name;
      },
      unregisterMcpServer: () => {
        registeredMcp = undefined;
      },
      getSessionName: () => sessionName,
      setSessionName: (name: string) => {
        sessionName = name;
      },
      getActiveTools: () => [...activeTools],
      setActiveTools: (tools: string[]) => {
        activeTools = [...tools];
      },
      appendEntry: (customType: string, data: unknown) => {
        branch.push({ type: "custom", customType, data });
      },
      sendMessage: vi.fn(),
      sendUserMessage: vi.fn(),
      getThinkingLevel: () => "medium",
      setThinkingLevel: vi.fn(),
      setModel: vi.fn(async () => true),
    } as unknown as ExtensionAPI;

    const controller = new SwarmController(
      pi,
      createDeps({ runtimeBaseDirectory: cwd }),
      createInMemorySwarmSettingsRuntime({ exposeLeadMcp: true, leaderActivation: "auto" }),
    );
    const ctx = {
      cwd,
      mode: "tui",
      hasUI: true,
      model: { provider: "deepseek", id: "deepseek-v4-pro" },
      modelRegistry: { getAll: () => [{ provider: "deepseek", id: "deepseek-v4-pro", contextWindow: 131_072 }] },
      sessionManager: {
        getSessionId: () => "agysolo1-0000",
        getSessionFile: () => join(cwd, "agysolo1.jsonl"),
        getSessionName: () => sessionName,
        getBranch: () => branch,
      },
      getContextUsage: () => ({ tokens: 10_000, contextWindow: 131_072, percent: 7.6 }),
      ui: {
        notify: vi.fn(),
        setStatus: vi.fn((key: string, value: string | undefined) => {
          statuses.set(key, value);
        }),
        getEditorText: () => "",
        setEditorText: vi.fn(),
      },
    } as unknown as ExtensionContext;

    await controller.sessionStart({ reason: "startup" }, ctx);
    expect(controller.getSessionRole()).toBe("solo");
    expect(registeredMcp).toBe("swarm-lead");
    expect(statuses.get("swarm-roster")).toContain("SOLO");

    const bridge = controller.getLeadMcpBridge();
    const socketPath = bridge.getSocketPath();
    const token = bridge.getToken();
    if (!socketPath || !token) throw new Error("Expected active LeadMcpBridge socket and token");

    // 1. tools/list exposes swarm_activate alongside the 4 lead tools, while non-activate tools are hard-blocked in SOLO.
    const soloRes = await callLeadMcp(socketPath, token, [
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "swarm_catalog", arguments: {} } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "swarm_spawn", arguments: { task: "hi" } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "swarm_bus", arguments: { action: "list" } } },
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "swarm_activate",
          arguments: {
            trigger: "large_task",
            reason: "Multi-module implementation",
            workstreams: ["core engine", "e2e verification"],
          },
        },
      },
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "swarm_catalog", arguments: {} } },
    ]);

    const listedNames = ((soloRes[0]?.result as { tools: Array<{ name: string }> })?.tools ?? []).map((t) => t.name);
    expect(listedNames).toContain("swarm_activate");
    expect(listedNames).toContain("swarm_spawn");

    // Blocked in SOLO mode.
    expect((soloRes[1]?.result as { isError?: boolean })?.isError).toBe(true);
    expect((soloRes[2]?.result as { isError?: boolean })?.isError).toBe(true);
    expect((soloRes[3]?.result as { isError?: boolean })?.isError).toBe(true);

    // Promoted in-place without resetting the session!
    expect((soloRes[4]?.result as { isError?: boolean })?.isError).not.toBe(true);
    expect(controller.getSessionRole()).toBe("lead");
    expect(statuses.get("swarm-roster")).toContain("LEADER");

    // Immediately unlocked after in-place promotion.
    expect((soloRes[5]?.result as { isError?: boolean })?.isError).not.toBe(true);

    await controller.sessionShutdown({ reason: "quit" }, ctx);

    // Worker session must NEVER start LeadMcpBridge or allow swarm_activate.
    const workerDeps = createDeps({
      runtimeBaseDirectory: cwd,
      environment: {
        PI_SWARM_INVITE: formatInvite(createGroup(Buffer.alloc(32, 7)).secret),
        PI_SWARM_PARENT_SESSION_ID: "parent-lead",
        PI_SWARM_LAUNCH_ID: "launch_worker_01",
        PI_SWARM_KICKOFF_CAPABILITY: "kickoff_worker_01",
        PI_SWARM_CHILD_NAME: "Worker-1",
        PI_SWARM_ROLE: "implementer",
      },
    });
    const workerMock = createMockPi({ activeTools: ["read", "bash", "swarm_activate"] });
    createPiSwarmExtension({
      controllerDependencies: workerDeps,
      settingsRuntime: createInMemorySwarmSettingsRuntime({ exposeLeadMcp: true }),
    })(workerMock.pi);
    const workerCtx = createMockContext({ mode: "tui", hasUI: true, cwd, sessionId: "worker01-0000" });
    await emit(workerMock, "session_start", { reason: "startup" }, workerCtx.ctx);
    expect(workerMock.rawPi.getActiveTools()).toContain("session_bus");
    expect(workerMock.rawPi.getActiveTools()).not.toContain("session_spawn");
    expect(workerMock.rawPi.getActiveTools()).not.toContain("leader_handoff");

    const workerActivate = workerMock.tools.find((t) => t.name === "swarm_activate") as {
      execute(...args: unknown[]): Promise<unknown>;
    };
    await expect(
      workerActivate.execute(
        "w1",
        { trigger: "user_requested", reason: "escalate" },
        undefined,
        undefined,
        workerCtx.ctx,
      ),
    ).rejects.toThrow(/worker/i);
    await emit(workerMock, "session_shutdown", { reason: "quit" }, workerCtx.ctx);
  });

  it("validates and persists leaderActivation setting while preserving unknown fields", async () => {
    const dir = await makeTempDir("pi-swarm-settings-act-");
    const file = join(dir, "pi-agent-swarm.json");

    // Missing file defaults to "auto" without creating the file.
    const missing = await loadSwarmSettings(file);
    expect(missing.kind).toBe("missing");
    expect(missing.settings.leaderActivation).toBe("auto");

    // Invalid value is rejected cleanly.
    await writeFile(file, JSON.stringify({ leaderActivation: "yolo" }), "utf8");
    const invalid = await loadSwarmSettings(file);
    expect(invalid.kind).toBe("invalid");

    // Valid save preserves unknown fields atomically.
    await writeFile(file, JSON.stringify({ customFutureFlag: true, leaderActivation: "confirm" }), "utf8");
    const runtime = createSwarmSettingsRuntime({ path: file });
    const loaded = await runtime.reload();
    expect(loaded.settings.leaderActivation).toBe("confirm");
    await runtime.update({ leaderActivation: "manual" });
    const persisted = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
    expect(persisted.leaderActivation).toBe("manual");
    expect(persisted.customFutureFlag).toBe(true);
  });
});
