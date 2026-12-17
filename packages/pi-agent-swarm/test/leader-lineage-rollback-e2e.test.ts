import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  initializeLeaderLineage,
  LEADER_LINEAGES_DIRECTORY,
  leaderLineagePaths,
  publishLeaderHandoff,
  readLeaderLineage,
  transitionLeaderLineage,
} from "../src/leader-recycling.js";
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

function stripAnsi(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI SGR sequences in assertions
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

const VALID_HANDOFF = {
  originalObjective: "Replicate the robot doll skeleton and pass all hard verification gates.",
  currentState: "G36 completed implementation review before an untimely handoff.",
  completedWork: "Verified skeleton and shell gates.",
  remainingWork: "Wait for user confirmation and dispatch follow-up workers.",
  modifiedFiles: "cad/skeleton.py",
  verification: "8/8 skeleton gates and 9/9 shell gates passed.",
  decisions: "Keep rollback branch isolated from superseded successor.",
  blocker: "None",
  nextAction: "Resume from G36 with user feedback before delegating next milestone.",
  artifacts: [] as string[],
};

function createRollbackHarness(options: {
  cwd: string;
  sessionId: string;
  branch?: Record<string, unknown>[];
  maxReplacements?: number | null;
}) {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const bus = {
    on(channel: string, handler: (payload: unknown) => void) {
      const set = listeners.get(channel) ?? new Set();
      set.add(handler);
      listeners.set(channel, set);
      return () => set.delete(handler);
    },
    emit(channel: string, payload: unknown) {
      for (const handler of [...(listeners.get(channel) ?? [])]) handler(payload);
    },
  };

  const branch: Record<string, unknown>[] = options.branch
    ? [...options.branch]
    : [{ type: "custom", customType: "pi-agent-swarm:leader-activation", data: { version: 1, activated: true } }];
  const statusMap = new Map<string, string | undefined>();
  const notifications: Array<{ message: string; level: string }> = [];
  let sessionName = "复刻机器人娃娃骨骼";
  let activeTools = ["session_spawn", "session_bus", "leader_handoff"];
  const sessionFile = join(options.cwd, `${options.sessionId}.jsonl`);

  const pi = {
    events: bus,
    sendMessage: vi.fn(),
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
    getThinkingLevel: () => "high",
    setThinkingLevel: vi.fn(),
    setModel: vi.fn(async () => true),
  } as unknown as ExtensionAPI;

  const ctx = {
    cwd: options.cwd,
    mode: "tui",
    hasUI: true,
    model: { provider: "google", id: "gemini-4-neon" },
    modelRegistry: {
      getAll: () => [{ provider: "google", id: "gemini-4-neon", contextWindow: 1_000_000 }],
      find: () => ({ provider: "google", id: "gemini-4-neon", contextWindow: 1_000_000 }),
    },
    sessionManager: {
      getSessionId: () => options.sessionId,
      getSessionFile: () => sessionFile,
      getSessionName: () => sessionName,
      getBranch: () => branch,
      appendCustomMessageEntry: vi.fn(),
    },
    getContextUsage: () => ({ tokens: 26_000, contextWindow: 1_000_000, percent: 2.6 }),
    ui: {
      notify: vi.fn((message: string, level: string) => {
        notifications.push({ message, level });
      }),
      setStatus: vi.fn((key: string, value: string | undefined) => {
        statusMap.set(key, value);
      }),
      getEditorText: () => "",
      setEditorText: vi.fn(),
    },
  } as unknown as ExtensionContext;

  const runtimeGroupDir = join(options.cwd, ".runtime-group");
  const peerDesc: SwarmPeerDescription = {
    protocolVersion: 3,
    endpointId: `ep-${options.sessionId}`,
    sessionId: options.sessionId,
    pid: process.pid,
    cwd: options.cwd,
    name: sessionName,
    color: "yellow",
    acceptsRequests: false,
  };

  const fakeTransport: SwarmTransportPort = {
    start: vi.fn(async () => {
      await mkdir(runtimeGroupDir, { recursive: true });
    }),
    stop: vi.fn(async () => undefined),
    listPeers: vi.fn(async () => [peerDesc]),
    send: vi.fn(async () => ({ accepted: true, duplicate: false, sessionId: options.sessionId, messageId: "ack-1" })),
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

  const settings = createInMemorySwarmSettingsRuntime({
    exposeLeadMcp: false,
    leaderRecycling: {
      enabled: true,
      mode: "auto",
      softContextPercent: 50,
      softContextTokens: 120_000,
      highWaterPercent: 75,
      maxReplacements: options.maxReplacements === undefined ? 5 : options.maxReplacements,
    },
  });

  let idSeq = 0;
  const deps: SwarmControllerDependencies = {
    createTransport: () => fakeTransport,
    createExternal: vi.fn() as unknown as SwarmControllerDependencies["createExternal"],
    resolveInvocation: vi.fn() as unknown as SwarmControllerDependencies["resolveInvocation"],
    createLauncher: vi.fn() as unknown as SwarmControllerDependencies["createLauncher"],
    realpath: async (value) => value,
    isDirectory: async () => true,
    isFile: async () => true,
    now: () => Date.parse("2026-12-12T12:00:00.000Z"),
    randomId: (prefix) => `${prefix}_${++idSeq}`,
    sleep: async () => undefined,
    launchTimeoutMs: 5_000,
    environment: {},
    terminalColumns: () => 120,
    runtimeBaseDirectory: join(options.cwd, ".runtime-base"),
  };

  const controller = new SwarmController(pi, deps, settings);
  return { controller, ctx, pi, statusMap, notifications, sessionId: options.sessionId };
}

/**
 * Seeds a legacy lineage.json (without generationSessions) that already advanced from G36 -> G37,
 * matching the exact production state observed when rolling back to a pre-handoff session.
 */
async function seedLegacySupersededG37Lineage(
  cwd: string,
  options: {
    lineageId: string;
    g37SessionId: string;
    maxReplacements?: number | null;
  },
) {
  const maxReplacements = options.maxReplacements === undefined ? 36 : options.maxReplacements;
  await initializeLeaderLineage({
    projectRoot: cwd,
    lineageId: options.lineageId,
    leaderSessionId: options.g37SessionId,
    originalObjective: VALID_HANDOFF.originalObjective,
    policy: {
      softContextPercent: 50,
      softContextTokens: 120_000,
      highWaterPercent: 75,
      maxReplacements,
    },
  });
  const paths = leaderLineagePaths(cwd, options.lineageId, 36);
  await mkdir(join(paths.lineageDirectory, "generations"), { recursive: true });
  const originalHandoffContent = "# Original G36 -> G37 handoff sentinel\n";
  await writeFile(paths.handoffPath, originalHandoffContent, "utf8");

  const raw = JSON.parse(await readFile(paths.lineagePath, "utf8")) as Record<string, unknown>;
  delete raw.generationSessions;
  raw.currentGeneration = 37;
  raw.replacementCount = 36;
  raw.leaderSessionId = options.g37SessionId;
  raw.successorSessionId = options.g37SessionId;
  raw.currentHandoffPath = paths.handoffPath;
  raw.budgetOverrides = [
    {
      at: "2026-12-12T07:28:12.589Z",
      generation: 34,
      source: "model",
      previousMaxReplacements: 34,
      newMaxReplacements: 36,
      unlimited: false,
      reason: "User authorized finite budget expansion for V2.6 kinematics verification.",
      userAuthorization: "User explicitly authorized extending leader generation budget.",
    },
  ];
  await writeFile(paths.lineagePath, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
  return { paths, originalHandoffContent };
}

describe("leader lineage rollback recovery & branch inheritance E2E", () => {
  it("recovers real generation and budget cap when resuming a superseded legacy pre-handoff session instead of falling back to G1/6", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-swarm-rollback-legacy-"));
    tempDirs.push(cwd);
    const lineageId = "leader-mxhidoqh-lf597tb5";
    const g36SessionId = "01a269e0-e6a9-73a0-9346-a7c4f958f4b3";
    const g37SessionId = "01a26a10-1ea6-73a0-9346-a7c846f66696";

    await seedLegacySupersededG37Lineage(cwd, { lineageId, g37SessionId, maxReplacements: 36 });

    const g36Harness = createRollbackHarness({
      cwd,
      sessionId: g36SessionId,
      branch: [
        {
          type: "custom_message",
          customType: "pi-agent-swarm:leader-handoff",
          content: "handoff from G35",
          details: { lineageId, generation: 35 },
        },
        {
          type: "custom",
          customType: "pi-agent-swarm:leader-activation",
          data: {
            version: 1,
            activated: true,
            trigger: "leader_handoff",
            reason: "Continued leadership from generation 35",
          },
        },
      ],
    });

    await g36Harness.controller.sessionStart({ reason: "resume" }, g36Harness.ctx);

    const rosterStatus = stripAnsi(g36Harness.statusMap.get("swarm-roster") ?? "");
    expect(rosterStatus).toContain("LEADER");
    expect(rosterStatus).toContain("G36/37");
    expect(rosterStatus).not.toContain("G1/6");

    const budget = await g36Harness.controller.leaderRuntime.getBudgetStatus(g36Harness.ctx);
    expect(budget.lineageId).toBe(lineageId);
    expect(budget.currentGeneration).toBe(36);
    expect(budget.replacementCount).toBe(35);
    expect(budget.maxGenerations).toBe(37);
    expect(budget.remainingReplacements).toBe(1);
    expect(budget.overridesCount).toBe(1);

    // Even though the superseded G37 lineage exhausted 36/36, G36 itself still has 1 remaining replacement (G36 -> G37').
    expect(await g36Harness.controller.leaderRuntime.canRecycleLeader(g36Harness.ctx)).toBe(true);
  });

  it("branches a child lineage on publish from a rolled-back session without mutating the original G37 lineage or its handoff artifact", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-swarm-rollback-branch-publish-"));
    tempDirs.push(cwd);
    const originalLineageId = "leader-orig-g37";
    const g36SessionId = "01a269e0-e6a9-73a0-9346-a7c4f958f4b3";
    const g37SessionId = "01a26a10-1ea6-73a0-9346-a7c846f66696";

    const { paths: originalPaths, originalHandoffContent } = await seedLegacySupersededG37Lineage(cwd, {
      lineageId: originalLineageId,
      g37SessionId,
      maxReplacements: 36,
    });
    const originalLineageBefore = await readFile(originalPaths.lineagePath, "utf8");

    const g36Harness = createRollbackHarness({
      cwd,
      sessionId: g36SessionId,
      branch: [
        {
          type: "custom_message",
          customType: "pi-agent-swarm:leader-handoff",
          content: "handoff from G35",
          details: { lineageId: originalLineageId, generation: 35 },
        },
        {
          type: "custom",
          customType: "pi-agent-swarm:leader-activation",
          data: {
            version: 1,
            activated: true,
            trigger: "leader_handoff",
            reason: "Continued leadership from generation 35",
          },
        },
      ],
    });
    await g36Harness.controller.sessionStart({ reason: "resume" }, g36Harness.ctx);

    const published = await g36Harness.controller.leaderRuntime.publish(VALID_HANDOFF, g36Harness.ctx);
    expect(published.lineageId).not.toBe(originalLineageId);
    expect(published.generation).toBe(36);
    expect(published.handoffPath).not.toBe(originalPaths.handoffPath);

    // The branched lineage inherits generation 36, replacementCount 35, cap 36, and parent audit trail.
    const branched = await readLeaderLineage(cwd, published.lineageId);
    expect(branched.parentLineageId).toBe(originalLineageId);
    expect(branched.branchedFromGeneration).toBe(36);
    expect(branched.branchedFromSessionId).toBe(g36SessionId);
    expect(branched.leaderSessionId).toBe(g36SessionId);
    expect(branched.currentGeneration).toBe(36);
    expect(branched.replacementCount).toBe(35);
    expect(branched.policy.maxReplacements).toBe(36);
    expect(branched.budgetOverrides).toHaveLength(1);
    expect(branched.state).toBe("replacing");

    // Original lineage JSON and original 0036-handoff.md remain byte-for-byte untouched.
    expect(await readFile(originalPaths.lineagePath, "utf8")).toBe(originalLineageBefore);
    expect(await readFile(originalPaths.handoffPath, "utf8")).toBe(originalHandoffContent);

    // Switching back to the original G37 session still resolves its untouched G37/37 lineage.
    const g37Harness = createRollbackHarness({ cwd, sessionId: g37SessionId });
    await g37Harness.controller.sessionStart({ reason: "resume" }, g37Harness.ctx);
    const g37Status = stripAnsi(g37Harness.statusMap.get("swarm-roster") ?? "");
    expect(g37Status).toContain("G37/37");
  });

  it("branches once on budget expansion from a rolled-back session and reuses that branch across subsequent reloads without duplicate forks", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-swarm-rollback-branch-budget-"));
    tempDirs.push(cwd);
    const originalLineageId = "leader-orig-budget";
    const g36SessionId = "01a269e0-budget-rollback";
    const g37SessionId = "01a26a10-budget-superseded";

    const { paths: originalPaths } = await seedLegacySupersededG37Lineage(cwd, {
      lineageId: originalLineageId,
      g37SessionId,
      maxReplacements: 36,
    });
    const originalLineageBefore = await readFile(originalPaths.lineagePath, "utf8");

    const branchEntries = [
      {
        type: "custom_message",
        customType: "pi-agent-swarm:leader-handoff",
        content: "handoff from G35",
        details: { lineageId: originalLineageId, generation: 35 },
      },
      {
        type: "custom",
        customType: "pi-agent-swarm:leader-activation",
        data: { version: 1, activated: true },
      },
    ];

    const h1 = createRollbackHarness({ cwd, sessionId: g36SessionId, branch: branchEntries });
    await h1.controller.sessionStart({ reason: "resume" }, h1.ctx);

    const expanded = await h1.controller.leaderRuntime.expandBudget(
      h1.ctx,
      { addGenerations: 3, reason: "User authorized +3 generations on rolled-back G36 branch." },
      "user_command",
    );
    expect(expanded.lineageId).not.toBe(originalLineageId);
    expect(expanded.currentGeneration).toBe(36);
    expect(expanded.maxGenerations).toBe(40);
    expect(expanded.overridesCount).toBe(2);
    expect(stripAnsi(h1.statusMap.get("swarm-roster") ?? "")).toContain("G36/40");

    // Original lineage stays untouched.
    expect(await readFile(originalPaths.lineagePath, "utf8")).toBe(originalLineageBefore);

    // Reloading/resuming the same G36 session binds directly to its active branch lineage and never forks a duplicate.
    const h2 = createRollbackHarness({ cwd, sessionId: g36SessionId, branch: branchEntries });
    await h2.controller.sessionStart({ reason: "resume" }, h2.ctx);
    expect(stripAnsi(h2.statusMap.get("swarm-roster") ?? "")).toContain("G36/40");

    const budgetAfterReload = await h2.controller.leaderRuntime.getBudgetStatus(h2.ctx);
    expect(budgetAfterReload.lineageId).toBe(expanded.lineageId);
    expect(budgetAfterReload.currentGeneration).toBe(36);
    expect(budgetAfterReload.maxGenerations).toBe(40);

    const published = await h2.controller.leaderRuntime.publish(VALID_HANDOFF, h2.ctx);
    expect(published.lineageId).toBe(expanded.lineageId);
  });

  it("persists generationSessions during handoff transitions so even G1 rollbacks preserve lineage budget and branch cleanly", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-swarm-rollback-g1-"));
    tempDirs.push(cwd);
    const lineageId = "leader-g1-history";
    const g1SessionId = "session-g1-root";
    const g2SessionId = "session-g2-child";

    await initializeLeaderLineage({
      projectRoot: cwd,
      lineageId,
      leaderSessionId: g1SessionId,
      originalObjective: VALID_HANDOFF.originalObjective,
      policy: {
        softContextPercent: 50,
        softContextTokens: 120_000,
        highWaterPercent: 75,
        maxReplacements: 11,
      },
    });
    await transitionLeaderLineage(cwd, lineageId, "handoff_pending", {
      expectedGeneration: 1,
      patch: { leaderSessionId: g1SessionId },
    });
    await publishLeaderHandoff({
      projectRoot: cwd,
      lineageId,
      generation: 1,
      content: VALID_HANDOFF,
    });
    await transitionLeaderLineage(cwd, lineageId, "replacing", { expectedGeneration: 1 });
    const g2Lineage = await transitionLeaderLineage(cwd, lineageId, "active", {
      expectedGeneration: 1,
      patch: { leaderSessionId: g2SessionId, successorSessionId: g2SessionId },
    });

    expect(g2Lineage.currentGeneration).toBe(2);
    expect(g2Lineage.generationSessions).toEqual([
      { generation: 1, sessionId: g1SessionId },
      { generation: 2, sessionId: g2SessionId },
    ]);

    // Roll back to G1 (which has NO pi-agent-swarm:leader-handoff entry in its own branch).
    const g1Harness = createRollbackHarness({
      cwd,
      sessionId: g1SessionId,
      maxReplacements: 5,
      branch: [
        { type: "custom", customType: "pi-agent-swarm:leader-activation", data: { version: 1, activated: true } },
      ],
    });
    await g1Harness.controller.sessionStart({ reason: "resume" }, g1Harness.ctx);

    // G1 recovers its real cap (12 from the lineage, not default 6).
    expect(stripAnsi(g1Harness.statusMap.get("swarm-roster") ?? "")).toContain("G1/12");
    const status = await g1Harness.controller.leaderRuntime.getBudgetStatus(g1Harness.ctx);
    expect(status.currentGeneration).toBe(1);
    expect(status.maxGenerations).toBe(12);
    expect(status.lineageId).toBe(lineageId);

    // Publishing from rolled-back G1 forks a new lineage at G1 inheriting cap 12 without mutating G2.
    const published = await g1Harness.controller.leaderRuntime.publish(VALID_HANDOFF, g1Harness.ctx);
    expect(published.lineageId).not.toBe(lineageId);
    expect(published.generation).toBe(1);
    const branched = await readLeaderLineage(cwd, published.lineageId);
    expect(branched.parentLineageId).toBe(lineageId);
    expect(branched.branchedFromGeneration).toBe(1);
    expect(branched.policy.maxReplacements).toBe(11);
    const untouchedG2 = await readLeaderLineage(cwd, lineageId);
    expect(untouchedG2.leaderSessionId).toBe(g2SessionId);
    expect(untouchedG2.currentGeneration).toBe(2);
  });

  it("handles missing/deleted ancestor lineage files, path-traversal handoff details, and invalid lineage metadata safely", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-swarm-rollback-edge-"));
    tempDirs.push(cwd);

    // 1. Missing ancestor lineage on disk: still recovers G36 from session handoff entry without falling back to G1/6
    //    and refuses unexpanded publish (cap floors at replacementCount = 35 -> G36/36, never silently grants extra budget).
    const orphanHarness = createRollbackHarness({
      cwd,
      sessionId: "orphan-g36-session",
      maxReplacements: 5,
      branch: [
        {
          type: "custom_message",
          customType: "pi-agent-swarm:leader-handoff",
          content: "handoff from G35",
          details: { lineageId: "leader-deleted-on-disk", generation: 35 },
        },
        { type: "custom", customType: "pi-agent-swarm:leader-activation", data: { version: 1, activated: true } },
      ],
    });
    await orphanHarness.controller.sessionStart({ reason: "resume" }, orphanHarness.ctx);
    const orphanStatus = stripAnsi(orphanHarness.statusMap.get("swarm-roster") ?? "");
    expect(orphanStatus).toContain("G36/36");
    expect(orphanStatus).not.toContain("G1/6");
    expect(await orphanHarness.controller.leaderRuntime.canRecycleLeader(orphanHarness.ctx)).toBe(false);
    await expect(orphanHarness.controller.leaderRuntime.publish(VALID_HANDOFF, orphanHarness.ctx)).rejects.toThrow(
      /budget is exhausted/i,
    );

    // Expanding budget on the orphaned G36 creates a valid branched lineage at G36/39.
    const expanded = await orphanHarness.controller.leaderRuntime.expandBudget(
      orphanHarness.ctx,
      { addGenerations: 3, reason: "User authorized +3 generations after ancestor lineage cleanup." },
      "user_command",
    );
    expect(expanded.currentGeneration).toBe(36);
    expect(expanded.maxGenerations).toBe(39);

    // 2. Malicious path-traversal lineageId in session branch MUST be ignored safely.
    const traversalHarness = createRollbackHarness({
      cwd,
      sessionId: "traversal-session",
      maxReplacements: 5,
      branch: [
        {
          type: "custom_message",
          customType: "pi-agent-swarm:leader-handoff",
          content: "forged",
          details: { lineageId: "../../etc/passwd", generation: 35 },
        },
        { type: "custom", customType: "pi-agent-swarm:leader-activation", data: { version: 1, activated: true } },
      ],
    });
    await traversalHarness.controller.sessionStart({ reason: "resume" }, traversalHarness.ctx);
    const traversalBudget = await traversalHarness.controller.leaderRuntime.getBudgetStatus(traversalHarness.ctx);
    expect(traversalBudget.currentGeneration).toBe(1);
    expect(traversalBudget.lineageId).toBeUndefined();

    // 3. Invalid generationSessions / parentLineageId / branchedFromGeneration in lineage.json MUST be rejected.
    const badLineageDir = join(cwd, LEADER_LINEAGES_DIRECTORY, "leader-bad-schema");
    await mkdir(badLineageDir, { recursive: true });
    await writeFile(
      join(badLineageDir, "lineage.json"),
      JSON.stringify({
        schemaVersion: 1,
        lineageId: "leader-bad-schema",
        projectRoot: cwd,
        leaderSessionId: "bad-session",
        originalObjective: "test",
        policy: { softContextPercent: 50, softContextTokens: 100000, highWaterPercent: 75, maxReplacements: 5 },
        currentGeneration: 2,
        replacementCount: 1,
        state: "active",
        parentLineageId: "../escape",
        updatedAt: new Date().toISOString(),
      }),
      "utf8",
    );
    await expect(readLeaderLineage(cwd, "leader-bad-schema")).rejects.toThrow(/parentLineageId/i);

    await writeFile(
      join(badLineageDir, "lineage.json"),
      JSON.stringify({
        schemaVersion: 1,
        lineageId: "leader-bad-schema",
        projectRoot: cwd,
        leaderSessionId: "bad-session",
        originalObjective: "test",
        policy: { softContextPercent: 50, softContextTokens: 100000, highWaterPercent: 75, maxReplacements: 5 },
        currentGeneration: 2,
        replacementCount: 1,
        state: "active",
        branchedFromGeneration: 5,
        updatedAt: new Date().toISOString(),
      }),
      "utf8",
    );
    await expect(readLeaderLineage(cwd, "leader-bad-schema")).rejects.toThrow(/branchedFromGeneration/i);
  });
});
