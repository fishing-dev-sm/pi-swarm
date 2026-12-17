import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  BeforeAgentStartEvent,
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EXTERNAL_RUNTIME_EVENT, type ExternalRuntimeEventPayload } from "../src/external-runtime.js";
import {
  evaluateLeaderRecyclingGate,
  initializeLeaderLineage,
  leaderLineagePaths,
  readLeaderLineage,
} from "../src/leader-recycling.js";
import { FORBIDDEN_LEDGER_KEYS, ledgerFilePathForDate } from "../src/ledger.js";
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

function stripAnsi(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI SGR sequences in assertions
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

const MOCK_CLOCK_MS = Date.parse("2026-12-06T06:30:00.000Z");

const VALID_HANDOFF = {
  originalObjective: "Continue the CVS2 decomp milestone cleanly across generations.",
  currentState: "G6 reached a clean boundary after verifying live artifacts.",
  completedWork: "Completed live Tier-0 merge and independent verification.",
  remainingWork: "Run final reviewer check and boot game input milestone.",
  modifiedFiles: "docs/HANDOFF.md",
  verification: "All prior checks passed.",
  decisions: "Keep shared KIT optimization clean and reentrant.",
  blocker: "None",
  nextAction: "Verify r16b-live-green delivery and dispatch independent reviewer.",
  artifacts: [] as string[],
};

function createLeaderHarness(options: {
  cwd: string;
  sessionId?: string;
  maxReplacements?: number | null;
  enabled?: boolean;
  mode?: "ask" | "auto";
  externalLead?: boolean;
}) {
  const bus = createEventBus();
  const branch: Record<string, unknown>[] = [
    { type: "custom", customType: "pi-agent-swarm:leader-activation", data: { version: 1, activated: true } },
  ];
  const sentMessages: Array<{ message: { customType: string; content: string }; opts: unknown }> = [];
  const statusMap = new Map<string, string | undefined>();
  const notifications: Array<{ message: string; level: string }> = [];
  const emittedExternal: ExternalRuntimeEventPayload[] = [];
  bus.on(EXTERNAL_RUNTIME_EVENT, (raw) => emittedExternal.push(raw as ExternalRuntimeEventPayload));

  const sessionId = options.sessionId ?? "lead-g6-session";
  let sessionName = "MAN-R10";
  let activeTools = ["session_spawn", "session_bus", "leader_handoff"];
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
    getThinkingLevel: () => "high",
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
    getContextUsage: () => ({ tokens: 95_000, contextWindow: 131_072, percent: 72.5 }),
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
    endpointId: `ep-${sessionId}`,
    sessionId,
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
    send: vi.fn(async () => ({ accepted: true, duplicate: false, sessionId, messageId: "ack-1" })),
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
      enabled: options.enabled ?? true,
      mode: options.mode ?? "auto",
      softContextPercent: 50,
      softContextTokens: 100_000,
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
    now: () => MOCK_CLOCK_MS,
    randomId: (prefix) => `${prefix}_${++idSeq}`,
    sleep: async () => undefined,
    launchTimeoutMs: 5_000,
    environment: {},
    terminalColumns: () => 120,
    runtimeBaseDirectory: join(options.cwd, ".runtime-base"),
  };

  const controller = new SwarmController(pi, deps, settings);
  return { controller, ctx, pi, settings, statusMap, notifications, sentMessages, emittedExternal, bus, sessionId };
}

async function seedExhaustedG6Lineage(cwd: string, sessionId: string, maxReplacements = 5): Promise<string> {
  const lineageId = "leader-g6-exhausted";
  await initializeLeaderLineage({
    projectRoot: cwd,
    lineageId,
    leaderSessionId: sessionId,
    originalObjective: "Continue the CVS2 decomp milestone cleanly across generations.",
    policy: {
      softContextPercent: 50,
      softContextTokens: 120_000,
      highWaterPercent: 75,
      maxReplacements,
    },
  });
  const paths = leaderLineagePaths(cwd, lineageId, 1);
  const raw = JSON.parse(await readFile(paths.lineagePath, "utf8")) as Record<string, unknown>;
  raw.currentGeneration = maxReplacements + 1;
  raw.replacementCount = maxReplacements;
  await writeFile(paths.lineagePath, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
  return lineageId;
}

describe("leader runtime budget override & expansion E2E", () => {
  it("rejects all invalid, unauthorized-unlimited, shrinking, secret-bearing, or non-lead budget overrides", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-swarm-budget-fail-"));
    tempDirs.push(cwd);
    const harness = createLeaderHarness({ cwd, maxReplacements: 5 });
    const lineageId = await seedExhaustedG6Lineage(cwd, harness.sessionId, 5);
    await harness.controller.sessionStart({ reason: "startup" }, harness.ctx);

    // 1. Model requesting unlimited WITHOUT explicit user unlimited authorization MUST fail
    await expect(
      harness.controller.manageLeaderBudget(harness.ctx, {
        budgetAction: "expand",
        unlimited: true,
        reason: "Need more rounds to finish remaining verification and review tasks.",
      }),
    ).rejects.toThrow(/unlimited/i);

    await expect(
      harness.controller.manageLeaderBudget(harness.ctx, {
        budgetAction: "expand",
        unlimited: true,
        userAuthorizedUnlimited: true,
        reason: "Missing explicit userAuthorization quote.",
      }),
    ).rejects.toThrow(/userAuthorization/i);

    // 2. Missing or trivial reason MUST fail
    await expect(
      harness.controller.manageLeaderBudget(harness.ctx, {
        budgetAction: "expand",
        addGenerations: 3,
        reason: "more",
      }),
    ).rejects.toThrow(/reason/i);

    // 3. Secret material (invite / swarm secret) in reason MUST fail
    await expect(
      harness.controller.manageLeaderBudget(harness.ctx, {
        budgetAction: "expand",
        addGenerations: 2,
        reason: "User approved expansion with piagentswarm:v1:eyJ2IjoxfQ bearer token",
      }),
    ).rejects.toThrow(/secret/i);

    // 4. Shrinking or non-expanding cap (6 -> 6 or 6 -> 4) MUST fail
    await expect(
      harness.controller.manageLeaderBudget(harness.ctx, {
        budgetAction: "expand",
        maxGenerations: 6,
        reason: "Attempting to set cap equal to current 6 generations must be rejected.",
      }),
    ).rejects.toThrow(/greater than/i);

    await expect(
      harness.controller.manageLeaderBudget(harness.ctx, {
        budgetAction: "expand",
        addGenerations: 0,
        reason: "Zero increment must be rejected as invalid expansion.",
      }),
    ).rejects.toThrow(/positive integer/i);

    // 5. Conflicting selectors (unlimited + maxGenerations) MUST fail
    await expect(
      harness.controller.manageLeaderBudget(harness.ctx, {
        budgetAction: "expand",
        unlimited: true,
        maxGenerations: 10,
        userAuthorizedUnlimited: true,
        userAuthorization: "User explicitly authorized unlimited iterations.",
        reason: "Conflicting parameters must be rejected cleanly.",
      }),
    ).rejects.toThrow(/exactly one/i);

    // 6. Exceeding finite ceiling (> 100 replacements => > 101 generations) MUST fail
    await expect(
      harness.controller.manageLeaderBudget(harness.ctx, {
        budgetAction: "expand",
        maxGenerations: 150,
        reason: "Requesting above the finite ceiling should require bounded estimate.",
      }),
    ).rejects.toThrow(/100/);

    // Verify lineage remained untouched after all rejected attempts
    const lineage = await readLeaderLineage(cwd, lineageId);
    expect(lineage.policy.maxReplacements).toBe(5);
    expect(lineage.budgetOverrides).toBeUndefined();

    // 7. Disabled leaderRecycling MUST reject expansion
    const disabledHarness = createLeaderHarness({ cwd, sessionId: "lead-disabled", enabled: false });
    await disabledHarness.controller.sessionStart({ reason: "startup" }, disabledHarness.ctx);
    await expect(
      disabledHarness.controller.manageLeaderBudget(disabledHarness.ctx, {
        budgetAction: "expand",
        addGenerations: 2,
        reason: "Expansion should fail when leader recycling is disabled.",
      }),
    ).rejects.toThrow(/disabled/i);

    await harness.controller.sessionShutdown({ reason: "quit" }, harness.ctx);
    await disabledHarness.controller.sessionShutdown({ reason: "quit" }, disabledHarness.ctx);
  });

  it("E2E-1: expands exhausted G6/6 in-place to a justified finite cap, refreshes footer, writes audit + ledger, and unblocks handoff", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-swarm-budget-finite-"));
    tempDirs.push(cwd);
    const harness = createLeaderHarness({ cwd, maxReplacements: 5 });
    const lineageId = await seedExhaustedG6Lineage(cwd, harness.sessionId, 5);
    await harness.controller.sessionStart({ reason: "startup" }, harness.ctx);

    // Confirm initially exhausted (G6/6)
    expect(stripAnsi(harness.statusMap.get("swarm-roster") ?? "")).toContain("G6/6");
    expect(await harness.controller.leaderRuntime.canRecycleLeader(harness.ctx)).toBe(false);
    await expect(harness.controller.publishLeaderHandoff(harness.ctx, VALID_HANDOFF)).rejects.toThrow(
      /budget is exhausted/i,
    );

    // Model expands in-place with concrete finite estimate + rationale
    const result = await harness.controller.manageLeaderBudget(harness.ctx, {
      budgetAction: "expand",
      maxGenerations: 10,
      reason: "用户授权扩容且未指定具体数字；剩余 R16b 验收、独立跨模型审查与窗口启动三阶段预计还需 4 轮换代。",
    });
    expect(result.currentGeneration).toBe(6);
    expect(result.maxGenerations).toBe(10);
    expect(result.remainingReplacements).toBe(4);

    // Footer immediately refreshes from G6/6 -> G6/10
    expect(stripAnsi(harness.statusMap.get("swarm-roster") ?? "")).toContain("G6/10");
    // Global settings remain unchanged (lineage-scoped override only)
    expect(harness.settings.get().settings.leaderRecycling.maxReplacements).toBe(5);
    // Recycling gate is unlocked immediately
    expect(await harness.controller.leaderRuntime.canRecycleLeader(harness.ctx)).toBe(true);

    // Persisted lineage has updated policy & audit record
    const lineage = await readLeaderLineage(cwd, lineageId);
    expect(lineage.policy.maxReplacements).toBe(9);
    expect(lineage.budgetOverrides).toHaveLength(1);
    expect(lineage.budgetOverrides?.[0]).toMatchObject({
      generation: 6,
      source: "model",
      previousMaxReplacements: 5,
      newMaxReplacements: 9,
      unlimited: false,
    });

    // Ledger records expansion without forbidden keys
    await harness.controller.flushLedger();
    const ledgerPath = ledgerFilePathForDate(cwd, new Date(MOCK_CLOCK_MS));
    const ledgerLines = (await readFile(ledgerPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const budgetEvent = ledgerLines.find((entry) => entry.event === "leader_budget_expanded");
    expect(budgetEvent).toBeDefined();
    expect(budgetEvent?.previous_max_replacements).toBe(5);
    expect(budgetEvent?.new_max_replacements).toBe(9);
    expect(budgetEvent?.unlimited).toBe(false);
    for (const forbidden of FORBIDDEN_LEDGER_KEYS) {
      expect(budgetEvent).not.toHaveProperty(forbidden);
    }

    // Subsequent handoff succeeds cleanly without hitting the stale policy check bug
    const published = await harness.controller.publishLeaderHandoff(harness.ctx, VALID_HANDOFF);
    expect(published.generation).toBe(6);
    expect(published.lineageId).toBe(lineageId);

    await harness.controller.sessionShutdown({ reason: "quit" }, harness.ctx);
  });

  it("E2E-2: expands G6/6 to unlimited (G6/∞) with explicit user authorization and survives reload", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-swarm-budget-unlimited-"));
    tempDirs.push(cwd);
    const harness = createLeaderHarness({ cwd, maxReplacements: 5 });
    const lineageId = await seedExhaustedG6Lineage(cwd, harness.sessionId, 5);
    await harness.controller.sessionStart({ reason: "startup" }, harness.ctx);

    const expanded = await harness.controller.manageLeaderBudget(harness.ctx, {
      budgetAction: "expand",
      unlimited: true,
      userAuthorizedUnlimited: true,
      userAuthorization: "用户原话：对于本项目的swarm leader迭代轮次，目前是6/6 我授权你进行无限大的轮次迭代",
      reason: "用户已明确书面授权本项目 Leader 无限次换代，解除 6/6 硬锁以持续保持清爽上下文。",
    });
    expect(expanded.maxGenerations).toBeNull();
    expect(expanded.remainingReplacements).toBeNull();
    expect(stripAnsi(harness.statusMap.get("swarm-roster") ?? "")).toContain("G6/∞");
    expect(await harness.controller.leaderRuntime.canRecycleLeader(harness.ctx)).toBe(true);

    // Gate evaluation with unlimited policy must NOT silence with replacement_budget_exhausted
    const gate = evaluateLeaderRecyclingGate(
      {
        status: "known",
        completedTurns: 10,
        contextTokens: 90_000,
        contextWindow: 128_000,
        percent: 70.3,
        oldToolOutputTokens: 0,
        toolResultCountOver2KB: 0,
        compactionCount: 0,
        replacementCount: 5,
      },
      { maxReplacements: null },
    );
    expect(gate.armed).toBe(true);
    expect(gate.reason).not.toContain("replacement_budget_exhausted");

    await harness.controller.sessionShutdown({ reason: "quit" }, harness.ctx);

    // Simulate /reload on the same leader session with global config still at maxReplacements=5
    const reloaded = createLeaderHarness({ cwd, sessionId: harness.sessionId, maxReplacements: 5 });
    await reloaded.controller.sessionStart({ reason: "reload" }, reloaded.ctx);
    expect(stripAnsi(reloaded.statusMap.get("swarm-roster") ?? "")).toContain("G6/∞");
    expect(await reloaded.controller.leaderRuntime.canRecycleLeader(reloaded.ctx)).toBe(true);

    const persisted = await readLeaderLineage(cwd, lineageId);
    expect(persisted.policy.maxReplacements).toBeNull();
    await reloaded.controller.sessionShutdown({ reason: "quit" }, reloaded.ctx);
  });

  it("E2E-3: allows one-step handoff with budgetOverride from exhausted G6/6", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-swarm-budget-onestep-"));
    tempDirs.push(cwd);
    const harness = createLeaderHarness({ cwd, maxReplacements: 5 });
    const lineageId = await seedExhaustedG6Lineage(cwd, harness.sessionId, 5);
    await harness.controller.sessionStart({ reason: "startup" }, harness.ctx);

    const published = await harness.controller.publishLeaderHandoff(harness.ctx, VALID_HANDOFF, undefined, {
      addGenerations: 3,
      reason: "用户授权扩容继续推进，估算还需 3 轮换代完成最终收官与评审。",
    });
    expect(published.generation).toBe(6);

    const lineage = await readLeaderLineage(cwd, lineageId);
    expect(lineage.policy.maxReplacements).toBe(8);
    expect(lineage.state).toBe("replacing");
    expect(lineage.budgetOverrides).toHaveLength(1);
    expect(lineage.budgetOverrides?.[0]?.newMaxReplacements).toBe(8);

    await harness.controller.sessionShutdown({ reason: "quit" }, harness.ctx);
  });

  it("E2E-4: supports /swarm handoff --override, --override +N, and --override unlimited as user command", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-swarm-budget-cmd-"));
    tempDirs.push(cwd);
    const harness = createLeaderHarness({ cwd, maxReplacements: 5 });
    const lineageId = await seedExhaustedG6Lineage(cwd, harness.sessionId, 5);
    await harness.controller.sessionStart({ reason: "startup" }, harness.ctx);

    // Default --override expands by +1 (G6/6 -> G6/7) and prompts handoff
    await harness.controller.leaderRuntime.handoffCommand(
      " --override",
      harness.ctx as unknown as ExtensionCommandContext,
    );
    let lineage = await readLeaderLineage(cwd, lineageId);
    expect(lineage.policy.maxReplacements).toBe(6);
    expect(lineage.budgetOverrides?.[0]?.source).toBe("user_command");
    expect(stripAnsi(harness.statusMap.get("swarm-roster") ?? "")).toContain("G6/7");
    expect(harness.sentMessages.length).toBeGreaterThan(0);

    // --override unlimited expands to G6/∞ directly for user
    await harness.controller.leaderRuntime.handoffCommand(
      " --override unlimited",
      harness.ctx as unknown as ExtensionCommandContext,
    );
    lineage = await readLeaderLineage(cwd, lineageId);
    expect(lineage.policy.maxReplacements).toBeNull();
    expect(lineage.budgetOverrides).toHaveLength(2);
    expect(stripAnsi(harness.statusMap.get("swarm-roster") ?? "")).toContain("G6/∞");

    await harness.controller.sessionShutdown({ reason: "quit" }, harness.ctx);
  });

  it("E2E-5: raising global maxReplacements in settings unblocks an existing exhausted lineage without failing in transitionLeaderLineage", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-swarm-budget-settings-bump-"));
    tempDirs.push(cwd);
    // Lineage was persisted when maxReplacements was 5 (G6/6), then user raised global settings to 10
    const harness = createLeaderHarness({ cwd, maxReplacements: 10 });
    const lineageId = await seedExhaustedG6Lineage(cwd, harness.sessionId, 5);
    await harness.controller.sessionStart({ reason: "startup" }, harness.ctx);

    expect(await harness.controller.leaderRuntime.canRecycleLeader(harness.ctx)).toBe(true);
    const published = await harness.controller.publishLeaderHandoff(harness.ctx, VALID_HANDOFF);
    expect(published.generation).toBe(6);

    const lineage = await readLeaderLineage(cwd, lineageId);
    expect(lineage.policy.maxReplacements).toBe(10);
    expect(lineage.state).toBe("replacing");

    await harness.controller.sessionShutdown({ reason: "quit" }, harness.ctx);
  });

  it("E2E-6: auto mode at exhausted G6/6 high-water notifies user and prompts leader to request budget expansion once without tripping autoFailures", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-swarm-budget-exhausted-auto-"));
    tempDirs.push(cwd);
    const harness = createLeaderHarness({ cwd, maxReplacements: 5, mode: "auto" });
    // High-water context usage (>= 75%) bypasses cooldown and demands leader rotation
    harness.ctx.getContextUsage = () => ({ tokens: 105_000, contextWindow: 131_072, percent: 80.1 });
    const lineageId = await seedExhaustedG6Lineage(cwd, harness.sessionId, 5);
    await harness.controller.sessionStart({ reason: "startup" }, harness.ctx);

    await harness.controller.leaderRuntime.agentSettled(harness.ctx, false);
    await new Promise((resolve) => setTimeout(resolve, 20));

    // 1. UI warning tells the user the cap is reached and how to override
    expect(
      harness.notifications.some(
        (n) => n.level === "warning" && /G6\/6/.test(n.message) && /\/swarm handoff --override/.test(n.message),
      ),
    ).toBe(true);

    // 2. Leader receives an escalation prompt instructing it to ask the user for authorization (never auto-expand)
    expect(harness.sentMessages).toHaveLength(1);
    const prompt = harness.sentMessages[0]?.message.content ?? "";
    expect(prompt).toMatch(/G6\/6/);
    expect(prompt).toMatch(/session_bus.*leader_budget|leader_budget/s);
    expect(prompt).toMatch(/leader_handoff/);
    expect(prompt).toMatch(/user authorization|ask the user/i);

    // 3. Subsequent settled turn (leader answered user instead of calling leader_handoff) must NOT increment autoFailures or duplicate notice
    const noticeCountBefore = harness.notifications.length;
    await harness.controller.leaderRuntime.agentSettled(harness.ctx, false);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(harness.sentMessages).toHaveLength(1);
    expect(harness.notifications).toHaveLength(noticeCountBefore);
    const afterFirst = await readLeaderLineage(cwd, lineageId);
    expect(afterFirst.autoFailures ?? 0).toBe(0);
    expect(afterFirst.autoCircuitOpen).toBe(false);

    // 4. After user authorizes expansion (G6/6 -> G6/7), normal recycling resumes and budget exhaustion state clears
    await harness.controller.manageLeaderBudget(harness.ctx, {
      budgetAction: "expand",
      addGenerations: 1,
      reason: "User approved +1 generation so the leader can rotate cleanly.",
    });
    expect(await harness.controller.leaderRuntime.canRecycleLeader(harness.ctx)).toBe(true);

    await harness.controller.sessionShutdown({ reason: "quit" }, harness.ctx);
  });

  it("E2E-7: auto mode at exhausted G6/6 post-timeout notifies external direct leader (agy) with swarm_bus/swarm_leader_handoff", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-swarm-budget-exhausted-timeout-"));
    tempDirs.push(cwd);
    const harness = createLeaderHarness({ cwd, maxReplacements: 5, mode: "auto" });
    // Low context pressure, so only post-timeout handoff pending triggers the check
    harness.ctx.getContextUsage = () => ({ tokens: 20_000, contextWindow: 1_048_576, percent: 1.9 });
    const lineageId = await seedExhaustedG6Lineage(cwd, harness.sessionId, 5);
    await harness.controller.sessionStart({ reason: "startup" }, harness.ctx);

    // Simulate active external direct runtime (agy) + pending post-timeout handoff
    harness.bus.emit(EXTERNAL_RUNTIME_EVENT, {
      type: "direct_state",
      runtimeId: "agy",
      sessionId: harness.sessionId,
      active: true,
      model: "gemini-4-neon-high",
      busy: false,
      pendingCount: 0,
    });
    harness.bus.emit(EXTERNAL_RUNTIME_EVENT, {
      type: "context_usage",
      runtimeId: "agy",
      sessionId: harness.sessionId,
      usedTokens: 25_000,
      contextWindow: 1_048_576,
      completedTurns: 2,
      compactionCount: 0,
    });
    (harness.controller as unknown as { postTimeoutHandoffRequired: boolean }).postTimeoutHandoffRequired = true;

    await harness.controller.leaderRuntime.agentSettled(harness.ctx, false);
    await new Promise((resolve) => setTimeout(resolve, 20));

    const directPrompt = harness.emittedExternal.find(
      (evt) => evt.type === "direct_deliver" && evt.source === "leader_advisory",
    );
    expect(directPrompt).toBeDefined();
    if (directPrompt?.type === "direct_deliver") {
      expect(directPrompt.prompt).toMatch(/G6\/6/);
      expect(directPrompt.prompt).toMatch(/mission countdown expired/i);
      expect(directPrompt.prompt).toMatch(/swarm_bus/);
      expect(directPrompt.prompt).toMatch(/swarm_leader_handoff/);
    }
    expect(
      harness.notifications.some(
        (n) => n.level === "warning" && /G6\/6/.test(n.message) && /\/swarm handoff --override/.test(n.message),
      ),
    ).toBe(true);

    // Idempotent on repeat settled turn and does not trip autoFailures
    await harness.controller.leaderRuntime.agentSettled(harness.ctx, false);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const directPrompts = harness.emittedExternal.filter(
      (evt) => evt.type === "direct_deliver" && evt.source === "leader_advisory",
    );
    expect(directPrompts).toHaveLength(1);
    const persisted = await readLeaderLineage(cwd, lineageId);
    expect(persisted.autoFailures ?? 0).toBe(0);

    await harness.controller.sessionShutdown({ reason: "quit" }, harness.ctx);
  });

  it("E2E-8: ask mode at exhausted G6/6 emits one-shot tail advisory under high-water pressure and stays silent when below thresholds", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-swarm-budget-exhausted-ask-"));
    tempDirs.push(cwd);
    const harness = createLeaderHarness({ cwd, maxReplacements: 5, mode: "ask" });
    await seedExhaustedG6Lineage(cwd, harness.sessionId, 5);
    await harness.controller.sessionStart({ reason: "startup" }, harness.ctx);

    // Below threshold: must NOT emit spurious budget-exhausted advisory
    harness.ctx.getContextUsage = () => ({ tokens: 12_000, contextWindow: 131_072, percent: 9.1 });
    const silent = await harness.controller.leaderRuntime.beforeAgentStart(
      { type: "before_agent_start", prompt: "continue", systemPrompt: "" } as BeforeAgentStartEvent,
      harness.ctx,
    );
    expect(silent).toBeUndefined();
    expect(harness.notifications.some((n) => /G6\/6/.test(n.message))).toBe(false);

    // High-water pressure: emits one-shot tail advisory + UI warning
    harness.ctx.getContextUsage = () => ({ tokens: 105_000, contextWindow: 131_072, percent: 80.1 });
    const first = await harness.controller.leaderRuntime.beforeAgentStart(
      { type: "before_agent_start", prompt: "continue", systemPrompt: "" } as BeforeAgentStartEvent,
      harness.ctx,
    );
    expect(first?.message?.content).toMatch(/G6\/6/);
    expect(first?.message?.content).toMatch(/leader_budget/);
    expect(harness.notifications.some((n) => n.level === "warning" && /G6\/6/.test(n.message))).toBe(true);

    // Repeat call in same generation/cap is idempotent (no spam)
    const second = await harness.controller.leaderRuntime.beforeAgentStart(
      { type: "before_agent_start", prompt: "next", systemPrompt: "" } as BeforeAgentStartEvent,
      harness.ctx,
    );
    expect(second).toBeUndefined();

    await harness.controller.sessionShutdown({ reason: "quit" }, harness.ctx);
  });
});
