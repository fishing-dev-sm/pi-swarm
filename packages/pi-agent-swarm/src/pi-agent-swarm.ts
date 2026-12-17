import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { SwarmMenuSource } from "./menu.js";
import { parseInvite } from "./protocol.js";
import { renderSwarmMessage, SWARM_MESSAGE_TYPE } from "./renderer.js";
import { createSwarmSettingsRuntime, type SwarmSettingsRuntime } from "./settings.js";
import { SwarmController, type SwarmControllerDependencies } from "./swarm-controller.js";
import { safeTerminalLine } from "./text.js";
import { registerSwarmTools } from "./tools.js";

const USAGE =
  "Usage: /swarm, /swarm start, /swarm requests <on|off>, /swarm handoff [--override [+N|N|unlimited]], or /swarm <piagentswarm:v1:invite>";

type SwarmMenuModule = Pick<typeof import("./menu.js"), "showSwarmMenu">;

export interface PiSwarmDependencies {
  controllerDependencies?: SwarmControllerDependencies;
  settingsRuntime?: SwarmSettingsRuntime;
  loadMenu?: () => Promise<SwarmMenuModule>;
}

export function createPiSwarmExtension(dependencies: PiSwarmDependencies = {}): (pi: ExtensionAPI) => void {
  return function piSwarmExtension(pi: ExtensionAPI): void {
    const settings = dependencies.settingsRuntime ?? createSwarmSettingsRuntime();
    const controller = new SwarmController(pi, dependencies.controllerDependencies, settings);
    const loadMenu = cachedModuleLoader(dependencies.loadMenu ?? (() => import("./menu.js")));

    pi.registerMessageRenderer(SWARM_MESSAGE_TYPE, renderSwarmMessage);
    registerSwarmTools(pi, controller);

    pi.on("session_start", async (event, ctx) => {
      await controller.sessionStart(event, ctx);
    });
    pi.on("session_shutdown", async (event, ctx) => {
      await controller.sessionShutdown(event, ctx);
    });
    pi.on("before_agent_start", async (event, ctx) => {
      return controller.beforeAgentStart(event, ctx);
    });
    pi.on("message_end", async (event, ctx) => {
      controller.leaderRuntime.observeMessageEnd(event, ctx);
      controller.observeWorkerMessageEnd(event, ctx);
    });
    pi.on("tool_call", async (event, _ctx) => {
      return controller.beforeToolCall(event);
    });
    pi.on("turn_end", async (_event, ctx) => {
      controller.noteTurnEnd(ctx);
    });
    pi.on("agent_end", async (_event, ctx) => {
      await controller.leaderRuntime.noteAgentEnd(ctx);
    });
    pi.on("agent_start", async (_event, ctx) => {
      await controller.agentStarted(ctx);
    });
    pi.on("agent_settled", async (event, ctx) => {
      await controller.agentSettled(ctx, event.aborted);
    });
    pi.on("cache_warming_decision", (event, ctx) => {
      return controller.decideCacheWarming(event, ctx);
    });
    pi.on("session_info_changed", async (event, ctx) => {
      await controller.noteSessionInfoChanged(event.name, ctx);
    });
    pi.on("input", async (event, ctx) => {
      if (event.source !== "interactive") return;
      void controller.relaySteerInput(event.text, ctx);
    });

    pi.registerCommand("swarm", {
      description: "Manage a local group, follow-up requests, or an enabled leader context handoff",
      getArgumentCompletions(prefix) {
        const normalized = prefix.trimStart();
        const separator = normalized.search(/\s/u);
        if (separator < 0) return argumentCompletions(["start", "requests", "handoff"], normalized);
        const command = normalized.slice(0, separator);
        const value = normalized.slice(separator).trimStart();
        if (/\s/u.test(value)) return null;
        if (command === "requests") return argumentCompletions(["on", "off"], value);
        if (command === "handoff") return argumentCompletions(["--override"], value);
        return null;
      },
      handler: async (rawArgs, ctx) => {
        const args = rawArgs.trim();
        if (ctx.mode !== "tui" && ctx.mode !== "rpc") {
          throw new Error(`Pi Agent Swarm is unavailable in ${ctx.mode} mode. ${USAGE}`);
        }
        if (args === "start") {
          await startGroupDirectly(controller, ctx);
          return;
        }
        if (args === "requests on" || args === "requests off") {
          setRequestPolicyDirectly(controller, ctx, args === "requests on");
          return;
        }
        if (args === "handoff" || args.startsWith("handoff ")) {
          await controller.leaderRuntime.handoffCommand(args.slice("handoff".length), ctx);
          return;
        }
        if (args) {
          await joinDirectInvite(controller, args, ctx);
          return;
        }
        const ownerSignal = controller.sessionSignal;
        const menuModule = await loadMenu();
        if (ownerSignal.aborted || !controller.isCurrent(ctx)) return;
        await menuModule.showSwarmMenu(ctx, menuSource(controller), {
          signal: ownerSignal,
          isCurrent: () => controller.isCurrent(ctx) && !ownerSignal.aborted,
        });
      },
    });

    pi.registerCommand("lead", {
      description: "Set the swarm lead (coordinator) by session name or id",
      handler: async (rawArgs, ctx) => {
        const target = rawArgs.trim();
        if (!target) throw new Error("Usage: /lead <session name or id>");
        const signal = controller.sessionSignal;
        const peer = await controller.resolvePeer(target, signal);
        if (!peer) throw new Error(`No live Pi Agent Swarm session matches "${target}"`);
        await controller.setLead(ctx, peer, signal);
        ctx.ui.notify(`Lead is now ${peer.name ?? peer.sessionId}.`, "info");
      },
    });

    pi.registerCommand("color", {
      description: "Set this session's color (palette name or #rrggbb)",
      handler: async (rawArgs, ctx) => {
        const color = controller.normalizeColor(rawArgs.trim());
        if (!color) {
          throw new Error("Usage: /color <red|orange|yellow|green|cyan|blue|magenta|purple|#rrggbb>");
        }
        await controller.setOwnColor(ctx, color);
        ctx.ui.notify(`Color set to ${color}.`, "info");
      },
    });
  };
}

async function joinDirectInvite(
  controller: SwarmController,
  invite: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  try {
    parseInvite(invite);
  } catch {
    throw new Error(USAGE);
  }
  const signal = controller.sessionSignal;
  if (signal.aborted) return;
  const confirmed = await ctx.ui.confirm(
    "Join local Pi Agent Swarm group?",
    "The bearer invite permits local peer messages. Incoming agent requests start blocked.",
    { signal },
  );
  if (!confirmed || signal.aborted || !controller.isCurrent(ctx)) return;
  await controller.joinInvite(ctx, invite, false, signal);
  if (controller.isCurrent(ctx)) {
    ctx.ui.notify("Joined the local Pi Agent Swarm group.", "info");
  }
}

async function startGroupDirectly(controller: SwarmController, ctx: ExtensionCommandContext): Promise<void> {
  const signal = controller.sessionSignal;
  if (signal.aborted) return;
  await controller.startNewGroup(ctx, false, signal);
  if (controller.isCurrent(ctx)) {
    ctx.ui.notify("Started a local Pi Agent Swarm group. You are its lead.", "info");
  }
}

function argumentCompletions(values: readonly string[], prefix: string) {
  const matches = values.filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value }));
  return matches.length > 0 ? matches : null;
}

function setRequestPolicyDirectly(controller: SwarmController, ctx: ExtensionCommandContext, value: boolean): void {
  if (controller.sessionSignal.aborted) return;
  controller.setAcceptsRequests(ctx, value);
  if (controller.isCurrent(ctx)) {
    ctx.ui.notify(`Follow-up agent requests ${value ? "enabled" : "blocked"} for this session.`, "info");
  }
}

function menuSource(controller: SwarmController): SwarmMenuSource {
  return {
    snapshot: (signal) => controller.snapshot(signal),
    spawn: async (commandContext, input, signal) => {
      if (controller.getSessionRole() === "solo") {
        await controller.activateLeaderForUser(commandContext, "User spawned a worker from /swarm menu", signal);
      }
      const result = await controller.spawn(commandContext, input, signal);
      if (controller.isCurrent(commandContext)) {
        commandContext.ui.notify(
          `Pi session ${safeTerminalLine(result.name ?? result.sessionId)} is ready in an external window.`,
          "info",
        );
      }
    },
    rename: async (commandContext, name, signal) => {
      await controller.setOwnName(commandContext, name, signal);
      if (controller.isCurrent(commandContext)) {
        commandContext.ui.notify(`Session renamed to ${safeTerminalLine(name)}.`, "info");
      }
    },
    setColor: async (commandContext, color, signal) => {
      const normalized = controller.normalizeColor(color);
      if (!normalized) throw new Error("Pi Agent Swarm color is invalid");
      await controller.setOwnColor(commandContext, normalized, signal);
      if (controller.isCurrent(commandContext)) {
        commandContext.ui.notify(`Color set to ${normalized}.`, "info");
      }
    },
    setPalette: async (commandContext, palette, signal) => {
      await controller.setColorPalette(commandContext, palette, signal);
      if (controller.isCurrent(commandContext)) {
        commandContext.ui.notify(`Theme set to ${palette}.`, "info");
      }
    },
    setRequests: async (commandContext, value) => {
      setRequestPolicyDirectly(controller, commandContext, value);
    },
  };
}

function cachedModuleLoader<T>(load: () => Promise<T>): () => Promise<T> {
  let cached: Promise<T> | undefined;
  return async () => {
    if (!cached) {
      cached = load().catch((error) => {
        cached = undefined;
        throw error;
      });
    }
    return cached;
  };
}

export default createPiSwarmExtension();
