import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import {
  HANDOFF_SECTION_TITLES,
  publishWorkerHandoff,
  readWorkerLineage,
  updateWorkerLineage,
  type WorkerHandoffContent,
  workerLineagePaths,
} from "../src/context-recycling.js";
import {
  LEADER_HANDOFF_BRIDGE_APPLY_TTL_MS,
  LEADER_HANDOFF_BRIDGE_FALLBACK_TTL_MS,
  LEADER_HANDOFF_BRIDGE_TTL_MS,
  leaderHandoffBridge,
} from "../src/leader-handoff-bridge.js";
import {
  analyzeSessionBranch,
  buildLeaderHandoffAdvisory,
  type DEFAULT_LEADER_RECYCLING_POLICY,
  evaluateLeaderRecyclingGate,
  findLeaderLineage,
  initializeLeaderLineage,
  type LeaderRecyclingSnapshot,
  type LeaderSessionAnalysis,
  leaderLineagePaths,
  publishLeaderHandoff,
  readLeaderLineage,
  renderLeaderHandoff,
  shouldAnalyzeLeaderBranch,
  transitionLeaderLineage,
  updateLeaderLineage,
  verifyLeaderHandoffReadable,
} from "../src/leader-recycling.js";

const readyCooldown = { turnsSinceReplacement: 5, tokensSinceReplacement: 20_000 };
const handoff: WorkerHandoffContent = {
  originalObjective: "Continue the leader objective without changing scope",
  currentState: "The current generation reached a stable boundary",
  completedWork: "Read the project conventions and isolated the next change",
  remainingWork: "Implement and verify the remaining scoped change",
  modifiedFiles: "/project/src/example.ts; Git worktree otherwise unchanged",
  verification: "Focused tests pass; final verification remains",
  decisions: "Reuse the existing storage primitives to avoid divergent behavior",
  blocker: "None",
  nextAction: "Read /project/src/example.ts and implement the remaining change",
  artifacts: [],
};

function analysis(overrides: Partial<LeaderSessionAnalysis> = {}): LeaderSessionAnalysis {
  return {
    status: "known",
    completedTurns: 0,
    contextTokens: 1_000,
    contextWindow: 128_000,
    percent: (1_000 / 128_000) * 100,
    oldToolOutputTokens: 0,
    toolResultCountOver2KB: 0,
    compactionCount: 0,
    ...overrides,
  };
}

function snapshot(overrides: Partial<LeaderRecyclingSnapshot> = {}): LeaderRecyclingSnapshot {
  return { ...analysis(), replacementCount: 0, ...overrides };
}

function completedTurn(toolText = "ok") {
  return [
    { type: "message", message: { role: "user", content: "continue", timestamp: 1 } },
    {
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "call", name: "read", arguments: {} }],
        stopReason: "toolUse",
        timestamp: 2,
      },
    },
    {
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "call",
        toolName: "read",
        content: [{ type: "text", text: toolText }],
        isError: false,
        timestamp: 3,
      },
    },
    {
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop", timestamp: 4 },
    },
  ];
}

const gateCases: Array<{
  name: string;
  value: LeaderRecyclingSnapshot;
  policy?: Partial<typeof DEFAULT_LEADER_RECYCLING_POLICY>;
  cooldown?: { turnsSinceReplacement: number; tokensSinceReplacement: number | null };
  armed: boolean;
  priority?: "normal" | "high";
  reasons?: string[];
}> = [
  {
    name: "128K window uses the soft percent threshold",
    value: snapshot({ contextTokens: 64_000, percent: 50 }),
    armed: true,
    reasons: ["soft_context_percent"],
  },
  {
    name: "128K window caps the soft token threshold at sixty percent of the window",
    value: snapshot({ contextTokens: 76_800, percent: 60 }),
    policy: { softContextPercent: 100 },
    armed: true,
    reasons: ["soft_context_tokens"],
  },
  {
    name: "1M window retains the absolute soft token threshold",
    value: snapshot({ contextTokens: 100_000, contextWindow: 1_000_000, percent: 10 }),
    armed: true,
    reasons: ["soft_context_tokens"],
  },
  {
    name: "1M window does not treat the 128K-scale token count as pressured",
    value: snapshot({ contextTokens: 70_000, contextWindow: 1_000_000, percent: 7 }),
    armed: false,
  },
  {
    name: "old tool output requires both ratio and absolute volume",
    value: snapshot({ contextTokens: 70_000, oldToolOutputTokens: 40_000 }),
    armed: true,
    reasons: ["old_tool_output"],
  },
  {
    name: "old tool output at exactly half the context is not enough",
    value: snapshot({ contextTokens: 80_000, contextWindow: 1_000_000, percent: 8, oldToolOutputTokens: 40_000 }),
    armed: false,
  },
  {
    name: "old tool output below the absolute floor is not enough",
    value: snapshot({ contextTokens: 70_000, oldToolOutputTokens: 39_999 }),
    armed: false,
  },
  {
    name: "one compaction is an explicit handoff signal",
    value: snapshot({ compactionCount: 1 }),
    armed: true,
    reasons: ["compaction_detected"],
  },
  {
    name: "turn count and tokens must both cross their floors",
    value: snapshot({ completedTurns: 25, contextTokens: 35_000 }),
    armed: true,
    reasons: ["long_running_session"],
  },
  {
    name: "many turns alone do not arm the gate",
    value: snapshot({ completedTurns: 25, contextTokens: 34_999 }),
    armed: false,
  },
  {
    name: "high water raises priority and bypasses replacement cooldown",
    value: snapshot({ contextTokens: 96_000, percent: 75 }),
    cooldown: { turnsSinceReplacement: 0, tokensSinceReplacement: 0 },
    armed: true,
    priority: "high",
    reasons: ["high_water_context"],
  },
  {
    name: "G2 and G3 fresh branches arm from their own absolute counts after G1 at 30 turns and 100k",
    value: snapshot({ completedTurns: 20, contextTokens: 90_000, percent: (90_000 / 128_000) * 100 }),
    cooldown: { turnsSinceReplacement: 20, tokensSinceReplacement: 90_000 },
    armed: true,
    reasons: ["soft_context_percent", "soft_context_tokens"],
  },
  {
    name: "a new compaction bypasses replacement cooldown",
    value: snapshot({ compactionCount: 1 }),
    cooldown: { turnsSinceReplacement: 0, tokensSinceReplacement: 0 },
    armed: true,
    reasons: ["compaction_detected"],
  },
  {
    name: "unknown usage is a hard silence condition even with another signal",
    value: snapshot({ status: "unknown", contextTokens: null, percent: null, compactionCount: 1 }),
    armed: false,
    reasons: ["context_tokens_unknown"],
  },
  {
    name: "an exhausted replacement budget is a hard silence condition",
    value: snapshot({ contextTokens: 64_000, percent: 50, replacementCount: 3 }),
    armed: false,
    reasons: ["replacement_budget_exhausted"],
  },
  {
    name: "cooldown with enough turns but insufficient new tokens stays silent",
    value: snapshot({ contextTokens: 64_000, percent: 50 }),
    cooldown: { turnsSinceReplacement: 5, tokensSinceReplacement: 19_999 },
    armed: false,
    reasons: ["cooldown_tokens"],
  },
  {
    name: "cooldown with enough new tokens but insufficient turns stays silent",
    value: snapshot({ contextTokens: 64_000, percent: 50 }),
    cooldown: { turnsSinceReplacement: 4, tokensSinceReplacement: 20_000 },
    armed: false,
    reasons: ["cooldown_turns"],
  },
];

for (const gateCase of gateCases) {
  test(`leader recycling gate: ${gateCase.name}`, () => {
    const result = evaluateLeaderRecyclingGate(
      gateCase.value,
      gateCase.policy ?? {},
      gateCase.cooldown ?? readyCooldown,
    );
    assert.equal(result.armed, gateCase.armed);
    assert.equal(result.priority, gateCase.priority ?? "normal");
    for (const reason of gateCase.reasons ?? []) assert.ok(result.reason.includes(reason), result.reason.join(", "));
  });
}

test("session analysis counts toolUse turns and excludes pre-compaction tool output from old output", () => {
  const largeOutput = "a".repeat(4_000);
  const branch = [
    ...completedTurn(largeOutput),
    ...Array.from({ length: 6 }, () => completedTurn("recent")).flat(),
    { type: "compaction", summary: "older context" },
    {
      type: "message",
      message: { role: "assistant", content: [], stopReason: "aborted", timestamp: 5 },
    },
  ];
  const result = analyzeSessionBranch(branch, { tokens: 50_000, contextWindow: 128_000, percent: null });
  assert.equal(result.completedTurns, 14);
  assert.equal(result.contextTokens, 50_000);
  assert.equal(result.contextWindow, 128_000);
  assert.equal(result.percent, (50_000 / 128_000) * 100);
  assert.equal(result.oldToolOutputTokens, 0);
  assert.equal(result.toolResultCountOver2KB, 0);
  assert.equal(result.compactionCount, 1);
  assert.equal(result.status, "known");
});

test("leader branch prefilter avoids tool payloads unless a signal can arm", () => {
  const lowPressure = completedTurn("x".repeat(100_000));
  const usage = { tokens: 1_000, contextWindow: 128_000, percent: 1 };
  assert.equal(shouldAnalyzeLeaderBranch(lowPressure, usage, {}), false);
  assert.equal(shouldAnalyzeLeaderBranch([...lowPressure, { type: "compaction" }], usage, {}), true);
  assert.equal(
    shouldAnalyzeLeaderBranch(lowPressure, { tokens: 45_000, contextWindow: 1_000_000, percent: 4.5 }, {}),
    true,
  );
  assert.equal(shouldAnalyzeLeaderBranch([], { tokens: null, contextWindow: 128_000, percent: null }, {}), false);
});

test("session analysis keeps unknown usage distinguishable from zero", () => {
  const result = analyzeSessionBranch([], { tokens: null, contextWindow: 128_000, percent: null });
  assert.equal(result.status, "unknown");
  assert.equal(result.contextTokens, null);
  assert.equal(result.percent, null);
  assert.equal(result.oldToolOutputTokens, 0);
  assert.notEqual(result.contextTokens, 0);
});

test("advisory reports ranges and evidence without a percentage anchor and preserves refusal", () => {
  const value = snapshot({
    contextTokens: 120_000,
    contextWindow: 1_000_000,
    percent: 12,
    oldToolOutputTokens: 45_000,
    toolResultCountOver2KB: 8,
    completedTurns: 31,
    compactionCount: 1,
  });
  const gate = evaluateLeaderRecyclingGate(value, {}, readyCooldown);
  const advisory = buildLeaderHandoffAdvisory({
    snapshot: value,
    gate,
    inFlightWorkerCount: 2,
    maxReplacements: 3,
  });
  assert.equal(advisory.includes("%"), false);
  assert.match(advisory, /100k\+/u);
  assert.match(advisory, /45,000/u);
  assert.match(advisory, /soft_context_tokens/u);
  assert.match(advisory, /In-flight workers: 2/u);
  assert.match(advisory, /Remaining leader handoff budget: 3/u);
  assert.match(advisory, /If no handoff is needed, answer normally and do not mention this advisory\./u);
});

test("leader handoff renders all ten shared sections and rejects secret material", () => {
  const markdown = renderLeaderHandoff(handoff);
  assert.match(markdown, /^# Leader handoff/u);
  for (const section of HANDOFF_SECTION_TITLES) assert.match(markdown, new RegExp(`## ${section}`, "u"));
  assert.throws(() => renderLeaderHandoff({ ...handoff, decisions: "Use piagentswarm:v1:secret" }), /secret/iu);
  assert.throws(() => renderLeaderHandoff({ ...handoff, blocker: "x".repeat(41 * 1024) }), /invalid|too large/iu);
});

test("leader lineage follows the state machine and rejects stale or illegal transitions", async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "pi-swarm-leader-recycling-"));
  const lineageId = "leader_state_machine";
  await initializeLeaderLineage({
    projectRoot,
    lineageId,
    leaderSessionId: "leader-generation-1",
    originalObjective: handoff.originalObjective,
    policy: {},
  });
  await assert.rejects(transitionLeaderLineage(projectRoot, lineageId, "handoff_ready"), /transition/iu);
  await transitionLeaderLineage(projectRoot, lineageId, "handoff_pending");
  const paths = leaderLineagePaths(projectRoot, lineageId, 1);
  await publishLeaderHandoff({ projectRoot, lineageId, generation: 1, content: handoff });
  assert.equal((await readLeaderLineage(projectRoot, lineageId)).state, "handoff_ready");
  await verifyLeaderHandoffReadable(projectRoot, lineageId, 2, paths.handoffPath);
  await transitionLeaderLineage(projectRoot, lineageId, "replacing");
  const next = await transitionLeaderLineage(projectRoot, lineageId, "active", {
    patch: { leaderSessionId: "leader-generation-2" },
  });
  assert.equal(next.currentGeneration, 2);
  assert.equal(next.replacementCount, 1);
  assert.equal(next.leaderSessionId, "leader-generation-2");
  assert.equal(next.currentHandoffPath, paths.handoffPath);
  await assert.rejects(
    transitionLeaderLineage(projectRoot, lineageId, "handoff_pending", { expectedGeneration: 1 }),
    /superseded/iu,
  );
  await assert.rejects(transitionLeaderLineage(projectRoot, lineageId, "replacing"), /transition/iu);
});

test("leader handoff publication rejects artifacts outside the project", async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "pi-swarm-leader-recycling-"));
  const lineageId = "leader_artifact_boundary";
  await initializeLeaderLineage({
    projectRoot,
    lineageId,
    leaderSessionId: "leader",
    originalObjective: handoff.originalObjective,
    policy: {},
  });
  await transitionLeaderLineage(projectRoot, lineageId, "handoff_pending");
  await assert.rejects(
    publishLeaderHandoff({
      projectRoot,
      lineageId,
      generation: 1,
      content: { ...handoff, artifacts: ["/outside/secret.log"] },
    }),
    /artifact.*outside/iu,
  );
  assert.equal((await readLeaderLineage(projectRoot, lineageId)).state, "handoff_pending");
});

test("leader-lineages and worker lineages with the same id do not interfere", async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "pi-swarm-leader-recycling-"));
  const lineageId = "shared_identifier";
  await initializeLeaderLineage({
    projectRoot,
    lineageId,
    leaderSessionId: "leader",
    originalObjective: handoff.originalObjective,
    policy: {},
  });
  const leaderPaths = leaderLineagePaths(projectRoot, lineageId, 1);
  const workerPaths = workerLineagePaths(projectRoot, lineageId, 1);
  assert.match(leaderPaths.lineagePath, /leader-lineages/u);
  assert.notEqual(leaderPaths.lineagePath, workerPaths.lineagePath);
  await assert.rejects(readWorkerLineage(projectRoot, lineageId), /ENOENT/u);

  await publishWorkerHandoff({
    projectRoot,
    lineageId,
    generation: 1,
    leaderSessionId: "leader",
    policy: { taskProfile: "long", maxContextPercent: 50, maxReplacements: 3 },
    launch: { cwd: projectRoot, allowRequests: true },
    content: handoff,
    nextAction: handoff.nextAction,
  });
  assert.equal((await readLeaderLineage(projectRoot, lineageId)).state, "active");
  assert.equal((await readWorkerLineage(projectRoot, lineageId)).state, "handoff_ready");
  assert.equal(await readFile(join(projectRoot, ".pi", "agent-swarm", ".gitignore"), "utf8"), "*\n");
});

test("leader handoff bridge keys by token and previous file, expires, and consumes once", () => {
  const now = 1_700_000_000_000;
  const previousSessionFile = "/project/.pi/sessions/leader.jsonl";
  const value = leaderHandoffBridge.put(
    {
      lineageId: "leader_bridge",
      generation: 2,
      replacementCount: 1,
      policy: { softContextPercent: 50, softContextTokens: 100_000, highWaterPercent: 75, maxReplacements: 3 },
      handoffPath: "/project/.pi/agent-swarm/leader-lineages/leader_bridge/generations/0001-handoff.md",
      previousSessionFile,
      previousSessionId: "old-session",
      name: "MAN-leader",
      color: "cyan",
      model: "provider/model",
      thinkingLevel: "high",
      invite: "in-memory-only-invite",
      acceptsRequests: true,
      nextAction: handoff.nextAction,
      editorDraft: "draft",
    },
    now,
  );
  assert.ok(value.token.length >= 32);
  assert.equal(leaderHandoffBridge.peek("wrong-token", previousSessionFile, now), undefined);
  assert.equal(leaderHandoffBridge.peek(value.token, "/wrong/session.jsonl", now), undefined);
  assert.deepEqual(
    leaderHandoffBridge.peek(value.token, previousSessionFile, now + LEADER_HANDOFF_BRIDGE_TTL_MS - 1),
    value,
  );
  assert.deepEqual(leaderHandoffBridge.take(value.token, previousSessionFile, now + 1), value);
  assert.equal(leaderHandoffBridge.take(value.token, previousSessionFile, now + 2), undefined);

  const expiring = leaderHandoffBridge.put(
    {
      lineageId: "leader_bridge_expiry",
      generation: 2,
      replacementCount: 1,
      policy: { softContextPercent: 50, softContextTokens: 100_000, highWaterPercent: 75, maxReplacements: 3 },
      handoffPath: "/project/handoff.md",
      previousSessionFile,
      previousSessionId: "old-session",
      acceptsRequests: false,
      nextAction: handoff.nextAction,
    },
    now,
  );
  assert.equal(
    leaderHandoffBridge.peek(expiring.token, previousSessionFile, now + LEADER_HANDOFF_BRIDGE_TTL_MS * 2),
    expiring,
  );
  leaderHandoffBridge.arm(expiring.token, previousSessionFile, now + LEADER_HANDOFF_BRIDGE_TTL_MS * 2);
  assert.equal(
    leaderHandoffBridge.peek(expiring.token, previousSessionFile, now + LEADER_HANDOFF_BRIDGE_TTL_MS * 3),
    undefined,
  );

  const orphan = leaderHandoffBridge.put(
    {
      lineageId: "leader_bridge_orphan",
      generation: 2,
      replacementCount: 1,
      policy: { softContextPercent: 50, softContextTokens: 100_000, highWaterPercent: 75, maxReplacements: 3 },
      handoffPath: "/project/orphan.md",
      previousSessionFile,
      previousSessionId: "old-session",
      acceptsRequests: false,
      nextAction: handoff.nextAction,
    },
    now,
  );
  assert.equal(
    leaderHandoffBridge.peek(orphan.token, previousSessionFile, now + LEADER_HANDOFF_BRIDGE_FALLBACK_TTL_MS + 1),
    undefined,
  );

  const renewed = leaderHandoffBridge.put(
    {
      lineageId: "leader_bridge_renewed",
      generation: 2,
      replacementCount: 1,
      policy: { softContextPercent: 50, softContextTokens: 100_000, highWaterPercent: 75, maxReplacements: 3 },
      handoffPath: "/project/renewed.md",
      previousSessionFile,
      previousSessionId: "old-session",
      acceptsRequests: false,
      nextAction: handoff.nextAction,
    },
    now,
  );
  leaderHandoffBridge.arm(renewed.token, previousSessionFile, now, LEADER_HANDOFF_BRIDGE_APPLY_TTL_MS);
  assert.equal(
    leaderHandoffBridge.peek(renewed.token, previousSessionFile, now + LEADER_HANDOFF_BRIDGE_TTL_MS * 2),
    renewed,
  );
  assert.equal(
    leaderHandoffBridge.take(renewed.token, previousSessionFile, now + LEADER_HANDOFF_BRIDGE_APPLY_TTL_MS + 1),
    undefined,
  );
});

test("updating or transitioning missing lineages does not leave empty damaged directories", async (t) => {
  const projectRoot = await mkdtemp(join(tmpdir(), "pi-swarm-missing-lineage-"));
  t.onTestFinished(() => rm(projectRoot, { recursive: true, force: true }));

  await assert.rejects(
    transitionLeaderLineage(projectRoot, "leader_missing_transition", "failed"),
    (error: NodeJS.ErrnoException) => error.code === "ENOENT",
  );
  await assert.rejects(
    updateLeaderLineage(projectRoot, "leader_missing_update", { autoFailures: 1 }),
    (error: NodeJS.ErrnoException) => error.code === "ENOENT",
  );
  await assert.rejects(
    publishLeaderHandoff({ projectRoot, lineageId: "leader_missing_publish", generation: 1, content: handoff }),
    (error: NodeJS.ErrnoException) => error.code === "ENOENT",
  );
  await assert.rejects(
    updateWorkerLineage(projectRoot, "worker_missing_update", { nextAction: "noop" }),
    (error: NodeJS.ErrnoException) => error.code === "ENOENT",
  );

  for (const id of ["leader_missing_transition", "leader_missing_update", "leader_missing_publish"]) {
    await assert.rejects(
      stat(leaderLineagePaths(projectRoot, id, 1).lineageDirectory),
      (error: NodeJS.ErrnoException) => error.code === "ENOENT",
    );
  }
  await assert.rejects(
    stat(workerLineagePaths(projectRoot, "worker_missing_update", 1).lineageDirectory),
    (error: NodeJS.ErrnoException) => error.code === "ENOENT",
  );

  const warnings: string[] = [];
  const found = await findLeaderLineage(projectRoot, "any-session", (message) => warnings.push(message));
  assert.equal(found, undefined);
  assert.deepEqual(warnings, []);
});
