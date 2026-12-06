#!/usr/bin/env node
/**
 * Offline process-level E2E for the production leader handoff path.
 * A faux provider drives leader_handoff; a real isolated Pi RPC process proves
 * settled -> apply -> same-window newSession, state restoration, visible handoff
 * content, and generation 2. Evidence: node_modules/.cache/e2e-leader-handoff/.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const evidenceRoot = join(repositoryRoot, "node_modules", ".cache", "e2e-leader-handoff");
const extensionPath = join(repositoryRoot, "packages", "pi-agent-swarm", "src", "index.ts");
const SESSION_NAME = "E2E-LEADER-CUSTOM-NAME";
const OBJECTIVE = "LEADER-E2E-OBJECTIVE-7F3A";
const NEXT_ACTION = "LEADER-E2E-NEXT-ACTION /not-a-command {{do-not-expand}}";
const SUCCESSOR_RESPONSE = "LEADER-E2E-SUCCESSOR-READY";
const DEFERRED_REPLY = "LEADER-E2E-DEFERRED-REPLY-4C1D";
const MID_KICKOFF_REPLY = "LEADER-E2E-MID-KICKOFF-REPLY-9A2B";
const POST_HANDOFF_MESSAGE = "LEADER-E2E-POST-HANDOFF-MESSAGE-7E4F";
const HANDOFF_SECTIONS = [
  "Original objective and constraints",
  "Current state",
  "Completed work",
  "Remaining work",
  "Modified files and Git state",
  "Verification performed and its results",
  "Key decisions and their rationale",
  "Current problem or blocker",
  "Exact next action",
  "Required project files and artifact paths",
];

const fixtureSource = String.raw`import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall, registerFauxProvider } from "@earendil-works/pi-ai";

const instanceId = Math.random().toString(16).slice(2);
function record(kind, data = {}) {
  appendFileSync(process.env.LEADER_E2E_LOG, JSON.stringify({ kind, instanceId, ...data }) + "\n");
}
function visible(ctx, sentinel) {
  return ctx.sessionManager.getEntries().some((entry) => JSON.stringify(entry).includes(sentinel));
}

export default function leaderHandoffE2EFixture(pi) {
  const faux = registerFauxProvider({
    api: "leader-e2e-faux",
    provider: "leader-e2e",
    models: [
      { id: "probe-a", name: "Probe A", reasoning: true, contextWindow: 32768, maxTokens: 4096 },
      { id: "probe-b", name: "Probe B", reasoning: true, contextWindow: 32768, maxTokens: 4096 },
    ],
  });
  let responseCalls = 0;
  const response = (context) => {
    const contextText = JSON.stringify(context.messages);
    // Only the successor sees the kickoff prompt; the predecessor sees the handoff arguments instead.
    if (contextText.includes("You are the successor leader")) {
      if (contextText.includes("successor kickoff gate released")) {
        return fauxAssistantMessage("LEADER-E2E-SUCCESSOR-READY");
      }
      // Hold the kickoff run open so a real worker socket message can arrive mid-run.
      return fauxAssistantMessage(
        [fauxText("Holding the successor kickoff open."), fauxToolCall("bash", {
          command: 'while [ ! -f "$LEADER_E2E_SUCCESSOR_RELEASE" ]; do sleep 0.05; done; printf "successor kickoff gate released"',
        }, { id: "leader-e2e-successor-gate" })],
        { stopReason: "toolUse" },
      );
    }
    responseCalls += 1;
    if (responseCalls === 1) {
      return fauxAssistantMessage(
        [fauxText("Waiting while the client requests a handoff during streaming."), fauxToolCall("bash", {
          command: 'while [ ! -f "$LEADER_E2E_RELEASE" ]; do sleep 0.05; done; printf released',
        }, { id: "leader-e2e-streaming-gate" })],
        { stopReason: "toolUse" },
      );
    }
    if (responseCalls > 2) return fauxAssistantMessage("LEADER-E2E-PREDECESSOR-IDLE");
    return fauxAssistantMessage(
      [fauxText("Publishing the deterministic leader handoff."), fauxToolCall("leader_handoff", {
        originalObjective: "LEADER-E2E-OBJECTIVE-7F3A",
        currentState: "The predecessor is ready for a same-window replacement.",
        completedWork: "Created the deterministic handoff artifact.",
        remainingWork: "Continue from the successor leader session.",
        modifiedFiles: "notes/handoff-evidence.txt; Git is intentionally unused in this sandbox.",
        verification: "This offline E2E will inspect the real successor session.",
        decisions: "Use leader_recycling because the production path is under test.",
        blocker: "None.",
        nextAction: "LEADER-E2E-NEXT-ACTION /not-a-command {{do-not-expand}}",
        artifacts: [join(process.env.LEADER_E2E_PROJECT, "notes", "handoff-evidence.txt")],
      }, { id: "leader-e2e-handoff-call" })],
      { stopReason: "toolUse" },
    );
  };
  faux.setResponses([response, response, response, response, response, response]);
  pi.on("session_start", (event, ctx) => record("session_start", {
    reason: event.reason,
    previousSessionFile: event.previousSessionFile,
    sessionId: ctx.sessionManager.getSessionId(),
    sessionFile: ctx.sessionManager.getSessionFile(),
    sessionName: pi.getSessionName(),
    modelId: ctx.model?.id,
    thinkingLevel: ctx.thinkingLevel,
    activeTools: pi.getActiveTools(),
    registeredTools: pi.getAllTools().map((tool) => tool.name),
    handoffVisible: visible(ctx, "LEADER-E2E-OBJECTIVE-7F3A"),
  }));
  pi.on("session_shutdown", (event, ctx) => record("session_shutdown", {
    reason: event.reason,
    sessionId: ctx.sessionManager.getSessionId(),
    sessionFile: ctx.sessionManager.getSessionFile(),
  }));
  pi.on("agent_settled", (_event, ctx) => record("agent_settled", {
    sessionId: ctx.sessionManager.getSessionId(),
  }));
  pi.on("agent_end", (_event, ctx) => record("agent_end", {
    sessionId: ctx.sessionManager.getSessionId(),
    successorReady: visible(ctx, "LEADER-E2E-SUCCESSOR-READY"),
  }));
  pi.on("tool_execution_start", (event, ctx) => record("tool_execution_start", {
    sessionId: ctx.sessionManager.getSessionId(),
    toolName: event.toolName,
    toolCallId: event.toolCallId,
  }));
  pi.on("tool_execution_end", (event, ctx) => record("tool_execution_end", {
    sessionId: ctx.sessionManager.getSessionId(),
    toolName: event.toolName,
    isError: event.isError,
    result: JSON.stringify(event.result)?.slice(0, 2000),
  }));
}`;

async function loadSwarmRuntime(sandbox) {
  const sourceDirectory = join(repositoryRoot, "packages", "pi-agent-swarm", "src");
  const entry = join(sandbox, "swarm-runtime-entry.mjs");
  const specifier = (name) => join(sourceDirectory, name);
  await writeFile(
    entry,
    [
      `export { createGroup, formatInvite, SWARM_PROTOCOL_VERSION } from ${JSON.stringify(specifier("protocol.ts"))};`,
      `export { SwarmTransport } from ${JSON.stringify(specifier("transport.ts"))};`,
    ].join("\n") + "\n",
  );
  const outfile = join(sandbox, "swarm-runtime.mjs");
  await build({ entryPoints: [entry], bundle: true, platform: "node", format: "esm", outfile, logLevel: "silent" });
  return import(pathToFileURL(outfile).href);
}

async function run() {
  await rm(evidenceRoot, { recursive: true, force: true });
  await mkdir(evidenceRoot, { recursive: true });
  const sandbox = await mkdtemp(join(tmpdir(), "pi-leader-handoff-e2e-"));
  const projectRoot = join(sandbox, "project");
  const agentDir = join(sandbox, "agent");
  const fixturePath = join(sandbox, "leader-handoff-e2e-fixture.ts");
  const eventLog = join(sandbox, "events.jsonl");
  const releaseFile = join(sandbox, "release-streaming-gate");
  const successorRelease = join(sandbox, "release-successor-gate");
  const postHandoffRelease = join(sandbox, "release-post-handoff-gate");
  await mkdir(join(projectRoot, "notes"), { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(projectRoot, "notes", "handoff-evidence.txt"), "deterministic leader artifact\n");
  await writeFile(fixturePath, fixtureSource);
  await writeFile(
    join(agentDir, "settings.json"),
    `${JSON.stringify({ defaultProvider: "leader-e2e", defaultModel: "probe-a", defaultThinkingLevel: "medium" }, null, 2)}\n`,
  );
  await writeFile(
    join(agentDir, "models.json"),
    `${JSON.stringify(
      {
        providers: {
          "leader-e2e": {
            baseUrl: "http://faux.invalid",
            api: "leader-e2e-faux",
            apiKey: "offline-e2e",
            models: [
              { id: "probe-a", name: "Probe A", reasoning: true, contextWindow: 32768, maxTokens: 4096 },
              { id: "probe-b", name: "Probe B", reasoning: true, contextWindow: 32768, maxTokens: 4096 },
            ],
          },
        },
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(
    join(agentDir, "pi-agent-swarm.json"),
    `${JSON.stringify(
      {
        leaderRecycling: {
          enabled: true,
          mode: "ask",
          softContextPercent: 50,
          softContextTokens: 100000,
          highWaterPercent: 75,
          maxReplacements: 3,
        },
      },
      null,
      2,
    )}\n`,
  );

  const swarm = await loadSwarmRuntime(sandbox);
  const group = swarm.createGroup();
  const invite = swarm.formatInvite(group.secret);
  const workerInbox = [];
  const workerTransport = new swarm.SwarmTransport({
    group,
    peer: {
      protocolVersion: swarm.SWARM_PROTOCOL_VERSION,
      sessionId: "e2e-worker-1",
      name: "e2e-worker",
      color: "#ff0000",
      cwd: projectRoot,
      pid: process.pid,
      acceptsRequests: true,
    },
    onMessage: (message) => {
      workerInbox.push(message);
    },
  });
  await workerTransport.start();
  let workerMessageCount = 0;
  const sendWorkerMessage = async (target, text) => {
    const issuedAt = Date.now();
    return workerTransport.send(target, {
      id: `e2e-worker-message-${++workerMessageCount}`,
      fromSessionId: "e2e-worker-1",
      toSessionId: target,
      mode: "notify",
      text,
      issuedAt,
      expiresAt: issuedAt + 120_000,
    });
  };

  const rpc = startRpc({
    projectRoot,
    agentDir,
    fixturePath,
    eventLog,
    releaseFile,
    successorRelease,
    postHandoffRelease,
  });
  try {
    await waitForEvent(eventLog, (event) => event.kind === "session_start" && event.reason === "startup", "startup");
    await rpc.request({ type: "set_model", provider: "leader-e2e", modelId: "probe-b" });
    await rpc.request({ type: "set_thinking_level", level: "high" });
    await rpc.request({ type: "set_session_name", name: SESSION_NAME });
    const before = normalizeState((await rpc.request({ type: "get_state" })).data);
    assert.equal(before.modelId, "probe-b");
    assert.equal(before.thinkingLevel, "high");

    // The leader joins a real swarm group whose only other member is this process' transport.
    await rpc.request({ type: "prompt", message: `/swarm ${invite}` });
    await rpc.request({ type: "prompt", message: `/lead ${before.sessionId}` });

    await rpc.request({ type: "prompt", message: "Publish the leader handoff now." });
    await waitForEvent(
      eventLog,
      (event) => event.kind === "tool_execution_start" && event.toolName === "bash",
      "streaming bash gate",
    );
    const streamingState = (await rpc.request({ type: "get_state" })).data;
    assert.equal(streamingState.isStreaming, true, "the manual handoff must arrive during a real streaming run");
    // A worker message that arrives while the leader streams the turn that ends in a handoff must be
    // accepted and reach the successor, never acknowledged into the doomed predecessor session.
    const deferredAck = await sendWorkerMessage(before.sessionId, DEFERRED_REPLY);
    assert.equal(deferredAck.accepted, true, "a worker message arriving during the handoff turn must be accepted");
    await rpc.request({ type: "prompt", message: "/swarm handoff" });
    await writeFile(releaseFile, "release\n");
    await waitForEvent(
      eventLog,
      (event) => event.kind === "tool_execution_end" && event.toolName === "leader_handoff" && !event.isError,
      "leader handoff publication",
    );
    // The successor boundary is a real window: a message aimed at the dying predecessor either
    // gets deferred or fails loudly. It must never be silently acknowledged and dropped.

    const replacementEvents = await waitForEvent(
      eventLog,
      (event) => event.kind === "session_start" && event.reason === "new",
      "successor session_start",
    );
    const successorStart = replacementEvents.find((event) => event.kind === "session_start" && event.reason === "new");
    await waitForEvent(
      eventLog,
      (event) =>
        event.kind === "tool_execution_start" &&
        event.toolCallId === "leader-e2e-successor-gate" &&
        event.sessionId === successorStart?.sessionId,
      "successor kickoff gate",
    );
    const midKickoffAck = await sendWorkerMessage(successorStart?.sessionId, MID_KICKOFF_REPLY);
    assert.equal(midKickoffAck.accepted, true, "a worker message arriving during the kickoff run must be accepted");
    await writeFile(successorRelease, "release\n");
    const events = await waitForEvent(
      eventLog,
      (event) =>
        event.kind === "agent_end" && event.sessionId === successorStart?.sessionId && event.successorReady === true,
      "successor agent_end",
    );
    const after = normalizeState((await rpc.request({ type: "get_state" })).data);
    const postAck = await sendWorkerMessage(after.sessionId, POST_HANDOFF_MESSAGE);
    assert.equal(postAck.accepted, true, "the committed successor must accept worker messages");
    const messages = await waitForSessionText(rpc, POST_HANDOFF_MESSAGE, "post-handoff worker message");
    const messageText = JSON.stringify(messages);
    if (deferredAck?.accepted === true) {
      assert.ok(messageText.includes(DEFERRED_REPLY), "an accepted handoff-window message must reach the successor");
    }
    for (const sentinel of [MID_KICKOFF_REPLY, POST_HANDOFF_MESSAGE]) {
      assert.ok(messageText.includes(sentinel), `missing worker message in the successor session: ${sentinel}`);
    }
    await waitForWorkerLead(() => workerInbox, after.sessionId);
    assert.notEqual(after.sessionId, before.sessionId);
    assert.notEqual(after.sessionFile, before.sessionFile);
    assert.equal(after.modelId, "probe-b");
    assert.equal(after.thinkingLevel, "high");
    assert.equal(after.sessionName, SESSION_NAME);
    assert.ok(messageText.includes(OBJECTIVE), "the complete handoff must be visible to the successor");
    assert.ok(messageText.includes(NEXT_ACTION));
    assert.ok(messageText.includes(SUCCESSOR_RESPONSE));
    for (const section of HANDOFF_SECTIONS) assert.ok(messageText.includes(section), `missing section: ${section}`);

    const lineage = await waitForLineage(projectRoot, after.sessionId);
    assert.equal(lineage.currentGeneration, 2);
    assert.equal(lineage.replacementCount, 1);
    assert.equal(lineage.state, "active");
    assert.equal(lineage.successorSessionId, after.sessionId);
    const handoffText = await readFile(lineage.currentHandoffPath, "utf8");
    for (const section of HANDOFF_SECTIONS) assert.ok(handoffText.includes(section));
    const encodedHandoff = JSON.stringify(handoffText).slice(1, -1);
    assert.ok(messageText.includes(encodedHandoff), "the successor RPC projection must contain the exact full handoff");
    const newStart = events.find((event) => event.kind === "session_start" && event.reason === "new");
    const oldShutdown = events.find((event) => event.kind === "session_shutdown" && event.reason === "new");
    assert.ok(newStart && oldShutdown, "the real same-window replacement events must be observable");
    assert.equal(newStart.previousSessionFile, before.sessionFile);
    assert.equal(newStart.handoffVisible, true);
    const observedOrder = [
      events.findIndex(
        (event) => event.kind === "tool_execution_end" && event.toolName === "leader_handoff" && !event.isError,
      ),
      events.findIndex((event) => event.kind === "agent_settled" && event.sessionId === before.sessionId),
      events.findIndex((event) => event.kind === "session_shutdown" && event.reason === "new"),
      events.findIndex((event) => event.kind === "session_start" && event.reason === "new"),
    ];
    assert.ok(observedOrder.every((index) => index >= 0));
    assert.ok(observedOrder.every((index, position) => position === 0 || index > observedOrder[position - 1]));

    await copyFile(before.sessionFile, join(evidenceRoot, "predecessor-session.jsonl"));
    await copyFile(after.sessionFile, join(evidenceRoot, "successor-session.jsonl"));
    await copyFile(lineage.currentHandoffPath, join(evidenceRoot, "0001-handoff.md"));
    await copyFile(eventLog, join(evidenceRoot, "events.jsonl"));
    await writeFile(join(evidenceRoot, "lineage.json"), `${JSON.stringify(lineage, null, 2)}\n`);
    await writeFile(join(evidenceRoot, "rpc-output.jsonl"), `${rpc.events.join("\n")}\n`);
    await writeFile(join(evidenceRoot, "rpc-stderr.txt"), rpc.stderr.join(""));
    const report = {
      ok: true,
      sequence: [
        "leader_handoff",
        "agent_settled",
        "swarm handoff --apply",
        "session_shutdown:new",
        "session_start:new",
      ],
      streamingHandoff: {
        requestedWhileStreaming: streamingState.isStreaming,
        bashToolCallId: "leader-e2e-streaming-gate",
      },
      predecessor: { sessionId: before.sessionId, sessionFile: before.sessionFile },
      successor: after,
      parentSession: newStart.previousSessionFile,
      handoffPath: lineage.currentHandoffPath,
      handoffSectionsVisible: HANDOFF_SECTIONS,
      generation: lineage.currentGeneration,
      replacementCount: lineage.replacementCount,
      evidenceRoot,
    };
    await writeFile(join(evidenceRoot, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
    await rm(sandbox, { recursive: true, force: true });
    return report;
  } finally {
    await rpc.stop();
    await workerTransport.stop();
  }
}

function startRpc({ projectRoot, agentDir, fixturePath, eventLog, releaseFile, successorRelease, postHandoffRelease }) {
  const child = spawn("pi", ["--mode", "rpc", "--no-extensions", "-e", extensionPath, "-e", fixturePath], {
    cwd: projectRoot,
    env: {
      ...cleanEnvironment(),
      PI_CODING_AGENT_DIR: agentDir,
      LEADER_E2E_LOG: eventLog,
      LEADER_E2E_PROJECT: projectRoot,
      LEADER_E2E_RELEASE: releaseFile,
      LEADER_E2E_SUCCESSOR_RELEASE: successorRelease,
      LEADER_E2E_POST_HANDOFF_RELEASE: postHandoffRelease,
      TERM: "dumb",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const events = [];
  const stderr = [];
  const pending = new Map();
  let buffer = "";
  let counter = 0;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) {
        events.push(line);
        try {
          const message = JSON.parse(line);
          // The RPC client is the only UI: answer interactive confirmations automatically.
          if (message.type === "extension_ui_request" && message.method === "confirm") {
            child.stdin.write(
              `${JSON.stringify({ type: "extension_ui_response", id: message.id, confirmed: true })}\n`,
            );
          }
          const waiter = pending.get(message.id);
          if (message.type === "response" && waiter) {
            pending.delete(message.id);
            clearTimeout(waiter.timer);
            if (message.success) waiter.resolve(message);
            else waiter.reject(new Error(`${message.command}: ${message.error}`));
          }
        } catch {
          /* retain malformed output as evidence */
        }
      }
      index = buffer.indexOf("\n");
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => stderr.push(chunk));
  const exited = new Promise((resolveExit) => child.once("exit", (code, signal) => resolveExit({ code, signal })));
  return {
    events,
    stderr,
    request(command) {
      const id = `leader-e2e-${++counter}`;
      return new Promise((resolveRequest, rejectRequest) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          rejectRequest(
            new Error(`RPC timeout ${command.type}; output=${events.join("\n")}; stderr=${stderr.join("")}`),
          );
        }, 30_000);
        pending.set(id, { resolve: resolveRequest, reject: rejectRequest, timer });
        child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
      });
    },
    async stop() {
      for (const waiter of pending.values()) clearTimeout(waiter.timer);
      pending.clear();
      if (child.exitCode !== null) return;
      child.stdin.end();
      await Promise.race([exited, new Promise((wait) => setTimeout(wait, 3_000))]);
      if (child.exitCode === null) child.kill("SIGTERM");
      await Promise.race([exited, new Promise((wait) => setTimeout(wait, 2_000))]);
      if (child.exitCode === null) child.kill("SIGKILL");
    },
  };
}

async function waitForSessionText(rpc, sentinel, label) {
  const deadline = Date.now() + 30_000;
  let messages = [];
  while (Date.now() < deadline) {
    messages = (await rpc.request({ type: "get_messages" })).data;
    if (JSON.stringify(messages).includes(sentinel)) return messages;
    await new Promise((wait) => setTimeout(wait, 200));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function waitForWorkerLead(inbox, leaderSessionId) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const broadcast = inbox().find((message) => message.kind === "lead" && message.fromSessionId === leaderSessionId);
    if (broadcast) return broadcast;
    await new Promise((wait) => setTimeout(wait, 100));
  }
  throw new Error("Timed out waiting for the leadership broadcast");
}

async function waitForEvent(path, predicate, label) {
  const deadline = Date.now() + 30_000;
  let events = [];
  while (Date.now() < deadline) {
    events = await readEvents(path);
    if (events.some(predicate)) return events;
    await new Promise((wait) => setTimeout(wait, 50));
  }
  throw new Error(`Timed out waiting for ${label}; events=${JSON.stringify(events)}`);
}

async function waitForLineage(projectRoot, successorSessionId) {
  const root = join(projectRoot, ".pi", "agent-swarm", "leader-lineages");
  const deadline = Date.now() + 30_000;
  let latest;
  while (Date.now() < deadline) {
    try {
      const ids = await readdir(root);
      for (const id of ids) {
        latest = JSON.parse(await readFile(join(root, id, "lineage.json"), "utf8"));
        if (
          latest.currentGeneration === 2 &&
          latest.state === "active" &&
          latest.leaderSessionId === successorSessionId
        )
          return latest;
      }
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    await new Promise((wait) => setTimeout(wait, 50));
  }
  throw new Error(`Timed out waiting for leader generation 2; latest=${JSON.stringify(latest)}`);
}

async function readEvents(path) {
  try {
    return (await readFile(path, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}

function normalizeState(data) {
  return {
    sessionId: data.sessionId,
    sessionFile: data.sessionFile,
    sessionName: data.sessionName,
    modelId: data.model?.id,
    provider: data.model?.provider,
    thinkingLevel: data.thinkingLevel,
  };
}

function cleanEnvironment() {
  const environment = { ...process.env };
  for (const key of Object.keys(environment)) {
    if (
      key.startsWith("PI_SWARM_") ||
      ["PI_CODING_AGENT_DIR", "LEADER_E2E_LOG", "LEADER_E2E_PROJECT", "LEADER_E2E_RELEASE"].includes(key)
    )
      delete environment[key];
  }
  return environment;
}

try {
  const report = await run();
  process.stdout.write(
    `PASS leader handoff E2E: generation ${report.generation}; evidence=${evidenceRoot}\n${JSON.stringify(report, null, 2)}\n`,
  );
} catch (error) {
  await mkdir(evidenceRoot, { recursive: true }).catch(() => undefined);
  const failure = { ok: false, message: error instanceof Error ? error.stack : String(error), evidenceRoot };
  await writeFile(join(evidenceRoot, "failure.json"), `${JSON.stringify(failure, null, 2)}\n`).catch(() => undefined);
  process.stderr.write(`FAIL leader handoff E2E: ${failure.message}\n`);
  process.exitCode = 1;
}
