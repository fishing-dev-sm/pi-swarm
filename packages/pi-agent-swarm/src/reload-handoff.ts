import type { ContextRecyclingLaunch } from "./context-recycling.js";
import type { SwarmEngineKind } from "./ledger.js";
import type { SwarmRole } from "./profiles.js";

const RELOAD_HANDOFFS = Symbol.for("pi-agent-swarm/reload-handoffs");

export interface ReloadPendingReviewTask {
  implementerSessionId: string;
  implementerName: string;
  implementerModel: string;
  implementerProfile: string;
  recommendedReviewerProfile?: string;
}

export interface SwarmReloadHandoff {
  invite: string;
  acceptsRequests: boolean;
  role?: SwarmRole;
  launchId?: string;
  kickoffCapability?: string;
  kickoffConsumed: boolean;
  name?: string;
  color?: string;
  parentSessionId?: string;
  profile?: string;
  runtime?: SwarmEngineKind;
  runtimeModel?: string;
  readableDirs?: string[];
  pendingReviewTasks?: [string, ReloadPendingReviewTask][];
  contextRecycling?: ContextRecyclingLaunch;
  expiresAt: number;
}

export function putReloadHandoff(owner: object, handoff: SwarmReloadHandoff): void {
  reloadHandoffs().set(owner, handoff);
}

export function takeReloadHandoff(owner: object, now: number): SwarmReloadHandoff | undefined {
  const store = reloadHandoffs();
  const value = store.get(owner);
  store.delete(owner);
  return value && value.expiresAt >= now ? value : undefined;
}

function reloadHandoffs(): WeakMap<object, SwarmReloadHandoff> {
  const root = globalThis as unknown as Record<PropertyKey, unknown>;
  const existing = root[RELOAD_HANDOFFS];
  if (existing instanceof WeakMap) return existing as WeakMap<object, SwarmReloadHandoff>;
  const created = new WeakMap<object, SwarmReloadHandoff>();
  root[RELOAD_HANDOFFS] = created;
  return created;
}
