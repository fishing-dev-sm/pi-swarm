import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "vitest";
import { createMockContext as createBaseMockContext, createMockPi } from "../../../test/support.js";
import { createPiSwarmExtension } from "../src/pi-agent-swarm.js";
import { createGroup, formatInvite } from "../src/protocol.js";
import {
  createInMemorySwarmSettingsRuntime,
  DEFAULT_SWARM_SETTINGS,
  type SwarmSettingsRuntime,
  type SwarmSettingsState,
} from "../src/settings.js";
import type { SwarmControllerDependencies } from "../src/swarm-controller.js";

let defaultTestCwd: string | undefined;

beforeEach(async () => {
  defaultTestCwd = await mkdtemp(join(tmpdir(), "pi-swarm-ext-test-"));
});

afterEach(async () => {
  const dir = defaultTestCwd;
  defaultTestCwd = undefined;
  if (dir) await rm(dir, { recursive: true, force: true });
});

function createMockContext(overrides: Record<string, unknown> = {}) {
  return createBaseMockContext({ cwd: defaultTestCwd, ...overrides });
}

function dependencies(): SwarmControllerDependencies {
  return {
    createTransport: (options) => ({
      start: async () => undefined,
      stop: async () => undefined,
      listPeers: async () => [],
      send: async () => ({ accepted: true, duplicate: false }),
      setAcceptsRequests: (value) => {
        options.peer.acceptsRequests = value;
      },
      setColor: (color) => {
        options.peer.color = color;
      },
      setName: (name) => {
        options.peer.name = name;
      },
      get peerDescription() {
        return { ...options.peer, endpointId: "a".repeat(24) };
      },
      endpointManifest: {
        directory: "/tmp/pi-swarm-test",
        socketPath: "/tmp/pi-swarm-test/endpoint.sock",
        manifestPath: "/tmp/pi-swarm-test/endpoint.json",
      },
    }),
    createExternal: () => ({
      assertAvailable: async () => "alacritty",
      spawnSplit: async () => ({ terminalId: "external-child", version: "alacritty" }),
    }),
    resolveInvocation: () => ({ command: "/bin/pi", args: [] }),
    createLauncher: async () => ({
      path: "/tmp/launch.sh",
      command: "/tmp/launch.sh",
      cleanup: async () => undefined,
    }),
    realpath: async (value) => value,
    isDirectory: async () => true,
    now: Date.now,
    randomId: (prefix) => `${prefix}_1234567890abcdef`,
    sleep: async () => undefined,
    launchTimeoutMs: 1,
    environment: {},
  };
}

async function emit(mock: ReturnType<typeof createMockPi>, name: string, event: unknown, ctx: unknown): Promise<void> {
  for (const handler of mock.events.get(name) ?? []) await handler(event, ctx);
}

test("extension registers its command, tools, renderer, and lifecycle without factory resources", async () => {
  const mock = createMockPi();
  const settings = memorySettingsRuntime();
  let menuLoads = 0;
  createPiSwarmExtension({
    controllerDependencies: dependencies(),
    settingsRuntime: settings,
    loadMenu: async () => {
      menuLoads += 1;
      return { showSwarmMenu: async () => undefined };
    },
  })(mock.pi);
  assert.ok(mock.commands.get("swarm"));
  assert.deepEqual(
    mock.tools.map(({ name }) => name),
    ["swarm_activate", "session_spawn", "session_bus", "leader_handoff"],
  );
  assert.ok(mock.messageRenderers.get("pi-agent-swarm-message"));
  assert.equal(menuLoads, 0);
  const context = createMockContext({ mode: "tui", hasUI: true });
  await emit(mock, "session_start", { reason: "startup" }, context.ctx);
  assert.equal(menuLoads, 0);
  assert.equal(settings.calls.reload, 1);
  await emit(mock, "session_shutdown", { reason: "quit" }, context.ctx);
  assert.equal(settings.calls.flush, 1);
});

test("disabled leader recycling never mutates active or pending deferred tools; enabled leaders only append", async () => {
  const disabled = createMockPi({ activeTools: ["read", "bash"] });
  createPiSwarmExtension({ controllerDependencies: dependencies() })(disabled.pi);
  const pendingToolNames = new Set(["mcp:delayed"]);
  let disabledActivationCalls = 0;
  const setDisabledTools = disabled.rawPi.setActiveTools;
  disabled.rawPi.setActiveTools = (names) => {
    disabledActivationCalls += 1;
    pendingToolNames.clear();
    setDisabledTools(names);
  };
  const disabledContext = createMockContext({ mode: "tui", hasUI: true });
  await emit(disabled, "session_start", { reason: "startup" }, disabledContext.ctx);
  assert.deepEqual(disabled.rawPi.getActiveTools(), ["read", "bash"]);
  assert.equal(disabledActivationCalls, 0);
  assert.deepEqual([...pendingToolNames], ["mcp:delayed"]);
  assert.equal(disabled.tools.find((tool) => tool.name === "leader_handoff")?.defaultActive, false);

  const enabled = createMockPi({ activeTools: ["read", "bash"] });
  createPiSwarmExtension({
    controllerDependencies: dependencies(),
    settingsRuntime: createInMemorySwarmSettingsRuntime({
      leaderRecycling: {
        enabled: true,
        mode: "ask",
        softContextPercent: 50,
        softContextTokens: 100_000,
        highWaterPercent: 75,
        maxReplacements: 3,
      },
    }),
  })(enabled.pi);
  const enabledContext = createMockContext({ mode: "tui", hasUI: true });
  await emit(enabled, "session_start", { reason: "startup" }, enabledContext.ctx);
  // In SOLO mode, even with leaderRecycling enabled, leader_handoff stays dormant until activated.
  assert.deepEqual(enabled.rawPi.getActiveTools(), ["read", "bash"]);
  await enabled.commands.get("swarm")?.handler("start", enabledContext.ctx);
  assert.deepEqual(enabled.rawPi.getActiveTools(), ["read", "bash", "session_spawn", "session_bus", "leader_handoff"]);
});

test("a spawned worker activates only session_bus and never activates leader-only tools", async () => {
  const workerDeps = dependencies();
  workerDeps.environment = {
    PI_SWARM_INVITE: formatInvite(createGroup(Buffer.alloc(32, 12)).secret),
    PI_SWARM_PARENT_SESSION_ID: "parent-leader",
    PI_SWARM_LAUNCH_ID: "launch_1234567890",
    PI_SWARM_KICKOFF_CAPABILITY: "kickoff_1234567890abcdef",
    PI_SWARM_CHILD_NAME: "Worker",
  };
  const mock = createMockPi({ activeTools: ["read", "bash"] });
  createPiSwarmExtension({
    controllerDependencies: workerDeps,
    settingsRuntime: createInMemorySwarmSettingsRuntime({
      leaderRecycling: {
        enabled: true,
        mode: "ask",
        softContextPercent: 50,
        softContextTokens: 100_000,
        highWaterPercent: 75,
        maxReplacements: 3,
      },
    }),
  })(mock.pi);
  await emit(mock, "session_start", {}, createMockContext({ mode: "tui", hasUI: true }).ctx);
  assert.deepEqual(mock.rawPi.getActiveTools(), ["read", "bash", "session_bus"]);
  assert.equal(mock.tools.find((tool) => tool.name === "leader_handoff")?.defaultActive, false);
  assert.equal(mock.tools.find((tool) => tool.name === "session_spawn")?.defaultActive, false);
});

test("swarm menu loads on demand, caches success, retries failure, and suppresses stale loads", async () => {
  const mock = createMockPi();
  let loads = 0;
  let shows = 0;
  let release: (() => void) | undefined;
  createPiSwarmExtension({
    controllerDependencies: dependencies(),
    settingsRuntime: memorySettingsRuntime(),
    loadMenu: async () => {
      loads += 1;
      if (loads === 1) throw new Error("temporary menu failure");
      if (loads === 2) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return {
        showSwarmMenu: async () => {
          shows += 1;
        },
      };
    },
  })(mock.pi);
  const first = createMockContext({ mode: "tui", hasUI: true });
  await emit(mock, "session_start", { reason: "startup" }, first.ctx);
  const command = mock.commands.get("swarm");
  assert.ok(command);
  await assert.rejects(Promise.resolve(command.handler("", first.ctx)), /temporary menu failure/u);
  const pending = command.handler("", first.ctx);
  await Promise.resolve();
  await emit(mock, "session_shutdown", { reason: "new" }, first.ctx);
  const second = createMockContext({ mode: "tui", hasUI: true });
  await emit(mock, "session_start", { reason: "new" }, second.ctx);
  release?.();
  await pending;
  assert.equal(shows, 0);
  await command.handler("", second.ctx);
  await command.handler("", second.ctx);
  assert.equal(loads, 2);
  assert.equal(shows, 2);
  await emit(mock, "session_shutdown", { reason: "quit" }, second.ctx);
});

test("direct invite joins in TUI and RPC but rejects unknown, trailing, JSON, and print input", async () => {
  for (const mode of ["tui", "rpc"] as const) {
    const mock = createMockPi();
    createPiSwarmExtension({
      controllerDependencies: dependencies(),
      settingsRuntime: memorySettingsRuntime(),
    })(mock.pi);
    const context = createMockContext({ mode, hasUI: true, confirm: async () => true });
    await emit(mock, "session_start", { reason: "startup" }, context.ctx);
    const command = mock.commands.get("swarm");
    assert.ok(command);
    const invite = formatInvite(createGroup(Buffer.alloc(32, 12)).secret);
    await command.handler(invite, context.ctx);
    assert.match(context.notifications.at(-1)?.message ?? "", /joined/iu);
    assert.equal(JSON.stringify(context.notifications).includes(invite), false);
    await assert.rejects(Promise.resolve(command.handler(`${invite} trailing`, context.ctx)), /Usage/u);
    await assert.rejects(Promise.resolve(command.handler("unknown", context.ctx)), /Usage/u);
    await emit(mock, "session_shutdown", { reason: "quit" }, context.ctx);
  }
  for (const mode of ["json", "print"] as const) {
    const mock = createMockPi();
    createPiSwarmExtension({
      controllerDependencies: dependencies(),
      settingsRuntime: memorySettingsRuntime(),
    })(mock.pi);
    const context = createMockContext({ mode, hasUI: false });
    await emit(mock, "session_start", { reason: "startup" }, context.ctx);
    const command = mock.commands.get("swarm");
    assert.ok(command);
    await assert.rejects(Promise.resolve(command.handler("", context.ctx)), /unavailable.*mode/iu);
    await assert.rejects(Promise.resolve(command.handler("requests on", context.ctx)), /unavailable.*mode/iu);
    assert.equal(context.notifications.length, 0);
    await emit(mock, "session_shutdown", { reason: "quit" }, context.ctx);
  }
});

test("request policy command toggles the local session, completes known values, and rejects invalid input", async () => {
  for (const mode of ["tui", "rpc"] as const) {
    const mock = createMockPi();
    createPiSwarmExtension({
      controllerDependencies: dependencies(),
      settingsRuntime: memorySettingsRuntime(),
    })(mock.pi);
    const context = createMockContext({ mode, hasUI: true });
    await emit(mock, "session_start", { reason: "startup" }, context.ctx);
    const command = mock.commands.get("swarm");
    assert.ok(command);
    await assert.rejects(Promise.resolve(command.handler("requests on", context.ctx)), /not connected/iu);
    await command.handler("start", context.ctx);
    assert.deepEqual(command.getArgumentCompletions?.("r"), [{ value: "requests", label: "requests" }]);
    assert.deepEqual(command.getArgumentCompletions?.("requests "), [
      { value: "on", label: "on" },
      { value: "off", label: "off" },
    ]);
    assert.equal(command.getArgumentCompletions?.("requests on "), null);
    await command.handler("requests on", context.ctx);
    assert.match(context.notifications.at(-1)?.message ?? "", /requests enabled/iu);
    await command.handler("requests off", context.ctx);
    assert.match(context.notifications.at(-1)?.message ?? "", /requests blocked/iu);
    for (const invalid of ["requests", "requests maybe", "requests on trailing"]) {
      await assert.rejects(Promise.resolve(command.handler(invalid, context.ctx)), /Usage/iu);
    }
    await emit(mock, "session_shutdown", { reason: "quit" }, context.ctx);
  }
});

function memorySettingsRuntime(): SwarmSettingsRuntime & {
  calls: { reload: number; flush: number };
} {
  const state: SwarmSettingsState = {
    settings: { ...DEFAULT_SWARM_SETTINGS },
    sources: {
      colorPalette: "built-in",
      confirmSessionLaunch: "built-in",
      externalCommand: "built-in",
      pinToLeadWorkspace: "built-in",
      autoName: "built-in",
      autoNameModel: "built-in",
      leaderRecycling: "built-in",
    },
    canSave: true,
  };
  const calls = { reload: 0, flush: 0 };
  return {
    calls,
    get: () => state,
    getPath: () => "/tmp/pi-agent-swarm.json",
    reload: async () => {
      calls.reload += 1;
      return state;
    },
    update: async () => state,
    flush: async () => {
      calls.flush += 1;
    },
  };
}
