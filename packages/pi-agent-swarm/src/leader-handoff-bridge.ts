import { randomBytes } from "node:crypto";
import type { LeaderRecyclingPolicy } from "./leader-recycling.js";
import type { SwarmMessage } from "./protocol.js";

export const LEADER_HANDOFF_BRIDGE_TTL_MS = 30_000;
export const LEADER_HANDOFF_BRIDGE_FALLBACK_TTL_MS = 30 * 60_000;
export const LEADER_HANDOFF_BRIDGE_APPLY_TTL_MS = 10 * 60_000;
export const LEADER_HANDOFF_BRIDGE_SYMBOL = Symbol.for("pi-agent-swarm/leader-handoff-bridge");

export interface LeaderHandoffBridgeInput {
  lineageId: string;
  generation: number;
  replacementCount: number;
  policy: LeaderRecyclingPolicy;
  handoffPath: string;
  previousSessionFile: string;
  previousSessionId: string;
  name?: string;
  color?: string;
  model?: string;
  thinkingLevel?: string;
  externalRuntime?: {
    runtimeId: string;
    model?: string;
    thoughtLevel?: string;
    mode?: string;
  };
  invite?: string;
  groupDirectory?: string;
  acceptsRequests: boolean;
  nextAction: string;
  /** Distinguishes automatic failures from an explicit /swarm handoff across newSession. */
  automatic?: boolean;
  editorDraft?: string;
  deferredFollowUps?: SwarmMessage[];
  pendingKickoffOwners?: Record<string, string>;
}

export interface LeaderHandoffBridgeEntry extends LeaderHandoffBridgeInput {
  token: string;
}

export interface LeaderHandoffBridge {
  put(value: LeaderHandoffBridgeInput, now?: number): LeaderHandoffBridgeEntry;
  take(token: string, previousSessionFile: string, now?: number): LeaderHandoffBridgeEntry | undefined;
  peek(token: string, previousSessionFile: string, now?: number): LeaderHandoffBridgeEntry | undefined;
  arm(token: string, previousSessionFile: string, now?: number, ttlMs?: number): LeaderHandoffBridgeEntry | undefined;
}

type StoredLeaderHandoff = {
  entry: LeaderHandoffBridgeEntry;
  expiresAt: number;
};

type LeaderHandoffBridgeGlobal = typeof globalThis & {
  [LEADER_HANDOFF_BRIDGE_SYMBOL]?: LeaderHandoffBridge;
};

function bridgeKey(token: string, previousSessionFile: string): string {
  return `${token}\u0000${previousSessionFile}`;
}

function createLeaderHandoffBridge(): LeaderHandoffBridge {
  const entries = new Map<string, StoredLeaderHandoff>();
  const purge = (now: number): void => {
    for (const [key, value] of entries) {
      if (now >= value.expiresAt) entries.delete(key);
    }
  };
  const peek: LeaderHandoffBridge["peek"] = (token, previousSessionFile, now = Date.now()) => {
    purge(now);
    return entries.get(bridgeKey(token, previousSessionFile))?.entry;
  };
  return {
    put(value, now = Date.now()) {
      purge(now);
      // JSON serialization rejects cycles/BigInt and ensures no SessionManager or runtime object is retained.
      const data = JSON.parse(JSON.stringify(value)) as LeaderHandoffBridgeInput;
      const entry: LeaderHandoffBridgeEntry = {
        ...data,
        token: randomBytes(24).toString("base64url"),
      };
      entries.set(bridgeKey(entry.token, entry.previousSessionFile), {
        entry,
        // Reset normally removes staged entries; this finite fallback bounds secrets after an interrupted lifecycle.
        expiresAt: now + LEADER_HANDOFF_BRIDGE_FALLBACK_TTL_MS,
      });
      return entry;
    },
    peek,
    arm(token, previousSessionFile, now = Date.now(), ttlMs = LEADER_HANDOFF_BRIDGE_TTL_MS) {
      const entry = peek(token, previousSessionFile, now);
      if (!entry) return undefined;
      const stored = entries.get(bridgeKey(token, previousSessionFile));
      if (stored) stored.expiresAt = now + ttlMs;
      return entry;
    },
    take(token, previousSessionFile, now = Date.now()) {
      const key = bridgeKey(token, previousSessionFile);
      const entry = peek(token, previousSessionFile, now);
      entries.delete(key);
      return entry;
    },
  };
}

const bridgeGlobal = globalThis as LeaderHandoffBridgeGlobal;
bridgeGlobal[LEADER_HANDOFF_BRIDGE_SYMBOL] ??= createLeaderHandoffBridge();

/** Process-local only: invites and editor drafts are never persisted by this bridge. */
export const leaderHandoffBridge = bridgeGlobal[LEADER_HANDOFF_BRIDGE_SYMBOL];

export type LeaderHandoffSuccessorRegistration = {
  token: string;
  previousSessionFile: string;
  lineageId: string;
  generation: number;
  previousSessionId?: string;
  groupDirectory?: string;
  /** The handoff that produced this successor came from an automatic advisory. */
  automatic?: boolean;
};
const SUCCESSOR_REGISTRATIONS_SYMBOL = Symbol.for("pi-agent-swarm/leader-successor-registrations");
type SuccessorRegistrationGlobal = typeof globalThis & {
  [SUCCESSOR_REGISTRATIONS_SYMBOL]?: WeakMap<object, LeaderHandoffSuccessorRegistration>;
};
const successorGlobal = globalThis as SuccessorRegistrationGlobal;
successorGlobal[SUCCESSOR_REGISTRATIONS_SYMBOL] ??= new WeakMap<object, LeaderHandoffSuccessorRegistration>();
const successorRegistrations = successorGlobal[SUCCESSOR_REGISTRATIONS_SYMBOL];

/** setup() runs before session_start; key only by the successor's new SessionManager. */
export function registerLeaderHandoffSuccessor(
  sessionManager: object,
  token: string,
  previousSessionFile: string,
  lineageId: string,
  generation: number,
  previousSessionId?: string,
  groupDirectory?: string,
  automatic?: boolean,
): void {
  successorRegistrations.set(sessionManager, {
    token,
    previousSessionFile,
    lineageId,
    generation,
    previousSessionId,
    groupDirectory,
    automatic,
  });
}

export function takeLeaderHandoffSuccessor(
  sessionManager: object,
  previousSessionFile?: string,
): LeaderHandoffSuccessorRegistration | undefined {
  const registration = successorRegistrations.get(sessionManager);
  if (!registration || (previousSessionFile && registration.previousSessionFile !== previousSessionFile))
    return undefined;
  successorRegistrations.delete(sessionManager);
  return registration;
}
