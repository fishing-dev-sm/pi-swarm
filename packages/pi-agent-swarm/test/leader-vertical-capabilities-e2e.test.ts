import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BeforeAgentStartEventResult } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { createMockContext, createMockPi } from "../../../test/support.js";
import { createPiSwarmExtension } from "../src/pi-agent-swarm.js";
import { createGroup, formatInvite } from "../src/protocol.js";
import { createInMemorySwarmSettingsRuntime } from "../src/settings.js";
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

async function writeSampleProfiles(profilesDir: string): Promise<void> {
  await writeFile(
    join(profilesDir, "3d.json"),
    JSON.stringify({
      schemaVersion: 1,
      id: "3d",
      summary: "3D parametric CAD and mechanical engineering (SolidCraft / FreeCAD / Blender)",
      detect: { extensions: [".step", ".stl", ".sc"], markers: [] },
      mcpProfiles: ["solidcraft", "freecad", "blender"],
      skills: [],
    }),
    "utf8",
  );
  await writeFile(
    join(profilesDir, "pcb.json"),
    JSON.stringify({
      schemaVersion: 1,
      id: "pcb",
      summary: "LCEDA Pro schematic and PCB hardware design",
      detect: { extensions: [".eprj", ".kicad_pcb"], markers: [] },
      mcpProfiles: ["lceda"],
      skills: [],
    }),
    "utf8",
  );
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
        directory: "/tmp/pi-swarm-vertical-e2e",
        socketPath: "/tmp/pi-swarm-vertical-e2e/endpoint.sock",
        manifestPath: "/tmp/pi-swarm-vertical-e2e/endpoint.json",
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

describe("LEADER-only dynamic vertical capability profile disclosure E2E", () => {
  it("keeps SOLO mode untouched (zero before_agent_start injection, single-stream large_task still rejected)", async () => {
    const cwd = await makeTempDir("pi-swarm-vertical-solo-cwd-");
    const profilesDir = await makeTempDir("pi-swarm-vertical-solo-profiles-");
    await writeSampleProfiles(profilesDir);
    await writeFile(join(cwd, "board.eprj"), "{}", "utf8");

    const mock = createMockPi({ activeTools: ["read", "bash", "swarm_activate"] });
    createPiSwarmExtension({
      controllerDependencies: createDeps({ runtimeBaseDirectory: cwd }),
      settingsRuntime: createInMemorySwarmSettingsRuntime({ profilesDir }),
    })(mock.pi);

    const context = createMockContext({ mode: "tui", hasUI: true, cwd });
    await emitAll(mock, "session_start", { reason: "startup" }, context.ctx);

    // SOLO mode must NOT receive any vertical profile injection on before_agent_start.
    const results = await emitAll(mock, "before_agent_start", { prompt: "Design a PCB" }, context.ctx);
    expect(results.filter(Boolean)).toEqual([]);

    // Single-stream task still cannot abuse large_task in SOLO mode.
    const activateTool = mock.tools.find((t) => t.name === "swarm_activate") as {
      execute: (
        id: string,
        params: Record<string, unknown>,
        signal: AbortSignal | undefined,
        onUpdate: unknown,
        ctx: unknown,
      ) => Promise<unknown>;
    };
    await expect(
      activateTool.execute(
        "tc-1",
        { trigger: "large_task", reason: "Need PCB work", workstreams: ["design pcb"] },
        undefined,
        undefined,
        context.ctx,
      ),
    ).rejects.toThrow(/at least 2 distinct independent workstreams/u);

    await emitAll(mock, "session_shutdown", { reason: "exit" }, context.ctx);
  });

  it("includes dynamic vertical capabilities and cwd hints in swarm_activate result without duplicating on next before_agent_start", async () => {
    const cwd = await makeTempDir("pi-swarm-vertical-activate-cwd-");
    const profilesDir = await makeTempDir("pi-swarm-vertical-activate-profiles-");
    await writeSampleProfiles(profilesDir);
    await writeFile(join(cwd, "enclosure.step"), "ISO-10303-21;", "utf8");

    const mock = createMockPi({ activeTools: ["read", "bash", "swarm_activate"] });
    createPiSwarmExtension({
      controllerDependencies: createDeps({ runtimeBaseDirectory: cwd }),
      settingsRuntime: createInMemorySwarmSettingsRuntime({ profilesDir }),
    })(mock.pi);

    const context = createMockContext({ mode: "tui", hasUI: true, cwd });
    await emitAll(mock, "session_start", { reason: "startup" }, context.ctx);

    const activateTool = mock.tools.find((t) => t.name === "swarm_activate") as {
      execute: (
        id: string,
        params: Record<string, unknown>,
        signal: AbortSignal | undefined,
        onUpdate: unknown,
        ctx: unknown,
      ) => Promise<{ content: Array<{ text: string }> }>;
    };

    const activated = await activateTool.execute(
      "tc-activate",
      {
        trigger: "large_task",
        reason: "Hardware + mechanical co-design",
        workstreams: ["pcb design", "3d enclosure"],
      },
      undefined,
      undefined,
      context.ctx,
    );

    const text = activated.content[0]?.text ?? "";
    expect(text).toContain("Swarm LEADER mode activated");
    expect(text).toContain("3d");
    expect(text).toContain("solidcraft");
    expect(text).toContain("pcb");
    expect(text).toContain("lceda");
    expect(text).toContain("ext:.step");

    // Subsequent ordinary turn must NOT re-inject the vertical capabilities block (cache prefix stability).
    const afterActivate = await emitAll(mock, "before_agent_start", { prompt: "Proceed" }, context.ctx);
    expect(afterActivate.filter(Boolean)).toEqual([]);

    await emitAll(mock, "session_shutdown", { reason: "exit" }, context.ctx);
  });

  it("injects vertical capabilities exactly once on first before_agent_start after /swarm start and preserves prefix stability on later turns", async () => {
    const cwd = await makeTempDir("pi-swarm-vertical-manual-cwd-");
    const profilesDir = await makeTempDir("pi-swarm-vertical-manual-profiles-");
    await writeSampleProfiles(profilesDir);
    await writeFile(join(cwd, "main.kicad_pcb"), "(kicad_pcb)", "utf8");

    const mock = createMockPi({ activeTools: ["read", "bash", "swarm_activate"] });
    createPiSwarmExtension({
      controllerDependencies: createDeps({ runtimeBaseDirectory: cwd }),
      settingsRuntime: createInMemorySwarmSettingsRuntime({ profilesDir }),
    })(mock.pi);

    const context = createMockContext({ mode: "tui", hasUI: true, cwd });
    await emitAll(mock, "session_start", { reason: "startup" }, context.ctx);

    // Promote directly via /swarm start (bypasses swarm_activate tool).
    const swarmCmd = mock.commands.get("swarm");
    if (!swarmCmd) throw new Error("Expected /swarm command");
    await swarmCmd.handler("start", context.ctx as never);

    // First LEADER turn injects a single hidden display:false capability hint.
    const firstTurn = (await emitAll(
      mock,
      "before_agent_start",
      { prompt: "Build hardware prototype" },
      context.ctx,
    )) as Array<BeforeAgentStartEventResult | undefined>;
    const firstMsg = firstTurn.find((r) => r?.message)?.message;
    expect(firstMsg).toBeDefined();
    expect(firstMsg?.display).toBe(false);
    expect(String(firstMsg?.content)).toContain("3d");
    expect(String(firstMsg?.content)).toContain("pcb");
    expect(String(firstMsg?.content)).toContain("lceda");
    expect(String(firstMsg?.content)).toContain("ext:.kicad_pcb");

    // Second and third ordinary turns emit nothing (strict prompt-cache prefix stability).
    const secondTurn = await emitAll(mock, "before_agent_start", { prompt: "Next step" }, context.ctx);
    const thirdTurn = await emitAll(mock, "before_agent_start", { prompt: "Another step" }, context.ctx);
    expect(secondTurn.filter(Boolean)).toEqual([]);
    expect(thirdTurn.filter(Boolean)).toEqual([]);

    await emitAll(mock, "session_shutdown", { reason: "exit" }, context.ctx);
  });

  it("stays completely silent when no non-default vertical profiles are configured", async () => {
    const cwd = await makeTempDir("pi-swarm-vertical-empty-cwd-");
    const emptyProfilesDir = await makeTempDir("pi-swarm-vertical-empty-profiles-");

    const mock = createMockPi({ activeTools: ["read", "bash", "swarm_activate"] });
    createPiSwarmExtension({
      controllerDependencies: createDeps({ runtimeBaseDirectory: cwd }),
      settingsRuntime: createInMemorySwarmSettingsRuntime({ profilesDir: emptyProfilesDir }),
    })(mock.pi);

    const context = createMockContext({ mode: "tui", hasUI: true, cwd });
    await emitAll(mock, "session_start", { reason: "startup" }, context.ctx);

    const swarmCmd = mock.commands.get("swarm");
    if (!swarmCmd) throw new Error("Expected /swarm command");
    await swarmCmd.handler("start", context.ctx as never);

    const turnResults = await emitAll(mock, "before_agent_start", { prompt: "Do work" }, context.ctx);
    expect(turnResults.filter(Boolean)).toEqual([]);

    await emitAll(mock, "session_shutdown", { reason: "exit" }, context.ctx);
  });

  it("exposes dynamic non-hardcoded profiles in LeadMcpBridge tools/list and swarm_activate reply for agy Leaders", async () => {
    const cwd = await makeTempDir("pi-swarm-vertical-mcp-cwd-");
    const profilesDir = await makeTempDir("pi-swarm-vertical-mcp-profiles-");
    // Deliberately write ONLY one custom profile to prove nothing is hardcoded.
    await writeFile(
      join(profilesDir, "pcb.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "pcb",
        summary: "Custom PCB workbench",
        detect: { extensions: [".eprj"], markers: [] },
        mcpProfiles: ["lceda"],
        skills: [],
      }),
      "utf8",
    );

    const mock = createMockPi({ activeTools: ["read", "bash", "swarm_activate"] });
    const registeredMcp = new Map<string, unknown>();
    (mock.rawPi as unknown as { registerMcpServer: (name: string, cfg: unknown) => void }).registerMcpServer = (
      name,
      cfg,
    ) => registeredMcp.set(name, cfg);
    (mock.rawPi as unknown as { unregisterMcpServer: (name: string) => void }).unregisterMcpServer = (name) =>
      registeredMcp.delete(name);

    const controller = new SwarmController(
      mock.pi,
      createDeps({ runtimeBaseDirectory: cwd }),
      createInMemorySwarmSettingsRuntime({ profilesDir, exposeLeadMcp: true }),
    );
    const context = createMockContext({ mode: "tui", hasUI: true, cwd });
    await controller.sessionStart({ reason: "startup" } as never, context.ctx);

    const bridge = controller.getLeadMcpBridge();
    const socketPath = bridge.getSocketPath();
    const token = bridge.getToken();
    if (!socketPath || !token) throw new Error("Expected LeadMcpBridge socket and token");

    const [listRes, activateRes] = await callLeadMcp(socketPath, token, [
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "swarm_activate",
          arguments: { trigger: "user_requested", reason: "User wants swarm coordination" },
        },
      },
    ]);

    const tools = ((listRes.result as { tools?: Record<string, unknown>[] })?.tools ?? []) as Array<{
      name: string;
      description: string;
      inputSchema?: { properties?: Record<string, { description?: string }> };
    }>;
    const catalogTool = tools.find((t) => t.name === "swarm_catalog");
    const spawnTool = tools.find((t) => t.name === "swarm_spawn");
    expect(catalogTool?.description).not.toContain("default, write, pcb, 3d, design, re, game");
    const profileDesc = spawnTool?.inputSchema?.properties?.profile?.description ?? "";
    expect(profileDesc).toContain("pcb");
    expect(profileDesc).toContain("lceda");
    expect(profileDesc).not.toContain("game");
    expect(profileDesc).not.toContain("write");

    const activatePayload = JSON.parse(
      ((activateRes.result as { content?: Array<{ text: string }> })?.content?.[0]?.text ?? "{}") as string,
    ) as { message?: string };
    expect(activatePayload.message).toContain("pcb");
    expect(activatePayload.message).toContain("Custom PCB workbench");

    await controller.sessionShutdown({ reason: "exit" } as never, context.ctx);
  });

  it("never injects into worker sessions and excludes current PI_ACTIVE_PROFILE to prevent self-recursion", async () => {
    const cwd = await makeTempDir("pi-swarm-vertical-guard-cwd-");
    const profilesDir = await makeTempDir("pi-swarm-vertical-guard-profiles-");
    await writeSampleProfiles(profilesDir);

    // 1. Worker session must never get vertical leader hint on before_agent_start.
    const invite = formatInvite(createGroup().secret);
    const workerMock = createMockPi({ activeTools: ["read", "bash", "swarm_activate"] });
    createPiSwarmExtension({
      controllerDependencies: createDeps({
        runtimeBaseDirectory: cwd,
        environment: {
          PI_SWARM_INVITE: invite,
          PI_SWARM_PARENT_SESSION_ID: "lead-parent",
          PI_SWARM_LAUNCH_ID: "launch_worker_1",
          PI_SWARM_KICKOFF_CAPABILITY: "kickoff_1",
          PI_SWARM_ROLE: "implementer",
          PI_SWARM_PROFILE: "pcb",
        },
      }),
      settingsRuntime: createInMemorySwarmSettingsRuntime({ profilesDir }),
    })(workerMock.pi);

    const workerCtx = createMockContext({ mode: "tui", hasUI: true, cwd });
    await emitAll(workerMock, "session_start", { reason: "startup" }, workerCtx.ctx);
    const workerTurn = await emitAll(workerMock, "before_agent_start", { prompt: "Work" }, workerCtx.ctx);
    expect(workerTurn.filter(Boolean)).toEqual([]);
    await emitAll(workerMock, "session_shutdown", { reason: "exit" }, workerCtx.ctx);

    // 2. LEADER session already running under PI_ACTIVE_PROFILE=pcb excludes pcb from delegated capability hints.
    const leaderMock = createMockPi({ activeTools: ["read", "bash", "swarm_activate"] });
    createPiSwarmExtension({
      controllerDependencies: createDeps({
        runtimeBaseDirectory: cwd,
        environment: { PI_ACTIVE_PROFILE: "pcb" },
      }),
      settingsRuntime: createInMemorySwarmSettingsRuntime({ profilesDir }),
    })(leaderMock.pi);

    const leaderCtx = createMockContext({ mode: "tui", hasUI: true, cwd });
    await emitAll(leaderMock, "session_start", { reason: "startup" }, leaderCtx.ctx);
    const swarmCmd = leaderMock.commands.get("swarm");
    if (!swarmCmd) throw new Error("Expected /swarm command");
    await swarmCmd.handler("start", leaderCtx.ctx as never);

    const leaderTurn = (await emitAll(
      leaderMock,
      "before_agent_start",
      { prompt: "Coordinate enclosure and board" },
      leaderCtx.ctx,
    )) as Array<BeforeAgentStartEventResult | undefined>;
    const content = String(leaderTurn.find((r) => r?.message)?.message?.content ?? "");
    expect(content).toContain("3d");
    expect(content).not.toMatch(/^- pcb\b/mu);

    await emitAll(leaderMock, "session_shutdown", { reason: "exit" }, leaderCtx.ctx);
  });

  it("updates session_spawn promptGuidelines so LEADER is not blocked from autonomously picking vertical profiles", () => {
    const mock = createMockPi();
    createPiSwarmExtension()(mock.pi);
    const spawnTool = mock.tools.find((t) => t.name === "session_spawn") as {
      promptGuidelines?: string[];
    };
    const joined = (spawnTool.promptGuidelines ?? []).join("\n");
    expect(joined).not.toContain("Use session_spawn only when the user explicitly asks");
    expect(joined).toMatch(/profile/iu);
  });
});
