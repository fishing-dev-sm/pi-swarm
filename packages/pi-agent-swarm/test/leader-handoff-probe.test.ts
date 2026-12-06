import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "vitest";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const probeUrl = pathToFileURL(resolve(repositoryRoot, "scripts/e2e-leader-handoff-probe.mjs")).href;

type Evidence = {
  events: Record<string, unknown>[];
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  resumed: Record<string, unknown>;
  oldSession: Record<string, unknown>;
  newSession: Record<string, unknown>;
  tuiEvents: Record<string, unknown>[];
};

type Evaluation = {
  premises: { id: number; pass: boolean; checks: { pass: boolean }[] }[];
  observations: Record<string, unknown>;
};

const { evaluateEvidence } = (await import(/* @vite-ignore */ probeUrl)) as {
  evaluateEvidence: (evidence: Evidence) => Evaluation;
};

function validEvidence(): Evidence {
  return {
    events: [
      { kind: "session_start", reason: "startup", sessionId: "old" },
      { kind: "staged", privateName: "probe-private-name", privateColor: "magenta" },
      { kind: "agent_settled", staged: true },
      { kind: "settled_send" },
      { kind: "apply_enter", hasWaitForIdle: true, hasNewSession: true },
      { kind: "after_wait" },
      { kind: "session_shutdown", reason: "new", sessionId: "old" },
      { kind: "setup", setupSeen: true },
      {
        kind: "session_start",
        reason: "new",
        sessionId: "new",
        previousSessionFile: "/old.jsonl",
        modelId: "probe-a",
        thinkingLevel: "medium",
        sessionName: undefined,
        privateName: undefined,
        privateColor: undefined,
      },
      { kind: "with_session_enter", setupSeen: true },
      { kind: "kickoff", setupMessageVisible: true },
      { kind: "with_session_sent" },
      { kind: "with_session_kickoff_sent" },
      { kind: "agent_end", sessionId: "new", newKickoffVisible: true, newModelResponseVisible: true },
      { kind: "new_session_result" },
      { kind: "resume_enter" },
      { kind: "session_shutdown", reason: "resume", sessionId: "new" },
      { kind: "session_start", reason: "resume", sessionId: "old", oldMessageVisible: true },
      { kind: "resume_kickoff", oldMessageVisible: true },
    ],
    before: {
      sessionId: "old",
      sessionFile: "/old.jsonl",
      modelId: "probe-b",
      thinkingLevel: "high",
      sessionName: "PROBE-CUSTOM-NAME",
    },
    after: {
      sessionId: "new",
      sessionFile: "/new.jsonl",
      modelId: "probe-a",
      thinkingLevel: "medium",
      sessionName: undefined,
      newKickoffVisible: true,
      newModelResponseVisible: true,
    },
    resumed: {
      sessionId: "old",
      sessionFile: "/old.jsonl",
      modelId: "probe-b",
      thinkingLevel: "high",
      sessionName: "PROBE-CUSTOM-NAME",
      oldMessageVisible: true,
    },
    oldSession: { validJson: true, header: { id: "old" }, containsSentinel: true },
    newSession: {
      validJson: true,
      header: { id: "new", parentSession: "/old.jsonl" },
      containsSentinel: true,
    },
    tuiEvents: [
      { kind: "session_start", reason: "startup", editorText: "" },
      { kind: "tui_draft_before", editorText: "LEADER-HANDOFF-DRAFT-SENTINEL" },
      { kind: "session_start", reason: "new", editorText: "" },
      { kind: "tui_with_session_before", editorText: "" },
      { kind: "tui_with_session_after", editorText: "LEADER-HANDOFF-DRAFT-SENTINEL" },
      { kind: "session_start", reason: "resume", oldMessageVisible: true },
    ],
  };
}

test("leader handoff evidence evaluator accepts a complete ordered probe", () => {
  const evaluation = evaluateEvidence(validEvidence());
  assert.deepEqual(
    evaluation.premises.map((premise) => premise.pass),
    [true, true, true, true],
    JSON.stringify(evaluation.premises, null, 2),
  );
  assert.equal(evaluation.observations.modelInherited, false);
  assert.equal(evaluation.observations.thinkingLevelInherited, false);
  assert.equal(evaluation.observations.sessionNameInherited, false);
  assert.equal(evaluation.observations.privateNameInherited, false);
  assert.equal(evaluation.observations.privateColorInherited, false);
  assert.equal(evaluation.observations.draftCleared, true);
});

test("leader handoff evidence evaluator rejects missing delivery and broken lifecycle order", () => {
  const missingDelivery = validEvidence();
  missingDelivery.events = missingDelivery.events.filter((event) => event.kind !== "kickoff");
  assert.equal(evaluateEvidence(missingDelivery).premises[1]?.pass, false);

  const brokenOrder = validEvidence();
  const shutdownIndex = brokenOrder.events.findIndex(
    (event) => event.kind === "session_shutdown" && event.reason === "new",
  );
  const startIndex = brokenOrder.events.findIndex((event) => event.kind === "session_start" && event.reason === "new");
  const shutdown = brokenOrder.events[shutdownIndex];
  assert.ok(shutdown);
  brokenOrder.events.splice(shutdownIndex, 1);
  brokenOrder.events.splice(startIndex, 0, shutdown);
  assert.equal(evaluateEvidence(brokenOrder).premises[1]?.pass, false);
});

test("leader handoff evidence evaluator rejects an unproven TUI draft", () => {
  const evidence = validEvidence();
  evidence.tuiEvents = evidence.tuiEvents.filter((event) => event.kind !== "tui_draft_before");
  assert.equal(evaluateEvidence(evidence).premises[3]?.pass, false);
});
