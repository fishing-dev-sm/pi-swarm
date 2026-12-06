#!/usr/bin/env node
/**
 * Repeatable, model-free probe for same-window leader session handoff.
 *
 * A real isolated Pi RPC process and an in-process faux provider prove a real
 * terminating tool turn, settled -> command -> newSession, replacement ordering,
 * state inheritance, parent linkage and resume. No external model is contacted.
 * A real Pi TUI under util-linux script(1) proves editor draft behavior.
 * Evidence is retained under node_modules/.cache/e2e-leader-handoff-probe/.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const runId = new Date().toISOString().replace(/[:.]/gu, "-");
const evidenceRoot = join(repositoryRoot, "node_modules", ".cache", "e2e-leader-handoff-probe", runId);
const OLD_SENTINEL = "OLD-SESSION-RESUME-SENTINEL";
const NEW_SENTINEL = "NEW-SESSION-SETUP-SENTINEL";
const DRAFT_SENTINEL = "LEADER-HANDOFF-DRAFT-SENTINEL";
const CUSTOM_NAME = "PROBE-CUSTOM-NAME";

const fixtureSource = String.raw`import { appendFileSync } from "node:fs";
import { Type } from "typebox";
import { fauxAssistantMessage, fauxText, fauxToolCall, registerFauxProvider } from "@earendil-works/pi-ai";

const instanceId = Math.random().toString(16).slice(2);
let privateName;
let privateColor;
let stagedSwitch;
let applying = false;

function record(kind, data = {}) {
  const path = process.env.LEADER_PROBE_LOG;
  if (!path) throw new Error("LEADER_PROBE_LOG is required");
  appendFileSync(path, JSON.stringify({ kind, at: new Date().toISOString(), instanceId, ...data }) + "\n");
}

function editorText(ctx) {
  try {
    return ctx.ui.getEditorText();
  } catch (error) {
    return "ERROR: " + String(error);
  }
}

function contains(ctx, sentinel) {
  return ctx.sessionManager.getEntries().some((entry) => JSON.stringify(entry).includes(sentinel));
}

function snapshot(ctx) {
  return {
    sessionId: ctx.sessionManager.getSessionId(),
    sessionFile: ctx.sessionManager.getSessionFile(),
    sessionName: piForSnapshot.getSessionName(),
    modelId: ctx.model?.id,
    provider: ctx.model?.provider,
    thinkingLevel: ctx.thinkingLevel,
    privateName,
    privateColor,
    editorText: editorText(ctx),
  };
}

let piForSnapshot;

export default function leaderHandoffProbe(pi) {
  piForSnapshot = pi;

  const faux = registerFauxProvider({
    api: "leader-probe-faux",
    provider: "leader-probe",
    models: [
      { id: "probe-a", name: "Probe A", reasoning: true, contextWindow: 32768, maxTokens: 4096 },
      { id: "probe-b", name: "Probe B", reasoning: true, contextWindow: 32768, maxTokens: 4096 },
    ],
  });
  const scriptedResponse = (context) => {
    if (JSON.stringify(context.messages).includes("NEW-SESSION-KICKOFF-SENTINEL")) {
      return fauxAssistantMessage("NEW-SESSION-MODEL-RESPONSE");
    }
    return fauxAssistantMessage(
      [
        fauxText("Stage the deterministic leader handoff."),
        fauxToolCall("leader_handoff_probe", { token: "faux-handoff-token" }, { id: "leader-handoff-tool-call" }),
      ],
      { stopReason: "toolUse" },
    );
  };
  faux.setResponses([scriptedResponse, scriptedResponse]);
  pi.registerTool({
    name: "leader_handoff_probe",
    label: "Leader handoff probe",
    description: "Stage a deterministic leader handoff",
    promptSnippet: "Stage a leader handoff probe",
    parameters: Type.Object({ token: Type.String() }),
    async execute(_toolCallId, args, _signal, _onUpdate, ctx) {
      privateName = "probe-private-name";
      privateColor = "magenta";
      ctx.sessionManager.appendMessage({
        role: "user",
        content: [{ type: "text", text: "OLD-SESSION-RESUME-SENTINEL" }],
        timestamp: Date.now(),
      });
      stagedSwitch = { token: args.token };
      record("staged", { token: args.token, privateColor, ...snapshot(ctx) });
      return {
        content: [{ type: "text", text: "Leader handoff staged" }],
        details: { token: args.token },
        terminate: true,
      };
    },
  });

  pi.on("session_start", async (event, ctx) => {
    record("session_start", {
      reason: event.reason,
      previousSessionFile: event.previousSessionFile,
      oldMessageVisible: contains(ctx, "OLD-SESSION-RESUME-SENTINEL"),
      setupMessageVisible: contains(ctx, "NEW-SESSION-SETUP-SENTINEL"),
      ...snapshot(ctx),
    });
  });

  pi.on("session_shutdown", async (event, ctx) => {
    faux.unregister();
    record("session_shutdown", {
      reason: event.reason,
      targetSessionFile: event.targetSessionFile,
      sessionId: ctx.sessionManager.getSessionId(),
      sessionFile: ctx.sessionManager.getSessionFile(),
      privateColor,
    });
  });

  pi.on("agent_end", async (_event, ctx) => {
    record("agent_end", {
      oldMessageVisible: contains(ctx, "OLD-SESSION-RESUME-SENTINEL"),
      newKickoffVisible: contains(ctx, "NEW-SESSION-KICKOFF-SENTINEL"),
      newModelResponseVisible: contains(ctx, "NEW-SESSION-MODEL-RESPONSE"),
      sessionId: ctx.sessionManager.getSessionId(),
    });
  });

  pi.on("agent_settled", async () => {
    record("agent_settled", { staged: Boolean(stagedSwitch), applying });
    if (!stagedSwitch || applying) return;
    const pending = stagedSwitch;
    stagedSwitch = undefined;
    applying = true;
    record("settled_send", { token: pending.token });
    pi.sendUserMessage("/probe-handoff-apply " + pending.token, { expandPromptTemplates: true });
  });

  pi.registerCommand("probe-stage", {
    description: "Stage a handoff without making a model request",
    handler: async (args, ctx) => {
      const token = args.trim() || "missing-token";
      privateName = "probe-private-name";
      privateColor = "magenta";
      ctx.sessionManager.appendMessage({
        role: "user",
        content: [{ type: "text", text: "OLD-SESSION-RESUME-SENTINEL" }],
        timestamp: Date.now(),
      });
      stagedSwitch = { token };
      record("staged", { token, privateColor, ...snapshot(ctx) });
    },
  });

  pi.registerCommand("probe-handoff-apply", {
    description: "Apply the staged same-window handoff",
    handler: async (args, ctx) => {
      const oldSessionFile = ctx.sessionManager.getSessionFile();
      const oldSessionId = ctx.sessionManager.getSessionId();
      record("apply_enter", {
        token: args.trim(),
        hasWaitForIdle: typeof ctx.waitForIdle === "function",
        hasNewSession: typeof ctx.newSession === "function",
        oldSessionFile,
        oldSessionId,
      });
      try {
        await ctx.waitForIdle();
        record("after_wait", { oldSessionId });
        let setupSeen = false;
        const result = await ctx.newSession({
          parentSession: oldSessionFile,
          setup: async (sm) => {
            setupSeen = true;
            sm.appendMessage({
              role: "user",
              content: [{ type: "text", text: "NEW-SESSION-SETUP-SENTINEL" }],
              timestamp: Date.now(),
            });
            record("setup", {
              setupSeen,
              oldSessionId,
              newSessionId: sm.getSessionId(),
              newSessionFile: sm.getSessionFile(),
              parentSession: sm.getHeader().parentSession,
            });
          },
          withSession: async (replacedCtx) => {
            record("with_session_enter", {
              setupSeen,
              oldSessionId,
              newSessionId: replacedCtx.sessionManager.getSessionId(),
            });
            await replacedCtx.sendUserMessage("/probe-kickoff", { expandPromptTemplates: true });
            record("with_session_sent", { oldSessionId });
            await replacedCtx.sendUserMessage("NEW-SESSION-KICKOFF-SENTINEL", { expandPromptTemplates: true });
            record("with_session_kickoff_sent", { oldSessionId });
          },
        });
        record("new_session_result", { cancelled: result.cancelled, oldSessionId });
      } catch (error) {
        applying = false;
        record("apply_error", { error: error instanceof Error ? error.stack : String(error) });
        throw error;
      }
    },
  });

  pi.registerCommand("probe-kickoff", {
    description: "Observe delivery in the replacement extension instance",
    handler: async (_args, ctx) => {
      record("kickoff", {
        setupMessageVisible: contains(ctx, "NEW-SESSION-SETUP-SENTINEL"),
        ...snapshot(ctx),
      });
    },
  });

  pi.registerCommand("probe-resume-old", {
    description: "Resume the captured old session without making a model request",
    handler: async (args, ctx) => {
      const target = args.trim();
      record("resume_enter", { target });
      await ctx.waitForIdle();
      await ctx.switchSession(target, {
        withSession: async (replacedCtx) => {
          record("resume_with_session_enter", {
            sessionId: replacedCtx.sessionManager.getSessionId(),
            oldMessageVisible: contains(replacedCtx, "OLD-SESSION-RESUME-SENTINEL"),
          });
          await replacedCtx.sendUserMessage("/probe-resume-kickoff", { expandPromptTemplates: true });
          record("resume_with_session_sent");
        },
      });
    },
  });

  pi.registerCommand("probe-resume-kickoff", {
    description: "Observe command delivery after resume",
    handler: async (_args, ctx) => {
      record("resume_kickoff", {
        oldMessageVisible: contains(ctx, "OLD-SESSION-RESUME-SENTINEL"),
        ...snapshot(ctx),
      });
    },
  });

  pi.registerCommand("probe-draft-handoff", {
    description: "Probe a real TUI editor draft across newSession",
    handler: async (_args, ctx) => {
      await ctx.waitForIdle();
      const oldSessionFile = ctx.sessionManager.getSessionFile();
      ctx.ui.setEditorText("LEADER-HANDOFF-DRAFT-SENTINEL");
      const draft = ctx.ui.getEditorText();
      record("tui_draft_before", { editorText: draft, oldSessionFile });
      await ctx.newSession({
        parentSession: oldSessionFile,
        withSession: async (replacedCtx) => {
          record("tui_with_session_before", { editorText: replacedCtx.ui.getEditorText() });
          replacedCtx.ui.setEditorText(draft);
          record("tui_with_session_after", { editorText: replacedCtx.ui.getEditorText() });
          replacedCtx.ui.setEditorText("");
          record("tui_ready_for_builtin_resume", { editorText: replacedCtx.ui.getEditorText() });
        },
      });
    },
  });
}
`;

function eventIndex(events, predicate, start = 0) {
  for (let index = Math.max(0, start); index < events.length; index += 1) {
    if (predicate(events[index])) return index;
  }
  return -1;
}

function kindIndex(events, kind, start = 0) {
  return eventIndex(events, (event) => event.kind === kind, start);
}

function check(id, pass, detail) {
  return { id, pass: Boolean(pass), detail };
}

/** Evaluate only observable evidence; unexpected inheritance is reported, not hidden. */
export function evaluateEvidence({ events, before, after, resumed, oldSession, newSession, tuiEvents }) {
  const settledSend = kindIndex(events, "settled_send");
  const applyEnter = kindIndex(events, "apply_enter");
  const afterWait = kindIndex(events, "after_wait");
  const oldShutdown = eventIndex(events, (event) => event.kind === "session_shutdown" && event.reason === "new");
  const setup = kindIndex(events, "setup");
  const newStart = eventIndex(events, (event) => event.kind === "session_start" && event.reason === "new");
  const withEnter = kindIndex(events, "with_session_enter");
  const kickoff = kindIndex(events, "kickoff");
  const withSent = kindIndex(events, "with_session_sent");
  const resumeStart = eventIndex(events, (event) => event.kind === "session_start" && event.reason === "resume");
  const resumeKickoff = kindIndex(events, "resume_kickoff");
  const apply = applyEnter >= 0 ? events[applyEnter] : {};
  const replacementStart = newStart >= 0 ? events[newStart] : {};
  const staged = events.find((event) => event.kind === "staged") ?? {};

  const premise1 = [
    check(
      "settled dispatches apply command",
      settledSend >= 0 && applyEnter > settledSend,
      "agent_settled sendUserMessage precedes apply_enter",
    ),
    check(
      "command exposes waitForIdle and newSession",
      apply.hasWaitForIdle && apply.hasNewSession,
      JSON.stringify(apply),
    ),
    check("waitForIdle resolves", afterWait > applyEnter, "after_wait follows apply_enter"),
  ];

  const premise2 = [
    check(
      "old shutdown precedes new session_start",
      oldShutdown > afterWait && newStart > oldShutdown,
      "after_wait < shutdown(new) < session_start(new)",
    ),
    check("new session_start precedes withSession", withEnter > newStart, "session_start(new) < with_session_enter"),
    check(
      "setup completes before withSession",
      setup >= 0 && withEnter > setup && events[withEnter]?.setupSeen === true,
      "setup < with_session_enter and setupSeen=true",
    ),
    check(
      "withSession command is delivered",
      kickoff > withEnter && withSent > withEnter && events[kickoff]?.setupMessageVisible === true,
      "replacement /probe-kickoff observed with setup message",
    ),
    check(
      "previousSessionFile links old session",
      replacementStart.previousSessionFile === before.sessionFile,
      String(replacementStart.previousSessionFile),
    ),
    check(
      "new JSONL parentSession links old session",
      newSession.validJson && newSession.header?.parentSession === before.sessionFile,
      JSON.stringify(newSession.header),
    ),
    check(
      "new JSONL contains setup mutation",
      newSession.validJson && newSession.containsSentinel,
      "NEW-SESSION-SETUP-SENTINEL",
    ),
  ];

  const premise3 = [
    check(
      "old state has non-default differential values",
      before.modelId === "probe-b" &&
        before.thinkingLevel === "high" &&
        before.sessionName === CUSTOM_NAME &&
        staged.privateName === "probe-private-name" &&
        staged.privateColor === "magenta",
      JSON.stringify(before),
    ),
    check(
      "new state is observable and matches session_start",
      after.sessionId !== before.sessionId &&
        replacementStart.modelId === after.modelId &&
        replacementStart.thinkingLevel === after.thinkingLevel &&
        replacementStart.sessionName === after.sessionName,
      JSON.stringify(after),
    ),
    check(
      "resume restores old model, thinking and name",
      resumed.modelId === before.modelId &&
        resumed.thinkingLevel === before.thinkingLevel &&
        resumed.sessionName === before.sessionName,
      JSON.stringify(resumed),
    ),
  ];

  const tuiBefore = kindIndex(tuiEvents, "tui_draft_before");
  const tuiNewStart = eventIndex(tuiEvents, (event) => event.kind === "session_start" && event.reason === "new");
  const tuiWithBefore = kindIndex(tuiEvents, "tui_with_session_before");
  const tuiWithAfter = kindIndex(tuiEvents, "tui_with_session_after");
  const newAgentEnd = eventIndex(
    events,
    (event) => event.kind === "agent_end" && event.newKickoffVisible === true && event.newModelResponseVisible === true,
    withEnter,
  );
  premise2.push(
    check(
      "withSession ordinary prompt reaches new model turn",
      newAgentEnd > withEnter &&
        events[newAgentEnd]?.sessionId === after.sessionId &&
        after.newKickoffVisible === true &&
        after.newModelResponseVisible === true,
      "new agent_end and get_messages contain kickoff and model response",
    ),
  );

  const tuiBuiltinResume = eventIndex(
    tuiEvents,
    (event) => event.kind === "session_start" && event.reason === "resume" && event.oldMessageVisible === true,
    tuiWithAfter,
  );

  const premise4 = [
    check(
      "old JSONL is complete and contains sentinel",
      oldSession.validJson && oldSession.header?.id === before.sessionId && oldSession.containsSentinel,
      JSON.stringify(oldSession.header),
    ),
    check(
      "old JSONL resumes and preserves sentinel",
      resumeStart > kickoff &&
        resumeKickoff > resumeStart &&
        events[resumeStart]?.oldMessageVisible === true &&
        events[resumeKickoff]?.oldMessageVisible === true &&
        resumed.oldMessageVisible === true,
      "session_start(resume), resume_kickoff and get_messages all expose old sentinel",
    ),
    check(
      "real TUI draft exists before replacement",
      tuiBefore >= 0 && tuiEvents[tuiBefore]?.editorText === DRAFT_SENTINEL,
      JSON.stringify(tuiEvents[tuiBefore]),
    ),
    check(
      "real TUI draft is observed after replacement",
      tuiNewStart > tuiBefore && tuiWithBefore > tuiNewStart,
      "session_start(new) and withSession expose editor state",
    ),
    check(
      "built-in TUI /resume restores old JSONL",
      tuiWithAfter >= 0 && tuiBuiltinResume > tuiWithAfter,
      "typed /resume, selected the named old parent, then observed session_start(resume) with old sentinel",
    ),
    check(
      "draft restoration compensation works",
      tuiWithAfter > tuiWithBefore && tuiEvents[tuiWithAfter]?.editorText === DRAFT_SENTINEL,
      JSON.stringify(tuiEvents[tuiWithAfter]),
    ),
  ];

  const premises = [premise1, premise2, premise3, premise4].map((checks, index) => ({
    id: index + 1,
    pass: checks.every((item) => item.pass),
    checks,
  }));
  return {
    premises,
    observations: {
      lifecycleOrder: events.map((event) => event.kind + (event.reason ? `(${event.reason})` : "")),
      modelInherited: before.modelId === after.modelId,
      thinkingLevelInherited: before.thinkingLevel === after.thinkingLevel,
      sessionNameInherited: before.sessionName === after.sessionName,
      privateNameInherited: replacementStart.privateName === staged.privateName,
      privateColorInherited: replacementStart.privateColor === staged.privateColor,
      before: { modelId: before.modelId, thinkingLevel: before.thinkingLevel, sessionName: before.sessionName },
      after: {
        modelId: after.modelId,
        thinkingLevel: after.thinkingLevel,
        sessionName: after.sessionName,
        privateName: replacementStart.privateName,
        privateColor: replacementStart.privateColor,
      },
      draftCleared: tuiNewStart >= 0 ? tuiEvents[tuiNewStart]?.editorText === "" : undefined,
      draftAtWithSession: tuiWithBefore >= 0 ? tuiEvents[tuiWithBefore]?.editorText : undefined,
    },
  };
}

function cleanEnvironment() {
  const environment = { ...process.env };
  for (const key of Object.keys(environment)) {
    if (key.startsWith("PI_SWARM_") || key === "PI_CODING_AGENT_DIR" || key === "LEADER_PROBE_LOG")
      delete environment[key];
  }
  return environment;
}

async function readEvents(path) {
  try {
    const text = await readFile(path, "utf8");
    return text
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}

async function waitForEvent(path, predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let lastEvents = [];
  while (Date.now() < deadline) {
    lastEvents = await readEvents(path);
    if (lastEvents.some(predicate)) return lastEvents;
    await new Promise((wait) => setTimeout(wait, 50));
  }
  throw new Error(`Timed out waiting for ${label}; events=${JSON.stringify(lastEvents)}`);
}

async function waitForOutput(output, predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const text = output.join("");
    if (predicate(text)) return text;
    await new Promise((wait) => setTimeout(wait, 50));
  }
  throw new Error(`Timed out waiting for ${label}; output=${output.join("")}`);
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

async function sessionEvidence(path, sentinel) {
  const text = await readFile(path, "utf8");
  const lines = text.split("\n").filter(Boolean);
  const entries = [];
  let validJson = true;
  for (const line of lines) {
    try {
      entries.push(JSON.parse(line));
    } catch {
      validJson = false;
    }
  }
  return { validJson, header: entries[0], lineCount: lines.length, containsSentinel: text.includes(sentinel) };
}

function startRpc({ projectRoot, agentDir, fixturePath, logPath }) {
  const child = spawn("pi", ["--mode", "rpc", "--no-extensions", "-e", fixturePath], {
    cwd: projectRoot,
    env: { ...cleanEnvironment(), PI_CODING_AGENT_DIR: agentDir, LEADER_PROBE_LOG: logPath, TERM: "dumb" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const events = [];
  const stderr = [];
  const pending = new Map();
  let buffer = "";
  let requestCounter = 0;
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
          if (message.type === "response" && pending.has(message.id)) {
            const waiter = pending.get(message.id);
            pending.delete(message.id);
            clearTimeout(waiter.timer);
            if (message.success) waiter.resolve(message);
            else waiter.reject(new Error(`${message.command}: ${message.error}`));
          }
        } catch {
          // Retain malformed output as evidence; request timeout reports it.
        }
      }
      index = buffer.indexOf("\n");
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => stderr.push(chunk));
  const exited = new Promise((resolveExit) => child.once("exit", (code, signal) => resolveExit({ code, signal })));
  return {
    child,
    events,
    stderr,
    exited,
    request(command) {
      const id = `leader-probe-${++requestCounter}`;
      const payload = { id, ...command };
      return new Promise((resolveRequest, rejectRequest) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          rejectRequest(
            new Error(`RPC timeout for ${command.type}; output=${events.join("\n")}; stderr=${stderr.join("")}`),
          );
        }, 20_000);
        pending.set(id, { resolve: resolveRequest, reject: rejectRequest, timer });
        child.stdin.write(`${JSON.stringify(payload)}\n`);
      });
    },
    async stop() {
      if (child.exitCode !== null) return;
      child.stdin.end();
      await Promise.race([exited, new Promise((wait) => setTimeout(wait, 3_000))]);
      if (child.exitCode === null) child.kill("SIGTERM");
      await Promise.race([exited, new Promise((wait) => setTimeout(wait, 2_000))]);
      if (child.exitCode === null) child.kill("SIGKILL");
    },
  };
}

function shellQuote(value) {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function startTui({ projectRoot, agentDir, fixturePath, logPath }) {
  const command = ["pi", "--no-extensions", "-e", fixturePath].map(shellQuote).join(" ");
  const child = spawn("script", ["-q", "-f", "-c", command, "/dev/null"], {
    cwd: projectRoot,
    env: { ...cleanEnvironment(), PI_CODING_AGENT_DIR: agentDir, LEADER_PROBE_LOG: logPath, TERM: "xterm-256color" },
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });
  const output = [];
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => output.push(chunk));
  child.stderr.on("data", (chunk) => output.push(chunk));
  const exited = new Promise((resolveExit) => child.once("exit", (code, signal) => resolveExit({ code, signal })));
  return {
    child,
    output,
    exited,
    async stop() {
      if (child.exitCode !== null) return;
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        child.kill("SIGTERM");
      }
      await Promise.race([exited, new Promise((wait) => setTimeout(wait, 3_000))]);
      if (child.exitCode === null) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }
    },
  };
}

async function copyEvidence(path, name) {
  const content = await readFile(path, "utf8");
  await writeFile(join(evidenceRoot, name), content);
}

async function run() {
  const sandbox = await mkdtemp(join(tmpdir(), "pi-leader-handoff-probe-"));
  const projectRoot = join(sandbox, "project");
  const agentDir = join(sandbox, "agent");
  const fixturePath = join(sandbox, "leader-handoff-probe.ts");
  const rpcLog = join(sandbox, "rpc-events.jsonl");
  const tuiLog = join(sandbox, "tui-events.jsonl");
  await mkdir(projectRoot, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await mkdir(evidenceRoot, { recursive: true });
  await writeFile(join(projectRoot, "README.md"), "# Leader handoff probe\n");
  await writeFile(fixturePath, fixtureSource);
  await writeFile(join(evidenceRoot, "leader-handoff-probe.ts"), fixtureSource);
  await writeFile(
    join(agentDir, "settings.json"),
    `${JSON.stringify({ defaultProvider: "leader-probe", defaultModel: "probe-a", defaultThinkingLevel: "medium" }, null, 2)}\n`,
  );
  await writeFile(
    join(agentDir, "models.json"),
    `${JSON.stringify(
      {
        providers: {
          "leader-probe": {
            baseUrl: "http://faux.invalid",
            api: "leader-probe-faux",
            apiKey: "probe-no-network",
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

  let rpc;
  let tui;
  try {
    rpc = startRpc({ projectRoot, agentDir, fixturePath, logPath: rpcLog });
    await waitForEvent(
      rpcLog,
      (event) => event.kind === "session_start" && event.reason === "startup",
      30_000,
      "RPC startup",
    );
    await rpc.request({ type: "set_model", provider: "leader-probe", modelId: "probe-b" });
    await rpc.request({ type: "set_thinking_level", level: "high" });
    await rpc.request({ type: "set_session_name", name: CUSTOM_NAME });
    const beforeResponse = await rpc.request({ type: "get_state" });
    const before = normalizeState(beforeResponse.data);
    assert.equal(before.modelId, "probe-b");
    assert.equal(before.thinkingLevel, "high");

    const token = randomBytes(8).toString("hex");
    await rpc.request({ type: "prompt", message: `Run the deterministic leader handoff probe ${token}` });
    await waitForEvent(
      rpcLog,
      (event) =>
        event.kind === "agent_end" && event.newKickoffVisible === true && event.newModelResponseVisible === true,
      30_000,
      "replacement command and ordinary prompt delivery",
    );
    const afterResponse = await rpc.request({ type: "get_state" });
    const afterMessages = await rpc.request({ type: "get_messages" });
    const after = {
      ...normalizeState(afterResponse.data),
      newKickoffVisible: JSON.stringify(afterMessages.data).includes("NEW-SESSION-KICKOFF-SENTINEL"),
      newModelResponseVisible: JSON.stringify(afterMessages.data).includes("NEW-SESSION-MODEL-RESPONSE"),
    };
    const oldSession = await sessionEvidence(before.sessionFile, OLD_SENTINEL);
    const newSession = await sessionEvidence(after.sessionFile, NEW_SENTINEL);
    await copyEvidence(before.sessionFile, "old-session-before-resume.jsonl");
    await copyEvidence(after.sessionFile, "new-session.jsonl");

    await rpc.request({ type: "prompt", message: `/probe-resume-old ${before.sessionFile}` });
    await waitForEvent(rpcLog, (event) => event.kind === "resume_kickoff", 30_000, "old session resume");
    const resumedResponse = await rpc.request({ type: "get_state" });
    const resumedMessages = await rpc.request({ type: "get_messages" });
    const resumed = {
      ...normalizeState(resumedResponse.data),
      oldMessageVisible: JSON.stringify(resumedMessages.data).includes(OLD_SENTINEL),
    };
    const events = await readEvents(rpcLog);
    await copyEvidence(rpcLog, "rpc-events.jsonl");
    await writeFile(join(evidenceRoot, "rpc-output.jsonl"), `${rpc.events.join("\n")}\n`);
    await writeFile(join(evidenceRoot, "rpc-stderr.txt"), rpc.stderr.join(""));
    await rpc.stop();
    rpc = undefined;

    tui = startTui({ projectRoot, agentDir, fixturePath, logPath: tuiLog });
    await waitForEvent(
      tuiLog,
      (event) => event.kind === "session_start" && event.reason === "startup",
      30_000,
      "TUI startup",
    );
    tui.child.stdin.write("/probe-draft-handoff\r");
    await waitForEvent(
      tuiLog,
      (event) => event.kind === "tui_ready_for_builtin_resume",
      30_000,
      "TUI draft replacement",
    );
    tui.child.stdin.write("/resume\r");
    await waitForOutput(
      tui.output,
      (text) => text.includes("Resume Session") && text.includes(CUSTOM_NAME),
      10_000,
      "built-in /resume selector with old named parent",
    );
    tui.child.stdin.write("\r");
    try {
      await waitForEvent(
        tuiLog,
        (event) => event.kind === "session_start" && event.reason === "resume" && event.oldMessageVisible === true,
        30_000,
        "built-in /resume old session selection",
      );
    } catch (error) {
      await writeFile(join(evidenceRoot, "tui-output.txt"), tui.output.join(""));
      throw error;
    }
    const tuiEvents = await readEvents(tuiLog);
    await copyEvidence(tuiLog, "tui-events.jsonl");
    await writeFile(join(evidenceRoot, "tui-output.txt"), tui.output.join(""));
    await tui.stop();
    tui = undefined;

    const evaluation = evaluateEvidence({ events, before, after, resumed, oldSession, newSession, tuiEvents });
    const report = {
      runId,
      evidenceRoot,
      sandbox,
      externalModelRequests: 0,
      deterministicModelTurns: 2,
      modelProvider: "in-process faux",
      ...evaluation,
    };
    await writeFile(join(evidenceRoot, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
    for (const premise of evaluation.premises) {
      for (const item of premise.checks) {
        process.stdout.write(`${item.pass ? "PASS" : "FAIL"} P${premise.id} ${item.id}: ${item.detail}\n`);
      }
    }
    process.stdout.write(`OBSERVATIONS ${JSON.stringify(evaluation.observations, null, 2)}\n`);
    if (!evaluation.premises.every((premise) => premise.pass)) {
      throw new Error(`One or more leader handoff premises failed; see ${join(evidenceRoot, "report.json")}`);
    }
    await rm(sandbox, { recursive: true, force: true });
    return report;
  } finally {
    await rpc?.stop();
    await tui?.stop();
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  await mkdir(evidenceRoot, { recursive: true });
  await run().catch(async (error) => {
    await writeFile(
      join(evidenceRoot, "failure.json"),
      `${JSON.stringify({ message: error instanceof Error ? error.stack : String(error) }, null, 2)}\n`,
    ).catch(() => undefined);
    throw error;
  });
}
