import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BeforeAgentStartEventResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockContext, createMockPi } from "../../../test/support.js";
import { createPiSwarmExtension } from "../src/pi-agent-swarm.js";
import {
  listDesignQcPairs,
  loadProfileCatalog,
  resolveCompanionReviewerProfile,
  resolveWorkerProfile,
} from "../src/profiles.js";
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

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writePcbSplitProfiles(profilesDir: string, options: { includeQc?: boolean } = {}): Promise<void> {
  await writeFile(
    join(profilesDir, "pcb.json"),
    JSON.stringify({
      schemaVersion: 1,
      id: "pcb",
      summary: "嘉立创 EDA Pro (LCEDA) 原理图与 PCB 设计实现（纯设计；质检放行见 pi_pcb_qc）",
      detect: { extensions: [".eprj", ".epro", ".kicad_pcb", ".kicad_sch"], markers: [] },
      mcpProfiles: ["lceda"],
      skills: [],
      readonlyOverlay: { mcpProfiles: [], skills: [] },
      resources: [{ id: "gui:lceda", concurrency: 1 }],
    }),
    "utf8",
  );
  if (options.includeQc !== false) {
    await writeFile(
      join(profilesDir, "pcb_qc.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "pcb_qc",
        summary: "PCB 只读质检、仿真/EMC/DFM 验证与下单放行门禁（LCEDA Pro + KiCad 双轨）",
        detect: { extensions: [".eprj", ".epro", ".enet", ".kicad_pcb", ".kicad_sch"], markers: [] },
        mcpProfiles: [],
        skills: [],
        readonlyOverlay: { mcpProfiles: [], skills: [] },
        resources: [],
      }),
      "utf8",
    );
  }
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

function createBaseDeps(overrides: Partial<SwarmControllerDependencies> = {}): SwarmControllerDependencies {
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
        directory: "/tmp/pi-swarm-pcb-qc-e2e",
        socketPath: "/tmp/pi-swarm-pcb-qc-e2e/endpoint.sock",
        manifestPath: "/tmp/pi-swarm-pcb-qc-e2e/endpoint.json",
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
    isFile: async () => true,
    now: Date.now,
    randomId: (prefix) => `${prefix}_1234567890abcdef`,
    sleep: async () => undefined,
    launchTimeoutMs: 50,
    environment: {},
    ...overrides,
  };
}

function createGovernanceHarness(options: { cwd: string; profilesDir: string }) {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const bus = {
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

  const sentMessages: Array<{ message: { customType: string; content: string }; opts: { triggerTurn?: boolean } }> = [];
  const notifications: Array<{ message: string; level: string }> = [];
  let incomingMessageHandler: ((msg: SwarmMessage, signal: AbortSignal) => void | Promise<void>) | undefined;
  let sessionName = "LEAD-PCB";
  let activeTools = ["session_spawn", "session_bus", "leader_handoff"];
  const sessionId = "lead-pcb-001";
  const sessionFile = join(options.cwd, "lead-pcb-001.jsonl");
  const currentClock = Date.UTC(2026, 11, 8, 2, 0, 0);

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
    model: { provider: "kimi-coding", id: "k3.1-pro" },
    modelRegistry: {
      getAll: () => [
        { provider: "kimi-coding", id: "k3.1-pro", contextWindow: 1_048_576 },
        { provider: "deepseek", id: "deepseek-v4-pro", contextWindow: 131_072 },
      ],
      find: () => undefined,
    },
    sessionManager,
    getContextUsage: () => ({ tokens: 10_000, contextWindow: 1_048_576, percent: 1.0 }),
    ui: {
      notify: (message: string, level: string) => notifications.push({ message, level }),
      setStatus: vi.fn(),
      getEditorText: () => "",
      setEditorText: vi.fn(),
    },
  } as unknown as ExtensionContext;

  const runtimeGroupDir = join(options.cwd, ".runtime-group");
  const peerDesc: SwarmPeerDescription = {
    protocolVersion: 3,
    endpointId: "ep-lead-pcb",
    sessionId,
    name: sessionName,
    cwd: options.cwd,
    acceptsRequests: true,
    pid: process.pid,
  };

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
  const controller = new SwarmController(
    pi,
    createBaseDeps({
      createTransport: (transportOptions: SwarmTransportOptions) => {
        incomingMessageHandler = transportOptions.onMessage;
        return transport;
      },
      now: () => currentClock,
      randomId: (prefix) => `${prefix}_${++idSeq}`,
      runtimeBaseDirectory: join(options.cwd, ".runtime-base"),
    }),
    createInMemorySwarmSettingsRuntime({
      profilesDir: options.profilesDir,
      reviewPolicy: "suggest",
      leaderRecycling: {
        enabled: true,
        mode: "ask",
        softContextPercent: 50,
        softContextTokens: 120_000,
        highWaterPercent: 75,
        maxReplacements: 5,
      },
    }),
  );

  return {
    ctx,
    controller,
    sentMessages,
    notifications,
    async deliverInbound(msg: SwarmMessage) {
      if (!incomingMessageHandler) throw new Error("Transport not started");
      await incomingMessageHandler(msg, new AbortController().signal);
    },
    registerChild(
      childSessionId: string,
      meta: { taskId: string; role: "implementer" | "researcher" | "reviewer"; model: string; profile: string },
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
        profile: meta.profile,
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

describe("PCB design (pcb) vs read-only QC (pcb_qc) split and final-draft gating E2E", () => {
  it("dynamically pairs pcb <-> pcb_qc, surfaces design/QC guidance to Pi and agy Leaders, and stays silent when pcb_qc is absent", async () => {
    const cwd = await makeTempDir("pi-swarm-pcb-qc-cwd-");
    const profilesDir = await makeTempDir("pi-swarm-pcb-qc-profiles-");
    await writePcbSplitProfiles(profilesDir, { includeQc: true });
    await writeFile(join(cwd, "controller.eprj"), "{}", "utf8");

    const catalog = loadProfileCatalog({ profilesDir });
    expect(resolveCompanionReviewerProfile("pcb", catalog)).toBe("pcb_qc");
    expect(listDesignQcPairs(catalog)).toEqual([{ designProfileId: "pcb", qcProfileId: "pcb_qc" }]);

    // 1. LeadMcpBridge tools/list + catalog + swarm_activate expose pcb -> pcb_qc workflow dynamically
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
      createBaseDeps({ runtimeBaseDirectory: cwd }),
      createInMemorySwarmSettingsRuntime({ profilesDir, exposeLeadMcp: true }),
    );
    const context = createMockContext({ mode: "tui", hasUI: true, cwd });
    await controller.sessionStart({ reason: "startup" } as never, context.ctx);

    const catalogSnapshot = controller.catalog(context.ctx);
    expect(catalogSnapshot.profiles.find((p) => p.id === "pcb")?.reviewerProfile).toBe("pcb_qc");
    expect(catalogSnapshot.profiles.find((p) => p.id === "pcb_qc")?.qcFor).toBe("pcb");
    expect(catalogSnapshot.summary).toContain("qc=pcb_qc");
    expect(catalogSnapshot.summary).toContain("qc-for=pcb");
    expect(catalogSnapshot.summary).toContain('profile "pcb" deliverables must be QC-verified');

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
          arguments: { trigger: "user_requested", reason: "Design and QC a PCB" },
        },
      },
    ]);
    const tools = ((listRes.result as { tools?: Record<string, unknown>[] })?.tools ?? []) as Array<{
      name: string;
      inputSchema?: { properties?: Record<string, { description?: string }> };
    }>;
    const profileDesc =
      tools.find((t) => t.name === "swarm_spawn")?.inputSchema?.properties?.profile?.description ?? "";
    expect(profileDesc).toContain("design -> QC: pcb_qc");
    expect(profileDesc).toContain("read-only QC gate for pcb");
    expect(profileDesc).toContain("Final-draft QC gate (pcb -> pcb_qc)");

    const activatePayload = JSON.parse(
      ((activateRes.result as { content?: Array<{ text: string }> })?.content?.[0]?.text ?? "{}") as string,
    ) as { message?: string };
    expect(activatePayload.message).toContain("Final-draft QC gate (pcb -> pcb_qc)");
    expect(activatePayload.message).toContain('profile="pcb_qc"');

    await controller.sessionShutdown({ reason: "exit" } as never, context.ctx);

    // 2. Leader running under PI_ACTIVE_PROFILE=pcb excludes pcb itself but still reveals pcb_qc final-draft gate
    const pcbLeaderMock = createMockPi({ activeTools: ["read", "bash", "swarm_activate"] });
    createPiSwarmExtension({
      controllerDependencies: createBaseDeps({
        runtimeBaseDirectory: cwd,
        environment: { PI_ACTIVE_PROFILE: "pcb" },
      }),
      settingsRuntime: createInMemorySwarmSettingsRuntime({ profilesDir }),
    })(pcbLeaderMock.pi);
    const pcbLeaderCtx = createMockContext({ mode: "tui", hasUI: true, cwd });
    await emitAll(pcbLeaderMock, "session_start", { reason: "startup" }, pcbLeaderCtx.ctx);
    await pcbLeaderMock.commands.get("swarm")?.handler("start", pcbLeaderCtx.ctx as never);
    const firstTurn = (await emitAll(
      pcbLeaderMock,
      "before_agent_start",
      { prompt: "Finish PCB layout" },
      pcbLeaderCtx.ctx,
    )) as Array<BeforeAgentStartEventResult | undefined>;
    const disclosed = String(firstTurn.find((r) => r?.message)?.message?.content ?? "");
    expect(disclosed).not.toMatch(/^- pcb\b/mu);
    expect(disclosed).toMatch(/^- pcb_qc\b/mu);
    expect(disclosed).toContain("Final-draft QC gate (pcb -> pcb_qc)");
    // Prefix stability: second turn emits nothing
    const secondTurn = await emitAll(pcbLeaderMock, "before_agent_start", { prompt: "Next" }, pcbLeaderCtx.ctx);
    expect(secondTurn.filter(Boolean)).toEqual([]);
    await emitAll(pcbLeaderMock, "session_shutdown", { reason: "exit" }, pcbLeaderCtx.ctx);

    // 3. When pcb_qc.json is absent, zero hardcoded pcb_qc text leaks
    const noQcProfilesDir = await makeTempDir("pi-swarm-pcb-noqc-profiles-");
    await writePcbSplitProfiles(noQcProfilesDir, { includeQc: false });
    const noQcMock = createMockPi({ activeTools: ["read", "bash", "swarm_activate"] });
    const noQcController = new SwarmController(
      noQcMock.pi,
      createBaseDeps({ runtimeBaseDirectory: cwd }),
      createInMemorySwarmSettingsRuntime({ profilesDir: noQcProfilesDir }),
    );
    const noQcCtx = createMockContext({ mode: "tui", hasUI: true, cwd });
    await noQcController.sessionStart({ reason: "startup" } as never, noQcCtx.ctx);
    const noQcHint = noQcController.buildLeaderVerticalCapabilitiesHint(noQcCtx.ctx) ?? "";
    expect(noQcHint).toContain("pcb");
    expect(noQcHint).not.toMatch(/^- pcb_qc\b/mu);
    expect(noQcHint).not.toContain("Final-draft QC gate");
    expect(noQcHint).not.toContain("Design / QC profile workflow");
    await noQcController.sessionShutdown({ reason: "exit" } as never, noQcCtx.ctx);
  });

  it("allows read-only verification CLIs (bash) while blocking edit/write for reviewer x pcb_qc, and keeps ordinary reviewers bash-blocked", async () => {
    const cwd = await makeTempDir("pi-swarm-pcb-qc-tools-cwd-");
    const profilesDir = await makeTempDir("pi-swarm-pcb-qc-tools-profiles-");
    const mcpDir = await makeTempDir("pi-swarm-pcb-qc-tools-mcp-");
    await writePcbSplitProfiles(profilesDir, { includeQc: true });
    await writeFile(join(mcpDir, "lceda.ts"), "export default () => {};\n");

    const revQc = resolveWorkerProfile("pcb_qc", "reviewer", { profilesDir, mcpProfilesDir: mcpDir });
    expect(revQc.writable).toBe(false);
    expect(revQc.mcpProfiles).toEqual([]);
    expect(revQc.resources).toEqual([]);
    expect(revQc.allowVerificationCli).toBe(true);
    expect(revQc.excludedTools).toEqual(["edit", "write"]);
    expect(revQc.piArgs).toContain("--exclude-tools");
    expect(revQc.piArgs).toContain("edit,write");
    expect(revQc.piArgs).not.toContain("edit,write,bash");
    expect(revQc.piArgs).toContain("--no-session");

    const revPcb = resolveWorkerProfile("pcb", "reviewer", { profilesDir, mcpProfilesDir: mcpDir });
    expect(revPcb.writable).toBe(false);
    expect(revPcb.allowVerificationCli).toBe(false);
    expect(revPcb.excludedTools).toEqual(["edit", "write", "bash"]);
    expect(revPcb.piArgs).toContain("edit,write,bash");

    const qcEnvelope = formatReviewerTaskEnvelope("Run final PCB QC", {
      allowVerificationCli: revQc.allowVerificationCli,
      profileId: revQc.id,
    });
    expect(qcEnvelope).toContain("read-only verification CLIs/analyzers (pcb_qc)");
    expect(qcEnvelope).not.toContain("Do NOT run write tools or script interpreters");

    const defaultEnvelope = formatReviewerTaskEnvelope("Review code");
    expect(defaultEnvelope).toContain("Do NOT run write tools or script interpreters");

    // Verify beforeToolCall runtime enforcement inside a spawned pcb_qc reviewer worker vs default reviewer worker
    const invite = formatInvite(createGroup().secret);
    const qcWorkerMock = createMockPi();
    const qcWorkerController = new SwarmController(
      qcWorkerMock.pi,
      createBaseDeps({
        runtimeBaseDirectory: cwd,
        environment: {
          PI_SWARM_INVITE: invite,
          PI_SWARM_PARENT_SESSION_ID: "lead-1",
          PI_SWARM_LAUNCH_ID: "launch_qc_1",
          PI_SWARM_KICKOFF_CAPABILITY: "kickoff_qc_1",
          PI_SWARM_ROLE: "reviewer",
          PI_SWARM_PROFILE: "pcb_qc",
        },
      }),
      createInMemorySwarmSettingsRuntime({ profilesDir }),
    );
    const qcWorkerCtx = createMockContext({ mode: "tui", hasUI: true, cwd });
    await qcWorkerController.sessionStart({ reason: "startup" } as never, qcWorkerCtx.ctx);
    expect(qcWorkerController.beforeToolCall({ toolName: "edit" } as never)?.block).toBe(true);
    expect(qcWorkerController.beforeToolCall({ toolName: "write" } as never)?.block).toBe(true);
    expect(qcWorkerController.beforeToolCall({ toolName: "bash" } as never)).toBeUndefined();
    await qcWorkerController.sessionShutdown({ reason: "exit" } as never, qcWorkerCtx.ctx);

    const defaultWorkerMock = createMockPi();
    const defaultWorkerController = new SwarmController(
      defaultWorkerMock.pi,
      createBaseDeps({
        runtimeBaseDirectory: cwd,
        environment: {
          PI_SWARM_INVITE: invite,
          PI_SWARM_PARENT_SESSION_ID: "lead-1",
          PI_SWARM_LAUNCH_ID: "launch_def_1",
          PI_SWARM_KICKOFF_CAPABILITY: "kickoff_def_1",
          PI_SWARM_ROLE: "reviewer",
          PI_SWARM_PROFILE: "default",
        },
      }),
      createInMemorySwarmSettingsRuntime({ profilesDir }),
    );
    const defaultWorkerCtx = createMockContext({ mode: "tui", hasUI: true, cwd });
    await defaultWorkerController.sessionStart({ reason: "startup" } as never, defaultWorkerCtx.ctx);
    expect(defaultWorkerController.beforeToolCall({ toolName: "bash" } as never)?.block).toBe(true);
    await defaultWorkerController.sessionShutdown({ reason: "exit" } as never, defaultWorkerCtx.ctx);
  });

  it("enforces final-draft pcb_qc gate from pcb implementer reply through revision loop, handoff persistence, and mission completion", async () => {
    const cwd = await makeTempDir("pi-swarm-pcb-qc-loop-cwd-");
    const profilesDir = await makeTempDir("pi-swarm-pcb-qc-loop-profiles-");
    await writePcbSplitProfiles(profilesDir, { includeQc: true });
    await writeFile(join(cwd, "lead-pcb-001.jsonl"), '{"type":"session"}\n', "utf8");

    const h = createGovernanceHarness({ cwd, profilesDir });
    await h.controller.sessionStart({ reason: "startup" }, h.ctx);
    await h.controller.startNewGroup(h.ctx, true);

    await h.controller.manageMission(h.ctx, {
      missionAction: "start",
      firstPrinciples: "Design a fan controller PCB and verify the final draft with pcb_qc before release.",
      acceptanceCriteria: "DRC clean, BOM verified, pcb_qc verdict=pass",
      estimatedMinutes: 30,
    });

    // 1. PCB implementer finishes draft and reports back -> triggers Final-Draft QC Required pointing to pcb_qc
    h.registerChild("worker-pcb-design", {
      taskId: "launch_pcb_impl_1",
      role: "implementer",
      profile: "pcb",
      model: "pi:kimi-coding/k3.1-pro",
    });
    h.addPendingKickoff("kick-pcb-1");
    await h.deliverInbound({
      id: "reply-pcb-1",
      fromSessionId: "worker-pcb-design",
      fromName: "pcb-designer",
      fromCwd: cwd,
      toSessionId: "lead-pcb-001",
      mode: "reply",
      replyTo: "kick-pcb-1",
      text: "Completed schematic and PCB routing draft.",
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });
    const implMsg = h.sentMessages.at(-1)?.message.content ?? "";
    expect(implMsg).toContain("[Swarm Governance — Final-Draft QC Required]");
    expect(implMsg).toContain('profile="pcb_qc"');
    expect(implMsg).toContain("pi:deepseek/deepseek-v4-pro");

    // 2. Trying to claim mission "achieved" before pcb_qc passes MUST fail deterministically
    await expect(
      h.controller.manageMission(h.ctx, {
        missionAction: "complete",
        summary: "PCB design done",
        outcome: "achieved",
      }),
    ).rejects.toThrow(/final-draft QC.*profile="pcb_qc"/u);

    // 3. A generic "default" reviewer passing MUST NOT clear the dedicated pcb_qc gate
    h.registerChild("worker-default-rev", {
      taskId: "launch_default_rev_1",
      role: "reviewer",
      profile: "default",
      model: "pi:deepseek/deepseek-v4-pro",
    });
    h.addPendingKickoff("kick-def-rev");
    await h.deliverInbound({
      id: "reply-def-rev",
      fromSessionId: "worker-default-rev",
      fromName: "generic-reviewer",
      fromCwd: cwd,
      toSessionId: "lead-pcb-001",
      mode: "reply",
      replyTo: "kick-def-rev",
      text: JSON.stringify({
        verdict: "pass",
        score: 0.9,
        blocking_issues: [],
        non_blocking_issues: [],
        evidence_checked: ["README.md"],
        recommended_next_step: "accept",
      }),
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });
    expect(h.sentMessages.at(-1)?.message.content).toContain("[Swarm Governance — Dedicated QC Profile Required]");
    await expect(
      h.controller.manageMission(h.ctx, {
        missionAction: "complete",
        summary: "PCB design done",
        outcome: "achieved",
      }),
    ).rejects.toThrow(/profile="pcb_qc"/u);

    // 4. Leader handoff preserves required QC profile: pcb_qc without blocking
    const handoff = await h.controller.publishLeaderHandoff(h.ctx, {
      originalObjective: "Design and QC fan controller PCB",
      currentState: "Draft layout finished, pending pcb_qc",
      completedWork: "Schematic + layout",
      remainingWork: "Run pcb_qc final-draft verification",
      modifiedFiles: "board.eprj",
      verification: "LCEDA DRC ok",
      decisions: "Use 4-layer stackup",
      blocker: "None",
      nextAction: "Spawn pcb_qc reviewer",
      artifacts: [],
    });
    const handoffMd = await readFile(handoff.handoffPath, "utf8");
    expect(handoffMd).toContain("required QC profile: pcb_qc");
    h.controller.leaderRuntime.reset(h.ctx);

    // Re-arm mission after handoff closed the prior mission record
    await h.controller.manageMission(h.ctx, {
      missionAction: "start",
      firstPrinciples: "Complete final-draft PCB QC and fix any blocking issues.",
      acceptanceCriteria: "pcb_qc pass verdict",
      estimatedMinutes: 20,
    });

    // 5. Dedicated pcb_qc reviewer returns FAIL -> guides Leader to route fixes back to profile="pcb"
    h.registerChild("worker-pcb-qc-1", {
      taskId: "launch_pcb_qc_1",
      role: "reviewer",
      profile: "pcb_qc",
      model: "pi:deepseek/deepseek-v4-pro",
    });
    h.addPendingKickoff("kick-qc-1");
    await h.deliverInbound({
      id: "reply-qc-1",
      fromSessionId: "worker-pcb-qc-1",
      fromName: "pcb-qc-gate-1",
      fromCwd: cwd,
      toSessionId: "lead-pcb-001",
      mode: "reply",
      replyTo: "kick-qc-1",
      text: JSON.stringify({
        verdict: "fail",
        score: 0.4,
        blocking_issues: ["U2 clearance violation 0.08mm < 0.127mm"],
        non_blocking_issues: [],
        evidence_checked: ["fab_release_gate.json"],
        recommended_next_step: "revise",
      }),
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });
    const failMsg = h.sentMessages.at(-1)?.message.content ?? "";
    expect(failMsg).toContain("[Swarm Governance — Route QC Fixes Back To Design]");
    expect(failMsg).toContain('profile="pcb"');
    expect(failMsg).toContain('profile="pcb_qc"');

    // 6. After revision, a new independent pcb_qc reviewer (separate launchId/taskId) passes -> unlocks mission complete
    h.registerChild("worker-pcb-qc-2", {
      taskId: "launch_pcb_qc_2",
      role: "reviewer",
      profile: "pcb_qc",
      model: "pi:deepseek/deepseek-v4-pro",
    });
    h.addPendingKickoff("kick-qc-2");
    await h.deliverInbound({
      id: "reply-qc-2",
      fromSessionId: "worker-pcb-qc-2",
      fromName: "pcb-qc-gate-2",
      fromCwd: cwd,
      toSessionId: "lead-pcb-001",
      mode: "reply",
      replyTo: "kick-qc-2",
      text: JSON.stringify({
        verdict: "pass",
        score: 0.98,
        blocking_issues: [],
        non_blocking_issues: [],
        evidence_checked: ["fab_release_gate.json", "analyze_gerbers.json"],
        recommended_next_step: "accept",
      }),
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });

    const completed = await h.controller.manageMission(h.ctx, {
      missionAction: "complete",
      summary: "PCB designed and passed final-draft pcb_qc gate.",
      outcome: "achieved",
    });
    expect(completed.mission?.outcome).toBe("achieved");
    expect(completed.mission?.residuals ?? []).toEqual([]);

    await h.controller.sessionShutdown({ reason: "quit" }, h.ctx);
  });

  it("never deadlocks explicit with_residuals mission completion and records unverified pcb_qc transparently", async () => {
    const cwd = await makeTempDir("pi-swarm-pcb-qc-res-cwd-");
    const profilesDir = await makeTempDir("pi-swarm-pcb-qc-res-profiles-");
    await writePcbSplitProfiles(profilesDir, { includeQc: true });

    const h = createGovernanceHarness({ cwd, profilesDir });
    await h.controller.sessionStart({ reason: "startup" }, h.ctx);
    await h.controller.startNewGroup(h.ctx, true);

    await h.controller.manageMission(h.ctx, {
      missionAction: "start",
      firstPrinciples: "Draft initial schematic checkpoint",
      acceptanceCriteria: "Schematic checkpoint saved for human review",
      estimatedMinutes: 15,
    });
    h.registerChild("worker-pcb-draft", {
      taskId: "launch_pcb_draft",
      role: "implementer",
      profile: "pcb",
      model: "pi:kimi-coding/k3.1-pro",
    });
    h.addPendingKickoff("kick-draft");
    await h.deliverInbound({
      id: "reply-draft",
      fromSessionId: "worker-pcb-draft",
      fromName: "pcb-draft-worker",
      fromCwd: cwd,
      toSessionId: "lead-pcb-001",
      mode: "reply",
      replyTo: "kick-draft",
      text: "Checkpoint schematic saved.",
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });

    const completed = await h.controller.manageMission(h.ctx, {
      missionAction: "complete",
      summary: "Stopped at schematic checkpoint per user request.",
      outcome: "with_residuals",
      residuals: ["Final layout and fab release deferred to next round"],
    });
    expect(completed.mission?.outcome).toBe("with_residuals");
    expect(completed.mission?.residuals?.some((r) => r.includes('profile="pcb_qc"'))).toBe(true);

    await h.controller.sessionShutdown({ reason: "quit" }, h.ctx);
  });
});
