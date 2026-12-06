import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EXTERNAL_RUNTIME_EVENT, type ExternalRuntimeEventPayload } from "../src/external-runtime.js";
import { initializeLeaderLineage, leaderLineagePaths } from "../src/leader-recycling.js";
import { ledgerFilePathForDate } from "../src/ledger.js";
import { checkMissionSpawnGate, missionPaths, readActiveMission } from "../src/mission.js";
import type { SwarmPeerDescription } from "../src/protocol.js";
import { createInMemorySwarmSettingsRuntime } from "../src/settings.js";
import { SwarmController, type SwarmControllerDependencies, type SwarmTransportPort } from "../src/swarm-controller.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

interface MockEventBus {
  on(channel: string, handler: (payload: unknown) => void): () => void;
  emit(channel: string, payload: unknown): void;
}

function createEventBus(): MockEventBus {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  return {
    on(channel, handler) {
      const set = listeners.get(channel) ?? new Set();
      set.add(handler);
      listeners.set(channel, set);
      return () => set.delete(handler);
    },
    emit(channel, payload) {
      for (const handler of [...(listeners.get(channel) ?? [])]) {
        handler(payload);
      }
    },
  };
}

function createMissionHarness(options: {
  cwd: string;
  sessionId?: string;
  bus?: MockEventBus;
  branch?: Record<string, unknown>[];
  settingsPatch?: Parameters<typeof createInMemorySwarmSettingsRuntime>[0];
  terminalColumns?: () => number | undefined;
}) {
  const bus = options.bus ?? createEventBus();
  const branch = options.branch ?? [];
  const sentMessages: Array<{ message: { customType: string; content: string }; opts: { triggerTurn?: boolean } }> = [];
  const statusUpdates: Array<{ key: string; value: string | undefined }> = [];
  const emittedExternal: ExternalRuntimeEventPayload[] = [];
  bus.on(EXTERNAL_RUNTIME_EVENT, (raw) => {
    emittedExternal.push(raw as ExternalRuntimeEventPayload);
  });

  const sessionId = options.sessionId ?? "lead-mission-001";
  let sessionName = "LEAD-MISSION";
  let activeTools = ["session_spawn", "session_bus"];
  const sessionFile = join(options.cwd, `${sessionId}.jsonl`);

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
    appendEntry: (customType: string, data: unknown) => {
      branch.push({ type: "custom", customType, data });
    },
    getThinkingLevel: () => "medium",
    setThinkingLevel: vi.fn(),
    setModel: vi.fn(async () => true),
  } as unknown as ExtensionAPI;

  const ctx = {
    cwd: options.cwd,
    mode: "tui",
    hasUI: true,
    model: { provider: "deepseek", id: "deepseek-v4-pro" },
    modelRegistry: {
      getAll: () => [{ provider: "deepseek", id: "deepseek-v4-pro", contextWindow: 131_072 }],
      find: () => ({ provider: "deepseek", id: "deepseek-v4-pro", contextWindow: 131_072 }),
    },
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => sessionFile,
      getSessionName: () => sessionName,
      getBranch: () => branch,
      appendCustomMessageEntry: vi.fn(),
    },
    getContextUsage: () => ({ tokens: 20_000, contextWindow: 131_072, percent: 15.2 }),
    ui: {
      notify: vi.fn(),
      setStatus: vi.fn((key: string, value: string | undefined) => {
        statusUpdates.push({ key, value });
      }),
      getEditorText: () => "",
      setEditorText: vi.fn(),
    },
  } as unknown as ExtensionContext;

  const runtimeGroupDir = join(options.cwd, ".runtime-group");
  const peerDesc: SwarmPeerDescription = {
    protocolVersion: 3,
    endpointId: `ep-${sessionId}`,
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
  const createExternal = vi.fn();
  const deps: SwarmControllerDependencies = {
    createTransport: () => transport,
    createExternal: createExternal as unknown as SwarmControllerDependencies["createExternal"],
    resolveInvocation: vi.fn() as unknown as SwarmControllerDependencies["resolveInvocation"],
    createLauncher: vi.fn() as unknown as SwarmControllerDependencies["createLauncher"],
    realpath: async (v) => v,
    isDirectory: async () => true,
    isFile: async () => true,
    now: () => Date.now(),
    randomId: (prefix) => `${prefix}_${++idSeq}`,
    sleep: async () => undefined,
    launchTimeoutMs: 5_000,
    environment: {},
    terminalColumns: options.terminalColumns,
    runtimeBaseDirectory: join(options.cwd, ".runtime-base"),
  };

  const settings = createInMemorySwarmSettingsRuntime(options.settingsPatch);
  const controller = new SwarmController(pi, deps, settings);

  return {
    bus,
    pi,
    ctx,
    controller,
    sentMessages,
    statusUpdates,
    emittedExternal,
    createExternal,
  };
}

describe("First-Principles Mission Countdown E2E", () => {
  it("enforces mandatory mission before spawn/fanout, clamps estimates, injects first-principles on timeout to /agy on without waking native model, locks new implementers during wrap-up, and allows completing with residuals", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-swarm-mission-main-"));
    tempDirs.push(dir);
    await mkdir(join(dir, ".pi", "agent-swarm"), { recursive: true });
    // Even under required reviewPolicy, completing a converging mission with residuals MUST succeed.
    await writeFile(
      join(dir, ".pi", "agent-swarm", "org.json"),
      JSON.stringify({
        schemaVersion: 1,
        version: "v1-strict",
        strictTaskId: false,
        reviewPolicy: "required",
        roles: {
          lead: { role: "lead", profile: "default" },
          implementer: { role: "implementer", profile: "default" },
          reviewer: { role: "reviewer", profile: "default" },
        },
        edges: [],
      }),
      "utf8",
    );

    const h = createMissionHarness({
      cwd: dir,
      settingsPatch: {
        missionCountdown: {
          enabled: true,
          requireBeforeSpawn: true,
          minMinutes: 0.002, // ~120ms for fast deterministic timer test
          maxMinutes: 90,
          wrapUpGraceMs: 5_000,
        },
        ledger: { enabled: true, retentionDays: 30 },
      },
    });
    await h.controller.sessionStart({ reason: "startup" }, h.ctx);
    await h.controller.activateLeaderForUser(h.ctx, "Mission countdown E2E");

    // 1. Hard gate: spawn and fanout MUST fail before mission is started (zero terminal windows opened).
    await expect(h.controller.spawn(h.ctx, { role: "implementer", task: "Build bridge" })).rejects.toThrow(
      /Mission countdown gate/,
    );
    await expect(h.controller.fanout(h.ctx, { branches: [{ id: "b1", task: "Build bridge" }] })).rejects.toThrow(
      /Mission countdown gate/,
    );
    expect(h.createExternal).not.toHaveBeenCalled();

    // Activate /agy on direct mode so timeout injection routes to agy, not native Pi.
    h.bus.emit(EXTERNAL_RUNTIME_EVENT, {
      type: "direct_state",
      runtimeId: "agy",
      sessionId: "lead-mission-001",
      active: true,
      model: "gemini-4-neon-high",
      mode: "accept-edits",
    });

    // 2. Start mission with out-of-range small estimate -> clamped to minMinutes (~120ms).
    const started = await h.controller.manageMission(h.ctx, {
      missionAction: "start",
      firstPrinciples: "Render frame 1 of CVS2 PVR bridge cleanly and verify pixel output.",
      acceptanceCriteria: "Non-black PNG output matching expected palette and zero segfaults.",
      constraints: "Do not modify upstream emulator core.",
      estimatedMinutes: 0.0005,
    });
    expect(started.mission?.clamped).toBe(true);
    expect(started.mission?.estimatedMinutes).toBe(0.002);
    expect(
      h.statusUpdates.some(
        (s) => s.key === "swarm-mission" && s.value !== undefined && s.value.includes("SWM") && s.value.includes("▰"),
      ),
    ).toBe(true);

    // 3. Wait for countdown expiry (~120ms).
    await new Promise((r) => setTimeout(r, 220));

    // State MUST be converging; footer badge shows LOCK-4 (鎖閘 + ╱).
    expect(h.controller.getActiveMission()?.state).toBe("converging");
    expect(
      h.statusUpdates.some(
        (s) => s.key === "swarm-mission" && s.value !== undefined && s.value.includes("鎖閘") && s.value.includes("╱"),
      ),
    ).toBe(true);

    // First-principles requirement MUST be injected via direct_deliver to agy, NOT waking native Pi.
    const missionMsgs = h.sentMessages.filter((m) => m.message.customType === "pi-agent-swarm:mission-timeout");
    expect(missionMsgs).toHaveLength(1);
    expect(missionMsgs[0]?.opts.triggerTurn).toBe(false);
    const agyInjections = h.emittedExternal.filter(
      (e) => e.type === "direct_deliver" && e.source === "leader_advisory",
    );
    expect(agyInjections).toHaveLength(1);
    const injectedPrompt = (agyInjections[0] as { prompt: string }).prompt;
    expect(injectedPrompt).toContain("Render frame 1 of CVS2 PVR bridge cleanly");
    expect(injectedPrompt).toContain("with_residuals");

    // 4. During converging mode: new implementer / fanout MUST be rejected, while read-only reviewer passes gate.
    await expect(h.controller.spawn(h.ctx, { role: "implementer", task: "Dig another rabbit hole" })).rejects.toThrow(
      /wrap-up convergence mode/,
    );
    await expect(h.controller.fanout(h.ctx, { branches: [{ id: "b2", task: "More work" }] })).rejects.toThrow(
      /wrap-up convergence mode/,
    );
    const reviewerGate = checkMissionSpawnGate({
      mission: h.controller.getActiveMission(),
      role: "reviewer",
      settings: {
        enabled: true,
        requireBeforeSpawn: true,
        minMinutes: 2,
        maxMinutes: 90,
        wrapUpGraceMs: 300_000,
      },
      busToolName: "swarm_bus",
    });
    expect(reviewerGate.allowed).toBe(true);

    // 5. Complete cleanly with residuals -> clears active mission, archives to history, writes ledger.
    const completed = await h.controller.manageMission(h.ctx, {
      missionAction: "complete",
      summary: "Frame 1 rendered; alpha blend discrepancy documented for next round.",
      outcome: "with_residuals",
      residuals: ["Alpha blend mode 0x3 differs by 2 LSB on shadow layer"],
    });
    expect(completed.mission?.state).toBe("completed");
    expect(completed.mission?.outcome).toBe("with_residuals");
    expect(h.controller.getActiveMission()).toBeUndefined();
    expect(await readActiveMission(dir)).toBeUndefined();
    const historyFiles = await readdir(missionPaths(dir).historyDirectory);
    expect(historyFiles).toHaveLength(1);

    await h.controller.flushLedger();
    const ledgerText = await readFile(ledgerFilePathForDate(dir, new Date()), "utf8");
    const events = ledgerText
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(events.some((e) => e.event === "mission_started")).toBe(true);
    expect(events.some((e) => e.event === "mission_timeout" && e.stage === "converging")).toBe(true);
    expect(events.some((e) => e.event === "mission_completed" && e.outcome === "with_residuals")).toBe(true);

    await h.controller.sessionShutdown({ reason: "quit" }, h.ctx);
  });

  it("autonomously sends final_wrap_up and auto_completes without dumping responsibility onto the human when the model never calls complete", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-swarm-mission-autoclose-"));
    tempDirs.push(dir);
    const h = createMissionHarness({
      cwd: dir,
      settingsPatch: {
        missionCountdown: {
          enabled: true,
          requireBeforeSpawn: true,
          minMinutes: 0.002, // ~120ms
          maxMinutes: 90,
          wrapUpGraceMs: 120, // 120ms grace -> final_wrap_up -> ~100ms auto_completed
        },
        ledger: { enabled: true, retentionDays: 30 },
      },
    });
    await h.controller.sessionStart({ reason: "startup" }, h.ctx);
    await h.controller.activateLeaderForUser(h.ctx, "Autonomous convergence test");

    await h.controller.manageMission(h.ctx, {
      missionAction: "start",
      firstPrinciples: "Autonomous convergence test",
      acceptanceCriteria: "Never stall forever",
      estimatedMinutes: 0.002,
    });

    // Wait through initial timeout + wrapUpGraceMs + final buffer (~450ms total).
    await new Promise((r) => setTimeout(r, 550));

    // Mission MUST have autonomously closed (auto_completed) with no human escalation trap.
    expect(h.controller.getActiveMission()).toBeUndefined();
    expect(await readActiveMission(dir)).toBeUndefined();
    expect(
      h.statusUpdates.some(
        (s) => s.key === "swarm-mission" && s.value !== undefined && s.value.includes("FINAL") && s.value.includes("╳"),
      ),
    ).toBe(true);

    const missionMsgs = h.sentMessages.filter((m) => m.message.customType === "pi-agent-swarm:mission-timeout");
    expect(missionMsgs).toHaveLength(2);
    expect(missionMsgs[0]?.opts.triggerTurn).toBe(true);
    expect(missionMsgs[0]?.message.content).toContain("CONVERGE TO COMPLETE");
    expect(missionMsgs[1]?.message.content).toContain("FINAL WRAP-UP");

    await h.controller.flushLedger();
    const events = (await readFile(ledgerFilePathForDate(dir, new Date()), "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(events.some((e) => e.event === "mission_timeout" && e.stage === "final_wrap_up")).toBe(true);
    expect(
      events.some(
        (e) => e.event === "mission_completed" && e.final_state === "auto_completed" && e.outcome === "with_residuals",
      ),
    ).toBe(true);

    // Next round can immediately start fresh without any human intervention.
    const nextRound = await h.controller.manageMission(h.ctx, {
      missionAction: "start",
      firstPrinciples: "Round 2 fresh objective",
      acceptanceCriteria: "Clean start",
      estimatedMinutes: 10,
    });
    expect(nextRound.mission?.state).toBe("active");
    await h.controller.sessionShutdown({ reason: "quit" }, h.ctx);
  });

  it("preserves active countdown across same-leader /reload, but terminates it on cross-generation leader_handoff so successor re-evaluates fresh", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-swarm-mission-gen-"));
    tempDirs.push(dir);
    await writeFile(join(dir, "lead-gen1.jsonl"), '{"type":"session"}\n', "utf8");

    const settingsPatch = {
      leaderRecycling: {
        enabled: true,
        mode: "ask" as const,
        softContextPercent: 50,
        softContextTokens: 120_000,
        highWaterPercent: 75,
        maxReplacements: 5,
      },
      missionCountdown: {
        enabled: true,
        requireBeforeSpawn: true,
        minMinutes: 2,
        maxMinutes: 90,
        wrapUpGraceMs: 300_000,
      },
    };

    const g1Branch: Record<string, unknown>[] = [];
    const g1 = createMissionHarness({ cwd: dir, sessionId: "lead-gen1", branch: g1Branch, settingsPatch });
    await g1.controller.sessionStart({ reason: "startup" }, g1.ctx);
    await g1.controller.activateLeaderForUser(g1.ctx, "Gen 1 mission test");
    const started = await g1.controller.manageMission(g1.ctx, {
      missionAction: "start",
      firstPrinciples: "Gen 1 objective",
      acceptanceCriteria: "Gen 1 criteria",
      estimatedMinutes: 25,
    });
    const missionId = started.mission?.missionId;
    expect(missionId).toBeDefined();

    // 1. Same leader /reload -> preserves active mission & remaining deadline.
    await g1.controller.sessionShutdown({ reason: "reload" }, g1.ctx);
    const g1Reloaded = createMissionHarness({ cwd: dir, sessionId: "lead-gen1", branch: g1Branch, settingsPatch });
    await g1Reloaded.controller.sessionStart({ reason: "reload" }, g1Reloaded.ctx);
    expect(g1Reloaded.controller.getActiveMission()?.missionId).toBe(missionId);
    expect(g1Reloaded.controller.getActiveMission()?.deadlineAt).toBe(started.mission?.deadlineAt);

    // 2. Leader handoff -> closes Gen 1 countdown as closed_by_handoff; Gen 2 starts with NO active mission.
    await g1Reloaded.controller.publishLeaderHandoff(g1Reloaded.ctx, {
      originalObjective: "Gen 1 objective",
      currentState: "Halfway done",
      completedWork: "Part A",
      remainingWork: "Part B",
      modifiedFiles: "a.c",
      verification: "ok",
      decisions: "keep clean",
      blocker: "none",
      nextAction: "Re-evaluate Part B and start fresh mission",
      artifacts: [],
    });
    expect(g1Reloaded.controller.getActiveMission()).toBeUndefined();
    expect(await readActiveMission(dir)).toBeUndefined();

    // Successor (Gen 2) starts fresh and MUST establish its own new mission before spawning.
    const g2 = createMissionHarness({ cwd: dir, sessionId: "lead-gen2", settingsPatch });
    await g2.controller.sessionStart({ reason: "startup" }, g2.ctx);
    await g2.controller.activateLeaderForUser(g2.ctx, "Gen 2 leader");
    expect(g2.controller.getActiveMission()).toBeUndefined();
    await expect(
      g2.controller.spawn(g2.ctx, { role: "implementer", task: "Part B without new mission" }),
    ).rejects.toThrow(/Mission countdown gate/);

    await g1Reloaded.controller.sessionShutdown({ reason: "quit" }, g1Reloaded.ctx);
    await g2.controller.sessionShutdown({ reason: "quit" }, g2.ctx);
  });

  it("enforces post-timeout leader rotation (even below context token threshold), deduplicates/clears external queue, waits for pending queue drain, and records real agy model in ledger", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-swarm-mission-posttimeout-"));
    tempDirs.push(dir);
    await writeFile(join(dir, "lead-timeout-rot.jsonl"), '{"type":"session"}\n', "utf8");

    const h = createMissionHarness({
      cwd: dir,
      sessionId: "lead-timeout-rot",
      settingsPatch: {
        leaderRecycling: {
          enabled: true,
          mode: "auto",
          softContextPercent: 50,
          softContextTokens: 120_000,
          highWaterPercent: 75,
          highWaterTokens: 200_000,
          maxReplacements: 5,
        },
        missionCountdown: {
          enabled: true,
          requireBeforeSpawn: true,
          minMinutes: 0.002,
          maxMinutes: 90,
          wrapUpGraceMs: 5_000,
        },
        ledger: { enabled: true, retentionDays: 30 },
      },
    });
    await h.controller.sessionStart({ reason: "startup" }, h.ctx);
    await h.controller.activateLeaderForUser(h.ctx, "Post-timeout leader rotation test");

    // Activate /agy on direct mode.
    h.bus.emit(EXTERNAL_RUNTIME_EVENT, {
      type: "direct_state",
      runtimeId: "agy",
      sessionId: "lead-timeout-rot",
      active: true,
      model: "gemini-4-neon",
      thoughtLevel: "high",
      mode: "default",
      busy: false,
      pendingCount: 0,
    });

    // 1. Completing BEFORE timeout must NOT lock the old session from starting another mission.
    await h.controller.manageMission(h.ctx, {
      missionAction: "start",
      firstPrinciples: "Quick check",
      acceptanceCriteria: "Done fast",
      estimatedMinutes: 10,
    });
    await h.controller.manageMission(h.ctx, {
      missionAction: "complete",
      summary: "Finished well ahead of budget",
      outcome: "achieved",
    });

    // 2. Start a timed mission that expires (with low context tokens = 40K < 120K soft threshold).
    const started = await h.controller.manageMission(h.ctx, {
      missionAction: "start",
      firstPrinciples: "Converge M2.2 cleanly",
      acceptanceCriteria: "Document findings and rotate",
      estimatedMinutes: 0.002,
    });
    const missionId = started.mission?.missionId ?? "";
    expect(missionId).toMatch(/^mission_/);

    await new Promise((r) => setTimeout(r, 220));
    expect(h.controller.getActiveMission()?.state).toBe("converging");

    const timeoutDeliveries = h.emittedExternal.filter(
      (e) => e.type === "direct_deliver" && e.replaceTag === `mission-timeout:${missionId}`,
    );
    expect(timeoutDeliveries).toHaveLength(1);

    // 3. Complete after timeout -> must clear stale mission-timeout queue entry and arm post-timeout rotation gate.
    await h.controller.manageMission(h.ctx, {
      missionAction: "complete",
      summary: "Converged with documented residuals",
      outcome: "with_residuals",
      residuals: ["M2.2 remaining"],
    });
    expect(
      h.emittedExternal.some((e) => e.type === "direct_clear_queue" && e.replaceTag === `mission-timeout:${missionId}`),
    ).toBe(true);

    // 4. Attempting to start a second countdown on the SAME old session MUST be blocked.
    await expect(
      h.controller.manageMission(h.ctx, {
        missionAction: "start",
        firstPrinciples: "Second round on old session",
        acceptanceCriteria: "Should be rejected",
        estimatedMinutes: 30,
      }),
    ).rejects.toThrow(/swarm_leader_handoff/);

    // 5. While external runtime still has queued backlog (pendingCount > 0), settled MUST NOT emit premature advisory.
    h.bus.emit(EXTERNAL_RUNTIME_EVENT, {
      type: "context_usage",
      runtimeId: "agy",
      sessionId: "lead-timeout-rot",
      tokens: 40_000,
      contextWindow: 1_048_576,
      completedTurns: 2,
      compactionCount: 0,
      model: "gemini-4-neon",
      settled: true,
      aborted: false,
      pendingCount: 2,
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(h.emittedExternal.some((e) => e.type === "direct_deliver" && e.replaceTag === "leader-advisory")).toBe(
      false,
    );

    // 6. Once external queue drains (pendingCount === 0), post-timeout auto handoff triggers even at 40K tokens!
    h.bus.emit(EXTERNAL_RUNTIME_EVENT, {
      type: "context_usage",
      runtimeId: "agy",
      sessionId: "lead-timeout-rot",
      tokens: 40_000,
      contextWindow: 1_048_576,
      completedTurns: 3,
      compactionCount: 0,
      model: "gemini-4-neon",
      settled: true,
      aborted: false,
      pendingCount: 0,
    });
    await new Promise((r) => setTimeout(r, 40));
    const advisories = h.emittedExternal.filter(
      (e) => e.type === "direct_deliver" && e.replaceTag === "leader-advisory",
    );
    expect(advisories).toHaveLength(1);
    expect((advisories[0] as { prompt: string }).prompt).toContain("post-timeout leader handoff");
    expect((advisories[0] as { prompt: string }).prompt).toContain("swarm_leader_handoff");

    // 7. Publishing leader handoff clears the doomed predecessor's external queue entirely.
    await h.controller.publishLeaderHandoff(h.ctx, {
      originalObjective: "Converge M2.2 cleanly",
      currentState: "Timed out and converged",
      completedWork: "R18 done",
      remainingWork: "M2.2 next",
      modifiedFiles: "none",
      verification: "checked",
      decisions: "rotate fresh",
      blocker: "none",
      nextAction: "Start fresh mission in successor session",
      artifacts: [],
    });
    expect(h.emittedExternal.some((e) => e.type === "direct_clear_queue" && e.replaceTag === undefined)).toBe(true);

    // 8. Ledger mission events under /agy on MUST record real agy:gemini-4-neon model, not native qwen fallback.
    await h.controller.flushLedger();
    const events = (await readFile(ledgerFilePathForDate(dir, new Date()), "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const startedEvent = events.find((e) => e.event === "mission_started" && e.task_id === missionId);
    const timeoutEvent = events.find((e) => e.event === "mission_timeout" && e.task_id === missionId);
    const completedEvent = events.find((e) => e.event === "mission_completed" && e.task_id === missionId);
    expect(startedEvent?.model).toBe("agy:gemini-4-neon");
    expect(timeoutEvent?.model).toBe("agy:gemini-4-neon");
    expect(completedEvent?.model).toBe("agy:gemini-4-neon");

    await h.controller.sessionShutdown({ reason: "quit" }, h.ctx);
  });

  it("shares footer width budget with sibling swarm-roster status across terminal widths without overflowing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-swarm-mission-width-"));
    tempDirs.push(dir);

    let cols = 110;
    const h = createMissionHarness({
      cwd: dir,
      terminalColumns: () => cols,
      settingsPatch: {
        missionCountdown: {
          enabled: true,
          requireBeforeSpawn: false,
          minMinutes: 0.002,
          maxMinutes: 90,
          wrapUpGraceMs: 300_000,
        },
      },
    });
    await h.controller.sessionStart({ reason: "startup" }, h.ctx);
    await h.controller.activateLeaderForUser(h.ctx, "Mission status badge width test");
    await h.controller.manageMission(h.ctx, {
      missionAction: "start",
      firstPrinciples: "Verify co-display width budgeting with swarm-roster",
      acceptanceCriteria: "Never overflow terminal columns across width tiers",
      estimatedMinutes: 60,
    });

    const latestStatus = (key: string): string => {
      for (let i = h.statusUpdates.length - 1; i >= 0; i -= 1) {
        if (h.statusUpdates[i]?.key === key && h.statusUpdates[i]?.value !== undefined) {
          return h.statusUpdates[i].value as string;
        }
      }
      return "";
    };

    const reRenderAtWidth = async (width: number) => {
      cols = width;
      // Trigger footer re-render as a resize does.
      await (
        h.controller as unknown as { renderFooterStatus(ctx: ExtensionContext): Promise<void> }
      ).renderFooterStatus(h.ctx);
      const roster = latestStatus("swarm-roster");
      const mission = latestStatus("swarm-mission");
      expect(roster.length).toBeGreaterThan(0);
      expect(mission.length).toBeGreaterThan(0);
      expect(visibleWidth(roster) + 1 + visibleWidth(mission)).toBeLessThanOrEqual(width);
      return { roster, mission };
    };

    // 100 cols (roster 42 -> 57 left; full requires 51 + 6 for ` G1/∞ ` = 57) -> Full tier
    const w100 = await reRenderAtWidth(100);
    expect(w100.mission).toContain("SWM 蜂群");
    expect(w100.mission).toContain("G1/∞");
    expect(w100.mission).toContain("推進 ACTIVE");
    expect(w100.roster).not.toContain("G1/∞");

    // 90 cols (roster 42 -> 47 left; L1 requires 40 + 6 = 46) -> L1 Compact tier (SWM + G1/∞ + 推進 ACTIVE)
    const w90 = await reRenderAtWidth(90);
    expect(w90.mission).toContain("SWM");
    expect(w90.mission).toContain("G1/∞");
    expect(w90.mission).not.toContain("蜂群");
    expect(w90.mission).toContain("推進 ACTIVE");

    // 80 cols (roster 42 -> 37 left, <46 so drops to L2) -> L2 Mini tier (SWM + G1/∞ + 推進)
    const w80 = await reRenderAtWidth(80);
    expect(w80.mission).toContain("SWM");
    expect(w80.mission).toContain("G1/∞");
    expect(w80.mission).toContain("推進");
    expect(w80.mission).not.toContain("ACTIVE");

    // 44 cols -> tighter tier still fits alongside degraded roster without overflow
    await reRenderAtWidth(44);

    await h.controller.sessionShutdown({ reason: "quit" }, h.ctx);
  });

  it("renders G-4 leader generation badges across SOLO, fallback-on-LEADER, SWM header, unlimited Gn/∞, and /reload lineage restoration without duplicate status", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-swarm-mission-gen-badge-"));
    tempDirs.push(dir);
    await writeFile(join(dir, "lead-g4-badge.jsonl"), '{"type":"session"}\n', "utf8");

    const latestOf = (updates: Array<{ key: string; value: string | undefined }>, key: string): string | undefined => {
      for (let i = updates.length - 1; i >= 0; i -= 1) {
        if (updates[i]?.key === key) return updates[i]?.value;
      }
      return undefined;
    };

    // 1. Quota-enabled leader (maxReplacements=3 -> cap=4): SOLO hides generation; LEADER shows G1/4 fallback;
    //    mission start moves G1/4 into SWM header without duplicating on roster; complete returns it to roster.
    const quotaSettings = {
      leaderRecycling: {
        enabled: true,
        mode: "ask" as const,
        softContextPercent: 50,
        softContextTokens: 120_000,
        highWaterPercent: 75,
        maxReplacements: 3,
      },
      missionCountdown: {
        enabled: true,
        requireBeforeSpawn: false,
        minMinutes: 2,
        maxMinutes: 90,
        wrapUpGraceMs: 300_000,
      },
    };
    const branch: Record<string, unknown>[] = [];
    const h = createMissionHarness({
      cwd: dir,
      sessionId: "lead-g4-badge",
      branch,
      settingsPatch: quotaSettings,
      terminalColumns: () => 110,
    });
    await h.controller.sessionStart({ reason: "startup" }, h.ctx);

    // SOLO mode MUST NOT render a leader generation tag.
    expect(latestOf(h.statusUpdates, "swarm-roster")).toContain("SOLO");
    expect(latestOf(h.statusUpdates, "swarm-roster")).not.toContain("G1/");
    expect(latestOf(h.statusUpdates, "swarm-leader-gen")).toBeUndefined();

    // Activate LEADER without active mission -> G-4 fallback attaches `G1/4` to LEADER roster badge.
    await h.controller.activateLeaderForUser(h.ctx, "Test G-4 generation badge");
    expect(latestOf(h.statusUpdates, "swarm-roster")).toContain("LEADER");
    expect(latestOf(h.statusUpdates, "swarm-roster")).toContain("G1/4");
    expect(latestOf(h.statusUpdates, "swarm-mission")).toBeUndefined();
    expect(latestOf(h.statusUpdates, "swarm-leader-gen")).toBeUndefined();

    // Start mission -> `G1/4` moves to SWM header; roster drops `G1/4` so it never duplicates.
    await h.controller.manageMission(h.ctx, {
      missionAction: "start",
      firstPrinciples: "Verify G-4 generation handoff between roster and SWM badge",
      acceptanceCriteria: "Single visible generation tag at all times",
      estimatedMinutes: 30,
    });
    expect(latestOf(h.statusUpdates, "swarm-mission")).toContain("SWM 蜂群");
    expect(latestOf(h.statusUpdates, "swarm-mission")).toContain("G1/4");
    expect(latestOf(h.statusUpdates, "swarm-roster")).not.toContain("G1/4");
    expect(latestOf(h.statusUpdates, "swarm-leader-gen")).toBeUndefined();

    // Complete mission -> `G1/4` returns seamlessly to LEADER roster badge.
    await h.controller.manageMission(h.ctx, {
      missionAction: "complete",
      summary: "Done",
      outcome: "achieved",
    });
    expect(latestOf(h.statusUpdates, "swarm-mission")).toBeUndefined();
    expect(latestOf(h.statusUpdates, "swarm-roster")).toContain("G1/4");

    // 2. Persist a G4/4 (max-cap) leader lineage for this session and /reload -> must recover `G4/4`
    //    and render the crimson max-cap background `#8a1c2b` (`138;28;43`), NOT reset to `G1/4`.
    const lineageId = "leader-g4-reload-test";
    await initializeLeaderLineage({
      projectRoot: dir,
      lineageId,
      leaderSessionId: "lead-g4-badge",
      originalObjective: "Multi-generation leader objective",
      policy: {
        softContextPercent: 50,
        softContextTokens: 120_000,
        highWaterPercent: 75,
        maxReplacements: 3,
      },
    });
    const lineageFile = leaderLineagePaths(dir, lineageId, 1).lineagePath;
    const rawLineage = JSON.parse(await readFile(lineageFile, "utf8")) as Record<string, unknown>;
    rawLineage.currentGeneration = 4;
    rawLineage.replacementCount = 3;
    await writeFile(lineageFile, `${JSON.stringify(rawLineage, null, 2)}\n`, "utf8");

    await h.controller.sessionShutdown({ reason: "reload" }, h.ctx);
    const reloaded = createMissionHarness({
      cwd: dir,
      sessionId: "lead-g4-badge",
      branch,
      settingsPatch: quotaSettings,
      terminalColumns: () => 110,
    });
    await reloaded.controller.sessionStart({ reason: "reload" }, reloaded.ctx);
    const reloadedRoster = latestOf(reloaded.statusUpdates, "swarm-roster") ?? "";
    expect(reloadedRoster).toContain("G4/4");
    expect(reloadedRoster).toContain("48;2;138;28;43m");
    expect(latestOf(reloaded.statusUpdates, "swarm-leader-gen")).toBeUndefined();

    // Starting a mission on the reloaded G4/4 leader puts `G4/4` onto the SWM header.
    await reloaded.controller.manageMission(reloaded.ctx, {
      missionAction: "start",
      firstPrinciples: "Verify reloaded G4/4 on SWM header",
      acceptanceCriteria: "G4/4 rendered with crimson cap highlight",
      estimatedMinutes: 20,
    });
    const reloadedMission = latestOf(reloaded.statusUpdates, "swarm-mission") ?? "";
    expect(reloadedMission).toContain("G4/4");
    expect(reloadedMission).toContain("48;2;138;28;43m");
    expect(latestOf(reloaded.statusUpdates, "swarm-roster")).not.toContain("G4/4");
    await reloaded.controller.sessionShutdown({ reason: "quit" }, reloaded.ctx);

    // 3. Unlimited (leaderRecycling.enabled = false) renders `G1/∞` on LEADER fallback and on SWM header.
    const unlimitedDir = await mkdtemp(join(tmpdir(), "pi-swarm-mission-gen-inf-"));
    tempDirs.push(unlimitedDir);
    const inf = createMissionHarness({
      cwd: unlimitedDir,
      sessionId: "lead-g4-inf",
      settingsPatch: {
        leaderRecycling: {
          enabled: false,
          mode: "ask",
          softContextPercent: 50,
          softContextTokens: 120_000,
          highWaterPercent: 75,
          maxReplacements: 3,
        },
        missionCountdown: {
          enabled: true,
          requireBeforeSpawn: false,
          minMinutes: 2,
          maxMinutes: 90,
          wrapUpGraceMs: 300_000,
        },
      },
      terminalColumns: () => 110,
    });
    await inf.controller.sessionStart({ reason: "startup" }, inf.ctx);
    await inf.controller.activateLeaderForUser(inf.ctx, "Unlimited quota test");
    expect(latestOf(inf.statusUpdates, "swarm-roster")).toContain("G1/∞");
    await inf.controller.manageMission(inf.ctx, {
      missionAction: "start",
      firstPrinciples: "Verify unlimited G1/∞ on SWM header",
      acceptanceCriteria: "G1/∞ rendered on SWM header and cleared from roster",
      estimatedMinutes: 15,
    });
    expect(latestOf(inf.statusUpdates, "swarm-mission")).toContain("G1/∞");
    expect(latestOf(inf.statusUpdates, "swarm-roster")).not.toContain("G1/∞");
    await inf.controller.sessionShutdown({ reason: "quit" }, inf.ctx);
  });
});
