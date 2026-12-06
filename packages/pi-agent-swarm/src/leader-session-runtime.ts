import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export type LeaderSessionActions = Pick<ExtensionAPI, "setModel" | "setThinkingLevel" | "setSessionName">;

export type LeaderExternalRestorer = (
  externalRuntime: {
    runtimeId: string;
    model?: string;
    thoughtLevel?: string;
    mode?: string;
  },
  handoffPrompt: string,
) => Promise<void>;

type LeaderSessionRuntime = {
  actions: WeakMap<object, LeaderSessionActions>;
  restoreGates: WeakMap<object, () => Promise<void>>;
  externalRestorers: WeakMap<object, LeaderExternalRestorer>;
  restoreStates: WeakMap<object, boolean>;
  restoreErrors: WeakMap<object, string>;
};

const LEADER_SESSION_RUNTIME_SYMBOL = Symbol.for("pi-agent-swarm/leader-session-runtime");
type LeaderSessionRuntimeGlobal = typeof globalThis & {
  [LEADER_SESSION_RUNTIME_SYMBOL]?: LeaderSessionRuntime;
};

// ReplacedSessionContext deliberately has no ExtensionAPI. Share only the successor-owned runtime,
// keyed by its new SessionManager, across duplicate module instances in the same Pi process.
const runtimeGlobal = globalThis as LeaderSessionRuntimeGlobal;
runtimeGlobal[LEADER_SESSION_RUNTIME_SYMBOL] ??= {
  actions: new WeakMap<object, LeaderSessionActions>(),
  restoreGates: new WeakMap<object, () => Promise<void>>(),
  externalRestorers: new WeakMap<object, LeaderExternalRestorer>(),
  restoreStates: new WeakMap<object, boolean>(),
  restoreErrors: new WeakMap<object, string>(),
};
const runtime = runtimeGlobal[LEADER_SESSION_RUNTIME_SYMBOL];
// Ensure hot-reloaded processes that initialized an older global object still have the WeakMap.
runtime.externalRestorers ??= new WeakMap<object, LeaderExternalRestorer>();

export function registerLeaderSessionActions(sessionManager: object, actions: LeaderSessionActions): void {
  runtime.actions.set(sessionManager, actions);
  runtime.restoreStates.set(sessionManager, false);
}

export function getLeaderSessionActions(sessionManager: object): LeaderSessionActions {
  const actions = runtime.actions.get(sessionManager);
  if (!actions) throw new Error("The successor leader session did not register its extension runtime.");
  return actions;
}

/**
 * Registers the successor's own gate release. Pi rebuilds the extension (and every controller) when
 * a new session starts, so the former leader's closure cannot open the successor's gate.
 */
export function registerLeaderRestoreGate(sessionManager: object, release: () => Promise<void>): void {
  runtime.restoreGates.set(sessionManager, release);
}

export function getLeaderRestoreGate(sessionManager: object): (() => Promise<void>) | undefined {
  return runtime.restoreGates.get(sessionManager);
}

export function registerLeaderExternalRestorer(sessionManager: object, restorer: LeaderExternalRestorer): void {
  runtime.externalRestorers.set(sessionManager, restorer);
}

export function getLeaderExternalRestorer(sessionManager: object): LeaderExternalRestorer | undefined {
  return runtime.externalRestorers.get(sessionManager);
}

export function markLeaderSessionRestore(sessionManager: object, restored: boolean, error?: string): void {
  runtime.restoreStates.set(sessionManager, restored);
  if (error) runtime.restoreErrors.set(sessionManager, error);
}

export function isLeaderSessionReady(sessionManager: object): boolean {
  return runtime.restoreStates.get(sessionManager) === true;
}

export function getLeaderSessionRestoreError(sessionManager: object): string | undefined {
  return runtime.restoreErrors.get(sessionManager);
}

export function unregisterLeaderSessionActions(sessionManager: object, actions: LeaderSessionActions): void {
  // A late shutdown from a replaced instance must not delete the successor's registrations.
  if (runtime.actions.get(sessionManager) !== actions) return;
  runtime.actions.delete(sessionManager);
  runtime.restoreGates.delete(sessionManager);
  runtime.externalRestorers.delete(sessionManager);
  runtime.restoreStates.delete(sessionManager);
  runtime.restoreErrors.delete(sessionManager);
}
