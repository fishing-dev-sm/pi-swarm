import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EXTERNAL_RUNTIME_EVENT, ExternalRuntimeHost } from "../src/external-runtime.js";
import { cleanupStaleLeadMcpSockets, LEAD_MCP_SERVER_NAME, LeadMcpBridge } from "../src/lead-mcp-bridge.js";
import type { ExternalRuntimeSnapshot } from "../src/model-catalog.js";
import type { SwarmRole } from "../src/profiles.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Phase 3 Dual-Layer Runtime E2E (external-runtime:v1 + Lead MCP Bridge)", () => {
  it("completes discover -> register -> configure -> run_turn -> turn_completed with usage and sawQuota", async () => {
    const emitter = new EventEmitter();
    const fakePi = {
      events: {
        on: (event: string, listener: (payload: unknown) => void) => {
          emitter.on(event, listener);
          return () => emitter.off(event, listener);
        },
        emit: (event: string, payload: unknown) => {
          emitter.emit(event, payload);
        },
      },
    } as never;

    const snapshots: ExternalRuntimeSnapshot[] = [];
    const seenEvents: string[] = [];

    // Mock external runtime listener (extension-neutral protocol peer, e.g., pi-agy-acp).
    emitter.on(EXTERNAL_RUNTIME_EVENT, (raw: Record<string, unknown>) => {
      seenEvents.push(String(raw.type));
      if (raw.type === "discover") {
        emitter.emit(EXTERNAL_RUNTIME_EVENT, {
          type: "register",
          runtimeId: "agy",
          available: true,
          models: [{ modelId: "gemini-4-neon-high", contextWindow: 1_000_000 }],
        });
      } else if (raw.type === "configure" && raw.runtimeId === "agy") {
        emitter.emit(EXTERNAL_RUNTIME_EVENT, {
          type: "ready",
          requestId: raw.requestId,
          runtimeId: "agy",
          sessionId: raw.sessionId,
          ok: true,
          actualModel: raw.modelId,
        });
      } else if (raw.type === "run_turn" && raw.runtimeId === "agy") {
        const prompt = String(raw.prompt ?? "");
        const hitQuota = prompt.includes("TRIGGER_QUOTA");
        emitter.emit(EXTERNAL_RUNTIME_EVENT, {
          type: "turn_completed",
          requestId: raw.requestId,
          runtimeId: "agy",
          sessionId: raw.sessionId,
          ok: !hitQuota,
          text: hitQuota ? "" : `Reviewed: ${prompt}`,
          stopReason: hitQuota ? "error" : "end_turn",
          ...(hitQuota ? { error: "Quota exceeded", sawQuota: true } : { sawQuota: false }),
          usage: { inputTokens: 320, outputTokens: 180, totalTokens: 500 },
          toolCalls: [{ label: "read_file", status: "completed" }],
        });
      }
    });

    let seq = 0;
    const host = new ExternalRuntimeHost(fakePi, {
      onSnapshot: (snap) => snapshots.push(snap),
      now: () => 1_700_000_000_000,
      randomId: (p) => `${p}_${++seq}`,
    });

    host.start("sess_worker_1");
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.runtimeId).toBe("agy");
    expect(snapshots[0]?.models[0]?.modelId).toBe("gemini-4-neon-high");

    const cfg = await host.configure({
      runtimeId: "agy",
      sessionId: "sess_worker_1",
      cwd: "/tmp",
      role: "reviewer",
      profile: "pcb",
      modelId: "gemini-4-neon-high",
      readableDirs: ["/tmp"],
    });
    expect(cfg.actualModel).toBe("gemini-4-neon-high");

    const okTurn = await host.runTurn({
      runtimeId: "agy",
      sessionId: "sess_worker_1",
      prompt: "Inspect schematic",
      messageId: "msg_1",
      fromSessionId: "sess_lead",
    });
    expect(okTurn.ok).toBe(true);
    expect(okTurn.sawQuota).toBe(false);
    expect(okTurn.text).toBe("Reviewed: Inspect schematic");
    expect(okTurn.usage?.totalTokens).toBe(500);

    const quotaTurn = await host.runTurn({
      runtimeId: "agy",
      sessionId: "sess_worker_1",
      prompt: "TRIGGER_QUOTA",
      messageId: "msg_2",
      fromSessionId: "sess_lead",
    });
    expect(quotaTurn.ok).toBe(false);
    expect(quotaTurn.sawQuota).toBe(true);
    expect(quotaTurn.error).toContain("Quota");

    host.shutdown("agy", "sess_worker_1");
    host.stop();
    expect(seenEvents).toContain("shutdown");
  });

  it("exposes session-private authenticated Lead MCP Bridge only to role=lead and blocks workers", async () => {
    const runtimeBase = await makeTempDir("pi-swarm-lmcp-");
    const registered: Array<{ name: string; config: unknown }> = [];
    let unregistered = false;
    const fakePi = {
      registerMcpServer: (name: string, config: unknown) => {
        registered.push({ name, config });
      },
      unregisterMcpServer: (name: string) => {
        if (name === LEAD_MCP_SERVER_NAME) unregistered = true;
      },
    } as never;

    let currentRole: SwarmRole = "implementer";
    const bridge = new LeadMcpBridge(
      fakePi,
      {
        getContext: () => ({ cwd: runtimeBase }) as never,
        getRole: () => currentRole,
        catalog: () => ({
          profilesDir: runtimeBase,
          profiles: [
            {
              id: "default",
              summary: "General",
              budgetTier: "standard",
              orchestration: "standard",
              denyAsReviewer: false,
              resources: [],
            },
          ],
          profileWarnings: [],
          projectHints: [],
          org: { version: "v0-star", source: "built-in", roles: {} },
          models: {
            entries: [{ modelRef: "pi:kimi-coding-2nd/k3", engine: "pi", provider: "kimi-coding-2nd", modelId: "k3" }],
            runtimes: [],
          },
          summary: "Profiles:\n- default",
        }),
        spawn: async () => {
          throw new Error("not used in this check");
        },
        snapshot: async () => ({ connected: true, acceptsRequests: false, peers: [] }),
        send: async () => ({ ok: true }),
        shutdownPeer: async () => ({ ok: true }),
        publishLeaderHandoff: async () => ({ ok: true }),
      },
      runtimeBase,
    );

    // Worker session MUST NOT be allowed to start swarm-lead MCP bridge.
    await expect(bridge.start()).rejects.toThrow(/non-lead worker session/u);
    expect(registered).toHaveLength(0);

    // Lead session starts bridge and registers swarm-lead MCP.
    currentRole = "lead";
    await bridge.start();
    expect(bridge.active).toBe(true);
    expect(registered).toHaveLength(1);
    expect(registered[0]?.name).toBe(LEAD_MCP_SERVER_NAME);

    const socketPath = bridge.getSocketPath();
    const token = bridge.getToken();
    if (!socketPath || !token) throw new Error("expected active socketPath and token");

    // Wrong token must be disconnected immediately.
    const badClosed = await new Promise<boolean>((resolvePromise) => {
      const sock = createConnection(socketPath);
      sock.on("connect", () => {
        sock.write(`${JSON.stringify({ authToken: "wrong-token" })}\n`);
      });
      sock.on("close", () => resolvePromise(true));
      sock.on("error", () => resolvePromise(true));
    });
    expect(badClosed).toBe(true);

    // Valid token completes initialize -> tools/list -> tools/call(swarm_catalog).
    const responses = await new Promise<Record<string, unknown>[]>((resolvePromise, rejectPromise) => {
      const sock = createConnection(socketPath);
      const out: Record<string, unknown>[] = [];
      let buf = "";
      sock.setEncoding("utf8");
      sock.on("connect", () => {
        sock.write(`${JSON.stringify({ authToken: token })}\n`);
        sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
        sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
        sock.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "swarm_catalog", arguments: {} } })}\n`,
        );
      });
      sock.on("data", (chunk) => {
        buf += chunk;
        let nl = buf.indexOf("\n");
        while (nl >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          nl = buf.indexOf("\n");
          if (line) out.push(JSON.parse(line) as Record<string, unknown>);
        }
        if (out.length >= 3) {
          sock.end();
          resolvePromise(out);
        }
      });
      sock.on("error", rejectPromise);
    });

    expect(responses).toHaveLength(3);
    const listResult = responses[1]?.result as { tools: Array<{ name: string }> };
    expect(listResult.tools.map((t) => t.name)).toEqual([
      "swarm_activate",
      "swarm_catalog",
      "swarm_spawn",
      "swarm_bus",
      "swarm_leader_handoff",
    ]);
    const callResult = responses[2]?.result as { content: Array<{ text: string }> };
    expect(callResult.content[0]?.text).toContain("pi:kimi-coding-2nd/k3");

    await bridge.stop();
    expect(bridge.active).toBe(false);
    expect(unregistered).toBe(true);
  });

  it("ignores JSON-RPC notifications without replying, answers ping, and queues early stdin frames in STDIO proxy", async () => {
    const runtimeBase = await makeTempDir("pi-swarm-lmcp-proto-");
    let registeredConfig: { command: string; args: string[]; env: Record<string, string> } | undefined;
    const fakePi = {
      registerMcpServer: (_name: string, config: unknown) => {
        registeredConfig = config as { command: string; args: string[]; env: Record<string, string> };
      },
      unregisterMcpServer: () => {},
    } as never;

    const bridge = new LeadMcpBridge(
      fakePi,
      {
        getContext: () => ({ cwd: runtimeBase }) as never,
        getRole: () => "lead",
        catalog: () => ({
          profilesDir: runtimeBase,
          profiles: [],
          profileWarnings: [],
          projectHints: [],
          org: { version: "v0-star", source: "built-in", roles: {} },
          models: { entries: [], runtimes: [] },
          summary: "ok",
        }),
        spawn: async () => {
          throw new Error("not used");
        },
        snapshot: async () => ({ connected: true, acceptsRequests: false, peers: [] }),
        send: async () => ({ ok: true }),
        shutdownPeer: async () => ({ ok: true }),
        publishLeaderHandoff: async () => ({ ok: true }),
      },
      runtimeBase,
    );

    await bridge.start();
    try {
      if (!registeredConfig) throw new Error("expected registered stdio MCP config");
      const child = spawn(registeredConfig.command, registeredConfig.args, {
        env: { ...process.env, ...registeredConfig.env },
        stdio: ["pipe", "pipe", "pipe"],
      });

      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });

      const responses = await new Promise<Record<string, unknown>[]>((resolvePromise, rejectPromise) => {
        const out: Record<string, unknown>[] = [];
        let buf = "";
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          rejectPromise(new Error(`STDIO proxy timed out; got ${out.length} responses, stderr=${stderr}`));
        }, 4000);

        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          buf += chunk;
          let nl = buf.indexOf("\n");
          while (nl >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            nl = buf.indexOf("\n");
            if (line) out.push(JSON.parse(line) as Record<string, unknown>);
          }
          if (out.length >= 4) {
            clearTimeout(timer);
            child.stdin.end();
            resolvePromise(out);
          }
        });
        child.on("error", (err) => {
          clearTimeout(timer);
          rejectPromise(err);
        });
        child.on("exit", (code) => {
          if (out.length < 4) {
            clearTimeout(timer);
            rejectPromise(new Error(`STDIO proxy exited early with code ${code}; got ${out.length}, stderr=${stderr}`));
          }
        });

        // Write immediately after spawn (before Unix socket connect) to exercise the authToken ordering race,
        // and interleave notifications (which MUST NOT produce any response frame).
        const frames = [
          { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
          { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
          { jsonrpc: "2.0", method: "notifications/roots/list_changed", params: {} },
          { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 99 } },
          { jsonrpc: "2.0", id: 2, method: "ping", params: {} },
          { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} },
          { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "swarm_catalog", arguments: {} } },
        ];
        child.stdin.write(`${frames.map((frame) => JSON.stringify(frame)).join("\n")}\n`);
      });

      expect(stderr).toBe("");
      expect(responses.map((r) => r.id)).toEqual([1, 2, 3, 4]);
      expect(responses.some((r) => r.id === null || "error" in r)).toBe(false);
      expect(responses[1]?.result).toEqual({});
      expect((responses[2]?.result as { tools: unknown[] })?.tools).toHaveLength(5);
    } finally {
      await bridge.stop();
    }
  });

  it("prunes stale ECONNREFUSED lmcp-*.sock files while keeping live sockets and unrelated files intact", async () => {
    const dir = await makeTempDir("pi-swarm-lmcp-prune-");
    const liveSock = join(dir, "lmcp-1111111111111111.sock");
    const deadSock = join(dir, "lmcp-2222222222222222.sock");
    const unrelatedFile = join(dir, "keep.txt");
    await writeFile(unrelatedFile, "keep", "utf8");

    // Create a dead socket by listening and closing without unlinking? On Node, close() unlinks,
    // so keep a live server and simulate a stale socket via a second server whose fd closes via child exit.
    const liveServer = createServer();
    await new Promise<void>((res) => liveServer.listen(liveSock, () => res()));
    const { spawnSync } = await import("node:child_process");
    // Spawn a short child that listens on deadSock and terminates with SIGKILL so the socket file stays stale on disk.
    spawnSync(process.execPath, [
      "-e",
      `const net=require("node:net");const s=net.createServer();s.listen(${JSON.stringify(deadSock)},()=>process.kill(process.pid,"SIGKILL"));`,
    ]);

    try {
      const removed = await cleanupStaleLeadMcpSockets(dir);
      expect(removed).toBe(1);
      await expect(stat(deadSock)).rejects.toThrow();
      await expect(stat(liveSock)).resolves.toBeDefined();
      await expect(stat(unrelatedFile)).resolves.toBeDefined();
    } finally {
      await new Promise<void>((res) => liveServer.close(() => res()));
    }
  });
});
