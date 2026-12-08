import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, lstat, mkdir, readdir, rm } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WorkerHandoffContent, WorkerTaskStatus } from "./context-recycling.js";
import type { LeaderBudgetOverrideInput, LeaderHandoffContent } from "./leader-recycling.js";
import type { SwarmRole } from "./profiles.js";
import { defaultRuntimeBaseDirectory } from "./runtime-directory.js";
import type {
  ActivateLeaderInput,
  ActivateLeaderResult,
  SpawnSessionInput,
  SpawnSessionResult,
  SwarmCatalogResult,
  SwarmSnapshot,
} from "./swarm-controller.js";

export const LEAD_MCP_SERVER_NAME = "swarm-lead";
const LEAD_MCP_SOCKET_RE = /^lmcp-[a-f0-9]{16}\.sock$/u;

/**
 * Safely prune stale `lmcp-*.sock` files whose owning Pi process has exited
 * (`ECONNREFUSED` / `ENOENT`), while leaving active sockets and unrelated files untouched.
 */
export async function cleanupStaleLeadMcpSockets(baseDir: string): Promise<number> {
  const entries = await readdir(baseDir).catch(() => [] as string[]);
  let removed = 0;
  for (const name of entries) {
    if (!LEAD_MCP_SOCKET_RE.test(name)) continue;
    const candidate = join(baseDir, name);
    const info = await lstat(candidate).catch(() => undefined);
    if (!info?.isSocket()) continue;
    const alive = await probeUnixSocketAlive(candidate);
    if (!alive) {
      await rm(candidate, { force: true }).catch(() => undefined);
      removed += 1;
    }
  }
  return removed;
}

function probeUnixSocketAlive(socketPath: string): Promise<boolean> {
  return new Promise((resolvePromise) => {
    let settled = false;
    const sock = createConnection(socketPath);
    const finish = (alive: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolvePromise(alive);
    };
    const timer = setTimeout(() => finish(true), 250);
    sock.once("connect", () => finish(true));
    sock.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ECONNREFUSED" || err.code === "ENOENT") {
        finish(false);
        return;
      }
      // Conservative on unexpected errors: do not delete.
      finish(true);
    });
  });
}

export interface LeadMcpBridgeActions {
  getContext: () => ExtensionContext | undefined;
  getRole: () => SwarmRole;
  getVerticalCapabilitiesHint?: (ctx: ExtensionContext) => string | undefined;
  activateLeader?: (ctx: ExtensionContext, input: ActivateLeaderInput) => Promise<ActivateLeaderResult>;
  catalog: (ctx: ExtensionContext) => SwarmCatalogResult;
  spawn: (ctx: ExtensionContext, input: SpawnSessionInput) => Promise<SpawnSessionResult>;
  snapshot: () => Promise<SwarmSnapshot>;
  send: (
    ctx: ExtensionContext,
    options: {
      targetSessionId: string;
      text: string;
      mode: "notify" | "request" | "reply";
      replyTo?: string;
      taskStatus?: WorkerTaskStatus;
      handoff?: WorkerHandoffContent;
    },
  ) => Promise<unknown>;
  shutdownPeer: (ctx: ExtensionContext, targetSessionId: string) => Promise<unknown>;
  mission?: (
    ctx: ExtensionContext,
    input: {
      missionAction: "start" | "complete" | "status";
      firstPrinciples?: string;
      acceptanceCriteria?: string;
      constraints?: string;
      estimatedMinutes?: number;
      summary?: string;
      outcome?: "achieved" | "with_residuals";
      residuals?: string[];
    },
  ) => Promise<unknown>;
  leaderBudget?: (
    ctx: ExtensionContext,
    input: {
      budgetAction: "status" | "expand";
      addGenerations?: number;
      maxGenerations?: number;
      maxReplacements?: number;
      unlimited?: boolean;
      userAuthorizedUnlimited?: boolean;
      userAuthorization?: string;
      reason?: string;
    },
  ) => Promise<unknown>;
  publishLeaderHandoff: (
    ctx: ExtensionContext,
    handoff: LeaderHandoffContent,
    budgetOverride?: LeaderBudgetOverrideInput,
  ) => Promise<unknown>;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const LEAD_MCP_TOOLS = [
  {
    name: "swarm_activate",
    description:
      'Promote this SOLO session in-place to Swarm LEADER and unlock swarm_catalog, swarm_spawn, swarm_bus, and swarm_leader_handoff. Call ONLY when the user explicitly requests a swarm/workers (trigger="user_requested") OR the task genuinely requires 2+ independent parallel workstreams (trigger="large_task"). Do NOT activate for small edits, single-file fixes, routine code reading, or simple Q&A.',
    inputSchema: {
      type: "object",
      properties: {
        trigger: { type: "string", enum: ["user_requested", "large_task"] },
        reason: { type: "string" },
        workstreams: { type: "array", items: { type: "string" } },
      },
      required: ["trigger", "reason"],
      additionalProperties: false,
    },
  },
  {
    name: "swarm_catalog",
    description:
      "Inspect live vertical capability profiles configured in this environment, project hints, and concrete models across Pi and agy pools (including recent sawQuota flags).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "swarm_spawn",
    description:
      "Spawn a collaborating worker session in an external window with explicit Role x Profile x concrete ModelRef (pi:provider/id or agy:<modelId>), validated contextFiles/readableDirs, and launch confirmation.",
    inputSchema: {
      type: "object",
      properties: {
        role: { type: "string", enum: ["implementer", "researcher", "reviewer"] },
        profile: {
          type: "string",
          description:
            'Optional capability profile id (defaults to "default"). Non-default profiles behave identically to default workers except they load extra domain MCPs/skills; as LEADER, autonomously choose the matching profile when a subtask requires capabilities not loaded in the current session.',
        },
        model: { type: "string" },
        task: { type: "string" },
        name: { type: "string" },
        color: { type: "string" },
        cwd: { type: "string" },
        direction: { type: "string", enum: ["right", "down", "left", "up"] },
        allowRequests: { type: "boolean" },
        contextFiles: { type: "array", items: { type: "string" } },
        readableDirs: { type: "array", items: { type: "string" } },
        contextRecycling: {
          type: "object",
          properties: {
            taskProfile: { type: "string", enum: ["short", "long", "auto"] },
            maxContextPercent: { type: "number" },
            maxReplacements: { type: "integer" },
          },
          required: ["taskProfile"],
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "swarm_bus",
    description:
      'List live swarm sessions, manage the mandatory first-principles mission countdown (action="mission"), inspect/expand the leader generation budget after explicit user prompt authorization (action="leader_budget"; if the user did not specify a number, estimate a concrete finite cap and explain why it is reasonable—never set unlimited=true unless the user explicitly authorized unlimited iterations), send a notify/request/reply message, or request graceful peer shutdown.',
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "send", "reply", "shutdown", "catalog", "mission", "leader_budget"] },
        targetSessionId: { type: "string" },
        message: { type: "string" },
        mode: { type: "string", enum: ["notify", "request"] },
        replyTo: { type: "string" },
        taskStatus: { type: "string", enum: ["working", "completed"] },
        missionAction: { type: "string", enum: ["start", "complete", "status"] },
        firstPrinciples: { type: "string" },
        acceptanceCriteria: { type: "string" },
        constraints: { type: "string" },
        estimatedMinutes: { type: "number" },
        summary: { type: "string" },
        outcome: { type: "string", enum: ["achieved", "with_residuals"] },
        residuals: { type: "array", items: { type: "string" } },
        budgetAction: { type: "string", enum: ["status", "expand"] },
        addGenerations: { type: "integer" },
        maxGenerations: { type: "integer" },
        maxReplacements: { type: "integer" },
        unlimited: { type: "boolean" },
        userAuthorizedUnlimited: { type: "boolean" },
        userAuthorization: { type: "string" },
        reason: { type: "string" },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "swarm_leader_handoff",
    description:
      "Publish a structured 10-section leader handoff for same-window replacement. Optional budgetOverride expands an exhausted lineage cap ONLY after explicit user authorization (choose a justified finite cap if the user did not specify a number; never set unlimited=true unless the user explicitly authorized unlimited iterations).",
    inputSchema: {
      type: "object",
      properties: {
        originalObjective: { type: "string" },
        currentState: { type: "string" },
        completedWork: { type: "string" },
        remainingWork: { type: "string" },
        modifiedFiles: { type: "string" },
        verification: { type: "string" },
        decisions: { type: "string" },
        blocker: { type: "string" },
        nextAction: { type: "string" },
        artifacts: { type: "array", items: { type: "string" } },
        budgetOverride: {
          type: "object",
          properties: {
            addGenerations: { type: "integer" },
            maxGenerations: { type: "integer" },
            maxReplacements: { type: "integer" },
            unlimited: { type: "boolean" },
            userAuthorizedUnlimited: { type: "boolean" },
            userAuthorization: { type: "string" },
            reason: { type: "string" },
          },
          required: ["reason"],
          additionalProperties: false,
        },
      },
      required: [
        "originalObjective",
        "currentState",
        "completedWork",
        "remainingWork",
        "modifiedFiles",
        "verification",
        "decisions",
        "blocker",
        "nextAction",
        "artifacts",
      ],
      additionalProperties: false,
    },
  },
] as const;

/**
 * Self-contained stdio-to-Unix-socket MCP proxy executed by `node -e`.
 * Keeps `dist/index.ts` single-bundle clean with zero relative script-file fragility.
 */
const STDIO_PROXY_SCRIPT = `
const net = require("node:net");
const sockPath = process.argv[1];
const token = process.env.PI_SWARM_MCP_TOKEN || "";
const client = net.createConnection(sockPath);
let connected = false;
let stdinEnded = false;
const queuedLines = [];
client.on("connect", () => {
  client.write(JSON.stringify({ authToken: token }) + "\\n");
  connected = true;
  while (queuedLines.length > 0) {
    client.write(queuedLines.shift() + "\\n");
  }
  if (stdinEnded) client.end();
});
let stdinBuf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  stdinBuf += chunk;
  let nl;
  while ((nl = stdinBuf.indexOf("\\n")) >= 0) {
    const line = stdinBuf.slice(0, nl).trim();
    stdinBuf = stdinBuf.slice(nl + 1);
    if (!line) continue;
    if (connected) client.write(line + "\\n");
    else queuedLines.push(line);
  }
});
let sockBuf = "";
client.setEncoding("utf8");
client.on("data", (chunk) => {
  sockBuf += chunk;
  let nl;
  while ((nl = sockBuf.indexOf("\\n")) >= 0) {
    const line = sockBuf.slice(0, nl);
    sockBuf = sockBuf.slice(nl + 1);
    if (line.trim()) process.stdout.write(line + "\\n");
  }
});
client.on("error", (err) => {
  process.stderr.write("swarm-lead-mcp proxy error: " + err.message + "\\n");
  process.exit(1);
});
client.on("close", () => process.exit(0));
process.stdin.on("end", () => {
  stdinEnded = true;
  if (connected) client.end();
});
`.trim();

export class LeadMcpBridge {
  private server: Server | undefined;
  private socketPath: string | undefined;
  private token: string | undefined;
  private readonly sockets = new Set<Socket>();
  private registered = false;

  constructor(
    private readonly pi: ExtensionAPI,
    private readonly actions: LeadMcpBridgeActions,
    private readonly runtimeBaseDirectory?: string,
  ) {}

  get active(): boolean {
    return this.server !== undefined && this.socketPath !== undefined;
  }

  getSocketPath(): string | undefined {
    return this.socketPath;
  }

  getToken(): string | undefined {
    return this.token;
  }

  async start(): Promise<void> {
    // Hard security boundary: NEVER expose swarm-lead MCP tools to worker sessions.
    const role = this.actions.getRole();
    if (role !== "lead" && role !== "solo") {
      throw new Error("Refusing to start swarm-lead MCP bridge in a non-lead worker session");
    }
    if (this.server) return;

    const baseDir = join(this.runtimeBaseDirectory ?? defaultRuntimeBaseDirectory(), "lead-mcp");
    await mkdir(baseDir, { recursive: true, mode: 0o700 });
    await chmod(baseDir, 0o700).catch(() => undefined);
    await cleanupStaleLeadMcpSockets(baseDir).catch(() => undefined);

    const token = randomBytes(32).toString("hex");
    const socketPath = join(baseDir, `lmcp-${randomBytes(8).toString("hex")}.sock`);
    const server = createServer((socket) => {
      this.handleConnection(socket, token);
    });

    await new Promise<void>((resolvePromise, rejectPromise) => {
      const onError = (err: Error) => rejectPromise(err);
      server.once("error", onError);
      server.listen(socketPath, () => {
        server.off("error", onError);
        resolvePromise();
      });
    });
    await chmod(socketPath, 0o600).catch(() => undefined);

    this.server = server;
    this.socketPath = socketPath;
    this.token = token;

    const registerMcp = (this.pi as unknown as { registerMcpServer?: (name: string, config: unknown) => void })
      .registerMcpServer;
    if (typeof registerMcp === "function") {
      registerMcp.call(this.pi, LEAD_MCP_SERVER_NAME, {
        command: process.execPath,
        args: ["-e", STDIO_PROXY_SCRIPT, socketPath],
        env: { PI_SWARM_MCP_TOKEN: token },
        description:
          "Session-private Swarm Lead orchestration bridge (swarm_activate, swarm_catalog, swarm_spawn, swarm_bus, swarm_leader_handoff). Exposed only to solo/lead sessions; non-activate tools stay locked in SOLO mode.",
      });
      this.registered = true;
    }
  }

  async stop(): Promise<void> {
    const server = this.server;
    const socketPath = this.socketPath;
    this.server = undefined;
    this.socketPath = undefined;
    this.token = undefined;

    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();

    if (server) {
      await new Promise<void>((resolvePromise) => {
        server.close(() => resolvePromise());
      });
    }
    if (socketPath) {
      await rm(socketPath, { force: true }).catch(() => undefined);
    }
    if (this.registered) {
      const unregisterMcp = (this.pi as unknown as { unregisterMcpServer?: (name: string) => void })
        .unregisterMcpServer;
      if (typeof unregisterMcp === "function") {
        try {
          unregisterMcp.call(this.pi, LEAD_MCP_SERVER_NAME);
        } catch {
          // Best-effort unregister.
        }
      }
      this.registered = false;
    }
  }

  private handleConnection(socket: Socket, expectedToken: string): void {
    this.sockets.add(socket);
    socket.setEncoding("utf8");
    let authenticated = false;
    let buffer = "";

    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx >= 0) {
        const line = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);
        newlineIdx = buffer.indexOf("\n");
        if (!line) continue;

        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(line) as Record<string, unknown>;
        } catch {
          socket.destroy();
          return;
        }

        if (!authenticated) {
          const candidate = typeof parsed.authToken === "string" ? parsed.authToken : "";
          const expectedBuf = Buffer.from(expectedToken, "utf8");
          const actualBuf = Buffer.from(candidate, "utf8");
          if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
            socket.destroy();
            return;
          }
          authenticated = true;
          continue;
        }

        void this.dispatchRpc(parsed as JsonRpcRequest).then((response) => {
          if (response && !socket.destroyed) {
            socket.write(`${JSON.stringify(response)}\n`);
          }
        });
      }
    });

    socket.on("close", () => {
      this.sockets.delete(socket);
    });
    socket.on("error", () => {
      this.sockets.delete(socket);
    });
  }

  private async dispatchRpc(request: JsonRpcRequest): Promise<Record<string, unknown> | undefined> {
    const hasId = Object.hasOwn(request, "id") && request.id !== undefined;
    const id = request.id;
    const method = request.method;
    if (!method) return undefined;

    // JSON-RPC 2.0 notifications omit `id` and MUST NOT receive a response
    // (e.g., `notifications/initialized`, `notifications/roots/list_changed`, `notifications/cancelled`).
    if (!hasId || method.startsWith("notifications/")) {
      return undefined;
    }

    if (method === "ping") {
      return {
        jsonrpc: "2.0",
        id: id ?? null,
        result: {},
      };
    }

    if (method === "initialize") {
      return {
        jsonrpc: "2.0",
        id: id ?? null,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: LEAD_MCP_SERVER_NAME, version: "1.0.0" },
        },
      };
    }

    if (method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id: id ?? null,
        result: { tools: this.buildToolList() },
      };
    }

    if (method === "tools/call") {
      const params = request.params ?? {};
      const toolName = typeof params.name === "string" ? params.name : "";
      const args =
        params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {};
      try {
        const result = await this.executeTool(toolName, args);
        return {
          jsonrpc: "2.0",
          id: id ?? null,
          result: {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          },
        };
      } catch (error) {
        return {
          jsonrpc: "2.0",
          id: id ?? null,
          result: {
            isError: true,
            content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
          },
        };
      }
    }

    return {
      jsonrpc: "2.0",
      id: id ?? null,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }

  private buildToolList(): readonly Record<string, unknown>[] {
    const ctx = this.actions.getContext();
    const verticalHint = ctx ? this.actions.getVerticalCapabilitiesHint?.(ctx) : undefined;
    if (!verticalHint) return LEAD_MCP_TOOLS;
    return LEAD_MCP_TOOLS.map((tool) => {
      if (tool.name !== "swarm_spawn") return tool;
      const baseProfile = tool.inputSchema.properties.profile;
      return {
        ...tool,
        inputSchema: {
          ...tool.inputSchema,
          properties: {
            ...tool.inputSchema.properties,
            profile: {
              ...baseProfile,
              description: `${baseProfile.description}\n\n${verticalHint}`,
            },
          },
        },
      };
    });
  }

  private async executeTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    const role = this.actions.getRole();
    if (role !== "lead" && role !== "solo") {
      throw new Error("swarm-lead MCP tools are restricted to lead sessions");
    }
    const ctx = this.actions.getContext();
    if (!ctx) throw new Error("Swarm lead session context is not active");

    if (name === "swarm_activate") {
      if (!this.actions.activateLeader) {
        throw new Error("swarm_activate is unavailable in this session");
      }
      const trigger = args.trigger;
      if (trigger !== "user_requested" && trigger !== "large_task") {
        throw new Error('swarm_activate trigger must be "user_requested" or "large_task"');
      }
      const reason = typeof args.reason === "string" ? args.reason : "";
      const workstreams = Array.isArray(args.workstreams)
        ? args.workstreams.filter((item): item is string => typeof item === "string")
        : undefined;
      return this.actions.activateLeader(ctx, {
        trigger,
        reason,
        ...(workstreams !== undefined ? { workstreams } : {}),
      });
    }

    if (role === "solo") {
      throw new Error(
        `This session is currently in SOLO mode. Call swarm_activate first (only when the user explicitly requests a swarm/workers or the task genuinely requires 2+ independent parallel workstreams) before calling "${name}".`,
      );
    }

    switch (name) {
      case "swarm_catalog":
        return this.actions.catalog(ctx);
      case "swarm_spawn":
        return this.actions.spawn(ctx, args as unknown as SpawnSessionInput);
      case "swarm_bus": {
        const action = typeof args.action === "string" ? args.action : "";
        if (action === "catalog") return this.actions.catalog(ctx);
        if (action === "list") return this.actions.snapshot();
        if (action === "leader_budget") {
          if (!this.actions.leaderBudget) throw new Error("swarm_bus leader_budget is unavailable");
          const budgetAction = args.budgetAction;
          if (budgetAction !== "status" && budgetAction !== "expand") {
            throw new Error('swarm_bus leader_budget requires budgetAction ("status" | "expand")');
          }
          return this.actions.leaderBudget(ctx, {
            budgetAction,
            ...(typeof args.addGenerations === "number" ? { addGenerations: args.addGenerations } : {}),
            ...(typeof args.maxGenerations === "number" ? { maxGenerations: args.maxGenerations } : {}),
            ...(typeof args.maxReplacements === "number" ? { maxReplacements: args.maxReplacements } : {}),
            ...(typeof args.unlimited === "boolean" ? { unlimited: args.unlimited } : {}),
            ...(typeof args.userAuthorizedUnlimited === "boolean"
              ? { userAuthorizedUnlimited: args.userAuthorizedUnlimited }
              : {}),
            ...(typeof args.userAuthorization === "string" ? { userAuthorization: args.userAuthorization } : {}),
            ...(typeof args.reason === "string" ? { reason: args.reason } : {}),
          });
        }
        if (action === "mission") {
          if (!this.actions.mission) throw new Error("swarm_bus mission is unavailable");
          const missionAction = args.missionAction;
          if (missionAction !== "start" && missionAction !== "complete" && missionAction !== "status") {
            throw new Error('swarm_bus mission requires missionAction ("start" | "complete" | "status")');
          }
          return this.actions.mission(ctx, {
            missionAction,
            ...(typeof args.firstPrinciples === "string" ? { firstPrinciples: args.firstPrinciples } : {}),
            ...(typeof args.acceptanceCriteria === "string" ? { acceptanceCriteria: args.acceptanceCriteria } : {}),
            ...(typeof args.constraints === "string" ? { constraints: args.constraints } : {}),
            ...(typeof args.estimatedMinutes === "number" ? { estimatedMinutes: args.estimatedMinutes } : {}),
            ...(typeof args.summary === "string" ? { summary: args.summary } : {}),
            ...(args.outcome === "achieved" || args.outcome === "with_residuals" ? { outcome: args.outcome } : {}),
            ...(Array.isArray(args.residuals)
              ? { residuals: args.residuals.filter((r): r is string => typeof r === "string") }
              : {}),
          });
        }
        if (action === "shutdown") {
          if (typeof args.targetSessionId !== "string" || !args.targetSessionId) {
            throw new Error("swarm_bus shutdown requires targetSessionId");
          }
          return this.actions.shutdownPeer(ctx, args.targetSessionId);
        }
        if (action === "send" || action === "reply") {
          if (typeof args.targetSessionId !== "string" || !args.targetSessionId) {
            throw new Error(`swarm_bus ${action} requires targetSessionId`);
          }
          if (typeof args.message !== "string" || !args.message) {
            throw new Error(`swarm_bus ${action} requires message`);
          }
          const mode = action === "reply" ? "reply" : args.mode === "request" ? "request" : "notify";
          return this.actions.send(ctx, {
            targetSessionId: args.targetSessionId,
            text: args.message,
            mode,
            ...(typeof args.replyTo === "string" ? { replyTo: args.replyTo } : {}),
            ...(args.taskStatus === "working" || args.taskStatus === "completed"
              ? { taskStatus: args.taskStatus }
              : {}),
          });
        }
        throw new Error(`Unsupported swarm_bus action "${action}"`);
      }
      case "swarm_leader_handoff": {
        const { budgetOverride, ...handoffArgs } = args;
        return this.actions.publishLeaderHandoff(
          ctx,
          handoffArgs as unknown as LeaderHandoffContent,
          budgetOverride as LeaderBudgetOverrideInput | undefined,
        );
      }
      default:
        throw new Error(`Unknown swarm-lead MCP tool "${name}"`);
    }
  }
}
